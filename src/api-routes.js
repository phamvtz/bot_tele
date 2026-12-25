import express, { Router } from "express";
import { request as httpsReq } from "node:https";
import { request as httpReq } from "node:http";
import { createReadStream } from "node:fs";
import { unlink } from "node:fs/promises";
import prisma from "./lib/prisma.js";
import { adminAuth } from "./middleware/adminAuth.js";
import { SECRET_SETTING_KEYS, isSecretSettingKey, isHiddenSettingKey, isMaskedOrEmptySecretValue, maskSettingsForClient, maskProviderForClient, mergeProviderUpdate } from "./settings-mask.js";
import { normalizeCouponRecord } from "./coupon.js";
import { getCryptoPayMe, getCryptoPayConfig, USD_STABLE_ASSETS } from "./payment/cryptopay.js";
import { reconcileBankTransactions } from "./bank-reconcile.js";
import { autoEnableOnStock, invalidateStockCache, resetLowStockUserNotified } from "./inventory.js";
import { sendBroadcast, sendVipBroadcast, getBroadcastHistory, broadcastStockNotify } from "./broadcast.js";
import { exportOrdersCSV, exportRevenueCSV, exportUsersCSV } from "./export.js";
import { buildOrderIdSearchClauses, normalizeOrderCodeQuery, normalizeUsernameQuery } from "./order-code.js";
import { fetchBankHistory, getBankHistoryConfig } from "./bank-history.js";
import { logAction } from "./audit.js";
import { getRevenueByDay } from "./stats.js";
import { summarizeDailySpend, summarizeUserDailySpend, periodRevenueBounds, summarizePeriodOrders } from "./spend-stats.js";
import { fetchSpendRows } from "./spend-store.js";
import { SETTLED_ORDER_STATUSES } from "./lib/payment-events.js";
import { invalidateMenuCache, ICON_GROUPS, DEFAULT_ICONS, DEFAULT_MENU_BUTTON_STYLES, getMenuIcons, getMenuIconIds, normalizeMenuButtonStyles, iconOf } from "./menu-config.js";
import { escapeHtml, renderTelegramEmoji } from "./bot-ui/format.js";
import {
    DEFAULT_API_STOCK_NOTIFY_INTERVAL_SEC,
    DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE,
    DEFAULT_API_STOCK_NOTIFY_COOLDOWN_SEC,
    DEFAULT_LOW_STOCK_USER_THRESHOLD,
    MIN_API_STOCK_NOTIFY_INTERVAL_SEC,
    MAX_API_STOCK_NOTIFY_INTERVAL_SEC,
    MIN_API_STOCK_NOTIFY_COOLDOWN_SEC,
    MAX_API_STOCK_NOTIFY_COOLDOWN_SEC,
    MIN_LOW_STOCK_USER_THRESHOLD,
    MAX_LOW_STOCK_USER_THRESHOLD,
    invalidateApiStockNotifyConfig,
    getApiStockRestockStatus,
    notifyImportedApiProducts,
    notifyProductsPutOnSale,
} from "./api-provider-restock.js";
import { adminRouter as sellerKeyRouter } from "./seller-api.js";
import { invalidateShopConfig, getSepayApiKeySync } from "./shop-config.js";
import { invalidateCategoryCache } from "./category.js";
import { invalidateEmojiCache } from "./emoji-map.js";
import { buildCustomEmojiCheckResult, normalizeCustomEmojiId } from "./icon-utils.js";
import { reverseRefundTransaction, adminAddBalance, adminDeductBalance } from "./wallet.js";
import { createGiftCode, updateGiftCode, createGiftCodeBatch, listGiftCodes, toggleGiftCode, deleteGiftCode, getGiftCodeRedemptions } from "./giftcode.js";
import { getConfig as getGpt2apiConfig, getProfileConfig, invalidateGpt2apiConfig, invalidateGpt2apiGroups, listModelGroups, createApiKey, listKeyStatusesCached, listAllProfilesKeyStatusesCached, lookupKeyStatus, renewApiKey, setApiKeyEnabled } from "./gpt2api.js";
import {
    getProductTranslations,
    setProductTranslation,
    setProductTranslationsBatch,
    getCategoryTranslations,
    setCategoryTranslation,
    setCategoryTranslationsBatch,
    translateProductCopy,
} from "./product-i18n.js";
import { parseProfiles, normalizeProfiles, serializeProfiles, MAX_PROFILES, KEY_SOURCE_NAMES, sourceSettingKey, resolveSourceProfileId } from "./apikey-profiles.js";
import { listAllIssuedKeys, countAllIssuedKeys, setIssuedKeyHidden, saveIssuedKey, scanIssuedKeysForStatus, ADMIN_STATUS_SCAN_MAX, KeySource } from "./apikey-store.js";
import { keyLifecycle, toDisplayTokens, classifyKeyStatus } from "./apikey-renew.js";
import { keyPriceFactors, priceUsdForKey, priceUsdForTokens, buildFreeQuotaTable, freeQuotaBandProbabilities } from "./apikey-pricing.js";
import { apiKeyMessage } from "./bot-ui/apikey-messages.js";
import { getOrderNotificationMode, getOrderNotificationMutedUntil } from "./order-notifications.js";
import { listFlashSales, getFlashSale, flashSaleReport, closeFlashSale, deleteFlashSale, createFlashSale, runFlashSaleSend, FLASH_STATUS, LIVE_STATUSES } from "./flash-sale.js";
import { isTotalDiscountProduct } from "./flash-sale-math.js";
import { pickableProducts } from "./flash-sale-admin.js";
import {
    REFERRAL_SETTING_KEYS,
    getReferralConfig,
    getReferralLeaderboard,
    getDailyReferralLeaderboard,
    getReferralStats,
    invalidateReferralConfig,
    adminAdjustReferralPoints,
    listReferralEventsAdmin,
    listReferralGrantsAdmin,
    listInviteTokenPairsAdmin,
    resumeStuckReferralGrants,
} from "./referral.js";
import {
    getKey1bAdminStatus,
    updateKey1bConfig,
    resetKey1bBatch,
} from "./key1b.js";
import {
    buildProviderHeaders,
    appendProviderQueryAuth,
    extractProviderProductList,
    detectProviderApiFormat,
} from "./api-provider.js";
import { getApiCallStockCounts, invalidateApiCallStockCache } from "./api-provider-stock.js";
import { fetchAllProviderBalances } from "./api-provider-balance.js";
import {
    API_KEY_DELIVERY_REFS,
    buildGpt2apiProfileIndex,
    buildApiKeyOrderMeta,
    enrichOrdersWithApiKeyMeta,
} from "./order-details.js";
import { deliverInviteGrantsMessages } from "./referral-scheduler.js";
import { parseVipLevelUpdate, updateVipLevelByIdOrLevel, invalidateVipLevelsCache } from "./vip.js";
import { buildUserDetailedLogs } from "./user-log.js";

let _bot = null;
export function setBotInstance(b) { _bot = b; }

function triggerAutoSaleRestock(products) {
    if (!_bot || !Array.isArray(products) || products.length === 0) return;
    notifyProductsPutOnSale({ prisma, bot: _bot, products }).catch((e) => {
        console.error("[auto-restock] notifyProductsPutOnSale error:", e.message);
    });
}
const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map((id) => id.trim()).filter(Boolean);

// Map collection name → prisma model key (for read-only DB viewer)
const COLLECTION_TO_MODEL = {
    users: "user", products: "product", orders: "order", stockItems: "stockItem",
    wallets: "wallet", walletTransactions: "walletTransaction", coupons: "coupon",
    giftCodes: "giftCode", giftCodeRedemptions: "giftCodeRedemption",
    issuedApiKeys: "issuedApiKey", paymentEvents: "paymentEvent",
    categories: "category", complaints: "complaint", auditLogs: "auditLog",
    referrals: "referral", referralEvents: "referralEvent", redeemRequests: "redeemRequest",
    vipLevels: "vipLevel", settings: "setting",
    scheduledBroadcasts: "scheduledBroadcast",
    userLogs: "userLog",
};

function httpGetJson(urlStr, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const mod = url.protocol === "https:" ? httpsReq : httpReq;
        const req = mod({
            hostname: url.hostname,
            port: url.port || (url.protocol === "https:" ? 443 : 80),
            path: url.pathname + url.search,
            method: "GET",
            headers,
            // KHÔNG tắt kiểm tra certificate: request này mang apiKey của provider
            // (Authorization: Bearer / X-Api-Key / api_key trong query). Tắt đi thì
            // kẻ chặn đường mạng dựng cert tự ký nào cũng bắt được key — key đó có
            // sức mua trên tài khoản provider của shop.
        }, (res) => {
            let body = "";
            res.on("data", (c) => body += c);
            res.on("end", () => {
                if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode} — ${body.slice(0, 200)}`));
                try { resolve(JSON.parse(body)); }
                catch { reject(new Error(`Invalid JSON: ${body.slice(0, 100)}`)); }
            });
        });
        req.setTimeout(20000, () => { req.destroy(); reject(new Error("Timeout (20s)")); });
        req.on("error", reject);
        req.end();
    });
}

const router = Router();
// Xác thực admin TRƯỚC khi parse JSON body 25MB — chặn unauthenticated payload DoS.
router.use(adminAuth);
router.use(express.json({ limit: "25mb" }));

// ─── Bot Status ───────────────────────────────────────────────────────────────
let _cachedBotInfo = null;

router.get("/bot-status", async (req, res) => {
    try {
        // 1. Kiểm tra trực tiếp bot instance đang chạy trong cùng process Node.js
        if (_bot?.botInfo?.username) {
            _cachedBotInfo = {
                online: true,
                username: _bot.botInfo.username,
                name: _bot.botInfo.first_name || _bot.botInfo.username,
            };
            return res.json(_cachedBotInfo);
        }

        const token = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
        if (!token) return res.json({ online: false, reason: "no token" });

        // 2. Fetch getMe với timeout 8 giây
        const tgApiRoot = process.env.TELEGRAM_API_ROOT || "https://api.telegram.org";
        const r = await fetch(`${tgApiRoot}/bot${token}/getMe`, { signal: AbortSignal.timeout(8000) });
        const data = await r.json();
        if (data.ok) {
            _cachedBotInfo = {
                online: true,
                username: data.result.username,
                name: data.result.first_name,
            };
            return res.json(_cachedBotInfo);
        }

        if (_cachedBotInfo) return res.json(_cachedBotInfo);
        return res.json({ online: false, reason: data.description });
    } catch (e) {
        if (_cachedBotInfo) return res.json(_cachedBotInfo);
        res.json({ online: false, reason: e.message });
    }
});

// ─── Seller API key management (admin only) ───────────────────────────────────
router.use("/seller-keys", sellerKeyRouter);

// ─── Stats ───────────────────────────────────────────────────────────────────

/**
 * GET /spend/daily — mỗi khách tiêu bao nhiêu mỗi ngày (bản ADMIN, danh tính thật).
 *
 * `?days=30` (1–366) · `?top=50` (1–500) · `?telegramId=` (một khách) · `?productId=`
 *
 * Cùng MỘT luật tính với `GET /api/seller/stats/users/daily` — cả hai gọi
 * `spend-stats.js` và `spend-store.js`. Chỉ khác đúng một chỗ: bản này trả
 * `telegramId` thật + tên khách, bản seller trả mã ẩn danh. Tách thành hai endpoint
 * là cố ý: supplier bên thứ ba không có lý do gì biết khách của shop là ai, còn
 * admin thì cần.
 *
 * Luật tính (đặt ở đây để không phải đoán): đếm đơn `PAID`/`DELIVERING`/`DELIVERED`
 * = tiền ĐÃ vào túi shop. `getStats()` của stats.js chỉ đếm `DELIVERED` nên sẽ ra số
 * NHỎ HƠN endpoint này cho cùng một ngày — đó là khác biệt có chủ ý, không phải bug:
 * đơn đã thanh toán mà đang chờ giao thì tiền vẫn đã thu.
 */
router.get("/spend/daily", async (req, res) => {
    try {
        const days = Math.min(366, Math.max(1, Number(req.query.days) || 30));
        const top = Math.min(500, Math.max(1, Number(req.query.top) || 50));
        const telegramId = String(req.query.telegramId || "").trim() || null;
        const productId = String(req.query.productId || "").trim() || null;

        const { rows, truncated, scanned } = await fetchSpendRows({
            days, telegramId, productId, label: "đơn hàng thống kê chi tiêu (admin)",
        });

        if (telegramId) {
            const user = summarizeUserDailySpend(rows, telegramId, { days });
            const profile = await prisma.user.findFirst({
                where: { telegramId },
                select: { firstName: true, lastName: true, username: true, vipLevel: true, totalSpent: true },
            });
            return res.json({ days, user: { ...user, profile: profile || null }, truncated, scanned });
        }

        const summary = summarizeDailySpend(rows, { days, topUsers: top });
        // Ghép tên để bảng xếp hạng đọc được. Một query cho đúng tập id cần, không
        // phải một query mỗi khách.
        const ids = summary.topUsers.map((u) => u.telegramId).filter(Boolean);
        let profiles = {};
        if (ids.length) {
            const users = await prisma.user.findMany({
                where: { telegramId: { in: ids } },
                select: { telegramId: true, firstName: true, lastName: true, username: true, vipLevel: true },
            });
            profiles = Object.fromEntries(users.map((u) => [String(u.telegramId), u]));
        }

        res.json({
            days,
            from: summary.from, to: summary.to,
            statuses: summary.statuses,
            tzOffsetMinutes: summary.tzOffsetMinutes,
            totals: summary.totals,
            daySeries: summary.daySeries,
            topUsers: summary.topUsers.map((u) => ({ ...u, profile: profiles[u.telegramId] || null })),
            userCount: summary.userCount,
            truncatedUserCount: summary.truncatedUserCount,
            truncated, scanned,
            skipped: summary.skipped,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/stats", async (req, res) => {
    try {
        const bounds = periodRevenueBounds();
        const since30 = bounds.rolling30Start;
        const [periodOrderRows, newUsers, activeProducts, recentOrders, totalUsers, allTimeAgg, pendingOrders] = await Promise.all([
            prisma.order.findMany({
                where: { createdAt: { gte: bounds.earliestStart }, status: { in: ["PAID", "DELIVERED"] } },
                select: { finalAmount: true, createdAt: true },
            }),
            prisma.user.count({ where: { createdAt: { gte: bounds.todayStart } } }),
            prisma.product.count({ where: { isActive: true } }),
            prisma.order.findMany({ take: 10, orderBy: { createdAt: "desc" }, include: { product: { select: { name: true } } } }),
            prisma.user.count(),
            prisma.order.aggregate({ where: { status: { in: ["PAID", "DELIVERED"] } }, _sum: { finalAmount: true }, _count: true }),
            prisma.order.count({ where: { status: "PENDING" } }),
        ]);
        const periodSummary = summarizePeriodOrders(periodOrderRows, bounds);

        // revenueChart, topRaw, allStockProducts độc lập → chạy SONG SONG (trước đây
        // await tuần tự). topProductRows phụ thuộc topRaw nên fetch sau.
        const chartDays = req.query.chartDays === "30" ? 30 : 7;
        const [revenueChart, topRaw, allStockProducts] = await Promise.all([
            Promise.resolve(getRevenueByDay(chartDays, periodOrderRows)).catch(() => []),
            prisma.order.groupBy({
                by: ["productId"],
                _count: true,
                where: { status: { in: ["PAID", "DELIVERED"] }, createdAt: { gte: since30 }, productId: { not: null } },
                orderBy: { _count: "desc" },
                take: 5,
            }),
            prisma.product.findMany({
                where: { deliveryMode: "STOCK_LINES", isActive: true },
                include: { _count: { select: { stockItems: { where: { isSold: false } } } } },
            }),
        ]);

        // Top 5 sản phẩm bán chạy 30 ngày
        topRaw.sort((a, b) => (b._count || 0) - (a._count || 0));
        const topIds = topRaw.slice(0, 5).map(t => t.productId).filter(Boolean);
        const topProductRows = await prisma.product.findMany({ where: { id: { in: topIds } }, select: { id: true, name: true } });
        const topProductMap = Object.fromEntries(topProductRows.map(p => [p.id, p.name]));
        const topProducts = topIds.map(id => ({ name: topProductMap[id] || "?", orders: topRaw.find(t => t.productId === id)?._count || 0 }));

        // Cảnh báo hết hàng (STOCK_LINES, còn ≤ 5) — allStockProducts đã fetch song song ở trên
        const lowStock = allStockProducts
            .filter((p) => (p._count?.stockItems ?? 0) <= 5)
            .sort((a, b) => (a._count?.stockItems ?? 0) - (b._count?.stockItems ?? 0))
            .slice(0, 8)
            .map((p) => ({ id: p.id, name: p.name, stock: p._count?.stockItems ?? 0 }));

        res.json({
            stats: {
                todayRevenue: periodSummary.today.revenue,
                todayOrders: periodSummary.today.orders,
                weekRevenue: periodSummary.week.revenue,
                weekOrders: periodSummary.week.orders,
                weekRollingRevenue: periodSummary.rolling7.revenue,
                weekRollingOrders: periodSummary.rolling7.orders,
                calendarMonthRevenue: periodSummary.monthCalendar.revenue,
                calendarMonthOrders: periodSummary.monthCalendar.orders,
                newUsers,
                activeProducts,
                totalUsers,
                allTimeRevenue: allTimeAgg._sum.finalAmount || 0,
                allTimeOrders: allTimeAgg._count,
                pendingOrders,
                monthRevenue: periodSummary.rolling30.revenue,
                monthOrders: periodSummary.rolling30.orders,
            },
            recentOrders,
            revenueChart,
            topProducts,
            lowStock,
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ─── Products ─────────────────────────────────────────────────────────────────
function hasAnyTranslatedField(langObj) {
    return Boolean(langObj && (langObj.name || langObj.description || langObj.note));
}

router.get("/products", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 20));
        const search = String(req.query.search || "").trim();
        const status = req.query.status || "all"; // active | inactive | unlisted | all
        const translationStatus = String(req.query.translationStatus || "all"); // all | missing | translated
        const translationsMap = await getProductTranslations().catch(() => ({}));

        const where = {};
        if (search) {
            where.OR = [
                { name: { contains: search, mode: "insensitive" } },
                { code: { contains: search, mode: "insensitive" } },
            ];
        }
        if (status === "active") where.isActive = true;
        else if (status === "inactive") where.isActive = false;
        else if (status === "unlisted") where.unlisted = true;
        if (req.query.categoryId) {
            where.categoryId = req.query.categoryId === "__none__" ? null : req.query.categoryId;
        }
        if (req.query.deliveryMode) where.deliveryMode = req.query.deliveryMode;

        if (translationStatus === "missing" || translationStatus === "translated") {
            const fullyTranslatedIds = Object.entries(translationsMap)
                .filter(([, tr]) => hasAnyTranslatedField(tr?.en) && hasAnyTranslatedField(tr?.zh))
                .map(([id]) => id);
            where.id = translationStatus === "translated"
                ? { in: fullyTranslatedIds }
                : { notIn: fullyTranslatedIds };
        }

        const PROD_SORT = { name: true, price: true, createdAt: true };
        const prodSortField = PROD_SORT[req.query.sort] ? req.query.sort : "createdAt";
        const prodSortDir = req.query.order === "asc" ? "asc" : "desc";
        const [products, total] = await Promise.all([
            prisma.product.findMany({ where, skip: (page - 1) * limit, take: limit, include: { category: { select: { name: true } }, _count: { select: { stockItems: { where: { isSold: false } } } } }, orderBy: { [prodSortField]: prodSortDir } }),
            prisma.product.count({ where }),
        ]);
        res.json({
            products: products.map((p) => ({ ...p, translations: translationsMap[p.id] || {} })),
            total,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/products/:id/toggle-active", async (req, res) => {
    try {
        const p = await prisma.product.findUnique({ where: { id: req.params.id }, select: { isActive: true } });
        if (!p) return res.status(404).json({ error: "Not found" });
        const updated = await prisma.product.update({ where: { id: req.params.id }, data: { isActive: !p.isActive } });
        invalidateCategoryCache();
        logAction("web-admin", "TOGGLE_PRODUCT", req.params.id, { isActive: updated.isActive });
        if (updated.isActive && updated.unlisted !== true) {
            triggerAutoSaleRestock([updated]);
        }
        res.json({ isActive: updated.isActive });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/products/:id/toggle-unlisted", async (req, res) => {
    try {
        const p = await prisma.product.findUnique({ where: { id: req.params.id }, select: { unlisted: true } });
        if (!p) return res.status(404).json({ error: "Not found" });
        // Hàng cũ chưa có field → undefined, coi như đang công khai, bật lên thành ẩn.
        const next = !(p.unlisted === true);
        const updated = await prisma.product.update({ where: { id: req.params.id }, data: { unlisted: next } });
        invalidateCategoryCache();
        logAction("web-admin", "TOGGLE_UNLISTED", req.params.id, { unlisted: updated.unlisted });
        if (updated.unlisted === false && updated.isActive !== false) {
            triggerAutoSaleRestock([updated]);
        }
        res.json({ unlisted: updated.unlisted });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

function autoCode(name, salt = 0) {
    const slug = String(name || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 6).toUpperCase() || "PROD";
    return `${slug}${(Date.now() + salt).toString(36).slice(-4).toUpperCase()}`;
}

function parseIconFields(body, fallbackIcon) {
    const iconEmojiId = normalizeCustomEmojiId(body.iconEmojiId);
    const icon = body.icon === undefined
        ? undefined
        : (String(body.icon || "").trim() || fallbackIcon);
    return {
        ...(icon !== undefined ? { icon } : {}),
        ...(iconEmojiId !== undefined ? { iconEmojiId } : {}),
    };
}

router.post("/products/translate", async (req, res) => {
    try {
        const { name = "", description = "", note = "", from = "vi", targets } = req.body || {};
        if (![name, description, note].some((v) => String(v || "").trim())) {
            return res.json({ translations: {} });
        }
        const translations = await translateProductCopy({
            name: String(name || ""),
            description: String(description || ""),
            note: String(note || ""),
            from,
            targets,
        });
        res.json({ translations });
    } catch (e) { res.status(502).json({ error: e.message || "Auto translate failed" }); }
});

router.post("/products", async (req, res) => {
    try {
        const { name, description, price, costPrice, currency, deliveryMode, payload, note, categoryId, code, minQty, maxQty, unlisted, translations } = req.body;
        const toNum = (v) => (v !== undefined && v !== null && v !== "") ? Number(v) : null;
        const iconFields = parseIconFields(req.body, "📦");
        const product = await prisma.product.create({ data: { code: code || autoCode(name), name, description, price: Number(price) || 0, costPrice: toNum(costPrice), currency: currency || "VND", deliveryMode: deliveryMode || "TEXT", payload, note, categoryId: categoryId || null, isActive: true, unlisted: unlisted === true || unlisted === "true", minQty: toNum(minQty) ?? 1, maxQty: toNum(maxQty), ...iconFields } });
        const savedTranslations = translations !== undefined
            ? await setProductTranslation(product.id, translations).catch(() => ({}))
            : {};
        invalidateCategoryCache();
        invalidateEmojiCache();
        logAction("web-admin", "CREATE_PRODUCT", product.id, { name: product.name, price: product.price });
        if (product.isActive && product.unlisted !== true) {
            triggerAutoSaleRestock([product]);
        }
        res.json({ ...product, translations: savedTranslations });
    } catch (e) { res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message }); }
});

router.put("/products/:id", async (req, res) => {
    try {
        const prev = await prisma.product.findUnique({ where: { id: req.params.id } });
        const { name, description, price, costPrice, currency, deliveryMode, payload, note, categoryId, minQty, maxQty, unlisted, translations } = req.body;
        const toNum = (v) => (v !== undefined && v !== null && v !== "") ? Number(v) : null;
        const iconFields = parseIconFields(req.body, "📦");
        const product = await prisma.product.update({ where: { id: req.params.id }, data: { name, description, price: Number(price) || 0, costPrice: toNum(costPrice), currency, deliveryMode, payload, note, categoryId: categoryId || null, minQty: toNum(minQty) ?? 1, maxQty: toNum(maxQty), ...(unlisted === undefined ? {} : { unlisted: unlisted === true || unlisted === "true" }), ...iconFields } });
        const savedTranslations = translations !== undefined
            ? await setProductTranslation(product.id, translations).catch(() => ({}))
            : ((await getProductTranslations().catch(() => ({})))[product.id] || {});
        invalidateCategoryCache();
        invalidateEmojiCache();
        invalidateApiCallStockCache();
        logAction("web-admin", "UPDATE_PRODUCT", req.params.id, { name: product.name });
        const wasPublic = Boolean(prev?.isActive && prev?.unlisted !== true);
        const isNowPublic = Boolean(product.isActive && product.unlisted !== true);
        const payloadJustAttached = isNowPublic && (
            (product.deliveryMode === "API_CALL" && String(prev?.payload || "") !== String(product.payload || ""))
            || ((product.deliveryMode === "TEXT" || product.deliveryMode === "FILE")
                && !String(prev?.payload || "").trim()
                && Boolean(String(product.payload || "").trim()))
        );
        if ((!wasPublic && isNowPublic) || payloadJustAttached) {
            triggerAutoSaleRestock([product]);
        }
        res.json({ ...product, translations: savedTranslations });
    } catch (e) { res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message }); }
});

router.delete("/products/:id", async (req, res) => {
    try {
        if (req.query.hard === "true" || req.query.hard === "1") {
            await prisma.stockItem.deleteMany({ where: { productId: req.params.id } }).catch(() => {});
            await setProductTranslationsBatch({ [req.params.id]: null }).catch(() => {});
            await prisma.product.delete({ where: { id: req.params.id } });
            invalidateCategoryCache();
            invalidateEmojiCache();
            invalidateApiCallStockCache();
            logAction("web-admin", "HARD_DELETE_PRODUCT", req.params.id);
            return res.json({ ok: true, deleted: true });
        }
        await prisma.product.update({ where: { id: req.params.id }, data: { isActive: false } });
        invalidateCategoryCache();
        logAction("web-admin", "DELETE_PRODUCT", req.params.id);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

async function runPool(items, concurrency, worker) {
    const limit = Math.max(1, Math.min(concurrency, items.length || 1));
    let cursor = 0;
    const runners = Array.from({ length: limit }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            await worker(items[index], index);
        }
    });
    await Promise.all(runners);
}

function cleanProviderHtmlText(raw) {
    if (!raw) return "";
    let s = String(raw);
    s = s.replace(/<tg-emoji[^>]*>([\s\S]*?)<\/tg-emoji>/gi, "$1");
    s = s.replace(/(?:✍️\s*){3,}/g, "\n━━━━━━━━━━━━━━━━━━\n");
    s = s.replace(/<\/blockquote>\s*<blockquote>/gi, "\n\n");
    s = s.replace(/<\/?blockquote[^>]*>/gi, "\n");
    s = s.replace(/<br\s*\/?>/gi, "\n");
    s = s.replace(/<[^>]+>/g, "");
    s = s
        .replace(/&gt;/g, ">")
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
    return s
        .split("\n")
        .map((line) => line.replace(/[ \t]+$/g, ""))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

router.post("/products/api-live-stocks", async (req, res) => {
    try {
        const { ids = [], force = false } = req.body || {};
        if (force) invalidateApiCallStockCache();
        const where = { deliveryMode: "API_CALL" };
        if (Array.isArray(ids) && ids.length > 0) {
            where.id = { in: ids.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 500) };
        }
        const apiProds = await prisma.product.findMany({
            where,
            select: { id: true, name: true, deliveryMode: true, payload: true },
        });
        const countsMap = apiProds.length > 0 ? await getApiCallStockCounts(apiProds) : new Map();
        const stocks = {};
        for (const p of apiProds) {
            const val = countsMap.get(p.id);
            stocks[p.id] = val === undefined ? null : val;
        }
        res.json({ ok: true, stocks });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.post("/products/export-stock", async (req, res) => {
    try {
        const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const ids = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))].slice(0, 500);
        if (ids.length === 0) return res.status(400).json({ error: "Chưa chọn sản phẩm nào" });

        const [prods, items] = await Promise.all([
            prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, deliveryMode: true } }),
            prisma.stockItem.findMany({ where: { productId: { in: ids }, isSold: false }, orderBy: { createdAt: "asc" } }),
        ]);
        const grouped = new Map();
        for (const it of items) {
            if (!grouped.has(it.productId)) grouped.set(it.productId, []);
            grouped.get(it.productId).push(it.content);
        }
        const blocks = [];
        let totalLines = 0;
        for (const p of prods) {
            const list = grouped.get(p.id) || [];
            if (list.length === 0) continue;
            totalLines += list.length;
            blocks.push(`# [${p.code || p.id}] ${p.name} (${list.length} dòng)\n${list.join("\n")}`);
        }
        logAction("web-admin", "EXPORT_UNSOLD_STOCK", `${ids.length} products`, { totalLines });
        res.json({ ok: true, count: totalLines, text: blocks.join("\n\n") });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.post("/products/bulk-create", async (req, res) => {
    try {
        const {
            items = [],
            categoryId = null,
            deliveryMode = "STOCK_LINES",
            currency = "VND",
            note = "",
            unlisted = false,
            minQty = 1,
            maxQty = null,
            autoTranslate = false,
        } = req.body || {};

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: "Danh sách sản phẩm trống" });
        }
        if (items.length > 100) {
            return res.status(400).json({ error: "Tối đa 100 sản phẩm mỗi lần thêm hàng loạt" });
        }

        const iconFields = parseIconFields(req.body || {}, "📦");
        const toNum = (v) => (v !== undefined && v !== null && v !== "") ? Number(v) : null;
        const allowedModes = new Set(["STOCK_LINES", "TEXT", "FILE", "API_CALL"]);
        const safeMode = allowedModes.has(deliveryMode) ? deliveryMode : "STOCK_LINES";
        const asUnlisted = unlisted === true || unlisted === "true";

        const validRows = items
            .map((it) => ({
                name: String(it?.name || "").trim(),
                price: Math.max(0, Number(it?.price) || 0),
                costPrice: toNum(it?.costPrice),
                description: String(it?.description || "").trim() || null,
                note: String(it?.note ?? note ?? "").trim() || null,
                payload: it?.payload !== undefined ? String(it.payload) : null,
            }))
            .filter((it) => it.name.length > 0);

        if (validRows.length === 0) {
            return res.status(400).json({ error: "Không có dòng sản phẩm hợp lệ nào (cần ít nhất tên sản phẩm)" });
        }

        const created = [];
        for (let i = 0; i < validRows.length; i++) {
            const row = validRows[i];
            const prod = await prisma.product.create({
                data: {
                    code: autoCode(row.name, i),
                    name: row.name,
                    price: row.price,
                    costPrice: row.costPrice,
                    currency: currency || "VND",
                    deliveryMode: safeMode,
                    payload: row.payload,
                    description: row.description,
                    note: row.note,
                    categoryId: categoryId || null,
                    isActive: true,
                    unlisted: asUnlisted,
                    minQty: Math.max(1, toNum(minQty) ?? 1),
                    maxQty: toNum(maxQty),
                    ...iconFields,
                },
            });
            created.push(prod);
        }

        let translated = 0;
        if (autoTranslate && created.length > 0) {
            const patchById = {};
            await runPool(created, 3, async (prod) => {
                try {
                    const tr = await translateProductCopy({
                        name: prod.name || "",
                        description: prod.description || "",
                        note: prod.note || "",
                        targets: ["en", "zh"],
                    });
                    if (Object.keys(tr).length > 0) {
                        patchById[prod.id] = tr;
                        translated += 1;
                    }
                } catch {}
            });
            if (Object.keys(patchById).length > 0) {
                await setProductTranslationsBatch(patchById).catch(() => {});
            }
        }

        invalidateCategoryCache();
        invalidateEmojiCache();
        logAction("web-admin", "BULK_CREATE_PRODUCTS", `${created.length} products`, {
            created: created.length,
            translated,
            deliveryMode: safeMode,
            categoryId: categoryId || null,
        });
        if (!asUnlisted && created.length > 0) {
            triggerAutoSaleRestock(created);
        }
        res.json({ ok: true, created: created.length, translated });
    } catch (e) {
        res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message });
    }
});

