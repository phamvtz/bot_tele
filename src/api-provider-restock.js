import { parseApiCallConfig, extractProviderUnitCost } from "./api-provider.js";
import { getApiCallStockCounts, getApiCallCatalogSnapshot } from "./api-provider-stock.js";
import { broadcastStockNotify, broadcastLowStockNotify } from "./broadcast.js";
import { filterProductsByVisibleCategories } from "./catalog-visibility.js";
import { getHiddenCategoryIds, invalidateCategoryCache } from "./category.js";
import { escapeHtml, renderTelegramEmoji } from "./bot-ui/format.js";
import { DEFAULT_ICONS, getMenuIconIds, getMenuIcons, iconOf } from "./menu-config.js";
import { getUsdVndRate } from "./payment/crypto.js";
import { sendLog } from "./lib/logger.js";
import { getProductTranslations, setProductTranslation } from "./product-i18n.js";

export const RESTOCK_SNAPSHOT_SETTING_KEY = "api_stock_restock_snapshot";
export const DEFAULT_API_STOCK_NOTIFY_INTERVAL_SEC = 30;
export const MIN_API_STOCK_NOTIFY_INTERVAL_SEC = 15;
export const MAX_API_STOCK_NOTIFY_INTERVAL_SEC = 3600;
export const DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE = 1;
export const DEFAULT_API_STOCK_NOTIFY_COOLDOWN_SEC = 180;
export const MIN_API_STOCK_NOTIFY_COOLDOWN_SEC = 0;
export const MAX_API_STOCK_NOTIFY_COOLDOWN_SEC = 86400;
export const DEFAULT_LOW_STOCK_USER_THRESHOLD = 5;
export const MIN_LOW_STOCK_USER_THRESHOLD = 2;
export const MAX_LOW_STOCK_USER_THRESHOLD = 1000;

const CONFIG_CACHE_TTL_MS = 10_000;
let _configCache = null;
let _configCacheAt = 0;
let _activeWatcher = null;

function clampInt(raw, min, max, fallback) {
    if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
    const num = Math.floor(Number(raw));
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
}

export function invalidateApiStockNotifyConfig() {
    _configCache = null;
    _configCacheAt = 0;
}

export async function getApiStockNotifyConfig({ prisma, env = process.env, now = () => Date.now() } = {}) {
    const ts = now();
    if (_configCache && ts - _configCacheAt < CONFIG_CACHE_TTL_MS) {
        return _configCache;
    }

    const keys = [
        "API_STOCK_NOTIFY_ENABLED",
        "API_STOCK_NOTIFY_MIN_INCREASE",
        "API_STOCK_NOTIFY_INTERVAL_SEC",
        "API_STOCK_NOTIFY_COOLDOWN_SEC",
        "LOW_STOCK_USER_NOTIFY_ENABLED",
        "LOW_STOCK_USER_NOTIFY_THRESHOLD",
        "API_PRICE_DRIFT_WARN_ENABLED",
        "API_AUTO_DISABLE_ON_LOSS",
        "API_AUTO_SYNC_NAME_ENABLED",
    ];
    const dbMap = {};
    if (prisma?.setting?.findMany) {
        try {
            const rows = await prisma.setting.findMany({ where: { key: { in: keys } } });
            for (const row of rows || []) {
                if (row?.key) dbMap[row.key] = row.value;
            }
        } catch {}
    }

    const rawEnabled = dbMap.API_STOCK_NOTIFY_ENABLED ?? env.API_STOCK_NOTIFY_ENABLED ?? "true";
    const enabled = String(rawEnabled).trim().toLowerCase() !== "false";
    const minIncrease = clampInt(
        dbMap.API_STOCK_NOTIFY_MIN_INCREASE ?? env.API_STOCK_NOTIFY_MIN_INCREASE,
        1,
        100_000,
        DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE,
    );
    const intervalSec = clampInt(
        dbMap.API_STOCK_NOTIFY_INTERVAL_SEC ?? env.API_STOCK_NOTIFY_INTERVAL_SEC,
        MIN_API_STOCK_NOTIFY_INTERVAL_SEC,
        MAX_API_STOCK_NOTIFY_INTERVAL_SEC,
        DEFAULT_API_STOCK_NOTIFY_INTERVAL_SEC,
    );
    const cooldownSec = clampInt(
        dbMap.API_STOCK_NOTIFY_COOLDOWN_SEC ?? env.API_STOCK_NOTIFY_COOLDOWN_SEC,
        MIN_API_STOCK_NOTIFY_COOLDOWN_SEC,
        MAX_API_STOCK_NOTIFY_COOLDOWN_SEC,
        DEFAULT_API_STOCK_NOTIFY_COOLDOWN_SEC,
    );
    const rawLowEnabled = dbMap.LOW_STOCK_USER_NOTIFY_ENABLED ?? env.LOW_STOCK_USER_NOTIFY_ENABLED ?? "true";
    const lowStockEnabled = String(rawLowEnabled).trim().toLowerCase() !== "false";
    const lowStockThreshold = clampInt(
        dbMap.LOW_STOCK_USER_NOTIFY_THRESHOLD ?? env.LOW_STOCK_USER_NOTIFY_THRESHOLD,
        MIN_LOW_STOCK_USER_THRESHOLD,
        MAX_LOW_STOCK_USER_THRESHOLD,
        DEFAULT_LOW_STOCK_USER_THRESHOLD,
    );

    const rawPriceDrift = dbMap.API_PRICE_DRIFT_WARN_ENABLED ?? env.API_PRICE_DRIFT_WARN_ENABLED ?? "true";
    const priceDriftEnabled = String(rawPriceDrift).trim().toLowerCase() !== "false";
    const rawAutoDisableLoss = dbMap.API_AUTO_DISABLE_ON_LOSS ?? env.API_AUTO_DISABLE_ON_LOSS ?? "false";
    const autoDisableOnLoss = String(rawAutoDisableLoss).trim().toLowerCase() === "true";
    const rawAutoSyncName = dbMap.API_AUTO_SYNC_NAME_ENABLED ?? env.API_AUTO_SYNC_NAME_ENABLED ?? "true";
    const autoSyncNameEnabled = String(rawAutoSyncName).trim().toLowerCase() !== "false";

    _configCache = {
        enabled,
        minIncrease,
        intervalSec,
        cooldownSec,
        lowStockEnabled,
        lowStockThreshold,
        priceDriftEnabled,
        autoDisableOnLoss,
        autoSyncNameEnabled,
    };
    _configCacheAt = ts;
    return _configCache;
}

/**
 * Làm sạch tên sản phẩm từ nguồn API trước khi tự đồng bộ tên sang shop:
 * gỡ các cụm cặp giá gốc gắn trong tên như `120K/4.8$`, `90K/3.5$`, `13000/0.5`, `$4.8/120K`
 * để không làm lộ giá nhập thấp hơn giá bán trên nút sản phẩm của shop.
 */
