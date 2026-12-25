/**
 * Helper thuần cho kết nối nhà cung cấp API (`API_CALL` / `/admin-new/api-connections`).
 * Dùng chung giữa `src/api-routes.js` (fetch catalog/import) và `src/delivery.js` (giao hàng).
 */

const FAILURE_STATUSES = new Set(["error", "failed", "fail"]);
const DEFINITIVE_REJECTION_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 422, 429]);
const INSUFFICIENT_BALANCE_ERROR_CODES = new Set([
    "INSUFFICIENT_BALANCE",
    "INSUFFICIENT_DONATE_CREDITS",
    "INSUFFICIENT_CREDITS",
    "INSUFFICIENT_FUNDS",
    "INSUFFICIENT_VND",
    "INSUFFICIENT_USDT",
    "LOW_BALANCE",
    "NOT_ENOUGH_BALANCE",
    "NOT_ENOUGH_CREDITS",
    "BALANCE_INSUFFICIENT",
]);
const PROVIDER_BUSY_ERROR_CODES = new Set([
    "SUPPLIER_ORDER_PENDING",
    "SUPPLIER_BUSY",
    "PROVIDER_BUSY",
    "CONCURRENT_ORDER",
    "RATE_LIMITED",
    "TOO_MANY_REQUESTS",
]);
const SAFE_409_ERROR_CODES = new Set([
    ...INSUFFICIENT_BALANCE_ERROR_CODES,
    ...PROVIDER_BUSY_ERROR_CODES,
    "OUT_OF_STOCK",
    "INSUFFICIENT_STOCK",
    "PRODUCT_NOT_FOUND",
    "UNKNOWN_PRODUCT",
    "UNPRICED",
    "PREORDER_LIMIT",
    "BLOCKED",
    "PRODUCT_INACTIVE",
    "PRODUCT_DISABLED",
    "INVALID_QUANTITY",
    "VALIDATION_ERROR",
    "BAD_REQUEST",
    "UNAUTHORIZED",
    "FORBIDDEN",
]);
const INSUFFICIENT_BALANCE_MSG_RE = /insufficient[_\s-]?(wallet[_\s-]?)?(balance|funds|donate[_\s-]?credits?|credits?)|not[_\s-]?enough[_\s-]?(wallet[_\s-]?)?(balance|funds|credits?)|(wallet[_\s-]?)?balance\s+is\s+not\s+enough|low[_\s-]?balance|balance[_\s-]?insufficient|số\s*dư(\s*ví)?\s*không\s*đủ|không\s*đủ\s*(số\s*dư|tiền(\s*trong\s*ví)?|credit)|so\s*du(\s*vi)?\s*khong\s*du|khong\s*du\s*(so\s*du|tien(\s*trong\s*vi)?|credit)|ví\s*không\s*đủ|vi\s*khong\s*du/i;
const PROVIDER_BUSY_MSG_RE = /hang\s+vua\s+duoc\s+mua|hàng\s+vừa\s+được\s+mua|stock\s+was\s+just\s+purchased|purchased\s+by\s+another\s+buyer/i;
const AMBIGUOUS_ERROR_CODES = new Set([
    "DUPLICATE_ORDER",
    "DUPLICATE_IDEMPOTENCY_KEY",
    "IDEMPOTENCY_CONFLICT",
    "ALREADY_EXISTS",
    "ORDER_EXISTS",
]);
const IDEMPOTENCY_ALLOWED_RE = /[^A-Za-z0-9_.:-]/g;
const FALLBACK_STOCK_FIELDS = ["available_quantity", "available_stock", "stock", "quantity", "available", "qty", "remain", "remaining"];

/**
 * Xây HTTP headers gửi sang nhà cung cấp API, hỗ trợ authMode + customHeaders.
 */
export function buildProviderHeaders({
    apiKey = "",
    authMode = "bearer",
    customHeaders = "",
    includeJsonContentType = false,
} = {}) {
    const headers = { Accept: "application/json" };
    if (includeJsonContentType) {
        headers["Content-Type"] = "application/json";
    }

    const key = String(apiKey || "").trim();
    if (key) {
        if (authMode === "bearer") headers["Authorization"] = `Bearer ${key}`;
        else if (authMode === "plain") headers["Authorization"] = key;
        else if (authMode === "x-api-key") headers["X-Api-Key"] = key;
    }

    if (customHeaders) {
        String(customHeaders)
            .split(/\r?\n/)
            .forEach((line) => {
                const idx = line.indexOf(":");
                if (idx <= 0) return;
                const k = line.slice(0, idx).trim();
                const v = line.slice(idx + 1).trim();
                if (k && v) headers[k] = v;
            });
    }

    return headers;
}

/**
 * Gắn query param `api_key` nếu `authMode === "query"`.
 */
