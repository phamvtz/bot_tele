import { Router } from "express";
import { createHash, randomBytes } from "node:crypto";
import prisma from "./lib/prisma.js";
import { logAction } from "./audit.js";
import { autoEnableOnStock, invalidateStockCache, getStockCount } from "./inventory.js";
import { getApiCallStockCounts } from "./api-provider-stock.js";
import { filterProductsByVisibleCategories } from "./catalog-visibility.js";
import { secretEquals } from "./lib/secret-compare.js";
import {
    createApiKey, getProfiles, getProfileConfig, getKeyStatus, listKeyStatusesCached,
    renewApiKey, setApiKeyEnabled, invalidateKeyStatusCache, isSafeApiKeyCreateFailure,
} from "./gpt2api.js";
import {
    parseTokenAmount, parseRpmAmount, parseTpmAmount, parseDaysAmount, priceUsdForKey, keyPriceFactors,
    MIN_BUY_TOKENS, MIN_KEY_RPM, MAX_KEY_RPM, MIN_KEY_TPM, MAX_KEY_TPM, DEFAULT_KEY_TPM, MIN_KEY_DAYS, MAX_KEY_DAYS,
} from "./apikey-pricing.js";
import { priceAddTokens, priceAddDays, remainingDaysForPricing, keyLifecycle, classifyKeyStatus, renewability, toDisplayTokens, computeRenewal } from "./apikey-renew.js";
import {
    KeySource, claimSellerKeySlot, finalizeSellerKeySlot, discardSellerKeySlot,
    getSellerIssuedKey, listSellerIssuedKeys, countSellerIssuedKeys,
    scanSellerIssuedKeysForStatus, claimSellerKeyRenew, releaseSellerKeyRenew,
    finalizeSellerKeyRenew, sellerUsageSince, namespacedClientRef, setIssuedKeyHidden,
    SELLER_STATUS_SCAN_MAX, SELLER_CLIENT_REF_MAX,
} from "./apikey-store.js";
import { summarizeDailySpend, summarizeUserDailySpend, DEFAULT_TZ_OFFSET_MINUTES, dayStartUtc, dayKey, dayRange } from "./spend-stats.js";
import { fetchSpendRows } from "./spend-store.js";
import { apiKeyMessage } from "./bot-ui/apikey-messages.js";
import { iconOf } from "./menu-config.js";
import { maskApiKey } from "./lib/mask-secret.js";
import { redeemGiftCode, GiftCodeError, GiftRewardType } from "./giftcode.js";
import { getBalance, purchase as walletPurchase, refund as walletRefund } from "./wallet.js";
import { getUsdVndRate } from "./payment/crypto.js";

// Export lại để test và caller tìm thấy nó ở đúng chỗ mọi serializer khác của
// Seller API đang nằm. `export … from` một mình KHÔNG tạo binding cục bộ, nên
// dòng import ở trên là bắt buộc chứ không thừa.
export { maskApiKey };

// Instance bot — để `notify: true` gửi key thẳng cho khách qua Telegram. Cùng cơ chế
// với `setBotInstance` của api-routes.js: seller-api.js không import bot.js (bot.js
// là ngọn của cây import, kéo ngược sẽ vòng).
let _bot = null;
export function setSellerBotInstance(b) { _bot = b; }

const router = Router();
router.use((req, res, next) => { res.setHeader("Content-Type", "application/json"); next(); });

// ─── In-process locks & rate limiters ─────────────────────────────────────────
let _keysStoreLockChain = Promise.resolve();
export function withSellerKeysStoreLock(fn) {
    const run = _keysStoreLockChain.then(() => fn());
    _keysStoreLockChain = run.catch(() => {});
    return run;
}

const _sellerLimitChains = new Map();
function withSellerLimitLock(sellerKeyId, fn) {
    const lockId = String(sellerKeyId || "_anon");
    const prev = _sellerLimitChains.get(lockId) || Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.catch(() => {});
    _sellerLimitChains.set(lockId, tail);
    tail.finally(() => {
        if (_sellerLimitChains.get(lockId) === tail) {
            _sellerLimitChains.delete(lockId);
        }
    });
    return run;
}

function createWindowCounter({ windowMs = 60_000, max = 30 } = {}) {
    const buckets = new Map();
    const prune = (now) => {
        if (buckets.size < 2000) return;
        for (const [k, v] of buckets.entries()) {
            if (!v || v.resetAt <= now) buckets.delete(k);
        }
    };
    return {
        recordFailure(key) {
            const k = String(key || "unknown");
            const now = Date.now();
            prune(now);
            let entry = buckets.get(k);
            if (!entry || entry.resetAt <= now) {
                entry = { count: 0, resetAt: now + windowMs };
            }
            entry.count += 1;
            buckets.set(k, entry);
            return {
                blocked: entry.count > max,
                remaining: Math.max(0, max - entry.count),
                retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
            };
        },
        isBlocked(key) {
            const k = String(key || "unknown");
            const now = Date.now();
            const entry = buckets.get(k);
            if (!entry || entry.resetAt <= now) {
                if (entry) buckets.delete(k);
                return { blocked: false, retryAfterSec: 0 };
            }
            return {
                blocked: entry.count >= max,
                retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
            };
        },
        reset(key) {
            if (key === undefined) buckets.clear();
            else buckets.delete(String(key || "unknown"));
        },
    };
}

const _failedAuthLimiter = createWindowCounter({ windowMs: 60_000, max: 30 });
const _giftcodeFailLimiter = createWindowCounter({ windowMs: 60_000, max: 10 });

export function _resetSellerRateLimitersForTests() {
    _failedAuthLimiter.reset();
    _giftcodeFailLimiter.reset();
}

export function vndAmountForUsd(priceUsd, usdVndRate) {
    const usd = Number(priceUsd) || 0;
    const rate = Number(usdVndRate) || 0;
    if (usd <= 0 || rate <= 0) return 0;
    return Math.max(1, Math.round(usd * rate));
}

const SELLER_KEYS_CACHE_TTL_MS = 15_000;
let _sellerKeysCache = { at: 0, list: null, fnRef: null };

export function invalidateSellerApiKeysCache() {
    _sellerKeysCache = { at: 0, list: null, fnRef: null };
}

export async function getApiKeys() {
    const findUniqueFn = prisma.setting?.findUnique;
    if (
        _sellerKeysCache.list !== null
        && _sellerKeysCache.fnRef === findUniqueFn
        && Date.now() - _sellerKeysCache.at < SELLER_KEYS_CACHE_TTL_MS
    ) {
        return _sellerKeysCache.list;
    }
    const s = await prisma.setting.findUnique({ where: { key: "seller_api_keys" } });
    const parsed = s?.value ? JSON.parse(s.value) : [];
    const list = Array.isArray(parsed) ? parsed : [];
    _sellerKeysCache = { at: Date.now(), list, fnRef: findUniqueFn };
    return list;
}
export async function saveApiKeys(keys) {
    const normalized = Array.isArray(keys) ? keys : [];
    await prisma.setting.upsert({
        where: { key: "seller_api_keys" },
        update: { value: JSON.stringify(normalized) },
        create: { key: "seller_api_keys", value: JSON.stringify(normalized) },
    });
    _sellerKeysCache = { at: Date.now(), list: normalized, fnRef: prisma.setting?.findUnique };
}
export const SELLER_SCOPES = Object.freeze({
    KEYS: "keys",
    STOCK: "stock",
    ORDERS: "orders",
    SHOP_STATS: "shop_stats",
});

const DEFAULT_SCOPES_BY_ROLE = Object.freeze({
    RESELLER: [SELLER_SCOPES.KEYS],
    SUPPLIER: [SELLER_SCOPES.KEYS, SELLER_SCOPES.STOCK, SELLER_SCOPES.ORDERS, SELLER_SCOPES.SHOP_STATS],
});

/** Chuẩn hoá role & scopes của một Seller API key (tự nhận diện key HMAC user = RESELLER). */
export function resolveSellerRoleAndScopes(apiKey = {}) {
    const explicitRole = String(apiKey?.role || "").trim().toUpperCase();
    const isAutoHmac = String(apiKey?.key || "").startsWith("sk_u_v2_");
    const role = (explicitRole === "SUPPLIER" || explicitRole === "RESELLER")
        ? explicitRole
        : (isAutoHmac ? "RESELLER" : "SUPPLIER");
    const validScopes = new Set(Object.values(SELLER_SCOPES));
    const scopes = Array.isArray(apiKey?.scopes)
        ? [...new Set(apiKey.scopes.map((s) => String(s || "").trim()).filter((s) => validScopes.has(s) || s === "*"))]
        : [...DEFAULT_SCOPES_BY_ROLE[role]];
    return { role, scopes };
}

export function hasSellerScope(apiKey = {}, scope) {
    const { role, scopes } = resolveSellerRoleAndScopes(apiKey);
    if (role === "SUPPLIER" && !Array.isArray(apiKey?.scopes)) return true;
    return scopes.includes(scope) || scopes.includes("*");
}

export function requireSellerScope(scope) {
    return (req, res, next) => {
        if (hasSellerScope(req.apiKey, scope)) return next();
        const { role, scopes } = resolveSellerRoleAndScopes(req.apiKey);
        return res.status(403).json({
            error: "Key ở quyền RESELLER (chỉ quản lý Key AI & ví cá nhân). Liên hệ Admin nếu cần quyền Supplier.",
            code: "INSUFFICIENT_SCOPE",
            role,
            scopes,
            requiredScope: scope,
        });
    };
}

function readRoleAndScopes(body = {}, fallbackRole = "SUPPLIER") {
    const rawRole = String(body?.role || fallbackRole).trim().toUpperCase();
    const role = rawRole === "RESELLER" ? "RESELLER" : "SUPPLIER";
    const validScopes = new Set(Object.values(SELLER_SCOPES));
    const scopes = Array.isArray(body?.scopes)
        ? [...new Set(body.scopes.map((s) => String(s || "").trim()).filter((s) => validScopes.has(s)))]
        : [...DEFAULT_SCOPES_BY_ROLE[role]];
    if (!scopes.includes(SELLER_SCOPES.KEYS)) scopes.unshift(SELLER_SCOPES.KEYS);
    return { role, scopes };
}

export function generateApiKey() {
    return "sk_" + randomBytes(24).toString("hex");
}

export async function getOrCreateSellerKeyForUser({ telegramId, name = "", username = "" }) {
    const tid = String(telegramId || "").trim();
    if (!tid) return null;
    return withSellerKeysStoreLock(async () => {
        const userRecord = await prisma.user.findUnique({
            where: { telegramId: tid },
            select: { isBanned: true },
        }).catch(() => null);
        if (userRecord?.isBanned === true) return null;

        const keys = await getApiKeys();
        let existing = null;
        for (const k of keys) {
            if (String(k.telegramId || "").trim() === tid) {
                existing = k;
                break;
            }
        }
        if (existing) {
            return existing;
        }

        let keyString;
        try {
            const { getUserApiKey } = await import("./user-api.js");
            keyString = getUserApiKey(tid);
        } catch {
            keyString = generateApiKey();
        }

        const trimmedName = (name || "").trim();
        const cleanUsername = (username || "").replace(/^@/, "").trim();
        let displayName;
        if (trimmedName) {
            if (cleanUsername && !trimmedName.includes(`@${cleanUsername}`)) {
                displayName = `${trimmedName} (@${cleanUsername})`;
            } else {
                displayName = trimmedName;
            }
        } else {
            displayName = cleanUsername ? `@${cleanUsername}` : `Seller ${tid}`;
        }

        const newKey = {
            id: randomBytes(8).toString("hex"),
            name: displayName.slice(0, 80),
            telegramId: tid,
            key: keyString,
            createdAt: new Date().toISOString(),
            active: true,
            role: "RESELLER",
            scopes: [...DEFAULT_SCOPES_BY_ROLE.RESELLER],
            maxKeysPerDay: 0,
            maxTokensPerDay: 0,
        };
        keys.push(newKey);
        await saveApiKeys(keys);
        logAction("bot", "AUTO_CREATE_SELLER_KEY", newKey.id, { telegramId: tid, name: newKey.name });
        return newKey;
    });
}