export function sanitizeUpstreamProductName(rawName) {
    let s = String(rawName || "").trim();
    if (!s) return "";
    s = s.replace(
        /\s*\(?\s*(?:\d+(?:[.,]\d+)?\s*(?:k|đ|d|vnd)?\s*\/\s*\$?\s*\d+(?:[.,]\d+)?\s*\$?|\$\s*\d+(?:[.,]\d+)?\s*\/\s*\d+(?:[.,]\d+)?\s*(?:k|đ|d|vnd)?)\s*\)?/gi,
        " ",
    );
    return s.replace(/\s{2,}/g, " ").trim();
}

/**
 * Tự động đồng bộ tên sản phẩm khi nhà cung cấp API đổi tên (vd. Bunnies đổi 7D → 25D Warranty).
 * - Lần đầu thấy sản phẩm: chỉ ghi mốc `upstreamName` vào snapshot, KHÔNG ghi đè tên admin đã đặt.
 * - Khi `upstreamName` từ nguồn thay đổi so với mốc trước đó: tự làm sạch cặp giá nguồn,
 *   cập nhật `product.name` + bản dịch `en`/`zh`, xóa cache danh mục và nhắn báo Admin.
 */
export async function syncUpstreamProductNames({
    prisma,
    bot = null,
    products = [],
    itemById = new Map(),
    nextSnapshot = {},
    cfg = {},
    now = () => Date.now(),
    env = process.env,
} = {}) {
    const out = { checked: 0, renamed: [], snapshotChanged: false };
    if (!itemById || itemById.size === 0 || !products?.length) return out;

    const ts = now();
    const adminIds = getAdminIds(env);
    let translationsCache = null;

    for (const product of products) {
        const upItem = itemById.get(product.id);
        if (!upItem) continue;
        const rawUpName = String(upItem.name ?? upItem.title ?? upItem.product_name ?? "").trim();
        if (!rawUpName) continue;

        out.checked += 1;
        const entry = nextSnapshot[product.id];
        const prevUpName = String(entry?.upstreamName || "").trim();

        if (!prevUpName) {
            if (entry) {
                entry.upstreamName = rawUpName;
            } else {
                nextSnapshot[product.id] = { stock: 0, updatedAt: ts, upstreamName: rawUpName };
            }
            out.snapshotChanged = true;
            continue;
        }

        if (prevUpName === rawUpName) continue;

        // Nguồn vừa đổi tên thực sự!
        if (entry) {
            entry.upstreamName = rawUpName;
        } else {
            nextSnapshot[product.id] = { stock: 0, updatedAt: ts, upstreamName: rawUpName };
        }
        out.snapshotChanged = true;

        if (!cfg.autoSyncNameEnabled) continue;

        const cleanName = sanitizeUpstreamProductName(rawUpName);
        if (!cleanName || cleanName === product.name) continue;

        const oldName = product.name;
        if (prisma?.product?.update) {
            try {
                await prisma.product.update({ where: { id: product.id }, data: { name: cleanName } });
                product.name = cleanName;
                invalidateCategoryCache();
            } catch (err) {
                console.error(`[api-restock] auto sync name failed for ${product.id}:`, err.message);
                continue;
            }
        } else {
            product.name = cleanName;
        }

        // Đồng bộ tên trong bản dịch EN/ZH để khách nước ngoài không thấy tên/bảo hành cũ
        try {
            if (!translationsCache) {
                translationsCache = await getProductTranslations().catch(() => ({}));
            }
            const curTrans = translationsCache?.[product.id];
            if (curTrans && typeof curTrans === "object") {
                const nextTrans = { ...curTrans };
                if (nextTrans.en?.name) nextTrans.en = { ...nextTrans.en, name: cleanName };
                if (nextTrans.zh?.name) {
                    const nextZh = { ...nextTrans.zh };
                    delete nextZh.name;
                    nextTrans.zh = nextZh;
                }
                await setProductTranslation(product.id, nextTrans).catch(() => {});
            }
        } catch {}

        const parsedCfg = parseApiCallConfig(product);
        const unitInfo = extractProviderUnitCost(upItem, { apiFormat: parsedCfg?.apiFormat || "standard" });
        const costHint = unitInfo?.unitCost
            ? `${Math.round(unitInfo.unitCost).toLocaleString("vi-VN")} ${unitInfo.unit || "VND"}`
            : "—";

        out.renamed.push({ id: product.id, oldName, newName: cleanName, rawUpstreamName: rawUpName });

        const text = (
            `🔄 <b>ĐÃ TỰ ĐỔI TÊN SẢN PHẨM THEO NGUỒN API</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `📛 <b>Tên cũ:</b> <s>${escapeHtml(oldName)}</s>\n` +
            `✅ <b>Tên mới:</b> <b>${escapeHtml(cleanName)}</b>\n` +
            `🌐 <b>Tên gốc nguồn:</b> <code>${escapeHtml(rawUpName)}</code>\n` +
            `💵 <b>Giá bán:</b> ${Number(product.price || 0).toLocaleString("vi-VN")}đ · <b>Giá nguồn:</b> ${escapeHtml(costHint)}\n` +
            `\n💡 <i>Kiểm tra lại mô tả bảo hành & giá bán nếu nguồn đổi gói bảo hành.</i>`
        );
        if (bot?.telegram && adminIds.length) {
            await Promise.allSettled(
                adminIds.map((id) =>
                    bot.telegram.sendMessage(id, text, { parse_mode: "HTML", disable_web_page_preview: true }),
                ),
            );
        }
        sendLog("INFO", `🔄 Tự đổi tên SP API: "${oldName}" → "${cleanName}" (nguồn: ${rawUpName})`);
    }

    return out;
}

const PRICE_DRIFT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const _priceDriftAlertState = new Map();

/**
 * Tận dụng dữ liệu catalog đã kéo sẵn trong vòng poll tồn kho (0 thêm request HTTP)
 * để phát hiện nguồn tăng giá vượt giá bán (nguy cơ bán lỗ) hoặc tăng >10% so với giá vốn.
 */
export async function checkUpstreamPriceDrift({
    prisma,
    bot = null,
    products = [],
    itemById = new Map(),
    cfg = {},
    priceAlertState = _priceDriftAlertState,
    now = () => Date.now(),
    usdVndRate = undefined,
    env = process.env,
} = {}) {
    const out = { checked: 0, lossAlerts: 0, spikeAlerts: 0, autoDisabled: 0 };
    if (!cfg.priceDriftEnabled || !itemById || itemById.size === 0) return out;

    const ts = now();
    const rate = Number(usdVndRate) > 0 ? Number(usdVndRate) : (getUsdVndRate() || 26000);
    const adminIds = getAdminIds(env);

    for (const product of products) {
        const upItem = itemById.get(product.id);
        if (!upItem) continue;
        const parsedCfg = parseApiCallConfig(product);
        const unitInfo = extractProviderUnitCost(upItem, { apiFormat: parsedCfg?.apiFormat || "standard" });
        if (!unitInfo || !Number.isFinite(unitInfo.unitCost) || unitInfo.unitCost <= 0) continue;

        let upstreamVnd = null;
        const u = String(unitInfo.unit || "VND").toUpperCase();
        if (u === "VND" || u === "") upstreamVnd = Math.round(unitInfo.unitCost);
        else if (u === "USDT" || u === "USD") upstreamVnd = Math.round(unitInfo.unitCost * rate);
        else continue; // credits không quy đổi trực tiếp sang VND ở đây

        const sellCurrency = String(product.currency || "VND").toUpperCase();
        const sellVnd = sellCurrency === "USD" || sellCurrency === "USDT"
            ? Math.round(Number(product.price || 0) * rate)
            : Math.round(Number(product.price || 0));
        if (sellVnd <= 0) continue;

        out.checked += 1;
        const storedCostVnd = Number(product.costPrice) > 0 ? Math.round(Number(product.costPrice)) : 0;
        const isLoss = upstreamVnd >= sellVnd;
        const isSpike = !isLoss && storedCostVnd > 0 && upstreamVnd >= Math.round(storedCostVnd * 1.10);
        if (!isLoss && !isSpike) continue;

        const alertKey = `${product.id}:${isLoss ? "loss" : "spike"}:${upstreamVnd}`;
        const prevAt = priceAlertState.get(alertKey) || 0;
        if (prevAt > 0 && ts - prevAt < PRICE_DRIFT_COOLDOWN_MS) continue;
        priceAlertState.set(alertKey, ts);

        let disabledNow = false;
        if (isLoss && cfg.autoDisableOnLoss && prisma?.product?.update) {
            try {
                await prisma.product.update({ where: { id: product.id }, data: { isActive: false } });
                invalidateCategoryCache();
                disabledNow = true;
                out.autoDisabled += 1;
            } catch {}
        }

        if (isLoss) out.lossAlerts += 1;
        else out.spikeAlerts += 1;

        const diffText = isLoss
            ? `⚠️ <b>Lỗ ước tính:</b> <b>-${(upstreamVnd - sellVnd).toLocaleString("vi-VN")}đ/đơn</b>`
            : `📈 <b>Giá gốc tăng:</b> ${storedCostVnd.toLocaleString("vi-VN")}đ → <b>${upstreamVnd.toLocaleString("vi-VN")}đ</b> (+${Math.round(((upstreamVnd - storedCostVnd) / storedCostVnd) * 100)}%)`;

        const text = (
            `${isLoss ? "🚨 <b>CẢNH BÁO BÁN LỖ SẢN PHẨM API</b>" : "📈 <b>GIÁ GỐC NGUỒN API VỪA TĂNG</b>"}\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `📦 <b>Sản phẩm:</b> <b>${escapeHtml(product.name)}</b>\n` +
            `💵 <b>Giá bán hiện tại:</b> <b>${sellVnd.toLocaleString("vi-VN")}đ</b>\n` +
            `🏷️ <b>Giá gốc mới từ nguồn:</b> <b>${upstreamVnd.toLocaleString("vi-VN")}đ</b>\n` +
            `${diffText}\n` +
            (disabledNow ? `\n🛑 <i>Đã tự động TẮT mở bán sản phẩm này để chống lỗ.</i>` : `\n💡 <i>Vào Admin → Sản phẩm → Đồng bộ API / cập nhật lại giá bán.</i>`)
        );

        if (bot?.telegram && adminIds.length) {
            await Promise.allSettled(
                adminIds.map((id) =>
                    bot.telegram.sendMessage(id, text, { parse_mode: "HTML", disable_web_page_preview: true }),
                ),
            );
        }
        sendLog("WARN", `${isLoss ? "🚨 Bán lỗ API" : "📈 Giá nguồn tăng"}: ${product.name} (bán ${sellVnd}đ, nguồn ${upstreamVnd}đ${disabledNow ? ", đã tự ẩn" : ""})`);
    }

    return out;
}