router.post("/products/bulk", async (req, res) => {
    try {
        const body = req.body || {};
        const rawIds = Array.isArray(body.ids) ? body.ids : [];
        const ids = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))];
        const action = String(body.action || "").trim();

        if (ids.length === 0) {
            return res.status(400).json({ error: "Chưa chọn sản phẩm nào" });
        }
        if (ids.length > 500) {
            return res.status(400).json({ error: "Tối đa 500 sản phẩm mỗi thao tác hàng loạt" });
        }

        if (action === "activate") {
            const newlyIds = (await prisma.product.findMany({
                where: { id: { in: ids }, OR: [{ isActive: false }, { unlisted: true }] },
                select: { id: true },
            }).catch(() => [])).map((x) => x.id);
            const r = await prisma.product.updateMany({
                where: { id: { in: ids } },
                data: { isActive: true, unlisted: false },
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "activate", { count: ids.length, affected: r.count });
            if (newlyIds.length > 0 && _bot) {
                prisma.product.findMany({ where: { id: { in: newlyIds } } })
                    .then((rows) => triggerAutoSaleRestock(rows))
                    .catch(() => {});
            }
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "deactivate") {
            const r = await prisma.product.updateMany({
                where: { id: { in: ids } },
                data: { isActive: false },
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "deactivate", { count: ids.length, affected: r.count });
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "set_unlisted") {
            const r = await prisma.product.updateMany({
                where: { id: { in: ids } },
                data: { isActive: true, unlisted: true },
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "set_unlisted", { count: ids.length, affected: r.count });
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "set_public") {
            const newlyIds = (await prisma.product.findMany({
                where: { id: { in: ids }, isActive: true, unlisted: true },
                select: { id: true },
            }).catch(() => [])).map((x) => x.id);
            const r = await prisma.product.updateMany({
                where: { id: { in: ids } },
                data: { unlisted: false },
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "set_public", { count: ids.length, affected: r.count });
            if (newlyIds.length > 0 && _bot) {
                prisma.product.findMany({ where: { id: { in: newlyIds } } })
                    .then((rows) => triggerAutoSaleRestock(rows))
                    .catch(() => {});
            }
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "translate") {
            const mode = ["missing", "overwrite", "clear"].includes(body.mode) ? body.mode : "missing";
            const requestedTargets = Array.isArray(body.targets) && body.targets.length > 0 ? body.targets : ["en", "zh"];
            const targets = requestedTargets.filter((t) => t === "en" || t === "zh");
            if (targets.length === 0) {
                return res.status(400).json({ error: "Ngôn ngữ đích không hợp lệ" });
            }

            const existingMap = await getProductTranslations({ force: true }).catch(() => ({}));

            if (mode === "clear") {
                const patchById = {};
                let cleared = 0;
                for (const id of ids) {
                    const prev = existingMap[id];
                    if (!prev) continue;
                    const next = { ...prev };
                    let touched = false;
                    for (const lang of targets) {
                        if (next[lang]) {
                            delete next[lang];
                            touched = true;
                        }
                    }
                    if (touched) {
                        patchById[id] = Object.keys(next).length > 0 ? next : null;
                        cleared += 1;
                    }
                }
                if (cleared > 0) await setProductTranslationsBatch(patchById);
                invalidateCategoryCache();
                logAction("web-admin", "BULK_PRODUCTS", "translate_clear", { count: ids.length, cleared, targets });
                return res.json({ ok: true, cleared, affected: cleared });
            }

            const rows = await prisma.product.findMany({
                where: { id: { in: ids } },
                select: { id: true, name: true, description: true, note: true },
            });

            const patchById = {};
            let translated = 0;
            let skipped = 0;
            let failed = 0;
            let firstError = "";

            await runPool(rows, 3, async (prod) => {
                const prev = existingMap[prod.id] || {};
                const hasName = Boolean(String(prod.name || "").trim());
                const hasDesc = Boolean(String(prod.description || "").trim());
                const hasNote = Boolean(String(prod.note || "").trim());
                if (!hasName && !hasDesc && !hasNote) {
                    skipped += 1;
                    return;
                }

                const langsToRun = mode === "overwrite"
                    ? targets
                    : targets.filter((lang) => {
                        const cur = prev[lang] || {};
                        if (hasName && !String(cur.name || "").trim()) return true;
                        if (hasDesc && !String(cur.description || "").trim()) return true;
                        if (hasNote && !String(cur.note || "").trim()) return true;
                        return false;
                    });

                if (langsToRun.length === 0) {
                    skipped += 1;
                    return;
                }

                try {
                    const fresh = await translateProductCopy({
                        name: prod.name || "",
                        description: prod.description || "",
                        note: prod.note || "",
                        targets: langsToRun,
                    });
                    const merged = { ...prev };
                    for (const lang of langsToRun) {
                        if (!fresh[lang]) continue;
                        if (mode === "overwrite") {
                            merged[lang] = fresh[lang];
                        } else {
                            const cur = prev[lang] || {};
                            merged[lang] = {
                                name: String(cur.name || "").trim() || fresh[lang]?.name || "",
                                description: String(cur.description || "").trim() || fresh[lang]?.description || "",
                                note: String(cur.note || "").trim() || fresh[lang]?.note || "",
                            };
                        }
                    }
                    patchById[prod.id] = merged;
                    translated += 1;
                } catch (err) {
                    failed += 1;
                    if (!firstError) firstError = err?.message || "Translate failed";
                }
            });

            if (Object.keys(patchById).length > 0) {
                await setProductTranslationsBatch(patchById);
            }
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", `translate_${mode}`, {
                count: ids.length,
                translated,
                skipped,
                failed,
                targets,
            });
            if (translated === 0 && failed > 0) {
                return res.status(502).json({ error: firstError || "Dịch hàng loạt thất bại", translated, skipped, failed });
            }
            return res.json({ ok: true, translated, skipped, failed, firstError: firstError || undefined });
        }

        if (action === "edit") {
            const patch = body.patch || {};
            const toNum = (v) => (v !== undefined && v !== null && v !== "") ? Number(v) : null;
            const rows = await prisma.product.findMany({
                where: { id: { in: ids } },
                select: { id: true, price: true, costPrice: true, note: true, description: true },
            });

            const parsedIcon = patch.icon?.enabled ? parseIconFields(patch.icon, "📦") : null;
            let updatedCount = 0;
            let skippedCostMarkup = 0;

            await runPool(rows, 10, async (row) => {
                const data = {};

                if (patch.category?.enabled) {
                    data.categoryId = patch.category.categoryId || null;
                }
                if (patch.deliveryMode?.enabled && ["STOCK_LINES", "TEXT", "FILE", "API_CALL"].includes(patch.deliveryMode.value)) {
                    data.deliveryMode = patch.deliveryMode.value;
                }
                if (patch.costPrice?.enabled) {
                    data.costPrice = toNum(patch.costPrice.value);
                }
                if (patch.price?.enabled) {
                    const pMode = patch.price.mode || "set";
                    const val = Number(patch.price.value) || 0;
                    let nextPrice = Number(row.price) || 0;
                    let canApplyPrice = true;

                    if (pMode === "set") {
                        nextPrice = val;
                    } else if (pMode === "percent") {
                        nextPrice = nextPrice * (1 + val / 100);
                    } else if (pMode === "delta") {
                        nextPrice = nextPrice + val;
                    } else if (pMode === "cost_markup") {
                        const baseCost = patch.costPrice?.enabled
                            ? Number(patch.costPrice.value)
                            : Number(row.costPrice);
                        if (Number.isFinite(baseCost) && baseCost > 0) {
                            nextPrice = baseCost * (1 + val / 100);
                        } else {
                            canApplyPrice = false;
                            skippedCostMarkup += 1;
                        }
                    }

                    if (canApplyPrice) {
                        if (patch.price.roundTo1k) {
                            nextPrice = Math.round(nextPrice / 1000) * 1000;
                        } else {
                            nextPrice = Math.round(nextPrice);
                        }
                        data.price = Math.max(0, nextPrice);
                    }
                }
                if (parsedIcon) {
                    Object.assign(data, parsedIcon);
                }
                if (patch.qtyLimits?.enabled) {
                    const nextMin = toNum(patch.qtyLimits.minQty);
                    if (nextMin !== null) data.minQty = Math.max(1, nextMin);
                    data.maxQty = toNum(patch.qtyLimits.maxQty);
                }
                if (patch.note?.enabled) {
                    const nMode = patch.note.mode || "replace";
                    const txt = String(patch.note.text || "").trim();
                    if (nMode === "clear") {
                        data.note = null;
                    } else if (nMode === "append") {
                        const cur = String(row.note || "").trim();
                        data.note = [cur, txt].filter(Boolean).join("\n") || null;
                    } else {
                        data.note = txt || null;
                    }
                }
                if (patch.description?.enabled) {
                    const dMode = patch.description.mode || "replace";
                    const txt = String(patch.description.text || "").trim();
                    if (dMode === "clear") {
                        data.description = null;
                    } else if (dMode === "append") {
                        const cur = String(row.description || "").trim();
                        data.description = [cur, txt].filter(Boolean).join("\n\n") || null;
                    } else {
                        data.description = txt || null;
                    }
                }

                if (Object.keys(data).length > 0) {
                    await prisma.product.update({ where: { id: row.id }, data });
                    updatedCount += 1;
                }
            });

            invalidateCategoryCache();
            invalidateEmojiCache();
            invalidateApiCallStockCache();
            logAction("web-admin", "BULK_PRODUCTS", "edit", {
                count: ids.length,
                updated: updatedCount,
                fields: Object.keys(patch).filter((k) => patch[k]?.enabled),
            });
            return res.json({ ok: true, affected: updatedCount, skippedCostMarkup });
        }

        if (action === "duplicate") {
            const [rows, existingMap] = await Promise.all([
                prisma.product.findMany({ where: { id: { in: ids } } }),
                getProductTranslations().catch(() => ({})),
            ]);
            const transPatch = {};
            let createdCount = 0;
            for (let i = 0; i < rows.length; i++) {
                const src = rows[i];
                const cloneName = `${src.name} (Copy)`;
                const clone = await prisma.product.create({
                    data: {
                        code: autoCode(cloneName, i),
                        name: cloneName,
                        description: src.description ?? null,
                        price: Number(src.price) || 0,
                        costPrice: src.costPrice ?? null,
                        currency: src.currency || "VND",
                        deliveryMode: src.deliveryMode === "STOCK_LINES" ? "STOCK_LINES" : src.deliveryMode,
                        payload: src.deliveryMode === "STOCK_LINES" ? null : (src.payload ?? null),
                        note: src.note ?? null,
                        categoryId: src.categoryId || null,
                        isActive: false,
                        unlisted: Boolean(src.unlisted),
                        minQty: src.minQty ?? 1,
                        maxQty: src.maxQty ?? null,
                        ...(src.icon ? { icon: src.icon } : {}),
                        ...(src.iconEmojiId ? { iconEmojiId: src.iconEmojiId } : {}),
                    },
                });
                createdCount += 1;
                if (existingMap[src.id]) {
                    transPatch[clone.id] = existingMap[src.id];
                }
            }
            if (Object.keys(transPatch).length > 0) {
                await setProductTranslationsBatch(transPatch).catch(() => {});
            }
            invalidateCategoryCache();
            invalidateEmojiCache();
            logAction("web-admin", "BULK_PRODUCTS", "duplicate", { count: ids.length, created: createdCount });
            return res.json({ ok: true, affected: createdCount });
        }

        if (action === "delete") {
            const deleteMode = ["hide", "safe_hard", "force_hard"].includes(body.deleteMode) ? body.deleteMode : "hide";
            if (deleteMode === "hide") {
                const r = await prisma.product.updateMany({
                    where: { id: { in: ids } },
                    data: { isActive: false },
                });
                invalidateCategoryCache();
                logAction("web-admin", "BULK_PRODUCTS", "delete_hide", { count: ids.length, hidden: r.count });
                return res.json({ ok: true, deleted: 0, hidden: r.count, affected: r.count });
            }

            let hardIds = ids;
            let softIds = [];
            if (deleteMode === "safe_hard") {
                const orderCounts = await prisma.order.groupBy({
                    by: ["productId"],
                    where: { productId: { in: ids } },
                    _count: true,
                });
                const hasOrdersSet = new Set(
                    orderCounts.filter((r) => (r._count || 0) > 0 && r.productId).map((r) => String(r.productId))
                );
                hardIds = ids.filter((id) => !hasOrdersSet.has(id));
                softIds = ids.filter((id) => hasOrdersSet.has(id));
            }

            if (softIds.length > 0) {
                await prisma.product.updateMany({
                    where: { id: { in: softIds } },
                    data: { isActive: false },
                });
            }
            let deletedCount = 0;
            if (hardIds.length > 0) {
                await prisma.stockItem.deleteMany({ where: { productId: { in: hardIds } } }).catch(() => {});
                const clearMap = Object.fromEntries(hardIds.map((id) => [id, null]));
                await setProductTranslationsBatch(clearMap).catch(() => {});
                const delRes = await prisma.product.deleteMany({ where: { id: { in: hardIds } } });
                deletedCount = delRes.count;
            }

            invalidateCategoryCache();
            invalidateEmojiCache();
            invalidateApiCallStockCache();
            logAction("web-admin", "BULK_PRODUCTS", `delete_${deleteMode}`, {
                count: ids.length,
                deleted: deletedCount,
                hidden: softIds.length,
            });
            return res.json({ ok: true, deleted: deletedCount, hidden: softIds.length, affected: deletedCount + softIds.length });
        }

        if (action === "clean_html") {
            const rows = await prisma.product.findMany({
                where: { id: { in: ids } },
                select: { id: true, description: true, note: true },
            });
            let cleanedCount = 0;
            await runPool(rows, 10, async (row) => {
                const nextDesc = row.description ? cleanProviderHtmlText(row.description) : row.description;
                const nextNote = row.note ? cleanProviderHtmlText(row.note) : row.note;
                if (nextDesc !== row.description || nextNote !== row.note) {
                    await prisma.product.update({
                        where: { id: row.id },
                        data: { description: nextDesc || null, note: nextNote || null },
                    });
                    cleanedCount += 1;
                }
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "clean_html", { count: ids.length, cleaned: cleanedCount });
            return res.json({ ok: true, affected: cleanedCount });
        }

        if (action === "regen_code") {
            const rows = await prisma.product.findMany({
                where: { id: { in: ids } },
                select: { id: true, name: true },
            });
            await runPool(rows, 10, async (row, idx) => {
                await prisma.product.update({
                    where: { id: row.id },
                    data: { code: autoCode(row.name, idx) },
                });
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "regen_code", { count: rows.length });
            return res.json({ ok: true, affected: rows.length });
        }

        if (action === "clear_unsold_stock") {
            const delRes = await prisma.stockItem.deleteMany({
                where: { productId: { in: ids }, isSold: false },
            });
            for (const id of ids) invalidateStockCache(id);
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "clear_unsold_stock", { count: ids.length, deletedLines: delRes.count });
            return res.json({ ok: true, affected: delRes.count });
        }

        if (action === "notify_restock") {
            if (!_bot) return res.status(503).json({ error: "Bot Telegram chưa sẵn sàng" });
            const rows = await prisma.product.findMany({
                where: { id: { in: ids } },
                include: { _count: { select: { stockItems: { where: { isSold: false } } } } },
            });
            const apiRows = rows.filter((r) => r.deliveryMode === "API_CALL");
            invalidateApiCallStockCache();
            const apiCounts = apiRows.length > 0 ? await getApiCallStockCounts(apiRows).catch(() => new Map()) : new Map();

            let notified = 0;
            let skippedOut = 0;
            for (const prod of rows) {
                let stock = 0;
                if (prod.deliveryMode === "STOCK_LINES") {
                    stock = prod._count?.stockItems ?? 0;
                } else if (prod.deliveryMode === "API_CALL") {
                    const live = apiCounts.get(prod.id);
                    stock = Number.isFinite(Number(live)) ? Number(live) : 0;
                } else {
                    stock = 1;
                }
                if (stock <= 0) {
                    skippedOut += 1;
                    continue;
                }
                broadcastStockNotify(_bot, prod.name, prod.id, stock, stock, null, {
                    unitLabel: "sản phẩm",
                    price: prod.price,
                    currency: prod.currency || "VND",
                }).catch((err) => console.error("[bulk notify_restock]", err.message));
                notified += 1;
            }
            logAction("web-admin", "BULK_PRODUCTS", "notify_restock", { count: ids.length, notified, skippedOut });
            return res.json({ ok: true, notified, skippedOut });
        }

        if (action === "sync_api") {
            const opts = body.options || {};
            const syncName = opts.syncName !== false;
            const syncCost = opts.syncCost !== false;
            const syncDesc = opts.syncDesc !== false;
            const recalcPrice = Boolean(opts.recalcPrice);
            const markupPct = Number.isFinite(Number(opts.markupPct)) ? Number(opts.markupPct) : 50;
            const roundTo1k = opts.roundTo1k !== false;
            const disableMissing = opts.disableMissing !== false;

            const [rows, providers] = await Promise.all([
                prisma.product.findMany({ where: { id: { in: ids } } }),
                getProviders(prisma),
            ]);
            const providerById = new Map(providers.map((p) => [String(p.id), p]));

            // Fetch each provider catalog at most once
            const catalogCache = new Map();
            async function loadProviderCatalog(prov) {
                const key = prov.id || `${prov.baseUrl}${prov.listEndpoint}`;
                if (catalogCache.has(key)) return catalogCache.get(key);
                const p = (async () => {
                    const headers = buildProviderHeaders(prov);
                    const url = appendProviderQueryAuth(
                        `${String(prov.baseUrl || "").replace(/\/$/, "")}${prov.listEndpoint}`,
                        prov,
                    );
                    const data = await httpGetJson(url, headers);
                    return extractProviderProductList(data);
                })();
                catalogCache.set(key, p);
                return p;
            }

            let synced = 0;
            let disabledMissing = 0;
            let skippedNonApi = 0;

            for (const prod of rows) {
                if (prod.deliveryMode !== "API_CALL") {
                    skippedNonApi += 1;
                    continue;
                }
                let pl = {};
                try { pl = JSON.parse(prod.payload || "{}"); } catch {}
                const prov = (pl.providerId && providerById.get(String(pl.providerId))) || {
                    id: pl.providerId || "",
                    baseUrl: pl.baseUrl || "",
                    apiKey: pl.apiKey || "",
                    authMode: pl.authMode || "bearer",
                    apiFormat: pl.apiFormat || "standard",
                    listEndpoint: pl.listEndpoint || "/products",
                    purchaseEndpoint: pl.purchaseEndpoint || "/orders",
                    balanceEndpoint: pl.balanceEndpoint || "",
                    customHeaders: pl.customHeaders || "",
                };
                if (!prov.baseUrl || !prov.listEndpoint) {
                    skippedNonApi += 1;
                    continue;
                }

                const list = await loadProviderCatalog(prov);
                const targetOrigId = String(pl.providerProductId ?? "").trim();
                const targetOrigCode = String(pl.providerProductCode ?? "").trim();
                const idKey = pl.idField || "id";

                const up = list.find((item) => {
                    const candId = String(item?.[idKey] ?? item?.id ?? item?.ID ?? item?.productId ?? item?.service_id ?? "").trim();
                    const candCode = String(item?.code ?? item?.product ?? item?.slug ?? "").trim();
                    if (targetOrigId && (candId === targetOrigId || candCode === targetOrigId)) return true;
                    if (targetOrigCode && (candCode === targetOrigCode || candId === targetOrigCode)) return true;
                    return false;
                });

                if (!up) {
                    if (disableMissing && prod.isActive) {
                        await prisma.product.update({ where: { id: prod.id }, data: { isActive: false } });
                        disabledMissing += 1;
                    }
                    continue;
                }

                const resolvedFormat = detectProviderApiFormat(prov);
                const nextPayload = JSON.stringify({
                    ...pl,
                    ...(prov.id ? { providerId: prov.id } : {}),
                    baseUrl: prov.baseUrl,
                    apiKey: prov.apiKey,
                    authMode: prov.authMode || "bearer",
                    apiFormat: resolvedFormat,
                    listEndpoint: prov.listEndpoint,
                    purchaseEndpoint: prov.purchaseEndpoint,
                    ...(prov.balanceEndpoint ? { balanceEndpoint: String(prov.balanceEndpoint).trim() } : {}),
                    customHeaders: prov.customHeaders || "",
                });

                const upstreamCost = Number(
                    (up.price && typeof up.price === "object" ? up.price.amount : undefined)
                    ?? up.price_vnd
                    ?? up.priceCtvVnd
                    ?? up.priceBotVnd
                    ?? up.price
                    ?? up.Price
                    ?? up.cost
                    ?? up.amount
                    ?? 0,
                );
                const data = { payload: nextPayload };

                if (syncName) {
                    const upName = String(up.name ?? up.title ?? up.product_name ?? "").trim();
                    if (upName) data.name = upName;
                }
                if (syncCost && Number.isFinite(upstreamCost) && upstreamCost > 0) {
                    data.costPrice = upstreamCost;
                }
                if (recalcPrice && Number.isFinite(upstreamCost) && upstreamCost > 0) {
                    let calc = upstreamCost * (1 + markupPct / 100);
                    calc = roundTo1k ? Math.round(calc / 1000) * 1000 : Math.round(calc);
                    data.price = Math.max(0, calc);
                }
                if (syncDesc) {
                    const rawDesc = up.description ?? up.desc ?? up.detail ?? up.content ?? "";
                    const cleaned = cleanProviderHtmlText(rawDesc);
                    if (cleaned) data.description = cleaned;
                }

                await prisma.product.update({ where: { id: prod.id }, data });
                synced += 1;
            }

            invalidateApiCallStockCache();
            invalidateCategoryCache();
            logAction("web-admin", "BULK_PRODUCTS", "sync_api", {
                count: ids.length,
                synced,
                disabledMissing,
                skippedNonApi,
                recalcPrice,
                markupPct: recalcPrice ? markupPct : undefined,
            });
            return res.json({ ok: true, synced, disabledMissing, skippedNonApi });
        }

        return res.status(400).json({ error: `Thao tác hàng loạt không hợp lệ: ${action}` });
    } catch (e) {
        res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message });
    }
});

// ─── Categories ───────────────────────────────────────────────────────────────
router.get("/categories", async (req, res) => {
    try {
        const [categories, activeCountsRaw, translationsMap] = await Promise.all([
            prisma.category.findMany({
                orderBy: [{ order: "asc" }, { name: "asc" }],
                include: { _count: { select: { products: true } } },
            }),
            prisma.product.groupBy({
                by: ["categoryId"],
                where: { isActive: true, categoryId: { not: null } },
                _count: true,
            }).catch(() => []),
            getCategoryTranslations().catch(() => ({})),
        ]);
        const activeByCat = new Map(
            activeCountsRaw
                .filter((r) => r.categoryId)
                .map((r) => [String(r.categoryId), Number(r._count) || 0]),
        );
        res.json({
            categories: categories.map((c) => ({
                ...c,
                activeProductsCount: activeByCat.get(String(c.id)) || 0,
                translations: translationsMap[c.id] || {},
            })),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/categories/translate", async (req, res) => {
    try {
        const { name = "", description = "", from = "vi", targets } = req.body || {};
        if (!String(name || "").trim() && !String(description || "").trim()) {
            return res.json({ translations: {} });
        }
        const translations = await translateProductCopy({
            name: String(name || ""),
            description: String(description || ""),
            note: "",
            from,
            targets,
        });
        res.json({ translations });
    } catch (e) {
        res.status(502).json({ error: e.message || "Auto translate failed" });
    }
});

router.post("/categories", async (req, res) => {
    try {
        const { name, description, isActive = true, order, translations } = req.body || {};
        if (!String(name || "").trim()) {
            return res.status(400).json({ error: "Tên danh mục không được để trống" });
        }
        const iconFields = parseIconFields(req.body || {}, "📁");
        let resolvedOrder = Number(order);
        if (!Number.isFinite(resolvedOrder)) {
            const lastCat = await prisma.category.findFirst({ orderBy: { order: "desc" }, select: { order: true } });
            resolvedOrder = (Number(lastCat?.order) || 0) + 1;
        }
        const cat = await prisma.category.create({
            data: {
                name: String(name).trim(),
                description: description ? String(description).trim() : null,
                icon: req.body.icon || "📁",
                order: Math.floor(resolvedOrder),
                isActive: isActive !== false && isActive !== "false",
                ...iconFields,
            },
        });
        const savedTranslations = translations !== undefined
            ? await setCategoryTranslation(cat.id, translations).catch(() => ({}))
            : {};
        invalidateCategoryCache();
        logAction("web-admin", "CREATE_CATEGORY", cat.id, { name: cat.name });
        res.json({ ...cat, activeProductsCount: 0, translations: savedTranslations });
    } catch (e) { res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message }); }
});

router.put("/categories/:id", async (req, res) => {
    try {
        const prevCat = await prisma.category.findUnique({ where: { id: req.params.id }, select: { isActive: true } });
        const { name, description, icon, isActive, order, translations } = req.body || {};
        const data = {};
        if (name !== undefined) data.name = String(name).trim();
        if (description !== undefined) data.description = description ? String(description).trim() : null;
        if (icon !== undefined) data.icon = icon;
        Object.assign(data, parseIconFields(req.body || {}, "📁"));
        if (isActive !== undefined) data.isActive = Boolean(isActive);
        if (order !== undefined && Number.isFinite(Number(order))) data.order = Math.floor(Number(order));

        const cat = Object.keys(data).length > 0
            ? await prisma.category.update({ where: { id: req.params.id }, data })
            : await prisma.category.findUnique({ where: { id: req.params.id } });
        if (!cat) return res.status(404).json({ error: "Không tìm thấy danh mục" });

        const savedTranslations = translations !== undefined
            ? await setCategoryTranslation(cat.id, translations).catch(() => ({}))
            : ((await getCategoryTranslations().catch(() => ({})))[cat.id] || {});
        invalidateCategoryCache();
        logAction("web-admin", "UPDATE_CATEGORY", req.params.id, { name: cat.name, isActive: cat.isActive });
        if (prevCat && prevCat.isActive === false && cat.isActive === true && _bot) {
            prisma.product.findMany({ where: { categoryId: cat.id, isActive: true, unlisted: { not: true } } })
                .then((rows) => triggerAutoSaleRestock(rows))
                .catch(() => {});
        }
        res.json({ ...cat, translations: savedTranslations });
    } catch (e) { res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message }); }
});

