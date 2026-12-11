import { parseApiCallConfig } from "./api-provider.js";
import { getApiCallStockCounts } from "./api-provider-stock.js";
import { broadcastStockNotify } from "./broadcast.js";
import { filterProductsByVisibleCategories } from "./catalog-visibility.js";
import { getHiddenCategoryIds } from "./category.js";
import { escapeHtml, renderTelegramEmoji } from "./bot-ui/format.js";
import { DEFAULT_ICONS, getMenuIconIds, getMenuIcons, iconOf } from "./menu-config.js";

export const RESTOCK_SNAPSHOT_SETTING_KEY = "api_stock_restock_snapshot";
export const DEFAULT_API_STOCK_NOTIFY_INTERVAL_SEC = 30;
export const MIN_API_STOCK_NOTIFY_INTERVAL_SEC = 15;
export const MAX_API_STOCK_NOTIFY_INTERVAL_SEC = 3600;
export const DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE = 1;

const CONFIG_CACHE_TTL_MS = 10_000;
let _configCache = null;
let _configCacheAt = 0;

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

    _configCache = { enabled, minIncrease, intervalSec };
    _configCacheAt = ts;
    return _configCache;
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
        out[id] = {
            stock: Math.floor(stock),
            updatedAt: Number(entry.updatedAt) || 0,
        };
    }
    return out;
}

/**
 * Hàm thuần so sánh tồn kho API mới với snapshot trước đó.
 * - Lần đầu thấy sản phẩm: lưu baseline, không gửi thông báo (tránh spam khi bật lần đầu).
 * - Lỗi/null từ provider: bỏ qua, giữ nguyên mốc cũ.
 * - Tồn kho giảm: cập nhật mốc xuống theo số mới.
 * - Tồn kho tăng >= minIncrease: phát sự kiện lên hàng và cập nhật mốc mới.
 * - Tồn kho tăng nhẹ < minIncrease: giữ mốc thấp cũ để các lần tăng nhỏ cộng dồn đạt ngưỡng.
 */
export function evaluateApiStockSnapshots({
    products = [],
    stockById = new Map(),
    prevSnapshot = {},
    minIncrease = DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE,
    now = Date.now(),
} = {}) {
    const threshold = Math.max(1, Math.floor(Number(minIncrease) || DEFAULT_API_STOCK_NOTIFY_MIN_INCREASE));
    const nextSnapshot = { ...prevSnapshot };
    const restocked = [];
    let changed = false;

    for (const product of products || []) {
        if (!product?.id) continue;
        const raw = stockById instanceof Map ? stockById.get(product.id) : stockById?.[product.id];
        if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) continue;

        const currentStock = Math.max(0, Math.floor(Number(raw)));
        const prevEntry = nextSnapshot[product.id];

        if (!prevEntry || !Number.isFinite(Number(prevEntry.stock))) {
            nextSnapshot[product.id] = { stock: currentStock, updatedAt: now };
            changed = true;
            continue;
        }

        const previousStock = Math.max(0, Math.floor(Number(prevEntry.stock)));
        const diff = currentStock - previousStock;

        if (diff >= threshold) {
            nextSnapshot[product.id] = { stock: currentStock, updatedAt: now };
            changed = true;
            restocked.push({
                product,
                previousStock,
                currentStock,
                addedCount: diff,
            });
        } else if (currentStock < previousStock) {
            nextSnapshot[product.id] = { stock: currentStock, updatedAt: now };
            changed = true;
        }
    }

    return { nextSnapshot, restocked, changed };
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
    fetchStockCounts = (prods) => getApiCallStockCounts(prods, { fresh: true }),
    getHiddenCategories = () => getHiddenCategoryIds().catch(() => new Set()),
    broadcastNotify = broadcastStockNotify,
    notifyAdmins = notifyAdminsApiRestock,
    enqueueBroadcast = null,
    now = () => Date.now(),
    snapshotState = null,
    env = process.env,
} = {}) {
    if (!prisma?.product?.findMany) return { checked: 0, restocked: [] };

    const cfg = await getApiStockNotifyConfig({ prisma, env, now });
    if (!cfg.enabled) {
        return { checked: 0, restocked: [], disabled: true, intervalSec: cfg.intervalSec };
    }

    const [rawProducts, hiddenCategoryIds] = await Promise.all([
        prisma.product.findMany({
            where: { deliveryMode: "API_CALL", isActive: true, unlisted: { not: true } },
            select: {
                id: true,
                name: true,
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
        return { checked: 0, restocked: [], intervalSec: cfg.intervalSec };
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

    const stockById = await fetchStockCounts(products);
    const { nextSnapshot, restocked, changed } = evaluateApiStockSnapshots({
        products,
        stockById,
        prevSnapshot,
        minIncrease: cfg.minIncrease,
        now: now(),
    });

    if (changed) {
        if (snapshotState) snapshotState.data = nextSnapshot;
        if (prisma?.setting?.upsert) {
            await prisma.setting.upsert({
                where: { key: RESTOCK_SNAPSHOT_SETTING_KEY },
                update: { value: JSON.stringify(nextSnapshot) },
                create: { key: RESTOCK_SNAPSHOT_SETTING_KEY, value: JSON.stringify(nextSnapshot) },
            });
        }
    }

    if (restocked.length && bot) {
        const botUsername = await resolveBotUsername(bot);
        const adminIds = getAdminIds(env);
        for (const item of restocked) {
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

            const runCustomerBroadcast = () => broadcastNotify(
                bot,
                product.name,
                product.id,
                addedCount,
                currentStock,
                product.imageFileId || product.imageUrl || null,
                { unitLabel: "", showPlus: true },
            ).catch((e) => console.error("[api-restock] broadcastStockNotify error:", e.message));

            if (typeof enqueueBroadcast === "function") {
                enqueueBroadcast(runCustomerBroadcast);
            } else {
                await runCustomerBroadcast();
            }
        }
    }

    return {
        checked: products.length,
        restocked,
        intervalSec: cfg.intervalSec,
    };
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
    let broadcastQueue = Promise.resolve();
    const snapshotState = { loaded: false, data: {} };

    const enqueueBroadcast = (task) => {
        broadcastQueue = broadcastQueue
            .then(async () => {
                if (stopped) return;
                await task();
            })
            .catch(() => {});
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

    // Chạy lượt đầu ở nền ngay sau boot để lấy baseline + làm ấm cache tồn kho
    tick().catch(() => {});
    console.log("📡 API stock restock watcher started (default 30s)");

    return {
        stop() {
            stopped = true;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },
    };
}