// ─── Auth middleware ──────────────────────────────────────────────────────────
function extractBearerOrApiKey(req) {
    const authHeader = typeof req.headers?.authorization === "string" ? req.headers.authorization.trim() : "";
    if (authHeader.startsWith("Bearer ")) return authHeader.slice(7).trim();
    const altHeader = typeof req.headers?.["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
    return altHeader;
}

async function sellerAuth(req, res, next) {
    try {
        const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
    const gate = _failedAuthLimiter.isBlocked(clientIp);
    if (gate.blocked) {
        res.setHeader("Retry-After", String(gate.retryAfterSec));
        return res.status(429).json({
            error: "Quá nhiều lần xác thực API key thất bại, vui lòng thử lại sau.",
            code: "AUTH_RATE_LIMITED",
            retryAfterSec: gate.retryAfterSec,
        });
    }

    const key = extractBearerOrApiKey(req);
    if (!key) return res.status(401).json({ error: "API key required. Use: Authorization: Bearer sk_..." });
    if (key.length > 256) {
        _failedAuthLimiter.recordFailure(clientIp);
        return res.status(401).json({ error: "Invalid API key" });
    }

    const keys = await getApiKeys();
    // Khớp chính xác chuỗi key (kể cả đang bị tắt active === false để phân biệt tắt vs sai).
    let found = keys.find((k) => secretEquals(k.key, key) && k.active !== false);
    const disabledMatch = !found ? keys.find((k) => secretEquals(k.key, key) && k.active === false) : null;

    if (disabledMatch) {
        _failedAuthLimiter.recordFailure(clientIp);
        return res.status(401).json({ error: "Invalid or inactive API key" });
    }

    // Tự động nhận diện key HMAC sk_u_v2_... nếu chưa lưu
    let linkedUser = null;
    if (!found && String(key).startsWith("sk_u_v2_")) {
        const match = /^sk_u_v2_(\d{3,})_([a-f0-9]{64})$/.exec(String(key || ""));
        if (match) {
            const tid = match[1];
            try {
                const { getUserApiKey } = await import("./user-api.js");
                const expected = getUserApiKey(tid);
                if (secretEquals(expected, key)) {
                    linkedUser = await prisma.user.findUnique({
                        where: { telegramId: tid },
                        select: { firstName: true, username: true, isBanned: true },
                    }).catch(() => null);
                    if (linkedUser?.isBanned === true) {
                        return res.status(403).json({
                            error: "Tài khoản của bạn đã bị khóa bởi quản trị viên.",
                            code: "ACCOUNT_BANNED",
                        });
                    }
                    found = await getOrCreateSellerKeyForUser({
                        telegramId: tid,
                        name: linkedUser?.firstName || "",
                        username: linkedUser?.username || "",
                    });
                }
            } catch (err) {
                console.error("[seller-api] auto register HMAC key error:", err.message);
            }
        }
    }

    if (!found || found.active === false) {
        _failedAuthLimiter.recordFailure(clientIp);
        return res.status(401).json({ error: "Invalid or inactive API key" });
    }

    if (found.telegramId) {
        const userCheck = linkedUser || await prisma.user.findUnique({
            where: { telegramId: String(found.telegramId) },
            select: { isBanned: true },
        }).catch(() => null);
        if (userCheck?.isBanned === true) {
            return res.status(403).json({
                error: "Tài khoản liên kết đã bị khóa bởi quản trị viên.",
                code: "ACCOUNT_BANNED",
            });
        }
    }

        req.apiKey = found;
        next();
    } catch (err) {
        console.error("[seller-api] sellerAuth error:", err.message);
        return res.status(500).json({ error: "Lỗi xác thực hệ thống, vui lòng thử lại sau." });
    }
}

// ─── Helper: Product ảo API Key ───────────────────────────────────────────────
let _cachedApiKeyProductId = null;
async function getOrCreateApiKeyProduct() {
    if (_cachedApiKeyProductId) {
        const p = await prisma.product.findUnique({ where: { id: _cachedApiKeyProductId } }).catch(() => null);
        if (p) return p;
        _cachedApiKeyProductId = null;
    }
    let p = await prisma.product.findUnique({ where: { code: "__API_KEY__" } }).catch(() => null);
    if (!p) {
        p = await prisma.product.create({
            data: {
                code: "__API_KEY__",
                name: "API Key",
                description: "API key token (tạo động theo số token khách chọn)",
                price: 0,
                currency: "USD",
                deliveryMode: "API_KEY",
                isActive: false,
                unlisted: true,
            },
        }).catch(async () => {
            return prisma.product.findUnique({ where: { code: "__API_KEY__" } });
        });
    }
    _cachedApiKeyProductId = p?.id || null;
    return p;
}

// ─── Admin: manage keys ───────────────────────────────────────────────────────
// These routes are called from admin panel (already has adminAuth from parent router)
export const adminRouter = Router();

adminRouter.get("/keys", async (req, res) => {
    try {
        const keys = await getApiKeys();
        const enriched = await Promise.all(keys.map(async (k) => {
            let balance = null;
            let user = null;
            if (k.telegramId) {
                balance = await getBalance(k.telegramId).catch(() => 0);
                user = await prisma.user.findUnique({
                    where: { telegramId: String(k.telegramId) },
                    select: { firstName: true, username: true, isBanned: true },
                }).catch(() => null);
            }
            const { role, scopes } = resolveSellerRoleAndScopes(k);
            return {
                ...k,
                key: "sk_..." + k.key.slice(-8),
                role,
                scopes,
                balance,
                userName: user?.username ? user.username.replace(/^@+/, "") : null,
                userFirstName: user?.firstName || null,
                userBanned: Boolean(user?.isBanned),
            };
        }));
        res.json({ keys: enriched });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

adminRouter.post("/keys", async (req, res) => {
    try {
        const { name, telegramId } = req.body || {};
        if (!name?.trim()) return res.status(400).json({ error: "name bắt buộc" });
        const cleanTelegramId = telegramId == null ? "" : String(telegramId).trim();
        if (cleanTelegramId && !/^\d{3,}$/.test(cleanTelegramId)) {
            return res.status(400).json({ error: "telegramId phải là chuỗi số (>= 3 chữ số) hoặc để trống" });
        }
        const roleMeta = readRoleAndScopes(req.body, "SUPPLIER");
        const newKey = {
            id: randomBytes(8).toString("hex"),
            name: name.trim().slice(0, 80),
            telegramId: cleanTelegramId || null,
            key: generateApiKey(),
            createdAt: new Date().toISOString(),
            active: true,
            ...roleMeta,
            ...readLimits(req.body),
        };
        await withSellerKeysStoreLock(async () => {
            const keys = await getApiKeys();
            keys.push(newKey);
            await saveApiKeys(keys);
        });
        logAction("web-admin", "CREATE_API_KEY", newKey.id, {
            name: newKey.name, telegramId: newKey.telegramId, role: newKey.role,
            maxKeysPerDay: newKey.maxKeysPerDay, maxTokensPerDay: newKey.maxTokensPerDay,
        });
        res.json({ key: newKey }); // Return full key only on creation
    } catch (e) { res.status(500).json({ error: e.message }); }
});

adminRouter.put("/keys/:id", async (req, res) => {
    try {
        const result = await withSellerKeysStoreLock(async () => {
            const keys = await getApiKeys();
            const k = keys.find((x) => x.id === req.params.id);
            if (!k) return { status: 404, error: "Key not found" };
            const { name, telegramId } = req.body || {};
            if (name && String(name).trim()) k.name = String(name).trim().slice(0, 80);
            if (telegramId !== undefined) {
                const clean = String(telegramId || "").trim();
                if (clean && !/^\d{3,}$/.test(clean)) {
                    return { status: 400, error: "telegramId không hợp lệ" };
                }
                k.telegramId = clean || null;
            }
            if (req.body?.role !== undefined || req.body?.scopes !== undefined) {
                const current = resolveSellerRoleAndScopes(k);
                const updatedRole = readRoleAndScopes(
                    { role: req.body.role ?? current.role, scopes: req.body.scopes },
                    current.role,
                );
                k.role = updatedRole.role;
                k.scopes = updatedRole.scopes;
            }
            if (req.body?.maxKeysPerDay !== undefined || req.body?.maxTokensPerDay !== undefined) {
                const limits = readLimits({
                    maxKeysPerDay: req.body.maxKeysPerDay ?? k.maxKeysPerDay,
                    maxTokensPerDay: req.body.maxTokensPerDay ?? k.maxTokensPerDay,
                });
                k.maxKeysPerDay = limits.maxKeysPerDay;
                k.maxTokensPerDay = limits.maxTokensPerDay;
            }
            await saveApiKeys(keys);
            const finalRole = resolveSellerRoleAndScopes(k);
            logAction("web-admin", "UPDATE_API_KEY", k.id, { name: k.name, telegramId: k.telegramId, role: finalRole.role });
            return { key: { ...k, ...finalRole, key: "sk_..." + k.key.slice(-8) } };
        });
        if (result.error) return res.status(result.status).json({ error: result.error });
        res.json({ ok: true, key: result.key });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Đọc trần cấp key từ body. Không hợp lệ (âm, NaN, chuỗi) → 0 = không giới hạn,
 * ĐÚNG như key cũ chưa từng có hai field này. KHÔNG fallback về một con số có giới
 * hạn: đang từ "không chặn" sang "chặn" một cách âm thầm là đổi hành vi của seller
 * đang chạy mà không ai ra quyết định đó.
 */
function readLimits(body = {}) {
    const cap = (v) => {
        if (v === undefined || v === null || v === "") return 0;
        const n = Math.floor(Number(v));
        return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return { maxKeysPerDay: cap(body.maxKeysPerDay), maxTokensPerDay: cap(body.maxTokensPerDay) };
}

/** PATCH /api/admin-react/seller-keys/keys/:id/limits — đổi trần cấp key. */
adminRouter.patch("/keys/:id/limits", async (req, res) => {
    try {
        const result = await withSellerKeysStoreLock(async () => {
            const keys = await getApiKeys();
            const k = keys.find((x) => x.id === req.params.id);
            if (!k) return { status: 404, error: "Key not found" };
            const limits = readLimits(req.body || {});
            k.maxKeysPerDay = limits.maxKeysPerDay;
            k.maxTokensPerDay = limits.maxTokensPerDay;
            await saveApiKeys(keys);
            logAction("web-admin", "UPDATE_API_KEY_LIMITS", k.id, { ...limits, name: k.name });
            return { limits };
        });
        if (result.error) return res.status(result.status).json({ error: result.error });
        res.json({ ok: true, ...result.limits });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

adminRouter.delete("/keys/:id", async (req, res) => {
    try {
        const deleted = await withSellerKeysStoreLock(async () => {
            let keys = await getApiKeys();
            const before = keys.length;
            keys = keys.filter((k) => k.id !== req.params.id);
            if (keys.length === before) return false;
            await saveApiKeys(keys);
            return true;
        });
        if (!deleted) return res.status(404).json({ error: "Key not found" });
        logAction("web-admin", "DELETE_API_KEY", req.params.id);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

adminRouter.patch("/keys/:id/toggle", async (req, res) => {
    try {
        const toggled = await withSellerKeysStoreLock(async () => {
            const keys = await getApiKeys();
            const k = keys.find((k) => k.id === req.params.id);
            if (!k) return null;
            k.active = !k.active;
            await saveApiKeys(keys);
            return { active: k.active, name: k.name };
        });
        if (!toggled) return res.status(404).json({ error: "Key not found" });
        logAction("web-admin", "TOGGLE_API_KEY", req.params.id, { active: toggled.active, name: toggled.name });
        res.json({ ok: true, active: toggled.active });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Seller API endpoints ─────────────────────────────────────────────────────
router.use(sellerAuth);

/** GET /api/seller/me & GET /api/seller/balance — xem thông tin seller, tài khoản liên kết và số dư ví */
const handleSellerMe = async (req, res) => {
    try {
        const telegramId = req.apiKey.telegramId;
        let balance = null;
        let user = null;
        if (telegramId) {
            balance = await getBalance(telegramId).catch(() => 0);
            user = await prisma.user.findUnique({
                where: { telegramId: String(telegramId) },
                select: { id: true, telegramId: true, firstName: true, vipLevel: true },
            }).catch(() => null);
        }
        const usdVndRate = getUsdVndRate();
        const { role, scopes } = resolveSellerRoleAndScopes(req.apiKey);
        res.json({
            ok: true,
            id: req.apiKey.id,
            name: req.apiKey.name,
            role,
            scopes,
            telegramId: telegramId || null,
            linkedUser: user ? { name: user.firstName, vipLevel: user.vipLevel } : null,
            balance: balance !== null ? balance : null,
            usdVndRate,
            limits: sellerLimits(req.apiKey),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
};
router.get("/me", handleSellerMe);
router.get("/balance", handleSellerMe);

/**
 * Order trả ra cho Seller API — WHITELIST field, KHÔNG BAO GIỜ spread cả document.
 *
 * Vì sao: `Order.deliveryContent` chứa payload ĐÃ GIAO. Với đơn API key đó là chuỗi
 * `sk-*` THẬT của khách (delivery.js ghi `{key, quotaTokens, rpm, ...}` vào đó); với
 * đơn STOCK_LINES đó là các dòng tài khoản/mật khẩu đã bán. Bên cạnh còn có
 * `odelegramId`, `chatId`, `userId`, `paymentRef`, `cryptoAddress`.
 *
 * Bản cũ của GET /orders/:id làm `res.json({ order: { ...order } })` — spread toàn
 * bộ. Nghĩa là bất kỳ ai giữ một key seller (chức năng của nó chỉ là NẠP HÀNG) đều
 * đọc được key API và tài khoản đã bán của MỌI khách: liệt kê id từ GET /orders
 * (limit 100/lần) rồi đọc từng cái. Một key supplier bị lộ = toàn bộ hàng shop đã
 * giao bị lộ, và hàng đó là hàng dùng được ngay, không thu hồi lại được.
 *
 * HAI endpoint phải dùng CHUNG hàm này. Mỗi chỗ tự chọn field là mỗi chỗ lệch nhau
 * được — lần sau thêm field vào một chỗ là chỗ kia tiếp tục rò.
 */
export function serializeOrderForSeller(order) {
    if (!order) return null;
    return {
        id: order.id,
        shortId: String(order.id || "").slice(-8).toUpperCase(),
        product: order.product?.name || order.productId,
        productId: order.productId,
        quantity: order.quantity,
        // `amount` giữ nguyên nghĩa cũ của endpoint danh sách (= finalAmount) để
        // không phá integration đang dùng.
        amount: order.finalAmount,
        currency: order.currency,
        status: order.status,
        paymentMethod: order.paymentMethod ?? null,
        createdAt: order.createdAt,
    };
}

/** GET /api/seller/products — list active products */
router.get("/products", async (req, res) => {
    try {
        const [rawProducts, hiddenCategories] = await Promise.all([
            prisma.product.findMany({
                where: { isActive: true },
                select: { id: true, name: true, price: true, currency: true, deliveryMode: true, description: true, payload: true, categoryId: true, unlisted: true },
                orderBy: { createdAt: "desc" },
            }),
            prisma.category?.findMany
                ? prisma.category.findMany({ where: { isActive: false }, select: { id: true } }).catch(() => [])
                : Promise.resolve([]),
        ]);
        const hiddenCategoryIds = new Set((hiddenCategories || []).map((c) => String(c.id)));
        const products = filterProductsByVisibleCategories(rawProducts, hiddenCategoryIds)
            .filter((p) => !p.unlisted && p.deliveryMode !== "API_KEY");
        const apiStockById = await getApiCallStockCounts(products).catch(() => new Map());
        const result = await Promise.all(products.map(async ({ payload: _payload, categoryId: _catId, unlisted: _unlisted, ...p }) => {
            if (p.deliveryMode === "STOCK_LINES") {
                const stock = await getStockCount(p.id).catch(() => 0);
                return { ...p, stock };
            }
            if (p.deliveryMode === "API_CALL") {
                return { ...p, stock: apiStockById.get(p.id) ?? null };
            }
            return { ...p, stock: null };
        }));
        res.json({ products: result });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shared logic for both /stock and /stock/text
const MAX_STOCK_UPLOAD_LINES = 5000;
const MAX_STOCK_LINE_LENGTH = 4096;
async function handleAddStock(req, res, lines) {
    const productId = typeof req.body?.productId === "string" ? req.body.productId.trim() : "";
    if (!productId) return res.status(400).json({ error: "productId bắt buộc" });
    if (lines.length > MAX_STOCK_UPLOAD_LINES) {
        return res.status(400).json({ error: `Tối đa ${MAX_STOCK_UPLOAD_LINES} dòng mỗi lần tải lên` });
    }
    const contents = lines.map((l) => String(l).trim()).filter(Boolean);
    if (!contents.length) return res.status(400).json({ error: "Không có dòng hợp lệ" });
    if (contents.some((c) => c.length > MAX_STOCK_LINE_LENGTH)) {
        return res.status(400).json({ error: `Mỗi dòng không được vượt quá ${MAX_STOCK_LINE_LENGTH} ký tự` });
    }
    const product = await prisma.product.findUnique({ where: { id: productId }, select: { id: true, name: true, deliveryMode: true } });
    if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm" });
    if (product.deliveryMode !== "STOCK_LINES") return res.status(400).json({ error: "Sản phẩm không dùng chế độ STOCK_LINES" });
    const result = await prisma.stockItem.createMany({ data: contents.map((content) => ({ productId, content })) });
    invalidateStockCache(productId);
    await autoEnableOnStock(productId);
    const currentStock = await prisma.stockItem.count({ where: { productId, isSold: false } });
    logAction(req.apiKey.name || req.apiKey.id, "SELLER_ADD_STOCK", productId, { count: result.count });
    res.json({ ok: true, added: result.count, totalStock: currentStock, product: product.name });
}

/** POST /api/seller/stock — upload stock lines (JSON array) [SUPPLIER ONLY] */
router.post("/stock", requireSellerScope(SELLER_SCOPES.STOCK), async (req, res) => {
    try {
        const lines = req.body?.lines;
        if (!Array.isArray(lines) || !lines.length) return res.status(400).json({ error: "lines phải là mảng không rỗng" });
        await handleAddStock(req, res, lines);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/** POST /api/seller/stock/text — upload stock as plain text (one line per row) [SUPPLIER ONLY] */
router.post("/stock/text", requireSellerScope(SELLER_SCOPES.STOCK), async (req, res) => {
    try {
        const text = req.body?.text;
        if (typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "text bắt buộc" });
        await handleAddStock(req, res, text.split("\n"));
    } catch (e) { res.status(500).json({ error: e.message }); }
});

const ALLOWED_ORDER_STATUSES = new Set(["PENDING", "PAID", "DELIVERED", "CANCELED", "EXPIRED"]);

/** GET /api/seller/orders — recent orders [SUPPLIER ONLY] */
router.get("/orders", requireSellerScope(SELLER_SCOPES.ORDERS), async (req, res) => {
    try {
        const rawStatus = typeof req.query.status === "string" ? req.query.status.trim().toUpperCase() : "";
        if (rawStatus && !ALLOWED_ORDER_STATUSES.has(rawStatus)) {
            return res.status(400).json({ error: "Trạng thái đơn hàng không hợp lệ" });
        }
        const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 20)));
        const where = {};
        if (rawStatus) where.status = rawStatus;
        const orders = await prisma.order.findMany({
            where,
            take: limit,
            orderBy: { createdAt: "desc" },
            include: { product: { select: { id: true, name: true } } },
        });
        res.json({ orders: orders.map((o) => serializeOrderForSeller(o)) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/** GET /api/seller/orders/:id [SUPPLIER ONLY] */
router.get("/orders/:id", requireSellerScope(SELLER_SCOPES.ORDERS), async (req, res) => {
    try {
        const order = await prisma.order.findUnique({
            where: { id: req.params.id },
            include: { product: { select: { id: true, name: true } } },
        });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn hàng" });
        // KHÔNG spread `order`: xem serializeOrderForSeller.
        res.json({ order: serializeOrderForSeller(order) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/** GET /api/seller/stats — basic shop stats [SUPPLIER ONLY] */
router.get("/stats", requireSellerScope(SELLER_SCOPES.SHOP_STATS), async (req, res) => {
    try {
        const [totalOrders, pendingOrders, totalProducts, myKeys] = await Promise.all([
            prisma.order.count({ where: { status: { in: ["PAID", "DELIVERED"] } } }),
            prisma.order.count({ where: { status: "PENDING" } }),
            prisma.product.count({ where: { isActive: true } }),
            countSellerIssuedKeys(req.apiKey.id),
        ]);
        // `myKeys` = key do CHÍNH API key này cấp. Không đếm lẫn key của shop hay
        // của seller khác — con số đó không phải việc của họ.
        res.json({ totalOrders, pendingOrders, totalProducts, myKeys });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Seller Key API: tạo & quản lý key sk-* ───────────────────────────────────
//
// Seller là BÊN THỨ BA giữ một API key, không phải admin bảng web. Ba nguyên tắc
// rút ra từ chính lỗ hổng đã sửa ở serializeOrderForSeller:
//
//   1. WHITELIST field trả ra. Không bao giờ spread một document.
//   2. Chuỗi `sk-*` chỉ được trả về ĐÚNG MỘT LẦN, trong response của POST /keys.
//      List/detail trả bản che. Một request GET gọi lại được bao nhiêu lần cũng
//      không được trở thành cách đọc lại kho key: lộ một bản log hay một response
//      cache là lộ toàn bộ key đang sống của khách.
//   3. Scope theo `req.apiKey.id`. Seller A không thấy, không sửa được key của
//      seller B hay key shop tự cấp.
//
// `telegramId` trong response key KHÔNG phải rò rỉ: chính seller gửi nó lên lúc tạo
// key. Khác với `odelegramId` của Order (khách của SHOP — supplier không có lý do gì
// biết), nên endpoint thống kê chi tiêu bên dưới vẫn phải ẩn danh người mua.

/**
 * Số liệu SỐNG của một key, whitelist.
 *
 * `liveOk: false` (không đọc được provider) thì trả `live: false, status: "unknown"`
 * chứ KHÔNG suy ra "missing". admin đã xoá key và mạng đang hỏng là hai chuyện khác
 * nhau hoàn toàn, và seller đọc nhầm cái sau thành cái trước sẽ đi cấp lại key cho
 * khách đang dùng tốt.
 */
export function liveKeyViewForSeller(st, row, now, quotaRefPrice, liveOk) {
    if (!liveOk || !st) {
        // Không có số liệu provider thì vẫn suy được trục THỜI GIAN từ mốc đã lưu —
        // có còn hơn không, nhưng phải nói rõ là không có quota.
        const expMs = row?.expiresAt ? new Date(row.expiresAt).getTime() : null;
        const expired = expMs !== null && Number.isFinite(expMs) && expMs <= now;
        return {
            live: false,
            status: expired ? "expired" : "unknown",
            usedPct: null, daysLeft: expired ? 0 : null,
            unlimitedQuota: null, enabled: null,
            quotaTokensLive: null, usedTokensLive: null,
        };
    }
    const expiresAt = st.expiresAt ?? row?.expiresAt ?? null;
    const life = keyLifecycle({ ...st, expiresAt }, now);
    const hasQuota = st.quotaLimit > 0;
    return {
        live: true,
        status: classifyKeyStatus(life, { enabled: st.enabled }),
        // quota_limit = 0 là VÔ HẠN trên provider, không phải "0 token". Trả null
        // thay vì 0 để client không hiện "còn 0 token" cho một key không giới hạn.
        quotaTokensLive: hasQuota ? toDisplayTokens(st.quotaLimit, quotaRefPrice) : null,
        usedTokensLive: hasQuota ? toDisplayTokens(st.quotaUsed, quotaRefPrice) : null,
        usedPct: hasQuota ? Math.round(life.usedPct) : null,
        unlimitedQuota: life.unlimitedQuota,
        daysLeft: life.daysLeft === null ? null : Math.ceil(life.daysLeft),
        expiresAtLive: st.expiresAt || null,
        enabled: st.enabled !== false,
        lastUsedAt: st.lastUsedAt || null,
        rpmLive: st.rpm, effectiveRpm: st.effectiveRpm,
        renewability: renewability({ quotaLimit: st.quotaLimit, expiresAt }),
    };
}

/** Key trả ra cho seller — whitelist, không spread. */
export function serializeKeyForSeller(row, { live = null, revealKey = false } = {}) {
    if (!row) return null;
    const out = {
        id: row.id,
        key: revealKey ? (row.key || null) : maskApiKey(row.key),
        keyRevealed: !!revealKey,
        // `pending: true` = đã giữ chỗ nhưng provider chưa trả key (hoặc process chết
        // giữa chừng). Seller cần phân biệt được với "key đã cấp" để không báo khách.
        pending: !row.key,
        telegramId: row.telegramId ? String(row.telegramId) : null,
        quotaTokens: Number(row.quotaTokens) || 0,
        rpm: Number(row.rpm) || 0,
        models: Array.isArray(row.models) ? row.models : [],
        profileId: row.profileId ?? null,
        profileName: row.profileName || "",
        expiresAt: row.expiresAt || null,
        renewCount: Number(row.renewCount) || 0,
        lastRenewAt: row.lastRenewAt || null,
        createdAt: row.createdAt || null,
        hidden: !!row.hiddenAt,
    };
    if (live) out.live = live;
    return out;
}

/**
 * Ẩn danh `odelegramId` cho endpoint thống kê của seller.
 *
 * HMAC chứ không phải sha256 trần: telegramId chỉ ~10 chữ số, một GPU băm hết
 * không gian đó trong khoảng một giây, nên hash không khoá = ẩn danh trang trí.
 * Khoá là `USER_API_SECRET` của MÁY CHỦ — seller không có nó thì không dò ngược được.
 * Hệ quả: cùng một khách ra HAI mã khác nhau với hai seller khác nhau, và không đổi
 * được sang `sellerKeyId` khác (đổi seller key là mất khả năng nối chuỗi cũ — chấp
 * nhận được, đó là mặt trái của việc không cho họ biết ai là ai).
 */
export function pseudonymizeUser(sellerKeyId, telegramId, secret) {
    const id = String(telegramId ?? "").trim();
    if (!id) return null;
    const key = String(secret || "");
    if (!key) return null;
    const mac = createHash("sha256").update(`${key}|${sellerKeyId || ""}|${id}`).digest("hex");
    return `u_${mac.slice(0, 20)}`;
}

/**
 * Đọc clientRef từ body. Quá dài thì BÁO LỖI chứ không cắt.
 *
 * `namespacedClientRef` có cắt ở 120 ký tự làm lưới an toàn, nhưng im lặng dùng bản
 * cắt là một lỗi khó thấy nhất có thể: hai clientRef khác nhau quá 120 ký tự ra cùng
 * một giá trị, request thứ hai nhận `duplicate: true` kèm một key đã che, và seller
 * không bao giờ có key cho khách mà cũng không nhận được lỗi nào.
 */
function readClientRef(body = {}) {
    const ref = body.clientRef == null ? "" : String(body.clientRef).trim();
    if (ref.length > SELLER_CLIENT_REF_MAX) {
        return { ref: null, error: `clientRef tối đa ${SELLER_CLIENT_REF_MAX} ký tự` };
    }
    return { ref, error: null };
}

/** Trần cấp key theo ngày của MỘT seller key. 0 / thiếu = không giới hạn. */function sellerLimits(apiKey = {}) {
    const intOr0 = (v) => {
        const n = Math.floor(Number(v));
        return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return { maxKeysPerDay: intOr0(apiKey.maxKeysPerDay), maxTokensPerDay: intOr0(apiKey.maxTokensPerDay) };
}

/** Cấu hình server, chỉ trả những gì seller được phép biết. */
function publicProfileView(p) {
    return {
        profileId: p.profileId ?? null,
        name: p.profileName || "",
        enabled: p.enabled !== false && p.shopEnabled !== false,
        configured: !!p.configured,
        usdPerMtoken: Number(p.usdPerMtoken) || 0,
        maxBuyTokens: Number(p.maxBuyTokens) || 0,
        defaultRpm: Number(p.rpm) || 0,
        defaultValidDays: Number(p.validDays) || 0,
        rpmPresets: Array.isArray(p.rpmPresets) ? p.rpmPresets : [],
        daysPresets: Array.isArray(p.daysPresets) ? p.daysPresets : [],
        models: Array.isArray(p.models) ? p.models : [],
        // base / adminToken / userId / fallbackGroups CỐ TÌNH không có ở đây.
        endpoint: p.endpoint || "",
        usageUrl: p.usageUrl || "",
        docUrl: p.docUrl || "",
    };
}

/** GET /api/seller/profiles — các "server" đang mở bán, kèm giới hạn + đơn giá. */
router.get("/profiles", async (req, res) => {
    try {
        const profiles = await getProfiles();
        res.json({ profiles: profiles.map(publicProfileView) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

async function resolveRequestedProfile(rawProfileId) {
    if (rawProfileId === undefined || rawProfileId === null || String(rawProfileId).trim() === "") {
        const cfg = await getProfileConfig(null);
        return { ok: true, profileId: cfg.profileId ?? null, cfg };
    }
    const parsed = Number(String(rawProfileId).trim());
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return { ok: false, status: 400, error: "profileId không hợp lệ", code: "invalid_profile" };
    }
    const profiles = await getProfiles().catch(() => []);
    if (profiles.length > 0 && !profiles.some((p) => (p.profileId ?? p.id) === parsed)) {
        return { ok: false, status: 400, error: `Không tìm thấy server (profileId=${parsed})`, code: "invalid_profile" };
    }
    const cfg = await getProfileConfig(parsed);
    return { ok: true, profileId: parsed, cfg };
}

function parseNonNegIntField(raw, fieldName, { max = Infinity } = {}) {
    if (raw === undefined || raw === null || String(raw).trim() === "") return { ok: true, value: 0 };
    const n = Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        return { ok: false, error: `${fieldName} phải là số nguyên không âm` };
    }
    if (n > max) {
        return { ok: false, error: `${fieldName} vượt ${max}` };
    }
    return { ok: true, value: n };
}

/** POST /api/seller/quote — báo giá tạo mới hoặc gia hạn key trước khi trừ ví. */
router.post("/quote", async (req, res) => {
    try {
        const b = req.body || {};
        const sellerTelegramId = req.apiKey?.telegramId ? String(req.apiKey.telegramId).trim() : null;
        const usdVndRate = getUsdVndRate();
        const balance = sellerTelegramId ? await getBalance(sellerTelegramId).catch(() => 0) : null;

        if (b.keyId) {
            const row = await getSellerIssuedKey(b.keyId, req.apiKey.id);
            if (!row) return res.status(404).json({ error: "Không tìm thấy key (hoặc key không thuộc API key này)" });
            if (row.hiddenAt) return res.status(409).json({ error: "Key đã bị thu hồi hoặc ẩn, không thể gia hạn", code: "key_hidden" });

            const tokParsed = parseNonNegIntField(b.addTokens, "addTokens");
            if (!tokParsed.ok) return res.status(400).json({ error: tokParsed.error });
            const daysParsed = parseNonNegIntField(b.addDays, "addDays", { max: MAX_KEY_DAYS });
            if (!daysParsed.ok) return res.status(400).json({ error: daysParsed.error });
            const addTokens = tokParsed.value;
            const addDays = daysParsed.value;
            if (!addTokens && !addDays) return res.status(400).json({ error: "Cần addTokens hoặc addDays > 0" });

            const cfg = await getProfileConfig(row.profileId);
            if (!cfg.configured) return res.status(400).json({ error: "Server của key chưa được cấu hình" });
            if (cfg.shopEnabled === false) return res.status(409).json({ error: "Tính năng API key hiện đang tạm tắt", code: "disabled" });
            if (addTokens > 0) {
                const p = parseTokenAmount(addTokens, { min: 1, max: Number(cfg.maxBuyTokens) || undefined });
                if (!p.ok) return res.status(400).json({ error: `addTokens không hợp lệ (${p.error})` });
            }

            let liveKeyTokens = Number(row.quotaTokens) || 0;
            let liveExpiresAt = row.expiresAt;
            let liveRpm = row.rpm;
            if (row.externalId) {
                const st = await getKeyStatus(row.externalId, row.profileId).catch(() => null);
                if (st?.ok) {
                    liveKeyTokens = st.quotaLimit > 0 ? toDisplayTokens(st.quotaLimit, cfg.quotaRefPrice) : 0;
                    liveExpiresAt = st.expiresAt ?? liveExpiresAt;
                    if (st.rpm > 0) liveRpm = st.rpm;
                }
            }

            const factors = (o) => keyPriceFactors(o, cfg);
            const dlEst = remainingDaysForPricing({ expiresAt: liveExpiresAt }, Date.now());
            const estValueUsd = priceAddTokens(addTokens, {
                usdPerMtoken: cfg.usdPerMtoken,
                rpm: liveRpm,
                factors,
                daysLeft: dlEst === null ? null : dlEst + (addDays > 0 ? addDays : 0),
            }) + priceAddDays(addDays, {
                keyTokens: liveKeyTokens,
                usdPerMtoken: cfg.usdPerMtoken,
                rpm: liveRpm,
                factors,
            });
            const priceVnd = vndAmountForUsd(estValueUsd, usdVndRate);
            return res.json({
                ok: true,
                mode: "renew",
                priceUsd: estValueUsd,
                priceVnd,
                balance,
                canPay: balance === null || balance >= priceVnd,
                shortfall: balance !== null && balance < priceVnd ? priceVnd - balance : 0,
            });
        }

        const resolved = await resolveRequestedProfile(b.profileId);
        if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error, code: resolved.code });
        const { cfg } = resolved;
        if (!cfg.configured) return res.status(400).json({ error: "Shop chưa cấu hình GPT2API" });
        if (cfg.enabled === false || cfg.shopEnabled === false) {
            return res.status(409).json({ error: "Server này hiện đang tạm ngừng bán", code: "disabled" });
        }

        const parsedTokens = parseTokenAmount(b.tokens ?? b.quotaTokens, { min: MIN_BUY_TOKENS, max: Number(cfg.maxBuyTokens) || undefined });
        if (!parsedTokens.ok) return res.status(400).json({ error: `tokens không hợp lệ (${parsedTokens.error})` });

        let rpm = 0;
        if (b.rpm !== undefined && b.rpm !== null && String(b.rpm).trim() !== "") {
            const p = parseRpmAmount(b.rpm, { min: MIN_KEY_RPM, max: MAX_KEY_RPM });
            if (!p.ok) return res.status(400).json({ error: `rpm không hợp lệ (${p.error})` });
            rpm = p.rpm;
        }
        let validDays = null;
        if (b.validDays !== undefined && b.validDays !== null && String(b.validDays).trim() !== "") {
            const p = parseDaysAmount(b.validDays, { min: MIN_KEY_DAYS, max: MAX_KEY_DAYS });
            if (!p.ok) return res.status(400).json({ error: `validDays không hợp lệ (${p.error})` });
            validDays = p.days;
        }
        const effectiveRpm = rpm || cfg.rpm || 0;
        const effectiveDays = validDays ?? cfg.validDays ?? 0;
        const priceUsd = priceUsdForKey({ tokens: parsedTokens.tokens, rpm: effectiveRpm, validDays: effectiveDays }, cfg.usdPerMtoken, cfg);
        const priceVnd = vndAmountForUsd(priceUsd, usdVndRate);
        res.json({
            ok: true,
            mode: "create",
            tokens: parsedTokens.tokens,
            rpm: effectiveRpm,
            validDays: effectiveDays,
            priceUsd,
            priceVnd,
            balance,
            canPay: balance === null || balance >= priceVnd,
            shortfall: balance !== null && balance < priceVnd ? priceVnd - balance : 0,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * POST /api/seller/keys — cấp một key sk-* THẬT. Tốn quota của shop.
 *
 * Body: `{ telegramId?, tokens, rpm?, validDays?, profileId?, clientRef?, notify?, name? }`
 *   - `telegramId` bỏ trống = key không thuộc khách nào của bot, chỉ quản lý qua
 *     Seller API. Có giá trị hợp lệ thì key hiện trong `/mykey` của người đó.
 *   - `clientRef` là khoá idempotency. Client NÊN gửi: retry sau timeout mà không có
 *     nó thì mỗi lần retry là một key thật nữa được tạo ra.
 *
 * Trả chuỗi `key` đầy đủ ĐÚNG MỘT LẦN ở đây.
 */
router.post("/keys", async (req, res) => {
    try {
        const b = req.body || {};
        const rawTelegramId = b.telegramId == null ? "" : String(b.telegramId).trim();
        const { ref: clientRef, error: refError } = readClientRef(b);
        if (refError) return res.status(400).json({ error: refError, code: "client_ref_too_long" });
        const notify = b.notify === true;
        const sellerTelegramId = req.apiKey.telegramId ? String(req.apiKey.telegramId).trim() : null;
        const canActForThirdParty = hasSellerScope(req.apiKey, SELLER_SCOPES.STOCK);

        if (rawTelegramId && !/^\d{3,}$/.test(rawTelegramId)) {
            return res.status(400).json({ error: "telegramId phải là chuỗi chữ số (>= 3 ký tự), hoặc bỏ trống" });
        }
        if (rawTelegramId && !canActForThirdParty && rawTelegramId !== sellerTelegramId) {
            return res.status(403).json({
                error: "Key RESELLER không được gán key hoặc gửi tin nhắn tới Telegram ID của người khác.",
                code: "INSUFFICIENT_SCOPE",
                requiredScope: SELLER_SCOPES.STOCK,
            });
        }
        if (notify && !rawTelegramId && !sellerTelegramId) {
            // Không có người nhận hợp lệ
        } else if (notify && rawTelegramId && !canActForThirdParty && rawTelegramId !== sellerTelegramId) {
            return res.status(403).json({
                error: "Key RESELLER không được dùng bot gửi tin nhắn tới người dùng khác.",
                code: "INSUFFICIENT_SCOPE",
                requiredScope: SELLER_SCOPES.STOCK,
            });
        }

        const resolved = await resolveRequestedProfile(b.profileId);
        if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error, code: resolved.code });
        const { profileId, cfg } = resolved;
        if (!cfg.configured) return res.status(400).json({ error: "Shop chưa cấu hình GPT2API" });
        if (cfg.enabled === false || cfg.shopEnabled === false) {
            return res.status(409).json({ error: "Server này hiện đang tạm ngừng bán", code: "disabled" });
        }

        const parsedTokens = parseTokenAmount(b.tokens ?? b.quotaTokens, { min: MIN_BUY_TOKENS, max: Number(cfg.maxBuyTokens) || undefined });
        if (!parsedTokens.ok) {
            return res.status(400).json({
                error: `tokens không hợp lệ (${parsedTokens.error})`,
                min: parsedTokens.min ?? MIN_BUY_TOKENS, max: parsedTokens.max ?? null,
            });
        }
        const tokens = parsedTokens.tokens;

        // rpm / validDays bỏ trống = dùng mặc định của server. Chỉ validate khi có gửi.
        let rpm = 0;
        if (b.rpm !== undefined && b.rpm !== null && String(b.rpm).trim() !== "") {
            const p = parseRpmAmount(b.rpm, { min: MIN_KEY_RPM, max: MAX_KEY_RPM });
            if (!p.ok) return res.status(400).json({ error: `rpm không hợp lệ (${p.error})`, min: p.min, max: p.max });
            rpm = p.rpm;
        }
        let validDays = null;
        if (b.validDays !== undefined && b.validDays !== null && String(b.validDays).trim() !== "") {
            const p = parseDaysAmount(b.validDays, { min: MIN_KEY_DAYS, max: MAX_KEY_DAYS });
            if (!p.ok) return res.status(400).json({ error: `validDays không hợp lệ (${p.error})`, min: p.min, max: p.max });
            validDays = p.days;
        }
        let tpm = DEFAULT_KEY_TPM;
        if (b.tpm !== undefined && b.tpm !== null && String(b.tpm).trim() !== "") {
            const p = parseTpmAmount(b.tpm, { min: MIN_KEY_TPM, max: MAX_KEY_TPM });
            if (!p.ok) return res.status(400).json({ error: `tpm không hợp lệ (${p.error})`, min: p.min, max: p.max });
            tpm = p.tpm;
        }

        const usdVndRate = getUsdVndRate();
        const priceUsd = priceUsdForKey({ tokens, rpm: rpm || cfg.rpm, validDays: validDays ?? cfg.validDays }, cfg.usdPerMtoken, cfg);
        const priceVnd = vndAmountForUsd(priceUsd, usdVndRate);
        if (sellerTelegramId && Number(cfg.usdPerMtoken) > 0 && priceVnd <= 0) {
            return res.status(400).json({ error: "Đơn giá quá nhỏ không hợp lệ", code: "invalid_price" });
        }

        let sellerOrder = null;
        let walletDebitResult = null;
        let claim = null;

        // Khóa tuần tự theo sellerKeyId cho cụm kiểm tra trần ngày -> trừ ví -> giữ chỗ slot,
        // chặn race condition gửi hàng loạt request song song vượt trần / lặp đơn.
        await withSellerLimitLock(req.apiKey.id, async () => {
            const { maxKeysPerDay, maxTokensPerDay } = sellerLimits(req.apiKey);
            if (maxKeysPerDay || maxTokensPerDay) {
                const since = dayStartUtc(dayKey(new Date(), DEFAULT_TZ_OFFSET_MINUTES), DEFAULT_TZ_OFFSET_MINUTES);
                const used = await sellerUsageSince(req.apiKey.id, since);
                const projectedKeys = used.keys + (Number(used.inFlightKeys) || 0) + 1;
                const projectedTokens = used.tokens + (Number(used.inFlightTokens) || 0) + tokens;
                if (maxKeysPerDay && projectedKeys > maxKeysPerDay) {
                    res.status(429).json({
                        error: `Vượt trần ${maxKeysPerDay} key/ngày`,
                        usedToday: used.keys + (Number(used.inFlightKeys) || 0),
                        limit: maxKeysPerDay,
                    });
                    return;
                }
                if (maxTokensPerDay && projectedTokens > maxTokensPerDay) {
                    res.status(429).json({
                        error: `Vượt trần ${maxTokensPerDay} token/ngày`,
                        usedToday: used.tokens + (Number(used.inFlightTokens) || 0),
                        limit: maxTokensPerDay,
                    });
                    return;
                }
            }

            if (sellerTelegramId) {
                const balance = await getBalance(sellerTelegramId);
                if (balance < priceVnd) {
                    res.status(400).json({
                        error: `Số dư ví không đủ. Cần ${priceVnd.toLocaleString("vi-VN")}đ ($${priceUsd.toFixed(2)}), hiện có ${balance.toLocaleString("vi-VN")}đ. Vui lòng nạp thêm tiền vào bot Telegram.`,
                        code: "insufficient_balance",
                        requiredVnd: priceVnd,
                        currentBalance: balance,
                        shortfall: priceVnd - balance,
                        requiredUsd: priceUsd,
                    });
                    return;
                }

                const apiKeyProduct = await getOrCreateApiKeyProduct();
                sellerOrder = await prisma.order.create({
                    data: {
                        odelegramId: sellerTelegramId,
                        chatId: sellerTelegramId,
                        productId: apiKeyProduct.id,
                        quantity: 1,
                        amount: priceVnd,
                        discount: 0,
                        finalAmount: priceVnd,
                        currency: "VND",
                        displayCurrency: "USD",
                        displayUnitPrice: priceUsd,
                        displayFinalUsd: priceUsd,
                        cryptoUsdVndRate: usdVndRate,
                        status: "PENDING",
                        paymentMethod: "wallet",
                        source: "api",
                        oderId: clientRef || null,
                    },
                });

                walletDebitResult = await walletPurchase(
                    sellerTelegramId,
                    priceVnd,
                    sellerOrder.id,
                    `Seller API: Cấp key AI ${tokens} token`,
                );

                if (!walletDebitResult.success) {
                    await prisma.order.update({ where: { id: sellerOrder.id }, data: { status: "CANCELED" } });
                    res.status(400).json({ error: walletDebitResult.error, code: "debit_failed" });
                    return;
                }
            }

            // ── Giữ chỗ TRƯỚC khi gọi provider ───────────────────────────────────
            claim = await claimSellerKeySlot({
                telegramId: rawTelegramId || "",
                quotaTokens: tokens,
                sellerKeyId: req.apiKey.id,
                sellerKeyName: req.apiKey.name,
                clientRef: clientRef || null,
                profileId,
            });
            if (!claim.claimed) {
                if (sellerTelegramId && sellerOrder && priceVnd > 0) {
                    await walletRefund(sellerTelegramId, priceVnd, sellerOrder.id, "Hoàn tiền: clientRef bị trùng lặp").catch(() => {});
                    await prisma.order.update({ where: { id: sellerOrder.id }, data: { status: "CANCELED" } }).catch(() => {});
                }
                const row = claim.row;
                logAction(req.apiKey.name || req.apiKey.id, "SELLER_KEY_DUPLICATE", row?.id || clientRef, { clientRef });
                res.status(200).json({
                    ok: true, duplicate: true,
                    id: row?.id || null,
                    key: maskApiKey(row?.key),
                    pending: !row?.key,
                    note: "clientRef này đã được dùng. Key đầy đủ chỉ trả về ở lần tạo đầu tiên.",
                });
            }
        });
        if (res.headersSent || !claim?.claimed) return;

        const created = await createApiKey({
            quotaTokens: tokens,
            name: String(b.name || "").trim().slice(0, 60) || `seller-${req.apiKey.name || req.apiKey.id}-${Date.now()}`,
            rpm: rpm > 0 ? rpm : undefined,
            tpm: tpm > 0 ? tpm : undefined,
            validDays: validDays === null ? undefined : validDays,
            profileId,
            allowDisabledProfile: false,
        });

        if (!created.ok) {
            const safe = isSafeApiKeyCreateFailure(created);
            if (safe) {
                // Chỉ hoàn tiền ví NGAY nếu chắc chắn key chưa tạo được bên provider.
                if (sellerTelegramId && sellerOrder && priceVnd > 0) {
                    await walletRefund(
                        sellerTelegramId,
                        priceVnd,
                        sellerOrder.id,
                        `Hoàn tiền: tạo key thất bại (${created.message || created.code})`,
                    ).catch((err) => console.error("[seller-api] refund failed:", err));
                    await prisma.order.update({
                        where: { id: sellerOrder.id },
                        data: { status: "CANCELED", deliveryError: created.message },
                    }).catch(() => {});
                }
                await discardSellerKeySlot(claim.row.id).catch(() => {});
                return res.status(created.code === "disabled" ? 409 : 502).json({
                    error: created.message || "GPT2API từ chối tạo key. Tiền đã được hoàn lại ví.", code: created.code, retryable: true,
                });
            }
            // Lỗi mơ hồ: GIỮ trạng thái đơn + tiền để tránh vừa nhận key upstream vừa nhận hoàn tiền; admin đối soát reconcileId.
            if (sellerOrder) {
                await prisma.order.update({
                    where: { id: sellerOrder.id },
                    data: { deliveryError: `AMBIGUOUS:${created.code || "unknown"}:${claim.row.id}` },
                }).catch(() => {});
            }
            await prisma.issuedApiKey.update({
                where: { id: claim.row.id },
                data: { wipError: `${created.code || "unknown"}: ${created.message || ""}`.slice(0, 300) },
            }).catch(() => {});
            logAction(req.apiKey.name || req.apiKey.id, "SELLER_KEY_AMBIGUOUS", claim.row.id, { code: created.code, clientRef });
            return res.status(502).json({
                error: created.message || "Không xác định được key đã được tạo hay chưa",
                code: created.code,
                retryable: false,
                reconcileId: claim.row.id,
                refundPendingReconcile: Boolean(sellerOrder),
                note: "Yêu cầu có thể đã tạo key phía nhà cung cấp. ĐỪNG retry bằng clientRef khác — gửi lại đúng clientRef này, hoặc báo shop đối soát reconcileId.",
            });
        }

        const expiresAt = created.expiresAt
            || (validDays ? new Date(Date.now() + validDays * 86_400_000).toISOString() : null);

        const saved = await finalizeSellerKeySlot(claim.row.id, {
            key: created.key,
            externalId: created.id,
            expiresAt,
            quotaTokens: tokens,
            rpm: rpm || cfg.rpm || 0,
            models: cfg.models || [],
            profileId: created.profileId ?? cfg.profileId ?? null,
            profileName: created.profileName || cfg.profileName || "",
            priceUsd,
        });

        if (sellerOrder) {
            await prisma.order.update({
                where: { id: sellerOrder.id },
                data: {
                    status: "DELIVERED",
                    paymentRef: walletDebitResult?.transaction?.id || `WALLET:${sellerOrder.id}`,
                    deliveryContent: JSON.stringify({
                        issuedKey: created.key,
                        quotaTokens: tokens,
                        rpm: rpm || cfg.rpm || 0,
                        validDays,
                        expiresAt,
                    }),
                },
            }).catch(() => {});
        }

        invalidateKeyStatusCache();
        logAction(req.apiKey.name || req.apiKey.id, "SELLER_CREATE_KEY", saved?.id || claim.row.id, {
            telegramId: rawTelegramId || null, tokens, rpm, validDays, profile: created.profileName || cfg.profileName || "",
            externalId: created.id, priceUsd, priceVnd: sellerTelegramId ? priceVnd : null, clientRef: clientRef || null,
        });

        let notified = false;
        if (notify && rawTelegramId && _bot?.telegram) {
            try {
                await _bot.telegram.sendMessage(rawTelegramId, apiKeyMessage({
                    key: created.key, quotaTokens: tokens, rpm: rpm || cfg.rpm || 0,
                    tpm: tpm || cfg.tpm || DEFAULT_KEY_TPM,
                    models: cfg.models || [], endpoint: cfg.endpoint, usageUrl: cfg.usageUrl,
                    mykeyCommand: "/mykey", kind: "buy", expiresAt, lang: "vi", icon: iconOf,
                }), { parse_mode: "HTML" });
                notified = true;
            } catch (e) { console.error("[seller-api] notify fail:", e.message); }
        }

        res.json({
            ok: true,
            id: saved?.id || claim.row.id,
            key: created.key,
            keyMasked: maskApiKey(created.key),
            externalId: created.id || null,
            telegramId: rawTelegramId || null,
            quotaTokens: tokens,
            rpm: rpm || cfg.rpm || 0,
            tpm: tpm || cfg.tpm || DEFAULT_KEY_TPM,
            validDays: validDays ?? cfg.validDays ?? 0,
            expiresAt,
            profile: {
                id: cfg.profileId,
                name: cfg.profileName,
            },
            profileId: created.profileId ?? cfg.profileId ?? null,
            profileName: created.profileName || cfg.profileName || "",
            models: cfg.models || [],
            endpoint: cfg.endpoint || "",
            usageUrl: cfg.usageUrl || "",
            priceUsd,
            priceVnd: sellerTelegramId ? priceVnd : null,
            newBalance: walletDebitResult?.newBalance ?? null,
            notified,
            notifySkipped: notify && !notified ? (!rawTelegramId ? "no_telegram_id" : "send_failed") : null,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/** GET /api/seller/keys — key do CHÍNH seller này cấp. Không trả chuỗi sk-* thật. */
router.get("/keys", async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
        const page = Math.max(1, Number(req.query.page) || 1);
        // `live=0` để bỏ qua việc gọi provider — client chỉ cần danh sách thì đỡ 4
        // request HTTP mỗi lần phân trang.
        const wantLive = String(req.query.live ?? "1") !== "0";

        const [rows, total] = await Promise.all([
            listSellerIssuedKeys({ sellerKeyId: req.apiKey.id, limit, skip: (page - 1) * limit }),
            countSellerIssuedKeys(req.apiKey.id),
        ]);

        let liveOk = false;
        let statusById = new Map();
        const cfgByProfile = new Map();
        if (wantLive && rows.length) {
            // Key có thể nằm trên nhiều server, mỗi server một lần đọc (có cache 60s).
            const profileIds = [...new Set(rows.map((r) => r.profileId ?? null))];
            const results = await Promise.all(profileIds.map(async (pid) => {
                const [st, cfg] = await Promise.all([listKeyStatusesCached(pid), getProfileConfig(pid)]);
                return { pid, st, cfg };
            }));
            for (const { pid, st, cfg } of results) {
                cfgByProfile.set(String(pid ?? ""), cfg);
                if (st?.ok) {
                    liveOk = true;
                    for (const [k, v] of st.byId || new Map()) statusById.set(k, v);
                }
            }
            // Chỉ một server đọc hỏng thì liveOk vẫn true nhờ server kia, nhưng key
            // của server hỏng sẽ ra status "unknown" — đúng hơn là báo cả bảng hỏng.
        }

        const now = Date.now();
        res.json({
            keys: rows.map((r) => serializeKeyForSeller(r, {
                live: wantLive ? liveKeyViewForSeller(statusById.get(r.externalId), r, now, cfgByProfile.get(String(r.profileId ?? ""))?.quotaRefPrice, liveOk) : null,
            })),
            page, limit, total,
            pages: Math.max(1, Math.ceil(total / limit)),
            liveOk: wantLive ? liveOk : null,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/** GET /api/seller/keys/:id — chi tiết MỘT key, đọc số liệu sống trực tiếp. */
router.get("/keys/:id", async (req, res) => {
    try {
        const row = await getSellerIssuedKey(req.params.id, req.apiKey.id);
        if (!row) return res.status(404).json({ error: "Không tìm thấy key (hoặc key không thuộc API key này)" });

        const cfg = await getProfileConfig(row.profileId);
        let st = null;
        let liveOk = false;
        if (row.externalId) {
            const r = await getKeyStatus(row.externalId, row.profileId);
            liveOk = !!r?.ok;
            st = r?.ok ? r : null;
        }
        res.json({
            key: serializeKeyForSeller(row, {
                live: liveKeyViewForSeller(st, row, Date.now(), cfg.quotaRefPrice, liveOk),
            }),
            endpoint: cfg.endpoint || "",
            usageUrl: cfg.usageUrl || "",
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * PATCH /api/seller/keys/:id — gia hạn: `{ addTokens?, addDays?, clientRef? }`.
 *
 * `quota_limit` bên provider là số TUYỆT ĐỐI và `renewApiKey` đọc-rồi-cộng, nên chạy
 * hai lần là tặng khách thêm một lần token. Hai lớp chặn:
 *   - `clientRef` trùng với `lastRenewRef` → trả lại kết quả cũ, KHÔNG gọi provider.
 *   - claim atomic `renewWipAt: null` → hai request song song chỉ một cái qua.
 * Process chết giữa PATCH và finalize thì cờ WIP Ở LẠI và mọi lần sau nhận 409 —
 * cố ý. Tự nhả cờ là tự chọn "có thể cấp trùng quota" thay cho "admin phải đối soát".
 */
router.patch("/keys/:id", async (req, res) => {
    try {
        const b = req.body || {};
        const tokParsed = parseNonNegIntField(b.addTokens, "addTokens");
        if (!tokParsed.ok) return res.status(400).json({ error: tokParsed.error });
        const daysParsed = parseNonNegIntField(b.addDays, "addDays", { max: MAX_KEY_DAYS });
        if (!daysParsed.ok) return res.status(400).json({ error: daysParsed.error });
        const addTokens = tokParsed.value;
        const addDays = daysParsed.value;
        if (!addTokens && !addDays) return res.status(400).json({ error: "Cần addTokens hoặc addDays > 0" });

        const { ref: clientRef, error: refError } = readClientRef(b);
        if (refError) return res.status(400).json({ error: refError, code: "client_ref_too_long" });
        const renewRef = clientRef ? namespacedClientRef(req.apiKey.id, clientRef) : null;

        const sellerTelegramId = req.apiKey?.telegramId ? String(req.apiKey.telegramId).trim() : null;
        const usdVndRate = getUsdVndRate();

        let row = null;
        let cfg = null;
        let estValueUsd = 0;
        let estPriceVnd = 0;
        let renewOrder = null;
        let walletDebitResult = null;
        let claimed = false;

        await withSellerLimitLock(req.apiKey.id, async () => {
            row = await getSellerIssuedKey(req.params.id, req.apiKey.id);
            if (!row) {
                res.status(404).json({ error: "Không tìm thấy key (hoặc key không thuộc API key này)" });
                return;
            }
            if (row.hiddenAt) {
                res.status(409).json({ error: "Key đã bị thu hồi hoặc ẩn, không thể gia hạn", code: "key_hidden" });
                return;
            }
            if (!row.externalId) {
                res.status(409).json({ error: "Key này không có id phía nhà cung cấp nên không gia hạn được" });
                return;
            }

            // Đã làm đúng lượt này rồi → trả biên nhận cũ.
            if (renewRef && row.lastRenewRef === renewRef) {
                res.status(200).json({
                    ok: true, duplicate: true, id: row.id,
                    quotaTokens: Number(row.quotaTokens) || 0,
                    expiresAt: row.expiresAt || null,
                    renewCount: Number(row.renewCount) || 0,
                    note: "clientRef này đã được gia hạn. Không gọi lại nhà cung cấp.",
                });
                return;
            }

            if (row.renewWipAt) {
                res.status(409).json({
                    error: "Có một lượt gia hạn chưa chốt kết quả",
                    code: "renew_in_progress",
                    retryable: false,
                    renewWipAt: row.renewWipAt,
                    note: "Không tự retry: lượt trước có thể đã cộng quota phía nhà cung cấp. Gửi lại đúng clientRef cũ, hoặc báo shop đối soát.",
                });
                return;
            }

            cfg = await getProfileConfig(row.profileId);
            if (!cfg.configured) {
                res.status(400).json({ error: "Server của key chưa được cấu hình", code: "not_configured" });
                return;
            }
            if (cfg.shopEnabled === false) {
                res.status(409).json({ error: "Tính năng API key hiện đang tạm tắt", code: "disabled" });
                return;
            }
            if (addTokens > 0) {
                const p = parseTokenAmount(addTokens, { min: MIN_BUY_TOKENS, max: Number(cfg.maxBuyTokens) || undefined });
                if (!p.ok) {
                    res.status(400).json({ error: `addTokens không hợp lệ (${p.error})`, min: p.min, max: p.max });
                    return;
                }
            }

            const { maxTokensPerDay } = sellerLimits(req.apiKey);
            if (maxTokensPerDay && addTokens > 0) {
                const since = dayStartUtc(dayKey(new Date(), DEFAULT_TZ_OFFSET_MINUTES), DEFAULT_TZ_OFFSET_MINUTES);
                const used = await sellerUsageSince(req.apiKey.id, since);
                const projectedTokens = used.tokens + (Number(used.inFlightTokens) || 0) + addTokens;
                if (projectedTokens > maxTokensPerDay) {
                    res.status(429).json({
                        error: `Vượt trần ${maxTokensPerDay} token/ngày`,
                        usedToday: used.tokens + (Number(used.inFlightTokens) || 0),
                        limit: maxTokensPerDay,
                    });
                    return;
                }
            }

            // Đọc trạng thái sống từ provider TRƯỚC khi tính giá và trừ ví để chống giá cũ / key vô hạn.
            const liveBefore = await getKeyStatus(row.externalId, row.profileId);
            if (!liveBefore.ok) {
                const missing = String(liveBefore.code) === "40400" || liveBefore.code === "key_not_found";
                res.status(missing ? 409 : 502).json({
                    error: liveBefore.message || "Không đọc được thông tin key từ nhà cung cấp",
                    code: liveBefore.code,
                    retryable: true,
                });
                return;
            }
            const preCheckPatch = computeRenewal({
                current: { quotaLimit: liveBefore.quotaLimit, expiresAt: liveBefore.expiresAt, rpm: liveBefore.rpm },
                addTokens, addDays, newRpm: 0, quotaRefPrice: cfg.quotaRefPrice, now: Date.now(),
            });
            if (!preCheckPatch) {
                res.status(409).json({
                    error: "Key này không gia hạn được (quota hoặc thời hạn đang là vô hạn)",
                    code: "nothing_to_renew",
                    retryable: false,
                });
                return;
            }

            const factors = (o) => keyPriceFactors(o, cfg);
            const dlEst = remainingDaysForPricing({ expiresAt: liveBefore.expiresAt ?? row.expiresAt }, Date.now());
            const liveTokensEst = liveBefore.quotaLimit > 0
                ? toDisplayTokens(liveBefore.quotaLimit, cfg.quotaRefPrice)
                : (Number(row.quotaTokens) || 0);
            const liveRpmEst = liveBefore.rpm > 0 ? liveBefore.rpm : (Number(row.rpm) || 0);
            estValueUsd = priceAddTokens(addTokens, {
                usdPerMtoken: cfg.usdPerMtoken, rpm: liveRpmEst, factors,
                daysLeft: dlEst === null ? null : dlEst + (addDays > 0 ? addDays : 0),
            }) + priceAddDays(addDays, {
                keyTokens: liveTokensEst,
                usdPerMtoken: cfg.usdPerMtoken, rpm: liveRpmEst, factors,
            });

            estPriceVnd = vndAmountForUsd(estValueUsd, usdVndRate);
            if (sellerTelegramId && (addTokens > 0 || addDays > 0) && Number(cfg.usdPerMtoken) > 0 && estPriceVnd <= 0) {
                res.status(400).json({ error: "Đơn giá gia hạn không hợp lệ", code: "invalid_price" });
                return;
            }

            if (sellerTelegramId && estPriceVnd > 0) {
                const balance = await getBalance(sellerTelegramId);
                if (balance < estPriceVnd) {
                    res.status(400).json({
                        error: `Số dư ví không đủ để gia hạn. Cần ${estPriceVnd.toLocaleString("vi-VN")}đ ($${estValueUsd.toFixed(2)}), hiện có ${balance.toLocaleString("vi-VN")}đ. Vui lòng nạp thêm tiền vào bot Telegram.`,
                        code: "insufficient_balance",
                        requiredVnd: estPriceVnd,
                        currentBalance: balance,
                        shortfall: estPriceVnd - balance,
                        requiredUsd: estValueUsd,
                    });
                    return;
                }

                const apiKeyProduct = await getOrCreateApiKeyProduct();
                renewOrder = await prisma.order.create({
                    data: {
                        odelegramId: sellerTelegramId,
                        chatId: sellerTelegramId,
                        productId: apiKeyProduct.id,
                        quantity: 1,
                        amount: estPriceVnd,
                        discount: 0,
                        finalAmount: estPriceVnd,
                        currency: "VND",
                        displayCurrency: "USD",
                        displayUnitPrice: estValueUsd,
                        displayFinalUsd: estValueUsd,
                        cryptoUsdVndRate: usdVndRate,
                        status: "PENDING",
                        paymentMethod: "wallet",
                        source: "api",
                        oderId: clientRef || null,
                    },
                });

                walletDebitResult = await walletPurchase(
                    sellerTelegramId,
                    estPriceVnd,
                    renewOrder.id,
                    `Seller API: Gia hạn key AI +${addTokens} tokens, +${addDays} ngày`,
                );

                if (!walletDebitResult.success) {
                    await prisma.order.update({ where: { id: renewOrder.id }, data: { status: "CANCELED" } });
                    res.status(400).json({ error: walletDebitResult.error, code: "debit_failed" });
                    return;
                }
            }

            claimed = await claimSellerKeyRenew(row.id, req.apiKey.id, renewRef, addTokens);
            if (!claimed) {
                if (sellerTelegramId && renewOrder && estPriceVnd > 0) {
                    await walletRefund(sellerTelegramId, estPriceVnd, renewOrder.id, "Hoàn tiền: không claim được slot gia hạn").catch(() => {});
                    await prisma.order.update({ where: { id: renewOrder.id }, data: { status: "CANCELED" } }).catch(() => {});
                }
                res.status(409).json({ error: "Có một lượt gia hạn chưa chốt kết quả", code: "renew_in_progress", retryable: false });
            }
        });
        if (res.headersSent || !claimed) return;

        let result;
        try {
            result = await renewApiKey({ externalId: row.externalId, addTokens, addDays, profileId: row.profileId });
        } catch (err) {
            if (renewOrder) {
                await prisma.order.update({
                    where: { id: renewOrder.id },
                    data: { deliveryError: `AMBIGUOUS_RENEW:${err.message}` },
                }).catch(() => {});
            }
            // Lỗi NÉM RA (không phải result.ok=false) — không biết PATCH đã bay đi
            // chưa. GIỮ cờ WIP để không ai cộng lần hai và giữ tiền chờ admin đối soát.
            logAction(req.apiKey.name || req.apiKey.id, "SELLER_RENEW_AMBIGUOUS", row.id, { error: err.message, clientRef });
            return res.status(502).json({
                error: err.message, code: "network", retryable: false,
                refundPendingReconcile: Boolean(renewOrder),
                note: "Không xác định được đã gia hạn hay chưa. ĐỪNG retry — báo shop đối soát key này.",
            });
        }

        if (!result.ok) {
            // key_not_found / not_configured / nothing_to_renew / pre-PATCH: chắc chắn chưa PATCH
            // → nhả cờ và hoàn tiền. Lỗi sau khi gửi PATCH (providerMutationPossible: true): giữ cờ & tiền để đối soát.
            const prePatchRejected = ["key_not_found", "not_configured", "nothing_to_renew", "no_external_id"]
                .includes(String(result.code ?? "").toLowerCase()) || result.providerMutationPossible === false;
            const safeToRelease = prePatchRejected;
            if (safeToRelease) await releaseSellerKeyRenew(row.id).catch(() => {});
            else logAction(req.apiKey.name || req.apiKey.id, "SELLER_RENEW_AMBIGUOUS", row.id, { code: result.code, clientRef });

            if (safeToRelease && sellerTelegramId && renewOrder && estPriceVnd > 0) {
                await walletRefund(sellerTelegramId, estPriceVnd, renewOrder.id, `Hoàn tiền: nhà cung cấp từ chối gia hạn (${result.message || result.code})`).catch(() => {});
                await prisma.order.update({ where: { id: renewOrder.id }, data: { status: "CANCELED" } }).catch(() => {});
            } else if (!safeToRelease && renewOrder) {
                await prisma.order.update({
                    where: { id: renewOrder.id },
                    data: { deliveryError: `AMBIGUOUS_RENEW:${result.code || "unknown"}` },
                }).catch(() => {});
            }
            return res.status(safeToRelease ? 409 : 502).json({
                error: result.message || (safeToRelease ? "Gia hạn thất bại. Tiền đã được hoàn lại ví." : "Gia hạn chưa xác nhận được phía nhà cung cấp. Đang giữ để đối soát."),
                code: result.code,
                retryable: safeToRelease,
                renewBlocked: !safeToRelease,
                refundPendingReconcile: !safeToRelease && Boolean(renewOrder),
            });
        }

        const quotaTokens = result.after?.quotaLimit > 0
            ? toDisplayTokens(result.after.quotaLimit, result.quotaRefPrice ?? cfg.quotaRefPrice)
            : 0;
        const saved = await finalizeSellerKeyRenew(row.id, {
            quotaTokens,
            expiresAt: result.after?.expiresAt ?? null,
            renewRef,
            addedTokens: addTokens,
        }).catch((e) => {
            console.error("[seller-api] finalize renew failed:", e.message);
            logAction(req.apiKey.name || req.apiKey.id, "SELLER_RENEW_STORE_SYNC_FAILED", row.id, { error: e.message });
            return null;
        });

        if (renewOrder) {
            await prisma.order.update({
                where: { id: renewOrder.id },
                data: {
                    status: "DELIVERED",
                    paymentRef: walletDebitResult?.transaction?.id || `WALLET:${renewOrder.id}`,
                    deliveryContent: JSON.stringify({
                        action: "renew",
                        addTokens,
                        addDays,
                        quotaTokens,
                        expiresAt: result.after?.expiresAt ?? null,
                    }),
                },
            }).catch(() => {});
        }

        invalidateKeyStatusCache();

        // Token nạp thêm sống đến hết hạn SAU gia hạn → cộng luôn addDays (khớp bot.js).
        const factors = (o) => keyPriceFactors(o, cfg);
        const dl = remainingDaysForPricing(result.before || {}, Date.now());
        const valueUsd = priceAddTokens(addTokens, {
            usdPerMtoken: cfg.usdPerMtoken, rpm: row.rpm, factors,
            daysLeft: dl === null ? null : dl + (Number(addDays) > 0 ? Number(addDays) : 0),
        })
            + priceAddDays(addDays, {
                keyTokens: toDisplayTokens(result.before?.quotaLimit || 0, result.quotaRefPrice ?? cfg.quotaRefPrice),
                usdPerMtoken: cfg.usdPerMtoken, rpm: row.rpm, factors,
            });
        logAction(req.apiKey.name || req.apiKey.id, "SELLER_RENEW_KEY", row.id, { addTokens, addDays, valueUsd, clientRef: clientRef || null });

        res.json({
            ok: true,
            id: row.id,
            addTokens, addDays,
            before: { quotaLimit: result.before?.quotaLimit ?? null, expiresAt: result.before?.expiresAt ?? null },
            after: { quotaLimit: result.after?.quotaLimit ?? null, expiresAt: result.after?.expiresAt ?? null },
            quotaTokens,
            renewCount: saved ? (Number(saved.renewCount) || 0) : (Number(row.renewCount) || 0) + 1,
            valueUsd: Math.round(valueUsd * 100) / 100,
            priceVnd: sellerTelegramId ? estPriceVnd : null,
            newBalance: walletDebitResult?.newBalance ?? null,
            storeSyncFailed: !saved,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/** PATCH /api/seller/keys/:id/enabled — `{ enabled: bool }`. Tắt/mở key, không xoá. */
router.patch("/keys/:id/enabled", async (req, res) => {
    try {
        if (typeof req.body?.enabled !== "boolean") {
            return res.status(400).json({ error: "enabled phải là true hoặc false" });
        }
        const row = await getSellerIssuedKey(req.params.id, req.apiKey.id);
        if (!row) return res.status(404).json({ error: "Không tìm thấy key (hoặc key không thuộc API key này)" });
        if (row.hiddenAt) return res.status(409).json({ error: "Key đã bị thu hồi hoặc ẩn, không thể bật/tắt lại", code: "key_hidden" });
        if (!row.externalId) return res.status(409).json({ error: "Key này không có id phía nhà cung cấp" });
        const want = req.body.enabled;

        const r = await setApiKeyEnabled({ externalId: row.externalId, enabled: want, profileId: row.profileId });
        if (!r.ok) return res.status(502).json({ error: r.message || "Nhà cung cấp từ chối", code: r.code });
        invalidateKeyStatusCache();
        logAction(req.apiKey.name || req.apiKey.id, want ? "SELLER_ENABLE_KEY" : "SELLER_DISABLE_KEY", row.id, { externalId: row.externalId });
        // `enabled` lấy từ giá trị provider ĐANG giữ, không phải từ request.
        res.json({ ok: true, id: row.id, enabled: r.enabled });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * DELETE /api/seller/keys/:id — thu hồi.
 *
 * `?revoke=true` (mặc định) tắt key phía provider rồi ẩn khỏi `/mykey`.
 * `?revoke=false` chỉ ẩn phía shop, key VẪN DÙNG ĐƯỢC — dành cho trường hợp seller
 * không muốn bán cho khách này nữa nhưng không muốn cắt giữa chừng.
 *
 * KHÔNG xoá document: `IssuedApiKey` là sổ doanh thu (`priceUsd`) và là nguồn cho
 * job nhắc hết hạn. Xoá đi là mất dấu vết một key đã từng tồn tại.
 */
router.delete("/keys/:id", async (req, res) => {
    try {
        const row = await getSellerIssuedKey(req.params.id, req.apiKey.id);
        if (!row) return res.status(404).json({ error: "Không tìm thấy key (hoặc key không thuộc API key này)" });
        const revoke = String(req.query.revoke ?? "true") !== "false";

        let providerRevoked = false;
        if (revoke) {
            if (!row.externalId) {
                return res.status(409).json({ error: "Key không có id phía nhà cung cấp nên không thu hồi được — chỉ có thể ẩn", code: "no_external_id" });
            }
            const r = await setApiKeyEnabled({ externalId: row.externalId, enabled: false, profileId: row.profileId });
            if (!r.ok) return res.status(502).json({ error: r.message || "Nhà cung cấp từ chối thu hồi", code: r.code });
            providerRevoked = r.enabled === false;
            invalidateKeyStatusCache();
        }
        await setIssuedKeyHidden(row.id, true);
        logAction(req.apiKey.name || req.apiKey.id, "SELLER_REVOKE_KEY", row.id, { revoke, providerRevoked });

        res.json({
            ok: true, id: row.id,
            providerRevoked,
            hiddenFromMykey: true,
            // Nói thẳng khi key vẫn còn sống — để seller không tưởng đã cắt mà khách
            // vẫn đang gọi được.
            stillUsable: !providerRevoked,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Kiểm tra telegramId seller gửi lên: chuỗi chữ số, >= 3 ký tự (cùng luật với
 * POST /keys). Trả { ok, id } hoặc { ok: false, error }.
 */
export function validateTelegramId(value) {
    const id = String(value ?? "").trim();
    if (!/^\d{3,}$/.test(id)) {
        return { ok: false, error: "telegramId phải là chuỗi chữ số (>= 3 ký tự), hoặc bỏ trống" };
    }
    return { ok: true, id };
}

/**
 * POST /api/seller/giftcode/redeem — Seller đổi giftcode (ví dụ FREE2026).
 * Nhận: { code: string, telegramId?: string, notify?: boolean }
 *
 * Cấp API key hoặc nạp ví tuỳ theo cấu hình của mã.
 * Key sinh ra được gán source: "SELLER", lưu sellerKeyId và sellerKeyName để
 * seller có thể tra cứu và quản lý trong GET /api/seller/keys.
 */
router.post("/giftcode/redeem", async (req, res) => {
    try {
        const b = req.body || {};
        const gate = _giftcodeFailLimiter.isBlocked(req.apiKey.id);
        if (gate.blocked) {
            res.setHeader("Retry-After", String(gate.retryAfterSec));
            return res.status(429).json({
                ok: false,
                error: "Quá nhiều lần nhập mã quà tặng không hợp lệ, vui lòng thử lại sau.",
                code: "GIFTCODE_RATE_LIMITED",
                retryAfterSec: gate.retryAfterSec,
            });
        }

        const rawCode = String(b.code || "").trim();
        if (!rawCode) {
            return res.status(400).json({ ok: false, error: "code bắt buộc", code: "missing_code" });
        }

        const sellerTelegramId = req.apiKey?.telegramId ? String(req.apiKey.telegramId).trim() : null;
        const canActForThirdParty = hasSellerScope(req.apiKey, SELLER_SCOPES.STOCK);

        let rawTelegramId = "";
        if (b.telegramId !== undefined && b.telegramId !== null && String(b.telegramId).trim() !== "") {
            const v = validateTelegramId(b.telegramId);
            if (!v.ok) {
                return res.status(400).json({ ok: false, error: v.error, code: "invalid_telegram_id" });
            }
            rawTelegramId = v.id;
        }

        if (rawTelegramId && !canActForThirdParty && rawTelegramId !== sellerTelegramId) {
            return res.status(403).json({
                ok: false,
                error: "Key RESELLER chỉ được đổi giftcode cho chính tài khoản của bạn, không được đổi hộ Telegram ID khác.",
                code: "INSUFFICIENT_SCOPE",
                requiredScope: SELLER_SCOPES.STOCK,
            });
        }

        // Định danh nhận quà: ưu tiên telegramId được gửi lên (nếu hợp quyền),
        // nếu bỏ trống thì gắn về chính telegramId của seller (tránh tạo suất tách biệt bot vs API),
        // và chỉ fallback về `seller:<id>` nếu là key supplier ẩn danh không gắn Telegram.
        const effectiveId = rawTelegramId || sellerTelegramId || `seller:${req.apiKey.id}`;

        const result = await redeemGiftCode(effectiveId, rawCode, {
            sellerKeyId: req.apiKey.id,
            sellerKeyName: req.apiKey.name || null,
            source: KeySource.SELLER,
        });

        if (!result.success) {
            if ([GiftCodeError.INVALID, GiftCodeError.INACTIVE, GiftCodeError.EXPIRED].includes(result.error)) {
                _giftcodeFailLimiter.recordFailure(req.apiKey.id);
            }
            const errMap = {
                [GiftCodeError.INVALID]: { status: 400, message: "Mã quà tặng không hợp lệ" },
                [GiftCodeError.INACTIVE]: { status: 400, message: "Mã quà tặng đang bị tạm khoá" },
                [GiftCodeError.EXPIRED]: { status: 400, message: "Mã quà tặng đã hết hạn" },
                [GiftCodeError.USED_UP]: { status: 409, message: "Mã quà tặng đã hết lượt sử dụng" },
                [GiftCodeError.ALREADY_USED]: { status: 409, message: "Bạn đã sử dụng hết lượt đổi cho mã này" },
                [GiftCodeError.VIP_REQUIRED]: { status: 403, message: `Mã chỉ dành cho VIP ${result.vipLevel || ""}` },
                [GiftCodeError.CREDIT_FAILED]: { status: 502, message: "Cộng tiền ví thất bại" },
                [GiftCodeError.KEY_FAILED]: { status: 502, message: "Cấp API key thất bại từ nhà cung cấp" },
            };

            const errInfo = errMap[result.error] || { status: 400, message: "Đổi mã thất bại" };
            return res.status(errInfo.status).json({
                ok: false,
                error: errInfo.message,
                code: result.error,
                detail: result.detail || null,
                perUserLimit: result.perUserLimit || null,
            });
        }

        logAction(req.apiKey.name || req.apiKey.id, "SELLER_REDEEM_GIFTCODE", result.code, {
            rewardType: result.rewardType,
            telegramId: rawTelegramId || null,
            amount: result.amount || null,
            quotaTokens: result.quotaTokens || null,
        });

        if (result.rewardType === GiftRewardType.WALLET) {
            return res.json({
                ok: true,
                rewardType: GiftRewardType.WALLET,
                code: result.code,
                amount: result.amount,
                newBalance: result.newBalance,
                telegramId: rawTelegramId || null,
                note: result.note || null,
            });
        }

        let notified = false;
        if (b.notify && rawTelegramId && _bot?.telegram && result.key) {
            try {
                await _bot.telegram.sendMessage(rawTelegramId, apiKeyMessage({
                    key: result.key,
                    quotaTokens: result.quotaTokens,
                    rpm: result.rpm || 0,
                    models: result.models || [],
                    endpoint: result.endpoint,
                    usageUrl: result.docUrl,
                    mykeyCommand: "/mykey",
                    kind: "gift",
                    expiresAt: result.expiresAt,
                    lang: "vi",
                    icon: iconOf,
                }), { parse_mode: "HTML" });
                notified = true;
            } catch (e) {
                console.error("[seller-api] notify giftcode fail:", e.message);
            }
        }

        return res.json({
            ok: true,
            rewardType: GiftRewardType.APIKEY,
            id: result.id || null,
            code: result.code,
            // Lần DUY NHẤT chuỗi sk-* thật được trả về
            key: result.key,
            keyMasked: maskApiKey(result.key),
            quotaTokens: result.quotaTokens,
            rpm: result.rpm || 0,
            expiresAt: result.expiresAt,
            profileId: result.profileId ?? null,
            profileName: result.profileName || "",
            models: result.models || [],
            endpoint: result.endpoint || "",
            docUrl: result.docUrl || "",
            telegramId: rawTelegramId || null,
            note: result.note || null,
            notified,
            notifySkipped: b.notify && !notified ? (!rawTelegramId ? "no_telegram_id" : "send_failed") : null,
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * GET /api/seller/stats/users/daily — mỗi khách tiêu bao nhiêu mỗi ngày.
 *
 * `?days=30` (1–366) · `?user=u_xxx` (một khách) · `?top=20` (1–500).
 *
 * ⚠️ `telegramId` THẬT không bao giờ ra khỏi endpoint này — nó được HMAC thành
 * `u_xxx` (xem pseudonymizeUser). `/orders` cho seller thấy doanh thu từng đơn là
 * chuyện đã có từ trước; nhưng ghép doanh thu đó với DANH TÍNH khách của shop là
 * một mức rò rỉ khác hẳn và seller không có lý do gì cần nó. Đây là cùng một bài
 * học với serializeOrderForSeller, áp dụng cho một loại dữ liệu khác.
 */
router.get("/stats/users/daily", requireSellerScope(SELLER_SCOPES.SHOP_STATS), async (req, res) => {
    try {
        const secret = String(process.env.USER_API_SECRET || "").trim();
        if (!secret) {
            // Thà từ chối còn hơn trả telegramId trần: thiếu secret mà vẫn chạy thì
            // "ẩn danh" chỉ là nhãn, không phải tính chất.
            return res.status(503).json({
                error: "Chưa cấu hình USER_API_SECRET nên không ẩn danh được người mua",
                code: "no_pseudonym_secret",
            });
        }
        const days = Math.min(366, Math.max(1, Number(req.query.days) || 30));
        const top = Math.min(500, Math.max(1, Number(req.query.top) || 20));
        const userParam = String(req.query.user || "").trim();

        let filterUser = null;
        if (userParam) {
            // Chỉ nhận MÃ u_xxx, không nhận telegramId thô — endpoint này không giúp
            // ai dò ngược từ id thật sang mã.
            if (!/^u_[0-9a-f]{20}$/.test(userParam)) {
                return res.status(400).json({ error: "user phải là mã u_... lấy từ chính endpoint này" });
            }
            filterUser = userParam;
        }

        const { rows, truncated, scanned } = await fetchSpendRows({
            days, label: "đơn hàng thống kê chi tiêu (seller)",
        });

        // Mã hoá MỘT lần cho mọi telegramId xuất hiện, rồi mới gộp — hai hàm gộp
        // phải nhìn cùng một tập, không thì tổng theo ngày và bảng xếp hạng lệch nhau.
        const pseudonymOf = new Map();
        for (const r of rows) {
            const uid = r.odelegramId == null ? "" : String(r.odelegramId);
            if (uid && !pseudonymOf.has(uid)) pseudonymOf.set(uid, pseudonymizeUser(req.apiKey.id, uid, secret));
        }
        const rename = (u) => ({ ...u, telegramId: null, user: pseudonymOf.get(u.telegramId) || null });

        const summary = summarizeDailySpend(rows, { days, topUsers: filterUser ? 500 : top });

        let topUsers = summary.topUsers.map(rename);
        let selected = null;
        if (filterUser) {
            const real = [...pseudonymOf.entries()].find(([, p]) => p === filterUser)?.[0] || null;
            topUsers = topUsers.filter((u) => u.user === filterUser);
            if (real) {
                selected = summarizeUserDailySpend(rows, real, { days });
                // Xoá id thật khỏi cả object con — cùng một luật với danh sách.
                selected.telegramId = null;
                selected.user = filterUser;
            }
        }

        res.json({
            days,
            from: summary.from, to: summary.to,
            statuses: summary.statuses,
            tzOffsetMinutes: summary.tzOffsetMinutes,
            totals: summary.totals,
            daySeries: summary.daySeries,
            topUsers,
            userCount: summary.userCount,
            // KHÔNG cắt âm thầm: bảng này có thể chưa phải toàn bộ khách.
            truncatedUserCount: filterUser ? 0 : summary.truncatedUserCount,
            user: selected,
            // Quét thiếu đơn thì MỌI con số ở trên là con số thiếu — phải nói thẳng.
            truncated, scanned,
            pseudonym: {
                stablePerApiKey: true, reversible: false,
                note: "Cùng một khách ra hai mã khác nhau với hai API key khác nhau.",
            },
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * GET /api/seller/stats/keys — key của CHÍNH seller này theo ngày và trạng thái.
 * `?days=30`.
 */
router.get("/stats/keys", async (req, res) => {
    try {
        const days = Math.min(366, Math.max(1, Number(req.query.days) || 30));
        const rows = await scanSellerIssuedKeysForStatus(req.apiKey.id);
        const truncated = rows.length >= SELLER_STATUS_SCAN_MAX;
        const now = Date.now();

        // Trạng thái sống nằm ở provider. Đọc một lượt cho mọi server có key
        // (cache 60s) thay vì mỗi key một request.
        const profileIds = [...new Set(rows.map((r) => r.profileId ?? null))];
        let liveOk = false;
        const statusById = new Map();
        const quotaRefByProfile = new Map();
        if (rows.length) {
            const results = await Promise.all(profileIds.map(async (pid) => {
                const [st, cfg] = await Promise.all([listKeyStatusesCached(pid), getProfileConfig(pid)]);
                return { pid, st, cfg };
            }));
            for (const { pid, st, cfg } of results) {
                quotaRefByProfile.set(String(pid ?? ""), cfg.quotaRefPrice);
                if (st?.ok) { liveOk = true; for (const [k, v] of st.byId || new Map()) statusById.set(k, v); }
            }
        }

        const wantedDays = new Set(dayRange(days, now, DEFAULT_TZ_OFFSET_MINUTES).keys);
        const byStatus = {};
        const byDay = new Map();
        let quotaTokens = 0, valueUsd = 0, renewals = 0, pending = 0;

        for (const r of rows) {
            const view = liveKeyViewForSeller(
                statusById.get(r.externalId), r, now, quotaRefByProfile.get(String(r.profileId ?? "")), liveOk,
            );
            byStatus[view.status] = (byStatus[view.status] || 0) + 1;
            quotaTokens += Number(r.quotaTokens) || 0;
            valueUsd += Number(r.priceUsd) || 0;
            renewals += Number(r.renewCount) || 0;
            if (!r.key) pending += 1;

            const createdAt = r.createdAt ? new Date(r.createdAt) : null;
            if (createdAt && Number.isFinite(+createdAt)) {
                const k = dayKey(createdAt, DEFAULT_TZ_OFFSET_MINUTES);
                // Chỉ giữ ngày nằm trong khoảng client hỏi — cùng một `dayRange` mà
                // endpoint chi tiêu dùng, nên hai bảng không bao giờ lệch biên.
                if (wantedDays.has(k)) {
                    const d = byDay.get(k) || { date: k, keys: 0, quotaTokens: 0, valueUsd: 0 };
                    d.keys += 1;
                    d.quotaTokens += Number(r.quotaTokens) || 0;
                    d.valueUsd += Number(r.priceUsd) || 0;
                    byDay.set(k, d);
                }
            }
        }

        res.json({
            days, keys: rows.length, truncated, liveOk, pending,
            totals: {
                quotaTokens,
                valueUsd: Math.round(valueUsd * 100) / 100,
                renewals,
            },
            byStatus,
            daySeries: [...byDay.values()]
                .map((d) => ({ ...d, valueUsd: Math.round(d.valueUsd * 100) / 100 }))
                .sort((a, b) => (a.date < b.date ? -1 : 1)),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * GET /api/seller/docs — tài liệu endpoint, CÓ XÁC THỰC.
 *
 * Cố ý nằm SAU sellerAuth: trang này mô tả toàn bộ bề mặt API mà một key seller với
 * chức năng gốc là NẠP HÀNG có thể chạm tới. Để nó public là tự vẽ bản đồ cho người
 * chưa có key. Shop gửi kèm URL khi cấp key.
 */
router.get("/docs", async (req, res) => {
    const limits = sellerLimits(req.apiKey);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(sellerDocsHtml({
        apiKey: req.apiKey,
        limits,
        base: `${req.protocol}://${req.get("host")}/api/seller`,
    }));
});

export default router;