router.delete("/categories/:id", async (req, res) => {
    try {
        await prisma.product.updateMany({
            where: { categoryId: req.params.id },
            data: { categoryId: null },
        }).catch(() => {});
        await setCategoryTranslationsBatch({ [req.params.id]: null }).catch(() => {});
        await prisma.category.delete({ where: { id: req.params.id } });
        invalidateCategoryCache();
        logAction("web-admin", "DELETE_CATEGORY", req.params.id);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/categories/bulk-create", async (req, res) => {
    try {
        const { items = [], isActive = true, autoTranslate = false } = req.body || {};
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: "Danh sách danh mục trống" });
        }
        if (items.length > 100) {
            return res.status(400).json({ error: "Tối đa 100 danh mục mỗi lần tạo hàng loạt" });
        }

        const existingCats = await prisma.category.findMany({ select: { name: true, order: true } });
        const existingNamesLower = new Set(existingCats.map((c) => String(c.name || "").trim().toLowerCase()));
        let nextOrder = existingCats.reduce((max, c) => Math.max(max, Number(c.order) || 0), 0) + 1;

        const created = [];
        let skippedDuplicate = 0;
        for (const raw of items) {
            const cleanName = String(raw?.name || "").trim();
            if (!cleanName) continue;
            if (existingNamesLower.has(cleanName.toLowerCase())) {
                skippedDuplicate += 1;
                continue;
            }
            existingNamesLower.add(cleanName.toLowerCase());
            const iconFields = parseIconFields({ icon: raw?.icon || "📁", iconEmojiId: raw?.iconEmojiId || "" }, "📁");
            const cat = await prisma.category.create({
                data: {
                    name: cleanName,
                    description: raw?.description ? String(raw.description).trim() : null,
                    order: nextOrder++,
                    isActive: isActive !== false && isActive !== "false",
                    ...iconFields,
                },
            });
            created.push(cat);
        }

        let translated = 0;
        if (autoTranslate && created.length > 0) {
            const patchById = {};
            await runPool(created, 3, async (cat) => {
                try {
                    const tr = await translateProductCopy({
                        name: cat.name || "",
                        description: cat.description || "",
                        note: "",
                        targets: ["en", "zh"],
                    });
                    if (Object.keys(tr).length > 0) {
                        patchById[cat.id] = tr;
                        translated += 1;
                    }
                } catch {}
            });
            if (Object.keys(patchById).length > 0) {
                await setCategoryTranslationsBatch(patchById).catch(() => {});
            }
        }

        invalidateCategoryCache();
        logAction("web-admin", "BULK_CREATE_CATEGORIES", `${created.length} categories`, {
            created: created.length,
            skippedDuplicate,
            translated,
        });
        res.json({ ok: true, created: created.length, skippedDuplicate, translated });
    } catch (e) {
        res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message });
    }
});

router.post("/categories/bulk", async (req, res) => {
    try {
        const body = req.body || {};
        const action = String(body.action || "").trim();
        const rawIds = Array.isArray(body.ids) ? body.ids : [];
        const ids = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))];

        // Reorder có thể truyền orderedIds trên toàn bộ danh sách mà không cần ids chọn
        if (action === "reorder") {
            const reorderMode = String(body.reorderMode || "explicit");
            const allCats = await prisma.category.findMany({
                orderBy: [{ order: "asc" }, { name: "asc" }],
                include: { _count: { select: { products: true } } },
            });
            let sorted = [...allCats];

            if (reorderMode === "explicit" && Array.isArray(body.orderedIds) && body.orderedIds.length > 0) {
                const rank = new Map(body.orderedIds.map((id, idx) => [String(id), idx]));
                sorted.sort((a, b) => (rank.get(String(a.id)) ?? 99999) - (rank.get(String(b.id)) ?? 99999));
            } else if (reorderMode === "move_top" && ids.length > 0) {
                const sel = new Set(ids);
                sorted = [...allCats.filter((c) => sel.has(String(c.id))), ...allCats.filter((c) => !sel.has(String(c.id)))];
            } else if (reorderMode === "move_bottom" && ids.length > 0) {
                const sel = new Set(ids);
                sorted = [...allCats.filter((c) => !sel.has(String(c.id))), ...allCats.filter((c) => sel.has(String(c.id)))];
            } else if (reorderMode === "sort_az") {
                const sel = ids.length > 0 ? new Set(ids) : null;
                if (!sel) {
                    sorted.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "vi"));
                } else {
                    const picked = allCats.filter((c) => sel.has(String(c.id)))
                        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "vi"));
                    let pIdx = 0;
                    sorted = allCats.map((c) => (sel.has(String(c.id)) ? picked[pIdx++] : c));
                }
            } else if (reorderMode === "sort_by_products") {
                const activeGroups = await prisma.product.groupBy({
                    by: ["categoryId"],
                    where: { isActive: true, categoryId: { not: null } },
                    _count: true,
                }).catch(() => []);
                const activeMap = new Map(activeGroups.map((r) => [String(r.categoryId), Number(r._count) || 0]));
                sorted.sort((a, b) => {
                    const diffActive = (activeMap.get(String(b.id)) || 0) - (activeMap.get(String(a.id)) || 0);
                    if (diffActive !== 0) return diffActive;
                    return (b._count?.products || 0) - (a._count?.products || 0);
                });
            }

            await runPool(sorted, 10, async (cat, idx) => {
                if (cat.order !== idx + 1) {
                    await prisma.category.update({ where: { id: cat.id }, data: { order: idx + 1 } });
                }
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", `reorder_${reorderMode}`, { total: sorted.length });
            return res.json({ ok: true, affected: sorted.length });
        }

        if (ids.length === 0) {
            return res.status(400).json({ error: "Chưa chọn danh mục nào" });
        }
        if (ids.length > 500) {
            return res.status(400).json({ error: "Tối đa 500 danh mục mỗi thao tác" });
        }

        if (action === "activate") {
            const newlyCatIds = (await prisma.category.findMany({
                where: { id: { in: ids }, isActive: false },
                select: { id: true },
            }).catch(() => [])).map((c) => c.id);
            const r = await prisma.category.updateMany({ where: { id: { in: ids } }, data: { isActive: true } });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "activate", { count: ids.length, affected: r.count });
            if (newlyCatIds.length > 0 && _bot) {
                prisma.product.findMany({ where: { categoryId: { in: newlyCatIds }, isActive: true, unlisted: { not: true } } })
                    .then((rows) => triggerAutoSaleRestock(rows))
                    .catch(() => {});
            }
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "deactivate") {
            const r = await prisma.category.updateMany({ where: { id: { in: ids } }, data: { isActive: false } });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "deactivate", { count: ids.length, affected: r.count });
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "activate_products") {
            const newlyProdIds = (await prisma.product.findMany({
                where: { categoryId: { in: ids }, isActive: false, unlisted: { not: true } },
                select: { id: true },
            }).catch(() => [])).map((p) => p.id);
            const r = await prisma.product.updateMany({ where: { categoryId: { in: ids } }, data: { isActive: true } });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "activate_products", { categories: ids.length, affectedProducts: r.count });
            if (newlyProdIds.length > 0 && _bot) {
                prisma.product.findMany({ where: { id: { in: newlyProdIds } } })
                    .then((rows) => triggerAutoSaleRestock(rows))
                    .catch(() => {});
            }
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "deactivate_products") {
            const r = await prisma.product.updateMany({ where: { categoryId: { in: ids } }, data: { isActive: false } });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "deactivate_products", { categories: ids.length, affectedProducts: r.count });
            return res.json({ ok: true, affected: r.count });
        }

        if (action === "hide_empty") {
            const activeGroups = await prisma.product.groupBy({
                by: ["categoryId"],
                where: { isActive: true, categoryId: { in: ids } },
                _count: true,
            }).catch(() => []);
            const nonEmptySet = new Set(
                activeGroups.filter((r) => (Number(r._count) || 0) > 0 && r.categoryId).map((r) => String(r.categoryId)),
            );
            const emptyIds = ids.filter((id) => !nonEmptySet.has(id));
            let hidden = 0;
            if (emptyIds.length > 0) {
                const r = await prisma.category.updateMany({ where: { id: { in: emptyIds } }, data: { isActive: false } });
                hidden = r.count;
            }
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "hide_empty", { checked: ids.length, hidden });
            return res.json({ ok: true, affected: hidden });
        }

        if (action === "translate") {
            const mode = ["missing", "overwrite", "clear"].includes(body.mode) ? body.mode : "missing";
            const requestedTargets = Array.isArray(body.targets) && body.targets.length > 0 ? body.targets : ["en", "zh"];
            const targets = requestedTargets.filter((t) => t === "en" || t === "zh");
            if (targets.length === 0) return res.status(400).json({ error: "Ngôn ngữ đích không hợp lệ" });

            const existingMap = await getCategoryTranslations({ force: true }).catch(() => ({}));
            if (mode === "clear") {
                const patchById = {};
                let cleared = 0;
                for (const id of ids) {
                    const prev = existingMap[id];
                    if (!prev) continue;
                    const next = { ...prev };
                    let touched = false;
                    for (const lang of targets) {
                        if (next[lang]) { delete next[lang]; touched = true; }
                    }
                    if (touched) {
                        patchById[id] = Object.keys(next).length > 0 ? next : null;
                        cleared += 1;
                    }
                }
                if (cleared > 0) await setCategoryTranslationsBatch(patchById);
                invalidateCategoryCache();
                logAction("web-admin", "BULK_CATEGORIES", "translate_clear", { count: ids.length, cleared });
                return res.json({ ok: true, cleared, affected: cleared });
            }

            const rows = await prisma.category.findMany({
                where: { id: { in: ids } },
                select: { id: true, name: true, description: true },
            });
            const patchById = {};
            let translated = 0;
            let skipped = 0;
            let failed = 0;
            let firstError = "";

            await runPool(rows, 3, async (cat) => {
                const prev = existingMap[cat.id] || {};
                const hasName = Boolean(String(cat.name || "").trim());
                const hasDesc = Boolean(String(cat.description || "").trim());
                if (!hasName && !hasDesc) { skipped += 1; return; }

                const langsToRun = mode === "overwrite"
                    ? targets
                    : targets.filter((lang) => {
                        const cur = prev[lang] || {};
                        if (hasName && !String(cur.name || "").trim()) return true;
                        if (hasDesc && !String(cur.description || "").trim()) return true;
                        return false;
                    });
                if (langsToRun.length === 0) { skipped += 1; return; }

                try {
                    const fresh = await translateProductCopy({
                        name: cat.name || "",
                        description: cat.description || "",
                        note: "",
                        targets: langsToRun,
                    });
                    const merged = { ...prev };
                    for (const lang of langsToRun) {
                        if (!fresh[lang]) continue;
                        if (mode === "overwrite") {
                            merged[lang] = fresh[lang];
                        } else {
                            const cur = prev[lang] || {};
                            merged[lang] = {
                                name: String(cur.name || "").trim() || fresh[lang]?.name || "",
                                description: String(cur.description || "").trim() || fresh[lang]?.description || "",
                            };
                        }
                    }
                    patchById[cat.id] = merged;
                    translated += 1;
                } catch (err) {
                    failed += 1;
                    if (!firstError) firstError = err?.message || "Translate failed";
                }
            });

            if (Object.keys(patchById).length > 0) await setCategoryTranslationsBatch(patchById);
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", `translate_${mode}`, { count: ids.length, translated, skipped, failed });
            if (translated === 0 && failed > 0) {
                return res.status(502).json({ error: firstError || "Dịch danh mục thất bại" });
            }
            return res.json({ ok: true, translated, skipped, failed });
        }

        if (action === "translate_products") {
            const prods = await prisma.product.findMany({
                where: { categoryId: { in: ids } },
                select: { id: true, name: true, description: true, note: true },
            });
            if (prods.length === 0) {
                return res.json({ ok: true, translated: 0, skipped: 0, failed: 0 });
            }
            const existingMap = await getProductTranslations({ force: true }).catch(() => ({}));
            const patchById = {};
            let translated = 0;
            let skipped = 0;
            let failed = 0;

            await runPool(prods, 3, async (prod) => {
                const prev = existingMap[prod.id] || {};
                const hasName = Boolean(String(prod.name || "").trim());
                const hasDesc = Boolean(String(prod.description || "").trim());
                const hasNote = Boolean(String(prod.note || "").trim());
                const langsToRun = ["en", "zh"].filter((lang) => {
                    const cur = prev[lang] || {};
                    if (hasName && !String(cur.name || "").trim()) return true;
                    if (hasDesc && !String(cur.description || "").trim()) return true;
                    if (hasNote && !String(cur.note || "").trim()) return true;
                    return false;
                });
                if (langsToRun.length === 0) { skipped += 1; return; }
                try {
                    const fresh = await translateProductCopy({
                        name: prod.name || "",
                        description: prod.description || "",
                        note: prod.note || "",
                        targets: langsToRun,
                    });
                    const merged = { ...prev };
                    for (const lang of langsToRun) {
                        if (!fresh[lang]) continue;
                        const cur = prev[lang] || {};
                        merged[lang] = {
                            name: String(cur.name || "").trim() || fresh[lang]?.name || "",
                            description: String(cur.description || "").trim() || fresh[lang]?.description || "",
                            note: String(cur.note || "").trim() || fresh[lang]?.note || "",
                        };
                    }
                    patchById[prod.id] = merged;
                    translated += 1;
                } catch {
                    failed += 1;
                }
            });
            if (Object.keys(patchById).length > 0) await setProductTranslationsBatch(patchById);
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "translate_products", { categories: ids.length, translated, skipped, failed });
            return res.json({ ok: true, translated, skipped, failed });
        }

        if (action === "edit") {
            const patch = body.patch || {};
            const rows = await prisma.category.findMany({
                where: { id: { in: ids } },
                orderBy: [{ order: "asc" }, { name: "asc" }],
            });
            const parsedIcon = patch.icon?.enabled ? parseIconFields(patch.icon, "📁") : null;
            const hasOrderStart = patch.orderStart?.enabled && Number.isFinite(Number(patch.orderStart.value));
            const baseOrder = hasOrderStart ? Math.floor(Number(patch.orderStart.value)) : 1;
            let updated = 0;

            await runPool(rows, 10, async (row, idx) => {
                const data = {};
                if (parsedIcon) Object.assign(data, parsedIcon);
                if (patch.status?.enabled) data.isActive = Boolean(patch.status.isActive);
                if (hasOrderStart) data.order = baseOrder + idx;
                if (patch.description?.enabled) {
                    const dMode = patch.description.mode || "replace";
                    const txt = String(patch.description.text || "").trim();
                    if (dMode === "clear") data.description = null;
                    else if (dMode === "append") data.description = [String(row.description || "").trim(), txt].filter(Boolean).join("\n") || null;
                    else data.description = txt || null;
                }
                if (Object.keys(data).length > 0) {
                    await prisma.category.update({ where: { id: row.id }, data });
                    updated += 1;
                }
            });
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "edit", { count: ids.length, updated });
            return res.json({ ok: true, affected: updated });
        }

        if (action === "move_products") {
            const targetCategoryId = body.targetCategoryId ? String(body.targetCategoryId).trim() : null;
            const afterSourceMode = ["keep", "hide", "delete"].includes(body.afterSourceMode) ? body.afterSourceMode : "keep";
            const sourceIds = targetCategoryId ? ids.filter((id) => id !== targetCategoryId) : ids;
            if (sourceIds.length === 0) {
                return res.status(400).json({ error: "Danh mục đích trùng với danh mục nguồn duy nhất" });
            }

            const moved = await prisma.product.updateMany({
                where: { categoryId: { in: sourceIds } },
                data: { categoryId: targetCategoryId },
            });

            if (afterSourceMode === "hide") {
                await prisma.category.updateMany({ where: { id: { in: sourceIds } }, data: { isActive: false } });
            } else if (afterSourceMode === "delete") {
                const clearTrans = Object.fromEntries(sourceIds.map((id) => [id, null]));
                await setCategoryTranslationsBatch(clearTrans).catch(() => {});
                await prisma.category.deleteMany({ where: { id: { in: sourceIds } } });
            }

            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "move_products", {
                from: sourceIds.length,
                to: targetCategoryId,
                movedProducts: moved.count,
                afterSourceMode,
            });
            return res.json({ ok: true, movedProducts: moved.count, affectedCategories: sourceIds.length });
        }

        if (action === "duplicate") {
            const [rows, allCats, existingTrans] = await Promise.all([
                prisma.category.findMany({ where: { id: { in: ids } }, orderBy: { order: "asc" } }),
                prisma.category.findMany({ select: { name: true, order: true } }),
                getCategoryTranslations().catch(() => ({})),
            ]);
            const usedNames = new Set(allCats.map((c) => String(c.name || "").toLowerCase()));
            let nextOrder = allCats.reduce((max, c) => Math.max(max, Number(c.order) || 0), 0) + 1;
            const transPatch = {};
            let createdCount = 0;

            for (const src of rows) {
                let candidate = `${src.name} (Copy)`;
                let suffix = 2;
                while (usedNames.has(candidate.toLowerCase())) {
                    candidate = `${src.name} (Copy ${suffix++})`;
                }
                usedNames.add(candidate.toLowerCase());
                const clone = await prisma.category.create({
                    data: {
                        name: candidate,
                        description: src.description ?? null,
                        icon: src.icon || "📁",
                        ...(src.iconEmojiId ? { iconEmojiId: src.iconEmojiId } : {}),
                        order: nextOrder++,
                        isActive: false,
                    },
                });
                createdCount += 1;
                if (existingTrans[src.id]) transPatch[clone.id] = existingTrans[src.id];
            }
            if (Object.keys(transPatch).length > 0) await setCategoryTranslationsBatch(transPatch).catch(() => {});
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", "duplicate", { count: ids.length, created: createdCount });
            return res.json({ ok: true, affected: createdCount });
        }

        if (action === "delete") {
            const deleteMode = ["unlink", "empty_only", "hide"].includes(body.deleteMode) ? body.deleteMode : "unlink";
            const reassignTo = body.reassignCategoryId ? String(body.reassignCategoryId).trim() : null;

            if (deleteMode === "hide") {
                const r = await prisma.category.updateMany({ where: { id: { in: ids } }, data: { isActive: false } });
                invalidateCategoryCache();
                logAction("web-admin", "BULK_CATEGORIES", "delete_hide", { count: ids.length, hidden: r.count });
                return res.json({ ok: true, deleted: 0, hidden: r.count });
            }

            let deleteIds = ids.filter((id) => id !== reassignTo);
            let hideIds = [];

            if (deleteMode === "empty_only") {
                const prodCounts = await prisma.product.groupBy({
                    by: ["categoryId"],
                    where: { categoryId: { in: deleteIds } },
                    _count: true,
                }).catch(() => []);
                const nonEmpty = new Set(
                    prodCounts.filter((r) => (Number(r._count) || 0) > 0 && r.categoryId).map((r) => String(r.categoryId)),
                );
                hideIds = deleteIds.filter((id) => nonEmpty.has(id));
                deleteIds = deleteIds.filter((id) => !nonEmpty.has(id));
            }

            if (hideIds.length > 0) {
                await prisma.category.updateMany({ where: { id: { in: hideIds } }, data: { isActive: false } });
            }
            let deletedCount = 0;
            if (deleteIds.length > 0) {
                await prisma.product.updateMany({
                    where: { categoryId: { in: deleteIds } },
                    data: { categoryId: reassignTo || null },
                });
                const clearTrans = Object.fromEntries(deleteIds.map((id) => [id, null]));
                await setCategoryTranslationsBatch(clearTrans).catch(() => {});
                const delRes = await prisma.category.deleteMany({ where: { id: { in: deleteIds } } });
                deletedCount = delRes.count;
            }
            invalidateCategoryCache();
            logAction("web-admin", "BULK_CATEGORIES", `delete_${deleteMode}`, {
                count: ids.length,
                deleted: deletedCount,
                hidden: hideIds.length,
            });
            return res.json({ ok: true, deleted: deletedCount, hidden: hideIds.length });
        }

        return res.status(400).json({ error: `Thao tác danh mục hàng loạt không hợp lệ: ${action}` });
    } catch (e) {
        res.status(/Custom Emoji ID/.test(e.message) ? 400 : 500).json({ error: e.message });
    }
});

// ─── Orders ───────────────────────────────────────────────────────────────────
router.get("/orders", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 20);
        const where = {};
        const andClauses = [];
        if (req.query.status) where.status = req.query.status;
        if (req.query.search) {
            const s = req.query.search.trim();
            const sLower = s.toLowerCase();
            const userTerm = normalizeUsernameQuery(s);
            const codeTerm = normalizeOrderCodeQuery(s);
            const orderIdClauses = buildOrderIdSearchClauses(s, "id");
            const shouldLookupKeys = sLower.startsWith("sk-") || s.length >= 10;
            // Find matching users by name/username, products by name/code, and issued keys
            const [matchedUsers, matchedProducts, gptCfg, matchedKeys] = await Promise.all([
                userTerm
                    ? prisma.user.findMany({
                        where: {
                            OR: [
                                { firstName: { contains: userTerm, mode: "insensitive" } },
                                { lastName: { contains: userTerm, mode: "insensitive" } },
                                { username: { contains: userTerm, mode: "insensitive" } },
                            ],
                        },
                        select: { telegramId: true }, take: 100,
                    })
                    : [],
                prisma.product.findMany({
                    where: {
                        OR: [
                            { name: { contains: s, mode: "insensitive" } },
                            { code: { contains: s, mode: "insensitive" } },
                        ],
                    },
                    select: { id: true }, take: 50,
                }),
                getGpt2apiConfig().catch(() => null),
                shouldLookupKeys
                    ? prisma.issuedApiKey.findMany({
                        where: {
                            OR: [
                                { key: { contains: s, mode: "insensitive" } },
                                { externalId: { contains: s, mode: "insensitive" } },
                            ],
                        },
                        select: { orderId: true }, take: 50,
                    }).catch(() => [])
                    : [],
            ]);
            const matchedTids = matchedUsers.map((u) => u.telegramId);
            const matchedPids = matchedProducts.map((p) => p.id);
            const matchedKeyOrderIds = matchedKeys.map((k) => k.orderId).filter(Boolean);
            const matchedProfileIds = (gptCfg?.profiles || [])
                .filter((p) => String(p.profileName || "").toLowerCase().includes(sLower)
                    || (Array.isArray(p.models) && p.models.some((m) => String(m).toLowerCase().includes(sLower))))
                .map((p) => Number(p.profileId))
                .filter((id) => Number.isFinite(id) && id > 0);
            const orClauses = [
                { odelegramId: { contains: userTerm || s } },
                { paymentRef: { contains: s, mode: "insensitive" } },
                { deliveryContent: { contains: s, mode: "insensitive" } },
                ...(codeTerm && codeTerm !== s ? [{ paymentRef: { contains: codeTerm, mode: "insensitive" } }] : []),
                ...orderIdClauses,
            ];
            if (matchedTids.length) orClauses.push({ odelegramId: { in: matchedTids } });
            if (matchedPids.length) orClauses.push({ productId: { in: matchedPids } });
            if (matchedKeyOrderIds.length) orClauses.push({ id: { in: matchedKeyOrderIds } });
            if (matchedProfileIds.length) orClauses.push({ apikeyProfile: { in: matchedProfileIds } });
            andClauses.push({ OR: orClauses });
        }
        if (req.query.profileId !== undefined && req.query.profileId !== "") {
            const rawPid = String(req.query.profileId).trim();
            if (rawPid === "all_apikey") {
                andClauses.push({
                    OR: [
                        { deliveryRef: { in: [...API_KEY_DELIVERY_REFS] } },
                        { apikeyTokens: { not: null } },
                        { apikeyRenewKeyId: { not: null } },
                        { apikeyProfile: { not: null } },
                    ],
                });
            } else {
                const pid = Number(rawPid);
                if (Number.isFinite(pid) && pid > 0) {
                    const matchedKeys = await prisma.issuedApiKey.findMany({
                        where: { profileId: pid },
                        select: { orderId: true },
                        take: 250,
                    }).catch(() => []);
                    const keyOrderIds = matchedKeys.map((k) => k.orderId).filter(Boolean);
                    andClauses.push({
                        OR: [
                            { apikeyProfile: pid },
                            ...(keyOrderIds.length ? [{ id: { in: keyOrderIds } }] : []),
                        ],
                    });
                }
            }
        }
        if (andClauses.length) where.AND = andClauses;
        if (req.query.startDate || req.query.endDate) {
            const gte = parseVnDateBound(req.query.startDate, false);
            const lte = parseVnDateBound(req.query.endDate, true);
            if (gte || lte) {
                where.createdAt = { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
            }
        }
        const SORT_ORDERS = { createdAt: true, finalAmount: true, quantity: true };
        const sortField = SORT_ORDERS[req.query.sort] ? req.query.sort : "createdAt";
        const sortDir = req.query.order === "asc" ? "asc" : "desc";
        const [rawOrders, total] = await Promise.all([
            prisma.order.findMany({
                where,
                skip: (page - 1) * limit,
                take: limit,
                include: {
                    product: { select: { name: true, code: true, deliveryMode: true } },
                    user: { select: { firstName: true, telegramId: true, username: true } },
                },
                orderBy: { [sortField]: sortDir },
            }),
            prisma.order.count({ where }),
        ]);
        const orders = await enrichOrdersWithApiKeyMeta(rawOrders, {
            prisma,
            getGpt2apiConfigFn: getGpt2apiConfig,
            includeFullKey: false,
        });
        res.json({ orders, total });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/orders/:id", async (req, res) => {
    try {
        const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { product: true, user: true } });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn" });
        const [enriched] = await enrichOrdersWithApiKeyMeta([order], {
            prisma,
            getGpt2apiConfigFn: getGpt2apiConfig,
            includeFullKey: true,
        });
        res.json(enriched);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

function parseVnDateBound(raw, isEnd = false) {
    const str = String(raw || "").trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        const d = new Date(`${str}T${isEnd ? "23:59:59.999" : "00:00:00.000"}+07:00`);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? null : d;
}
router.post("/orders/:id/refund", async (req, res) => {
    try {
        const order = await prisma.order.findUnique({ where: { id: req.params.id } });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn" });
        if (!["PAID", "CANCELED", "DELIVERING"].includes(order.status)) {
            return res.status(400).json({ error: `Chỉ hoàn được đơn PAID/CANCELED/DELIVERING, hiện là ${order.status}` });
        }

        if (order.status === "CANCELED") {
            let hasPaymentProof = Boolean(order.walletSettledAt || order.manualPaidAt);
            if (!hasPaymentProof) {
                const [purchaseTx, settledEvent] = await Promise.all([
                    prisma.walletTransaction?.findFirst?.({
                        where: { orderId: order.id, type: "PURCHASE", status: "SUCCESS" },
                    }).catch(() => null),
                    prisma.paymentEvent?.findFirst?.({
                        where: { targetId: order.id, status: "PROCESSED" },
                    }).catch(() => null),
                ]);
                const legacyNonInvoiceRef = Boolean(
                    order.paymentRef
                    && !String(order.paymentRef).startsWith("CRYPTOPAY:INVOICE:"),
                );
                hasPaymentProof = Boolean(purchaseTx || settledEvent || legacyNonInvoiceRef);
            }
            if (!hasPaymentProof) {
                return res.status(400).json({
                    error: "Đơn đã hủy nhưng chưa có giao dịch thanh toán hợp lệ — không thể hoàn tiền.",
                });
            }
        }

        // Idempotent check: chặn refund 2 lần cho cùng 1 order (admin click trùng,
        // hoặc đơn đã tự refund OUT_OF_STOCK rồi). Bỏ qua bản hoàn đã bị thu hồi.
        const existingRefund = await prisma.walletTransaction.findFirst({
            where: {
                orderId: order.id,
                type: "REFUND",
                status: { in: ["SUCCESS", "PENDING"] },
                reversedAt: null,
            },
        });
        if (existingRefund) {
            return res.status(400).json({ error: "Đơn đã được hoàn tiền trước đó" });
        }

        const { refund } = await import("./wallet.js");
        const note = req.body.note || `Admin hoàn tiền đơn #${order.id.slice(-8).toUpperCase()}`;
        const result = await refund(String(order.odelegramId), order.finalAmount, order.id, note);
        if (!result?.success) return res.status(400).json({ error: result?.error || "Hoàn tiền thất bại" });
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "CANCELED",
                cancelReason: "Admin manual refund",
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
            },
        });
        logAction("web-admin", "MANUAL_REFUND", order.id, { amount: order.finalAmount, note });
        res.json({ ok: true, refunded: order.finalAmount, newBalance: result.newBalance });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Re-trigger delivery for stuck PAID/DELIVERING order
