import { createHash } from "node:crypto";
import { request as httpsReq, Agent as HttpsAgent } from "node:https";
import { request as httpReq, Agent as HttpAgent } from "node:http";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import {
    parseApiCallConfig,
    appendProviderQueryAuth,
    buildProviderHeaders,
    extractProviderProductList,
    findMatchingProviderProduct,
    extractProviderStockCount,
} from "./api-provider.js";

const POSITIVE_TTL_MS = 15_000;
const STALE_TTL_MS = 5 * 60_000;
const NEGATIVE_TTL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;

const _httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
const _httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });

// Cache danh sách sản phẩm theo endpoint provider + thông tin xác thực để mở catalog
// hay bấm sản phẩm liên tục chỉ tốn 1 GET mỗi 15s và chia sẻ chung in-flight request.
const _providerCatalogCache = new Map();
const _providerBackoffUntil = new Map();
const _inFlight = new Map();

function buildEndpointCacheKey(cfg) {
    return createHash("sha256")
        .update([cfg.baseUrl, cfg.listEndpoint, cfg.authMode, cfg.customHeaders, cfg.apiKey].join("\0"))
        .digest("hex");
}

function decodeResponseStream(res) {
    const enc = String(res.headers?.["content-encoding"] || "").trim().toLowerCase();
    if (enc === "gzip" || enc === "x-gzip") return res.pipe(createGunzip());
    if (enc === "br") return res.pipe(createBrotliDecompress());
    if (enc === "deflate") return res.pipe(createInflate());
    return res;
}

function defaultHttpGetJson(urlStr, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const mod = url.protocol === "https:" ? httpsReq : httpReq;
        const req = mod(
            {
                hostname: url.hostname,
                port: url.port || (url.protocol === "https:" ? 443 : 80),
                path: url.pathname + url.search,
                method: "GET",
                family: 4,
                agent: url.protocol === "https:" ? _httpsAgent : _httpAgent,
                headers: { Accept: "application/json", "Accept-Encoding": "gzip, deflate, br", ...headers },
            },
            (res) => {
                const stream = decodeResponseStream(res);
                const chunks = [];
                stream.on("data", (c) => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
                stream.on("error", (err) => reject(err));
                stream.on("end", () => {
                    const data = Buffer.concat(chunks).toString("utf8");
                    if (res.statusCode >= 400) {
                        const err = new Error(`HTTP ${res.statusCode}`);
                        err.httpStatus = res.statusCode;
                        const retryAfterRaw = res.headers?.["retry-after"];
                        const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : null;
                        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
                            err.retryAfterSec = retryAfterSec;
                        }
                        return reject(err);
                    }
                    try {
                        resolve(JSON.parse(data));
                    } catch {
                        reject(new Error("Invalid JSON from provider"));
                    }
                });
            },
        );
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            reject(new Error("Timeout"));
        });
        req.on("error", (err) => reject(err));
        req.end();
    });
}

async function fetchProviderCatalog(cfg, {
    fetchJson = defaultHttpGetJson,
    now = () => Date.now(),
    ttlMs = POSITIVE_TTL_MS,
    negativeTtlMs = NEGATIVE_TTL_MS,
    staleTtlMs = STALE_TTL_MS,
    timeoutMs = REQUEST_TIMEOUT_MS,
    logErrors = false,
    fresh = false,
} = {}) {
    if (!cfg?.baseUrl || !cfg?.listEndpoint) return null;
    const key = buildEndpointCacheKey(cfg);
    const cached = _providerCatalogCache.get(key);
    const tsNow = now();

    // Tôn trọng thời gian backoff khi provider vừa trả HTTP 429 (tránh bị khóa IP/key
    // và giữ nguyên cache tồn kho gần nhất thay vì báo nhầm hết hàng).
    const backoffUntil = _providerBackoffUntil.get(key) || 0;
    if (backoffUntil > tsNow) {
        return cached?.products ?? null;
    }

    const refresh = () => {
        if (_inFlight.has(key)) return _inFlight.get(key);
        const promise = (async () => {
            try {
                const url = appendProviderQueryAuth(`${cfg.baseUrl}${cfg.listEndpoint}`, cfg);
                const headers = buildProviderHeaders({ ...cfg, includeJsonContentType: false });
                const json = await fetchJson(url, headers, timeoutMs);
                const products = extractProviderProductList(json);
                _providerBackoffUntil.delete(key);
                _providerCatalogCache.set(key, {
                    products,
                    ts: now(),
                    ttl: Number.isFinite(Number(ttlMs)) ? Math.max(0, Number(ttlMs)) : POSITIVE_TTL_MS,
                });
                return products;
            } catch (err) {
                const isRateLimited = Number(err?.httpStatus) === 429 || /\bHTTP\s*429\b/i.test(String(err?.message || ""));
                if (isRateLimited) {
                    const retryMs = Math.max(
                        DEFAULT_RATE_LIMIT_BACKOFF_MS,
                        (Number(err?.retryAfterSec) || 60) * 1000,
                    );
                    _providerBackoffUntil.set(key, now() + retryMs);
                    if (logErrors) {
                        console.warn(`[api-stock] HTTP 429 rate-limited (${cfg.baseUrl}${cfg.listEndpoint}), backing off ${Math.round(retryMs / 1000)}s`);
                    }
                    return _providerCatalogCache.get(key)?.products ?? null;
                }
                if (logErrors) {
                    console.warn(`[api-stock] fetch failed (${cfg.baseUrl}${cfg.listEndpoint}): ${err?.message || err}`);
                }
                const existing = _providerCatalogCache.get(key);
                if (!existing || existing.products === null) {
                    _providerCatalogCache.set(key, {
                        products: null,
                        ts: now(),
                        ttl: Number.isFinite(Number(negativeTtlMs)) ? Math.max(0, Number(negativeTtlMs)) : NEGATIVE_TTL_MS,
                    });
                    return null;
                }
                return existing.products;
            } finally {
                _inFlight.delete(key);
            }
        })();
        _inFlight.set(key, promise);
        return promise;
    };

    if (!fresh && cached) {
        const age = tsNow - cached.ts;
        if (age >= 0 && age < cached.ttl) {
            return cached.products;
        }
        const maxStale = Math.max(cached.ttl, Number(staleTtlMs) || 0);
        if (cached.products !== null && age >= 0 && age < maxStale) {
            refresh().catch(() => {});
            return cached.products;
        }
    }

    return refresh();
}