export function appendProviderQueryAuth(urlStr, { apiKey = "", authMode = "bearer" } = {}) {
    const base = String(urlStr || "");
    const key = String(apiKey || "").trim();
    if (authMode !== "query" || !key) return base;
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}api_key=${encodeURIComponent(key)}`;
}

/**
 * Trích mảng sản phẩm từ payload danh sách sản phẩm của provider.
 */
export function extractProviderProductList(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== "object") return [];
    const arr = data.data || data.products || data.items || data.result || data.services || data.list || [];
    return Array.isArray(arr) ? arr : [];
}

/**
 * Xác định giao thức API của provider ("standard" | "teleshop" | "mrdev" | "telehub" | "bunnies" | "tfymmo" | "canboso").
 */
export function detectProviderApiFormat({ apiFormat = "", purchaseEndpoint = "", listEndpoint = "", baseUrl = "" } = {}) {
    const explicit = String(apiFormat || "").trim().toLowerCase();
    const purchase = String(purchaseEndpoint || "");
    const list = String(listEndpoint || "");
    const base = String(baseUrl || "");

    if (explicit === "canboso") return "canboso";
    if (/canboso\.com/i.test(base) || /\/api\/v2\/telegram-buyer\/purchase\b/i.test(purchase)) return "canboso";
    if (/\/api\/v2\/telegram-buyer\/products\b/i.test(list) && /\/purchase\b/i.test(purchase)) return "canboso";

    if (explicit === "bunnies") return "bunnies";
    if (/bunnies-shop-bot\.workers\.dev/i.test(base)) return "bunnies";

    if (explicit === "tfymmo") return "tfymmo";
    if (/api\.tfymmo\.com/i.test(base) || /\/v1\/buyer\/orders\b/i.test(purchase)) return "tfymmo";
    if (/\/v1\/buyer\/products\b/i.test(list) && /\/orders\b/i.test(purchase)) return "tfymmo";

    if (explicit === "telehub") return "telehub";
    if (/\/api\/v1\/telehub\/buy\b/i.test(purchase)) return "telehub";
    if (/\/api\/v1\/telehub\/products\b/i.test(list) && /\/buy\b/i.test(purchase)) return "telehub";

    if (explicit === "mrdev") return "mrdev";
    if (explicit === "teleshop") return "teleshop";
    if (explicit === "standard") return "standard";

    if (/\/api\/v1\/shop\/buy\b/i.test(purchase)) return "mrdev";
    if (/\/api\/v1\/shop\/products\b/i.test(list) && /\/buy\b/i.test(purchase)) return "mrdev";
    if (/\/api\/v1\/orders\b/i.test(purchase)) return "teleshop";
    if (/\/api\/v1\/products\b/i.test(list) && /\/orders\b/i.test(purchase)) return "teleshop";
    return "standard";
}

/**
 * Tạo Idempotency-Key hợp lệ (8–128 ký tự `[A-Za-z0-9_.:-]`) theo chuẩn TeleShop / Bunnies API v1.
 * Khi lần gọi trước đã bị từ chối đồng bộ (vd. 400 Insufficient balance lúc chưa nạp nguồn),
 * `attempt > 0` gắn hậu tố `:r<attempt>` để tránh upstream phát lại kết quả lỗi 400 cũ đã cache.
 */
export function buildTeleShopIdempotencyKey(orderId, attempt = 0) {
    const clean = String(orderId || "").replace(IDEMPOTENCY_ALLOWED_RE, "");
    const base = clean ? `viesop:${clean}` : "viesop:order";
    const retryNum = Math.max(0, Math.floor(Number(attempt) || 0));
    const raw = retryNum > 0 ? `${base}:r${retryNum}` : base;
    const padded = raw.length >= 8 ? raw : `${raw}_00000000`.slice(0, 8);
    return padded.slice(0, 128);
}

/**
 * Tìm sản phẩm khớp trong response danh sách từ provider.
 */
export function findMatchingProviderProduct(products, { providerProductId = "", providerProductCode = "", idField = "" } = {}) {
    if (!Array.isArray(products) || !products.length) return null;
    const targets = new Set(
        [providerProductId, providerProductCode]
            .map((v) => String(v ?? "").trim())
            .filter(Boolean),
    );
    if (!targets.size) return null;

    return products.find((p) => {
        if (!p || typeof p !== "object") return false;
        const candidates = [idField ? p[idField] : undefined, p.code, p.product, p._id, p.id];
        return candidates.some((c) => c !== undefined && c !== null && targets.has(String(c).trim()));
    }) || null;
}

/**
 * Chuẩn hóa cấu hình API_CALL từ `product` hoặc JSON payload để dùng chung cho
 * kiểm tra tồn kho live (`listEndpoint`) và giao hàng (`purchaseEndpoint`).
 */
export function parseApiCallConfig(productOrConfig) {
    if (!productOrConfig) return null;
    let raw = productOrConfig;
    if (typeof raw === "object" && "deliveryMode" in raw) {
        if (raw.deliveryMode !== "API_CALL") return null;
        raw = raw.payload;
    }
    if (typeof raw === "string") {
        try { raw = JSON.parse(raw || "{}"); } catch { return null; }
    }
    if (!raw || typeof raw !== "object") return null;

    const baseUrl = String(raw.baseUrl || "").trim().replace(/\/$/, "");
    const listEndpoint = String(raw.listEndpoint || "").trim();
    const purchaseEndpoint = String(raw.purchaseEndpoint || "").trim();
    const apiFormat = detectProviderApiFormat({
        apiFormat: raw.apiFormat,
        purchaseEndpoint,
        listEndpoint,
        baseUrl,
    });
    const explicitIdField = String(raw.idField || "").trim();
    const idField = explicitIdField || (
        apiFormat === "mrdev"
            ? "product"
            : apiFormat === "canboso"
                ? "productId"
                : apiFormat === "telehub" || apiFormat === "bunnies" || apiFormat === "tfymmo"
                    ? "id"
                    : ""
    );
    const explicitStockField = String(raw.stockField || "").trim();
    const stockField = explicitStockField || (
        apiFormat === "canboso"
            ? "availability.available"
            : apiFormat === "bunnies"
                ? "available_stock"
                : apiFormat === "teleshop" || apiFormat === "telehub" || apiFormat === "tfymmo"
                    ? "stock"
                    : apiFormat === "mrdev"
                        ? "available_quantity"
                        : ""
    );
    const explicitBalanceEndpoint = String(raw.balanceEndpoint || "").trim();
    const balanceEndpoint = explicitBalanceEndpoint || (
        apiFormat === "canboso"
            ? "/api/v2/telegram-buyer/balance"
            : apiFormat === "bunnies"
                ? "/api/v1/profile"
                : apiFormat === "tfymmo"
                    ? "/v1/buyer/wallet"
                    : apiFormat === "teleshop"
                        ? "/api/v1/balance"
                        : apiFormat === "mrdev"
                            ? "/api/v1/me"
                            : apiFormat === "telehub"
                                ? "/api/v1/telehub/user"
                                : ""
    );

    const productType = raw.productType ? String(raw.productType).trim().toLowerCase() : "";
    const purchaseRequirements = raw.purchaseRequirements && typeof raw.purchaseRequirements === "object"
        ? raw.purchaseRequirements
        : null;

    return {
        providerId: raw.providerId ? String(raw.providerId).trim() : "",
        providerProductId: raw.providerProductId !== undefined && raw.providerProductId !== null
            ? String(raw.providerProductId).trim()
            : "",
        providerProductCode: raw.providerProductCode ? String(raw.providerProductCode).trim() : "",
        idField,
        stockField,
        baseUrl,
        listEndpoint,
        purchaseEndpoint,
        balanceEndpoint,
        apiFormat,
        ...(productType ? { productType } : {}),
        ...(purchaseRequirements ? { purchaseRequirements } : {}),
        currency: String(raw.currency || "VND").trim() || "VND",
        apiKey: String(raw.apiKey || "").trim(),
        authMode: String(raw.authMode || "bearer").trim() || "bearer",
        customHeaders: String(raw.customHeaders || ""),
    };
}

/**
 * Xác định thông tin bổ sung mà khách cần nhập trước khi đặt hàng API_CALL
 * (vd. canboso `slot` cần `customer_email`, `upgrade_account` cần `customer_accounts`).
 */
export function getApiPurchaseRequirements(productOrConfig) {
    const cfg = parseApiCallConfig(productOrConfig);
    if (!cfg) return null;
    const reqs = cfg.purchaseRequirements || {};
    const pType = String(cfg.productType || "").toLowerCase();
    if (pType === "slot" || reqs.customerEmail === true) {
        return {
            needsCustomerEmail: true,
            needsCustomerAccounts: false,
            quantityFixed: Number(reqs.quantityFixed) > 0 ? Number(reqs.quantityFixed) : 1,
            productType: pType || "slot",
        };
    }
    if (pType === "upgrade_account" || reqs.customerAccounts === true) {
        return {
            needsCustomerEmail: false,
            needsCustomerAccounts: true,
            quantityFixed: Number(reqs.quantityFixed) > 0 ? Number(reqs.quantityFixed) : null,
            productType: pType || "upgrade_account",
        };
    }
    return null;
}

/**
 * Trích metadata theo dõi đơn bất đồng bộ (`waiting_seller`) từ response mua hàng
 * (vd. Canboso `slot` / `upgrade_account` trả `status: "paid"`, `fulfillmentStatus: "waiting_seller"`).
 */
export function extractApiAsyncFulfillmentMeta(data, config = {}) {
    if (!data || typeof data !== "object" || data.success === false || data.ok === false) return null;
    if (detectProviderApiFormat(config) !== "canboso") return null;

    const orderObj = data.order;
    if (!orderObj || typeof orderObj !== "object") return null;
    const orderCode = String(orderObj.orderCode || "").trim();
    if (!orderCode) return null;

    const statusLower = String(orderObj.status || "").trim().toLowerCase();
    const fulfillLower = String(orderObj.fulfillmentStatus || "").trim().toLowerCase();
    const isAsyncPending = statusLower === "paid"
        || fulfillLower === "waiting_seller"
        || fulfillLower === "processing"
        || fulfillLower === "pending";
    if (!isAsyncPending || statusLower === "completed" || fulfillLower === "invited") {
        return null;
    }

    const customerTarget = String(
        orderObj.customerEmail
        || (Array.isArray(orderObj.customerAccounts) ? orderObj.customerAccounts.join(", ") : "")
        || "",
    ).trim();

    return {
        providerFormat: "canboso",
        providerOrderCode: orderCode,
        providerOrderStatus: "WAITING_SELLER",
        providerProductType: String(orderObj.productType || config.productType || "slot").trim().toLowerCase(),
        providerCustomerTarget: customerTarget,
    };
}

function readStockValueByKey(found, key) {
    if (!found || typeof found !== "object" || !key) return { found: false, value: undefined };
    if (key in found) {
        const val = found[key];
        if (key === "availability" && val && typeof val === "object" && "available" in val) {
            return { found: true, value: val.available };
        }
        return { found: true, value: val };
    }
    if (key.includes(".")) {
        const parts = key.split(".");
        let cur = found;
        for (const part of parts) {
            if (!cur || typeof cur !== "object" || !(part in cur)) {
                return { found: false, value: undefined };
            }
            cur = cur[part];
        }
        return { found: true, value: cur };
    }
    return { found: false, value: undefined };
}

function parseStockValue(sv) {
    if (sv === null || sv === false || sv === "false") return 0;
    if (typeof sv === "boolean") return sv ? null : 0;

    const text = String(sv).trim();
    if (text === "" || Number.isNaN(Number(text))) return null;
    return Math.max(0, Math.floor(Number(text)));
}

/**
 * Rút ra số lượng tồn kho nguyên (`>= 0`) từ item tìm được trong catalog provider,
 * hoặc `null` nếu provider không cung cấp số liệu tồn kho (vd. boolean true / không cấu hình stockField).
 */
export function extractProviderStockCount(found, { stockField = "" } = {}) {
    if (!found || typeof found !== "object") return null;
    if (found.active === 0 || found.active === false) return 0;
    if (found.visible === false || found.visible === 0) return 0;
    if (found.in_stock === false || found.in_stock === 0) return 0;

    const key = String(stockField || "").trim();
    if (key) {
        const direct = readStockValueByKey(found, key);
        if (direct.found) return parseStockValue(direct.value);
    }

    if (found.availability && typeof found.availability === "object" && "available" in found.availability) {
        const parsed = parseStockValue(found.availability.available);
        if (parsed !== null) return parsed;
    }

    for (const fallbackKey of FALLBACK_STOCK_FIELDS) {
        if (!(fallbackKey in found)) continue;
        const parsed = parseStockValue(found[fallbackKey]);
        if (parsed !== null) return parsed;
    }
    return null;
}

/**
 * Kiểm tra tồn kho thực tế của item tìm được từ provider trước khi gọi mua.
 */
export function evaluateProviderStock(found, { quantity = 1, stockField = "" } = {}) {
    if (!found || typeof found !== "object") return { outOfStock: false };
    if (found.active === 0 || found.active === false || found.visible === false || found.visible === 0) {
        return { outOfStock: true, reason: "inactive" };
    }
    if (found.in_stock === false || found.in_stock === 0) {
        return { outOfStock: true, reason: "empty" };
    }
    const key = String(stockField || "").trim();
    if (!key) return { outOfStock: false };
    const resolved = readStockValueByKey(found, key);
    if (!resolved.found) return { outOfStock: false };

    const sv = resolved.value;
    if (sv === null || sv === false || sv === "false") {
        return { outOfStock: true, reason: "empty" };
    }
    if (typeof sv === "boolean") {
        return { outOfStock: !sv, reason: sv ? undefined : "empty" };
    }
    const num = extractProviderStockCount(found, { stockField: key });
    const qty = Math.max(1, Math.floor(Number(quantity) || 1));
    if (num !== null && num < qty) {
        return { outOfStock: true, available: num, reason: "insufficient" };
    }
    return { outOfStock: false };
}

/**
 * Sản phẩm có số lượng tồn kho hữu hạn cần hiển thị `[N]` / `[Hết]` và chặn theo số lượng hay không.
 */
export function hasTrackedStockCount(product, stockCount = null) {
    return product?.deliveryMode === "STOCK_LINES" || (stockCount !== null && stockCount !== undefined);
}

/**
 * Trạng thái còn hàng hợp nhất cho mọi chế độ giao (`STOCK_LINES`, `API_CALL`, `TEXT`, `FILE`, ...).
 */
export function isProductInStock(product, stockCount = null) {
    if (product?.deliveryMode === "STOCK_LINES") {
        return Number(stockCount) > 0;
    }
    if (stockCount !== null && stockCount !== undefined) {
        return Number(stockCount) > 0;
    }
    return true;
}

function hasHeaderCaseInsensitive(headers, name) {
    const lower = String(name || "").toLowerCase();
    return Object.keys(headers || {}).some((k) => k.toLowerCase() === lower);
}

/**
 * Xác định thứ tự đơn vị tiền tệ cần thử khi gọi mua tại upstream provider.
 * Với provider tách 2 ví độc lập (Bunnies Shop / Telehub: VND + USDT), khi ví ưu tiên
 * báo thiếu số dư (HTTP 400 Insufficient balance), hệ thống tự động fallback sang ví còn lại.
 */
export function resolveProviderPurchaseCurrencies({ config = {}, foundProduct = null } = {}) {
    const format = detectProviderApiFormat(config);
    if (format !== "bunnies" && format !== "telehub" && format !== "tfymmo") {
        return [undefined];
    }

    const rawPref = String(config.currency || "VND").trim().toUpperCase();
    const preferred = rawPref === "USDT" || rawPref === "USD" ? "USDT" : "VND";
    if (config.strictCurrency === true) {
        return [preferred];
    }
    const alternate = preferred === "VND" ? "USDT" : "VND";

    if (format === "tfymmo" && foundProduct && typeof foundProduct === "object") {
        const hasVnd = Number(foundProduct.priceCtvVnd || foundProduct.priceBotVnd || foundProduct.price_vnd || foundProduct.price) > 0;
        const hasUsdt = Number(foundProduct.priceUsdtCents || foundProduct.price_usdt) > 0;
        if (hasVnd || hasUsdt) {
            const ordered = [preferred, alternate].filter((c) => (c === "USDT" ? hasUsdt : hasVnd));
            if (ordered.length > 0) return ordered;
        }
    }

    if (Array.isArray(foundProduct?.available_currencies) && foundProduct.available_currencies.length > 0) {
        const allowed = new Set(
            foundProduct.available_currencies
                .map((c) => String(c || "").trim().toUpperCase())
                .map((c) => (c === "USD" ? "USDT" : c))
                .filter((c) => c === "VND" || c === "USDT"),
        );
        const ordered = [preferred, alternate].filter((c) => allowed.has(c));
        if (ordered.length > 0) return ordered;
    }

    if (foundProduct && typeof foundProduct === "object") {
        const hasVnd = Number(foundProduct.price_vnd ?? foundProduct.price) > 0;
        const hasUsdt = Number(foundProduct.price_usdt) > 0;
        if (hasVnd || hasUsdt) {
            const ordered = [preferred, alternate].filter((c) => (c === "USDT" ? hasUsdt : hasVnd));
            if (ordered.length > 0) return ordered;
        }
    }

    return [preferred, alternate];
}

/**
 * Tạo URL, headers và JSON body cho request mua hàng tại upstream provider.
 */
export function buildProviderPurchaseRequest({
    config = {},
    order = {},
    orderCode = "",
    foundProduct = null,
    attempt = null,
    currencyOverride = "",
} = {}) {
    const baseUrl = String(config.baseUrl || "").replace(/\/$/, "");
    const purchaseEndpoint = String(config.purchaseEndpoint || "/orders");
    const url = appendProviderQueryAuth(`${baseUrl}${purchaseEndpoint}`, config);
    const headers = buildProviderHeaders({ ...config, includeJsonContentType: true });
    const format = detectProviderApiFormat(config);
    const quantity = Math.max(1, Math.floor(Number(order?.quantity) || 1));
    const effectiveAttempt = attempt !== null && attempt !== undefined ? attempt : (order?.apiCallAttempt ?? 0);

    if (format === "canboso") {
        if (!hasHeaderCaseInsensitive(headers, "idempotency-key")) {
            headers["Idempotency-Key"] = buildTeleShopIdempotencyKey(order?.id || orderCode, effectiveAttempt);
        }
        const productId = String(
            config.providerProductId || foundProduct?.productId || config.providerProductCode || "",
        ).trim();
        if (!productId) {
            const err = new Error("Thiếu product_id để gọi Canboso API v2");
            err.providerRejected = true;
            throw err;
        }
        const reqs = getApiPurchaseRequirements(foundProduct ? { ...config, productType: foundProduct.productType || config.productType, purchaseRequirements: foundProduct.purchaseRequirements || config.purchaseRequirements } : config);
        const input = order?.providerCustomerInput;
        if (reqs?.needsCustomerEmail) {
            const email = String(typeof input === "string" ? input : (input?.email || input?.customer_email || "")).trim();
            if (!email) {
                const err = new Error("Thiếu Gmail khách hàng để mua gói slot trên Canboso");
                err.providerRejected = true;
                throw err;
            }
            return {
                format,
                url,
                headers,
                body: { product_id: productId, quantity: 1, customer_email: email },
            };
        }
        if (reqs?.needsCustomerAccounts) {
            const rawList = Array.isArray(input)
                ? input
                : Array.isArray(input?.accounts)
                    ? input.accounts
                    : typeof input === "string"
                        ? input.split(/\r?\n|,/)
                        : [];
            const accounts = [...new Set(rawList.map((v) => String(v || "").trim()).filter(Boolean))];
            if (!accounts.length) {
                const err = new Error("Thiếu tài khoản / username bot để đặt dịch vụ trên Canboso");
                err.providerRejected = true;
                throw err;
            }
            return {
                format,
                url,
                headers,
                body: { product_id: productId, quantity: accounts.length, customer_accounts: accounts },
            };
        }
        return {
            format,
            url,
            headers,
            body: { product_id: productId, quantity },
        };
    }

    if (format === "tfymmo") {
        const productId = String(
            config.providerProductId || foundProduct?.id || config.providerProductCode || "",
        ).trim();
        if (!productId) {
            throw new Error("Thiếu productId để gọi tfymmo Buyer API");
        }
        const rawCurrency = String(currencyOverride || config.currency || "VND").trim().toUpperCase();
        const currency = rawCurrency === "USDT" || rawCurrency === "USD" ? "USDT" : "VND";
        const requestId = buildTeleShopIdempotencyKey(order?.id || orderCode, effectiveAttempt).slice(0, 80);
        return {
            format,
            url,
            headers,
            body: {
                productId,
                qty: quantity,
                requestId,
                currency,
                allowPreorder: false,
            },
        };
    }

    if (format === "bunnies") {
        if (!hasHeaderCaseInsensitive(headers, "idempotency-key")) {
            headers["Idempotency-Key"] = buildTeleShopIdempotencyKey(order?.id || orderCode, effectiveAttempt);
        }
        const rawId = config.providerProductId ?? foundProduct?.id ?? config.providerProductCode ?? "";
        const categoryId = Number(String(rawId).trim());
        if (!Number.isSafeInteger(categoryId) || categoryId <= 0) {
            throw new Error("Thiếu category_id (ID sản phẩm số nguyên dương) để gọi Bunnies Shop API");
        }
        const rawCurrency = String(currencyOverride || config.currency || "VND").trim().toUpperCase();
        const currency = rawCurrency === "USDT" || rawCurrency === "USD" ? "USDT" : "VND";
        return {
            format,
            url,
            headers,
            body: { category_id: categoryId, quantity, currency },
        };
    }

    if (format === "telehub") {
        const rawId = config.providerProductId ?? foundProduct?.id ?? config.providerProductCode ?? "";
        const productId = Number(String(rawId).trim());
        if (!Number.isInteger(productId) || productId <= 0) {
            throw new Error("Thiếu product_id hợp lệ để gọi Telehub API");
        }
        const rawCurrency = String(currencyOverride || config.currency || "vnd").trim().toLowerCase();
        const currency = rawCurrency === "usdt" || rawCurrency === "usd" ? "usdt" : "vnd";
        return {
            format,
            url,
            headers,
            body: { product_id: productId, quantity, currency },
        };
    }

    if (format === "mrdev") {
        const productKey = String(
            config.providerProductCode || foundProduct?.product || config.providerProductId || "",
        ).trim();
        if (!productKey) {
            throw new Error("Thiếu mã product để gọi mrdev Shop API");
        }
        return {
            format,
            url,
            headers,
            body: { product: productKey, quantity },
        };
    }

    if (format === "teleshop") {
        if (!hasHeaderCaseInsensitive(headers, "idempotency-key")) {
            headers["Idempotency-Key"] = buildTeleShopIdempotencyKey(order?.id || orderCode, effectiveAttempt);
        }
        const productCode = String(
            config.providerProductCode || foundProduct?.code || config.providerProductId || "",
        ).trim();
        if (!productCode) {
            throw new Error("Thiếu product_code để gọi TeleShop API");
        }
        return {
            format,
            url,
            headers,
            body: { product_code: productCode, quantity },
        };
    }

    return {
        format,
        url,
        headers,
        body: {
            productId: config.providerProductId,
            quantity,
            orderId: orderCode || order?.id,
        },
    };
}

function formatDeliveryValue(value) {
    if (value === undefined || value === null) return null;
    if (Array.isArray(value)) {
        const lines = value
            .map((entry) => {
                if (typeof entry === "string") return entry.trim();
                if (typeof entry === "number" || typeof entry === "boolean") return String(entry);
                if (entry && typeof entry === "object") return formatDeliveryValue(entry);
                return "";
            })
            .filter(Boolean);
        return lines.length ? lines.join("\n") : null;
    }
    if (typeof value === "object") {
        const nestedKeys = ["content", "accounts", "delivered_items", "delivered_content", "items", "lines", "cdks", "cdk", "links", "link", "api_keys", "keys", "key", "account", "product_data", "credentials", "codes", "serial", "text", "data"];
        let sawNestedKey = false;
        for (const k of nestedKeys) {
            if (k in value) {
                sawNestedKey = true;
                const formatted = formatDeliveryValue(value[k]);
                if (formatted) return formatted;
            }
        }
        if (sawNestedKey) return null;
        return Object.keys(value).length ? JSON.stringify(value, null, 2) : null;
    }
    const str = String(value);
    return str.trim() ? str : null;
}

function extractProviderErrorCode(json) {
    if (!json || typeof json !== "object") return "";
    if (json.error && typeof json.error === "object") {
        return String(json.error.code || "").trim().toUpperCase();
    }
    return String(json.error || json.code || "").trim().toUpperCase();
}

function extractProviderErrorMessage(json) {
    if (!json || typeof json !== "object") return "";
    if (json.error && typeof json.error === "object") {
        return String(json.error.message || json.error.code || "").trim();
    }
    return String(json.message || json.error || "").trim();
}

/**
 * Trích nội dung bàn giao sạch từ JSON response của provider (tự tách mảng bằng `\n` và chặn response lỗi).
 */
export function extractApiDeliveryContent(data) {
    if (typeof data === "string") {
        const trimmed = data.trim();
        if (!trimmed) throw new Error("Provider returned empty response");
        return data;
    }
    if (!data || typeof data !== "object") {
        throw new Error("Provider returned invalid response");
    }

    const statusLower = String(data.status || "").toLowerCase();
    const isExplicitFailure = data.success === false
        || data.ok === false
        || FAILURE_STATUSES.has(statusLower);
    if (isExplicitFailure) {
        const err = new Error(extractProviderErrorMessage(data) || "Provider rejected purchase");
        err.providerRejected = true;
        err.responseJson = data;
        throw err;
    }

    // Canboso API v2 response:
    // - account: { success: true, order: { status: "completed", ... }, delivery: { accounts: [{ user, password, verifyEmail, ... }] } }
    // - manual slot / upgrade_account: { success: true, order: { orderCode, status: "paid", fulfillmentStatus: "waiting_seller", customerEmail? } }
    if (data.delivery && typeof data.delivery === "object" && Array.isArray(data.delivery.accounts) && data.delivery.accounts.length > 0) {
        const lines = data.delivery.accounts.map((acc) => {
            if (typeof acc === "string") return acc.trim();
            if (!acc || typeof acc !== "object") return String(acc || "").trim();
            const preferredOrder = ["user", "email", "username", "login", "password", "pass", "twoFactor", "2fa", "secret", "verifyEmail", "recoveryEmail", "link", "code", "token", "note"];
            const parts = [];
            const used = new Set();
            for (const k of preferredOrder) {
                if (acc[k] !== undefined && acc[k] !== null && String(acc[k]).trim() !== "") {
                    parts.push(String(acc[k]).trim());
                    used.add(k);
                }
            }
            for (const [k, v] of Object.entries(acc)) {
                if (used.has(k) || v === undefined || v === null || typeof v === "object") continue;
                const s = String(v).trim();
                if (s) parts.push(`${k}: ${s}`);
            }
            return parts.length ? parts.join(" | ") : JSON.stringify(acc);
        }).filter(Boolean);
        if (lines.length) return lines.join("\n");
    }

    if (data.order && typeof data.order === "object" && "productType" in data.order && ("orderCode" in data.order || "fulfillmentStatus" in data.order)) {
        const statusLower2 = String(data.order.status || "").trim().toLowerCase();
        const fulfill = String(data.order.fulfillmentStatus || "").trim().toLowerCase();
        if (statusLower2 === "canceled" || statusLower2 === "cancelled" || statusLower2 === "failed" || statusLower2 === "refunded") {
            const err = new Error(`Provider order ${data.order.orderCode || ""} ended with status: ${statusLower2}`.trim());
            err.providerRejected = true;
            err.responseJson = data;
            throw err;
        }
        if (statusLower2 === "paid" || fulfill === "waiting_seller" || fulfill === "invited" || fulfill === "processing") {
            const code = String(data.order.orderCode || "").trim();
            const target = data.order.customerEmail
                || (Array.isArray(data.order.customerAccounts) ? data.order.customerAccounts.join(", ") : "")
                || "";
            const lines = [
                "✅ Đơn hàng đã được tiếp nhận và đang xử lý!",
                ...(code ? [`Mã đơn nguồn: ${code}`] : []),
                ...(fulfill ? [`Trạng thái: ${fulfill === "invited" ? "Đã gửi lời mời" : fulfill === "waiting_seller" ? "Đang chờ xử lý" : fulfill}`] : []),
                ...(target ? [`Thông tin đã gửi: ${target}`] : []),
                "Thời gian dự kiến: 5–15 phút. Vui lòng kiểm tra email / dịch vụ của bạn.",
            ];
            return lines.join("\n");
        }
    }

    // tfymmo Buyer API response: { order: { maDon, fulfillStatus, deliveredKey }, wallet: { ... } }
    if (data.order && typeof data.order === "object" && ("deliveredKey" in data.order || "fulfillStatus" in data.order)) {
        const fulfill = String(data.order.fulfillStatus || "").trim().toLowerCase();
        const keyText = typeof data.order.deliveredKey === "string" ? data.order.deliveredKey.trim() : "";
        if (fulfill === "refunded" || fulfill === "cancelled" || fulfill === "canceled" || fulfill === "failed") {
            const err = new Error(`Provider order ${data.order.maDon || ""} ended with status: ${fulfill}`.trim());
            err.providerRejected = true;
            err.responseJson = data;
            throw err;
        }
        if (keyText) return keyText;
        throw new Error(`Provider order ${data.order.maDon || ""} not delivered yet (${fulfill || "empty_key"})`.trim());
    }

    const candidateKeys = ["content", "accounts", "deliveredKey", "delivered_key", "delivered_items", "delivered_content", "items", "lines", "cdks", "cdk", "links", "link", "api_keys", "keys", "key", "account", "product_data", "credentials", "codes", "serial"];
    if (!data.error && typeof data.code !== "number") {
        candidateKeys.push("code");
    }
    candidateKeys.push("result", "data");

    let sawDeliveryKey = false;
    for (const key of candidateKeys) {
        if (!(key in data)) continue;
        sawDeliveryKey = true;
        const formatted = formatDeliveryValue(data[key]);
        if (formatted) return formatted;
    }

    if (data.error || sawDeliveryKey) {
        const err = new Error(extractProviderErrorMessage(data) || "Provider returned empty delivery content");
        if (data.error) {
            err.providerRejected = true;
            err.responseJson = data;
        }
        throw err;
    }

    const fallback = JSON.stringify(data, null, 2);
    if (!fallback || fallback === "{}" || fallback === "[]") {
        throw new Error("Provider returned empty delivery content");
    }
    return fallback;
}

/**
 * Phân biệt lỗi từ chối ĐỒNG BỘ trước khi provider tạo đơn (vd. thiếu số dư,
 * hết hàng, sai tham số, 4xx trừ 409 trùng lặp) với lỗi mơ hồ (timeout, 5xx,
 * rớt mạng, 409 conflict). Chỉ lỗi từ chối rõ ràng mới được nhả khóa API_CALL_WIP.
 */
export function isDefinitiveApiCallRejection(error) {
    if (!error || typeof error !== "object") return false;
    const status = Number(error.httpStatus);
    const json = error.responseJson && typeof error.responseJson === "object" ? error.responseJson : null;
    const rawCode = extractProviderErrorCode(json);

    if (AMBIGUOUS_ERROR_CODES.has(rawCode)) return false;
    if (error.providerRejected === true) return true;
    if (DEFINITIVE_REJECTION_HTTP_STATUSES.has(status)) return true;

    if (status === 409 && json) {
        const statusLower = String(json.status || "").toLowerCase();
        const explicitFailure = json.success === false || json.ok === false || FAILURE_STATUSES.has(statusLower);
        const nestedObjError = Boolean(json.error && typeof json.error === "object" && rawCode);
        const msg = extractProviderErrorMessage(json);
        if ((explicitFailure || nestedObjError) && (SAFE_409_ERROR_CODES.has(rawCode) || PROVIDER_BUSY_MSG_RE.test(msg))) {
            return true;
        }
    }
    return false;
}

/**
 * Kiểm tra lỗi từ chối đồng bộ có phải do hết/thiếu số dư tài khoản tại nhà cung cấp nguồn hay không.
 * Chỉ nhận lỗi đã qua `isDefinitiveApiCallRejection` để không đánh nhầm lỗi 5xx/timeout.
 */
export function isApiCallInsufficientBalanceError(error) {
    if (!isDefinitiveApiCallRejection(error)) return false;
    if (Number(error.httpStatus) === 402) return true;

    const json = error.responseJson && typeof error.responseJson === "object" ? error.responseJson : null;
    const rawCode = extractProviderErrorCode(json);
    if (INSUFFICIENT_BALANCE_ERROR_CODES.has(rawCode)) return true;

    const combined = [rawCode, extractProviderErrorMessage(json), error.message, error.responseText]
        .filter(Boolean)
        .join(" ");
    return INSUFFICIENT_BALANCE_MSG_RE.test(combined);
}

/**
 * Kiểm tra lỗi từ chối đồng bộ có phải do nhà cung cấp đang bận xử lý đơn trước đó
 * (vd. TeleShop 409 SUPPLIER_ORDER_PENDING hoặc 429 RATE_LIMITED) hay không.
 * Chắc chắn provider CHƯA tạo đơn mới nên an toàn để nhả WIP và retry.
 */
export function isApiCallProviderBusyError(error) {
    if (!isDefinitiveApiCallRejection(error)) return false;
    if (Number(error.httpStatus) === 429) return true;

    const json = error.responseJson && typeof error.responseJson === "object" ? error.responseJson : null;
    const rawCode = extractProviderErrorCode(json);
    if (PROVIDER_BUSY_ERROR_CODES.has(rawCode)) return true;

    const combined = [extractProviderErrorMessage(json), error.message, error.responseText]
        .filter(Boolean)
        .join(" ");
    return PROVIDER_BUSY_MSG_RE.test(combined);
}

function toFiniteNumber(value) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

/**
 * Chuẩn hoá dữ liệu số dư tài khoản trả về từ upstream provider (`teleshop`, `mrdev`, `standard`).
 */
export function extractProviderBalance(data, { apiFormat = "standard" } = {}) {
    if (!data || typeof data !== "object" || data.ok === false || data.success === false) {
        return null;
    }

    if (apiFormat === "tfymmo" || "vndMinor" in data || "usdtMicro" in data) {
        const vnd = toFiniteNumber(data.vndMinor);
        const usdtMicro = toFiniteNumber(data.usdtMicro);
        const balanceUsdt = usdtMicro !== null ? Number((usdtMicro / 1_000_000).toFixed(6)) : null;
        if (vnd === null && balanceUsdt === null) return null;
        return {
            balance: vnd ?? balanceUsdt,
            unit: vnd !== null ? "VND" : "USDT",
            ...(balanceUsdt !== null && balanceUsdt > 0 ? { balanceUsdt } : {}),
            acceptingOrders: true,
            accountLabel: String(data.shop || "").trim(),
            topupUrl: "",
            creditPriceVnd: null,
        };
    }

    if (apiFormat === "mrdev" || "usable_credits" in data || "donate_credits" in data) {
        const bal = toFiniteNumber(data.usable_credits)
            ?? (data.exempt_from_donate_only ? toFiniteNumber(data.total_credits) : null)
            ?? toFiniteNumber(data.donate_credits);
        if (bal === null) return null;
        const acceptingOrders = data.maintenance !== true
            && data.accepting_orders !== false
            && data.worker_api_online !== false
            && data.shop_api_online !== false;
        return {
            balance: bal,
            unit: "credits",
            acceptingOrders,
            accountLabel: String(data.username || data.full_name || data.user_id || "").trim(),
            topupUrl: String(data.topup_url || "").trim(),
            creditPriceVnd: toFiniteNumber(data.credit_price_vnd),
        };
    }

    const candidates = [
        data.balance,
        data.balance_vnd,
        data.user?.balance,
        data.user?.balance_vnd,
        data.data?.balance,
        data.data?.balance_vnd,
        data.wallet?.balance,
        data.wallet?.balance_vnd,
        data.account?.balance,
        data.account?.balance_vnd,
        data.credits,
        data.data?.credits,
    ];
    let bal = null;
    for (const c of candidates) {
        const num = toFiniteNumber(c);
        if (num !== null) {
            bal = num;
            break;
        }
    }
    const usdtCandidates = [
        data.balance_usdt,
        data.user?.balance_usdt,
        data.data?.balance_usdt,
        data.wallet?.balance_usdt,
        data.account?.balance_usdt,
    ];
    let balanceUsdt = null;
    for (const c of usdtCandidates) {
        const num = toFiniteNumber(c);
        if (num !== null) {
            balanceUsdt = num;
            break;
        }
    }

    if (bal === null && balanceUsdt === null) return null;

    const accountLabel = String(
        data.user?.nap_name
        || data.user?.telegram_username
        || data.user?.display_name
        || data.data?.username
        || data.data?.full_name
        || data.username
        || "",
    ).trim();
    const topupUrl = String(data.topup_url || data.user?.topup_url || "").trim();

    if (bal === null) {
        return {
            balance: balanceUsdt,
            unit: "USDT",
            ...(balanceUsdt > 0 ? { balanceUsdt } : {}),
            acceptingOrders: true,
            accountLabel,
            topupUrl,
            creditPriceVnd: null,
        };
    }

    return {
        balance: bal,
        unit: apiFormat === "teleshop" || apiFormat === "telehub" || apiFormat === "bunnies" || apiFormat === "canboso"
            ? (String(data.currency || "").trim().toUpperCase() || "VND")
            : "",
        ...(balanceUsdt !== null && balanceUsdt > 0 ? { balanceUsdt } : {}),
        acceptingOrders: true,
        accountLabel,
        topupUrl,
        creditPriceVnd: null,
    };
}

/**
 * Trích đơn giá gốc bên nhà cung cấp nguồn để ước lượng chi phí cần nạp.
 */
export function extractProviderUnitCost(foundProduct, { apiFormat = "standard" } = {}) {
    if (!foundProduct || typeof foundProduct !== "object") return null;
    if (apiFormat === "canboso" || (foundProduct.price && typeof foundProduct.price === "object" && "amount" in foundProduct.price)) {
        const n = toFiniteNumber(foundProduct.price?.amount);
        const unit = String(foundProduct.price?.currency || "VND").trim().toUpperCase() || "VND";
        return n !== null && n > 0 ? { unitCost: n, unit } : null;
    }
    if (apiFormat === "mrdev") {
        const n = Number(foundProduct.price_credits);
        return Number.isFinite(n) && n > 0 ? { unitCost: n, unit: "credits" } : null;
    }
    if (apiFormat === "teleshop") {
        const n = Number(foundProduct.custom_price ?? foundProduct.price);
        return Number.isFinite(n) && n > 0 ? { unitCost: n, unit: "VND" } : null;
    }
    if (apiFormat === "tfymmo") {
        const ctv = toFiniteNumber(foundProduct.priceCtvVnd);
        const bot = toFiniteNumber(foundProduct.priceBotVnd);
        const vnd = (ctv !== null && ctv > 0) ? ctv : bot;
        const cents = toFiniteNumber(foundProduct.priceUsdtCents);
        const usdt = cents !== null && cents > 0 ? Number((cents / 100).toFixed(6)) : null;
        const hasVnd = vnd !== null && vnd > 0;
        const hasUsdt = usdt !== null && usdt > 0;
        if (!hasVnd && !hasUsdt) return null;
        if (!hasVnd && hasUsdt) {
            return { unitCost: usdt, unit: "USDT", unitCostUsdt: usdt };
        }
        return {
            unitCost: vnd,
            unit: "VND",
            ...(hasUsdt ? { unitCostUsdt: usdt } : {}),
        };
    }
    if (apiFormat === "telehub" || apiFormat === "bunnies") {
        const vnd = Number(foundProduct.price_vnd ?? foundProduct.price);
        const usdt = Number(foundProduct.price_usdt);
        const hasVnd = Number.isFinite(vnd) && vnd > 0;
        const hasUsdt = Number.isFinite(usdt) && usdt > 0;
        if (!hasVnd && !hasUsdt) return null;
        if (!hasVnd && hasUsdt) {
            return { unitCost: usdt, unit: "USDT", unitCostUsdt: usdt };
        }
        return {
            unitCost: vnd,
            unit: "VND",
            ...(hasUsdt ? { unitCostUsdt: usdt } : {}),
        };
    }
    const n = Number(foundProduct.price ?? foundProduct.cost ?? foundProduct.unit_price);
    return Number.isFinite(n) && n > 0 ? { unitCost: n, unit: "" } : null;
}