router.post("/orders/:id/redeliver", async (req, res) => {
    try {
        const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { product: true } });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn" });
        // Allow re-deliver for PAID / stuck DELIVERING / already DELIVERED (gửi lại)
        if (!SETTLED_ORDER_STATUSES.includes(order.status)) {
            return res.status(400).json({ error: `Chỉ giao lại được đơn PAID/DELIVERING/DELIVERED, hiện là ${order.status}` });
        }

        // Đơn đã có deliveryContent: chỉ gửi lại nội dung đã lưu, tuyệt đối không
        // claim kho hoặc gọi provider. Helper sẽ throw nếu mọi kênh Telegram đều lỗi.
        if (order.deliveryContent && String(order.deliveryContent).trim()) {
            const { resendStoredOrderDelivery } = await import("./delivery.js");
            const user = order.userId
                ? await prisma.user.findUnique({ where: { id: order.userId }, select: { language: true } }).catch(() => null)
                : null;
            const sent = await resendStoredOrderDelivery({
                telegram: _bot?.telegram || null,
                order,
                product: order.product,
                lang: user?.language || "vi",
            });
            if (order.status !== "DELIVERED") {
                await prisma.order.update({
                    where: { id: order.id },
                    data: { status: "DELIVERED", deliveryError: null },
                });
            }
            logAction("web-admin", "MANUAL_REDELIVER_RESEND", order.id, sent);
            return res.json({ ok: true, status: "DELIVERED", resent: true, ...sent });
        }

        if (String(order.deliveryRef || "").endsWith("_WIP")) {
            return res.status(409).json({
                ok: false,
                blocked: true,
                status: order.status,
                deliveryRef: order.deliveryRef,
                error: `Đơn đang bị khóa ${order.deliveryRef}${order.deliveryError ? ` — ${order.deliveryError}` : ""}. Hãy kiểm tra bên nhà cung cấp rồi bấm "Gỡ khóa WIP" trước khi Giao lại.`,
            });
        }

        // Chưa có nội dung giao → giao mới (claim kho). Đồng thời mở lại cờ retry
        // sau khi admin đã sửa chat ID hoặc thông tin người nhận.
        const nextAttemptOnRedeliver = String(order.deliveryError || "").startsWith("api_call_")
            ? (Math.max(0, Math.floor(Number(order.apiCallAttempt) || 0)) + 1)
            : undefined;
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "PAID",
                deliveryRetryBlockedAt: null,
                deliveryError: null,
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
                ...(nextAttemptOnRedeliver !== undefined ? { apiCallAttempt: nextAttemptOnRedeliver } : {}),
            },
        });
        const { deliverOrder } = await import("./delivery.js");
        const result = await deliverOrder({
            prisma,
            telegram: _bot?.telegram || null,
            order: {
                ...order,
                status: "PAID",
                ...(nextAttemptOnRedeliver !== undefined ? { apiCallAttempt: nextAttemptOnRedeliver } : {}),
            },
        });
        const updated = await prisma.order.findUnique({ where: { id: order.id } });
        logAction("web-admin", "MANUAL_REDELIVER", order.id, {
            status: updated?.status,
            blocked: Boolean(result?.blocked),
            skipped: Boolean(result?.skipped),
        });
        if (result?.blocked) {
            return res.status(409).json({
                ok: false,
                blocked: true,
                status: updated?.status || "PAID",
                deliveryRef: updated?.deliveryRef || null,
                error: updated?.deliveryError
                    || "Đơn đang có cờ WIP (có thể đã gửi sang nhà cung cấp). Hãy kiểm tra bên nhà cung cấp trước khi gỡ khóa WIP.",
            });
        }
        if (updated?.status !== "DELIVERED") {
            return res.status(409).json({
                ok: false,
                status: updated?.status || order.status,
                deliveryRef: updated?.deliveryRef || null,
                error: updated?.deliveryError || `Đơn chưa thể chuyển sang Đã giao (trạng thái hiện tại: ${updated?.status})`,
            });
        }
        res.json({ ok: true, status: updated.status });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Gỡ cờ *_WIP sau khi admin ĐÃ kiểm tra thủ công bên nhà cung cấp và xác nhận chưa cấp/chưa gia hạn
