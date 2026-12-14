import { createHash } from "node:crypto";
import { request as httpsReq, Agent as HttpsAgent } from "node:https";
import { request as httpReq, Agent as HttpAgent } from "node:http";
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
const REQUEST_TIMEOUT_MS = 4_500;

const _httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
const _httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });

// Cache danh sách sản phẩm theo endpoint provider + thông tin xác thực để mở catalog
// hay bấm sản phẩm liên tục chỉ tốn 1 GET mỗi 15s và chia sẻ chung in-flight request.
const _providerCatalogCache = new Map();
const _inFlight = new Map();

function buildEndpointCacheKey(cfg) {
    return createHash("sha256")
        .update([cfg.baseUrl, cfg.listEndpoint, cfg.authMode, cfg.customHeaders, cfg.apiKey].join("\0"))
        .digest("hex");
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
                agent: url.protocol === "https:" ? _httpsAgent : _httpAgent,
                headers: { Accept: "application/json", ...headers },
            },
            (res) => {
                let data = "";
                res.on("data", (c) => { data += c; });
                res.on("end", () => {
                    if (res.statusCode >= 400) {
                        return reject(new Error(`HTTP ${res.statusCode}`));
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

    const refresh = () => {
        if (_inFlight.has(key)) return _inFlight.get(key);
        const promise = (async () => {
            try {
                const url = appendProviderQueryAuth(`${cfg.baseUrl}${cfg.listEndpoint}`, cfg);
                const headers = buildProviderHeaders({ ...cfg, includeJsonContentType: false });
                const json = await fetchJson(url, headers, timeoutMs);
                const products = extractProviderProductList(json);
                _providerCatalogCache.set(key, {
                    products,
                    ts: now(),
                    ttl: Number.isFinite(Number(ttlMs)) ? Math.max(0, Number(ttlMs)) : POSITIVE_TTL_MS,
                });
                return products;
            } catch (err) {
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

function resolveCountFromCatalog(catalog, cfg) {
    if (!Array.isArray(catalog) || !cfg) return null;
    if (catalog.length === 0) return null;
    const found = findMatchingProviderProduct(catalog, {
        providerProductId: cfg.providerProductId,
        providerProductCode: cfg.providerProductCode,
        idField: cfg.idField,
    });
    if (!found) return 0;
    return extractProviderStockCount(found, { stockField: cfg.stockField });
}

/**
 * Lấy tồn kho live cho nhiều sản phẩm `API_CALL` cùng lúc, gom request theo provider endpoint.
 * Trả về Map<productId, number | null> (null = provider không báo tồn kho hoặc lỗi tạm thời).
 */
export async function getApiCallStockCounts(products = [], opts = {}) {
    const result = new Map();
    if (!Array.isArray(products) || !products.length) return result;

    const tracked = [];
    const uniqueCfgs = new Map();

    for (const product of products) {
        if (!product || product.deliveryMode !== "API_CALL") continue;
        const cfg = parseApiCallConfig(product);
        if (!cfg || !cfg.baseUrl || !cfg.listEndpoint || (!cfg.providerProductId && !cfg.providerProductCode)) {
            result.set(product.id, null);
            continue;
        }
        const key = buildEndpointCacheKey(cfg);
        if (!uniqueCfgs.has(key)) uniqueCfgs.set(key, cfg);
        tracked.push({ product, cfg, key });
    }

    if (!tracked.length) return result;

    const catalogsByKey = new Map();
    await Promise.all(
        Array.from(uniqueCfgs.entries()).map(async ([key, cfg]) => {
            const catalog = await fetchProviderCatalog(cfg, opts);
            catalogsByKey.set(key, catalog);
        }),
    );

    for (const { product, cfg, key } of tracked) {
        const catalog = catalogsByKey.get(key);
        result.set(product.id, resolveCountFromCatalog(catalog, cfg));
    }
    return result;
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
        return;
    }
    const cfg = parseApiCallConfig(productOrConfig);
    if (!cfg || !cfg.baseUrl || !cfg.listEndpoint) {
        _providerCatalogCache.clear();
        return;
    }
    _providerCatalogCache.delete(buildEndpointCacheKey(cfg));
}