export function parseStockSnapshot(raw) {
    if (!raw) return {};
    let obj = raw;
    if (typeof raw === "string") {
        try { obj = JSON.parse(raw); } catch { return {}; }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};

    const out = {};
    for (const [id, entry] of Object.entries(obj)) {
        if (!id || !entry || typeof entry !== "object") continue;
        const stock = Number(entry.stock);
        if (!Number.isFinite(stock) || stock < 0) continue;
        const normalized = {
            stock: Math.floor(stock),
            updatedAt: Number(entry.updatedAt) || 0,
        };
        if (entry.lowStockNotified) {
            normalized.lowStockNotified = true;
        }
        const lowAt = Number(entry.lowStockNotifiedAt) || 0;
        if (lowAt > 0) {
            normalized.lowStockNotifiedAt = lowAt;
        }
        if (typeof entry.upstreamName === "string" && entry.upstreamName.trim()) {
            normalized.upstreamName = entry.upstreamName.trim();
        }
        out[id] = normalized;
    }
    return out;
}

/**
 * Hàm thuần so sánh tồn kho API mới với snapshot trước đó.
 * - Lần đầu thấy sản phẩm: lưu baseline, không gửi thông báo (tránh spam khi bật lần đầu).
 * - Lỗi/null từ provider: bỏ qua, giữ nguyên mốc cũ.
 * - Tồn kho giảm: cập nhật mốc xuống theo số mới; nếu vừa rơi từ >= lowStockThreshold xuống 1..(threshold-1) thì phát cảnh báo sắp hết hàng.
 * - Tồn kho tăng >= minIncrease: phát sự kiện lên hàng và cập nhật mốc mới; khi lên lại >= lowStockThreshold thì mở khóa cảnh báo sắp hết cho lần giảm sau.
 * - Tồn kho tăng nhẹ < minIncrease: giữ mốc thấp cũ để các lần tăng nhỏ cộng dồn đạt ngưỡng.
 */