router.post("/orders/:id/clear-wip", async (req, res) => {
    try {
        const order = await prisma.order.findUnique({ where: { id: req.params.id } });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn" });
        if (order.status === "DELIVERED" || order.status === "CANCELED") {
            return res.status(400).json({ error: `Không thể gỡ khóa WIP khi đơn đang ở trạng thái ${order.status}` });
        }
        if (order.deliveryContent && String(order.deliveryContent).trim()) {
            return res.status(400).json({ error: "Đơn đã có nội dung giao hàng, hãy dùng Giao lại để gửi lại cho khách" });
        }
        if (!String(order.deliveryRef || "").endsWith("_WIP")) {
            return res.status(400).json({ error: `Đơn không ở trạng thái WIP (${order.deliveryRef || "trống"})` });
        }

        const previousRef = order.deliveryRef;
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "PAID",
                deliveryRef: null,
                deliveryRetryBlockedAt: null,
                deliveryError: null,
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
                ...(previousRef === "API_CALL_WIP"
                    ? { apiCallAttempt: Math.max(0, Math.floor(Number(order.apiCallAttempt) || 0)) + 1 }
                    : {}),
            },
        });
        if (order.apikeyRenewKeyId) {
            await prisma.issuedApiKey.updateMany({
                where: { id: order.apikeyRenewKeyId, renewWipAt: { not: null } },
                data: { renewWipAt: null },
            }).catch(() => {});
        }
        await logAction("web-admin", "CLEAR_DELIVERY_WIP", order.id, {
            previousRef,
            renewKeyId: order.apikeyRenewKeyId || null,
        });
        res.json({ ok: true, cleared: previousRef });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.put("/orders/:id/status", async (req, res) => {
    try {
        const nextStatus = String(req.body.status || "").toUpperCase();
        const order = await prisma.order.findUnique({ where: { id: req.params.id } });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn" });

        const allowed = {
            PENDING: new Set(["PAID", "CANCELED"]),
            PAID: new Set(["DELIVERED"]),
            DELIVERING: new Set(["DELIVERED"]),
        };
        if (!allowed[order.status]?.has(nextStatus)) {
            return res.status(409).json({
                error: `Không cho phép chuyển ${order.status} → ${nextStatus}. Hãy dùng Hoàn tiền hoặc Giao lại đúng nghiệp vụ.`,
            });
        }
        if (nextStatus === "PAID" && /_WIP$/.test(String(order.deliveryRef || ""))) {
            return res.status(409).json({ error: "Đơn đang có trạng thái provider WIP, phải đối soát trước khi xác nhận/giao lại" });
        }

        const data = { status: nextStatus };
        if (order.status === "PENDING" && nextStatus === "PAID") {
            data.paymentRef = order.paymentRef || `ADMIN:${Date.now()}:${order.id}`;
            data.manualPaidAt = new Date();
        }
        if (order.status === "PENDING" && nextStatus === "CANCELED") {
            data.canceledAt = new Date();
            data.cancelReason = "Admin canceled pending order";
        }
        if (nextStatus === "DELIVERED") data.manualDeliveredAt = new Date();

        const changed = await prisma.order.updateMany({
            where: { id: order.id, status: order.status },
            data,
        });
        if (!changed.count) return res.status(409).json({ error: "Đơn vừa thay đổi bởi tiến trình khác, vui lòng tải lại" });
        if (nextStatus === "CANCELED" && order.couponId) {
            const { releaseOrderCoupon } = await import("./coupon.js");
            await releaseOrderCoupon(order.id).catch((error) => console.error("release coupon after admin cancel:", error.message));
        }

        const updated = await prisma.order.findUnique({ where: { id: order.id } });
        logAction("web-admin", "UPDATE_ORDER_STATUS", order.id, { from: order.status, to: nextStatus });
        res.json(updated);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Users ────────────────────────────────────────────────────────────────────
router.get("/users", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 20);
        const search = (req.query.search || "").trim();
        const userTerm = normalizeUsernameQuery(search);
        const sort = req.query.sort || "newest";
        const where = search
            ? {
                OR: [
                    { telegramId: { contains: userTerm || search } },
                    { firstName: { contains: userTerm || search, mode: "insensitive" } },
                    { username: { contains: userTerm || search, mode: "insensitive" } },
                ],
            }
            : {};
        if (req.query.vipLevel !== undefined && req.query.vipLevel !== "") where.vipLevel = Number(req.query.vipLevel);
        if (req.query.blocked === "true") where.isBlocked = true;
        else if (req.query.blocked === "false") where.isBlocked = false;
        const orderBy = sort === "spent" ? [{ totalSpent: "desc" }] : [{ createdAt: "desc" }];
        const [usersRaw, total] = await Promise.all([
            prisma.user.findMany({ where, skip: sort !== "balance" ? (page - 1) * limit : 0, take: sort !== "balance" ? limit : undefined, include: { wallet: { select: { balance: true } }, _count: { select: { orders: true } } }, orderBy }),
            prisma.user.count({ where }),
        ]);
        let users = usersRaw;
        if (sort === "balance") {
            users = usersRaw.sort((a, b) => (b.wallet?.balance || 0) - (a.wallet?.balance || 0))
                .slice((page - 1) * limit, page * limit);
        }
        res.json({
            users: users.map((user) => ({
                ...user,
                orderNotificationMode: getOrderNotificationMode(user.notifyMutedUntil),
            })),
            total,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/users/:id/wallet", async (req, res) => {
    try {
        const { amount, note } = req.body;
        const amt = Math.round(Number(amount));
        if (!amt || !Number.isFinite(amt)) return res.status(400).json({ error: "Số tiền không hợp lệ" });
        const user = await prisma.user.findUnique({ where: { id: req.params.id } });
        if (!user) return res.status(404).json({ error: "User not found" });

        const desc = note || "Admin điều chỉnh";
        const result = amt > 0
            ? await adminAddBalance(user.telegramId, amt, "web-admin", desc)
            : await adminDeductBalance(user.telegramId, Math.abs(amt), "web-admin", desc);
        if (!result?.success) {
            return res.status(400).json({ error: result?.error || "Điều chỉnh số dư thất bại" });
        }
        const balanceAfter = result.newBalance;
        const balanceBefore = balanceAfter - amt;
        logAction("web-admin", "ADJUST_WALLET", req.params.id, { amount: amt, note });

        // Notify user via Telegram
        if (_bot && user.telegramId) {
            const sign = amt > 0 ? "+" : "-";
            const emoji = amt > 0 ? "✅" : "⚠️";
            const action = amt > 0 ? "Cộng tiền" : "Trừ tiền";
            const msg = `${emoji} <b>${action} số dư ví</b>\n\n` +
                `💰 Số tiền: <b>${sign}${Math.abs(amt).toLocaleString("vi-VN")}đ</b>\n` +
                `💳 Số dư mới: <b>${balanceAfter.toLocaleString("vi-VN")}đ</b>` +
                (note ? `\n📝 Lý do: ${escapeHtml(String(note))}` : "");
            _bot.telegram.sendMessage(user.telegramId, msg, { parse_mode: "HTML" }).catch(() => {});
        }

        res.json({ ok: true, balanceBefore, balanceAfter });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/users/:id/block", async (req, res) => {
    try {
        const user = await prisma.user.update({ where: { id: req.params.id }, data: { isBlocked: true, isBanned: true } });
        logAction("web-admin", "BLOCK_USER", req.params.id);
        res.json(user);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/users/:id/unblock", async (req, res) => {
    try {
        const user = await prisma.user.update({ where: { id: req.params.id }, data: { isBlocked: false, isBanned: false } });
        logAction("web-admin", "UNBLOCK_USER", req.params.id);
        res.json(user);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/users/:id/order-notifications", async (req, res) => {
    try {
        const mode = String(req.body?.mode || "");
        const notifyMutedUntil = getOrderNotificationMutedUntil(mode);
        const user = await prisma.user.update({
            where: { id: req.params.id },
            data: { notifyMutedUntil },
        });
        logAction("web-admin", "UPDATE_ORDER_NOTIFICATIONS", req.params.id, {
            mode,
            telegramId: user.telegramId,
        });
        res.json({
            ...user,
            orderNotificationMode: getOrderNotificationMode(user.notifyMutedUntil),
        });
    } catch (e) {
        const status = /không hợp lệ/.test(e.message) ? 400 : 500;
        res.status(status).json({ error: e.message });
    }
});

router.get("/users/:id/orders", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(50, Number(req.query.limit) || 20);
        const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, telegramId: true } });
        if (!user) return res.status(404).json({ error: "User not found" });
        // Orders may be linked by userId (newer) or odelegramId (older)
        const where = { OR: [{ userId: req.params.id }, { odelegramId: user.telegramId }] };
        const [orders, total] = await Promise.all([
            prisma.order.findMany({ where, skip: (page - 1) * limit, take: limit, include: { product: { select: { name: true } } }, orderBy: { createdAt: "desc" } }),
            prisma.order.count({ where }),
        ]);
        res.json({ orders, total });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/users/:id/logs", async (req, res) => {
    try {
        const result = await buildUserDetailedLogs(prisma, req.params.id, {
            category: req.query.category || "all",
            level: req.query.level || "all",
            search: req.query.search || "",
            startDate: req.query.startDate || "",
            endDate: req.query.endDate || "",
            page: req.query.page || 1,
            limit: req.query.limit || 50,
            includePm2: req.query.includePm2 !== "false",
        });
        if (!result) return res.status(404).json({ error: "Không tìm thấy người dùng" });
        res.json({
            ...result,
            user: {
                ...result.user,
                orderNotificationMode: getOrderNotificationMode(result.user.notifyMutedUntil),
            },
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.delete("/users/:id/bot-logs", async (req, res) => {
    try {
        let user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, telegramId: true } });
        if (!user) {
            user = await prisma.user.findUnique({ where: { telegramId: String(req.params.id) }, select: { id: true, telegramId: true } });
        }
        if (!user) return res.status(404).json({ error: "Không tìm thấy người dùng" });
        const deleted = prisma.userLog?.deleteMany
            ? await prisma.userLog.deleteMany({ where: { telegramId: String(user.telegramId) } })
            : { count: 0 };
        logAction("web-admin", "CLEAR_USER_BOT_LOGS", user.id, { telegramId: user.telegramId, deleted: deleted?.count ?? 0 });
        res.json({ ok: true, deleted: deleted?.count ?? 0 });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ─── Transactions ─────────────────────────────────────────────────────────────
router.get("/transactions", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 20);
        const type = req.query.type;
        const search = req.query.search || "";
        const where = {};
        if (type) where.type = { in: type.split(",") };
        if (search) {
            const s = search.trim();
            const userTerm = normalizeUsernameQuery(s);
            const codeTerm = normalizeOrderCodeQuery(s);
            const matchedUsers = userTerm
                ? await prisma.user.findMany({
                    where: {
                        OR: [
                            { firstName: { contains: userTerm, mode: "insensitive" } },
                            { username: { contains: userTerm, mode: "insensitive" } },
                        ],
                    },
                    select: { telegramId: true }, take: 100,
                }).catch(() => [])
                : [];
            const matchedTids = matchedUsers.map((u) => String(u.telegramId)).filter(Boolean);
            const walletOr = [{ odelegramId: { contains: userTerm || s } }];
            if (matchedTids.length) walletOr.push({ odelegramId: { in: matchedTids } });
            const matchedWallets = await prisma.wallet.findMany({
                where: { OR: walletOr },
                select: { id: true }, take: 150,
            });
            const walletIds = matchedWallets.map((w) => w.id);
            const orClauses = [
                { description: { contains: s, mode: "insensitive" } },
                { paymentRef: { contains: s, mode: "insensitive" } },
                ...(codeTerm && codeTerm !== s ? [
                    { description: { contains: codeTerm, mode: "insensitive" } },
                    { paymentRef: { contains: codeTerm, mode: "insensitive" } },
                ] : []),
                ...buildOrderIdSearchClauses(s, "orderId"),
                ...buildOrderIdSearchClauses(s, "id"),
            ];
            if (walletIds.length) orClauses.push({ walletId: { in: walletIds } });
            where.OR = orClauses;
        }
        if (req.query.startDate || req.query.endDate) {
            const gte = parseVnDateBound(req.query.startDate, false);
            const lte = parseVnDateBound(req.query.endDate, true);
            if (gte || lte) {
                where.createdAt = { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
            }
        }
        const SORT_TX = { createdAt: true, amount: true };
        const sortField = SORT_TX[req.query.sort] ? req.query.sort : "createdAt";
        const sortDir = req.query.order === "asc" ? "asc" : "desc";
        const [transactions, total] = await Promise.all([
            prisma.walletTransaction.findMany({ where, skip: (page - 1) * limit, take: limit, include: { wallet: true }, orderBy: { [sortField]: sortDir } }),
            prisma.walletTransaction.count({ where }),
        ]);
        const telegramIds = [...new Set(transactions.map((tx) => tx.wallet?.odelegramId).filter(Boolean))];
        const refundIds = transactions.filter((tx) => tx.type === "REFUND").map((tx) => tx.id);
        const refundOrderIds = [...new Set(transactions.filter((tx) => tx.type === "REFUND" && tx.orderId).map((tx) => tx.orderId))];
        const [users, reversals, orderRefunds] = await Promise.all([
            telegramIds.length
                ? prisma.user.findMany({ where: { telegramId: { in: telegramIds } }, select: { firstName: true, username: true, telegramId: true } })
                : [],
            refundIds.length
                ? prisma.walletTransaction.findMany({ where: { reversalOfId: { in: refundIds }, type: "REFUND_REVERSAL", status: "SUCCESS" } })
                : [],
            refundOrderIds.length
                ? prisma.walletTransaction.findMany({ where: { orderId: { in: refundOrderIds }, type: "REFUND", status: "SUCCESS" }, orderBy: { createdAt: "asc" } })
                : [],
        ]);
        const userMap = new Map(users.map((user) => [String(user.telegramId), user]));
        const reversalMap = new Map(reversals.map((tx) => [String(tx.reversalOfId), tx]));
        const firstRefundByOrder = new Map();
        const refundCountByOrder = new Map();
        for (const refundTx of orderRefunds) {
            const key = String(refundTx.orderId);
            if (!firstRefundByOrder.has(key)) firstRefundByOrder.set(key, refundTx.id);
            refundCountByOrder.set(key, (refundCountByOrder.get(key) || 0) + 1);
        }
        const normalized = transactions.map((tx) => {
            const reversal = reversalMap.get(String(tx.id));
            const orderKey = tx.orderId ? String(tx.orderId) : null;
            return {
                ...tx,
                user: userMap.get(String(tx.wallet?.odelegramId)) || (tx.wallet?.odelegramId ? { telegramId: tx.wallet.odelegramId } : null),
                reversedAt: tx.reversedAt || reversal?.createdAt || null,
                reversalTransactionId: tx.reversalTransactionId || reversal?.id || null,
                isDuplicateRefund: tx.type === "REFUND" && orderKey
                    ? firstRefundByOrder.get(orderKey) !== tx.id
                    : false,
                refundCountForOrder: orderKey ? (refundCountByOrder.get(orderKey) || 0) : 0,
            };
        });
        res.json({ transactions: normalized, total });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/transactions/:id/reverse-refund", async (req, res) => {
    try {
        const result = await reverseRefundTransaction(req.params.id, "web-admin");
        if (!result.success) {
            const status = result.code === "NOT_FOUND" ? 404 : 400;
            return res.status(status).json({ error: result.error, code: result.code });
        }
        await logAction("web-admin", "REVERSE_REFUND", req.params.id, {
            reversalTransactionId: result.transaction?.id || null,
            amount: Math.abs(result.transaction?.amount || 0),
            alreadyProcessed: !!result.alreadyProcessed,
        });
        res.json({
            ok: true,
            alreadyProcessed: !!result.alreadyProcessed,
            newBalance: result.newBalance,
            transaction: result.transaction || null,
        });
    } catch (e) {
        console.error("[reverse-refund]", e);
        res.status(500).json({ error: "Thu hồi khoản hoàn thất bại. Vui lòng thử lại." });
    }
});

// ─── Coupons ─────────────────────────────────────────────────────────────────
function parseVipOnlyInput(vipOnly) {
    if (vipOnly === true) return 1;
    if (vipOnly === false || vipOnly == null || vipOnly === "") return 0;
    const n = Math.floor(Number(vipOnly));
    return Number.isFinite(n) && n >= 0 ? Math.min(4, n) : 0;
}

router.get("/coupons", async (req, res) => {
    try {
        const rows = await prisma.coupon.findMany({ orderBy: { createdAt: "desc" } });
        res.json({ coupons: rows.map(normalizeCouponRecord) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/coupons", async (req, res) => {
    try {
        const { code, discountType, discount, discountValue, maxDiscount, minOrder, maxUses, expiresAt, vipOnly, isActive } = req.body;
        const cleanCode = String(code || "").trim().toUpperCase();
        if (!cleanCode) return res.status(400).json({ error: "Mã coupon không được để trống" });
        const rawVal = Number(discount ?? discountValue);
        if (!Number.isFinite(rawVal) || rawVal <= 0) {
            return res.status(400).json({ error: "Giá trị giảm giá phải lớn hơn 0" });
        }
        const safeType = discountType === "FIXED" ? "FIXED" : "PERCENT";
        if (safeType === "PERCENT" && rawVal > 100) {
            return res.status(400).json({ error: "Mức giảm % không được vượt quá 100%" });
        }
        const coupon = await prisma.coupon.create({
            data: {
                code: cleanCode,
                discountType: safeType,
                discount: rawVal,
                discountValue: rawVal,
                maxDiscount: maxDiscount ? Number(maxDiscount) : null,
                minOrder: minOrder ? Number(minOrder) : 0,
                maxUses: maxUses ? Number(maxUses) : null,
                expiresAt: expiresAt ? new Date(expiresAt) : null,
                vipOnly: parseVipOnlyInput(vipOnly),
                isActive: isActive === undefined ? true : Boolean(isActive),
            },
        });
        res.json(normalizeCouponRecord(coupon));
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/coupons/:id", async (req, res) => {
    try {
        const { discountType, discount, discountValue, maxDiscount, minOrder, maxUses, expiresAt, vipOnly, isActive } = req.body;
        const rawVal = Number(discount ?? discountValue);
        if (!Number.isFinite(rawVal) || rawVal <= 0) {
            return res.status(400).json({ error: "Giá trị giảm giá phải lớn hơn 0" });
        }
        const safeType = discountType === "FIXED" ? "FIXED" : "PERCENT";
        if (safeType === "PERCENT" && rawVal > 100) {
            return res.status(400).json({ error: "Mức giảm % không được vượt quá 100%" });
        }
        const coupon = await prisma.coupon.update({
            where: { id: req.params.id },
            data: {
                discountType: safeType,
                discount: rawVal,
                discountValue: rawVal,
                ...(maxDiscount !== undefined ? { maxDiscount: maxDiscount ? Number(maxDiscount) : null } : {}),
                ...(minOrder !== undefined ? { minOrder: minOrder ? Number(minOrder) : 0 } : {}),
                maxUses: maxUses ? Number(maxUses) : null,
                expiresAt: expiresAt ? new Date(expiresAt) : null,
                vipOnly: parseVipOnlyInput(vipOnly),
                ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
            },
        });
        res.json(normalizeCouponRecord(coupon));
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/coupons/:id", async (req, res) => {
    try {
        await prisma.coupon.delete({ where: { id: req.params.id } });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Giftcodes ───────────────────────────────────────────────────────────────
router.get("/giftcodes", async (req, res) => {
    try {
        const limit = Math.min(200, Number(req.query.limit) || 50);
        const giftcodes = await listGiftCodes(limit);
        res.json({ giftcodes });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/giftcodes/:code/redemptions", async (req, res) => {
    try {
        const limit = Math.min(200, Number(req.query.limit) || 50);
        const { giftCode, redemptions } = await getGiftCodeRedemptions(req.params.code, limit);
        if (!giftCode) return res.status(404).json({ error: "Không tìm thấy mã" });
        res.json({ giftCode, redemptions });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/giftcodes", async (req, res) => {
    try {
        const { code, rewardType, amount, quotaMinM, quotaMaxM, keyRpm, keyValidDays, maxUses, perUserLimit, vipOnly, expiresAt, note, count } = req.body;
        const config = {
            rewardType, amount, quotaMinM, quotaMaxM, keyRpm, keyValidDays,
            maxUses, perUserLimit, vipOnly, expiresAt, note, createdBy: "web-admin",
        };

        // count > 1 → sinh loạt mã ngẫu nhiên, `code` khi đó là PREFIX (mỗi mã phải khác nhau).
        const batchSize = Number(count) || 1;
        if (batchSize > 1) {
            const created = await createGiftCodeBatch(batchSize, { ...config, prefix: code || "GIFT" });
            await logAction("web-admin", "ADD_GIFTCODE", `BATCH:${code || "GIFT"}`, { count: created.length, rewardType, amount });
            return res.json({ giftcodes: created, count: created.length });
        }

        const giftcode = await createGiftCode({ ...config, code });
        await logAction("web-admin", "ADD_GIFTCODE", giftcode.code, {
            rewardType: giftcode.rewardType, amount: giftcode.amount, maxUses: giftcode.maxUses,
        });
        res.json(giftcode);
    } catch (e) { res.status(400).json({ error: e.message }); }
});

router.put("/giftcodes/:code", async (req, res) => {
    try {
        const giftcode = await updateGiftCode(req.params.code, req.body || {});
        await logAction("web-admin", "EDIT_GIFTCODE", giftcode.code, {
            rewardType: giftcode.rewardType,
            quotaMinM: giftcode.quotaMinM, quotaMaxM: giftcode.quotaMaxM,
            keyRpm: giftcode.keyRpm, amount: giftcode.amount,
            maxUses: giftcode.maxUses, perUserLimit: giftcode.perUserLimit,
        });
        res.json(giftcode);
    } catch (e) {
        res.status(/Không tìm thấy/.test(e.message) ? 404 : 400).json({ error: e.message });
    }
});

router.post("/giftcodes/:code/toggle", async (req, res) => {
    try {
        const giftcode = await toggleGiftCode(req.params.code);
        if (!giftcode) return res.status(404).json({ error: "Không tìm thấy mã" });
        await logAction("web-admin", "TOGGLE_GIFTCODE", giftcode.code, { isActive: giftcode.isActive });
        res.json(giftcode);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/giftcodes/:code", async (req, res) => {
    try {
        const giftcode = await deleteGiftCode(req.params.code);
        if (!giftcode) return res.status(404).json({ error: "Không tìm thấy mã" });
        await logAction("web-admin", "DELETE_GIFTCODE", giftcode.code, { amount: giftcode.amount, usedCount: giftcode.usedCount });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── GPT2API / Cửa hàng API key ────────────────────────────────────────────────
// Cấu hình kết nối tới GPT2API (xpiki) — nguồn tạo key sk-* bán cho khách.
// GPT2API_ADMIN_TOKEN là token adm_* tạo key trên tài khoản shop → GET chỉ trả
// phần đuôi che, PUT gửi rỗng = "giữ nguyên". Trước đây chỉ có ở admin cũ
// (GET/PUT /api/admin/gpt2api-config, auth ?secret=), giờ chuyển hẳn sang đây.
const GPT2API_CONFIG_KEYS = [
    "GPT2API_BASE", "GPT2API_ADMIN_TOKEN", "GPT2API_USER_ID", "GPT2API_ENDPOINT",
    "GPT2API_MODELS", "GPT2API_FALLBACK_GROUPS", "GPT2API_DOC_URL", "GPT2API_USAGE_URL",
    "GPT2API_KEY_RPM", "GPT2API_KEY_TPM", "GPT2API_KEY_VALID_DAYS",
    "GPT2API_USD_PER_MTOKEN", "GPT2API_BUY_PRESETS_M", "GPT2API_ENABLED",
    // Tab "Giá & giới hạn" — trước là ENV-only, restart mới có hiệu lực.
    "GPT2API_RPM_INCLUDED", "GPT2API_RPM_SURCHARGE_PCT", "GPT2API_DAY_SURCHARGE_PCT",
    "GPT2API_NO_EXPIRY_MULT", "GPT2API_MAX_BUY_M", "GPT2API_RPM_PRESETS", "GPT2API_DAYS_PRESETS",
    "GPT2API_FREE_MIN_M", "GPT2API_FREE_MAX_M", "GPT2API_FREE_ALPHA",
    "GPT2API_QUOTA_REF_PRICE", "GPT2API_ALLOWED_MODELS_MODE",
    // Nhiều "server" trên cùng kết nối — JSON mảng, xử lý riêng ở PUT.
    "GPT2API_PROFILES",
    // Nguồn nào cấp key trên server nào (rỗng = server đầu tiên đang bật).
    ...KEY_SOURCE_NAMES.map(sourceSettingKey),
];

function maskGpt2apiToken(tok) {
    return tok ? `${tok.slice(0, 8)}…${tok.slice(-4)}` : "";
}

router.get("/gpt2api/config", async (req, res) => {
    try {
        const rows = await prisma.setting.findMany({ where: { key: { in: GPT2API_CONFIG_KEYS } } });
        const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        const rawToken = map.GPT2API_ADMIN_TOKEN || process.env.GPT2API_ADMIN_TOKEN || "";
        // getConfig() phản ánh trạng thái thật (merge cả ENV) — UI cần biết đã đủ
        // điều kiện gọi API chưa, và endpoint suy ra khi admin để trống.
        const cfg = await getGpt2apiConfig();
        res.json({
            config: { ...map, GPT2API_ADMIN_TOKEN: maskGpt2apiToken(rawToken) },
            tokenConfigured: Boolean(rawToken),
            configured: cfg.configured,
            enabled: cfg.enabled,
            derivedEndpoint: cfg.endpoint,
            // Giá trị HIỆU LỰC (merge DB > ENV > mặc định) — UI đổ vào ô khi Setting
            // để trống, và dùng cho "xem trước giá". Đây là những gì đang thật sự
            // áp dụng, không phải chỉ nội dung bảng Setting.
            effective: {
                // Kết nối
                base: cfg.base,
                userId: cfg.userId,
                endpoint: cfg.endpoint,
                models: cfg.models,
                fallbackGroups: cfg.fallbackGroups,
                docUrl: cfg.docUrl,
                usageUrl: cfg.usageUrl,
                // Giá & giới hạn
                usdPerMtoken: cfg.usdPerMtoken,
                buyPresetsM: cfg.buyPresetsM,
                keyRpm: cfg.rpm, keyTpm: cfg.tpm, keyValidDays: cfg.validDays,
                rpmIncluded: cfg.rpmIncluded,
                rpmSurchargePct: cfg.rpmSurchargePct,
                daySurchargePct: cfg.daySurchargePct,
                noExpiryMult: cfg.noExpiryMult,
                maxBuyM: Math.round(cfg.maxBuyTokens / 1e6),
                rpmPresets: cfg.rpmPresets,
                daysPresets: cfg.daysPresets,
                freeMinM: cfg.freeMinM, freeMaxM: cfg.freeMaxM, freeAlpha: cfg.freeAlpha,
                quotaRefPrice: cfg.quotaRefPrice,
                allowedModelsMode: cfg.allowedModelsMode,
            },
            // Các "server" — cùng kết nối, khác nhóm fallback + bộ giá. `profiles`
            // là bản THÔ để form sửa (ô trống = kế thừa), `effectiveProfiles` là
            // giá trị đang thật sự áp dụng để hiện xem trước.
            profiles: normalizeProfiles(map.GPT2API_PROFILES).map((p) => ({
                ...p,
                adminToken: p.adminToken ? maskGpt2apiToken(p.adminToken) : undefined,
            })),
            effectiveProfiles: (cfg.profiles || []).map((p) => ({
                id: p.profileId,
                name: p.profileName,
                note: p.profileNote,
                enabled: p.profileEnabled,
                fallbackGroups: p.fallbackGroups,
                usdPerMtoken: p.usdPerMtoken,
                rpm: p.rpm,
                validDays: p.validDays,
                maxBuyM: Math.round((p.maxBuyTokens || 0) / 1e6),
                quotaRefPrice: p.quotaRefPrice,
                base: p.base || null,
                userId: p.userId || null,
                endpoint: p.endpoint || null,
                hasAdminToken: Boolean(p.adminToken),
            })),
            maxProfiles: MAX_PROFILES,
            // Nguồn → server ĐANG THẬT SỰ áp dụng (đã bỏ id trỏ tới server đã
            // xoá). UI đổ vào dropdown; null = "server đầu tiên đang bật".
            sourceProfiles: Object.fromEntries(
                KEY_SOURCE_NAMES.map((s) => [s, resolveSourceProfileId(cfg.sourceProfiles, s, cfg.profiles || [])]),
            ),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/gpt2api/config", async (req, res) => {
    try {
        let existingMap = null;
        if (req.body?.GPT2API_PROFILES) {
            const row = await prisma.setting.findUnique({ where: { key: "GPT2API_PROFILES" } }).catch(() => null);
            const prev = parseProfiles(row?.value);
            existingMap = new Map(prev.map((p) => [Number(p.id), p]));
        }

        const updates = Object.entries(req.body || {})
            .filter(([k, v]) => GPT2API_CONFIG_KEYS.includes(k) && v !== undefined && v !== null)
            // Token rỗng = "giữ nguyên": GET trả bản che nên submit lại form sẽ vô
            // tình ghi đè token thật bằng chuỗi rỗng.
            .filter(([k, v]) => !(k === "GPT2API_ADMIN_TOKEN" && String(v).trim() === ""))
            // Profile tới dưới dạng MẢNG (không phải chuỗi) — String(mảng) sẽ ra
            // "[object Object]" và phá sạch cấu hình. Chuẩn hoá + serialize ở đây,
            // đồng thời chặn knob rác trước khi ghi.
            .map(([k, v]) => {
                if (k === "GPT2API_PROFILES") {
                    const profiles = Array.isArray(v) ? v.map((p) => {
                        const old = existingMap?.get(Number(p.id));
                        let token = p.adminToken;
                        if (token && (token.includes("…") || token.startsWith("***"))) {
                            token = old?.adminToken;
                        } else if (!token && old?.adminToken && p.adminToken === undefined) {
                            token = old.adminToken;
                        }
                        return { ...p, adminToken: token };
                    }) : v;
                    return [k, serializeProfiles(profiles)];
                }
                return [k, String(v).trim()];
            });
        if (!updates.length) return res.json({ ok: true, updated: 0 });

        await Promise.all(updates.map(([k, v]) =>
            prisma.setting.upsert({ where: { key: k }, update: { value: v }, create: { key: k, value: v } })
        ));
        invalidateGpt2apiConfig();
        // Đổi base/token/fallback → danh sách model-group cache cũng phải làm mới.
        invalidateGpt2apiGroups();
        await logAction("web-admin", "UPDATE_GPT2API_CONFIG", "settings", { keys: updates.map(([k]) => k) });
        res.json({ ok: true, updated: updates.length });
    } catch (e) { res.status(400).json({ error: e.message }); }
});

// Kiểm tra token + base còn sống: gọi model-groups (endpoint duy nhất an toàn,
// không tạo gì). Trả số group để admin yên tâm fallback_allowed_groups có dữ liệu.
router.post("/gpt2api/test", async (req, res) => {
    try {
        const cfg = await getGpt2apiConfig();
        if (!cfg.configured) return res.status(400).json({ ok: false, error: "Chưa đủ cấu hình (cần Base URL, Admin token, User ID)" });
        const r = await listModelGroups({ force: true });
        if (!r.ok) return res.json({ ok: false, error: r.message || `Lỗi ${r.code}`, code: r.code });
        res.json({ ok: true, groupCount: r.groups.length, groups: r.groups });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get("/gpt2api/model-groups", async (req, res) => {
    try {
        const r = await listModelGroups({ force: req.query.force === "1" });
        if (!r.ok) return res.json({ ok: false, error: r.message || `Lỗi ${r.code}`, groups: [] });
        res.json({ ok: true, groups: r.groups });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Xem trước giá 1 key với cấu hình HIỆN TẠI (đã lưu). Không tạo gì.
router.post("/gpt2api/price-preview", async (req, res) => {
    try {
        const tokens = Math.max(0, Number(req.body?.tokens) || 0);
        const rpm = Math.max(0, Number(req.body?.rpm) || 0);
        const validDays = Math.max(0, Number(req.body?.validDays) || 0);
        // Mỗi server có bộ knob giá riêng — preview phải dùng đúng server được chọn,
        // không thì admin xem một giá còn bot tính một giá khác.
        const pid = req.body?.profileId;
        const cfg = (pid !== undefined && pid !== null && pid !== "" ? await getProfileConfig(Number(pid)).catch(() => null) : null)
            || await getGpt2apiConfig();
        const factors = keyPriceFactors({ rpm, validDays }, cfg);
        res.json({
            priceUsd: priceUsdForKey({ tokens, rpm, validDays }, cfg.usdPerMtoken, cfg),
            baseUsd: priceUsdForTokens(tokens, cfg.usdPerMtoken),
            rpmPct: factors.rpmPct,
            daysPct: factors.daysPct,
            usdPerMtoken: cfg.usdPerMtoken,
            overMax: tokens > cfg.maxBuyTokens,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bảng xác suất quota quà tặng cho một miền — cập nhật live khi admin đổi min/max/alpha.
router.get("/gpt2api/quota-preview", async (req, res) => {
    try {
        const cfg = await getGpt2apiConfig();
        const minM = Math.max(1, Math.floor(Number(req.query.minM) || cfg.freeMinM));
        const maxM = Math.max(minM, Math.floor(Number(req.query.maxM) || cfg.freeMaxM));
        const alpha = Number(req.query.alpha) >= 0 ? Number(req.query.alpha) : cfg.freeAlpha;
        const table = buildFreeQuotaTable({ minM, maxM, alpha });
        const span = maxM - minM;
        const bands = span <= 0
            ? [[minM, maxM]]
            : (() => {
                const q = span / 4;
                const c = [minM, Math.round(minM + q), Math.round(minM + 2 * q), Math.round(minM + 3 * q), maxM];
                return [[c[0], c[1]], [c[1] + 1, c[2]], [c[2] + 1, c[3]], [c[3] + 1, c[4]]].filter(([a, b]) => b >= a);
            })();
        const avgM = table.reduce((s, r) => s + r.m * r.probability, 0);
        res.json({
            minM, maxM, alpha,
            avgM: Math.round(avgM * 10) / 10,
            bands: freeQuotaBandProbabilities(table, bands),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Key API đã cấp cho khách (IssuedApiKey) ──────────────────────────────────
// Chỉ xem — GPT2API không cho liệt kê/vô hiệu/xoá key, nên "ẩn" chỉ giấu khỏi
// /mykey chứ không thu hồi được. Key nguyên văn chỉ trả ở endpoint chi tiết.
//
// Suy ra từ `KeySource` thay vì liệt kê tay: danh sách cũ thiếu REFERRAL, nên bảng
// admin có badge "Mời bạn" mà dropdown lọc không có mục đó — lọc không ra. Thêm
// nguồn mới vào KeySource giờ tự động có mặt ở đây.
const ISSUED_KEY_SOURCES = Object.values(KeySource);

function maskIssuedKey(key) {
    const s = String(key || "");
    return s.length <= 14 ? s : `${s.slice(0, 10)}…${s.slice(-4)}`;
}

// Đặt TRƯỚC "/issued-keys/:id" — nếu không "stats" bị bắt làm :id.
router.get("/issued-keys/stats", async (req, res) => {
    try {
        const all = await prisma.issuedApiKey.findMany({
            select: {
                quotaTokens: true, source: true, priceUsd: true, orderId: true,
                externalId: true, profileId: true, expiresAt: true, renewCount: true,
            },
        });
        // Hardcode danh sách nguồn: thêm nguồn mới vào KeySource mà quên thêm ở đây
        // thì key nguồn đó bị `bySource[k.source] != null` lọc bỏ — vẫn cộng vào
        // totalQuota nhưng biến mất khỏi bảng phân bố, không log không lỗi.
        const bySource = { GIFTCODE: 0, PURCHASE: 0, ADMIN: 0, REFERRAL: 0, SELLER: 0 };
        let totalQuota = 0;
        for (const k of all) {
            totalQuota += Number(k.quotaTokens) || 0;
            if (bySource[k.source] != null) bySource[k.source] += 1;
        }
        // Doanh thu USD: priceUsd trên key (đơn mua có), fallback order.displayFinalUsd.
        const needOrder = [...new Set(all.filter((k) => k.priceUsd == null && k.orderId).map((k) => k.orderId))];
        let orderUsd = {};
        if (needOrder.length) {
            const orders = await prisma.order.findMany({ where: { id: { in: needOrder } }, select: { id: true, displayFinalUsd: true } });
            orderUsd = Object.fromEntries(orders.map((o) => [o.id, Number(o.displayFinalUsd) || 0]));
        }
        let revenueUsd = 0;
        for (const k of all) {
            if (k.priceUsd != null) revenueUsd += Number(k.priceUsd) || 0;
            else if (k.orderId) revenueUsd += orderUsd[k.orderId] || 0;
        }

        // Sức khoẻ đội key ngay lúc này. Đây là con số admin cần để biết hôm nay
        // có bao nhiêu khách đang cần mời gia hạn.
        const statuses = await listAllProfilesKeyStatusesCached().catch(() => ({ ok: false, byId: new Map() }));
        const now = Date.now();
        const byStatus = { active: 0, low: 0, exhausted: 0, expired: 0, disabled: 0, missing: 0 };
        let renewedKeys = 0;
        let renewTotal = 0;
        for (const k of all) {
            byStatus[liveKeyView(k, lookupKeyStatus(statuses, k), now, 0).status] += 1;
            const n = Number(k.renewCount) || 0;
            if (n > 0) { renewedKeys += 1; renewTotal += n; }
        }

        res.json({
            total: all.length, totalQuota, revenueUsd: Math.round(revenueUsd * 100) / 100, bySource,
            byStatus, liveOk: statuses?.ok === true,
            renewedKeys, renewTotal,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Trạng thái SỐNG của một key, ghép từ số liệu provider. `st` null = provider
 * không còn key đó (đã bị xoá bên kia) — khác hẳn "key hết quota".
 */
function liveKeyView(k, st, now, quotaRefPrice) {
    if (!st) {
        const expMs = k.expiresAt ? new Date(k.expiresAt).getTime() : null;
        const expired = expMs !== null && expMs <= now;
        return {
            live: false,
            status: "missing",
            life: { stage: expired ? 3 : 0, dead: expired, expired, exhausted: false, usedPct: 0, unlimitedQuota: true, daysLeft: null },
        };
    }
    const life = keyLifecycle({ ...st, expiresAt: st.expiresAt ?? k.expiresAt ?? null }, now);
    return {
        live: true,
        status: classifyKeyStatus(life, { enabled: st.enabled }),
        life,
        quotaLimitLive: st.quotaLimit,
        quotaUsedLive: st.quotaUsed,
        quotaTokensLive: st.quotaLimit > 0 ? toDisplayTokens(st.quotaLimit, quotaRefPrice) : 0,
        usedTokensLive: st.quotaLimit > 0 ? toDisplayTokens(st.quotaUsed, quotaRefPrice) : 0,
        usedPct: Math.round(life.usedPct),
        unlimitedQuota: life.unlimitedQuota,
        daysLeft: life.daysLeft === null ? null : Math.ceil(life.daysLeft),
        enabled: st.enabled,
        providerName: st.name || "",
        rpmLive: st.rpm, tpmLive: st.tpm,
        effectiveRpm: st.effectiveRpm, effectiveTpm: st.effectiveTpm,
        lastUsedAt: st.lastUsedAt || null,
        lastUsedIp: st.lastUsedIp || "",
        lockReason: st.lockReason || "",
        expiresAtLive: st.expiresAt || null,
    };
}

const ISSUED_KEY_STATUSES = ["active", "low", "exhausted", "expired", "disabled", "missing"];

router.get("/issued-keys", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
        const source = ISSUED_KEY_SOURCES.includes(req.query.source) ? req.query.source : "";
        const q = String(req.query.q || "").trim();
        const status = ISSUED_KEY_STATUSES.includes(req.query.status) ? req.query.status : "";

        const [statuses, shopCfg] = await Promise.all([
            listAllProfilesKeyStatusesCached().catch(() => ({ ok: false, byId: new Map() })),
            getGpt2apiConfig().catch(() => ({})),
        ]);
        const now = Date.now();
        const refPrice = shopCfg.quotaRefPrice ?? 0;

        // Tìm theo TÊN / @username khách: IssuedApiKey chỉ có telegramId, nên phải
        // tra bảng User trước rồi mới lọc theo id. Không có bước này thì gõ tên
        // khách vào ô tìm kiếm luôn ra rỗng.
        let telegramIds = [];
        const userTerm = normalizeUsernameQuery(q);
        if (userTerm && !/^\d+$/.test(userTerm)) {
            const matched = await prisma.user.findMany({
                where: {
                    OR: [
                        { username: { contains: userTerm, mode: "insensitive" } },
                        { firstName: { contains: userTerm, mode: "insensitive" } },
                        { lastName: { contains: userTerm, mode: "insensitive" } },
                    ],
                },
                select: { telegramId: true },
                take: 200,
            }).catch(() => []);
            telegramIds = matched.map((u) => String(u.telegramId));
        }

        // Lọc theo trạng thái sống KHÔNG viết được thành `where` (dữ liệu ở
        // provider), nên phải kéo về rồi lọc trong bộ nhớ — và chỉ khi admin thật
        // sự chọn bộ lọc đó, không phải mọi lần mở trang.
        let rows;
        let total;
        let scanned = null;
        if (status) {
            const all = await scanIssuedKeysForStatus({ source, q, telegramIds });
            const kept = all.filter((k) => liveKeyView(k, lookupKeyStatus(statuses, k), now, refPrice).status === status);
            total = kept.length;
            scanned = all.length;
            rows = kept.slice((page - 1) * limit, page * limit);
        } else {
            [rows, total] = await Promise.all([
                listAllIssuedKeys({ limit, skip: (page - 1) * limit, source, q, telegramIds }),
                countAllIssuedKeys({ source, q, telegramIds }),
            ]);
        }

        // Join thủ công: order (giá USD + trạng thái), giftcode (code), user (tên).
        const orderIds = [...new Set(rows.map((k) => k.orderId).filter(Boolean))];
        const giftIds = [...new Set(rows.map((k) => k.giftCodeId).filter(Boolean))];
        const tgIds = [...new Set(rows.map((k) => String(k.telegramId)).filter(Boolean))];
        const [orders, gifts, users] = await Promise.all([
            orderIds.length ? prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, displayFinalUsd: true, finalAmount: true, status: true, createdAt: true } }) : [],
            giftIds.length ? prisma.giftCode.findMany({ where: { id: { in: giftIds } }, select: { id: true, code: true } }) : [],
            tgIds.length ? prisma.user.findMany({ where: { telegramId: { in: tgIds } }, select: { telegramId: true, firstName: true, lastName: true, username: true, vipLevel: true, isBlocked: true } }) : [],
        ]);
        const orderById = Object.fromEntries(orders.map((o) => [o.id, o]));
        const giftById = Object.fromEntries(gifts.map((g) => [g.id, g]));
        const userByTg = Object.fromEntries(users.map((u) => [String(u.telegramId), u]));

        const keys = rows.map((k) => {
            const o = k.orderId ? orderById[k.orderId] : null;
            const u = userByTg[String(k.telegramId)];
            const fullName = u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() : "";
            return {
                id: k.id,
                telegramId: k.telegramId,
                userName: fullName || u?.username || "",
                userUsername: u?.username || "",
                userVip: u?.vipLevel ?? null,
                userBlocked: u?.isBlocked === true,
                // Số ĐÃ BÁN (lưu lúc cấp). Số sống nằm ở quotaTokensLive bên dưới —
                // hai số lệch nhau sau khi khách gia hạn, và admin cần thấy cả hai.
                quotaTokens: k.quotaTokens,
                rpm: k.rpm,
                source: k.source,
                priceUsd: k.priceUsd ?? o?.displayFinalUsd ?? null,
                priceVnd: o?.finalAmount ?? null,
                orderId: k.orderId || null,
                orderCode: k.orderId ? String(k.orderId).slice(-8).toUpperCase() : null,
                orderStatus: o?.status || null,
                orderCreatedAt: o?.createdAt || null,
                giftCode: k.giftCodeId ? (giftById[k.giftCodeId]?.code || null) : null,
                giftCodeId: k.giftCodeId || null,
                externalId: k.externalId || null,
                models: k.models || [],
                keyMasked: maskIssuedKey(k.key),
                // Server đã cấp. Key cũ (trước khi tách nhiều server) → null.
                profileId: k.profileId ?? null,
                profileName: k.profileName || "",
                expiresAt: k.expiresAt || null,
                hiddenAt: k.hiddenAt || null,
                createdAt: k.createdAt,
                // Lịch sử gia hạn — cột này trả lời "khách nào quay lại nạp thêm".
                renewCount: Number(k.renewCount) || 0,
                lastRenewAt: k.lastRenewAt || null,
                notifyStage: Number(k.notifyStage) || 0,
                notifyAt: k.notifyAt || null,
                ...liveKeyView(k, lookupKeyStatus(statuses, k), now, refPrice),
            };
        });
        res.json({
            keys, total, page, limit,
            // Cho UI biết số liệu sống có đọc được không: cột "đã dùng" trống vì
            // provider lỗi khác hẳn với trống vì khách chưa dùng.
            liveOk: statuses?.ok === true,
            // Lọc theo trạng thái chỉ quét tối đa ngần này dòng — nói thẳng cho
            // admin biết khi chạm trần, đừng để họ tưởng đã thấy hết.
            scanned, scanLimit: status ? ADMIN_STATUS_SCAN_MAX : null,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Admin cấp key thủ công (source = ADMIN). TẠO KEY THẬT trên GPT2API → tốn credit.
router.post("/issued-keys", async (req, res) => {
    try {
        const telegramId = String(req.body?.telegramId || "").trim();
        const tokens = Math.floor(Number(req.body?.tokens) || 0);
        const rpm = Math.max(0, Math.floor(Number(req.body?.rpm) || 0));
        const tpm = Math.max(0, Math.floor(Number(req.body?.tpm) || 0));
        const validDays = Math.max(0, Math.floor(Number(req.body?.validDays) || 0));
        const notify = req.body?.notify === true;
        // Server nào cấp. Bỏ trống = server đầu tiên đang bật (hành vi cũ).
        const profileId = req.body?.profileId === undefined || req.body?.profileId === null || req.body?.profileId === ""
            ? null
            : Math.floor(Number(req.body.profileId)) || null;

        if (!/^\d{3,}$/.test(telegramId)) return res.status(400).json({ error: "telegramId không hợp lệ" });
        if (tokens < 1) return res.status(400).json({ error: "Số token phải >= 1" });

        const shopCfg = await getGpt2apiConfig();
        if (!shopCfg.configured) return res.status(400).json({ error: "Chưa cấu hình GPT2API (tab Kết nối)" });
        // models/endpoint trong tin nhắn gửi khách phải là của ĐÚNG server đã cấp.
        const cfg = await getProfileConfig(profileId);

        const created = await createApiKey({
            quotaTokens: tokens,
            name: `admin-${telegramId}-${Date.now()}`,
            rpm: rpm > 0 ? rpm : undefined,
            tpm: tpm > 0 ? tpm : undefined,
            validDays: validDays > 0 ? validDays : 0,
            profileId,
            // Dropdown có liệt kê server "đang tắt" — admin chọn là cố ý (test
            // nhóm model, bù key cho khách). Không có cờ này thì báo lỗi 502
            // "Tính năng API key đang tắt", đọc như cả cửa hàng bị tắt.
            allowDisabledProfile: true,
        });
        if (!created.ok) {
            return res.status(502).json({ error: created.message || "GPT2API từ chối tạo key", code: created.code });
        }

        const expiresAt = created.expiresAt
            || (validDays > 0 ? new Date(Date.now() + validDays * 86_400_000).toISOString() : null);

        const saved = await saveIssuedKey({
            telegramId, key: created.key, quotaTokens: tokens, rpm, tpm,
            source: KeySource.ADMIN, externalId: created.id, expiresAt,
            models: cfg.models || [],
            profileId: created.profileId ?? cfg.profileId ?? null,
            profileName: created.profileName || cfg.profileName || "",
        });
        await logAction("web-admin", "ISSUE_API_KEY", telegramId, {
            tokens, rpm, tpm, validDays, externalId: created.id,
            profile: created.profileName || cfg.profileName || "",
        });

        let notified = false;
        if (notify && _bot?.telegram) {
            try {
                await _bot.telegram.sendMessage(telegramId, apiKeyMessage({
                    key: created.key, quotaTokens: tokens, rpm, models: cfg.models || [],
                    endpoint: cfg.endpoint, usageUrl: cfg.usageUrl, mykeyCommand: "/mykey",
                    kind: "buy", expiresAt, lang: "vi", icon: iconOf,
                }), { parse_mode: "HTML" });
                notified = true;
            } catch (e) { console.error("[issue-key] notify fail:", e.message); }
        }

        res.json({ ok: true, id: saved?.id || null, key: created.key, notified });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/issued-keys/:id", async (req, res) => {
    try {
        const k = await prisma.issuedApiKey.findUnique({ where: { id: req.params.id } });
        if (!k || !k.id) return res.status(404).json({ error: "Không tìm thấy key" });
        const [order, gift, user, redemption, statuses, shopCfg, renewOrders] = await Promise.all([
            k.orderId ? prisma.order.findUnique({ where: { id: k.orderId } }).catch(() => null) : null,
            k.giftCodeId ? prisma.giftCode.findUnique({ where: { id: k.giftCodeId } }).catch(() => null) : null,
            prisma.user.findUnique({ where: { telegramId: String(k.telegramId) } }).catch(() => null),
            prisma.giftCodeRedemption.findFirst({ where: { issuedKeyId: k.id } }).catch(() => null),
            listAllProfilesKeyStatusesCached().catch(() => ({ ok: false, byId: new Map() })),
            (k.profileId != null ? getProfileConfig(k.profileId) : getGpt2apiConfig()).catch(() => ({})),
            // Mọi đơn GIA HẠN của chính key này — "khách đã nạp thêm mấy lần, mỗi
            // lần bao nhiêu" là câu admin hay phải trả lời nhất khi hỗ trợ.
            prisma.order.findMany({
                where: { apikeyRenewKeyId: k.id },
                orderBy: { createdAt: "desc" }, take: 50,
            }).catch(() => []),
        ]);
        res.json({
            key: k, // nguyên văn — admin cần để trace / hỗ trợ khách
            live: liveKeyView(k, lookupKeyStatus(statuses, k), Date.now(), shopCfg.quotaRefPrice ?? 0),
            order: order ? {
                id: order.id, code: String(order.id).slice(-8).toUpperCase(), status: order.status,
                displayFinalUsd: order.displayFinalUsd ?? null, finalAmount: order.finalAmount ?? null,
                paymentMethod: order.paymentMethod || null, createdAt: order.createdAt,
            } : null,
            renewals: renewOrders.map((o) => ({
                id: o.id, code: String(o.id).slice(-8).toUpperCase(), status: o.status,
                addTokens: Number(o.apikeyAddTokens) || 0, addDays: Number(o.apikeyAddDays) || 0,
                displayFinalUsd: o.displayFinalUsd ?? null, finalAmount: o.finalAmount ?? null,
                createdAt: o.createdAt,
            })),
            giftCode: gift ? { id: gift.id, code: gift.code, rewardType: gift.rewardType } : null,
            user: user ? {
                telegramId: user.telegramId, firstName: user.firstName, lastName: user.lastName || "",
                username: user.username, vipLevel: user.vipLevel ?? null,
                isBlocked: user.isBlocked === true, totalSpent: user.totalSpent ?? 0,
            } : null,
            redemption: redemption ? { id: redemption.id, status: redemption.status, createdAt: redemption.createdAt } : null,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/issued-keys/:id/hide", async (req, res) => {
    try {
        const hidden = req.body?.hidden !== false; // mặc định = ẩn
        const k = await setIssuedKeyHidden(req.params.id, hidden);
        if (!k || !k.id) return res.status(404).json({ error: "Không tìm thấy key" });
        await logAction("web-admin", hidden ? "HIDE_ISSUED_KEY" : "UNHIDE_ISSUED_KEY", req.params.id, { telegramId: k.telegramId });
        res.json({ ok: true, hiddenAt: k.hiddenAt || null });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Admin gia hạn key thủ công (thêm quota token và/hoặc thêm số ngày)
router.post("/issued-keys/:id/renew", async (req, res) => {
    try {
        const id = req.params.id;
        const addTokens = Math.max(0, Math.floor(Number(req.body?.addTokens) || 0));
        const addDays = Math.max(0, Math.floor(Number(req.body?.addDays) || 0));
        if (addTokens === 0 && addDays === 0) {
            return res.status(400).json({ error: "Phải nhập số token hoặc số ngày gia hạn thêm" });
        }

        const k = await prisma.issuedApiKey.findUnique({ where: { id } });
        if (!k || !k.id) return res.status(404).json({ error: "Không tìm thấy key" });
        if (!k.externalId) return res.status(400).json({ error: "Key không có ID bên nhà cung cấp" });

        const renewed = await renewApiKey({
            externalId: k.externalId,
            addTokens,
            addDays,
            profileId: k.profileId,
        });

        if (!renewed.ok) {
            return res.status(502).json({ error: renewed.message || "Gia hạn thất bại", code: renewed.code });
        }

        const now = new Date();
        const updated = await prisma.issuedApiKey.update({
            where: { id },
            data: {
                renewCount: (k.renewCount || 0) + 1,
                lastRenewAt: now,
                quotaTokens: (k.quotaTokens || 0) + addTokens,
                expiresAt: renewed.after?.expiresAt ? new Date(renewed.after.expiresAt) : k.expiresAt,
                notifyStage: 0,
            },
        });

        await logAction("web-admin", "RENEW_ISSUED_KEY", id, {
            addTokens, addDays, telegramId: k.telegramId,
            profile: k.profileName || "",
        });

        if (req.body?.notify === true && _bot?.telegram) {
            try {
                await _bot.telegram.sendMessage(
                    k.telegramId,
                    `🎉 <b>Key API của bạn đã được gia hạn thành công!</b>\n━━━━━━━━━━━━━━━━\n`
                    + (addTokens > 0 ? `➕ Quota thêm: <b>+${(addTokens / 1e6).toFixed(1)}M token</b>\n` : "")
                    + (addDays > 0 ? `➕ Thời hạn thêm: <b>+${addDays} ngày</b>\n` : "")
                    + `🔑 Key: <code>${k.key}</code>\n\n`
                    + `Kiểm tra số dư và hạn dùng bằng lệnh /mykey.`,
                    { parse_mode: "HTML" }
                );
            } catch (notifyErr) {
                console.error("[renew] notify customer fail:", notifyErr.message);
            }
        }

        res.json({ ok: true, key: updated, result: renewed });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Admin bật / tắt (thu hồi / vô hiệu hoá) key bên nhà cung cấp
router.post("/issued-keys/:id/toggle", async (req, res) => {
    try {
        const id = req.params.id;
        const enabled = req.body?.enabled !== false;
        const k = await prisma.issuedApiKey.findUnique({ where: { id } });
        if (!k || !k.id) return res.status(404).json({ error: "Không tìm thấy key" });
        if (!k.externalId) return res.status(400).json({ error: "Key không có ID bên nhà cung cấp" });

        const result = await setApiKeyEnabled({
            externalId: k.externalId,
            enabled,
            profileId: k.profileId,
        });

        if (!result.ok) {
            return res.status(502).json({ error: result.message || "Đổi trạng thái thất bại", code: result.code });
        }

        await logAction("web-admin", enabled ? "ENABLE_ISSUED_KEY" : "DISABLE_ISSUED_KEY", id, {
            telegramId: k.telegramId,
            externalId: k.externalId,
        });

        res.json({ ok: true, enabled: result.enabled });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ─── Đơn hàng key ─────────────────────────────────────────────────────────────
router.get("/key-orders", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
        const status = String(req.query.status || "").trim().toUpperCase();
        const kind = String(req.query.kind || "").trim().toLowerCase(); // "new" | "renew"
        const profileId = req.query.profileId !== undefined && req.query.profileId !== "" ? Number(req.query.profileId) : null;
        const q = String(req.query.q || "").trim();
        const startDate = parseVnDateBound(req.query.startDate, false);
        const endDate = parseVnDateBound(req.query.endDate, true);

        const where = {
            OR: [
                { deliveryRef: { in: ["API_KEY", "API_KEY_RENEW", "API_KEY_CREATE_WIP", "API_KEY_RENEW_WIP"] } },
                { apikeyTokens: { not: null } },
                { apikeyRenewKeyId: { not: null } },
            ],
        };

        if (status) {
            where.status = status;
        }

        if (kind === "new") {
            where.deliveryRef = { in: ["API_KEY", "API_KEY_CREATE_WIP"] };
        } else if (kind === "renew") {
            where.deliveryRef = { in: ["API_KEY_RENEW", "API_KEY_RENEW_WIP"] };
        }

        if (profileId != null && !Number.isNaN(profileId)) {
            where.apikeyProfile = profileId;
        }

        if (startDate || endDate) {
            where.createdAt = {};
            if (startDate) where.createdAt.gte = startDate;
            if (endDate) where.createdAt.lte = endDate;
        }

        if (q) {
            const userTerm = normalizeUsernameQuery(q);
            const codeTerm = normalizeOrderCodeQuery(q);
            const orderIdClauses = buildOrderIdSearchClauses(q, "id");
            if (/^[a-f0-9]{24}$/i.test(codeTerm)) {
                where.id = codeTerm.toLowerCase();
            } else {
                const [matchedUsers, matchedKeys] = await Promise.all([
                    userTerm && !/^\d+$/.test(userTerm)
                        ? prisma.user.findMany({
                            where: {
                                OR: [
                                    { username: { contains: userTerm, mode: "insensitive" } },
                                    { firstName: { contains: userTerm, mode: "insensitive" } },
                                ],
                            },
                            select: { telegramId: true },
                            take: 100,
                        }).catch(() => [])
                        : [],
                    prisma.issuedApiKey.findMany({
                        where: {
                            OR: [
                                { key: { contains: q, mode: "insensitive" } },
                                { externalId: { contains: q, mode: "insensitive" } },
                            ],
                        },
                        select: { orderId: true },
                        take: 50,
                    }).catch(() => []),
                ]);
                const matchedTgIds = matchedUsers.map((u) => String(u.telegramId));
                const matchedOrderIds = matchedKeys.map((k) => k.orderId).filter(Boolean);

                const orConditions = [
                    { odelegramId: { contains: userTerm || q, mode: "insensitive" } },
                    { paymentRef: { contains: q, mode: "insensitive" } },
                    ...(codeTerm && codeTerm !== q ? [{ paymentRef: { contains: codeTerm, mode: "insensitive" } }] : []),
                    ...orderIdClauses,
                ];
                if (matchedTgIds.length) {
                    orConditions.push({ odelegramId: { in: matchedTgIds } });
                }
                if (matchedOrderIds.length) {
                    orConditions.push({ id: { in: matchedOrderIds } });
                }
                where.AND = [{ OR: orConditions }];
            }
        }

        const [orders, total, allStatsOrders] = await Promise.all([
            prisma.order.findMany({
                where,
                skip: (page - 1) * limit,
                take: limit,
                orderBy: { createdAt: "desc" },
            }),
            prisma.order.count({ where }),
            prisma.order.findMany({
                where: {
                    OR: [
                        { deliveryRef: { in: ["API_KEY", "API_KEY_RENEW"] } },
                        { apikeyTokens: { not: null } },
                        { apikeyRenewKeyId: { not: null } },
                    ],
                },
                select: {
                    id: true,
                    status: true,
                    deliveryRef: true,
                    finalAmount: true,
                    displayFinalUsd: true,
                },
            }),
        ]);

        let totalRevenueVnd = 0;
        let totalRevenueUsd = 0;
        let deliveredCount = 0;
        let pendingCount = 0;
        let renewCount = 0;
        let newCount = 0;
        for (const o of allStatsOrders) {
            if (o.status === "DELIVERED" || o.status === "PAID") {
                totalRevenueVnd += Number(o.finalAmount || 0);
                totalRevenueUsd += Number(o.displayFinalUsd || 0);
            }
            if (o.status === "DELIVERED") deliveredCount++;
            if (o.status === "PENDING") pendingCount++;
            if (o.deliveryRef === "API_KEY_RENEW") renewCount++;
            else newCount++;
        }

        const tgIds = [...new Set(orders.map((o) => String(o.odelegramId || o.chatId)).filter(Boolean))];
        const orderIds = orders.map((o) => o.id);
        const renewKeyIds = orders.map((o) => o.apikeyRenewKeyId).filter(Boolean);

        const [users, issuedKeysByOrder, issuedKeysByRenewId, gptCfg] = await Promise.all([
            tgIds.length ? prisma.user.findMany({
                where: { telegramId: { in: tgIds } },
                select: { telegramId: true, username: true, firstName: true, lastName: true, vipLevel: true, isBlocked: true },
            }) : [],
            orderIds.length ? prisma.issuedApiKey.findMany({
                where: { orderId: { in: orderIds } },
            }) : [],
            renewKeyIds.length ? prisma.issuedApiKey.findMany({
                where: { id: { in: renewKeyIds } },
            }) : [],
            getGpt2apiConfig().catch(() => null),
        ]);

        const userByTg = Object.fromEntries(users.map((u) => [String(u.telegramId), u]));
        const keyByOrder = Object.fromEntries(issuedKeysByOrder.map((k) => [k.orderId, k]));
        const keyByRenewId = Object.fromEntries(issuedKeysByRenewId.map((k) => [k.id, k]));
        const { byId: profileById, defaultProfile } = buildGpt2apiProfileIndex(gptCfg?.profiles || []);

        const formattedOrders = orders.map((o) => {
            const u = userByTg[String(o.odelegramId || o.chatId)];
            const fullName = u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() : "";
            const issuedKey = keyByOrder[o.id] || (o.apikeyRenewKeyId ? keyByRenewId[o.apikeyRenewKeyId] : null);
            const meta = buildApiKeyOrderMeta(o, {
                issuedKey,
                profilesById: profileById,
                defaultProfile,
                includeFullKey: true,
            });
            const rawKey = meta?.keyFull || "";

            return {
                id: o.id,
                code: String(o.id).slice(-8).toUpperCase(),
                telegramId: String(o.odelegramId || o.chatId),
                userName: fullName || u?.username || "",
                userUsername: u?.username || "",
                userVip: u?.vipLevel ?? 0,
                userBlocked: u?.isBlocked === true,
                status: o.status,
                deliveryRef: o.deliveryRef,
                isRenew: meta.isRenew,
                kindLabel: meta.kindLabel,
                tokenAmount: meta.tokenAmount,
                rpm: meta.rpm,
                validDays: meta.validDays ?? 0,
                profileId: meta.profileId,
                profileName: meta.profileName,
                serverFamily: meta.serverFamily,
                amountVnd: o.finalAmount || o.amount || 0,
                amountUsd: o.displayFinalUsd != null ? Number(o.displayFinalUsd) : null,
                paymentMethod: o.paymentMethod || null,
                paymentRef: o.paymentRef || null,
                keyId: meta.keyId,
                keyMasked: meta.keyMasked,
                keyFull: rawKey,
                deliveryError: o.deliveryError || null,
                createdAt: o.createdAt,
                updatedAt: o.updatedAt,
            };
        });

        res.json({
            orders: formattedOrders,
            total,
            stats: {
                totalOrders: allStatsOrders.length,
                totalRevenueVnd,
                totalRevenueUsd,
                deliveredCount,
                pendingCount,
                renewCount,
                newCount,
            },
        });
    } catch (e) {
        console.error("[api] GET /key-orders error:", e.message);
        res.status(500).json({ error: e.message });
    }
});

// Admin thử giao lại đơn hàng key bị lỗi
router.post("/key-orders/:id/retry", async (req, res) => {
    try {
        const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { product: true } });
        if (!order) return res.status(404).json({ error: "Không tìm thấy đơn" });
        if (!SETTLED_ORDER_STATUSES.includes(order.status)) {
            return res.status(400).json({ error: `Chỉ giao lại được đơn đã thanh toán (PAID/DELIVERING/DELIVERED), hiện là ${order.status}` });
        }

        // Đơn đã có deliveryContent: chỉ gửi lại key đã lưu, không tạo key mới và không cộng lại VIP spending.
        if (order.deliveryContent && String(order.deliveryContent).trim()) {
            const { resendStoredOrderDelivery } = await import("./delivery.js");
            const user = order.userId
                ? await prisma.user.findUnique({ where: { id: order.userId }, select: { language: true } }).catch(() => null)
                : null;
            const sent = await resendStoredOrderDelivery({
                telegram: _bot?.telegram || null,
                order,
                product: order.product,
                lang: user?.language || "vi",
            });
            if (order.status !== "DELIVERED") {
                await prisma.order.update({
                    where: { id: order.id },
                    data: { status: "DELIVERED", deliveryError: null },
                });
            }
            await logAction("web-admin", "RETRY_KEY_DELIVERY_RESEND", order.id, sent);
            return res.json({ ok: true, status: "DELIVERED", resent: true, ...sent });
        }

        if (String(order.deliveryRef || "").endsWith("_WIP")) {
            return res.status(409).json({
                ok: false,
                blocked: true,
                status: order.status,
                deliveryRef: order.deliveryRef,
                error: `Đơn đang bị khóa ${order.deliveryRef}${order.deliveryError ? ` — ${order.deliveryError}` : ""}. Hãy kiểm tra bên nhà cung cấp rồi bấm "Gỡ khóa WIP" trước khi Giao lại.`,
            });
        }

        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "PAID",
                deliveryRetryBlockedAt: null,
                deliveryError: null,
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
            },
        });
        const { deliverOrder } = await import("./delivery.js");
        const result = await deliverOrder({ prisma, telegram: _bot?.telegram || null, order: { ...order, status: "PAID" } });
        const updated = await prisma.order.findUnique({ where: { id: order.id } });
        await logAction("web-admin", "RETRY_KEY_DELIVERY", order.id, {
            status: updated?.status,
            blocked: Boolean(result?.blocked),
        });
        if (result?.blocked || updated?.status !== "DELIVERED") {
            return res.status(409).json({
                ok: false,
                blocked: Boolean(result?.blocked),
                status: updated?.status || order.status,
                error: updated?.deliveryError || "Không thể tự giao lại vì đơn đang có cờ WIP hoặc chưa hoàn tất.",
            });
        }
        res.json({ ok: true, status: updated.status });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ─── Audit Logs ───────────────────────────────────────────────────────────────
router.get("/audit-logs", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 20);
        const where = {};
        if (req.query.actions) where.action = { in: req.query.actions.split(",") };
        if (req.query.adminId) where.adminId = req.query.adminId;
        if (req.query.target) where.target = { contains: req.query.target };
        if (req.query.startDate || req.query.endDate) {
            const gte = parseVnDateBound(req.query.startDate, false);
            const lte = parseVnDateBound(req.query.endDate, true);
            if (gte || lte) {
                where.createdAt = { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
            }
        }
        const [logs, total] = await Promise.all([
            prisma.auditLog.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" } }),
            prisma.auditLog.count({ where }),
        ]);
        res.json({ logs, total });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Settings ─────────────────────────────────────────────────────────────────
router.get("/settings", async (req, res) => {
    try {
        const rows = await prisma.setting.findMany();
        const dbSettings = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        // Merge env var defaults so admin panel always shows real effective values
        const envDefaults = {
            SHOP_NAME: process.env.SHOP_NAME || "",
            SHOP_DESC: process.env.SHOP_DESC || "",
            SHOP_SUPPORT_USERNAME: process.env.ADMIN_TELEGRAM || "",
            WELCOME_GREETING: process.env.WELCOME_GREETING || "",
            SHOP_BANK_NAME: process.env.BANK_NAME || "",
            SHOP_BANK_ACCOUNT: process.env.BANK_ACCOUNT || "",
            SHOP_BANK_ACCOUNT_NAME: process.env.BANK_ACCOUNT_NAME || "",
            BANK_CODE: process.env.BANK_CODE || "MB",
            // KHÔNG trả ADMIN_SECRET/ADMIN_IDS xuống client — đó là token xác thực admin, lộ là mất an toàn.
            MIN_DEPOSIT: process.env.MIN_DEPOSIT || "10000",
            CURRENCY: process.env.CURRENCY || "VND",
            TIMEZONE: process.env.TIMEZONE || "Asia/Ho_Chi_Minh",
            SUPPORT_CHANNEL_URL: process.env.SUPPORT_CHANNEL_URL || "",
            ORDER_NOTIFY_CHANNEL: process.env.ORDER_NOTIFY_CHANNEL || "",
            ORDER_CHANNEL_NOTIFY_ENABLED: process.env.ORDER_CHANNEL_NOTIFY_ENABLED || "true",
            ORDER_BOT_BROADCAST_ENABLED: process.env.ORDER_BOT_BROADCAST_ENABLED || process.env.NEW_ORDER_BROADCAST || "true",
            ORDER_EXPIRE_MINUTES: process.env.ORDER_EXPIRE_MINUTES || "10",
            MAX_DEPOSIT: process.env.MAX_DEPOSIT || "",
            DEPOSIT_PRESETS: "",
            CRYPTO_PAY_ENABLED: process.env.CRYPTO_PAY_ENABLED || "true",
            CRYPTO_POLL_ENABLED: process.env.CRYPTO_POLL_ENABLED || "true",
            CRYPTO_POLL_INTERVAL_MS: process.env.CRYPTO_POLL_INTERVAL_MS || "15000",
            CRYPTO_EXPIRE_MINUTES: process.env.CRYPTO_EXPIRE_MINUTES || "",
            CRYPTO_USD_VND_RATE: process.env.CRYPTO_USD_VND_RATE || process.env.USD_VND_RATE || "25000",
            TRC20_USDT_ADDRESS: process.env.TRC20_USDT_ADDRESS || "",
            TRONGRID_API_KEY: process.env.TRONGRID_API_KEY || "",
            BEP20_USDT_ADDRESS: process.env.BEP20_USDT_ADDRESS || "",
            BINANCE_API_KEY: process.env.BINANCE_API_KEY || "",
            BINANCE_PAY_ID: process.env.BINANCE_PAY_ID || "",
            CRYPTOPAY_ENABLED: process.env.CRYPTOPAY_ENABLED || "true",
            CRYPTOPAY_ASSET: process.env.CRYPTOPAY_ASSET || "USDT",
            CRYPTOPAY_API_BASE: process.env.CRYPTOPAY_API_BASE || "",
            API_STOCK_NOTIFY_ENABLED: process.env.API_STOCK_NOTIFY_ENABLED || "true",
            API_STOCK_NOTIFY_MIN_INCREASE: process.env.API_STOCK_NOTIFY_MIN_INCREASE || String(DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE),
            API_STOCK_NOTIFY_INTERVAL_SEC: process.env.API_STOCK_NOTIFY_INTERVAL_SEC || String(DEFAULT_API_STOCK_NOTIFY_INTERVAL_SEC),
            API_STOCK_NOTIFY_COOLDOWN_SEC: process.env.API_STOCK_NOTIFY_COOLDOWN_SEC || String(DEFAULT_API_STOCK_NOTIFY_COOLDOWN_SEC),
            LOW_STOCK_USER_NOTIFY_ENABLED: process.env.LOW_STOCK_USER_NOTIFY_ENABLED || "true",
            LOW_STOCK_USER_NOTIFY_THRESHOLD: process.env.LOW_STOCK_USER_NOTIFY_THRESHOLD || String(DEFAULT_LOW_STOCK_USER_THRESHOLD),
        };
        const settings = { ...envDefaults, ...dbSettings };
        if (!("ORDER_BOT_BROADCAST_ENABLED" in dbSettings) && "NEW_ORDER_BROADCAST" in dbSettings) {
            settings.ORDER_BOT_BROADCAST_ENABLED = dbSettings.NEW_ORDER_BROADCAST;
        }
        // Secret KHÔNG ra khỏi server (SEPAY, BINANCE secret/pay token, Crypto Bot, TronGrid,
        // token adm_* GPT2API…): chỉ trả cờ `<KEY>_SET` để FE hiện trạng thái + ô nhập mới.
        // Mặc định là CHE theo hậu tố _TOKEN/_SECRET/_PASSWORD, và bỏ hẳn các khoá JSON
        // có secret lồng bên trong (GPT2API_PROFILES, api_providers) — xem settings-mask.js.
        res.json({
            settings: maskSettingsForClient(settings, {
                env: process.env,
                envNames: { SEPAY_API_KEY: ["SEPAY_API_KEY", "SEPAY_SECRET_KEY"] },
            }),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Danh sách icon key + nhãn + nhóm, lấy trực tiếp từ menu-config.js.
// Frontend fetch cái này thay vì hardcode lại danh sách → thêm icon mới chỉ cần sửa menu-config.js.
router.get("/settings/icon-keys", (_req, res) => {
    res.json({
        groups: ICON_GROUPS.map((g) => ({
            id: g.id,
            label: g.label,
            items: g.items.map((i) => ({
                key: i.key,
                label: i.label,
                def: i.icon,
                ...(DEFAULT_MENU_BUTTON_STYLES[i.key] ? { defaultStyle: DEFAULT_MENU_BUTTON_STYLES[i.key] } : {}),
            })),
        })),
    });
});

// Nạp toàn bộ custom emoji của 1 emoji pack theo short_name (phần sau t.me/addemoji/).
// Trả về id + emoji tương ứng để admin click chọn, không phải dán ID thủ công.
router.get("/settings/emoji-pack", async (req, res) => {
    try {
        if (!_bot?.telegram?.callApi) {
            return res.status(503).json({ error: "Bot Telegram chưa sẵn sàng" });
        }
        const raw = String(req.query.name || "").trim();
        if (!raw) return res.status(400).json({ error: "Thiếu tên pack" });
        // Cho phép dán cả link t.me/addemoji/xxx
        const name = raw.replace(/^https?:\/\/(t\.me|telegram\.me)\/addemoji\//i, "").replace(/[?#].*$/, "").trim();
        if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) {
            return res.status(400).json({ error: "Tên pack không hợp lệ" });
        }

        const set = await _bot.telegram.callApi("getStickerSet", { name });
        const stickers = (set?.stickers || [])
            .filter((s) => s?.custom_emoji_id)
            .map((s) => ({
                id: String(s.custom_emoji_id),
                emoji: s.emoji || null,
                thumbFileId: s.thumbnail?.file_id || s.thumb?.file_id || s.file_id || null,
            }));

        if (!stickers.length) {
            return res.status(400).json({
                error: set?.sticker_type && set.sticker_type !== "custom_emoji"
                    ? `Pack "${name}" là sticker thường, không phải custom emoji`
                    : `Pack "${name}" không có custom emoji nào`,
            });
        }

        res.json({ name: set.name, title: set.title, stickerType: set.sticker_type || null, stickers });
    } catch (error) {
        const message = error?.response?.description || error.message || "Không tải được pack";
        res.status(/not found|STICKERSET_INVALID/i.test(message) ? 404 : 502).json({ error: message });
    }
});

// Proxy ảnh thumbnail của emoji — giữ BOT_TOKEN ở server, không lộ ra client.
router.get("/settings/emoji-thumb/:fileId", async (req, res) => {
    try {
        if (!_bot?.telegram?.getFileLink) {
            return res.status(503).json({ error: "Bot Telegram chưa sẵn sàng" });
        }
        const fileId = String(req.params.fileId || "");
        if (!/^[A-Za-z0-9_-]{10,200}$/.test(fileId)) {
            return res.status(400).json({ error: "file_id không hợp lệ" });
        }
        const link = await _bot.telegram.getFileLink(fileId);
        const url = new URL(String(link));
        let validHost = url.hostname === "api.telegram.org";
        if (!validHost && process.env.TELEGRAM_API_ROOT) {
            try {
                const customRoot = new URL(process.env.TELEGRAM_API_ROOT);
                if (url.hostname === customRoot.hostname) validHost = true;
            } catch {}
        }
        if (!validHost) {
            return res.status(502).json({ error: "Đường dẫn file không hợp lệ" });
        }
        // Telegram trả octet-stream cho thumbnail — suy MIME từ đuôi để <img> render được.
        const ext = (url.pathname.match(/\.(\w+)$/)?.[1] || "").toLowerCase();
        const mime = { webp: "image/webp", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" }[ext];
        await new Promise((resolve, reject) => {
            const reqFn = url.protocol === "http:" ? httpReq : httpsReq;
            const upstream = reqFn(url, { method: "GET" }, (r) => {
                if ((r.statusCode || 500) >= 400) {
                    res.status(502).json({ error: `Telegram trả về ${r.statusCode}` });
                    r.resume();
                    return resolve();
                }
                res.setHeader("Content-Type", mime || r.headers["content-type"] || "application/octet-stream");
                res.setHeader("Cache-Control", "public, max-age=86400");
                r.pipe(res);
                r.on("end", resolve);
                r.on("error", reject);
            });
            upstream.on("error", reject);
            upstream.end();
        });
    } catch (error) {
        if (!res.headersSent) {
            res.status(502).json({ error: error.message || "Không tải được ảnh emoji" });
        }
    }
});

router.post("/settings/check-icons", async (req, res) => {
    try {
        if (!_bot?.telegram?.callApi) {
            return res.status(503).json({ error: "Bot Telegram chưa sẵn sàng để kiểm tra icon" });
        }

        const iconIds = req.body?.iconIds || {};
        const normalized = Object.fromEntries(
            Object.entries(iconIds)
                .map(([key, value]) => [key, normalizeCustomEmojiId(value)])
                .filter(([, value]) => value),
        );
        const ids = [...new Set(Object.values(normalized))];
        if (!ids.length) {
            return res.json(buildCustomEmojiCheckResult({}, []));
        }
        if (ids.length > 200) {
            return res.status(400).json({ error: "Chỉ có thể kiểm tra tối đa 200 Custom Emoji ID mỗi lần" });
        }

        const stickers = await _bot.telegram.callApi("getCustomEmojiStickers", {
            custom_emoji_ids: ids,
        });
        res.json(buildCustomEmojiCheckResult(normalized, stickers));
    } catch (error) {
        const message = error?.response?.description || error.message || "Không kiểm tra được icon";
        const status = /Custom Emoji ID|tối đa 200/.test(message) ? 400 : 502;
        res.status(status).json({ error: message });
    }
});

router.put("/settings", async (req, res) => {
    try {
        const rawUpdates = { ...req.body };
        const clearKeys = Array.isArray(rawUpdates.__clearKeys)
            ? rawUpdates.__clearKeys.map((k) => String(k || "").trim()).filter((k) => k && !isHiddenSettingKey(k))
            : [];
        delete rawUpdates.__clearKeys;
        if (clearKeys.length) {
            await Promise.all(
                clearKeys.map((k) => prisma.setting.delete({ where: { key: k } }).catch(() => null)),
            );
        }
        const updates = {};
        for (const [k, v] of Object.entries(rawUpdates)) {
            if (k.endsWith("_SET")) continue;
            if (isHiddenSettingKey(k)) continue;
            if (isSecretSettingKey(k) && isMaskedOrEmptySecretValue(v)) continue;
            updates[k] = v;
        }
        // Crypto Bot: giá tính theo USD nên chỉ nhận stablecoin; token luôn cắt khoảng trắng.
        if ("CRYPTOPAY_ASSET" in updates) {
            updates.CRYPTOPAY_ASSET = String(updates.CRYPTOPAY_ASSET || "USDT").trim().toUpperCase();
            if (!USD_STABLE_ASSETS.includes(updates.CRYPTOPAY_ASSET)) {
                return res.status(400).json({ error: `Asset Crypto Bot chỉ nhận ${USD_STABLE_ASSETS.join(" / ")} (giá tính theo USD)` });
            }
        }
        if ("CRYPTOPAY_API_TOKEN" in updates) updates.CRYPTOPAY_API_TOKEN = String(updates.CRYPTOPAY_API_TOKEN || "").trim();
        if ("CRYPTOPAY_API_BASE" in updates) {
            const base = String(updates.CRYPTOPAY_API_BASE || "").trim();
            if (base && !/^https:\/\/[^\s]+$/i.test(base)) {
                return res.status(400).json({ error: "API base Crypto Bot phải là URL https://" });
            }
            updates.CRYPTOPAY_API_BASE = base;
        }
        if ("menu_button_ids" in updates) {
            const rawIds = JSON.parse(String(updates.menu_button_ids || "{}"));
            updates.menu_button_ids = JSON.stringify(Object.fromEntries(
                Object.entries(rawIds)
                    .map(([key, value]) => [key, normalizeCustomEmojiId(value)])
                    .filter(([, value]) => value),
            ));
        }
        if ("menu_button_styles" in updates) {
            const rawStyles = JSON.parse(String(updates.menu_button_styles || "{}"));
            updates.menu_button_styles = JSON.stringify(normalizeMenuButtonStyles(rawStyles));
        }
        if ("API_STOCK_NOTIFY_ENABLED" in updates) {
            updates.API_STOCK_NOTIFY_ENABLED = String(updates.API_STOCK_NOTIFY_ENABLED).trim().toLowerCase() === "false" ? "false" : "true";
        }
        if ("API_STOCK_NOTIFY_MIN_INCREASE" in updates) {
            const n = Math.floor(Number(updates.API_STOCK_NOTIFY_MIN_INCREASE));
            if (!Number.isFinite(n) || n < 1 || n > 100000) {
                return res.status(400).json({ error: "Ngưỡng tăng tồn kho API phải là số nguyên từ 1 đến 100.000" });
            }
            updates.API_STOCK_NOTIFY_MIN_INCREASE = String(n);
        }
        if ("API_STOCK_NOTIFY_INTERVAL_SEC" in updates) {
            const sec = Math.floor(Number(updates.API_STOCK_NOTIFY_INTERVAL_SEC));
            if (!Number.isFinite(sec) || sec < MIN_API_STOCK_NOTIFY_INTERVAL_SEC || sec > MAX_API_STOCK_NOTIFY_INTERVAL_SEC) {
                return res.status(400).json({ error: `Chu kỳ quét tồn kho API phải từ ${MIN_API_STOCK_NOTIFY_INTERVAL_SEC} đến ${MAX_API_STOCK_NOTIFY_INTERVAL_SEC} giây` });
            }
            updates.API_STOCK_NOTIFY_INTERVAL_SEC = String(sec);
        }
        if ("API_STOCK_NOTIFY_COOLDOWN_SEC" in updates) {
            const sec = Math.floor(Number(updates.API_STOCK_NOTIFY_COOLDOWN_SEC));
            if (!Number.isFinite(sec) || sec < MIN_API_STOCK_NOTIFY_COOLDOWN_SEC || sec > MAX_API_STOCK_NOTIFY_COOLDOWN_SEC) {
                return res.status(400).json({ error: `Thời gian gom đợt / chống spam thông báo phải từ ${MIN_API_STOCK_NOTIFY_COOLDOWN_SEC} đến ${MAX_API_STOCK_NOTIFY_COOLDOWN_SEC} giây` });
            }
            updates.API_STOCK_NOTIFY_COOLDOWN_SEC = String(sec);
        }
        if ("LOW_STOCK_USER_NOTIFY_ENABLED" in updates) {
            updates.LOW_STOCK_USER_NOTIFY_ENABLED = String(updates.LOW_STOCK_USER_NOTIFY_ENABLED).trim().toLowerCase() === "false" ? "false" : "true";
        }
        if ("LOW_STOCK_USER_NOTIFY_THRESHOLD" in updates) {
            const threshold = Math.floor(Number(updates.LOW_STOCK_USER_NOTIFY_THRESHOLD));
            if (!Number.isFinite(threshold) || threshold < MIN_LOW_STOCK_USER_THRESHOLD || threshold > MAX_LOW_STOCK_USER_THRESHOLD) {
                return res.status(400).json({ error: `Ngưỡng báo sắp hết hàng phải từ ${MIN_LOW_STOCK_USER_THRESHOLD} đến ${MAX_LOW_STOCK_USER_THRESHOLD}` });
            }
            updates.LOW_STOCK_USER_NOTIFY_THRESHOLD = String(threshold);
        }
        await Promise.all(
            Object.entries(updates).map(([key, value]) =>
                prisma.setting.upsert({ where: { key }, update: { value: String(value) }, create: { key, value: String(value) } })
            )
        );
        // BTN_* = cờ ẩn/hiện nút menu chính. Không xoá cache ở đây thì admin gạt
        // công tắc xong bot vẫn hiện nút cũ cho tới lần restart sau.
        const touchedMenu = "menu_buttons" in updates || "menu_button_ids" in updates || "menu_button_styles" in updates
            || Object.keys(updates).some((k) => k.startsWith("BTN_"));
        if (touchedMenu) invalidateMenuCache();
        if (["API_STOCK_NOTIFY_ENABLED", "API_STOCK_NOTIFY_MIN_INCREASE", "API_STOCK_NOTIFY_INTERVAL_SEC", "API_STOCK_NOTIFY_COOLDOWN_SEC", "LOW_STOCK_USER_NOTIFY_ENABLED", "LOW_STOCK_USER_NOTIFY_THRESHOLD"].some((k) => k in updates)) {
            invalidateApiStockNotifyConfig();
        }
        // Invalidate shop-config cache nếu có thay đổi key liên quan
        const shopKeys = [
            "SHOP_BANK_NAME", "SHOP_BANK_ACCOUNT", "SHOP_BANK_ACCOUNT_NAME", "BANK_CODE",
            "SUPPORT_CHANNEL_URL", "ORDER_NOTIFY_CHANNEL", "ORDER_CHANNEL_NOTIFY_ENABLED", "ORDER_BOT_BROADCAST_ENABLED", "ORDER_EXPIRE_MINUTES", "MAX_DEPOSIT", "DEPOSIT_PRESETS",
            "CRYPTO_PAY_ENABLED", "CRYPTO_POLL_ENABLED", "CRYPTO_POLL_INTERVAL_MS", "CRYPTO_EXPIRE_MINUTES",
            "CRYPTO_USD_VND_RATE", "TRC20_USDT_ADDRESS", "TRONGRID_API_KEY", "BEP20_USDT_ADDRESS",
            "BINANCE_API_KEY", "BINANCE_API_SECRET", "BINANCE_PAY_ID", "BINANCE_PAY_TOKEN", "SEPAY_API_KEY",
            "CRYPTOPAY_API_TOKEN", "CRYPTOPAY_API_BASE", "CRYPTOPAY_ASSET", "CRYPTOPAY_ENABLED",
        ];
        if (shopKeys.some((k) => k in updates)) invalidateShopConfig();
        logAction("web-admin", "UPDATE_SETTINGS", "settings", { keys: Object.keys(updates) });
        res.json({ ok: true });
    } catch (e) { res.status(/Custom Emoji ID|JSON/.test(e.message) ? 400 : 500).json({ error: e.message }); }
});

// Kiểm tra token Crypto Bot còn sống. Nhận token chưa lưu (`body.token`) để admin thử
// TRƯỚC khi bấm Lưu; bỏ trống thì thử token đang dùng. Không bao giờ trả token về.
router.post("/cryptopay/test", async (req, res) => {
    try {
        const typed = String(req.body?.token || "").trim();
        const cfg = getCryptoPayConfig();
        if (!typed && !cfg.token) return res.status(400).json({ ok: false, error: "Chưa có token Crypto Bot" });
        const me = await getCryptoPayMe(typed || null);
        res.json({
            ok: true,
            appName: me?.name || "",
            appId: me?.app_id ?? null,
            botUsername: me?.payment_processing_bot_username || "",
            asset: cfg.asset,
            enabled: cfg.enabled,
        });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

// ─── API Providers ───────────────────────────────────────────────────────────
async function getProviders(p) {
    const s = await p.setting.findUnique({ where: { key: "api_providers" } });
    return s ? JSON.parse(s.value) : [];
}
async function saveProviders(p, providers) {
    await p.setting.upsert({ where: { key: "api_providers" }, update: { value: JSON.stringify(providers) }, create: { key: "api_providers", value: JSON.stringify(providers) } });
}

router.get("/api-restock/status", async (req, res) => {
    try {
        const status = await getApiStockRestockStatus({ prisma });
        res.json(status);
    } catch (e) {
        console.error("[api-restock/status]", e);
        res.status(500).json({ error: e.message });
    }
});

router.get("/api-providers", async (req, res) => {
    try { res.json({ providers: (await getProviders(prisma)).map(maskProviderForClient) }); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/api-providers/balances", async (_req, res) => {
    try {
        const data = await fetchAllProviderBalances({ prisma });
        res.json(data);
    } catch (e) {
        console.error("[api-providers/balances]", e);
        res.status(500).json({ error: e.message });
    }
});

router.post("/api-providers", async (req, res) => {
    try {
        const { name, baseUrl, apiKey, authMode, apiFormat, listEndpoint, purchaseEndpoint, balanceEndpoint, customHeaders, currency } = req.body;
        if (!name || !baseUrl) return res.status(400).json({ error: "name và baseUrl là bắt buộc" });
        const providers = await getProviders(prisma);
        const normalizedList = listEndpoint || "/products";
        const normalizedPurchase = purchaseEndpoint || "/orders";
        const provider = {
            id: Date.now().toString(),
            name,
            baseUrl: baseUrl.replace(/\/$/, ""),
            apiKey: apiKey || "",
            authMode: authMode || "bearer",
            apiFormat: detectProviderApiFormat({ apiFormat, listEndpoint: normalizedList, purchaseEndpoint: normalizedPurchase }),
            listEndpoint: normalizedList,
            purchaseEndpoint: normalizedPurchase,
            ...(balanceEndpoint ? { balanceEndpoint: String(balanceEndpoint).trim() } : {}),
            customHeaders: customHeaders || "",
            currency: currency || "VND",
            createdAt: new Date().toISOString(),
        };
        providers.push(provider);
        await saveProviders(prisma, providers);
        res.json(maskProviderForClient(provider));
    } catch (e) { console.error("[api-providers POST]", e); res.status(500).json({ error: e.message }); }
});

router.put("/api-providers/:id", async (req, res) => {
    try {
        const providers = await getProviders(prisma);
        const idx = providers.findIndex((p) => p.id === req.params.id);
        if (idx === -1) return res.status(404).json({ error: "Not found" });
        // apiKey trống = giữ key cũ (FE không nhận lại key thật nên ô nhập luôn rỗng).
        providers[idx] = mergeProviderUpdate(providers[idx], req.body);
        await saveProviders(prisma, providers);

        const provider = providers[idx];
        const resolvedFormat = detectProviderApiFormat(provider);
        const linkedProducts = await findProviderProducts(provider.id);
        let syncedProducts = 0;
        for (const prod of linkedProducts) {
            let payloadObj = {};
            try { payloadObj = JSON.parse(prod.payload || "{}"); } catch {}
            const nextPayload = {
                ...payloadObj,
                providerId: provider.id,
                ...(payloadObj.providerProductId !== undefined ? { providerProductId: payloadObj.providerProductId } : {}),
                ...(payloadObj.providerProductCode !== undefined ? { providerProductCode: payloadObj.providerProductCode } : {}),
                ...(payloadObj.idField !== undefined ? { idField: payloadObj.idField } : {}),
                ...(payloadObj.stockField !== undefined ? { stockField: payloadObj.stockField } : {}),
                baseUrl: provider.baseUrl || "",
                apiKey: provider.apiKey || "",
                authMode: provider.authMode || "bearer",
                apiFormat: resolvedFormat,
                listEndpoint: provider.listEndpoint || "",
                purchaseEndpoint: provider.purchaseEndpoint || "",
                ...(provider.balanceEndpoint ? { balanceEndpoint: String(provider.balanceEndpoint).trim() } : {}),
                customHeaders: provider.customHeaders || "",
            };
            const nextPayloadStr = JSON.stringify(nextPayload);
            if (nextPayloadStr !== prod.payload) {
                await prisma.product.update({ where: { id: prod.id }, data: { payload: nextPayloadStr } });
                syncedProducts++;
            }
        }
        invalidateApiCallStockCache();
        res.json({ ...maskProviderForClient(provider), syncedProducts });
    } catch (e) { console.error("[api-providers PUT]", e); res.status(500).json({ error: e.message }); }
});

// Sản phẩm import từ provider được lưu là Product thường (deliveryMode API_CALL),
// liên kết provider chỉ nằm trong payload JSON → phải quét tay để tìm.
async function findProviderProducts(providerId) {
    const rows = await prisma.product.findMany({
        where: { deliveryMode: "API_CALL" },
        select: { id: true, name: true, payload: true, isActive: true },
    });
    return rows.filter((r) => {
        try { return JSON.parse(r.payload || "{}").providerId === providerId; }
        catch { return false; }
    });
}

// Đếm sản phẩm đã import — UI hỏi trước khi xóa provider.
router.get("/api-providers/:id/products", async (req, res) => {
    try {
        const items = await findProviderProducts(req.params.id);
        res.json({ count: items.length, products: items.map(({ id, name, isActive }) => ({ id, name, isActive })) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ?products=keep (mặc định) | disable | delete
router.delete("/api-providers/:id", async (req, res) => {
    try {
        const mode = req.query.products || "keep";
        const providers = await getProviders(prisma);
        if (!providers.some((p) => p.id === req.params.id)) return res.status(404).json({ error: "Not found" });

        let affected = 0;
        if (mode === "disable" || mode === "delete") {
            const items = await findProviderProducts(req.params.id);
            const ids = items.map((i) => i.id);
            if (ids.length) {
                if (mode === "delete") {
                    await prisma.stockItem.deleteMany({ where: { productId: { in: ids } } }).catch(() => {});
                    await prisma.product.deleteMany({ where: { id: { in: ids } } });
                } else {
                    await prisma.product.updateMany({ where: { id: { in: ids } }, data: { isActive: false } });
                }
                affected = ids.length;
                invalidateCategoryCache();
            }
        }

        await saveProviders(prisma, providers.filter((p) => p.id !== req.params.id));
        logAction("web-admin", "DELETE_API_PROVIDER", req.params.id, { products: mode, affected });
        res.json({ ok: true, affected });
    } catch (e) { console.error("[api-providers DELETE]", e); res.status(500).json({ error: e.message }); }
});

// Dọn sản phẩm mồ côi: payload trỏ tới provider đã bị xóa trước đây.
router.get("/api-providers-orphans", async (req, res) => {
    try {
        const ids = new Set((await getProviders(prisma)).map((p) => p.id));
        const rows = await prisma.product.findMany({
            where: { deliveryMode: "API_CALL" },
            select: { id: true, name: true, price: true, isActive: true, payload: true },
        });
        const orphans = rows.filter((r) => {
            try { const pid = JSON.parse(r.payload || "{}").providerId; return pid && !ids.has(pid); }
            catch { return false; }
        }).map(({ id, name, price, isActive }) => ({ id, name, price, isActive }));
        res.json({ count: orphans.length, products: orphans });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/api-providers-orphans/cleanup", async (req, res) => {
    try {
        const mode = req.body?.mode === "delete" ? "delete" : "disable";
        const ids = new Set((await getProviders(prisma)).map((p) => p.id));
        const rows = await prisma.product.findMany({ where: { deliveryMode: "API_CALL" }, select: { id: true, payload: true } });
        const orphanIds = rows.filter((r) => {
            try { const pid = JSON.parse(r.payload || "{}").providerId; return pid && !ids.has(pid); }
            catch { return false; }
        }).map((r) => r.id);
        if (orphanIds.length) {
            if (mode === "delete") {
                await prisma.stockItem.deleteMany({ where: { productId: { in: orphanIds } } }).catch(() => {});
                await prisma.product.deleteMany({ where: { id: { in: orphanIds } } });
            } else {
                await prisma.product.updateMany({ where: { id: { in: orphanIds } }, data: { isActive: false } });
            }
            invalidateCategoryCache();
        }
        logAction("web-admin", "CLEANUP_ORPHAN_PRODUCTS", "-", { mode, affected: orphanIds.length });
        res.json({ ok: true, affected: orphanIds.length });
    } catch (e) { console.error("[orphans cleanup]", e); res.status(500).json({ error: e.message }); }
});

router.post("/api-providers/:id/fetch-products", async (req, res) => {
    try {
        const providers = await getProviders(prisma);
        const provider = providers.find((p) => p.id === req.params.id);
        if (!provider) return res.status(404).json({ error: "Provider not found" });

        const headers = buildProviderHeaders(provider);
        const url = appendProviderQueryAuth(`${String(provider.baseUrl || "").replace(/\/$/, "")}${provider.listEndpoint}`, provider);
        const data = await httpGetJson(url, headers);
        const products = extractProviderProductList(data);
        res.json({ products, total: products.length, rawSample: products.length === 0 ? data : undefined });
    } catch (e) { res.status(400).json({ error: e.cause?.message || e.message }); }
});

router.post("/api-providers/:id/import", async (req, res) => {
    try {
        const providers = await getProviders(prisma);
        const provider = providers.find((p) => p.id === req.params.id);
        if (!provider) return res.status(404).json({ error: "Provider not found" });
        const { products, idField = "", stockField = "", unlisted = false, notifyRestock = true } = req.body;
        if (!Array.isArray(products) || !products.length) return res.json({ created: 0, notified: 0 });
        // unlisted=true: import cả lô dạng ẩn — không hiện trong danh mục/web shop,
        // chỉ bán qua link t.me/<bot>?start=product_<id>.
        const asUnlisted = unlisted === true || unlisted === "true";
        // Mặc định TỰ ĐỘNG báo nhập kho khi đưa mã lên bot bán (trừ khi admin chủ động tắt notifyRestock=false hoặc nhập dạng ẩn unlisted).
        const shouldNotifyRestock = notifyRestock !== false && notifyRestock !== "false" && !asUnlisted;
        const resolvedFormat = detectProviderApiFormat(provider);
        const created = [];
        for (let i = 0; i < products.length; i++) {
            const item = products[i];
            const payload = JSON.stringify({
                providerId: provider.id,
                providerProductId: item.originalId,
                providerProductCode: item.productCode || "",
                apiFormat: resolvedFormat,
                purchaseEndpoint: provider.purchaseEndpoint,
                listEndpoint: provider.listEndpoint || "",
                ...(provider.balanceEndpoint ? { balanceEndpoint: String(provider.balanceEndpoint).trim() } : {}),
                ...(item.productType ? { productType: String(item.productType).trim().toLowerCase() } : {}),
                ...(item.purchaseRequirements && typeof item.purchaseRequirements === "object" ? { purchaseRequirements: item.purchaseRequirements } : {}),
                idField,
                stockField,
                baseUrl: provider.baseUrl,
                apiKey: provider.apiKey,
                authMode: provider.authMode || "bearer",
                customHeaders: provider.customHeaders || "",
            });
            const parsedCost = Number(item.costPrice);
            const productType = String(item.productType || "").trim().toLowerCase();
            const product = await prisma.product.create({
                data: {
                    code: autoCode(item.name, i),
                    name: item.name,
                    price: Number(item.price) || 0,
                    ...(Number.isFinite(parsedCost) && parsedCost > 0 ? { costPrice: parsedCost } : {}),
                    ...(productType === "slot" ? { maxQty: 1 } : {}),
                    currency: provider.currency || "VND",
                    deliveryMode: "API_CALL",
                    payload,
                    description: item.description || null,
                    categoryId: item.categoryId || null,
                    isActive: true,
                    unlisted: asUnlisted,
                },
            });
            created.push(product);
        }
        logAction("web-admin", "IMPORT_PRODUCTS", req.params.id, { count: created.length, unlisted: asUnlisted, notifyRestock: shouldNotifyRestock });
        invalidateCategoryCache();
        let notified = 0;
        if (!asUnlisted && created.length && _bot) {
            const notifyRes = await notifyImportedApiProducts({
                prisma,
                bot: _bot,
                products: created,
                sendNotifications: shouldNotifyRestock,
            }).catch((e) => {
                console.error("[import-products] notifyImportedApiProducts error:", e.message);
                return { notified: [] };
            });
            notified = notifyRes?.notified?.length || 0;
        }
        res.json({ created: created.length, notified });
    } catch (e) { console.error("[import-products]", e); res.status(500).json({ error: e.message }); }
});

// ─── Referral Stats ──────────────────────────────────────────────────────────
router.get("/referral-stats", async (req, res) => {
    try {
        const [agg, totalReferrals, commissions] = await Promise.all([
            prisma.referral.aggregate({ _sum: { commission: true } }),
            prisma.referral.count(),
            prisma.referral.findMany({
                take: 50,
                orderBy: { createdAt: "desc" },
            }),
        ]);

        // Mongo adapter không tự include relation cho Referral. Đọc users theo id
        // trong một query rồi ghép tại đây; dùng row.referee trực tiếp sẽ trả rỗng.
        const userIds = [...new Set(commissions.flatMap((row) => [row.refereeId, row.referrerId]).filter(Boolean))];
        const users = userIds.length
            ? await prisma.user.findMany({
                where: { id: { in: userIds } },
                select: { id: true, firstName: true, username: true, telegramId: true, createdAt: true, totalSpent: true },
            })
            : [];
        const usersById = new Map(users.map((user) => [String(user.id), user]));
        const enrichedCommissions = commissions.map((row) => ({
            ...row,
            referee: usersById.get(String(row.refereeId || "")) || null,
            referrer: usersById.get(String(row.referrerId || "")) || null,
        }));
        const seen = new Set();
        const referrals = enrichedCommissions
            .map((row) => row.referee)
            .filter((user) => user?.id && !seen.has(user.id) && seen.add(user.id));
        res.json({
            totalCommissions: agg._sum.commission || 0,
            totalReferrals,
            commissions: enrichedCommissions,
            referrals,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Bảng xếp hạng người mời + đua Top ngày + tổng chi phí chương trình (token đã tặng).
router.get("/referral/leaderboard", async (req, res) => {
    try {
        const [data, daily] = await Promise.all([
            getReferralLeaderboard({ limit: Number(req.query.limit) || 50 }),
            getDailyReferralLeaderboard({ limit: 20 }),
        ]);
        res.json({ ...data, daily });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cấu hình quà mời bạn v2 (đầy đủ 4 nhánh + cổng lọc tuổi Telegram).
router.get("/referral/config", async (req, res) => {
    try {
        const rows = await prisma.setting.findMany({ where: { key: { in: REFERRAL_SETTING_KEYS } } });
        const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        const cfg = await getReferralConfig();
        res.json({
            config: map,
            effective: {
                ...cfg,
                since: cfg.since ? cfg.since.toISOString().slice(0, 10) : "",
                tokenRedeemResetAt: cfg.tokenRedeemResetAtRaw || "",
            },
            shopRpm: (await getGpt2apiConfig().catch(() => null))?.rpm ?? 100,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

const REFERRAL_BOOL_KEYS = new Set([
    "referralEnabled",
    "referralAgeFilterEnabled",
    "referralInviteTokenEnabled",
    "referralMilestoneEnabled",
    "referralLuckyProtectEnabled",
    "referralExpiryWarnEnabled",
    "referralDailyTopEnabled",
    "referralWelcomeKeyEnabled",
    "referralRedeemEnabled",
    "referralTokenRedeemEnabled",
    "tokenRedeemBroadcastEnabled",
]);

const REFERRAL_STRING_KEYS = new Set([
    "referralChannelId",
    "referralChannelUrl",
    "referralDailyTopLastPaidDate",
    "referralTokenRedeemResetAt",
    "referralRedeemBasicSlug",
    "referralRedeemBh3dSlug",
    "referralRedeemBh7dSlug",
    "referralRedeemGptSlug",
]);

router.put("/referral/config", async (req, res) => {
    try {
        const body = req.body || {};
        const updates = REFERRAL_SETTING_KEYS
            .filter((k) => body[k] !== undefined && body[k] !== null)
            .map((k) => [k, String(body[k]).trim()]);
        if (!updates.length) return res.json({ ok: true, updated: 0 });

        for (const [k, v] of updates) {
            if (k === "REFERRAL_REWARD_SINCE" || k === "referralTokenRedeemResetAt") {
                if (v && Number.isNaN(new Date(v).getTime())) {
                    return res.status(400).json({ error: `${k}: ngày giờ không hợp lệ` });
                }
                continue;
            }
            if (REFERRAL_BOOL_KEYS.has(k) || REFERRAL_STRING_KEYS.has(k)) continue;
            if (v === "") continue;
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: `${k} phải là số >= 0` });
            if (k === "REFERRAL_COMMISSION" && n > 100) return res.status(400).json({ error: "Hoa hồng tối đa 100%" });
            if (k === "referralPersonalVoucherPercent" && n > 95) return res.status(400).json({ error: "Giảm giá coupon tối đa 95%" });
            if (k === "tokenRedeemBroadcastChance" && n > 100) return res.status(400).json({ error: "Tỷ lệ broadcast từ 0 đến 100%" });
            if (k === "referralMinTgAgeDays" && (n < 1 || n > 90)) return res.status(400).json({ error: "Tuổi Telegram tối thiểu từ 1 đến 90 ngày" });
            if (k === "referralInviteReferrerKeyDays" && (n < 1 || n > 400)) return res.status(400).json({ error: "Hạn Referral Key từ 1 đến 400 ngày" });
        }

        await Promise.all(updates.map(([k, v]) =>
            prisma.setting.upsert({ where: { key: k }, update: { value: v }, create: { key: k, value: v } }),
        ));
        invalidateReferralConfig();
        await logAction("web-admin", "UPDATE_REFERRAL_CONFIG", "settings", { keys: updates.map(([k]) => k) });
        const freshCfg = await getReferralConfig();
        res.json({
            ok: true,
            updated: updates.length,
            effective: {
                ...freshCfg,
                since: freshCfg.since ? freshCfg.since.toISOString().slice(0, 10) : "",
                tokenRedeemResetAt: freshCfg.tokenRedeemResetAtRaw || "",
            },
        });
    } catch (e) { res.status(400).json({ error: e.message }); }
});

// Reset đợt đổi điểm lấy token mới (đặt lại trần referralTokenMaxPerUser từ thời điểm bấm).
router.post("/referral/reset-token-batch", async (_req, res) => {
    try {
        const nowIso = new Date().toISOString();
        await prisma.setting.upsert({
            where: { key: "referralTokenRedeemResetAt" },
            update: { value: nowIso },
            create: { key: "referralTokenRedeemResetAt", value: nowIso },
        });
        invalidateReferralConfig();
        await logAction("web-admin", "RESET_REFERRAL_TOKEN_BATCH", "settings", { resetAt: nowIso });
        res.json({ ok: true, resetAt: nowIso });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cộng / trừ điểm giới thiệu thủ công từ Web Admin
router.post("/referral/bonus", async (req, res) => {
    try {
        const { target, deltaPoints, reason } = req.body || {};
        const out = await adminAdjustReferralPoints({
            target,
            deltaPoints,
            reason: reason || "",
            adminId: "web-admin",
        });
        if (!out.ok) return res.status(400).json({ error: out.error });

        await logAction("web-admin", "REFERRAL_BONUS", out.user.telegramId, {
            delta: out.delta,
            newPoints: out.newPoints,
            reason: out.reason,
        });

        if (_bot?.telegram) {
            const sign = out.delta >= 0 ? `+${out.delta}` : String(out.delta);
            const dm = `⭐ <b>Cập nhật điểm giới thiệu</b>\n`
                + `━━━━━━━━━━━━━━━━\n`
                + `Biến động: <b>${sign} điểm</b>\n`
                + `Số dư mới: <b>${out.newPoints} điểm</b>\n`
                + (out.reason ? `Ghi chú: <i>${String(out.reason).replace(/[<>&]/g, "")}</i>\n` : "")
                + `\nDùng lệnh /tok hoặc mục <b>Giới thiệu</b> để đổi điểm lấy Token API!`;
            _bot.telegram.sendMessage(out.user.telegramId, dm, { parse_mode: "HTML" }).catch(() => {});
        }
        res.json(out);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Nhật ký sự kiện điểm (start_bot, join_channel, purchase, admin_bonus)
router.get("/referral/events", async (req, res) => {
    try {
        const events = await listReferralEventsAdmin({
            limit: Number(req.query.limit) || 100,
            eventType: req.query.eventType || "",
            q: req.query.q || "",
        });
        res.json({ events });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Nhật ký phát thưởng Key / Token (RedeemRequest)
router.get("/referral/grants", async (req, res) => {
    try {
        const grants = await listReferralGrantsAdmin({
            limit: Number(req.query.limit) || 100,
            rewardType: req.query.rewardType || "",
            status: req.query.status || "",
            q: req.query.q || "",
        });
        res.json({ grants });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ghép cặp đối soát thưởng mời bạn (invited / referrer / referredStatus / referrerStatus)
router.get("/referral/invite-pairs", async (req, res) => {
    try {
        const pairs = await listInviteTokenPairsAdmin({
            limit: Number(req.query.limit) || 100,
            q: req.query.q || "",
        });
        res.json({ pairs });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Chạy retry thủ công cho các lượt tặng token bị kẹt
router.post("/referral/grants/retry", async (_req, res) => {
    try {
        const recovered = await resumeStuckReferralGrants({ budget: 10 });
        if (_bot?.telegram && recovered.length) {
            for (const grants of recovered) {
                await deliverInviteGrantsMessages(_bot.telegram, grants, { icon: iconOf });
            }
        }
        res.json({ ok: true, recoveredCount: recovered.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Event Key 1.5B (Key dùng chung khóa 1–2 IP) ─────────────────────────────
router.get("/key1b/status", async (req, res) => {
    try {
        const status = await getKey1bAdminStatus({
            limit: Number(req.query.limit) || 200,
            q: req.query.q || "",
        });
        res.json(status);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/key1b/config", async (req, res) => {
    try {
        const body = req.body || {};
        const out = await updateKey1bConfig(body);
        const changedKeys = Object.keys(body).filter((k) => k !== "key1bKeyValue");
        if (typeof body.key1bKeyValue === "string" && body.key1bKeyValue.trim()) {
            changedKeys.push("key1bKeyValue(masked)");
        }
        await logAction("web-admin", "UPDATE_KEY1B_CONFIG", "settings", { keys: changedKeys });
        const status = await getKey1bAdminStatus({ limit: 50 });
        res.json({ ...out, ...status });
    } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post("/key1b/reset", async (_req, res) => {
    try {
        const out = await resetKey1bBatch();
        await logAction("web-admin", "RESET_KEY1B_BATCH", "settings", { resetAt: out.resetAt });
        res.json(out);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Stock Items ─────────────────────────────────────────────────────────────
router.get("/stock-items", async (req, res) => {
    try {
        const { productId, page = 1, limit = 50, sold } = req.query;
        if (!productId) return res.status(400).json({ error: "productId required" });
        const where = { productId };
        if (sold === "true") where.isSold = true;
        else if (sold === "false") where.isSold = false;
        const [items, total, soldCount] = await Promise.all([
            prisma.stockItem.findMany({ where, skip: (Number(page) - 1) * Number(limit), take: Number(limit), orderBy: { createdAt: "desc" } }),
            prisma.stockItem.count({ where }),
            prisma.stockItem.count({ where: { productId, isSold: true } }),
        ]);
        res.json({ items, total, soldCount });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

async function notifyAdminsStockImported({ product, productId, count, unitLabel, currentStock }) {
    if (!_bot || !ADMIN_IDS.length) return;
    const [menuIcons, menuIconIds] = await Promise.all([
        getMenuIcons().catch(() => ({})),
        getMenuIconIds().catch(() => ({})),
    ]);
    const impIcon = (k) => renderTelegramEmoji(menuIcons?.[k] ?? iconOf(k) ?? DEFAULT_ICONS[k] ?? "", menuIconIds?.[k] ?? null);
    const adminText = `${impIcon("STOCK_IMPORT_OK")} <b>Nhập kho thành công</b>\n\n`
        + `${impIcon("STOCK_IMPORT_PRODUCT")} Sản phẩm: ${escapeHtml(product?.name || productId)}\n`
        + `${impIcon("STOCK_IMPORT_ADDED")} Đã thêm: ${count} ${unitLabel}\n`
        + `${impIcon("STOCK_IMPORT_TOTAL")} Tồn kho: ${currentStock}`;
    await Promise.allSettled(
        ADMIN_IDS.map((id) => _bot.telegram.sendMessage(id, adminText, { parse_mode: "HTML" }))
    );
}

router.post("/stock-items/bulk", async (req, res) => {
    try {
        const { productId, lines } = req.body;
        if (!productId || !lines) return res.status(400).json({ error: "productId và lines là bắt buộc" });
        const contents = String(lines).split("\n").map((l) => l.trim()).filter(Boolean);
        if (!contents.length) return res.status(400).json({ error: "Không có dòng hợp lệ" });
        const result = await prisma.stockItem.createMany({
            data: contents.map((content) => ({ productId, content })),
        });
        invalidateStockCache(productId);
        await autoEnableOnStock(productId);
        const product = await prisma.product.findUnique({ where: { id: productId }, select: { name: true, price: true, currency: true, imageFileId: true, imageUrl: true } });
        const currentStock = await prisma.stockItem.count({ where: { productId, isSold: false } });
        resetLowStockUserNotified(productId, currentStock).catch(() => {});
        await notifyAdminsStockImported({ product, productId, count: result.count, unitLabel: "mục", currentStock });
        if (_bot) {
            broadcastStockNotify(
                _bot,
                product?.name || productId,
                productId,
                result.count,
                currentStock,
                product?.imageFileId || product?.imageUrl || null,
                Number(product?.price) > 0 ? { price: Number(product.price), currency: product.currency || "VND" } : undefined,
            )
                .catch((e) => console.error("broadcastStockNotify error:", e.message));
        }
        logAction("web-admin", "BULK_ADD_STOCK", productId, { count: result.count });
        res.json({ created: result.count });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Mỗi phần tử trong `items` = 1 stock item nguyên content (không split theo dòng).
// Dùng cho upload nhiều file, mỗi file = 1 sản phẩm.
router.post("/stock-items/bulk-items", async (req, res) => {
    try {
        const { productId, items } = req.body;
        if (!productId || !Array.isArray(items)) return res.status(400).json({ error: "productId và items (mảng) là bắt buộc" });
        const contents = items
            .map((c) => String(c == null ? "" : c).replace(/\r\n/g, "\n").trim())
            .filter(Boolean);
        if (!contents.length) return res.status(400).json({ error: "Không có nội dung hợp lệ" });

        const result = await prisma.stockItem.createMany({
            data: contents.map((content) => ({ productId, content })),
        });
        invalidateStockCache(productId);
        await autoEnableOnStock(productId);
        const product = await prisma.product.findUnique({ where: { id: productId }, select: { name: true, price: true, currency: true, imageFileId: true, imageUrl: true } });
        const currentStock = await prisma.stockItem.count({ where: { productId, isSold: false } });
        resetLowStockUserNotified(productId, currentStock).catch(() => {});
        await notifyAdminsStockImported({ product, productId, count: result.count, unitLabel: "file", currentStock });
        if (_bot) {
            broadcastStockNotify(
                _bot,
                product?.name || productId,
                productId,
                result.count,
                currentStock,
                product?.imageFileId || product?.imageUrl || null,
                Number(product?.price) > 0 ? { price: Number(product.price), currency: product.currency || "VND" } : undefined,
            )
                .catch((e) => console.error("broadcastStockNotify error:", e.message));
        }
        logAction("web-admin", "BULK_ADD_STOCK_FILES", productId, { count: result.count });
        res.json({ created: result.count });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/stock-items/:id", async (req, res) => {
    try {
        const deleted = await prisma.stockItem.delete({ where: { id: req.params.id } });
        invalidateStockCache(deleted?.productId || undefined);
        logAction("web-admin", "DELETE_STOCK_ITEM", req.params.id);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/products/:id/stock-unsold", async (req, res) => {
    try {
        const result = await prisma.stockItem.deleteMany({ where: { productId: req.params.id, isSold: false } });
        invalidateStockCache(req.params.id);
        logAction("web-admin", "CLEAR_UNSOLD_STOCK", req.params.id, { deleted: result.count });
        res.json({ deleted: result.count });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── VIP Levels ───────────────────────────────────────────────────────────────
router.get("/vip-levels", async (req, res) => {
    try {
        const vipLevels = await prisma.vipLevel.findMany({ orderBy: { level: "asc" } });
        res.json({ vipLevels });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/vip-levels/:id", async (req, res) => {
    try {
        const parsed = parseVipLevelUpdate(req.body);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        const level = await updateVipLevelByIdOrLevel(prisma, req.params.id, parsed.data);
        if (!level) return res.status(404).json({ error: "Không tìm thấy cấp VIP cần sửa" });
        invalidateVipLevelsCache();
        logAction("web-admin", "UPDATE_VIP_LEVEL", level.id || req.params.id, { level: level.level, ...parsed.data });
        res.json(level);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Broadcast ───────────────────────────────────────────────────────────────
router.get("/broadcast/history", async (req, res) => {
    try { res.json({ history: await getBroadcastHistory(20) }); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/broadcast/send", async (req, res) => {
    try {
        const { message, vipOnly, minVip } = req.body;
        if (!message?.trim()) return res.status(400).json({ error: "message trống" });
        if (!_bot) return res.status(503).json({ error: "Bot chưa sẵn sàng" });
        const result = vipOnly
            ? await sendVipBroadcast(_bot, message, Number(minVip) || 1, ADMIN_IDS[0])
            : await sendBroadcast(_bot, message, ADMIN_IDS[0]);
        logAction("web-admin", "SEND_BROADCAST", "broadcast", { sentCount: result.sentCount, vipOnly: !!vipOnly });
        res.json(result);
    } catch (e) { console.error("[broadcast]", e); res.status(500).json({ error: e.message }); }
});

// ─── Export CSV ───────────────────────────────────────────────────────────────
function streamCsvFile(res, filepath, filename) {
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    const stream = createReadStream(filepath);
    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        stream.destroy();
        unlink(filepath).catch(() => {});
    };
    stream.on("error", (err) => {
        cleanup();
        if (!res.headersSent) res.status(500).json({ error: err.message });
        else res.destroy(err);
    });
    res.on("finish", cleanup);
    res.on("close", cleanup);
    stream.pipe(res);
}

router.get("/export/orders", async (req, res) => {
    try {
        const { filepath, filename } = await exportOrdersCSV({
            status: req.query.status || null,
            search: req.query.search || null,
            start: req.query.start || req.query.startDate || null,
            end: req.query.end || req.query.endDate || null,
        });
        streamCsvFile(res, filepath, filename);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/export/revenue", async (req, res) => {
    try {
        const { filepath, filename } = await exportRevenueCSV(Number(req.query.days) || 30);
        streamCsvFile(res, filepath, filename);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/export/users", async (req, res) => {
    try {
        const { filepath, filename } = await exportUsersCSV();
        streamCsvFile(res, filepath, filename);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Bank Monitor ─────────────────────────────────────────────────────────────
router.get("/bank/status", async (req, res) => {
    try {
        const config = getBankHistoryConfig();
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const [pendingOrders, todayProcessed] = await Promise.all([
            prisma.order.count({ where: { status: "PENDING", paymentMethod: "vietqr" } }),
            prisma.order.count({ where: { status: { in: ["PAID", "DELIVERED"] }, paymentMethod: "vietqr", updatedAt: { gte: today } } }),
        ]);
        res.json({ enabled: config.enabled, intervalMs: config.intervalMs, accountNo: config.accountNo, accountName: config.accountName, pendingOrders, todayProcessed });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/bank/recent", async (req, res) => {
    try {
        const txns = (await fetchBankHistory()).slice(0, 30);
        // Gắn trạng thái đối soát từng giao dịch: tiền vào mà không đơn nào nhận
        // (đơn đã huỷ/không thấy) phải hiện ra cho admin hoàn tiền hoặc giao bù.
        const { transactions, summary } = await reconcileBankTransactions(txns, prisma);
        res.json({ transactions, summary });
    } catch (e) { res.status(400).json({ error: e.message }); }
});

// ─── User Activity Feed ───────────────────────────────────────────────────────
router.get("/user-activity", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 30);
        const type = req.query.type || "order";
        const search = req.query.search?.trim() || "";

        if (type === "order") {
            const where = {};
            if (req.query.status) where.status = req.query.status;
            if (search) {
                const userTerm = normalizeUsernameQuery(search);
                const codeTerm = normalizeOrderCodeQuery(search);
                const matchedUsers = userTerm
                    ? await prisma.user.findMany({
                        where: {
                            OR: [
                                { firstName: { contains: userTerm, mode: "insensitive" } },
                                { username: { contains: userTerm, mode: "insensitive" } },
                            ],
                        },
                        select: { telegramId: true },
                        take: 100,
                    }).catch(() => [])
                    : [];
                const tids = matchedUsers.map((u) => String(u.telegramId)).filter(Boolean);
                const orClauses = [
                    { odelegramId: { contains: userTerm || search } },
                    { paymentRef: { contains: search, mode: "insensitive" } },
                    ...(codeTerm && codeTerm !== search ? [{ paymentRef: { contains: codeTerm, mode: "insensitive" } }] : []),
                    ...buildOrderIdSearchClauses(search, "id"),
                ];
                if (tids.length) orClauses.push({ odelegramId: { in: tids } });
                where.OR = orClauses;
            }

            const [orders, total] = await Promise.all([
                prisma.order.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" }, include: { product: { select: { name: true } } } }),
                prisma.order.count({ where }),
            ]);

            const telegramIds = [...new Set(orders.map((o) => o.odelegramId).filter(Boolean))];
            const users = telegramIds.length ? await prisma.user.findMany({ where: { telegramId: { in: telegramIds } }, select: { telegramId: true, firstName: true, username: true, vipLevel: true } }) : [];
            const userMap = Object.fromEntries(users.map((u) => [u.telegramId, u]));

            return res.json({
                activities: orders.map((o) => ({
                    type: "order", id: o.id, telegramId: o.odelegramId,
                    user: userMap[o.odelegramId] || null,
                    status: o.status, productName: o.product?.name || "?",
                    amount: o.finalAmount, quantity: o.quantity,
                    paymentMethod: o.paymentMethod, createdAt: o.createdAt,
                })),
                total,
            });
        }

        if (type === "wallet") {
            const where = {};
            if (req.query.txType) where.type = { in: req.query.txType.split(",") };
            if (search) {
                const userTerm = normalizeUsernameQuery(search);
                const codeTerm = normalizeOrderCodeQuery(search);
                const matchedUsers = userTerm
                    ? await prisma.user.findMany({
                        where: {
                            OR: [
                                { firstName: { contains: userTerm, mode: "insensitive" } },
                                { username: { contains: userTerm, mode: "insensitive" } },
                            ],
                        },
                        select: { telegramId: true },
                        take: 100,
                    }).catch(() => [])
                    : [];
                const tids = matchedUsers.map((u) => String(u.telegramId)).filter(Boolean);
                const walletOr = [{ odelegramId: { contains: userTerm || search } }];
                if (tids.length) walletOr.push({ odelegramId: { in: tids } });
                const matchedWallets = await prisma.wallet.findMany({
                    where: { OR: walletOr }, select: { id: true }, take: 100,
                });
                const orClauses = [
                    { description: { contains: search, mode: "insensitive" } },
                    { paymentRef: { contains: search, mode: "insensitive" } },
                    ...(codeTerm && codeTerm !== search ? [{ paymentRef: { contains: codeTerm, mode: "insensitive" } }] : []),
                    ...buildOrderIdSearchClauses(search, "orderId"),
                    ...buildOrderIdSearchClauses(search, "id"),
                ];
                if (matchedWallets.length) {
                    orClauses.push({ walletId: { in: matchedWallets.map((w) => w.id) } });
                }
                where.OR = orClauses;
            }

            const [txns, total] = await Promise.all([
                prisma.walletTransaction.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" } }),
                prisma.walletTransaction.count({ where }),
            ]);

            const walletIds = [...new Set(txns.map((t) => t.walletId).filter(Boolean))];
            const wallets = walletIds.length ? await prisma.wallet.findMany({ where: { id: { in: walletIds } } }) : [];
            const walletMap = Object.fromEntries(wallets.map((w) => [w.id, w]));

            const telegramIds = [...new Set(wallets.map((w) => w.odelegramId).filter(Boolean))];
            const users = telegramIds.length ? await prisma.user.findMany({ where: { telegramId: { in: telegramIds } }, select: { telegramId: true, firstName: true, username: true, vipLevel: true } }) : [];
            const userMap = Object.fromEntries(users.map((u) => [u.telegramId, u]));

            return res.json({
                activities: txns.map((t) => {
                    const wallet = walletMap[t.walletId];
                    return {
                        type: "wallet", id: t.id, telegramId: wallet?.odelegramId,
                        user: wallet ? (userMap[wallet.odelegramId] || null) : null,
                        txType: t.type, amount: t.amount,
                        balanceBefore: t.balanceBefore, balanceAfter: t.balanceAfter,
                        description: t.description, status: t.status, createdAt: t.createdAt,
                    };
                }),
                total,
            });
        }

        res.status(400).json({ error: "type phải là 'order' hoặc 'wallet'" });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Sidebar badges ───────────────────────────────────────────────────────────
router.get("/sidebar-badges", async (req, res) => {
    try {
        const complaints = await prisma.complaint.count({ where: { status: "OPEN" } }).catch(() => 0);
        res.json({ complaints });
    } catch (e) { res.json({ complaints: 0 }); }
});

// ─── Complaints / Tickets ──────────────────────────────────────────────────────
const COMPLAINT_STATUSES = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"];

router.get("/complaints", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 30);
        const where = {};
        if (req.query.status && COMPLAINT_STATUSES.includes(req.query.status)) where.status = req.query.status;
        if (req.query.search?.trim()) where.odelegramId = { contains: req.query.search.trim() };

        const [items, total, openCount] = await Promise.all([
            prisma.complaint.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" } }),
            prisma.complaint.count({ where }),
            prisma.complaint.count({ where: { status: "OPEN" } }),
        ]);
        res.json({ complaints: items, total, openCount });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/complaints/:id", async (req, res) => {
    try {
        const c = await prisma.complaint.findUnique({ where: { id: req.params.id } });
        if (!c) return res.status(404).json({ error: "Không tìm thấy khiếu nại" });
        res.json(c);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/complaints/:id/reply", async (req, res) => {
    try {
        const { message } = req.body;
        if (!message?.trim()) return res.status(400).json({ error: "message trống" });
        const c = await prisma.complaint.findUnique({ where: { id: req.params.id } });
        if (!c) return res.status(404).json({ error: "Không tìm thấy khiếu nại" });

        const messages = Array.isArray(c.messages) ? c.messages : [];
        messages.push({ from: "admin", text: message.trim(), at: new Date().toISOString() });
        await prisma.complaint.update({
            where: { id: c.id },
            data: { messages, status: c.status === "OPEN" ? "IN_PROGRESS" : c.status, updatedAt: new Date() },
        });

        // Gửi tin nhắn cho user qua bot (nếu có) — dùng HTML escape tránh vỡ Markdown khi có ký tự _ hoặc *
        if (_bot && c.odelegramId) {
            try {
                await _bot.telegram.sendMessage(
                    c.odelegramId,
                    `💬 <b>Phản hồi khiếu nại #${escapeHtml(String(c.id).slice(-6).toUpperCase())}</b>\n\n${escapeHtml(message.trim())}`,
                    { parse_mode: "HTML" }
                );
            } catch (err) { console.log("[complaint reply] notify fail:", err.message); }
        }
        logAction("web-admin", "COMPLAINT_REPLY", c.id, {});
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/complaints/:id/status", async (req, res) => {
    try {
        const { status } = req.body;
        if (!COMPLAINT_STATUSES.includes(status)) return res.status(400).json({ error: "Trạng thái không hợp lệ" });
        await prisma.complaint.update({ where: { id: req.params.id }, data: { status, updatedAt: new Date() } });
        logAction("web-admin", "COMPLAINT_STATUS", req.params.id, { status });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Quantity discounts (per-product tiers, stored in Setting JSON) ─────────────
const QTY_DISCOUNT_KEY = "quantity_discounts";

async function getQtyDiscountsMap() {
    const s = await prisma.setting.findUnique({ where: { key: QTY_DISCOUNT_KEY } });
    if (!s) return {};
    try { return JSON.parse(s.value) || {}; } catch { return {}; }
}

router.get("/quantity-discounts", async (req, res) => {
    try {
        const map = await getQtyDiscountsMap();
        const products = await prisma.product.findMany({
            where: { isActive: true },
            select: { id: true, name: true, price: true, currency: true },
            orderBy: { createdAt: "desc" },
        });
        res.json({
            products: products.map((p) => ({ ...p, tiers: map[p.id] || [] })),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/quantity-discounts/:productId", async (req, res) => {
    try {
        const { tiers } = req.body;
        if (!Array.isArray(tiers)) return res.status(400).json({ error: "tiers phải là mảng" });
        // Validate + normalize: { minQty, discountPercent }
        const clean = tiers
            .map((t) => ({ minQty: Math.max(1, Math.floor(Number(t.minQty) || 0)), discountPercent: Math.min(100, Math.max(0, Number(t.discountPercent) || 0)) }))
            .filter((t) => t.minQty > 1 && t.discountPercent > 0)
            .sort((a, b) => a.minQty - b.minQty);

        const map = await getQtyDiscountsMap();
        if (clean.length) map[req.params.productId] = clean;
        else delete map[req.params.productId];

        await prisma.setting.upsert({
            where: { key: QTY_DISCOUNT_KEY },
            update: { value: JSON.stringify(map) },
            create: { key: QTY_DISCOUNT_KEY, value: JSON.stringify(map) },
        });
        logAction("web-admin", "SET_QTY_DISCOUNT", req.params.productId, { tiers: clean.length });
        res.json({ ok: true, tiers: clean });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Reseller orders (orders placed via API) ────────────────────────────────────
router.get("/reseller-orders", async (req, res) => {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 30);
        const where = { source: "api" };
        if (req.query.status) where.status = req.query.status;
        if (req.query.search && String(req.query.search).trim()) {
            const s = String(req.query.search).trim();
            const userTerm = normalizeUsernameQuery(s);
            const codeTerm = normalizeOrderCodeQuery(s);
            where.OR = [
                { odelegramId: { contains: userTerm || s } },
                { paymentRef: { contains: s, mode: "insensitive" } },
                ...(codeTerm && codeTerm !== s ? [{ paymentRef: { contains: codeTerm, mode: "insensitive" } }] : []),
                ...buildOrderIdSearchClauses(s, "id"),
            ];
        }

        const [orders, total] = await Promise.all([
            prisma.order.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" }, include: { product: { select: { name: true } } } }),
            prisma.order.count({ where }),
        ]);
        res.json({
            orders: orders.map((o) => ({
                id: o.id, shortId: o.id.slice(-8).toUpperCase(),
                product: o.product?.name || o.productId,
                quantity: o.quantity, amount: o.finalAmount, currency: o.currency,
                status: o.status, paymentMethod: o.paymentMethod,
                telegramId: o.odelegramId, createdAt: o.createdAt,
            })),
            total,
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Scheduled broadcasts ───────────────────────────────────────────────────────
router.get("/scheduled-broadcasts", async (req, res) => {
    try {
        const items = await prisma.scheduledBroadcast.findMany({ orderBy: { scheduledAt: "asc" } });
        res.json({ broadcasts: items });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/scheduled-broadcasts", async (req, res) => {
    try {
        const { message, scheduledAt, vipOnly, minVip } = req.body;
        if (!message?.trim()) return res.status(400).json({ error: "message trống" });
        if (!scheduledAt) return res.status(400).json({ error: "scheduledAt bắt buộc" });
        const when = new Date(scheduledAt);
        if (isNaN(when.getTime())) return res.status(400).json({ error: "scheduledAt không hợp lệ" });

        const created = await prisma.scheduledBroadcast.create({
            data: {
                message: message.trim(),
                scheduledAt: when,
                vipOnly: !!vipOnly,
                minVip: Number(minVip) || 1,
                status: "SCHEDULED",
            },
        });
        logAction("web-admin", "SCHEDULE_BROADCAST", created.id, { scheduledAt: when.toISOString() });
        res.json({ ok: true, broadcast: created });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/scheduled-broadcasts/:id", async (req, res) => {
    try {
        await prisma.scheduledBroadcast.delete({ where: { id: req.params.id } });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Flash Sale (§1: web admin liệt kê + đóng + xoá) ────────────────────────────────
//
// Web admin chỉ ĐỌC và DỪNG, không TẠO đợt. Tạo đợt là wizard 5 bước trong bot
// (`/flashsale`) vì bước cuối của nó là nhắn tin cho toàn bộ khách hàng — một hành
// động không thu hồi được, và nó cần vòng gửi chạy trong cùng process đang giữ bot
// instance. Thêm nút "Tạo" ở đây là thêm một đường thứ hai dẫn tới cùng một hành
// động nguy hiểm đó, với ít bước kiểm tra hơn.

/** Số đợt tối đa trả về một lần. Mỗi đợt kèm một lượt đếm response nên đây là số query. */
const FLASH_SALE_WEB_MAX = 100;

router.get("/flash-sales", async (req, res) => {
    try {
        const status = String(req.query.status || "").toUpperCase();
        const take = Math.max(1, Math.min(FLASH_SALE_WEB_MAX, Number(req.query.take) || 50));
        const sales = await listFlashSales({ take, status: FLASH_STATUS[status] || null });
        // `flashSaleReport` đếm response cho từng đợt. Chạy song song chứ không tuần tự:
        // 50 đợt × một lượt đếm là 50 round-trip, và màn này admin mở ra để nhìn ngay.
        const reports = await Promise.all(sales.map((s) => flashSaleReport(s)));
        res.json({ flashSales: reports, statuses: FLASH_STATUS, liveStatuses: LIVE_STATUSES });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/flash-sales/pickable-products", async (req, res) => {
    try {
        const products = await pickableProducts();
        res.json({
            products: products.map((p) => ({
                id: p.id,
                name: p.name,
                code: p.code,
                price: Number(p.price) || 0,
                currency: p.currency || "VND",
                deliveryMode: p.deliveryMode,
                isTotalDiscount: isTotalDiscountProduct(p),
            })),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/flash-sales", async (req, res) => {
    try {
        const {
            productId,
            targetProfileId = null,
            discountPct,
            validityMinutes = 60,
            maxSlots = 0,
            sendBroadcast = true,
            guideText = null,
        } = req.body || {};

        if (!productId) return res.status(400).json({ error: "Vui lòng chọn sản phẩm" });
        const pct = Number(discountPct);
        if (!pct || pct < 1 || pct > 90) return res.status(400).json({ error: "Mức giảm giá phải từ 1% đến 90%" });

        // Tìm sản phẩm theo id hoặc code
        let product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product && productId === "__API_KEY__") {
            product = await prisma.product.findUnique({ where: { code: "__API_KEY__" } });
        }
        if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm" });

        let productName = product.name;
        const normProfileId = targetProfileId !== null && targetProfileId !== undefined && targetProfileId !== ""
            ? Number(targetProfileId)
            : null;

        if (normProfileId !== null) {
            const pcfg = await getProfileConfig(normProfileId).catch(() => null);
            if (pcfg?.profileName) {
                productName = `${product.name} (${pcfg.profileName})`;
            } else {
                productName = `${product.name} (Server #${normProfileId})`;
            }
        }

        const now = Date.now();
        const sale = await createFlashSale({
            productId: product.id,
            productName,
            discountPct: pct,
            validityMinutes: Math.max(1, Number(validityMinutes) || 60),
            maxSlots: Math.max(0, Number(maxSlots) || 0),
            targetProfileId: normProfileId,
            adminId: "web-admin",
            now,
            broadcast: sendBroadcast,
            guideText: guideText ? String(guideText).trim() : null,
        });

        if (!sendBroadcast) {
            // `createFlashSale` đã ghi OPEN atomically; không update SENDING→OPEN ở đây.
        } else if (_bot) {
            runFlashSaleSend(_bot, sale.id).catch((err) => {
                console.error("Flash sale send error:", err);
            });
        }

        logAction("web-admin", "FLASHSALE_CREATE", productName, {
            saleId: sale.id, discountPct: pct, targetProfileId: normProfileId, sendBroadcast,
        });

        const report = await flashSaleReport(await getFlashSale(sale.id));
        res.json({ ok: true, flashSale: report });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

router.get("/flash-sales/:id", async (req, res) => {
    try {
        const sale = await getFlashSale(req.params.id);
        if (!sale) return res.status(404).json({ error: "Không tìm thấy đợt này" });
        res.json({ flashSale: await flashSaleReport(sale) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Đóng đợt = ngừng nhận THÊM. Ưu đãi của khách ĐÃ nhận vẫn sống tới hết hạn của họ
 * (§8). Đây là nút admin nên dùng khi muốn dừng một đợt đang chạy.
 */
router.post("/flash-sales/:id/close", async (req, res) => {
    try {
        const sale = await getFlashSale(req.params.id);
        if (!sale) return res.status(404).json({ error: "Không tìm thấy đợt này" });
        const changed = await closeFlashSale(req.params.id, { reason: "web_admin" });
        // `changed === false` không phải lỗi: đợt đã đóng rồi, và báo 500 sẽ khiến UI
        // hiện "thất bại" cho một trạng thái vốn đã là trạng thái admin muốn.
        logAction("web-admin", "FLASHSALE_CLOSE", sale.productName || sale.id, {
            saleId: sale.id, reason: "web_admin", alreadyClosed: !changed,
        });
        res.json({ ok: true, changed, flashSale: await flashSaleReport(await getFlashSale(req.params.id)) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Xoá đợt VÀ mọi claim của khách (§8). Không hoàn tiền, không thu hồi gì — ưu đãi
 * đang sống của khách biến mất ngay. Vì vậy UI phải hỏi lại, và endpoint trả kèm số
 * claim đã bị gỡ để admin thấy hậu quả thật của cú bấm.
 */
router.delete("/flash-sales/:id", async (req, res) => {
    try {
        const sale = await getFlashSale(req.params.id);
        if (!sale) return res.status(404).json({ error: "Không tìm thấy đợt này" });
        const wasLive = LIVE_STATUSES.includes(sale.status);
        const acceptedBefore = Number(sale.acceptedCount) || 0;
        const removed = await deleteFlashSale(req.params.id);
        logAction("web-admin", "FLASHSALE_DELETE", sale.productName || sale.id, {
            saleId: sale.id, responsesDeleted: removed.responses, wasLive, acceptedBefore,
        });
        res.json({ ok: true, deleted: removed, wasLive, acceptedBefore });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── SePay / Bank debug ─────────────────────────────────────────────────────────
router.get("/sepay/debug", async (req, res) => {
    try {
        const config = getBankHistoryConfig();
        let transactions = [];
        let fetchError = null;
        try {
            transactions = await fetchBankHistory(config);
        } catch (err) { fetchError = err.message; }

        const recentPending = await prisma.order.findMany({
            where: { status: "PENDING", paymentMethod: "vietqr" },
            orderBy: { createdAt: "desc" }, take: 20,
            select: { id: true, finalAmount: true, createdAt: true, paymentRef: true },
        });

        res.json({
            config: {
                enabled: config.enabled,
                baseUrl: config.baseUrl ? config.baseUrl.replace(/\/[^/]*$/, "/***") : "",
                hasToken: !!config.token,
                accountNo: config.accountNo,
                accountName: config.accountName,
                intervalMs: config.intervalMs,
            },
            // Trạng thái SePay (bank dự phòng chạy song song qua webhook push).
            sepay: {
                enabled: !!getSepayApiKeySync(),
                webhookUrl: "/webhook/ipn?provider=sepay",
            },
            fetchError,
            transactionCount: transactions.length,
            transactions: transactions.slice(0, 30),
            pendingOrders: recentPending.map((o) => ({
                shortId: o.id.slice(-8).toUpperCase(),
                expectContent: `SHOP${o.id.slice(-8).toUpperCase()}`,
                amount: o.finalAmount, createdAt: o.createdAt,
            })),
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Database viewer (read-only) ────────────────────────────────────────────────
const DB_ALLOWED = ["users", "products", "orders", "stockItems", "wallets", "walletTransactions", "coupons", "giftCodes", "giftCodeRedemptions", "issuedApiKeys", "categories", "complaints", "auditLogs", "userLogs", "referrals", "referralEvents", "redeemRequests", "vipLevels", "settings", "scheduledBroadcasts"];

router.get("/db/collections", async (req, res) => {
    try {
        const counts = {};
        await Promise.all(DB_ALLOWED.map(async (name) => {
            const model = COLLECTION_TO_MODEL[name];
            if (model && prisma[model]) {
                counts[name] = await prisma[model].count().catch(() => 0);
            }
        }));
        res.json({ collections: DB_ALLOWED.map((name) => ({ name, count: counts[name] ?? 0 })) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/db/collections/:collection", async (req, res) => {
    try {
        const name = req.params.collection;
        if (!DB_ALLOWED.includes(name)) return res.status(400).json({ error: "Collection không được phép" });
        const model = COLLECTION_TO_MODEL[name];
        if (!model || !prisma[model]) return res.status(400).json({ error: "Collection không tồn tại" });

        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Number(req.query.limit) || 25);
        // Một số model (settings, vipLevels) KHÔNG có field createdAt → orderBy cứng gây lỗi 500.
        const NO_CREATED_AT = new Set(["setting", "vipLevel"]);
        const orderBy = NO_CREATED_AT.has(model) ? undefined : { createdAt: "desc" };
        const [docs, total] = await Promise.all([
            prisma[model].findMany({ skip: (page - 1) * limit, take: limit, ...(orderBy ? { orderBy } : {}) }),
            prisma[model].count(),
        ]);
        // Mask sensitive fields
        const masked = docs.map((d) => {
            const copy = { ...d };
            if (copy.payload && String(copy.payload).length > 80) copy.payload = String(copy.payload).slice(0, 80) + "…";
            // Key sk-* là bí mật của khách — che ở trình xem DB (trang "Cửa hàng
            // API key" mới là nơi xem đầy đủ, có kiểm soát).
            if (name === "issuedApiKeys" && copy.key) copy.key = maskIssuedKey(copy.key);
            if (name === "orders" && copy.deliveryContent) {
                copy.deliveryContent = "[REDACTED_DELIVERY_CONTENT]";
            }
            if (name === "stockItems" && copy.content) {
                copy.content = copy.isSold ? "[REDACTED_SOLD_STOCK]" : "[REDACTED_UNSOLD_STOCK]";
            }
            if (name === "settings" && copy.key) {
                if (isSecretSettingKey(copy.key) && copy.value) {
                    copy.value = maskIssuedKey(copy.value);
                } else if (copy.key === "GPT2API_PROFILES" && copy.value) {
                    copy.value = String(copy.value).replace(/"adminToken"\s*:\s*"([^"]+)"/g, (_m, tok) => `"adminToken":"${maskIssuedKey(tok)}"`);
                } else if (copy.key === "api_providers" && copy.value) {
                    copy.value = String(copy.value).replace(/"apiKey"\s*:\s*"([^"]+)"/g, (_m, tok) => `"apiKey":"${maskIssuedKey(tok)}"`);
                } else if (copy.key === "seller_api_keys" && copy.value) {
                    copy.value = String(copy.value)
                        .replace(/"(key|secret|token|keyHash)"\s*:\s*"([^"]+)"/g, (_m, fld, tok) => `"${fld}":"${maskIssuedKey(tok)}"`)
                        .replace(/\bsk_[A-Za-z0-9_-]{8,}\b/g, (tok) => maskIssuedKey(tok));
                } else if (isHiddenSettingKey(copy.key) && copy.value) {
                    copy.value = "[REDACTED_HIDDEN_SETTING]";
                }
            }
            return copy;
        });
        res.json({ documents: masked, total, page, limit });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
