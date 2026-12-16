import { prisma } from "./db.js";
import { iconOf } from "./menu-config.js";

/**
 * Inventory Manager Module
 * Handles stock alerts and auto-disable
 */

const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
const LOW_STOCK_USER_STATE_KEY = "low_stock_user_notified";

async function loadLowStockUserState() {
    if (!prisma?.setting?.findUnique) return {};
    try {
        const row = await prisma.setting.findUnique({ where: { key: LOW_STOCK_USER_STATE_KEY } });
        const parsed = row?.value ? JSON.parse(row.value) : {};
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

async function saveLowStockUserState(state) {
    if (!prisma?.setting?.upsert) return;
    try {
        await prisma.setting.upsert({
            where: { key: LOW_STOCK_USER_STATE_KEY },
            update: { value: JSON.stringify(state) },
            create: { key: LOW_STOCK_USER_STATE_KEY, value: JSON.stringify(state) },
        });
    } catch {}
}

export async function resetLowStockUserNotified(productId, currentStock = null) {
    if (!productId) return;
    if (currentStock !== null && currentStock !== undefined && Number.isFinite(Number(currentStock))) {
        const { getApiStockNotifyConfig } = await import("./api-provider-restock.js");
        const cfg = await getApiStockNotifyConfig({ prisma }).catch(() => ({ lowStockThreshold: 5 }));
        if (Number(currentStock) < cfg.lowStockThreshold) return;
    }
    const state = await loadLowStockUserState();
    if (!state[productId]?.notified) return;
    state[productId] = {
        notified: false,
        notifiedAt: Number(state[productId]?.notifiedAt) || 0,
    };
    await saveLowStockUserState(state);
}

/**
 * Check stock levels and send alerts
 * @param {Telegraf} bot - Bot instance
 * @param {string} productId - Product ID to check
 */
export async function checkStock(bot, productId, { notifyUsers = false } = {}) {
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || product.deliveryMode !== "STOCK_LINES") return;

    const stockCount = await prisma.stockItem.count({
        where: { productId, isSold: false },
    });

    // Auto-disable if stock is 0 (autoHideWhenEmpty flag)
    if (stockCount === 0 && product.autoHideWhenEmpty && product.isActive) {
        // Recheck ngay trước khi update — tránh trường hợp có StockItem mới được
        // thêm vào giữa lúc count() ở trên và update() ở đây (window nhỏ nhưng có thể xảy ra).
        const recheckCount = await prisma.stockItem.count({
            where: { productId, isSold: false },
        });
        if (recheckCount > 0) return;

        await prisma.product.update({
            where: { id: productId },
            data: { isActive: false },
        });
        // Cache danh mục giữ danh sách sản phẩm theo isActive — phải xoá ngay, nếu
        // không khách vẫn thấy sản phẩm đã tắt cho tới khi cache hết hạn.
        // Dynamic import: category.js đã import inventory.js, tránh vòng lặp import.
        import("./category.js").then(m => m.invalidateCategoryCache()).catch(() => {});

        const safeName = String(product.name || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        // Notify all admins in parallel
        await Promise.allSettled(
            ADMIN_IDS.map(id => bot.telegram.sendMessage(
                id,
                `${iconOf("OUT_OF_STOCK")} <b>Hết hàng!</b>\n\n${iconOf("ORDER_PRODUCT")} ${safeName} đã được tự động tắt.`,
                { parse_mode: "HTML" }
            ))
        );
        return;
    }

    // Low stock alert
    if (stockCount > 0 && stockCount <= product.stockAlertAt) {
        const safeName = String(product.name || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        await Promise.allSettled(
            ADMIN_IDS.map(id => bot.telegram.sendMessage(
                id,
                `${iconOf("STATUS_WARNING")} <b>Cảnh báo tồn kho thấp</b>\n\n${iconOf("ORDER_PRODUCT")} ${safeName}: còn ${stockCount} sản phẩm`,
                { parse_mode: "HTML" }
            ))
        );
    }

    if (notifyUsers && product.isActive && !product.unlisted && bot?.telegram) {
        try {
            const hiddenIds = product.categoryId
                ? await import("./category.js").then((m) => m.getHiddenCategoryIds()).catch(() => new Set())
                : new Set();
            if (product.categoryId && hiddenIds?.has(product.categoryId)) return;

            const [{ getApiStockNotifyConfig }, { broadcastLowStockNotify }] = await Promise.all([
                import("./api-provider-restock.js"),
                import("./broadcast.js"),
            ]);
            const cfg = await getApiStockNotifyConfig({ prisma });
            if (!cfg.lowStockEnabled) return;

            const state = await loadLowStockUserState();
            const entry = state[productId];
            if (stockCount >= cfg.lowStockThreshold) {
                if (entry?.notified) {
                    state[productId] = { notified: false, notifiedAt: Number(entry.notifiedAt) || 0 };
                    await saveLowStockUserState(state);
                }
            } else if (stockCount > 0 && stockCount < cfg.lowStockThreshold) {
                const nowTs = Date.now();
                const prevAt = Number(entry?.notifiedAt) || 0;
                const cooldownMs = Math.max(0, Number(cfg.cooldownSec) || 0) * 1000;
                const canSend = !entry?.notified && (!cooldownMs || !prevAt || (nowTs - prevAt) >= cooldownMs);
                if (canSend) {
                    state[productId] = { notified: true, notifiedAt: nowTs };
                    await saveLowStockUserState(state);
                    broadcastLowStockNotify(bot, product.name, product.id, stockCount)
                        .catch((e) => console.error("[inventory] broadcastLowStockNotify error:", e.message));
                }
            }
        } catch (e) {
            console.error("[inventory] low stock user notify check error:", e.message);
        }
    }
}

// Cache stock counts 30s — reduces DB hits when multiple users view same product
const _stockCountCache = new Map();
export function invalidateStockCache(productId) {
    if (productId) _stockCountCache.delete(productId);
    else _stockCountCache.clear();
}

/**
 * Get stock count for a product (cached 30s)
 */
export async function getStockCount(productId) {
    const entry = _stockCountCache.get(productId);
    if (entry && Date.now() - entry.ts < 30000) return entry.value;
    const count = await prisma.stockItem.count({ where: { productId, isSold: false } });
    _stockCountCache.set(productId, { value: count, ts: Date.now() });
    return count;
}

/**
 * Check all products stock levels
 */
export async function checkAllStock(bot) {
    const products = await prisma.product.findMany({
        where: { deliveryMode: "STOCK_LINES", isActive: true },
    });

    // Run alerts in parallel — Promise.allSettled to keep going if some fail
    await Promise.allSettled(products.map((p) => checkStock(bot, p.id)));
}

export async function autoEnableOnStock(productId) {
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || product.isActive) return;
    // Chỉ tự bật lại khi SP có bật chế độ tự ẩn khi hết hàng (hoặc ngưỡng autoDisableAt > 0),
    // tránh tự bật nhầm sản phẩm Admin chủ động tắt tay (mặc định autoDisableAt = 0).
    const disableThreshold = Number(product.autoDisableAt) || 0;
    if (!product.autoHideWhenEmpty && !(disableThreshold > 0)) return;

    const stockCount = await prisma.stockItem.count({ where: { productId, isSold: false } });
    if (stockCount > disableThreshold) {
        await prisma.product.update({ where: { id: productId }, data: { isActive: true } });
        invalidateStockCache(productId);
        import("./category.js").then((m) => m.invalidateCategoryCache()).catch(() => {});
        resetLowStockUserNotified(productId, stockCount).catch(() => {});
    }
}

export default { checkStock, getStockCount, checkAllStock, autoEnableOnStock, resetLowStockUserNotified };