export function evaluateApiStockSnapshots({
    products = [],
    stockById = new Map(),
    prevSnapshot = {},
    minIncrease = DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE,
    lowStockThreshold = 0,
    lowStockCooldownMs = 0,
    now = Date.now(),
} = {}) {
    const threshold = Math.max(1, Math.floor(Number(minIncrease) || DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE));
    const lowThreshold = Math.floor(Number(lowStockThreshold) || 0);
    const nextSnapshot = { ...prevSnapshot };
    const restocked = [];
    const lowStock = [];
    let changed = false;

    for (const product of products || []) {
        if (!product?.id) continue;
        const raw = stockById instanceof Map ? stockById.get(product.id) : stockById?.[product.id];
        if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) continue;

        const currentStock = Math.max(0, Math.floor(Number(raw)));
        const prevEntry = nextSnapshot[product.id];

        if (!prevEntry || !Number.isFinite(Number(prevEntry.stock))) {
            const firstEntry = { stock: currentStock, updatedAt: now };
            if (lowThreshold >= 2 && currentStock > 0 && currentStock < lowThreshold) {
                firstEntry.lowStockNotified = true;
                firstEntry.lowStockNotifiedAt = now;
            }
            nextSnapshot[product.id] = firstEntry;
            changed = true;
            continue;
        }

        const previousStock = Math.max(0, Math.floor(Number(prevEntry.stock)));
        const diff = currentStock - previousStock;
        const prevNotified = Boolean(prevEntry.lowStockNotified);
        const prevLowAt = Number(prevEntry.lowStockNotifiedAt) || 0;
        const prevUpName = typeof prevEntry.upstreamName === "string" && prevEntry.upstreamName.trim()
            ? prevEntry.upstreamName.trim()
            : "";

        if (diff >= threshold) {
            const nextEntry = { stock: currentStock, updatedAt: now, ...(prevUpName ? { upstreamName: prevUpName } : {}) };
            if (lowThreshold >= 2 && currentStock >= lowThreshold) {
                if (prevLowAt > 0) nextEntry.lowStockNotifiedAt = prevLowAt;
            } else {
                if (prevNotified) nextEntry.lowStockNotified = true;
                if (prevLowAt > 0) nextEntry.lowStockNotifiedAt = prevLowAt;
            }
            nextSnapshot[product.id] = nextEntry;
            changed = true;
            restocked.push({
                product,
                previousStock,
                currentStock,
                addedCount: diff,
            });
        } else if (currentStock < previousStock) {
            const nextEntry = { stock: currentStock, updatedAt: now, ...(prevUpName ? { upstreamName: prevUpName } : {}) };
            if (lowThreshold >= 2 && currentStock >= lowThreshold) {
                if (prevLowAt > 0) nextEntry.lowStockNotifiedAt = prevLowAt;
            } else if (
                lowThreshold >= 2
                && currentStock > 0
                && currentStock < lowThreshold
                && previousStock >= lowThreshold
                && !prevNotified
                && (!lowStockCooldownMs || !prevLowAt || (now - prevLowAt) >= lowStockCooldownMs)
            ) {
                nextEntry.lowStockNotified = true;
                nextEntry.lowStockNotifiedAt = now;
                lowStock.push({ product, previousStock, currentStock });
            } else {
                if (prevNotified) nextEntry.lowStockNotified = true;
                if (prevLowAt > 0) nextEntry.lowStockNotifiedAt = prevLowAt;
            }
            nextSnapshot[product.id] = nextEntry;
            changed = true;
        } else if (lowThreshold >= 2 && currentStock >= lowThreshold && prevNotified) {
            const nextEntry = { stock: previousStock, updatedAt: prevEntry.updatedAt || now, ...(prevUpName ? { upstreamName: prevUpName } : {}) };
            if (prevLowAt > 0) nextEntry.lowStockNotifiedAt = prevLowAt;
            nextSnapshot[product.id] = nextEntry;
            changed = true;
        }
    }

    return { nextSnapshot, restocked, lowStock, changed };
}

function getProviderLabel(product) {
    const cfg = parseApiCallConfig(product);
    if (!cfg?.baseUrl) return "";
    try {
        return new URL(cfg.baseUrl).hostname || cfg.baseUrl;
    } catch {
        return cfg.baseUrl;
    }
}

export function getAdminIds(env = process.env) {
    return String(env.ADMIN_IDS || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
}

export async function notifyAdminsApiRestock({
    telegram,
    product,
    previousStock,
    currentStock,
    addedCount,
    botUsername = "",
    adminIds = getAdminIds(),
} = {}) {
    if (!telegram?.sendMessage || !adminIds.length || !product?.id) return { sentCount: 0 };

    const safeName = escapeHtml(product.name || product.id);
    const host = getProviderLabel(product);
    const productUrl = botUsername ? `https://t.me/${botUsername}?start=product_${product.id}` : null;

    const [menuIcons, menuIconIds] = await Promise.all([
        getMenuIcons().catch(() => ({})),
        getMenuIconIds().catch(() => ({})),
    ]);
    const restockIcon = (action) => renderTelegramEmoji(
        menuIcons?.[action] ?? iconOf(action) ?? DEFAULT_ICONS[action] ?? "",
        menuIconIds?.[action] ?? null,
    );

    let text = `${restockIcon("STOCK_IMPORT_OK")} <b>Nguồn API vừa lên hàng!</b>\n\n`
        + `${restockIcon("STOCK_IMPORT_PRODUCT")} <b>Sản phẩm:</b> ${safeName}\n`
        + `${restockIcon("STOCK_IMPORT_ADDED")} <b>Thêm:</b> +${addedCount} (từ ${previousStock} → <b>${currentStock}</b>)\n`
        + `${restockIcon("STOCK_IMPORT_TOTAL")} <b>Tồn kho hiện tại:</b> <b>${currentStock}</b>`;
    if (host) {
        text += `\n🌐 <b>Nguồn:</b> <code>${escapeHtml(host)}</code>`;
    }

    const btnIconId = menuIconIds?.LIST_PRODUCTS;
    const replyMarkup = productUrl
        ? {
            inline_keyboard: [[{
                text: btnIconId
                    ? "Xem sản phẩm"
                    : `${menuIcons?.LIST_PRODUCTS ?? iconOf("LIST_PRODUCTS") ?? ""} Xem sản phẩm`.trim(),
                url: productUrl,
                ...(btnIconId ? { icon_custom_emoji_id: btnIconId } : {}),
            }]],
        }
        : undefined;

    const results = await Promise.allSettled(
        adminIds.map((adminId) => telegram.sendMessage(adminId, text, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        })),
    );
    const sentCount = results.filter((r) => r.status === "fulfilled").length;
    return { sentCount };
}

async function resolveBotUsername(bot) {
    let username = bot?.botInfo?.username || process.env.TELEGRAM_BOT_USERNAME || "";
    if (!username && bot?.telegram?.getMe) {
        try {
            const me = await bot.telegram.getMe();
            username = me?.username || "";
        } catch {}
    }
    return username;
}