function resolveMatchFromCatalog(catalog, cfg) {
    if (!Array.isArray(catalog) || !cfg) return { stock: null, item: null };
    if (catalog.length === 0) return { stock: null, item: null };
    const found = findMatchingProviderProduct(catalog, {
        providerProductId: cfg.providerProductId,
        providerProductCode: cfg.providerProductCode,
        idField: cfg.idField,
    });
    if (!found) return { stock: 0, item: null };
    return {
        stock: extractProviderStockCount(found, { stockField: cfg.stockField }),
        item: found,
    };
}

/**
 * Lấy đồng thời tồn kho live và bản ghi gốc từ catalog cho nhiều sản phẩm `API_CALL`
 * trong cùng 1 lượt gom request theo provider endpoint (0 thêm request HTTP cho watcher).
 */
export async function getApiCallCatalogSnapshot(products = [], opts = {}) {
    const stockById = new Map();
    const itemById = new Map();
    if (!Array.isArray(products) || !products.length) return { stockById, itemById };

    const tracked = [];
    const uniqueCfgs = new Map();

    for (const product of products) {
        if (!product || product.deliveryMode !== "API_CALL") continue;
        const cfg = parseApiCallConfig(product);
        if (!cfg || !cfg.baseUrl || !cfg.listEndpoint || (!cfg.providerProductId && !cfg.providerProductCode)) {
            stockById.set(product.id, null);
            continue;
        }
        const key = buildEndpointCacheKey(cfg);
        if (!uniqueCfgs.has(key)) uniqueCfgs.set(key, cfg);
        tracked.push({ product, cfg, key });
    }

    if (!tracked.length) return { stockById, itemById };

    const catalogsByKey = new Map();
    await Promise.all(
        Array.from(uniqueCfgs.entries()).map(async ([key, cfg]) => {
            const catalog = await fetchProviderCatalog(cfg, opts);
            catalogsByKey.set(key, catalog);
        }),
    );

    for (const { product, cfg, key } of tracked) {
        const catalog = catalogsByKey.get(key);
        const { stock, item } = resolveMatchFromCatalog(catalog, cfg);
        stockById.set(product.id, stock);
        if (item) itemById.set(product.id, item);
    }
    return { stockById, itemById };
}

/**
 * Lấy tồn kho live cho nhiều sản phẩm `API_CALL` cùng lúc, gom request theo provider endpoint.
 * Trả về Map<productId, number | null> (null = provider không báo tồn kho hoặc lỗi tạm thời).
 */
export async function getApiCallStockCounts(products = [], opts = {}) {
    const { stockById } = await getApiCallCatalogSnapshot(products, opts);
    return stockById;
}

/**
 * Lấy tồn kho live cho 1 sản phẩm `API_CALL` (dùng cache 15s theo endpoint provider).
 */
export async function getApiCallStockCount(product, opts = {}) {
    if (!product || product.deliveryMode !== "API_CALL") return null;
    const map = await getApiCallStockCounts([product], opts);
    return map.get(product.id) ?? null;
}

/**
 * Làm ấm cache tồn kho live cho các sản phẩm API_CALL ngay khi khởi động.
 */
export async function warmApiCallStock(products = [], opts = {}) {
    return getApiCallStockCounts(products, opts).catch(() => new Map());
}

/**
 * Xoá cache tồn kho của provider (gọi sau khi mua xong hoặc provider báo hết hàng).
 */
export function invalidateApiCallStockCache(productOrConfig = null) {
    if (!productOrConfig) {
        _providerCatalogCache.clear();
        _providerBackoffUntil.clear();
        return;
    }
    const cfg = parseApiCallConfig(productOrConfig);
    if (!cfg || !cfg.baseUrl || !cfg.listEndpoint) {
        _providerCatalogCache.clear();
        _providerBackoffUntil.clear();
        return;
    }
    const key = buildEndpointCacheKey(cfg);
    _providerCatalogCache.delete(key);
    _providerBackoffUntil.delete(key);
}
