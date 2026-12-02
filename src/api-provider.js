/**
 * Helper thuần cho kết nối nhà cung cấp API (`API_CALL` / `/admin-new/api-connections`).
 * Dùng chung giữa `src/api-routes.js` (fetch catalog/import) và `src/delivery.js` (giao hàng).
 */

const FAILURE_STATUSES = new Set(["error", "failed", "fail"]);
const DEFINITIVE_REJECTION_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 422, 429]);
const SAFE_409_ERROR_CODES = new Set([
    "INSUFFICIENT_BALANCE",
    "OUT_OF_STOCK",
    "INSUFFICIENT_STOCK",
    "PRODUCT_NOT_FOUND",
    "PRODUCT_INACTIVE",
    "PRODUCT_DISABLED",
    "INVALID_QUANTITY",
    "VALIDATION_ERROR",
    "BAD_REQUEST",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "RATE_LIMITED",
]);
const AMBIGUOUS_ERROR_CODES = new Set([
    "DUPLICATE_ORDER",
    "DUPLICATE_IDEMPOTENCY_KEY",
    "IDEMPOTENCY_CONFLICT",
    "ALREADY_EXISTS",
    "ORDER_EXISTS",
]);
const IDEMPOTENCY_ALLOWED_RE = /[^A-Za-z0-9_.:-]/g;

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
 * Xác định giao thức API của provider ("standard" | "teleshop").
 */
export function detectProviderApiFormat({ apiFormat = "", purchaseEndpoint = "", listEndpoint = "" } = {}) {
    const explicit = String(apiFormat || "").trim().toLowerCase();
    if (explicit === "teleshop") return "teleshop";
    if (explicit === "standard") return "standard";

    const purchase = String(purchaseEndpoint || "");
    const list = String(listEndpoint || "");
    if (/\/api\/v1\/orders\b/i.test(purchase)) return "teleshop";
    if (/\/api\/v1\/products\b/i.test(list) && /\/orders\b/i.test(purchase)) return "teleshop";
    return "standard";
}

/**
 * Tạo Idempotency-Key hợp lệ (8–128 ký tự `[A-Za-z0-9_.:-]`) theo chuẩn TeleShop API v1.
 */
export function buildTeleShopIdempotencyKey(orderId) {
    const clean = String(orderId || "").replace(IDEMPOTENCY_ALLOWED_RE, "");
    const raw = clean ? `viesop:${clean}` : "viesop:order";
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
        const candidates = [idField ? p[idField] : undefined, p.code, p._id, p.id];
        return candidates.some((c) => c !== undefined && c !== null && targets.has(String(c).trim()));
    }) || null;
}

/**
 * Kiểm tra tồn kho thực tế của item tìm được từ provider trước khi gọi mua.
 */
export function evaluateProviderStock(found, { quantity = 1, stockField = "" } = {}) {
    if (!found || typeof found !== "object") return { outOfStock: false };
    if (found.active === 0 || found.active === false) {
        return { outOfStock: true, reason: "inactive" };
    }
    const key = String(stockField || "").trim();
    if (!key || !(key in found)) return { outOfStock: false };

    const sv = found[key];
    if (sv === null || sv === false || sv === "false") {
        return { outOfStock: true, reason: "empty" };
    }
    if (typeof sv === "boolean") {
        return { outOfStock: !sv, reason: sv ? undefined : "empty" };
    }
    const qty = Math.max(1, Math.floor(Number(quantity) || 1));
    const text = String(sv).trim();
    if (text !== "" && !Number.isNaN(Number(text))) {
        const num = Number(text);
        if (num < qty) return { outOfStock: true, available: num, reason: "insufficient" };
    }
    return { outOfStock: false };
}

function hasHeaderCaseInsensitive(headers, name) {
    const lower = String(name || "").toLowerCase();
    return Object.keys(headers || {}).some((k) => k.toLowerCase() === lower);
}

/**
 * Tạo URL, headers và JSON body cho request mua hàng tại upstream provider.
 */
export function buildProviderPurchaseRequest({ config = {}, order = {}, orderCode = "", foundProduct = null } = {}) {
    const baseUrl = String(config.baseUrl || "").replace(/\/$/, "");
    const purchaseEndpoint = String(config.purchaseEndpoint || "/orders");
    const url = appendProviderQueryAuth(`${baseUrl}${purchaseEndpoint}`, config);
    const headers = buildProviderHeaders({ ...config, includeJsonContentType: true });
    const format = detectProviderApiFormat(config);
    const quantity = Math.max(1, Math.floor(Number(order?.quantity) || 1));

    if (format === "teleshop") {
        if (!hasHeaderCaseInsensitive(headers, "idempotency-key")) {
            headers["Idempotency-Key"] = buildTeleShopIdempotencyKey(order?.id || orderCode);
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
        const nestedKeys = ["content", "accounts", "items", "lines", "key", "account", "serial", "text", "data"];
        for (const k of nestedKeys) {
            if (k in value) {
                const formatted = formatDeliveryValue(value[k]);
                if (formatted) return formatted;
            }
        }
        return Object.keys(value).length ? JSON.stringify(value, null, 2) : null;
    }
    const str = String(value);
    return str.trim() ? str : null;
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
        const err = new Error(String(data.message || data.error || "Provider rejected purchase"));
        err.providerRejected = true;
        err.responseJson = data;
        throw err;
    }

    const candidateKeys = ["content", "accounts", "items", "lines", "key", "account", "serial"];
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
        const err = new Error(String(data.message || data.error || "Provider returned empty delivery content"));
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
    const rawCode = String(json?.error || json?.code || "").trim().toUpperCase();

    if (AMBIGUOUS_ERROR_CODES.has(rawCode)) return false;
    if (error.providerRejected === true) return true;
    if (DEFINITIVE_REJECTION_HTTP_STATUSES.has(status)) return true;

    if (status === 409 && json) {
        const statusLower = String(json.status || "").toLowerCase();
        const explicitFailure = json.success === false || json.ok === false || FAILURE_STATUSES.has(statusLower);
        if (explicitFailure && SAFE_409_ERROR_CODES.has(rawCode)) return true;
    }
    return false;
}