export async function pollApiStockRestockOnce({
    prisma,
    bot,
    fetchStockCounts = null,
    fetchCatalogSnapshot = (prods) => getApiCallCatalogSnapshot(prods, { fresh: true, timeoutMs: 10_000, logErrors: true }),
    getHiddenCategories = () => getHiddenCategoryIds().catch(() => new Set()),
    broadcastNotify = broadcastStockNotify,
    broadcastLowStock = broadcastLowStockNotify,
    notifyAdmins = notifyAdminsApiRestock,
    enqueueBroadcast = null,
    now = () => Date.now(),
    snapshotState = null,
    dispatchState = null,
    priceAlertState = _priceDriftAlertState,
    env = process.env,
} = {}) {
    if (!prisma?.product?.findMany) return { checked: 0, restocked: [], lowStock: [] };

    const cfg = await getApiStockNotifyConfig({ prisma, env, now });
    if (!cfg.enabled && !cfg.lowStockEnabled) {
        return { checked: 0, restocked: [], lowStock: [], disabled: true, intervalSec: cfg.intervalSec };
    }

    const [rawProducts, hiddenCategoryIds] = await Promise.all([
        prisma.product.findMany({
            where: { deliveryMode: "API_CALL", isActive: true, unlisted: { not: true } },
            select: {
                id: true,
                name: true,
                price: true,
                costPrice: true,
                currency: true,
                categoryId: true,
                deliveryMode: true,
                payload: true,
                imageFileId: true,
                imageUrl: true,
            },
        }),
        getHiddenCategories(),
    ]);

    const products = filterProductsByVisibleCategories(rawProducts, hiddenCategoryIds);
    if (!products.length) {
        return { checked: 0, restocked: [], lowStock: [], intervalSec: cfg.intervalSec };
    }

    if (snapshotState && !snapshotState.loaded) {
        try {
            const row = await prisma.setting.findUnique({ where: { key: RESTOCK_SNAPSHOT_SETTING_KEY } });
            snapshotState.data = parseStockSnapshot(row?.value);
        } catch {
            snapshotState.data = {};
        }
        snapshotState.loaded = true;
    }

    let prevSnapshot = snapshotState?.data;
    if (!prevSnapshot) {
        try {
            const row = await prisma.setting.findUnique({ where: { key: RESTOCK_SNAPSHOT_SETTING_KEY } });
            prevSnapshot = parseStockSnapshot(row?.value);
        } catch {
            prevSnapshot = {};
        }
    }

    let stockById;
    let itemById = new Map();
    if (typeof fetchStockCounts === "function") {
        stockById = await fetchStockCounts(products);
    } else {
        const snap = await fetchCatalogSnapshot(products);
        stockById = snap?.stockById || new Map();
        itemById = snap?.itemById || new Map();
    }
    if (itemById.size > 0 && cfg.priceDriftEnabled) {
        await checkUpstreamPriceDrift({
            prisma,
            bot,
            products,
            itemById,
            cfg,
            priceAlertState,
            now,
            env,
        }).catch((e) => console.error("[api-restock] price drift check error:", e.message));
    }
    const ts = now();
    const cooldownMs = Math.max(0, Number(cfg.cooldownSec) || 0) * 1000;
    const { nextSnapshot, restocked, lowStock, changed } = evaluateApiStockSnapshots({
        products,
        stockById,
        prevSnapshot,
        minIncrease: cfg.minIncrease,
        lowStockThreshold: cfg.lowStockEnabled ? cfg.lowStockThreshold : 0,
        lowStockCooldownMs: cooldownMs,
        now: ts,
    });

    let nameSyncChanged = false;
    if (itemById.size > 0) {
        const nameRes = await syncUpstreamProductNames({
            prisma,
            bot,
            products,
            itemById,
            nextSnapshot,
            cfg,
            now,
            env,
        }).catch((e) => {
            console.error("[api-restock] syncUpstreamProductNames error:", e.message);
            return { snapshotChanged: false };
        });
        nameSyncChanged = Boolean(nameRes?.snapshotChanged);
    }

    if (changed || nameSyncChanged) {
        if (snapshotState) snapshotState.data = nextSnapshot;
        if (prisma?.setting?.upsert) {
            await prisma.setting.upsert({
                where: { key: RESTOCK_SNAPSHOT_SETTING_KEY },
                update: { value: JSON.stringify(nextSnapshot) },
                create: { key: RESTOCK_SNAPSHOT_SETTING_KEY, value: JSON.stringify(nextSnapshot) },
            });
        }
    }

    let toDispatchNow = cfg.enabled ? restocked : [];
    if (dispatchState && cfg.enabled) {
        toDispatchNow = [];

        for (const rawItem of restocked) {
            let item = rawItem;
            const pid = item.product.id;

            if (dispatchState.queuedByProductId?.has(pid)) {
                const queuedEntry = dispatchState.queuedByProductId.get(pid);
                const q = queuedEntry?.item || queuedEntry;
                q.addedCount += item.addedCount;
                q.currentStock = item.currentStock;
                q.product = item.product;
                console.log(`[api-restock] Gộp đợt đang chờ broadcast "${item.product.name}" (+${item.addedCount} -> tổng +${q.addedCount}, tồn ${item.currentStock})`);
                continue;
            }

            const lastAt = dispatchState.lastDispatchedAt?.get(pid) || 0;
            const inCooldown = cooldownMs > 0 && lastAt > 0 && (ts - lastAt) < cooldownMs;
            const isActive = dispatchState.activeProductId === pid;

            if (isActive || inCooldown) {
                const existingDeferred = dispatchState.deferred?.get(pid);
                if (existingDeferred) {
                    existingDeferred.addedCount += item.addedCount;
                    existingDeferred.currentStock = item.currentStock;
                    existingDeferred.product = item.product;
                } else {
                    dispatchState.deferred?.set(pid, { ...item });
                }
                const d = dispatchState.deferred?.get(pid) || item;
                console.log(`[api-restock] Gom đợt cooldown "${item.product.name}" (+${item.addedCount} -> tổng chờ +${d.addedCount}, tồn ${item.currentStock})`);
                continue;
            }

            if (dispatchState.deferred?.has(pid)) {
                const d = dispatchState.deferred.get(pid);
                dispatchState.deferred.delete(pid);
                item = {
                    ...item,
                    previousStock: d.previousStock,
                    addedCount: d.addedCount + item.addedCount,
                };
            }
            toDispatchNow.push(item);
        }

        for (const [pid, entry] of Array.from(dispatchState.deferred?.entries() || [])) {
            if (dispatchState.activeProductId === pid || dispatchState.queuedByProductId?.has(pid)) continue;
            const lastAt = dispatchState.lastDispatchedAt?.get(pid) || 0;
            if (cooldownMs > 0 && lastAt > 0 && (ts - lastAt) < cooldownMs) continue;

            dispatchState.deferred.delete(pid);
            const latest = stockById instanceof Map ? stockById.get(pid) : stockById?.[pid];
            if (latest !== null && latest !== undefined && Number.isFinite(Number(latest))) {
                entry.currentStock = Math.max(0, Math.floor(Number(latest)));
            }
            if (entry.currentStock > 0) {
                toDispatchNow.push(entry);
            }
        }
    }

    if (cfg.enabled && toDispatchNow.length && bot) {
        const botUsername = await resolveBotUsername(bot);
        const adminIds = getAdminIds(env);
        for (const item of toDispatchNow) {
            dispatchState?.queuedByProductId?.delete(`low:${item.product.id}`);
            if (dispatchState?.lastDispatchedAt) {
                dispatchState.lastDispatchedAt.set(item.product.id, ts);
            }
            const { product, previousStock, currentStock, addedCount } = item;
            console.log(`[api-restock] Lên hàng API: "${product.name}" (+${addedCount}: ${previousStock} -> ${currentStock})`);
            await notifyAdmins({
                telegram: bot.telegram,
                product,
                previousStock,
                currentStock,
                addedCount,
                botUsername,
                adminIds,
            }).catch((e) => console.error("[api-restock] notify admin error:", e.message));

            const runCustomerBroadcast = (targetItem = item) => broadcastNotify(
                bot,
                targetItem.product.name,
                targetItem.product.id,
                targetItem.addedCount,
                targetItem.currentStock,
                targetItem.product.imageFileId || targetItem.product.imageUrl || null,
                {
                    unitLabel: "",
                    showPlus: true,
                    ...(Number(targetItem.product.price) > 0
                        ? { price: Number(targetItem.product.price), currency: targetItem.product.currency || "VND" }
                        : {}),
                },
            ).catch((e) => console.error("[api-restock] broadcastStockNotify error:", e.message));

            if (typeof enqueueBroadcast === "function") {
                if (dispatchState && enqueueBroadcast.length >= 2) {
                    enqueueBroadcast(item, runCustomerBroadcast);
                } else {
                    enqueueBroadcast(() => runCustomerBroadcast(item));
                }
            } else {
                await runCustomerBroadcast(item);
            }
        }
    }

    if (cfg.lowStockEnabled && lowStock.length && bot) {
        for (const item of lowStock) {
            const { product, previousStock, currentStock } = item;
            console.log(`[api-restock] Sắp hết hàng API: "${product.name}" (${previousStock} -> còn ${currentStock})`);
            const runLowStockBroadcast = (targetItem = item) => broadcastLowStock(
                bot,
                targetItem.product.name,
                targetItem.product.id,
                targetItem.currentStock,
            ).catch((e) => console.error("[api-restock] broadcastLowStockNotify error:", e.message));

            if (typeof enqueueBroadcast === "function") {
                if (dispatchState && enqueueBroadcast.length >= 2) {
                    enqueueBroadcast({ ...item, queueKey: `low:${product.id}` }, runLowStockBroadcast);
                } else {
                    enqueueBroadcast(() => runLowStockBroadcast(item));
                }
            } else {
                await runLowStockBroadcast(item);
            }
        }
    }

    return {
        checked: products.length,
        restocked,
        dispatched: toDispatchNow,
        lowStock,
        intervalSec: cfg.intervalSec,
        cooldownSec: cfg.cooldownSec,
    };
}

