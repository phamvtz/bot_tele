/**
 * Helper chuẩn hoá và bổ sung chi tiết gói/server API Key (Claude, Codex, Antigravity, Gemini...)
 * cho đơn hàng hiển thị trên Web Admin (`/admin-new/orders`, `/admin-new/orders/:id`, `/key-orders`).
 */

export const API_KEY_DELIVERY_REFS = new Set([
    "API_KEY",
    "API_KEY_RENEW",
    "API_KEY_CREATE_WIP",
    "API_KEY_RENEW_WIP",
]);

export function normalizeServerLabel(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function isApiKeyOrder(order) {
    if (!order || typeof order !== "object") return false;
    if (order.product?.deliveryMode === "API_KEY" || order.product?.code === "__API_KEY__") return true;
    if (API_KEY_DELIVERY_REFS.has(order.deliveryRef)) return true;
    return order.apikeyTokens != null || order.apikeyRenewKeyId != null || order.apikeyProfile != null;
}

/**
 * Nhận diện nhóm model chính của server (Claude / Codex / Antigravity / Gemini)
 * từ tên server hoặc danh sách model cấu hình để gắn nhãn màu trực quan.
 */
export function detectServerFamily(profileName = "", models = []) {
    const check = (text) => {
        const s = String(text || "");
        if (!s) return null;
        if (/claude|anthropic/i.test(s)) return "Claude";
        if (/antigravity|gravity/i.test(s)) return "Antigravity";
        if (/codex|openai|\bgpt\b|gpt-/i.test(s)) return "Codex";
        if (/gemini/i.test(s)) return "Gemini";
        return null;
    };

    const byName = check(profileName);
    if (byName) return byName;

    if (Array.isArray(models) && models.length) {
        return check(models.join(" "));
    }
    return null;
}

export function buildGpt2apiProfileIndex(profiles = []) {
    const byId = new Map();
    if (!Array.isArray(profiles)) return { byId, defaultProfile: null };
    for (const p of profiles) {
        const pid = Number(p?.profileId ?? p?.id);
        if (Number.isFinite(pid)) byId.set(pid, p);
    }
    const defaultProfile = profiles.find((p) => p?.profileEnabled !== false && p?.enabled !== false)
        || profiles[0]
        || null;
    return { byId, defaultProfile };
}

function parseDeliveryJson(raw) {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

export function buildApiKeyOrderMeta(
    order,
    { issuedKey = null, profilesById = new Map(), defaultProfile = null, includeFullKey = false } = {},
) {
    if (!isApiKeyOrder(order)) return null;

    const parsedDelivery = parseDeliveryJson(order.deliveryContent);
    const isRenew = order.deliveryRef === "API_KEY_RENEW"
        || order.deliveryRef === "API_KEY_RENEW_WIP"
        || Boolean(order.apikeyRenewKeyId);

    const rawPid = order.apikeyProfile ?? issuedKey?.profileId ?? parsedDelivery?.profileId ?? null;
    const profileId = rawPid !== null && rawPid !== undefined && rawPid !== "" && Number.isFinite(Number(rawPid))
        ? Number(rawPid)
        : null;
    const configuredProfile = profileId != null ? (profilesById.get(profileId) || null) : null;

    const profileName = normalizeServerLabel(issuedKey?.profileName)
        || normalizeServerLabel(parsedDelivery?.profileName)
        || normalizeServerLabel(configuredProfile?.profileName ?? configuredProfile?.name)
        || (profileId != null ? `Server ${profileId}` : "")
        || normalizeServerLabel(defaultProfile?.profileName ?? defaultProfile?.name)
        || "Mặc định";

    const models = Array.isArray(parsedDelivery?.models) && parsedDelivery.models.length
        ? parsedDelivery.models
        : (Array.isArray(issuedKey?.models) && issuedKey.models.length
            ? issuedKey.models
            : (Array.isArray(configuredProfile?.models) ? configuredProfile.models : []));

    const serverFamily = detectServerFamily(profileName, models);

    const rawKey = String(issuedKey?.key || parsedDelivery?.key || "");
    const keyMasked = rawKey.length > 12 ? `${rawKey.slice(0, 8)}...${rawKey.slice(-4)}` : rawKey;

    const tokenAmount = isRenew
        ? Number(order.apikeyAddTokens ?? parsedDelivery?.addTokens ?? 0)
        : Number(order.apikeyTokens ?? issuedKey?.quotaTokens ?? parsedDelivery?.quotaTokens ?? 0);

    const newTokens = isRenew
        ? (parsedDelivery?.newTokens ?? issuedKey?.quotaTokens ?? null)
        : null;

    const rpmRaw = isRenew
        ? (order.apikeyNewRpm || parsedDelivery?.newRpm || parsedDelivery?.rpm || issuedKey?.rpm || 0)
        : (order.apikeyRpm ?? parsedDelivery?.rpm ?? issuedKey?.rpm ?? 0);

    const validDaysRaw = isRenew
        ? (order.apikeyAddDays ?? parsedDelivery?.addDays ?? 0)
        : (order.apikeyValidDays ?? parsedDelivery?.validDays ?? null);

    return {
        isRenew,
        kind: isRenew ? "renew" : "new",
        kindLabel: isRenew ? "Gia hạn" : "Mua mới",
        profileId,
        profileName,
        serverFamily,
        tokenAmount: Number.isFinite(tokenAmount) ? tokenAmount : 0,
        newTokens: newTokens != null && Number.isFinite(Number(newTokens)) ? Number(newTokens) : null,
        rpm: Number(rpmRaw) || 0,
        validDays: validDaysRaw != null && Number.isFinite(Number(validDaysRaw)) ? Number(validDaysRaw) : null,
        expiresAt: issuedKey?.expiresAt ?? parsedDelivery?.expiresAt ?? null,
        keyId: issuedKey?.id || order.apikeyRenewKeyId || null,
        keyMasked,
        ...(includeFullKey && rawKey ? { keyFull: rawKey } : {}),
        models,
        endpoint: String(parsedDelivery?.endpoint || configuredProfile?.endpoint || ""),
    };
}

/**
 * Bổ sung `apiKeyMeta` cho danh sách đơn hàng bằng batch query tối thiểu (chỉ truy vấn khi trang có đơn API Key).
 */
export async function enrichOrdersWithApiKeyMeta(
    orders = [],
    { prisma, getGpt2apiConfigFn, includeFullKey = false } = {},
) {
    if (!Array.isArray(orders) || !orders.length) return [];

    const apiKeyOrders = orders.filter(isApiKeyOrder);
    if (!apiKeyOrders.length) {
        return orders.map((o) => ({ ...o, apiKeyMeta: null }));
    }

    const orderIds = [...new Set(apiKeyOrders.map((o) => o.id).filter(Boolean))];
    const renewKeyIds = [...new Set(apiKeyOrders.map((o) => o.apikeyRenewKeyId).filter(Boolean))];

    const [cfg, issuedByOrder, issuedByRenew] = await Promise.all([
        typeof getGpt2apiConfigFn === "function" ? getGpt2apiConfigFn().catch(() => null) : Promise.resolve(null),
        orderIds.length && prisma?.issuedApiKey
            ? prisma.issuedApiKey.findMany({ where: { orderId: { in: orderIds } } }).catch(() => [])
            : Promise.resolve([]),
        renewKeyIds.length && prisma?.issuedApiKey
            ? prisma.issuedApiKey.findMany({ where: { id: { in: renewKeyIds } } }).catch(() => [])
            : Promise.resolve([]),
    ]);

    const keyByOrder = new Map(issuedByOrder.map((k) => [String(k.orderId), k]));
    const keyByRenew = new Map(issuedByRenew.map((k) => [String(k.id), k]));
    const { byId, defaultProfile } = buildGpt2apiProfileIndex(cfg?.profiles || []);

    return orders.map((o) => {
        if (!isApiKeyOrder(o)) return { ...o, apiKeyMeta: null };
        const issuedKey = keyByOrder.get(String(o.id))
            || (o.apikeyRenewKeyId ? keyByRenew.get(String(o.apikeyRenewKeyId)) : null)
            || null;
        return {
            ...o,
            apiKeyMeta: buildApiKeyOrderMeta(o, {
                issuedKey,
                profilesById: byId,
                defaultProfile,
                includeFullKey,
            }),
        };
    });
}