export async function getApiStockRestockStatus({
    prisma,
    fetchStockCounts = (prods) => getApiCallStockCounts(prods, { fresh: true, timeoutMs: 10_000, logErrors: true }),
    getHiddenCategories = () => getHiddenCategoryIds().catch(() => new Set()),
    env = process.env,
} = {}) {
    const cfg = await getApiStockNotifyConfig({ prisma, env });
    if (!prisma?.product?.findMany) {
        return { config: cfg, total: 0, trackedCount: 0, products: [] };
    }

    const [rawProducts, hiddenCategoryIds, snapRow] = await Promise.all([
        prisma.product.findMany({
            where: { deliveryMode: "API_CALL" },
            select: {
                id: true,
                name: true,
                categoryId: true,
                deliveryMode: true,
                payload: true,
                isActive: true,
                unlisted: true,
            },
        }),
        getHiddenCategories(),
        prisma?.setting?.findUnique
            ? prisma.setting.findUnique({ where: { key: RESTOCK_SNAPSHOT_SETTING_KEY } }).catch(() => null)
            : null,
    ]);

    const snapshot = parseStockSnapshot(snapRow?.value);
    const parsedEntries = (rawProducts || []).map((p) => {
        const cfgObj = parseApiCallConfig(p);
        const categoryHidden = Boolean(p.categoryId && hiddenCategoryIds?.has(p.categoryId));
        const hasConfig = Boolean(
            cfgObj?.baseUrl
            && cfgObj?.listEndpoint
            && (cfgObj?.providerProductId || cfgObj?.providerProductCode),
        );
        return { product: p, cfgObj, categoryHidden, hasConfig };
    });

    const validConfigProducts = parsedEntries.filter((e) => e.hasConfig).map((e) => e.product);
    const stockById = validConfigProducts.length
        ? await fetchStockCounts(validConfigProducts).catch(() => new Map())
        : new Map();

    const products = parsedEntries.map(({ product, cfgObj, categoryHidden, hasConfig }) => {
        const liveRaw = stockById instanceof Map ? stockById.get(product.id) : stockById?.[product.id];
        const liveStock = liveRaw !== null && liveRaw !== undefined && Number.isFinite(Number(liveRaw))
            ? Math.max(0, Math.floor(Number(liveRaw)))
            : null;
        const snapEntry = snapshot[product.id];
        const snapshotStock = snapEntry && Number.isFinite(Number(snapEntry.stock))
            ? Math.max(0, Math.floor(Number(snapEntry.stock)))
            : null;
        const snapshotUpdatedAt = snapEntry?.updatedAt || null;

        let skipReason = null;
        if (!product.isActive) skipReason = "inactive";
        else if (product.unlisted === true) skipReason = "unlisted";
        else if (categoryHidden) skipReason = "hidden_category";
        else if (!hasConfig) skipReason = "missing_config";
        else if (liveStock === null) skipReason = "stock_unavailable";

        return {
            id: product.id,
            name: product.name,
            isActive: Boolean(product.isActive),
            unlisted: Boolean(product.unlisted),
            categoryId: product.categoryId || null,
            categoryHidden,
            host: getProviderLabel(product),
            apiFormat: cfgObj?.apiFormat || "",
            listEndpoint: cfgObj?.listEndpoint || "",
            stockField: cfgObj?.stockField || "",
            providerProductId: cfgObj?.providerProductId || "",
            providerProductCode: cfgObj?.providerProductCode || "",
            liveStock,
            snapshotStock,
            snapshotUpdatedAt,
            tracked: skipReason === null,
            skipReason,
        };
    });

    const trackedCount = products.filter((p) => p.tracked).length;
    return {
        config: cfg,
        total: products.length,
        trackedCount,
        products,
    };
}

export async function notifyImportedApiProducts({
    prisma,
    bot,
    products = [],
    fetchStockCounts = (prods) => getApiCallStockCounts(prods, { fresh: true, timeoutMs: 10_000, logErrors: true }),
    getHiddenCategories = () => getHiddenCategoryIds().catch(() => new Set()),
    broadcastNotify = broadcastStockNotify,
    notifyAdmins = notifyAdminsApiRestock,
    enqueueBroadcast = null,
    awaitBroadcasts = false,
    sendNotifications = true,
    now = () => Date.now(),
    env = process.env,
} = {}) {
    const publicApiProducts = (products || []).filter(
        (p) => p?.id && p.deliveryMode === "API_CALL" && p.isActive !== false && p.unlisted !== true,
    );
    if (!publicApiProducts.length) return { checked: 0, notified: [] };

    const hiddenCategoryIds = await getHiddenCategories();
    const eligible = filterProductsByVisibleCategories(publicApiProducts, hiddenCategoryIds);
    if (!eligible.length) return { checked: 0, notified: [] };

    const [cfg, stockById] = await Promise.all([
        getApiStockNotifyConfig({ prisma, env, now }),
        fetchStockCounts(eligible),
    ]);

    const ts = now();
    let prevSnapshot = {};
    if (prisma?.setting?.findUnique) {
        try {
            const row = await prisma.setting.findUnique({ where: { key: RESTOCK_SNAPSHOT_SETTING_KEY } });
            prevSnapshot = parseStockSnapshot(row?.value);
        } catch {}
    }

    const nextSnapshot = { ...prevSnapshot };
    let snapshotChanged = false;
    const toNotify = [];

    for (const product of eligible) {
        const raw = stockById instanceof Map ? stockById.get(product.id) : stockById?.[product.id];
        if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) continue;

        const currentStock = Math.max(0, Math.floor(Number(raw)));
        nextSnapshot[product.id] = { stock: currentStock, updatedAt: ts };
        snapshotChanged = true;

        if (sendNotifications && cfg.enabled && currentStock > 0 && currentStock >= cfg.minIncrease) {
            toNotify.push({
                product,
                previousStock: 0,
                currentStock,
                addedCount: currentStock,
            });
        }
    }

    if (snapshotChanged) {
        if (prisma?.setting?.upsert) {
            await prisma.setting.upsert({
                where: { key: RESTOCK_SNAPSHOT_SETTING_KEY },
                update: { value: JSON.stringify(nextSnapshot) },
                create: { key: RESTOCK_SNAPSHOT_SETTING_KEY, value: JSON.stringify(nextSnapshot) },
            });
        }
        if (_activeWatcher?.snapshotState?.loaded && _activeWatcher.snapshotState.data) {
            Object.assign(_activeWatcher.snapshotState.data, nextSnapshot);
        }
    }

    if (toNotify.length && bot) {
        const botUsername = await resolveBotUsername(bot);
        const adminIds = getAdminIds(env);
        const effectiveEnqueue = enqueueBroadcast || _activeWatcher?.enqueueBroadcast || null;
        let fallbackChain = Promise.resolve();

        for (const item of toNotify) {
            if (_activeWatcher?.dispatchState?.lastDispatchedAt) {
                _activeWatcher.dispatchState.lastDispatchedAt.set(item.product.id, ts);
            }
            console.log(`[api-restock] Báo nhập kho khi mới import API: "${item.product.name}" (+${item.addedCount}, tồn ${item.currentStock})`);
            await notifyAdmins({
                telegram: bot.telegram,
                product: item.product,
                previousStock: item.previousStock,
                currentStock: item.currentStock,
                addedCount: item.addedCount,
                botUsername,
                adminIds,
            }).catch((e) => console.error("[api-restock] notify admin error:", e.message));

            const runCustomerBroadcast = (targetItem = item) => broadcastNotify(
                bot,
                targetItem.product.name,
                targetItem.product.id,
                targetItem.addedCount,
                targetItem.currentStock,
                targetItem.product.imageFileId || targetItem.product.imageUrl || null,
                {
                    unitLabel: "",
                    showPlus: true,
                    ...(Number(targetItem.product.price) > 0
                        ? { price: Number(targetItem.product.price), currency: targetItem.product.currency || "VND" }
                        : {}),
                },
            ).catch((e) => console.error("[api-restock] broadcastStockNotify error:", e.message));

            if (typeof effectiveEnqueue === "function") {
                if (effectiveEnqueue.length >= 2) {
                    effectiveEnqueue(item, runCustomerBroadcast);
                } else {
                    effectiveEnqueue(() => runCustomerBroadcast(item));
                }
            } else if (awaitBroadcasts) {
                await runCustomerBroadcast(item);
            } else {
                fallbackChain = fallbackChain.then(() => runCustomerBroadcast(item)).catch(() => {});
            }
        }
    }

    return { checked: eligible.length, notified: toNotify };
}

/**
 * Tự động kiểm tra tồn kho và bắn thông báo nhập kho khi bất kỳ sản phẩm nào
 * (API_CALL, STOCK_LINES, TEXT, FILE) vừa được đưa lên mở bán công khai trên Bot.
 */
export async function notifyProductsPutOnSale({
    prisma,
    bot,
    products = [],
    fetchStockCounts,
    getHiddenCategories = () => getHiddenCategoryIds().catch(() => new Set()),
    broadcastNotify = broadcastStockNotify,
    notifyAdmins = notifyAdminsApiRestock,
    enqueueBroadcast = null,
    awaitBroadcasts = false,
    sendNotifications = true,
    now = () => Date.now(),
    env = process.env,
} = {}) {
    const publicProducts = (products || []).filter(
        (p) => p?.id && p.isActive !== false && p.unlisted !== true,
    );
    if (!publicProducts.length) return { checked: 0, notified: [] };

    const hiddenCategoryIds = await getHiddenCategories();
    const eligible = filterProductsByVisibleCategories(publicProducts, hiddenCategoryIds);
    if (!eligible.length) return { checked: 0, notified: [] };

    const apiProducts = eligible.filter((p) => p.deliveryMode === "API_CALL");
    const nonApiProducts = eligible.filter((p) => p.deliveryMode !== "API_CALL");

    const notified = [];

    if (apiProducts.length > 0) {
        const apiRes = await notifyImportedApiProducts({
            prisma,
            bot,
            products: apiProducts,
            ...(fetchStockCounts ? { fetchStockCounts } : {}),
            getHiddenCategories: async () => hiddenCategoryIds,
            broadcastNotify,
            notifyAdmins,
            enqueueBroadcast,
            awaitBroadcasts,
            sendNotifications,
            now,
            env,
        });
        if (Array.isArray(apiRes?.notified)) {
            notified.push(...apiRes.notified);
        }
    }

    if (sendNotifications && nonApiProducts.length > 0) {
        const cfg = await getApiStockNotifyConfig({ prisma, env, now });
        if (cfg.enabled) {
            const nonApiToNotify = [];
            for (const product of nonApiProducts) {
                if (product.deliveryMode === "STOCK_LINES") {
                    const count = prisma?.stockItem?.count
                        ? await prisma.stockItem.count({ where: { productId: product.id, isSold: false } }).catch(() => 0)
                        : 0;
                    if (count > 0) {
                        nonApiToNotify.push({
                            product,
                            addedCount: count,
                            currentStock: count,
                            unitLabel: "sản phẩm",
                            showPlus: true,
                        });
                    }
                } else if (product.deliveryMode === "TEXT" || product.deliveryMode === "FILE") {
                    const rawPayload = String(product.payload ?? "").trim();
                    if (rawPayload.length > 0 && rawPayload !== "Default payload") {
                        nonApiToNotify.push({
                            product,
                            addedCount: 1,
                            currentStock: "Còn hàng",
                            unitLabel: "gói",
                            showPlus: true,
                        });
                    }
                }
            }

            if (nonApiToNotify.length > 0 && bot) {
                const effectiveEnqueue = enqueueBroadcast || _activeWatcher?.enqueueBroadcast || null;
                let fallbackChain = Promise.resolve();
                const ts = now();

                for (const item of nonApiToNotify) {
                    if (_activeWatcher?.dispatchState?.lastDispatchedAt) {
                        _activeWatcher.dispatchState.lastDispatchedAt.set(item.product.id, ts);
                    }
                    console.log(`[auto-restock] Báo lên kệ sản phẩm: "${item.product.name}" (+${item.addedCount}, tồn ${item.currentStock})`);
                    const runCustomerBroadcast = (targetItem = item) => broadcastNotify(
                        bot,
                        targetItem.product.name,
                        targetItem.product.id,
                        targetItem.addedCount,
                        targetItem.currentStock,
                        targetItem.product.imageFileId || targetItem.product.imageUrl || null,
                        {
                            unitLabel: targetItem.unitLabel ?? "",
                            showPlus: targetItem.showPlus !== false,
                            ...(Number(targetItem.product.price) > 0
                                ? { price: Number(targetItem.product.price), currency: targetItem.product.currency || "VND" }
                                : {}),
                        },
                    ).catch((e) => console.error("[auto-restock] broadcastStockNotify error:", e.message));

                    if (typeof effectiveEnqueue === "function") {
                        if (effectiveEnqueue.length >= 2) {
                            effectiveEnqueue(item, runCustomerBroadcast);
                        } else {
                            effectiveEnqueue(() => runCustomerBroadcast(item));
                        }
                    } else if (awaitBroadcasts) {
                        await runCustomerBroadcast(item);
                    } else {
                        fallbackChain = fallbackChain.then(() => runCustomerBroadcast(item)).catch(() => {});
                    }
                }
            }
            notified.push(...nonApiToNotify);
        }
    }

    return { checked: eligible.length, notified };
}

export function startApiStockRestockWatcher({
    prisma,
    bot,
    env = process.env,
    fetchStockCounts,
    getHiddenCategories,
    broadcastNotify,
    notifyAdmins,
} = {}) {
    let stopped = false;
    let timer = null;
    let running = false;
    let draining = false;
    const snapshotState = { loaded: false, data: {} };
    const dispatchState = {
        lastDispatchedAt: new Map(),
        deferred: new Map(),
        activeProductId: null,
        queuedByProductId: new Map(),
    };

    const drainQueue = async () => {
        if (draining || stopped) return;
        draining = true;
        try {
            while (!stopped && dispatchState.queuedByProductId.size > 0) {
                const nextEntry = dispatchState.queuedByProductId.entries().next();
                if (nextEntry.done) break;
                const [queueKey, entry] = nextEntry.value;
                dispatchState.queuedByProductId.delete(queueKey);
                const isLowStockJob = typeof queueKey === "string" && queueKey.startsWith("low:");
                const pid = isLowStockJob ? null : (typeof queueKey === "string" ? queueKey : null);
                dispatchState.activeProductId = pid;
                try {
                    await entry.makeRunner(entry.item);
                } catch {}
                finally {
                    if (pid) {
                        dispatchState.lastDispatchedAt.set(pid, Date.now());
                    }
                    dispatchState.activeProductId = null;
                }
            }
        } finally {
            dispatchState.activeProductId = null;
            draining = false;
        }
    };

    const enqueueBroadcast = (taskOrItem, maybeRunner) => {
        if (typeof taskOrItem === "function") {
            dispatchState.queuedByProductId.set(Symbol("task"), { item: null, makeRunner: taskOrItem });
            drainQueue().catch(() => {});
            return;
        }
        const queueKey = taskOrItem?.queueKey || taskOrItem?.product?.id;
        if (!queueKey || typeof maybeRunner !== "function") return;
        const isLowStockJob = typeof queueKey === "string" && queueKey.startsWith("low:");
        const existing = dispatchState.queuedByProductId.get(queueKey);
        if (existing) {
            if (isLowStockJob) {
                existing.item.currentStock = taskOrItem.currentStock;
                existing.item.product = taskOrItem.product;
            } else {
                existing.item.addedCount += taskOrItem.addedCount;
                existing.item.currentStock = taskOrItem.currentStock;
                existing.item.product = taskOrItem.product;
            }
        } else {
            dispatchState.queuedByProductId.set(queueKey, {
                item: { ...taskOrItem },
                makeRunner: maybeRunner,
            });
        }
        drainQueue().catch(() => {});
    };

    const scheduleNext = (delayMs) => {
        if (stopped) return;
        timer = setTimeout(tick, Math.max(MIN_API_STOCK_NOTIFY_INTERVAL_SEC * 1000, delayMs));
        timer.unref?.();
    };

    const tick = async () => {
        if (stopped || running) return;
        running = true;
        let nextIntervalMs = DEFAULT_API_STOCK_NOTIFY_INTERVAL_SEC * 1000;
        try {
            const res = await pollApiStockRestockOnce({
                prisma,
                bot,
                env,
                fetchStockCounts,
                getHiddenCategories,
                broadcastNotify,
                notifyAdmins,
                enqueueBroadcast,
                snapshotState,
                dispatchState,
            });
            if (res?.intervalSec) {
                nextIntervalMs = res.intervalSec * 1000;
            }
        } catch (error) {
            console.error("[api-restock] poll failed:", error.message);
        } finally {
            running = false;
            scheduleNext(nextIntervalMs);
        }
    };

    const handle = { snapshotState, dispatchState, enqueueBroadcast };
    _activeWatcher = handle;

    // Chạy lượt đầu ở nền ngay sau boot để lấy baseline + làm ấm cache tồn kho
    tick().catch(() => {});
    console.log("📡 API stock restock watcher started (default 30s)");

    return {
        stop() {
            stopped = true;
            if (_activeWatcher === handle) {
                _activeWatcher = null;
            }
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },
    };
}
