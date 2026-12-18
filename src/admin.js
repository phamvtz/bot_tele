import { Markup } from "telegraf";
import { prisma } from "./db.js";
import { invalidateCategoryCache } from "./category.js";
import { getProductDeepLink } from "./telegram-links.js";
import { getStatsMessage, getRevenueByDay, generateTextChart } from "./stats.js";
import { createCoupon, listCoupons } from "./coupon.js";
import { createGiftCode, createGiftCodeBatch, listGiftCodes, toggleGiftCode, deleteGiftCode, getGiftCodeRedemptions, normalizeGiftCode } from "./giftcode.js";
import { FREE_MIN_M, FREE_MAX_M, freeQuotaBandProbabilities, buildFreeQuotaTable } from "./apikey-pricing.js";
import { createBackup, listBackups } from "./backup.js";
import { logAction, Actions, getRecentLogs, formatLog } from "./audit.js";
import { sendLog } from "./lib/logger.js";
import { sendBroadcast, sendBroadcastPhoto, getBroadcastHistory, broadcastStockNotify } from "./broadcast.js";
import { invalidateStockCache, autoEnableOnStock, resetLowStockUserNotified } from "./inventory.js";
import { notifyProductsPutOnSale } from "./api-provider-restock.js";
import { exportOrdersCSV, exportRevenueCSV, exportUsersCSV, exportProductsCSV } from "./export.js";
import { getVipLevels, setVipLevel, getVipEmoji } from "./vip.js";
import { adminAddBalance, adminDeductBalance, getBalance, getTransactionHistory } from "./wallet.js";
import { adminPanelMessage } from "./bot-ui/messages.js";
import { escapeHtml } from "./bot-ui/format.js";
import { answerCallback } from "./bot-ui/safe.js";
import { buildAdminMenuKeyboard, buildReplyKeyboard } from "./bot-ui/keyboards.js";
import { signReplyMiniAppToken } from "./middleware/tmaAuth.js";
import { generateApiKey } from "./seller-api.js";
import { resolvePublicBaseUrl } from "./shop-config.js";
import { getMenuIcons, getMenuIconIds, getMenuButtonStyles, setMenuIcon, resetAllMenuIcons, iconOf, invalidateMenuCache, BUTTON_LABELS, DEFAULT_ICONS, ICON_GROUPS, getWelcomeGreeting, setWelcomeGreeting, DEFAULT_WELCOME_GREETING, getProductDisplaySettings, setProductDisplaySettings } from "./menu-config.js";
import { extractIconPayloadFromText } from "./icon-utils.js";
import { invalidateEmojiCache } from "./emoji-map.js";
import { createCache } from "./lib/cache.js";
import { registerFlashSaleAdmin, handleFlashSaleWizardText, showFlashSaleList } from "./flash-sale-admin.js";
import { adminAdjustReferralPoints } from "./referral.js";
import { formatOrderCode } from "./order-code.js";
import { parseApiCallConfig } from "./api-provider.js";
import {
    fetchProviderBalance,
    fetchProviderOrderCost,
    formatProviderBalanceDisplay,
    formatProviderCostDisplay,
    evaluateProviderBalanceCoverage,
    recoverWaitingBalanceOrdersOnce,
} from "./api-provider-balance.js";

/**
 * Admin Module v3 - Full Featured
 */

const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map((id) => id.trim()).filter(Boolean);

/**
 * Số đơn hiện trên màn "Đơn chờ xác nhận" — mỗi đơn một nút, nên con số này là số nút
 * chứ không phải số dòng văn bản. 8 là vừa khít một màn Telegram không phải cuộn;
 * tồn đọng thật thì admin xác nhận bớt rồi mở lại (danh sách xếp cũ nhất trước).
 */
const PENDING_CONFIRM_LIST_MAX = 8;
const ADMIN_SET = new Set(ADMIN_IDS);

// Miền quota mặc định của mã API key — lấy từ apikey-pricing.js để text hướng dẫn
// admin không nói một con số khác với con số bot thật sự cấp.
const GIFT_QUOTA_HINT = `${FREE_MIN_M}–${FREE_MAX_M}`;
// Hai dải đầu/cuối kèm xác suất, dùng làm ví dụ "số lớn hiếm hơn" trong hướng dẫn.
function giftQuotaOddsHint() {
    const bands = freeQuotaBandProbabilities(buildFreeQuotaTable());
    if (!bands.length) return "";
    const pct = (p) => `${Math.round(p * 100)}%`;
    const first = bands[0];
    const last = bands[bands.length - 1];
    return `${first.label} ≈ ${pct(first.probability)}, ${last.label} ≈ ${pct(last.probability)}`;
}

function isAdmin(userId) {
    return ADMIN_SET.has(String(userId));
}

function extractIconPayloadFromTextMessage(message, fallbackIcon = "✨") {
    return extractIconPayloadFromText(message, fallbackIcon);
}

function extractIconPayloadFromStickerMessage(message) {
    const sticker = message?.sticker;
    if (!sticker) return null;
    // Only custom emoji stickers carry a custom_emoji_id; regular pack stickers don't
    if (!sticker.custom_emoji_id) return null;
    return {
        icon: sticker.emoji || iconOf("ADMIN_PRODUCTS"),
        iconEmojiId: sticker.custom_emoji_id,
    };
}

async function saveCategoryIconSession(ctx, session, iconPayload) {
    if (!iconPayload?.icon) {
        await ctx.reply(`${iconOf("STATUS_ERROR")} Không đọc được icon. Hãy gửi emoji thường (ví dụ: 🎨) hoặc custom emoji Telegram.`);
        return;
    }

    if (session.action === "ADD_CATEGORY_ICON") {
        const maxOrder = await prisma.category.findFirst({
            orderBy: { order: "desc" },
            select: { order: true }
        });
        const nextOrder = (maxOrder?.order || 0) + 1;

        await prisma.category.create({
            data: {
                name: session.name,
                icon: iconPayload.icon,
                iconEmojiId: iconPayload.iconEmojiId,
                order: nextOrder,
                description: session.description || null,
            }
        });
        invalidateCategoryCache();

        adminSessions.delete(ctx.from.id);
        await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã tạo danh mục: ${iconPayload.icon} ${session.name}`);
        return;
    }

    if (session.action === "EDIT_CATEGORY_ICON") {
        await prisma.category.update({
            where: { id: session.categoryId },
            data: {
                icon: iconPayload.icon,
                iconEmojiId: iconPayload.iconEmojiId
            }
        });
        invalidateCategoryCache();

        adminSessions.delete(ctx.from.id);
        await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi icon danh mục thành: ${iconPayload.icon}`);
    }
}

function adminOnly(ctx, next) {
    if (!isAdmin(ctx.from.id)) {
        return ctx.reply(`${iconOf("STATUS_ERROR")} Không có quyền truy cập.`);
    }
    return next();
}

// Sessions for multi-step operations
const ADMIN_SESSION_TTL = 15 * 60 * 1000; // 15 phút

class AdminSessionMap extends Map {
    set(key, value) {
        return super.set(key, { ...value, _createdAt: Date.now() });
    }
    get(key) {
        const session = super.get(key);
        if (session && Date.now() - session._createdAt > ADMIN_SESSION_TTL) {
            super.delete(key);
            return undefined;
        }
        return session;
    }
    has(key) {
        return this.get(key) !== undefined;
    }
}

const adminSessions = new AdminSessionMap();

export function hasAdminSession(userId) {
    return adminSessions.has(userId);
}

const adminPanelStatsCache = createCache(15_000);

async function getAdminPanelStats() {
    return adminPanelStatsCache.getOrLoad("today", async () => {
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const [revenue, todayOrders, newUsers] = await Promise.all([
            prisma.order.aggregate({
                where: { createdAt: { gte: today }, status: { in: ["PAID", "DELIVERED"] } },
                _sum: { finalAmount: true },
            }).catch(() => ({ _sum: { finalAmount: 0 } })),
            prisma.order.count({ where: { createdAt: { gte: today } } }).catch(() => 0),
            prisma.user.count({ where: { createdAt: { gte: today } } }).catch(() => 0),
        ]);

        return {
            todayRevenue: revenue._sum.finalAmount || 0,
            todayOrders,
            newUsers,
        };
    });
}

export async function showAdminPanel(ctx, edit = false) {
    const { todayRevenue, todayOrders, newUsers } = await getAdminPanelStats();

    const msg = adminPanelMessage({
        todayRevenue,
        todayOrders,
        newUsers,
    });
    const keyboard = buildAdminMenuKeyboard();

    if (edit) {
        await ctx.editMessageText(msg, { parse_mode: "HTML", ...keyboard });
    } else {
        await ctx.reply(msg, { parse_mode: "HTML", ...keyboard });
    }
}

function buildHtmlFromMessage(text, entities) {
    const customEmojis = (entities || [])
        .filter((e) => e.type === "custom_emoji")
        .sort((a, b) => a.offset - b.offset);
    if (!customEmojis.length) return escapeHtml(text);
    let result = "";
    let last = 0;
    for (const e of customEmojis) {
        result += escapeHtml(text.slice(last, e.offset));
        const char = text.slice(e.offset, e.offset + e.length);
        result += `<tg-emoji emoji-id="${e.custom_emoji_id}">${escapeHtml(char)}</tg-emoji>`;
        last = e.offset + e.length;
    }
    result += escapeHtml(text.slice(last));
    return result;
}

export function registerAdminCommands(bot) {
    // /admin - Admin Panel
    bot.command("admin", adminOnly, async (ctx) => {
        await showAdminPanel(ctx);
    });

    bot.action("ADMIN:PANEL", adminOnly, async (ctx) => {
        answerCallback(ctx);
        await showAdminPanel(ctx, true);
    });

    // /flashsale — đường tắt §1. Gửi tin MỚI chứ không sửa: admin gõ lệnh thì thường
    // đang ở giữa một cuộc trò chuyện khác, và đè lên tin đó là làm mất ngữ cảnh của họ.
    bot.command("flashsale", adminOnly, async (ctx) => {
        await showFlashSaleList(ctx);
    });

    // /refbonus <@username|tgId> <điểm> [lý do] — cộng/trừ điểm giới thiệu thủ công
    bot.command("refbonus", adminOnly, async (ctx) => {
        const parts = String(ctx.message?.text || "").trim().split(/\s+/);
        if (parts.length < 3) {
            return ctx.reply(
                "📌 <b>Cú pháp cộng/trừ điểm giới thiệu:</b>\n"
                + "<code>/refbonus &lt;@username|telegramId&gt; &lt;số_điểm&gt; [lý do]</code>\n\n"
                + "Ví dụ:\n"
                + "• <code>/refbonus 7368118922 5 Thưởng sự kiện</code>\n"
                + "• <code>/refbonus @hotrovplus -2 Điều chỉnh</code>",
                { parse_mode: "HTML" },
            );
        }
        const target = parts[1];
        const delta = Number(parts[2]);
        const reason = parts.slice(3).join(" ").trim();
        if (!Number.isInteger(delta) || delta === 0) {
            return ctx.reply("❌ Số điểm phải là số nguyên khác 0 (dương để cộng, âm để trừ).");
        }
        const res = await adminAdjustReferralPoints({
            target,
            deltaPoints: delta,
            reason,
            adminId: String(ctx.from.id),
        });
        if (!res.ok) {
            return ctx.reply(`❌ ${res.error}`);
        }
        await logAction(ctx.from.id, "REFERRAL_BONUS", res.user.telegramId, {
            delta: res.delta,
            newPoints: res.newPoints,
            reason,
        });
        const sign = res.delta >= 0 ? `+${res.delta}` : String(res.delta);
        const dmText = `⭐ <b>Cập nhật điểm giới thiệu</b>\n`
            + `━━━━━━━━━━━━━━━━\n`
            + `Biến động: <b>${sign} điểm</b>\n`
            + `Số dư hiện tại: <b>${res.newPoints} điểm</b>\n`
            + (reason ? `Ghi chú: <i>${escapeHtml(reason)}</i>\n` : "")
            + `\nDùng lệnh /tok hoặc mục <b>Giới thiệu</b> để đổi điểm lấy Token API!`;
        ctx.telegram.sendMessage(res.user.telegramId, dmText, { parse_mode: "HTML" }).catch(() => {});
        return ctx.reply(
            `✅ Đã điều chỉnh <b>${sign} điểm</b> cho <b>${escapeHtml(res.user.firstName || res.user.username || res.user.telegramId)}</b> (<code>${res.user.telegramId}</code>).\n`
            + `⭐ Điểm cũ: ${res.previousPoints} → Điểm mới: <b>${res.newPoints}</b>`,
            { parse_mode: "HTML" },
        );
    });

    bot.action(["SHOW_ADMIN_PANEL", "ADMIN_PANEL"], adminOnly, async (ctx) => {
        answerCallback(ctx);
        await showAdminPanel(ctx, true);
    });

    // === PRODUCTS MANAGEMENT ===
    bot.action("ADMIN:PRODUCTS", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const products = await prisma.product.findMany({ orderBy: { createdAt: "desc" } });

        // Đếm stock song song thay vì tuần tự trong loop
        const stockLineProducts = products.filter(p => p.deliveryMode === "STOCK_LINES");
        const stockCountResults = await Promise.all(
            stockLineProducts.map(p => prisma.stockItem.count({ where: { productId: p.id, isSold: false } }))
        );
        const stockMap = Object.fromEntries(stockLineProducts.map((p, i) => [p.id, stockCountResults[i]]));

        let msg = `${iconOf("ADMIN_PRODUCTS")} *Quản lý sản phẩm*\n\n`;
        for (const p of products) {
            const status = iconOf(p.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF");
            let stock = "";
            if (p.deliveryMode === "STOCK_LINES") {
                stock = ` [${stockMap[p.id] ?? 0}]`;
            }
            msg += `${status} \`${p.code}\` - ${p.name} - ${p.price.toLocaleString()}đ${stock}\n`;
        }

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_ADD")} Thêm sản phẩm`, "ADMIN:ADD_PRODUCT")],
                [Markup.button.callback(`${iconOf("ADMIN_NOTE")} Sửa sản phẩm`, "ADMIN:EDIT_PRODUCT")],
                [Markup.button.callback(`${iconOf("ADMIN_STATS")} Nạp stock`, "ADMIN:ADD_STOCK")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        });
    });

    // Add product - Step 1: Select category
    bot.action("ADMIN:ADD_PRODUCT", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const categories = await prisma.category.findMany({
            where: { isActive: true },
            orderBy: { order: 'asc' }
        });

        if (categories.length === 0) {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Chưa có danh mục nào!\n\nVui lòng tạo danh mục trước.`,
                {
                    parse_mode: "Markdown",
                    ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CATEGORIES")} Quản lý danh mục`, "ADMIN:CATEGORIES")]])
                }
            );
        }

        const categoryButtons = categories.map(cat => [
            Markup.button.callback(`${cat.icon} ${cat.name}`, `ADMIN:ADD_PROD_CAT:${cat.id}`)
        ]);
        categoryButtons.push([Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:PRODUCTS")]);

        await ctx.editMessageText(
            `${iconOf("ADMIN_ADD")} *Thêm sản phẩm mới*\n\n${iconOf("ADMIN_CATEGORIES")} Bước 1/4: Chọn danh mục:`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard(categoryButtons)
            }
        );
    });

    // Add product - Step 2: Enter name after selecting category
    bot.action(/^ADMIN:ADD_PROD_CAT:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const categoryId = ctx.match[1];

        const category = await prisma.category.findUnique({ where: { id: categoryId } });
        if (!category) {
            return ctx.reply(`${iconOf("STATUS_ERROR")} Danh mục không tồn tại`);
        }

        // Auto-generate random product code
        const randomCode = "P" + Math.random().toString(36).substring(2, 8).toUpperCase();

        adminSessions.set(ctx.from.id, {
            action: "ADD_PRODUCT",
            step: 2,
            code: randomCode,
            categoryId: categoryId,
            categoryName: category.name
        });

        await ctx.editMessageText(
            `${iconOf("ADMIN_ADD")} *Thêm sản phẩm mới*\n\n` +
            `${iconOf("ADMIN_CATEGORIES")} Danh mục: ${category.icon} ${category.name}\n` +
            `${iconOf("ADMIN_NOTE")} Mã SP: \`${randomCode}\`\n\n` +
            `Bước 2/5: Nhập tên sản phẩm:`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:PRODUCTS")]]) }
        );
    });

    // Edit product - Select product
    bot.action("ADMIN:EDIT_PRODUCT", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const products = await prisma.product.findMany({ orderBy: { createdAt: "desc" } });

        await ctx.editMessageText(
            `${iconOf("ADMIN_NOTE")} *Chọn sản phẩm để sửa:*`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    ...products.map((p) => [Markup.button.callback(`${iconOf(p.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF")} ${p.code} - ${p.name}`, `ADMIN:EDIT:${p.id}`)]),
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")],
                ]),
            }
        );
    });

    // Edit specific product
    bot.action(/^ADMIN:EDIT:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy`);

        let stockInfo = "";
        if (product.deliveryMode === "STOCK_LINES") {
            const [total, sold] = await Promise.all([
                prisma.stockItem.count({ where: { productId: product.id } }),
                prisma.stockItem.count({ where: { productId: product.id, isSold: true } }),
            ]);
            stockInfo = `\n${iconOf("ADMIN_STATS")} Stock: ${total - sold}/${total}`;
        }

        await ctx.editMessageText(
            `${iconOf("ADMIN_PRODUCTS")} <b>${escapeHtml(product.name)}</b>\n\n` +
            `Code: <code>${escapeHtml(product.code)}</code>\n` +
            `Giá: ${String(product.currency || "VND").toUpperCase() === "USD" ? `$${(product.price ?? 0).toLocaleString("en-US")}` : `${(product.price ?? 0).toLocaleString("vi-VN")}đ`}\n` +
            `Mode: ${escapeHtml(product.deliveryMode)}\n` +
            `Trạng thái: ${!product.isActive ? `${iconOf("STATUS_ERROR")} Tắt` : product.unlisted ? `${iconOf("STATUS_WARNING")} Bán riêng qua link` : `${iconOf("STATUS_SUCCESS")} Đang bán`}` +
            escapeHtml(stockInfo),
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(product.isActive ? `${iconOf("STATUS_ERROR")} Tắt` : `${iconOf("STATUS_SUCCESS")} Bật`, `ADMIN:TOGGLE:${product.id}`)],
                    // Chỉ hiện khi đang bật — unlisted không có nghĩa nếu SP đã tắt.
                    ...(product.isActive ? [[Markup.button.callback(
                        product.unlisted ? `${iconOf("STATUS_SUCCESS")} Hiện công khai` : `${iconOf("STATUS_WARNING")} Ẩn, chỉ bán qua link`,
                        `ADMIN:UNLIST:${product.id}`,
                    )]] : []),
                    [Markup.button.callback(`${iconOf("ADMIN_EDIT")} Sửa tên`, `ADMIN:RENAME:${product.id}`), Markup.button.callback(`${iconOf("ADMIN_NOTE")} Đổi mã SP`, `ADMIN:RECODE:${product.id}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_MONEY")} Đổi giá`, `ADMIN:PRICE:${product.id}`), Markup.button.callback(`${iconOf("VIP_TIER_3")} Giá VIP`, `ADMIN:VIP_PRICE:${product.id}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_ICON_EDIT")} Sửa icon`, `ADMIN:ICON_PRODUCT:${product.id}`), Markup.button.callback(`${iconOf("ADMIN_IMAGE")} Đổi ảnh`, `ADMIN:IMG:${product.id}`)],
                    ...(product.imageFileId || product.imageUrl ? [[Markup.button.callback(`${iconOf("ADMIN_DELETE")} Xóa ảnh`, `ADMIN:IMG_DEL:${product.id}`)]] : []),
                    [Markup.button.callback(`${iconOf("ADMIN_DOC")} Sửa mô tả`, `ADMIN:DESC:${product.id}`), Markup.button.callback(`${iconOf("ADMIN_NOTE")} Đổi payload`, `ADMIN:PAYLOAD:${product.id}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_CATEGORIES")} Đổi danh mục`, `ADMIN:MOVE_CAT:${product.id}`), Markup.button.callback(`${iconOf("ADMIN_STATS")} Lượt bán ảo`, `ADMIN:FAKE_SOLD:${product.id}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_DELETE")} Xoá sản phẩm`, `ADMIN:DELETE:${product.id}`)],
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")],
                ]),
            }
        );
    });

    // Toggle product
    bot.action(/^ADMIN:TOGGLE:(.+)$/, adminOnly, async (ctx) => {
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.answerCbQuery("Không tìm thấy sản phẩm");
        await prisma.product.update({
            where: { id: productId },
            data: { isActive: !product.isActive },
        });
        invalidateCategoryCache();
        await ctx.answerCbQuery("Đã cập nhật!");

        const updated = await prisma.product.findUnique({ where: { id: productId } });
        if (updated?.isActive && updated.unlisted !== true) {
            notifyProductsPutOnSale({ prisma, bot, products: [updated] }).catch((e) => {
                console.error("[admin:toggle] auto restock notify error:", e.message);
            });
        }
        await ctx.editMessageText(
            `${iconOf("STATUS_SUCCESS")} Đã ${updated.isActive ? "BẬT" : "TẮT"}: ${updated.name}`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );
    });

    // Toggle unlisted: ẩn khỏi danh mục/web shop nhưng vẫn bán được qua deep link.
    // Khác ADMIN:TOGGLE (tắt hẳn, không ai mua được).
    bot.action(/^ADMIN:UNLIST:(.+)$/, adminOnly, async (ctx) => {
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.answerCbQuery("Không tìm thấy sản phẩm");

        // Hàng cũ chưa có field unlisted → undefined, coi như đang công khai.
        const next = !(product.unlisted === true);
        const updated = await prisma.product.update({ where: { id: productId }, data: { unlisted: next } });
        invalidateCategoryCache();
        if (next === false && updated?.isActive !== false) {
            notifyProductsPutOnSale({ prisma, bot, products: [updated] }).catch((e) => {
                console.error("[admin:unlist] auto restock notify error:", e.message);
            });
        }
        await ctx.answerCbQuery(next ? "Đã ẩn — chỉ bán qua link" : "Đã hiện công khai");

        const link = next ? await getProductDeepLink(ctx.telegram, productId).catch(() => null) : null;
        const body = next
            ? `${iconOf("STATUS_WARNING")} <b>${escapeHtml(product.name)}</b> giờ chỉ bán qua link.\n\n` +
              `Không hiện trong danh mục bot và web shop. Ai có link vẫn mua bình thường.\n\n` +
              (link ? `${iconOf("ADMIN_NOTE")} <code>${escapeHtml(link)}</code>` : `${iconOf("STATUS_WARNING")} Chưa lấy được link — đặt TELEGRAM_BOT_USERNAME trong .env`)
            : `${iconOf("STATUS_SUCCESS")} <b>${escapeHtml(product.name)}</b> đã hiện công khai trở lại.`;

        await ctx.editMessageText(body, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${productId}`)]]),
        });
    });

    // Delete product
    bot.action(/^ADMIN:DELETE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.editMessageText(
            `${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );

        await ctx.editMessageText(
            `${iconOf("STATUS_WARNING")} Xác nhận xoá: *${product.name}*?`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_CONFIRM")} Xác nhận xoá`, `ADMIN:CONFIRM_DELETE:${productId}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:CONFIRM_DELETE:(.+)$/, adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đã xoá!");
        const productId = ctx.match[1];

        // Delete stock items first
        await prisma.stockItem.deleteMany({ where: { productId } });
        await prisma.product.delete({ where: { id: productId } });
        invalidateCategoryCache();

        await ctx.editMessageText(
            `${iconOf("STATUS_SUCCESS")} Đã xoá sản phẩm.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );
    });

    // Change price - Ask for new price
    bot.action(/^ADMIN:PRICE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.editMessageText(
            `${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );
        const currency = String(product.currency || "VND").toUpperCase();
        const priceLabel = currency === "USD" ? `$${product.price.toLocaleString("en-US")}` : `${product.price.toLocaleString("vi-VN")}đ`;
        adminSessions.set(ctx.from.id, { action: "CHANGE_PRICE", productId, productName: product.name, currency });

        await ctx.editMessageText(
            `${iconOf("ADMIN_MONEY")} *Đổi giá: ${product.name}*\n\nGiá hiện tại: ${priceLabel}\n\nNhập giá mới (${currency}):`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });

    // Change payload - Ask for new payload
    bot.action(/^ADMIN:PAYLOAD:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.editMessageText(
            `${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );
        adminSessions.set(ctx.from.id, { action: "CHANGE_PAYLOAD", productId, productName: product.name, mode: product.deliveryMode });

        let hint = "";
        if (product.deliveryMode === "TEXT") {
            hint = "Nhập nội dung text sẽ gửi cho khách:";
        } else if (product.deliveryMode === "FILE") {
            hint = "Nhập đường dẫn file (vd: files/ebook.pdf):";
        } else {
            hint = "Sản phẩm này dùng STOCK_LINES, không cần payload.";
        }

        await ctx.editMessageText(
            `${iconOf("ADMIN_NOTE")} *Đổi payload: ${product.name}*\n\nPayload hiện tại: ${product.payload || "(trống)"}\n\n${hint}`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });


    // Rename product
    bot.action(/^ADMIN:RENAME:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        adminSessions.set(ctx.from.id, { action: "RENAME_PRODUCT", productId, productName: product.name });
        await ctx.editMessageText(
            `${iconOf("ADMIN_EDIT")} <b>Sửa tên: ${escapeHtml(product.name)}</b>\n\nNhập tên mới:`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });

    // Recode product
    bot.action(/^ADMIN:RECODE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        adminSessions.set(ctx.from.id, { action: "RECODE_PRODUCT", productId, productName: product.name });
        await ctx.editMessageText(
            `${iconOf("ADMIN_NOTE")} <b>Đổi mã SP: ${escapeHtml(product.name)}</b>\n\nMã hiện tại: <code>${escapeHtml(product.code)}</code>\n\nNhập mã mới:`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });

    // VIP price
    bot.action(/^ADMIN:VIP_PRICE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        const currency = String(product.currency || "VND").toUpperCase();
        const vipLabel = product.vipPrice
            ? (currency === "USD" ? `$${product.vipPrice.toLocaleString("en-US")}` : `${product.vipPrice.toLocaleString("vi-VN")}đ`)
            : "Chưa có";
        adminSessions.set(ctx.from.id, { action: "CHANGE_VIP_PRICE", productId, productName: product.name, currency });
        await ctx.editMessageText(
            `${iconOf("VIP_TIER_3")} <b>Giá VIP: ${escapeHtml(product.name)}</b>\n\nGiá VIP hiện tại: <b>${vipLabel}</b>\n\nNhập giá VIP mới (${currency}):\n<i>Gửi "xoa" để xóa giá VIP.</i>`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });

    // Move to category
    bot.action(/^ADMIN:MOVE_CAT:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        const categories = await prisma.category.findMany({ orderBy: { order: "asc" } });
        await ctx.editMessageText(
            `${iconOf("ADMIN_CATEGORIES")} <b>Đổi danh mục: ${escapeHtml(product.name)}</b>\n\nChọn danh mục mới:`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    ...categories.map(cat => [Markup.button.callback(
                        `${cat.icon} ${cat.name}${cat.id === product.categoryId ? " ✓" : ""}`,
                        `ADMIN:SET_CAT:${productId}:${cat.id}`
                    )]),
                    [Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:SET_CAT:(.+):(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const categoryId = ctx.match[2];
        const [product, category] = await Promise.all([
            prisma.product.findUnique({ where: { id: productId } }),
            prisma.category.findUnique({ where: { id: categoryId } }),
        ]);
        if (!product || !category) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy`);

        await prisma.product.update({ where: { id: productId }, data: { categoryId } });
        invalidateCategoryCache();
        await ctx.editMessageText(
            `${iconOf("STATUS_SUCCESS")} Đã chuyển <b>${escapeHtml(product.name)}</b> sang danh mục <b>${escapeHtml(category.icon)} ${escapeHtml(category.name)}</b>`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${productId}`)]])}
        );
    });

    // Change product description
    bot.action(/^ADMIN:DESC:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        adminSessions.set(ctx.from.id, { action: "CHANGE_DESC", productId, productName: product.name });

        const current = product.description
            ? `Mô tả hiện tại:\n<blockquote>${escapeHtml(product.description)}</blockquote>\n\n`
            : `Chưa có mô tả.\n\n`;

        await ctx.editMessageText(
            `${iconOf("ADMIN_DOC")} <b>Sửa mô tả: ${escapeHtml(product.name)}</b>\n\n` +
            current +
            `Nhập mô tả mới (hỗ trợ nhiều dòng):\n` +
            `<i>Gửi "xoa" để xóa mô tả hiện tại.</i>`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]),
            }
        );
    });

    // Set fake sold count
    bot.action(/^ADMIN:FAKE_SOLD:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        adminSessions.set(ctx.from.id, { action: "CHANGE_FAKE_SOLD", productId, productName: product.name });

        await ctx.editMessageText(
            `${iconOf("ADMIN_STATS")} <b>Lượt bán ảo: ${escapeHtml(product.name)}</b>\n\n` +
            `Lượt bán ảo hiện tại: <b>${(product.soldFake || 0).toLocaleString("vi-VN")}</b>\n\n` +
            `Nhập số lượt bán ảo muốn cộng thêm vào lượt bán thật:\n` +
            `<i>Ví dụ: 500 → hiển thị = thực + 500\nGửi 0 để tắt.</i>`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]),
            }
        );
    });

    // Change product icon
    bot.action(/^ADMIN:ICON_PRODUCT:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);

        adminSessions.set(ctx.from.id, {
            action: "CHANGE_PRODUCT_ICON",
            productId,
            productName: product.name,
            currentIcon: product.icon || iconOf("ADMIN_PRODUCTS"),
        });
        const current = product.icon
            ? `Icon hiện tại: ${product.icon}${product.iconEmojiId ? `\nID: \`${product.iconEmojiId}\`` : ""}`
            : "Chưa có icon tùy chỉnh (đang dùng auto)";
        await ctx.editMessageText(
            `${iconOf("ADMIN_ICON_EDIT")} *Sửa icon: ${product.name}*\n\n${current}\n\nGửi emoji, custom emoji sticker hoặc dán Custom Emoji ID:\n_Gửi "reset" để xóa icon tùy chỉnh_`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });

    // Set product image
    bot.action(/^ADMIN:IMG:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm`);
        adminSessions.set(ctx.from.id, { action: "SET_PRODUCT_IMAGE", productId, productName: product.name });
        const currentLine = product.imageFileId ? `${iconOf("STATUS_SUCCESS")} Đã có ảnh` : "Chưa có ảnh";
        await ctx.editMessageText(
            `${iconOf("ADMIN_IMAGE")} <b>Đổi ảnh: ${escapeHtml(product.name)}</b>\n\n${currentLine}\n\nGửi ảnh mới vào đây (hoặc /cancel để huỷ):`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT:${productId}`)]]) }
        );
    });

    // Delete product image
    bot.action(/^ADMIN:IMG_DEL:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        await prisma.product.update({ where: { id: productId }, data: { imageFileId: null, imageUrl: null } });
        invalidateCategoryCache();
        await ctx.editMessageText(`${iconOf("STATUS_SUCCESS")} Đã xóa ảnh sản phẩm.`, Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, `ADMIN:EDIT:${productId}`)]]));
    });

    // Add stock - Select product
    bot.action("ADMIN:ADD_STOCK", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const products = await prisma.product.findMany({
            where: { deliveryMode: "STOCK_LINES" },
            orderBy: { createdAt: "desc" },
        });

        if (!products.length) {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Không có sản phẩm nào dùng STOCK_LINES`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
            );
        }

        await ctx.editMessageText(
            `${iconOf("ADMIN_STATS")} *Chọn sản phẩm để nạp stock:*`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    ...products.map((p) => [Markup.button.callback(p.name, `ADMIN:STOCK:${p.id}`)]),
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:STOCK:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.editMessageText(
            `${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );
        const available = await prisma.stockItem.count({ where: { productId, isSold: false } });
        // Reset session — chờ user chọn chế độ nhập
        adminSessions.delete(ctx.from.id);

        await ctx.editMessageText(
            `${iconOf("ADMIN_STATS")} *Nạp stock: ${product.name}*\n\n` +
            `Còn: ${available} items\n\n` +
            `Chọn chế độ nhập:\n` +
            `${iconOf("ADMIN_NOTE")} *Theo dòng* — mỗi dòng / file .txt nhiều dòng = 1 tài khoản\n` +
            `${iconOf("ADMIN_CATEGORIES")} *Mỗi file 1 sản phẩm* — toàn bộ nội dung file .txt = 1 tài khoản (giữ nguyên xuống dòng, hướng dẫn dài, v.v.)`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_NOTE")} Theo dòng`, `ADMIN:STOCK_LINES:${productId}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_CATEGORIES")} Mỗi file 1 sản phẩm`, `ADMIN:STOCK_FILE:${productId}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_DELETE")} Xóa toàn bộ kho`, `ADMIN:CLEAR_STOCK:${productId}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:PRODUCTS")],
                ]),
            }
        );
    });

    // Mode 1: nhập theo dòng (text hoặc .txt nhiều dòng)
    bot.action(/^ADMIN:STOCK_LINES:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Sản phẩm không tồn tại`);

        adminSessions.set(ctx.from.id, { action: "ADD_STOCK", productId, productName: product.name });

        await ctx.editMessageText(
            `${iconOf("ADMIN_NOTE")} *Nạp stock theo dòng: ${product.name}*\n\n` +
            `Gửi danh sách (mỗi dòng = 1 tài khoản)\n` +
            `Hoặc upload file .txt — mỗi dòng trong file = 1 tài khoản`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, `ADMIN:STOCK:${productId}`)],
                ]),
            }
        );
    });

    // Mode 2: mỗi file .txt = 1 stock item nguyên content
    bot.action(/^ADMIN:STOCK_FILE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.reply(`${iconOf("STATUS_ERROR")} Sản phẩm không tồn tại`);

        adminSessions.set(ctx.from.id, {
            action: "ADD_STOCK_FILE_PER_ITEM",
            productId,
            productName: product.name,
            uploadedCount: 0,
        });

        await ctx.editMessageText(
            `${iconOf("ADMIN_CATEGORIES")} *Nạp mỗi file = 1 sản phẩm: ${product.name}*\n\n` +
            `Upload từng file .txt — mỗi file là 1 tài khoản (giữ nguyên cả nội dung, kể cả xuống dòng).\n\n` +
            `Có thể upload liên tiếp nhiều file. Bấm *Xong* khi hết.`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_CONFIRM")} Xong`, `ADMIN:STOCK_FILE_DONE:${productId}`)],
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, `ADMIN:STOCK:${productId}`)],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:STOCK_FILE_DONE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const session = adminSessions.get(ctx.from.id);
        const uploaded = session?.action === "ADD_STOCK_FILE_PER_ITEM" ? (session.uploadedCount || 0) : 0;
        adminSessions.delete(ctx.from.id);

        const total = await prisma.stockItem.count({ where: { productId, isSold: false } });
        if (uploaded > 0) {
            invalidateStockCache(productId);
            await autoEnableOnStock(productId);
            resetLowStockUserNotified(productId, total).catch(() => {});
            const prod = await prisma.product.findUnique({ where: { id: productId } }).catch(() => null);
            if (prod && prod.isActive !== false && prod.unlisted !== true) {
                broadcastStockNotify(
                    bot,
                    prod.name,
                    productId,
                    uploaded,
                    total,
                    prod.imageFileId || prod.imageUrl || null,
                    Number(prod.price) > 0 ? { price: Number(prod.price), currency: prod.currency || "VND" } : undefined,
                ).catch((e) => console.error("[admin:stock_file_done] broadcastStockNotify error:", e.message));
            }
        }
        await ctx.editMessageText(
            `${iconOf("STATUS_SUCCESS")} *Hoàn tất nạp stock*\n\n` +
            `Đã thêm: ${uploaded} sản phẩm trong session\n` +
            `Tổng còn: ${total}`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_STATS")} Nạp tiếp`, `ADMIN:STOCK:${productId}`)],
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Sản phẩm`, "ADMIN:PRODUCTS")],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:CLEAR_STOCK:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const productId = ctx.match[1];
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return ctx.editMessageText(
            `${iconOf("STATUS_ERROR")} Không tìm thấy sản phẩm.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );

        await ctx.editMessageText(
            `${iconOf("ADMIN_DELETE")} *Xóa kho: ${product.name}*\n\n${iconOf("STATUS_WARNING")} Xóa toàn bộ hàng chưa bán?\nThao tác không thể hoàn tác!`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_CONFIRM")} Xác nhận xóa kho`, `ADMIN:CLEAR_STOCK_CONFIRM:${productId}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:STOCK:${productId}`)],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:CLEAR_STOCK_CONFIRM:(.+)$/, adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang xóa kho...");
        const productId = ctx.match[1];

        const result = await prisma.stockItem.deleteMany({ where: { productId, isSold: false } });

        adminSessions.delete(ctx.from.id);
        await ctx.editMessageText(
            `${iconOf("STATUS_SUCCESS")} Đã xóa ${result.count} items khỏi kho.`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PRODUCTS")]])
        );
    });

    // === ORDERS ===
    bot.action("ADMIN:ORDERS", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const orders = await prisma.order.findMany({
            orderBy: { createdAt: "desc" },
            take: 20,
            include: { product: true },
        });

        const emoji = {
            PENDING: iconOf("STATUS_PENDING"),
            PAID: iconOf("ADMIN_MONEY"),
            DELIVERED: iconOf("STATUS_SUCCESS"),
            CANCELED: iconOf("STATUS_ERROR"),
        };
        let msg = `${iconOf("ADMIN_ORDERS")} <b>Đơn hàng gần đây</b>\n\n`;

        for (const o of orders) {
            const pCode = escapeHtml(o.product?.code || o.product?.name || "[SP đã xóa]");
            msg += `${emoji[o.status] || "•"} <code>${escapeHtml(o.id.slice(-8))}</code> | ${pCode} x${o.quantity} | ${o.finalAmount.toLocaleString()}đ\n`;
        }

        await ctx.editMessageText(msg, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("STATUS_PENDING")} Chờ thanh toán`, "ADMIN:ORDERS:PENDING")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        }).catch((e) => {
            if (!String(e?.message || "").includes("message is not modified")) throw e;
        });
    });

    // Pending orders (for manual confirmation)
    //
    // ⚠️ Query này từng lọc `paymentMethod: "bank"` — một giá trị KHÔNG nơi nào trong
    // repo ghi ra (đơn chuyển khoản ngân hàng dùng `"vietqr"`). Nghĩa là màn "Đơn chờ
    // xác nhận" luôn rỗng và tính năng xác nhận tay CHẾT TỪ KHI VIẾT: admin không có
    // đường nào cứu một đơn QR mà bank-poller/IPN bỏ lỡ (API ngân hàng chết, nội dung
    // chuyển khoản bị khách gõ sai…). Sửa thành `"vietqr"`.
    //
    // Cố tình KHÔNG gộp đơn crypto vào đây: đơn USDT khớp theo SỐ TIỀN quy đổi từ tỷ
    // giá, xác nhận tay mà không đối soát chain là tự tặng hàng. Crypto đã có luồng
    // "tôi đã chuyển tiền" riêng để khách tự đẩy đơn lên cho poller soát.
    bot.action("ADMIN:ORDERS:PENDING", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const orders = await prisma.order.findMany({
            where: { status: "PENDING", paymentMethod: "vietqr" },
            orderBy: { createdAt: "asc" },
            include: { product: true },
            take: PENDING_CONFIRM_LIST_MAX + 1,
        });

        if (!orders.length) {
            return ctx.editMessageText(
                `${iconOf("STATUS_SUCCESS")} Không có đơn chờ xác nhận`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS")]])
            );
        }

        const shown = orders.slice(0, PENDING_CONFIRM_LIST_MAX);
        // Query lấy thừa MỘT dòng chỉ để biết còn đơn nữa hay không — số hiển thị và số
        // nút luôn bằng nhau, không có chuyện kể tên một đơn mà không có nút cho nó.
        const maybeMore = orders.length > shown.length;
        await ctx.editMessageText(
            `${iconOf("STATUS_PENDING")} <b>Đơn chuyển khoản chờ xác nhận</b>\n\n` +
            shown.map((o) => `<code>${escapeHtml(o.id.slice(-8).toUpperCase())}</code> | ${escapeHtml(o.product?.name || "[SP đã xóa]")} | ${o.finalAmount.toLocaleString()}đ`).join("\n") +
            // Danh sách xếp CŨ NHẤT TRƯỚC: xác nhận xong một đơn là lần mở kế tiếp tự
            // hiện đơn tiếp theo, nên không cần phân trang — chỉ cần nói rõ là còn.
            (maybeMore ? "\n\n<i>Còn đơn cũ hơn nữa — xác nhận bớt rồi mở lại màn này.</i>" : ""),
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    ...shown.map((o) => [Markup.button.callback(`${iconOf("STATUS_SUCCESS")} Xác nhận ${o.id.slice(-8).toUpperCase()}`, `ADMIN:CONFIRM_PAY:${o.id}`)]),
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS")],
                ]),
            }
        );
    });

    // ============================================
    // CATEGORY MANAGEMENT
    // ============================================

    // List categories
    bot.action("ADMIN:CATEGORIES", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const categories = await prisma.category.findMany({
            orderBy: [{ order: 'asc' }, { name: 'asc' }],
            include: {
                _count: { select: { products: true } }
            }
        });

        let msg = `${iconOf("ADMIN_CATEGORIES")} *QUẢN LÝ DANH MỤC*\n\n`;

        if (categories.length === 0) {
            msg += `${iconOf("ADMIN_EMPTY")} Chưa có danh mục nào`;
        } else {
            categories.forEach((cat, i) => {
                const status = iconOf(cat.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF");
                msg += `${i + 1}. ${cat.icon} *${cat.name}*\n`;
                msg += `   Trạng thái: ${status} | Sản phẩm: ${cat._count.products}\n\n`;
            });
        }

        const buttons = categories.map(cat => [
            Markup.button.callback(`${iconOf("ADMIN_EDIT")} ${cat.icon} ${cat.name}`, `ADMIN:EDIT_CAT:${cat.id}`)
        ]);

        buttons.push(
            [Markup.button.callback(`${iconOf("ADMIN_ADD")} Thêm danh mục`, "ADMIN:ADD_CATEGORY")],
            [Markup.button.callback(`${iconOf("NAV_BACK")} Admin Panel`, "SHOW_ADMIN_PANEL")]
        );

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard(buttons)
        });
    });

    // Add category - Step 1: Enter name
    bot.action("ADMIN:ADD_CATEGORY", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "ADD_CATEGORY_NAME" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_ADD")} *THÊM DANH MỤC MỚI*\n\n` +
            `${iconOf("ADMIN_NOTE")} Nhập tên danh mục:\n\n` +
            `_Ví dụ: Chat GPT, CapCut Pro..._`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:CATEGORIES")]])
            }
        );
    });

    // Edit category
    bot.action(/^ADMIN:EDIT_CAT:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];

        const category = await prisma.category.findUnique({ where: { id: catId } });
        if (!category) {
            return ctx.reply(`${iconOf("STATUS_ERROR")} Danh mục không tồn tại`);
        }

        const msg = `${iconOf("ADMIN_EDIT")} *CHỈNH SỬA DANH MỤC*\n\n` +
            `${category.icon} *${category.name}*\n` +
            `Thứ tự: ${category.order}\n` +
            `Trạng thái: ${iconOf(category.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF")} ${category.isActive ? "Hoạt động" : "Tắt"}\n` +
            (category.description ? `${iconOf("ADMIN_ORDERS")} Mô tả: ${category.description.slice(0, 50)}${category.description.length > 50 ? '...' : ''}` : '📋 Mô tả: _(chưa có)_');

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_NOTE")} Đổi tên`, `ADMIN:CAT_NAME:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_ICON_EDIT")} Đổi icon`, `ADMIN:CAT_ICON:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_QTY")} Đổi thứ tự`, `ADMIN:CAT_ORDER:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_ORDERS")} Sửa mô tả`, `ADMIN:CAT_DESC:${catId}`)],
                [Markup.button.callback(category.imageFileId ? `${iconOf("ADMIN_IMAGE")} Đổi ảnh banner` : `${iconOf("ADMIN_IMAGE")} Thêm ảnh banner`, `ADMIN:CAT_IMAGE:${catId}`)],
                [Markup.button.callback(
                    category.isActive ? `${iconOf("STATUS_ERROR")} Tắt` : `${iconOf("STATUS_SUCCESS")} Bật`,
                    `ADMIN:CAT_TOGGLE:${catId}`
                )],
                [Markup.button.callback(`${iconOf("ADMIN_DELETE")} Xoá danh mục`, `ADMIN:CAT_DELETE:${catId}`)],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Danh sách`, "ADMIN:CATEGORIES")]
            ])
        });
    });

    // Change category name
    bot.action(/^ADMIN:CAT_NAME:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];
        adminSessions.set(ctx.from.id, { action: "EDIT_CATEGORY_NAME", categoryId: catId });

        await ctx.editMessageText(
            `${iconOf("ADMIN_NOTE")} *ĐỔI TÊN DANH MỤC*\n\nNhập tên mới:`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT_CAT:${catId}`)]])
            }
        );
    });

    // Change category icon
    bot.action(/^ADMIN:CAT_ICON:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];
        const category = await prisma.category.findUnique({ where: { id: catId } });
        if (!category) return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy danh mục`);
        adminSessions.set(ctx.from.id, {
            action: "EDIT_CATEGORY_ICON",
            categoryId: catId,
            currentIcon: category.icon || iconOf("ADMIN_CATEGORIES"),
        });

        await ctx.editMessageText(
            `${iconOf("ADMIN_ICON_EDIT")} *ĐỔI ICON DANH MỤC*\n\n` +
            `Nhập emoji hoặc dán Custom Emoji ID:\n\n` +
            `_Ví dụ: 📧 hoặc 5368324170671202286_`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT_CAT:${catId}`)]])
            }
        );
    });

    // Change category order
    bot.action(/^ADMIN:CAT_ORDER:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];
        adminSessions.set(ctx.from.id, { action: "EDIT_CATEGORY_ORDER", categoryId: catId });

        await ctx.editMessageText(
            `${iconOf("ADMIN_QTY")} *ĐỔI THỨ TỰ DANH MỤC*\n\n` +
            `Nhập số thứ tự (1, 2, 3...):`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT_CAT:${catId}`)]])
            }
        );
    });

    // Edit category description
    bot.action(/^ADMIN:CAT_DESC:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];
        adminSessions.set(ctx.from.id, { action: "EDIT_CATEGORY_DESC", categoryId: catId });
        await ctx.editMessageText(
            `${iconOf("ADMIN_ORDERS")} *SỬA MÔ TẢ DANH MỤC*\n\nNhập mô tả (hoặc gửi "-" để xoá):`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT_CAT:${catId}`)]]) }
        );
    });

    // Edit category banner image
    bot.action(/^ADMIN:CAT_IMAGE:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];
        adminSessions.set(ctx.from.id, { action: "EDIT_CATEGORY_IMAGE", categoryId: catId });
        await ctx.editMessageText(
            `${iconOf("ADMIN_IMAGE")} *THÊM ẢNH BANNER DANH MỤC*\n\nGửi 1 hình ảnh bất kỳ để đặt làm banner.\nGửi "-" để xoá ảnh hiện tại.`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT_CAT:${catId}`)]]) }
        );
    });

    // Toggle category active status
    bot.action(/^ADMIN:CAT_TOGGLE:(.+)$/i, adminOnly, async (ctx) => {
        const catId = ctx.match[1];

        const category = await prisma.category.findUnique({ where: { id: catId } });
        if (!category) return ctx.answerCbQuery("Không tìm thấy danh mục");
        await prisma.category.update({
            where: { id: catId },
            data: { isActive: !category.isActive }
        });
        invalidateCategoryCache();

        await ctx.answerCbQuery(`${iconOf("STATUS_SUCCESS")} Đã ${category.isActive ? 'tắt' : 'bật'} danh mục`).catch(() => {});

        // Refresh edit page
        const updatedCat = await prisma.category.findUnique({ where: { id: catId } });
        const msg = `${iconOf("ADMIN_EDIT")} *CHỈNH SỬA DANH MỤC*\n\n` +
            `${updatedCat.icon} *${updatedCat.name}*\n` +
            `Thứ tự: ${updatedCat.order}\n` +
            `Trạng thái: ${iconOf(updatedCat.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF")} ${updatedCat.isActive ? "Hoạt động" : "Tắt"}\n` +
            (updatedCat.description ? `${iconOf("ADMIN_ORDERS")} Mô tả: ${updatedCat.description.slice(0, 50)}${updatedCat.description.length > 50 ? '...' : ''}` : '📋 Mô tả: _(chưa có)_');

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_NOTE")} Đổi tên`, `ADMIN:CAT_NAME:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_ICON_EDIT")} Đổi icon`, `ADMIN:CAT_ICON:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_QTY")} Đổi thứ tự`, `ADMIN:CAT_ORDER:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_ORDERS")} Sửa mô tả`, `ADMIN:CAT_DESC:${catId}`)],
                [Markup.button.callback(updatedCat.imageFileId ? `${iconOf("ADMIN_IMAGE")} Đổi ảnh banner` : `${iconOf("ADMIN_IMAGE")} Thêm ảnh banner`, `ADMIN:CAT_IMAGE:${catId}`)],
                [Markup.button.callback(
                    updatedCat.isActive ? `${iconOf("STATUS_ERROR")} Tắt` : `${iconOf("STATUS_SUCCESS")} Bật`,
                    `ADMIN:CAT_TOGGLE:${catId}`
                )],
                [Markup.button.callback(`${iconOf("ADMIN_DELETE")} Xoá danh mục`, `ADMIN:CAT_DELETE:${catId}`)],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Danh sách`, "ADMIN:CATEGORIES")]
            ])
        });
    });

    // Delete category confirmation
    bot.action(/^ADMIN:CAT_DELETE:(.+)$/i, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const catId = ctx.match[1];

        const category = await prisma.category.findUnique({
            where: { id: catId },
            include: { _count: { select: { products: true } } }
        });

        const msg = `${iconOf("ADMIN_DELETE")} *XOÁ DANH MỤC*\n\n` +
            `${category.icon} *${category.name}*\n\n` +
            `${iconOf("STATUS_WARNING")} Danh mục có ${category._count.products} sản phẩm.\n` +
            `Các sản phẩm sẽ KHÔNG bị xoá, chỉ mất liên kết danh mục.\n\n` +
            `Xác nhận xoá?`;

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_CONFIRM")} Xác nhận xoá`, `ADMIN:CAT_DELETE_CONFIRM:${catId}`)],
                [Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, `ADMIN:EDIT_CAT:${catId}`)]
            ])
        });
    });

    // Confirm delete category
    bot.action(/^ADMIN:CAT_DELETE_CONFIRM:(.+)$/i, adminOnly, async (ctx) => {
        const catId = ctx.match[1];

        await prisma.category.delete({ where: { id: catId } });
        invalidateCategoryCache();

        await ctx.answerCbQuery(`${iconOf("STATUS_SUCCESS")} Đã xoá danh mục`).catch(() => {});

        // Redirect to category list
        const categories = await prisma.category.findMany({
            orderBy: [{ order: 'asc' }, { name: 'asc' }],
            include: { _count: { select: { products: true } } }
        });

        let msg = `${iconOf("ADMIN_CATEGORIES")} *QUẢN LÝ DANH MỤC*\n\n`;

        if (categories.length === 0) {
            msg += `${iconOf("ADMIN_EMPTY")} Chưa có danh mục nào`;
        } else {
            categories.forEach((cat, i) => {
                const status = iconOf(cat.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF");
                msg += `${i + 1}. ${cat.icon} *${cat.name}*\n`;
                msg += `   Trạng thái: ${status} | Sản phẩm: ${cat._count.products}\n\n`;
            });
        }

        const buttons = categories.map(cat => [
            Markup.button.callback(`${iconOf("ADMIN_EDIT")} ${cat.icon} ${cat.name}`, `ADMIN:EDIT_CAT:${cat.id}`)
        ]);

        buttons.push(
            [Markup.button.callback(`${iconOf("ADMIN_ADD")} Thêm danh mục`, "ADMIN:ADD_CATEGORY")],
            [Markup.button.callback(`${iconOf("NAV_BACK")} Admin Panel`, "SHOW_ADMIN_PANEL")]
        );

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard(buttons)
        });
    });

    // Xác nhận tay một đơn chuyển khoản — BƯỚC 1: màn hỏi lại.
    //
    // Trước đây `ADMIN:CONFIRM_PAY` là MỘT nút bấm ăn ngay: nó nằm trong một danh sách
    // tới 5 nút "Xác nhận XXXXXXXX" trông y hệt nhau, một cú chạm nhầm là một đơn
    // chuyển sang PAID và `deliverOrder` cấp API key THẬT (hoặc thả StockItem thật) mà
    // không có đồng nào vào tài khoản. Hàng đã đi thì không lấy lại được.
    //
    // Đổi thành hai bước theo đúng idiom sẵn có của file này (`ADMIN:DELETE:` →
    // `ADMIN:CONFIRM_DELETE:`, `ADMIN:CLEAR_STOCK:` → `ADMIN:CLEAR_STOCK_CONFIRM:`).
    // Màn hỏi lại cũng là chỗ hiện SỐ TIỀN và NỘI DUNG CHUYỂN KHOẢN để admin đối chiếu
    // với sao kê ngân hàng — đó mới là lý do tồn tại của nút này.
    bot.action(/^ADMIN:CONFIRM_PAY:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({ where: { id: orderId }, include: { product: true } });
        if (!order) {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Đơn không hợp lệ`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
            );
        }
        if (order.status !== "PENDING") {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Đơn đang ở trạng thái ${order.status}, không thể xác nhận`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
            );
        }

        await ctx.editMessageText(
            `${iconOf("STATUS_WARNING")} *Xác nhận đã thu tiền đơn này?*\n\n` +
            `Mã đơn: \`${order.id.slice(-8).toUpperCase()}\`\n` +
            `Sản phẩm: ${order.product?.name || order.productId}\n` +
            `Số tiền: *${Number(order.finalAmount || 0).toLocaleString()}đ*\n` +
            `Phương thức: \`${order.paymentMethod || "?"}\`\n` +
            `Nội dung CK mong đợi: \`${order.paymentRef || order.id.slice(-8).toUpperCase()}\`\n\n` +
            `_Chỉ bấm xác nhận khi thấy khoản tiền NÀY trong sao kê ngân hàng. ` +
            `Đơn sẽ được giao ngay và không thu hồi được._`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_CONFIRM")} Đã thu tiền — giao hàng`, `ADMIN:CONFIRM_PAY_DO:${orderId}`)],
                    [Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:ORDERS:PENDING")],
                ]),
            }
        );
    });

    // BƯỚC 2: thực sự xác nhận + giao hàng.
    bot.action(/^ADMIN:CONFIRM_PAY_DO:(.+)$/, adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang xử lý...");
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({ where: { id: orderId }, include: { product: true } });
        if (!order) {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Đơn không hợp lệ`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
            );
        }
        if (order.status !== "PENDING") {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Đơn đang ở trạng thái ${order.status}, không thể xác nhận`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
            );
        }

        // Atomic claim — tránh race với bank-poller/IPN webhook đang xử lý song song.
        // `paymentRef` GHI ĐÈ bằng `MANUAL:<adminId>` chứ không giữ nguyên nội dung
        // chuyển khoản: với đơn PENDING, `paymentRef` đang chứa NỘI DUNG MONG ĐỢI
        // (`SHOPxxxxxxxx`) chứ không phải bằng chứng đã thu. Giữ nó lại thì đơn admin
        // bấm tay không khác gì đơn ngân hàng xác nhận — mất dấu vết đúng chỗ cần dấu
        // vết nhất. Nội dung mong đợi vẫn suy ra được từ mã đơn 8 ký tự.
        //
        // Hệ quả có chủ đích: nếu TIỀN THẬT tới sau đó, `isOrderSettledBy` không còn
        // khớp nên bank-poller/IPN sẽ coi là giao dịch không có đơn và báo admin qua
        // `alertUnmatchedBankTransfer`. Đó là tín hiệu ĐÚNG — có tiền vào cho một đơn
        // đã được thả bằng tay, admin cần biết để không hoàn/đòi nhầm.
        const claimed = await prisma.order.updateMany({
            where: { id: orderId, status: "PENDING" },
            data: { status: "PAID", paymentRef: `MANUAL:${ctx.from.id}` },
        });
        if (claimed.count === 0) {
            return ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Đơn đã được xử lý bởi nguồn khác`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
            );
        }

        // CLAUDE.md: "Admin actions phải được log qua audit.js". Đây là hành động admin
        // nhạy cảm nhất trong panel — nó phát hàng thật mà không có dòng tiền nào —
        // nên vừa ghi audit vừa đẩy lên kênh log. Ghi TRƯỚC khi giao: nếu giao hàng
        // crash thì vẫn còn dấu vết là ai đã thả đơn này.
        await logAction(ctx.from.id, Actions.CONFIRM_ORDER, order.id, {
            manual: true,
            amount: order.finalAmount,
            paymentMethod: order.paymentMethod,
            product: order.product?.name || order.productId,
            expectedContent: order.paymentRef || null,
        });
        sendLog("ORDER",
            `🖐 *XÁC NHẬN THU TIỀN BẰNG TAY*\n` +
            `👤 Admin: \`${ctx.from.id}\`\n` +
            `🆔 Order: \`${order.id.slice(-8).toUpperCase()}\`\n` +
            `📦 SP: ${order.product?.name || order.productId}\n` +
            `💰 Số tiền: ${Number(order.finalAmount || 0).toLocaleString()}đ\n` +
            `💳 Phương thức: \`${order.paymentMethod || "?"}\`\n` +
            `_Đơn được thả thủ công, KHÔNG có giao dịch ngân hàng nào khớp tự động._`
        );

        // Import and call delivery — phải truyền `telegram: bot.telegram`,
        // truyền `bot` trực tiếp khiến delivery.js coi như null → không gửi tin cho user.
        const { deliverOrder } = await import("./delivery.js");
        const updatedOrder = await prisma.order.findUnique({ where: { id: orderId } });
        const result = await deliverOrder({ prisma, telegram: bot.telegram, order: updatedOrder });

        // Đã claim sang PAID rồi thì đừng báo "đã giao hàng" khi delivery từ chối:
        // đơn đang nằm ở PAID/DELIVERING và cần `delivery-recovery` hoặc admin can
        // thiệp. Nói dối ở đây là admin tưởng xong và bỏ đi.
        if (result?.skipped) {
            return ctx.editMessageText(
                `${iconOf("STATUS_WARNING")} Đã chuyển sang PAID nhưng CHƯA giao được (${result.reason}). ` +
                `Đơn \`${order.id.slice(-8).toUpperCase()}\` sẽ được delivery-recovery thử lại.`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
            );
        }

        await ctx.editMessageText(
            `${iconOf("STATUS_SUCCESS")} Đã xác nhận và giao hàng: ${orderId.slice(-8).toUpperCase()}`,
            Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:ORDERS:PENDING")]])
        );
    });

    bot.action(/^ADMIN:API_RETRY_BAL:(.+)$/, adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang kiểm tra số dư nguồn...").catch(() => {});
        const orderId = ctx.match[1];
        const order = await prisma.order.findUnique({ where: { id: orderId }, include: { product: true } });
        if (!order) {
            return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy đơn hàng.`);
        }
        const shortId = formatOrderCode(order.id);
        if (order.status === "DELIVERED") {
            return ctx.reply(`${iconOf("STATUS_SUCCESS")} Đơn <code>${escapeHtml(shortId)}</code> đã được giao trước đó rồi.`, { parse_mode: "HTML" });
        }
        if (order.status !== "PAID") {
            return ctx.reply(`${iconOf("STATUS_WARNING")} Đơn <code>${escapeHtml(shortId)}</code> đang ở trạng thái <b>${escapeHtml(order.status)}</b>, không thể giao lại.`, { parse_mode: "HTML" });
        }
        if (order.deliveryRef && String(order.deliveryRef).trim()) {
            return ctx.reply(
                `${iconOf("STATUS_WARNING")} Đơn <code>${escapeHtml(shortId)}</code> đang có cờ <code>${escapeHtml(order.deliveryRef)}</code> — vui lòng đối soát bên nhà cung cấp trước khi gỡ WIP.`,
                { parse_mode: "HTML" }
            );
        }

        if (order.product?.deliveryMode === "API_CALL") {
            const cfg = parseApiCallConfig(order.product);
            if (cfg?.balanceEndpoint) {
                const [bal, cost] = await Promise.all([
                    fetchProviderBalance(order.product).catch(() => null),
                    fetchProviderOrderCost(order.product, order.quantity).catch(() => null),
                ]);
                if (bal && bal.acceptingOrders === false) {
                    return ctx.reply(
                        `${iconOf("STATUS_WARNING")} Nhà cung cấp cho đơn <code>${escapeHtml(shortId)}</code> hiện đang bảo trì/tạm ngưng nhận đơn.`,
                        { parse_mode: "HTML" }
                    );
                }
                const coverage = evaluateProviderBalanceCoverage(bal, cost);
                if (bal && cost && coverage.knownCost && !coverage.canCover) {
                    return ctx.reply(
                        `${iconOf("STATUS_WARNING")} Nguồn cho đơn <code>${escapeHtml(shortId)}</code> vẫn chưa đủ số dư.\n`
                        + `• Hiện có: <b>${escapeHtml(formatProviderBalanceDisplay(bal))}</b>\n`
                        + `• Cần tối thiểu: <b>${escapeHtml(formatProviderCostDisplay(cost, bal.creditPriceVnd))}</b>`,
                        { parse_mode: "HTML" }
                    );
                }
            }
        }

        try {
            const { deliverOrder } = await import("./delivery.js");
            const result = await deliverOrder({
                prisma,
                telegram: bot.telegram,
                order,
                silentCustomerFailure: true,
                skipAdminLowBalanceAlert: true,
            });
            const updated = await prisma.order.findUnique({ where: { id: order.id } });
            await logAction(ctx.from.id, Actions.RETRY_API_ORDER, order.id, {
                status: updated?.status,
                deliveryRef: result?.deliveryRef || updated?.deliveryRef || null,
            });
            if (updated?.status === "DELIVERED") {
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} Đã giao thành công đơn <code>${escapeHtml(shortId)}</code> cho khách!`,
                    { parse_mode: "HTML" }
                );
                recoverWaitingBalanceOrdersOnce({ prisma, telegram: bot.telegram }).catch(() => {});
            } else {
                await ctx.reply(
                    `${iconOf("STATUS_WARNING")} Đơn <code>${escapeHtml(shortId)}</code> hiện ở trạng thái <b>${escapeHtml(updated?.status || order.status)}</b> (${escapeHtml(updated?.deliveryRef || "chưa giao")}).`,
                    { parse_mode: "HTML" }
                );
            }
        } catch (err) {
            await ctx.reply(
                `${iconOf("STATUS_ERROR")} Chưa giao được đơn <code>${escapeHtml(shortId)}</code>: <code>${escapeHtml(err.message)}</code>`,
                { parse_mode: "HTML" }
            );
        }
    });

    // === STATS ===
    bot.action("ADMIN:STATS", adminOnly, async (ctx) => {
        answerCallback(ctx);

        await ctx.editMessageText(
            `${iconOf("ADMIN_STATS")} *Chọn khoảng thời gian:*`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_DATE")} Hôm nay`, "ADMIN:STATS:today")],
                    [Markup.button.callback(`${iconOf("ADMIN_DATE")} 7 ngày`, "ADMIN:STATS:week")],
                    [Markup.button.callback(`${iconOf("ADMIN_DATE")} 30 ngày`, "ADMIN:STATS:month")],
                    [Markup.button.callback(`${iconOf("ADMIN_TREND")} Tất cả`, "ADMIN:STATS:all")],
                    [Markup.button.callback(`${iconOf("ADMIN_STATS")} Biểu đồ`, "ADMIN:STATS:chart")],
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
                ]),
            }
        );
    });

    bot.action(/^ADMIN:STATS:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const period = ctx.match[1];

        if (period === "chart") {
            const data = await getRevenueByDay(7);
            const chart = generateTextChart(data);

            await ctx.editMessageText(
                `${iconOf("ADMIN_STATS")} *Doanh thu 7 ngày qua*\n\n${chart}`,
                {
                    parse_mode: "Markdown",
                    ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:STATS")]]),
                }
            );
            return;
        }

        const msg = await getStatsMessage(period);

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:STATS")]]),
        }).catch((e) => {
            if (!String(e?.message || "").includes("message is not modified")) throw e;
        });
    });

    // === COUPONS ===
    bot.action("ADMIN:COUPONS", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const coupons = await listCoupons();

        let msg = `${iconOf("ADMIN_COUPONS")} *Mã giảm giá*\n\n`;
        for (const c of coupons) {
            const status = iconOf(c.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF");
            const type = c.discountType === "PERCENT" ? `${c.discount}%` : `${c.discount.toLocaleString()}đ`;
            msg += `${status} \`${c.code}\` - ${type} (${c.usedCount}/${c.maxUses || "∞"})\n`;
        }

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_ADD")} Thêm mã`, "ADMIN:ADD_COUPON")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        });
    });

    bot.action("ADMIN:ADD_COUPON", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "ADD_COUPON" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_ADD")} *Thêm mã giảm giá*\n\nNhập theo format:\n\`CODE|DISCOUNT|TYPE|MAX_USES\`\n\nVí dụ:\n\`SALE50|50|PERCENT|100\`\n\`GIAM10K|10000|FIXED|50\``,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:COUPONS")]]) }
        );
    });

    // === GIFTCODES ===
    bot.action("ADMIN:GIFTCODES", adminOnly, async (ctx) => {
        answerCallback(ctx);
        await sendGiftCodeScreen(ctx, true);
    });

    async function sendGiftCodeScreen(ctx, edit = true) {
        const codes = await listGiftCodes(20);

        let msg = `${iconOf("ADMIN_GIFTCODES")} *Giftcode*\n\n`;
        if (!codes.length) {
            msg += `${iconOf("ADMIN_EMPTY")} Chưa có mã nào.\n`;
        } else {
            for (const g of codes) {
                const status = iconOf(g.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF");
                const uses = `${g.usedCount}/${g.maxUses || "∞"}`;
                const expired = g.expiresAt && new Date(g.expiresAt) < new Date() ? " ⏰hết hạn" : "";
                const reward = g.rewardType === "APIKEY"
                    ? `🔑 key ${g.quotaMinM || FREE_MIN_M}–${g.quotaMaxM || FREE_MAX_M}M token`
                    : `💰 ${(g.amount || 0).toLocaleString("vi-VN")}đ`;
                msg += `${status} \`${g.code}\` — ${reward} (${uses})${expired}\n`;
            }
        }
        msg += `\nMã ví cộng tiền vào số dư; mã API key cấp key sk-\\* miễn phí (quota random).`;

        const keyboard = Markup.inlineKeyboard([
            [Markup.button.callback(`${iconOf("ADMIN_ADD")} Tạo mã ví`, "ADMIN:ADD_GIFTCODE")],
            [Markup.button.callback(`${iconOf("APIKEY_BUY")} Tạo mã API key`, "ADMIN:ADD_GIFTCODE_KEY")],
            [Markup.button.callback(`${iconOf("ADMIN_QTY")} Tạo nhiều mã`, "ADMIN:ADD_GIFTCODE_BATCH")],
            [Markup.button.callback(`${iconOf("ADMIN_SEARCH")} Chi tiết / lịch sử đổi`, "ADMIN:GIFTCODE_INFO")],
            [Markup.button.callback(`${iconOf("ADMIN_RESET")} Bật/tắt mã`, "ADMIN:TOGGLE_GIFTCODE")],
            [Markup.button.callback(`${iconOf("ADMIN_DELETE")} Xoá mã`, "ADMIN:DELETE_GIFTCODE")],
            [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
        ]);

        if (edit) {
            await ctx.editMessageText(msg, { parse_mode: "Markdown", ...keyboard });
        } else {
            await ctx.reply(msg, { parse_mode: "Markdown", ...keyboard });
        }
    }

    bot.action("ADMIN:ADD_GIFTCODE_KEY", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "ADD_GIFTCODE_KEY" });

        await ctx.editMessageText(
            `${iconOf("APIKEY_BUY")} *Tạo giftcode API key miễn phí*\n\n`
            + "Nhập theo format:\n`CODE|QUOTA_MIN_M|QUOTA_MAX_M|MAX_USES|PER_USER|NGÀY_HẾT_HẠN|GHI_CHÚ`\n\n"
            + "Chỉ `CODE` là bắt buộc.\n"
            + "• `CODE` — để `AUTO` để bot tự sinh mã\n"
            + `• \`QUOTA_MIN_M\`/\`QUOTA_MAX_M\` — miền quota theo TRIỆU token, mặc định ${GIFT_QUOTA_HINT}\n`
            + `• Quota random có trọng số: số càng lớn càng hiếm (${giftQuotaOddsHint()})\n`
            + "• `MAX_USES` — tổng số lần dùng, bỏ trống = không giới hạn\n"
            + "• `PER_USER` — số lần mỗi khách được đổi, mặc định 1\n\n"
            + "Ví dụ:\n"
            + `\`WELCOME2|${FREE_MIN_M}|${FREE_MAX_M}|500|1||Quà chào mừng\`\n`
            + "`AUTO`",
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:GIFTCODES")]]) }
        );
    });

    bot.action("ADMIN:ADD_GIFTCODE", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "ADD_GIFTCODE" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_ADD")} *Tạo giftcode cộng ví*\n\n`
            + "Nhập theo format:\n`CODE|SỐ_TIỀN|MAX_USES|PER_USER|NGÀY_HẾT_HẠN|GHI_CHÚ`\n\n"
            + "Chỉ 2 phần đầu là bắt buộc.\n"
            + "• `CODE` — để `AUTO` để bot tự sinh mã\n"
            + "• `MAX_USES` — tổng số lần dùng, bỏ trống = không giới hạn\n"
            + "• `PER_USER` — số lần mỗi khách được đổi, mặc định 1\n"
            + "• `NGÀY_HẾT_HẠN` — dạng `2026-12-31`, bỏ trống = không hết hạn\n\n"
            + "Ví dụ:\n"
            + "`TET2026|50000|100|1|2026-02-20|Chúc mừng năm mới`\n"
            + "`AUTO|20000`",
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:GIFTCODES")]]) }
        );
    });

    bot.action("ADMIN:ADD_GIFTCODE_BATCH", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "ADD_GIFTCODE_BATCH" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_QTY")} *Tạo nhiều giftcode ngẫu nhiên*\n\n`
            + "Nhập theo format:\n`SỐ_LƯỢNG|SỐ_TIỀN|PREFIX|NGÀY_HẾT_HẠN`\n\n"
            + "Mỗi mã dùng được 1 lần, 1 khách.\n"
            + "• `PREFIX` — tiền tố mã, mặc định `GIFT`\n"
            + "• Tối đa 200 mã mỗi lần\n\n"
            + "Ví dụ:\n`50|20000|TET|2026-02-20`\n`10|100000`",
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:GIFTCODES")]]) }
        );
    });

    bot.action("ADMIN:GIFTCODE_INFO", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "GIFTCODE_INFO" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_SEARCH")} *Chi tiết giftcode*\n\nNhập mã cần xem:`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:GIFTCODES")]]) }
        );
    });

    bot.action("ADMIN:TOGGLE_GIFTCODE", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "TOGGLE_GIFTCODE" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_RESET")} *Bật/tắt giftcode*\n\nNhập mã cần đổi trạng thái:`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:GIFTCODES")]]) }
        );
    });

    bot.action("ADMIN:DELETE_GIFTCODE", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "DELETE_GIFTCODE" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_DELETE")} *Xoá giftcode*\n\nNhập mã cần xoá.\n\n`
            + `${iconOf("STATUS_WARNING")} Lịch sử đổi mã được giữ lại để đối soát tiền đã cộng vào ví.`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:GIFTCODES")]]) }
        );
    });

    // === USERS ===
    bot.action("ADMIN:USERS", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const totalUsers = await prisma.user.count();
        const activeToday = await prisma.order.findMany({
            where: { createdAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) } },
            distinct: ["odelegramId"],
        });

        const topBuyers = await prisma.order.groupBy({
            by: ["odelegramId"],
            where: { status: "DELIVERED" },
            _sum: { finalAmount: true },
            _count: true,
            orderBy: { _sum: { finalAmount: "desc" } },
            take: 5,
        });

        let msg = `${iconOf("ADMIN_USERS")} *Người dùng*\n\n`;
        msg += `${iconOf("ADMIN_STATS")} Tổng: ${totalUsers}\n`;
        msg += `${iconOf("ADMIN_DATE")} Hoạt động hôm nay: ${activeToday.length}\n\n`;
        msg += `${iconOf("ADMIN_TOP")} *Top mua hàng:*\n`;

        for (let i = 0; i < topBuyers.length; i++) {
            const b = topBuyers[i];
            msg += `${i + 1}. ${b.odelegramId} - ${b._sum.finalAmount.toLocaleString()}đ (${b._count} đơn)\n`;
        }

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")]]),
        });
    });

    // === BACKUP ===
    bot.action("ADMIN:BACKUP", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const backups = await listBackups();

        let msg = `${iconOf("ADMIN_SAVE")} *Backup*\n\n`;
        if (backups.length) {
            msg += `${iconOf("ADMIN_CATEGORIES")} Backups gần đây:\n`;
            for (const b of backups.slice(0, 5)) {
                msg += `• ${b.filename} (${(b.size / 1024).toFixed(1)}KB)\n`;
            }
        } else {
            msg += `Chưa có backup nào.`;
        }

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_SAVE")} Tạo backup ngay`, "ADMIN:CREATE_BACKUP")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        });
    });

    bot.action("ADMIN:CREATE_BACKUP", adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang tạo backup...");

        const result = await createBackup(bot);
        await logAction(ctx.from.id, Actions.BACKUP, null, { success: result.success });

        if (result.success) {
            await ctx.editMessageText(
                `${iconOf("STATUS_SUCCESS")} Backup thành công!\n${iconOf("ADMIN_CATEGORIES")} ${result.filename}\n${iconOf("ADMIN_STATS")} ${(result.size / 1024).toFixed(1)}KB`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:BACKUP")]])
            );
        } else {
            await ctx.editMessageText(
                `${iconOf("STATUS_ERROR")} Backup thất bại: ${result.error}`,
                Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:BACKUP")]])
            );
        }
    });

    // === VIP MANAGEMENT ===
    bot.action("ADMIN:VIP", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const levels = await getVipLevels();
        let msg = `${iconOf("ADMIN_VIP")} *Quản lý VIP*\n\n`;

        for (const l of levels) {
            msg += `${getVipEmoji(l.level)} *${l.name}* (Level ${l.level})\n`;
            msg += `├─ Chi tiêu: ${l.minSpent.toLocaleString()}đ\n`;
            msg += `├─ Giảm giá: ${l.discountPercent}%\n`;
            msg += `└─ Hoa hồng: ${l.referralBonus}%\n\n`;
        }

        const vipUsers = await prisma.user.count({ where: { vipLevel: { gt: 0 } } });
        msg += `\n${iconOf("ADMIN_STATS")} Tổng VIP: ${vipUsers} users`;

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ACCOUNT")} Set VIP User`, "ADMIN:SET_VIP")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        });
    });

    bot.action("ADMIN:SET_VIP", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "SET_VIP" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_VIP")} *Set VIP cho User*\n\nNhập theo format:\n\`TELEGRAM_ID|LEVEL\`\n\nVí dụ: \`123456789|2\`\n\nLevels: 0=Thường, 1=Bạc, 2=Vàng, 3=Kim Cương`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:VIP")]]) }
        );
    });

    // === WALLET MANAGEMENT ===
    bot.action("ADMIN:WALLET", adminOnly, async (ctx) => {
        answerCallback(ctx);

        // Get total wallet stats
        const wallets = await prisma.wallet.findMany();
        const totalBalance = wallets.reduce((sum, w) => sum + w.balance, 0);
        const walletCount = wallets.length;

        const msg = `${iconOf("ADMIN_MONEY")} *Quản lý Ví Khách hàng*\n\n` +
            `${iconOf("ADMIN_STATS")} Tổng ví: ${walletCount}\n` +
            `${iconOf("ADMIN_MONEY")} Tổng số dư: ${totalBalance.toLocaleString()}đ\n\n` +
            `Chọn thao tác:`;

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_SEARCH")} Tra cứu số dư`, "ADMIN:WALLET_CHECK")],
                [Markup.button.callback(`${iconOf("ADMIN_ADD")} Cộng tiền`, "ADMIN:WALLET_ADD")],
                [Markup.button.callback(`${iconOf("WALLET_TX_ADMIN_DEDUCT")} Trừ tiền`, "ADMIN:WALLET_DEDUCT")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        });
    });

    bot.action("ADMIN:WALLET_CHECK", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "WALLET_CHECK" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_SEARCH")} *Tra cứu số dư*\n\nNhập Telegram ID của khách hàng:`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:WALLET")]]) }
        );
    });

    bot.action("ADMIN:WALLET_ADD", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "WALLET_ADD" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_ADD")} *Cộng tiền vào ví*\n\nNhập theo format:\n\`TELEGRAM_ID|SỐ_TIỀN|LÝ_DO\`\n\nVí dụ: \`123456789|50000|Bonus chương trình\``,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:WALLET")]]) }
        );
    });

    bot.action("ADMIN:WALLET_DEDUCT", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "WALLET_DEDUCT" });

        await ctx.editMessageText(
            `${iconOf("WALLET_TX_ADMIN_DEDUCT")} *Trừ tiền khỏi ví*\n\nNhập theo format:\n\`TELEGRAM_ID|SỐ_TIỀN|LÝ_DO\`\n\nVí dụ: \`123456789|20000|Hoàn hàng\``,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:WALLET")]]) }
        );
    });

    // === BROADCAST ===
    bot.action("ADMIN:BROADCAST", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const history = await getBroadcastHistory(5);
        let msg = `${iconOf("ADMIN_BROADCAST")} *Broadcast*\n\nGửi thông báo đến tất cả users.\n\n`;

        if (history.length) {
            msg += `${iconOf("ADMIN_ORDERS")} *Lịch sử:*\n`;
            for (const b of history) {
                const date = b.createdAt.toLocaleDateString("vi-VN");
                msg += `• ${date}: ${b.sentCount}${iconOf("STATUS_SUCCESS")} ${b.failCount}${iconOf("STATUS_ERROR")}\n`;
            }
        }

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`${iconOf("ADMIN_BROADCAST")} Gửi Broadcast`, "ADMIN:SEND_BROADCAST")],
                [Markup.button.callback(`${iconOf("ADMIN_VIP")} Gửi VIP Only`, "ADMIN:SEND_VIP_BROADCAST")],
                [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
            ]),
        });
    });

    bot.action("ADMIN:SEND_BROADCAST", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "BROADCAST" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_BROADCAST")} *Gửi Broadcast*\n\nNhập nội dung tin nhắn hoặc gửi ảnh kèm caption:\n\n_Hỗ trợ HTML: <b>bold</b>, <i>italic</i>, <code>code</code>_`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:BROADCAST")]]) }
        );
    });

    bot.action("ADMIN:SEND_VIP_BROADCAST", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "VIP_BROADCAST" });

        await ctx.editMessageText(
            `${iconOf("ADMIN_VIP")} *Gửi VIP Broadcast*\n\nNhập nội dung tin nhắn (chỉ gửi cho VIP users):`,
            { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:BROADCAST")]]) }
        );
    });

    // === SELLER API ===
    async function getSellerKeys() {
        const { getApiKeys } = await import("./seller-api.js");
        return getApiKeys();
    }
    async function saveSellerKeys(keys) {
        const { saveApiKeys } = await import("./seller-api.js");
        await saveApiKeys(keys);
    }

    function buildSellerApiScreen(keys = []) {
        const publicBase = resolvePublicBaseUrl() || "http://SERVER_IP:PORT";
        const shown = keys.slice(-20);
        let msg = `${iconOf("ADMIN_SELLER_API")} <b>API Seller</b>\n\nCho phép supplier &amp; reseller kết nối nạp hàng / cấp key qua API.\n\n`;
        if (keys.length === 0) {
            msg += `<i>Chưa có API key nào.</i>`;
        } else {
            msg += `<b>Danh sách key (${shown.length}/${keys.length}):</b>\n`;
            shown.forEach((k, i) => {
                const st = k.active !== false ? `${iconOf("STATUS_SUCCESS")} Hoạt động` : `${iconOf("STATUS_ERROR")} Tắt`;
                const tail = String(k.key || "").slice(-8);
                msg += `${i + 1}. ${escapeHtml(k.name || "Không tên")} — ${st}\n`;
                msg += `   <code>sk_...${escapeHtml(tail)}</code>\n`;
            });
            if (keys.length > shown.length) {
                msg += `\n<i>Đang hiển thị ${shown.length} key mới nhất trong tổng ${keys.length} key.</i>`;
            }
        }
        msg += `\n<b>Base URL:</b> <code>${escapeHtml(publicBase)}/api/seller</code>`;
        const btns = [
            [Markup.button.callback(`${iconOf("ADMIN_ADD")} Tạo API key mới`, "ADMIN:API_CREATE_KEY")],
            ...shown.map((k) => [
                Markup.button.callback(`${k.active !== false ? "🟢" : "🔴"} ${String(k.name || k.id).slice(0, 28)}`, `ADMIN:API_TOGGLE:${k.id}`),
                Markup.button.callback(iconOf("ADMIN_DELETE"), `ADMIN:API_DEL:${k.id}`),
            ]),
            [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
        ];
        return { msg, btns };
    }

    async function showSellerApiScreen(ctx) {
        const keys = await getSellerKeys();
        const { msg, btns } = buildSellerApiScreen(keys);
        await ctx.editMessageText(msg, { parse_mode: "HTML", ...Markup.inlineKeyboard(btns) });
    }

    bot.action("ADMIN:SELLER_API", adminOnly, async (ctx) => {
        answerCallback(ctx);
        await showSellerApiScreen(ctx);
    });

    bot.action("ADMIN:API_CREATE_KEY", adminOnly, async (ctx) => {
        answerCallback(ctx);
        adminSessions.set(ctx.from.id, { action: "CREATE_API_KEY" });
        await ctx.reply(
            `${iconOf("ADMIN_SELLER_API")} <b>Tạo API Key mới</b>\n\nNhập tên cho key này (vd: Supplier A, Nhà cung cấp 1):`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_CANCEL")} Huỷ`, "ADMIN:SELLER_API")]]) }
        );
    });

    bot.action(/^ADMIN:API_TOGGLE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const id = ctx.match[1];
        const { withSellerKeysStoreLock } = await import("./seller-api.js");
        await withSellerKeysStoreLock(async () => {
            const keys = await getSellerKeys();
            const k = keys.find((x) => x.id === id);
            if (k) {
                k.active = !k.active;
                await saveSellerKeys(keys);
                logAction(ctx.from.id, "TOGGLE_API_KEY", k.id, { active: k.active, name: k.name });
            }
        });
        await showSellerApiScreen(ctx);
    });

    bot.action(/^ADMIN:API_DEL:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const id = ctx.match[1];
        const { withSellerKeysStoreLock } = await import("./seller-api.js");
        await withSellerKeysStoreLock(async () => {
            let keys = await getSellerKeys();
            const before = keys.length;
            keys = keys.filter((k) => k.id !== id);
            if (keys.length !== before) {
                await saveSellerKeys(keys);
                logAction(ctx.from.id, "DELETE_API_KEY", id);
            }
        });
        await showSellerApiScreen(ctx);
    });

    // === EXPORT ===
    bot.action("ADMIN:EXPORT", adminOnly, async (ctx) => {
        answerCallback(ctx);

        await ctx.editMessageText(
            `${iconOf("ADMIN_IMPORT")} *Export Báo Cáo*\n\nChọn loại báo cáo:`,
            {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(`${iconOf("ADMIN_ORDERS")} Đơn hàng`, "ADMIN:EXPORT:ORDERS")],
                    [Markup.button.callback(`${iconOf("ADMIN_MONEY")} Doanh thu`, "ADMIN:EXPORT:REVENUE")],
                    [Markup.button.callback(`${iconOf("ADMIN_USERS")} Users`, "ADMIN:EXPORT:USERS")],
                    [Markup.button.callback(`${iconOf("ADMIN_PRODUCTS")} Sản phẩm`, "ADMIN:EXPORT:PRODUCTS")],
                    [Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")],
                ]),
            }
        );
    });

    bot.action("ADMIN:EXPORT:ORDERS", adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang xuất...");

        try {
            const result = await exportOrdersCSV();
            await ctx.replyWithDocument({ source: result.filepath, filename: result.filename }, {
                caption: `${iconOf("ADMIN_ORDERS")} Xuất đơn hàng thành công!\n${iconOf("ADMIN_STATS")} ${result.count} đơn`,
            });
        } catch (e) {
            await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
        }
    });

    bot.action("ADMIN:EXPORT:REVENUE", adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang xuất...");

        try {
            const result = await exportRevenueCSV(30);
            await ctx.replyWithDocument({ source: result.filepath, filename: result.filename }, {
                caption: `${iconOf("ADMIN_MONEY")} Doanh thu ${result.days} ngày\n${iconOf("ADMIN_STATS")} ${result.totalOrders} đơn | ${result.totalRevenue.toLocaleString()}đ`,
            });
        } catch (e) {
            await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
        }
    });

    bot.action("ADMIN:EXPORT:USERS", adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang xuất...");

        try {
            const result = await exportUsersCSV();
            await ctx.replyWithDocument({ source: result.filepath, filename: result.filename }, {
                caption: `${iconOf("ADMIN_USERS")} Xuất users thành công!\n${iconOf("ADMIN_STATS")} ${result.count} users`,
            });
        } catch (e) {
            await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
        }
    });

    bot.action("ADMIN:EXPORT:PRODUCTS", adminOnly, async (ctx) => {
        await ctx.answerCbQuery("Đang xuất...");

        try {
            const result = await exportProductsCSV();
            await ctx.replyWithDocument({ source: result.filepath, filename: result.filename }, {
                caption: `${iconOf("ADMIN_PRODUCTS")} Xuất sản phẩm thành công!\n${iconOf("ADMIN_STATS")} ${result.count} sản phẩm`,
            });
        } catch (e) {
            await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
        }
    });

    // === AUDIT LOGS ===
    bot.action("ADMIN:LOGS", adminOnly, async (ctx) => {
        answerCallback(ctx);

        const logs = await getRecentLogs(15);
        let msg = `${iconOf("ADMIN_NOTE")} *Nhật ký Admin*\n\n`;

        if (logs.length) {
            for (const log of logs) {
                msg += `${formatLog(log)}\n`;
            }
        } else {
            msg += `Chưa có logs.`;
        }

        await ctx.editMessageText(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")]]),
        });
    });

    // === TEXT HANDLERS FOR MULTI-STEP are consolidated below ===

    // === DOCUMENT HANDLER FOR FILE UPLOAD (TXT STOCK) ===
    bot.on("document", async (ctx, next) => {
        const session = adminSessions.get(ctx.from.id);
        if (!session) return next();
        if (!isAdmin(ctx.from.id)) return next();

        // Mode 1: Add stock — mỗi dòng trong file = 1 stock item
        if (session.action === "ADD_STOCK") {
            const doc = ctx.message.document;

            // Basic validation
            if (doc.mime_type !== "text/plain" && !doc.file_name.endsWith(".txt")) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Vui lòng gửi file .txt`);
            }

            try {
                // Get file link
                const fileLink = await ctx.telegram.getFileLink(doc.file_id);
                const response = await fetch(fileLink.href);
                const text = await response.text();

                const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);

                if (lines.length === 0) {
                    return ctx.reply(`${iconOf("STATUS_ERROR")} File trống hoặc không có dòng nào hợp lệ.`);
                }

                // Add to DB
                await prisma.stockItem.createMany({
                    data: lines.map((content) => ({ productId: session.productId, content, isSold: false })),
                });

                invalidateStockCache(session.productId);
                await autoEnableOnStock(session.productId);
                const total = await prisma.stockItem.count({ where: { productId: session.productId, isSold: false } });
                resetLowStockUserNotified(session.productId, total).catch(() => {});
                const prod = await prisma.product.findUnique({ where: { id: session.productId } }).catch(() => null);
                if (prod && prod.isActive !== false && prod.unlisted !== true) {
                    broadcastStockNotify(
                        bot,
                        prod.name,
                        session.productId,
                        lines.length,
                        total,
                        prod.imageFileId || prod.imageUrl || null,
                        Number(prod.price) > 0 ? { price: Number(prod.price), currency: prod.currency || "VND" } : undefined,
                    ).catch((e) => console.error("[admin:add_stock_doc] broadcastStockNotify error:", e.message));
                }
                adminSessions.delete(ctx.from.id);

                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đọc file và thêm ${lines.length} stock Items!\nTổng còn: ${total}`);
            } catch (e) {
                console.error("File upload error:", e);
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi đọc file: ${e.message}`);
            }
            return;
        }

        // Mode 2: Add stock — mỗi file = 1 stock item (giữ nguyên content)
        if (session.action === "ADD_STOCK_FILE_PER_ITEM") {
            const doc = ctx.message.document;

            if (doc.mime_type !== "text/plain" && !doc.file_name.endsWith(".txt")) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Vui lòng gửi file .txt`);
            }

            try {
                const fileLink = await ctx.telegram.getFileLink(doc.file_id);
                const response = await fetch(fileLink.href);
                const text = await response.text();
                const content = text.replace(/\r\n/g, "\n").replace(/\s+$/g, "").trim();

                if (!content) {
                    return ctx.reply(`${iconOf("STATUS_ERROR")} File trống. Bỏ qua.`);
                }

                await prisma.stockItem.create({
                    data: { productId: session.productId, content, isSold: false },
                });

                session.uploadedCount = (session.uploadedCount || 0) + 1;
                adminSessions.set(ctx.from.id, session);

                const total = await prisma.stockItem.count({ where: { productId: session.productId, isSold: false } });
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} Đã thêm: <code>${escapeHtml(doc.file_name || "file.txt")}</code>\n${iconOf("ADMIN_PRODUCTS")} Session: ${session.uploadedCount} | Tổng còn: ${total}\n\nGửi tiếp file khác hoặc bấm <b>Xong</b>.`,
                    {
                        parse_mode: "HTML",
                        ...Markup.inlineKeyboard([
                            [Markup.button.callback(`${iconOf("ADMIN_CONFIRM")} Xong`, `ADMIN:STOCK_FILE_DONE:${session.productId}`)],
                        ]),
                    }
                );
            } catch (e) {
                console.error("File-per-item upload error:", e);
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi đọc file: ${e.message}`);
            }
            return;
        }

        return next();
    });

    bot.on("photo", async (ctx, next) => {
        const session = adminSessions.get(ctx.from.id);
        if (!session) return next();
        if (!isAdmin(ctx.from.id)) return next();

        if (session.action === "BROADCAST" || session.action === "VIP_BROADCAST") {
            const isVip = session.action === "VIP_BROADCAST";
            adminSessions.delete(ctx.from.id);
            const photos = ctx.message.photo;
            const fileId = photos[photos.length - 1].file_id; // highest resolution
            const caption = ctx.message.caption || "";
            await ctx.reply(`${iconOf("ADMIN_BROADCAST")} Đang gửi broadcast ảnh${isVip ? " VIP" : ""}...`);
            try {
                const result = await sendBroadcastPhoto(bot, fileId, caption, ctx.from.id, { minVipLevel: isVip ? 1 : 0 });
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} *Broadcast ảnh hoàn tất!*\n\n${iconOf("ADMIN_EXPORT")} Đã gửi: ${result.sentCount}\n${iconOf("STATUS_ERROR")} Thất bại: ${result.failCount}\n${iconOf("ADMIN_STATS")} Tổng: ${result.total}`,
                    { parse_mode: "Markdown" }
                );
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi broadcast ảnh: ${e.message}`);
            }
            return;
        }

        return next();
    });

    bot.on("sticker", async (ctx, next) => {
        if (!isAdmin(ctx.from?.id)) return next();

        const session = adminSessions.get(ctx.from.id);
        const sticker = ctx.message?.sticker;
        if (!sticker) return next();

        // Regular sticker (no custom_emoji_id) — only show error when inside icon edit session
        if (!sticker.custom_emoji_id) {
            const iconSessions = ["CHANGE_PRODUCT_ICON", "EDIT_MENU_ICON", "ADD_CATEGORY_ICON", "EDIT_CATEGORY_ICON"];
            if (session && iconSessions.includes(session.action)) {
                await ctx.reply(
                    `${iconOf("STATUS_ERROR")} Sticker thường không dùng được làm icon.\n\n` +
                    "Hãy dùng Custom Emoji:\n" +
                    "1️⃣ Nhấn 😊 trong ô nhập tin nhắn\n" +
                    "2️⃣ Chọn tab Custom Emoji (icon ✨)\n" +
                    "3️⃣ Gửi custom emoji trực tiếp\n\n" +
                    "_Hoặc gõ emoji thường như 🎨 nếu không cần icon động._",
                    { parse_mode: "Markdown" }
                );
            }
            return;
        }

        if (session?.action === "CHANGE_PRODUCT_ICON") {
            const iconPayload = extractIconPayloadFromStickerMessage(ctx.message);
            if (!iconPayload?.icon) return ctx.reply(`${iconOf("STATUS_ERROR")} Không đọc được custom emoji từ sticker.`);
            await prisma.product.update({
                where: { id: session.productId },
                data: { icon: iconPayload.icon, iconEmojiId: iconPayload.iconEmojiId },
            });
            invalidateCategoryCache();
            invalidateEmojiCache();
            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi icon ${session.productName} thành: ${iconPayload.icon}`);
            return;
        }

        if (session?.action === "EDIT_MENU_ICON") {
            const iconPayload = extractIconPayloadFromStickerMessage(ctx.message);
            if (!iconPayload?.icon) return ctx.reply(`${iconOf("STATUS_ERROR")} Không đọc được custom emoji từ sticker.`);
            adminSessions.delete(ctx.from.id);
            const { menuAction } = session;
            await setMenuIcon(menuAction, iconPayload.icon, iconPayload.iconEmojiId);
            invalidateMenuCache();
            const label = BUTTON_LABELS[menuAction] ?? menuAction;
            const [newIcons, newIconIds, buttonStyles] = await Promise.all([getMenuIcons(), getMenuIconIds(), getMenuButtonStyles()]);
            const miniAppSessionToken = signReplyMiniAppToken(ctx.from?.id, process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "");
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} Đã đổi icon <b>${label}</b>: ${iconPayload.icon}`,
                { parse_mode: "HTML", ...buildReplyKeyboard({ isAdmin: true, icons: newIcons, iconIds: newIconIds, buttonStyles, miniAppSessionToken }) }
            );
            // Về đúng nhóm vừa sửa, không bắt admin đi lại từ danh sách nhóm.
            await sendScreenForAction(ctx, menuAction, false);
            return;
        }

        if (!session || !["ADD_CATEGORY_ICON", "EDIT_CATEGORY_ICON"].includes(session.action)) {
            // No matching session → admin is just checking the ID
            await ctx.reply(
                `🆔 <b>Custom Emoji ID</b>\n\n<code>${sticker.custom_emoji_id}</code>\n\nEmoji: ${sticker.emoji || "?"}\n\n<i>Dán ID này vào web admin → Settings → Icons để đặt icon động.</i>`,
                { parse_mode: "HTML" }
            );
            return;
        }

        await saveCategoryIconSession(ctx, session, extractIconPayloadFromStickerMessage(ctx.message));
        return;
    });

    // Handle photo upload for product image and category banner
    bot.on("photo", async (ctx, next) => {
        const session = adminSessions.get(ctx.from.id);
        if (!session) return next();
        if (!isAdmin(ctx.from.id)) return next();

        // Handle category banner image
        if (session.action === "EDIT_CATEGORY_IMAGE") {
            const photos = ctx.message.photo;
            const fileId = photos[photos.length - 1].file_id;
            await prisma.category.update({
                where: { id: session.categoryId },
                data: { imageFileId: fileId }
            });
            invalidateCategoryCache();
            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã cập nhật ảnh banner danh mục.`);
            return;
        }

        if (session.action !== "SET_PRODUCT_IMAGE") return next();

        // Get largest photo (last in array)
        const photos = ctx.message.photo;
        const best = photos[photos.length - 1];
        const fileId = best.file_id;

        await prisma.product.update({
            where: { id: session.productId },
            data: { imageFileId: fileId, imageUrl: null },
        });
        invalidateCategoryCache();
        adminSessions.delete(ctx.from.id);
        await ctx.reply(
            `${iconOf("STATUS_SUCCESS")} Đã cập nhật ảnh cho <b>${escapeHtml(session.productName)}</b>`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${session.productId}`)]])}
        );
    });

    // === WELCOME MESSAGE CONFIG ===
    bot.action("ADMIN:WELCOME_CONFIG", adminOnly, async (ctx) => {
        answerCallback(ctx);
        const current = (await getWelcomeGreeting()) ?? DEFAULT_WELCOME_GREETING;
        adminSessions.set(ctx.from.id, { action: "EDIT_WELCOME_MSG" });
        await ctx.reply(
            `${iconOf("ADMIN_EDIT")} <b>Sửa lời chào mừng</b>\n\nHiện tại:\n${current}\n\n`
            + `Dùng <code>{name}</code> để chèn tên. Emoji động được hỗ trợ.\n\nGửi nội dung mới hoặc /cancel để huỷ:`,
            { parse_mode: "HTML" }
        );
    });

    // === PRODUCT DISPLAY SETTINGS ===
    async function sendProductDisplayScreen(ctx, edit = false) {
        const d = await getProductDisplaySettings();
        const on = iconOf("ADMIN_TOGGLE_ON");
        const off = iconOf("ADMIN_TOGGLE_OFF");
        const fields = [
            { key: "price", label: "Giá bán" },
            { key: "stock", label: "Tồn kho" },
            { key: "sold", label: "Đã bán" },
            { key: "description", label: "Mô tả" },
        ];
        const rows = fields.map(({ key, label }) => [
            Markup.button.callback(`${d[key] ? on : off} ${label}`, `ADMIN:TOGGLE_DISPLAY:${key}`),
        ]);
        rows.push([Markup.button.callback(`${iconOf("NAV_BACK")} Quay lại`, "ADMIN:PANEL")]);
        const msg = `${iconOf("ADMIN_PRODUCT_DISPLAY")} <b>Hiển thị thông tin sản phẩm</b>\n\nBấm để bật/tắt từng trường trong chi tiết sản phẩm:`;
        const kb = Markup.inlineKeyboard(rows);
        if (edit) {
            await ctx.editMessageText(msg, { parse_mode: "HTML", ...kb }).catch(() => {});
        } else {
            await ctx.reply(msg, { parse_mode: "HTML", ...kb });
        }
    }

    bot.action("ADMIN:PRODUCT_DISPLAY", adminOnly, async (ctx) => {
        answerCallback(ctx);
        await sendProductDisplayScreen(ctx, true);
    });

    bot.action(/^ADMIN:TOGGLE_DISPLAY:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const field = ctx.match[1];
        const valid = ["price", "stock", "sold", "description"];
        if (!valid.includes(field)) return;
        const d = await getProductDisplaySettings();
        d[field] = !d[field];
        await setProductDisplaySettings(d);
        await sendProductDisplayScreen(ctx, true);
    });

    // === MENU ICON CONFIG ===
    // Màn này TỪNG dựng cả 168 icon thành một bàn phím: Telegram cắt ở khoảng
    // hàng thứ 50 nên hơn 100 icon (gồm cả nhóm tin hype, đơn hàng, API key và
    // toàn bộ icon admin) không bấm tới được, mà cả nút "Reset tất cả" lẫn
    // "Quay lại" ở cuối cũng mất. Giờ chia theo NHÓM — giống panel web.
    const GROUP_OF_ACTION = Object.fromEntries(
        ICON_GROUPS.flatMap((g) => g.items.map((i) => [i.key, g.id])),
    );

    function backBtn(iconIds, label, target) {
        return iconIds["NAV_BACK"]
            ? { text: label, callback_data: target, icon_custom_emoji_id: iconIds["NAV_BACK"] }
            : { text: `${iconOf("NAV_BACK")} ${label}`, callback_data: target };
    }

    /** Màn 1 — danh sách nhóm, kèm số icon đã đổi khỏi mặc định của từng nhóm. */
    async function sendMenuConfigScreen(ctx, edit = false) {
        const [icons, iconIds] = await Promise.all([getMenuIcons(), getMenuIconIds()]);
        const isCustom = (a) => Boolean(iconIds[a]) || (icons[a] ?? DEFAULT_ICONS[a] ?? "") !== (DEFAULT_ICONS[a] ?? "");
        const total = ICON_GROUPS.reduce((n, g) => n + g.items.length, 0);
        const changed = Object.keys(BUTTON_LABELS).filter(isCustom).length;

        const GROUP_ICONS = {
            main: "🛒",
            nav: "🧭",
            buy: "🛍️",
            payment: "💳",
            status: "🔔",
            broadcast: "📢",
            product: "📦",
            order: "🧾",
            delivery: "🚚",
            stock_import: "📥",
            wallet_tx: "💰",
            vip: "👑",
            help: "🆘",
            apikey: "🔑",
            admin_menu: "🛠️",
            admin_crud: "⚙️",
            flash: "⚡",
            admin_order_notif: "🔔",
            referral_menu: "🎉",
            referral_screen: "🎁",
            referral_btns: "✨",
        };

        const msg = `${iconOf("ADMIN_MENU_CONFIG")} <b>Giao diện menu</b>\n\n`
            + `Chọn nhóm để xem và đổi icon bên trong.\n`
            + `<b>${changed}</b>/<b>${total}</b> icon đang khác mặc định.`;
        const buttons = ICON_GROUPS.map((g) => {
            const n = g.items.filter((i) => isCustom(i.key)).length;
            const grpIcon = GROUP_ICONS[g.id] || "📁";
            return [Markup.button.callback(`${grpIcon} ${g.label} · ${g.items.length}${n ? ` (${n} đã đổi)` : ""}`, `ADMIN:ICON_GRP:${g.id}`)];
        });
        buttons.push([Markup.button.callback(`${iconOf("ADMIN_RESET")} Reset TẤT CẢ về mặc định`, "ADMIN:RESET_ALL_ICONS")]);
        buttons.push([backBtn(iconIds, "Quay lại", "ADMIN:PANEL")]);
        const kb = Markup.inlineKeyboard(buttons);
        if (edit) await ctx.editMessageText(msg, { parse_mode: "HTML", ...kb });
        else await ctx.reply(msg, { parse_mode: "HTML", ...kb });
    }

    /** Màn 2 — icon trong một nhóm. Nhóm lớn nhất 23 dòng, thừa sức cho Telegram. */
    async function sendIconGroupScreen(ctx, groupId, edit = false) {
        const group = ICON_GROUPS.find((g) => g.id === groupId);
        if (!group) return sendMenuConfigScreen(ctx, edit);
        const [icons, iconIds] = await Promise.all([getMenuIcons(), getMenuIconIds()]);

        const iconListPreview = group.items.map(({ key: action, label }) => {
            const icon = icons[action] ?? DEFAULT_ICONS[action] ?? "";
            const customId = iconIds[action];
            const iconDisplay = customId ? `<tg-emoji emoji-id="${customId}">${icon}</tg-emoji>` : icon;
            return `• ${iconDisplay} <b>${label}</b>`;
        }).join("\n");

        const msg = `${iconOf("ADMIN_MENU_CONFIG")} <b>${group.label}</b>\n\n`
            + `<i>Danh sách icon hiện tại:</i>\n${iconListPreview}\n\n`
            + `Bấm tên nút bên dưới để đổi icon · ↩ để reset mặc định:`;
        const buttons = group.items.map(({ key: action, label }) => {
            const icon = icons[action] ?? DEFAULT_ICONS[action] ?? "";
            const customId = iconIds[action];
            const isDefault = !customId && icon === (DEFAULT_ICONS[action] ?? "");
            const editBtn = { text: `${icon} ${label}`, callback_data: `ADMIN:EDIT_BTN:${action}` };
            if (customId) editBtn.icon_custom_emoji_id = customId;
            return [
                editBtn,
                ...(isDefault ? [] : [Markup.button.callback("↩", `ADMIN:RESET_BTN:${action}`)]),
            ];
        });
        buttons.push([backBtn(iconIds, "Nhóm khác", "ADMIN:MENU_CONFIG")]);
        const kb = Markup.inlineKeyboard(buttons);
        if (edit) await ctx.editMessageText(msg, { parse_mode: "HTML", ...kb });
        else await ctx.reply(msg, { parse_mode: "HTML", ...kb });
    }

    /** Sau khi sửa/reset thì quay về ĐÚNG nhóm chứa icon đó, không về đầu danh sách. */
    async function sendScreenForAction(ctx, action, edit = true) {
        const groupId = GROUP_OF_ACTION[action];
        if (groupId) return sendIconGroupScreen(ctx, groupId, edit);
        return sendMenuConfigScreen(ctx, edit);
    }

    bot.action("ADMIN:MENU_CONFIG", adminOnly, async (ctx) => {
        answerCallback(ctx);
        await sendMenuConfigScreen(ctx, true);
    });

    bot.action(/^ADMIN:ICON_GRP:([a-z_]+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        await sendIconGroupScreen(ctx, ctx.match[1], true);
    });

    bot.action(/^ADMIN:EDIT_BTN:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const action = ctx.match[1];
        const label = BUTTON_LABELS[action];
        if (!label) return ctx.reply("Nút không hợp lệ.");
        const [icons, iconIds] = await Promise.all([getMenuIcons(), getMenuIconIds()]);
        const current = icons[action] ?? DEFAULT_ICONS[action] ?? "";
        adminSessions.set(ctx.from.id, { action: "EDIT_MENU_ICON", menuAction: action, currentIcon: current });
        await ctx.reply(
            `Đang sửa: <b>${label}</b>\nIcon hiện tại: ${current}${iconIds[action] ? `\nID hiện tại: <code>${iconIds[action]}</code>` : ""}\n\n` +
            `Gửi icon mới theo 1 trong 2 cách:\n` +
            `• Gõ emoji thường: <code>🎯</code>\n` +
            `• Gửi sticker custom emoji động hoặc dán trực tiếp Custom Emoji ID`,
            { parse_mode: "HTML" }
        );
    });

    bot.action(/^ADMIN:RESET_BTN:(.+)$/, adminOnly, async (ctx) => {
        const action = ctx.match[1];
        const label = BUTTON_LABELS[action];
        if (!label) return ctx.answerCbQuery().catch(() => {});
        await setMenuIcon(action, DEFAULT_ICONS[action] ?? "", null);
        invalidateMenuCache();
        const [newIcons, newIconIds, buttonStyles] = await Promise.all([getMenuIcons(), getMenuIconIds(), getMenuButtonStyles()]);
        const miniAppSessionToken = signReplyMiniAppToken(ctx.from?.id, process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "");
        await ctx.answerCbQuery(`↩ Đã reset icon ${label}`).catch(() => {});
        await sendScreenForAction(ctx, action, true);
        await ctx.reply(
            `↩ Đã reset icon nút <b>${label}</b> về mặc định.`,
            { parse_mode: "HTML", ...buildReplyKeyboard({ isAdmin: true, icons: newIcons, iconIds: newIconIds, buttonStyles, miniAppSessionToken }) }
        );
    });

    bot.action("ADMIN:RESET_ALL_ICONS", adminOnly, async (ctx) => {
        answerCallback(ctx);
        await resetAllMenuIcons();
        invalidateMenuCache();
        const [newIcons, newIconIds, buttonStyles] = await Promise.all([getMenuIcons(), getMenuIconIds(), getMenuButtonStyles()]);
        const miniAppSessionToken = signReplyMiniAppToken(ctx.from?.id, process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "");
        await sendMenuConfigScreen(ctx, true);
        await ctx.reply(
            `${iconOf("ADMIN_RESET")} Đã reset <b>tất cả icon</b> về mặc định.`,
            { parse_mode: "HTML", ...buildReplyKeyboard({ isAdmin: true, icons: newIcons, iconIds: newIconIds, buttonStyles, miniAppSessionToken }) }
        );
    });

    // Admin: gửi text chứa custom emoji khi không trong session → hiện tất cả ID tìm được
    bot.on("text", async (ctx, next) => {
        if (!isAdmin(ctx.from?.id)) return next();
        const session = adminSessions.get(ctx.from.id);
        if (session) return next(); // đang trong session → để handler khác xử lý
        const entities = ctx.message.entities || [];
        const customEmojis = entities.filter(e => e.type === "custom_emoji");
        if (!customEmojis.length) return next();
        // Admin paste custom emoji vào chat → trả về danh sách ID
        const lines = customEmojis.map((e, i) => {
            const char = ctx.message.text.slice(e.offset, e.offset + e.length);
            return `${i + 1}. ${char}  →  <code>${e.custom_emoji_id}</code>`;
        });
        await ctx.reply(
            `🆔 <b>Custom Emoji ID${customEmojis.length > 1 ? "s" : ""}</b>\n\n${lines.join("\n")}\n\n<i>Dán ID vào web admin → Settings → Icons.</i>`,
            { parse_mode: "HTML" }
        );
        return;
    });

    // === TEXT HANDLERS FOR MULTI-STEP ===
    bot.on("text", async (ctx, next) => {
        const session = adminSessions.get(ctx.from.id);
        if (!session) return next();
        if (!isAdmin(ctx.from.id)) return next();

        const text = ctx.message.text.trim();
        if (text.startsWith("/")) {
            adminSessions.delete(ctx.from.id);
            return next();
        }

        // Welcome message edit flow
        if (session.action === "EDIT_WELCOME_MSG") {
            adminSessions.delete(ctx.from.id);
            const entities = ctx.message.entities || [];
            const htmlGreeting = buildHtmlFromMessage(text, entities);
            await setWelcomeGreeting(htmlGreeting);
            invalidateMenuCache();
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} Đã cập nhật lời chào mừng:\n${htmlGreeting}`,
                { parse_mode: "HTML" }
            );
            return;
        }

        // Menu icon edit flow
        if (session.action === "EDIT_MENU_ICON") {
            adminSessions.delete(ctx.from.id);
            const { menuAction } = session;
            const iconPayload = extractIconPayloadFromTextMessage(ctx.message, session.currentIcon);
            await setMenuIcon(menuAction, iconPayload.icon, iconPayload.iconEmojiId);
            invalidateMenuCache();
            const label = BUTTON_LABELS[menuAction] ?? menuAction;
            const [newIcons, newIconIds, buttonStyles] = await Promise.all([getMenuIcons(), getMenuIconIds(), getMenuButtonStyles()]);
            const miniAppSessionToken = signReplyMiniAppToken(ctx.from?.id, process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "");
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} Đã đổi icon nút <b>${label}</b> thành: ${iconPayload.icon}`,
                { parse_mode: "HTML", ...buildReplyKeyboard({ isAdmin: true, icons: newIcons, iconIds: newIconIds, buttonStyles, miniAppSessionToken }) }
            );
            // Về đúng nhóm vừa sửa, không bắt admin đi lại từ danh sách nhóm.
            await sendScreenForAction(ctx, menuAction, false);
            return;
        }

        // Add product flow (code is auto-generated, starts at step 2)
        if (session.action === "ADD_PRODUCT") {
            if (session.step === 2) {
                session.name = text;
                session.step = 3;
                await ctx.reply("Bước 3/5: Nhập giá (VND):");
            } else if (session.step === 3) {
                session.price = parseInt(text.replace(/[,.]/g, ""), 10);
                if (isNaN(session.price)) {
                    return ctx.reply(`${iconOf("STATUS_ERROR")} Giá không hợp lệ. Nhập lại:`);
                }
                session.step = 4;
                await ctx.reply("Bước 4/5: Nhập lưu ý/mô tả sản phẩm (hoặc gõ 'skip' để bỏ qua):");
            } else if (session.step === 4) {
                session.notes = text.toLowerCase() === 'skip' ? '' : text;
                session.step = 5;
                await ctx.reply(
                    "Bước 5/5: Chọn mode giao hàng:",
                    Markup.inlineKeyboard([
                        [Markup.button.callback(`${iconOf("ADMIN_NOTE")} TEXT`, "ADMIN:MODE:TEXT")],
                        [Markup.button.callback(`${iconOf("ADMIN_CATEGORIES")} FILE`, "ADMIN:MODE:FILE")],
                        [Markup.button.callback(`${iconOf("ADMIN_STATS")} STOCK_LINES`, "ADMIN:MODE:STOCK_LINES")],
                        [Markup.button.callback(`${iconOf("ACCOUNT")} CONTACT (Liên hệ admin)`, "ADMIN:MODE:CONTACT")],
                    ])
                );
            }
            return;
        }

        // Add stock flow (TEXT)
        if (session.action === "ADD_STOCK") {
            try {
                const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
                if (lines.length === 0) {
                    return ctx.reply(`${iconOf("STATUS_ERROR")} Không có dữ liệu hợp lệ. Thử lại:`);
                }

                console.log(`[ADMIN] Adding ${lines.length} stock items for product ${session.productId}`);

                await prisma.stockItem.createMany({
                    data: lines.map((content) => ({ productId: session.productId, content, isSold: false })),
                });

                invalidateStockCache(session.productId);
                await autoEnableOnStock(session.productId);
                const total = await prisma.stockItem.count({ where: { productId: session.productId, isSold: false } });
                resetLowStockUserNotified(session.productId, total).catch(() => {});
                const prod = await prisma.product.findUnique({ where: { id: session.productId } }).catch(() => null);
                if (prod && prod.isActive !== false && prod.unlisted !== true) {
                    broadcastStockNotify(
                        bot,
                        prod.name,
                        session.productId,
                        lines.length,
                        total,
                        prod.imageFileId || prod.imageUrl || null,
                        Number(prod.price) > 0 ? { price: Number(prod.price), currency: prod.currency || "VND" } : undefined,
                    ).catch((e) => console.error("[admin:add_stock_text] broadcastStockNotify error:", e.message));
                }
                adminSessions.delete(ctx.from.id);

                console.log(`[ADMIN] Stock added successfully. Total: ${total}`);
                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã nạp ${lines.length} tài khoản!\nTổng còn: ${total}`);
            } catch (e) {
                console.error(`[ADMIN] Stock add error:`, e);
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi khi nạp stock: ${e.message}`);
            }
            return;
        }

        // Add coupon flow
        if (session.action === "ADD_COUPON") {
            const parts = text.split("|").map((s) => s.trim());
            if (parts.length < 3) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: CODE|DISCOUNT|TYPE|MAX_USES`);
            }

            const [code, discountStr, type, maxUsesStr] = parts;
            const discount = parseInt(discountStr, 10);
            const maxUses = maxUsesStr ? parseInt(maxUsesStr, 10) : null;

            if (isNaN(discount)) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Discount không hợp lệ`);
            }

            try {
                await createCoupon({
                    code,
                    discount,
                    discountType: type.toUpperCase() === "PERCENT" ? "PERCENT" : "FIXED",
                    maxUses,
                });

                adminSessions.delete(ctx.from.id);
                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã tạo mã: ${code.toUpperCase()}`);
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Add giftcode flow
        if (session.action === "ADD_GIFTCODE") {
            const [codeRaw, amountStr, maxUsesStr, perUserStr, expiresStr, ...noteParts] = text.split("|").map((s) => s.trim());
            const amount = parseInt(String(amountStr || "").replace(/[,.\s]/g, ""), 10);

            if (!codeRaw || !Number.isFinite(amount) || amount <= 0) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: CODE|SỐ_TIỀN|MAX_USES|PER_USER|NGÀY_HẾT_HẠN|GHI_CHÚ`);
            }

            const expiresAt = expiresStr ? new Date(expiresStr) : null;
            if (expiresStr && Number.isNaN(expiresAt.getTime())) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Ngày hết hạn không đọc được. Dùng dạng 2026-12-31. Nhập lại:`);
            }

            try {
                const gift = await createGiftCode({
                    code: codeRaw.toUpperCase() === "AUTO" ? null : codeRaw,
                    amount,
                    maxUses: maxUsesStr || null,
                    perUserLimit: perUserStr || 1,
                    expiresAt,
                    note: noteParts.join("|") || null,
                    createdBy: ctx.from.id,
                });

                adminSessions.delete(ctx.from.id);
                await logAction(ctx.from.id, Actions.ADD_GIFTCODE, gift.code, { amount: gift.amount, maxUses: gift.maxUses });
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} Đã tạo giftcode\n\n`
                    + `Mã: \`${gift.code}\`\n`
                    + `Giá trị: ${gift.amount.toLocaleString("vi-VN")}đ\n`
                    + `Lượt dùng: ${gift.maxUses || "không giới hạn"}\n`
                    + `Mỗi khách: ${gift.perUserLimit} lần\n`
                    + `Hết hạn: ${gift.expiresAt ? new Date(gift.expiresAt).toLocaleDateString("vi-VN") : "không"}`,
                    { parse_mode: "Markdown" }
                );
                await sendGiftCodeScreen(ctx, false);
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Add giftcode API key flow — mã tặng key sk-* miễn phí, quota random
        if (session.action === "ADD_GIFTCODE_KEY") {
            const [codeRaw, minStr, maxStr, maxUsesStr, perUserStr, expiresStr, ...noteParts] = text.split("|").map((s) => s.trim());

            if (!codeRaw) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: CODE|QUOTA_MIN_M|QUOTA_MAX_M|MAX_USES|PER_USER|NGÀY_HẾT_HẠN|GHI_CHÚ`);
            }

            const expiresAt = expiresStr ? new Date(expiresStr) : null;
            if (expiresStr && Number.isNaN(expiresAt.getTime())) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Ngày hết hạn không đọc được. Dùng dạng 2026-12-31. Nhập lại:`);
            }

            try {
                const gift = await createGiftCode({
                    code: codeRaw.toUpperCase() === "AUTO" ? null : codeRaw,
                    rewardType: "APIKEY",
                    quotaMinM: minStr || undefined,
                    quotaMaxM: maxStr || undefined,
                    maxUses: maxUsesStr || null,
                    perUserLimit: perUserStr || 1,
                    expiresAt,
                    note: noteParts.join("|") || null,
                    createdBy: ctx.from.id,
                });

                adminSessions.delete(ctx.from.id);
                await logAction(ctx.from.id, Actions.ADD_GIFTCODE, gift.code, {
                    rewardType: "APIKEY", quotaMinM: gift.quotaMinM, quotaMaxM: gift.quotaMaxM, maxUses: gift.maxUses,
                });
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} Đã tạo giftcode API key\n\n`
                    + `Mã: \`${gift.code}\`\n`
                    + `Quota: ${gift.quotaMinM}–${gift.quotaMaxM}M token (random, số lớn hiếm hơn)\n`
                    + `Lượt dùng: ${gift.maxUses || "không giới hạn"}\n`
                    + `Mỗi khách: ${gift.perUserLimit} lần\n`
                    + `Hết hạn: ${gift.expiresAt ? new Date(gift.expiresAt).toLocaleDateString("vi-VN") : "không"}`,
                    { parse_mode: "Markdown" }
                );
                await sendGiftCodeScreen(ctx, false);
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Batch giftcode flow
        if (session.action === "ADD_GIFTCODE_BATCH") {
            const [countStr, amountStr, prefixRaw, expiresStr] = text.split("|").map((s) => s.trim());
            const count = parseInt(countStr, 10);
            const amount = parseInt(String(amountStr || "").replace(/[,.\s]/g, ""), 10);

            if (!Number.isFinite(count) || count < 1 || !Number.isFinite(amount) || amount <= 0) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: SỐ_LƯỢNG|SỐ_TIỀN|PREFIX|NGÀY_HẾT_HẠN`);
            }
            if (count > 200) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Tối đa 200 mã mỗi lần. Nhập lại:`);
            }

            const expiresAt = expiresStr ? new Date(expiresStr) : null;
            if (expiresStr && Number.isNaN(expiresAt.getTime())) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Ngày hết hạn không đọc được. Dùng dạng 2026-12-31. Nhập lại:`);
            }

            const prefix = (prefixRaw || "GIFT").toUpperCase().replace(/[^A-Z0-9]/g, "") || "GIFT";

            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_PENDING")} Đang tạo ${count} mã...`);

            const created = await createGiftCodeBatch(count, { amount, prefix, expiresAt, createdBy: ctx.from.id });
            if (!created.length) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Không tạo được mã nào. Kiểm tra lại kết nối DB.`);
            }

            await logAction(ctx.from.id, Actions.ADD_GIFTCODE, `BATCH:${prefix}`, { count: created.length, amount });

            // Gửi mã dạng file: 200 mã trong một tin nhắn sẽ vượt giới hạn 4096 ký tự.
            const listText = created.map((g) => g.code).join("\n");
            await ctx.replyWithDocument(
                { source: Buffer.from(listText, "utf8"), filename: `giftcodes-${prefix}-${Date.now()}.txt` },
                { caption: `${iconOf("STATUS_SUCCESS")} Đã tạo ${created.length}/${count} mã, mỗi mã ${amount.toLocaleString("vi-VN")}đ` }
            );
            await sendGiftCodeScreen(ctx, false);
            return;
        }

        // Giftcode info flow
        if (session.action === "GIFTCODE_INFO") {
            adminSessions.delete(ctx.from.id);
            const { giftCode, redemptions } = await getGiftCodeRedemptions(text, 15);

            if (!giftCode) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy mã ${normalizeGiftCode(text)}`);
                return sendGiftCodeScreen(ctx, false);
            }

            const isKeyGift = giftCode.rewardType === "APIKEY";
            let msg = `${iconOf("ADMIN_GIFTCODES")} *Giftcode* \`${giftCode.code}\`\n\n`
                + (isKeyGift
                    ? `${iconOf("APIKEY_QUOTA")} Phần thưởng: API key ${giftCode.quotaMinM || FREE_MIN_M}–${giftCode.quotaMaxM || FREE_MAX_M}M token (random)\n`
                    : `${iconOf("ADMIN_MONEY")} Phần thưởng: ${(giftCode.amount || 0).toLocaleString("vi-VN")}đ vào ví\n`)
                + `${iconOf(giftCode.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF")} Trạng thái: ${giftCode.isActive ? "đang bật" : "đã tắt"}\n`
                + `${iconOf("ADMIN_QTY")} Đã dùng: ${giftCode.usedCount}/${giftCode.maxUses || "∞"}\n`
                + `${iconOf("ACCOUNT")} Mỗi khách: ${giftCode.perUserLimit} lần\n`
                + `${iconOf("ADMIN_DATE")} Hết hạn: ${giftCode.expiresAt ? new Date(giftCode.expiresAt).toLocaleString("vi-VN") : "không"}\n`;
            if (giftCode.vipOnly > 0) msg += `${iconOf("ADMIN_VIP")} Yêu cầu VIP: cấp ${giftCode.vipOnly}+\n`;
            if (giftCode.note) msg += `${iconOf("ADMIN_NOTE")} Ghi chú: ${giftCode.note}\n`;

            msg += `\n${iconOf("ADMIN_ORDERS")} *Lịch sử đổi (${redemptions.length} gần nhất)*\n`;
            if (!redemptions.length) {
                msg += `${iconOf("ADMIN_EMPTY")} Chưa có ai đổi mã này.`;
            } else {
                for (const r of redemptions) {
                    const status = iconOf(r.status === "SUCCESS" ? "STATUS_SUCCESS" : "STATUS_PENDING");
                    const reward = r.rewardType === "APIKEY"
                        ? `${((r.quotaTokens || 0) / 1e6)}M token`
                        : `${(r.amount || 0).toLocaleString("vi-VN")}đ`;
                    msg += `${status} \`${r.telegramId}\` · ${reward} · ${new Date(r.createdAt).toLocaleString("vi-VN")}\n`;
                }
            }

            await ctx.reply(msg, { parse_mode: "Markdown" });
            return sendGiftCodeScreen(ctx, false);
        }

        // Toggle giftcode flow
        if (session.action === "TOGGLE_GIFTCODE") {
            adminSessions.delete(ctx.from.id);
            const gift = await toggleGiftCode(text);

            if (!gift) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy mã ${normalizeGiftCode(text)}`);
            } else {
                await logAction(ctx.from.id, Actions.TOGGLE_GIFTCODE, gift.code, { isActive: gift.isActive });
                await ctx.reply(
                    `${iconOf(gift.isActive ? "ADMIN_TOGGLE_ON" : "ADMIN_TOGGLE_OFF")} Mã \`${gift.code}\` đã ${gift.isActive ? "BẬT" : "TẮT"}`,
                    { parse_mode: "Markdown" }
                );
            }
            return sendGiftCodeScreen(ctx, false);
        }

        // Delete giftcode flow
        if (session.action === "DELETE_GIFTCODE") {
            adminSessions.delete(ctx.from.id);
            const gift = await deleteGiftCode(text).catch((e) => {
                console.error("deleteGiftCode:", e.message);
                return null;
            });

            if (!gift) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy mã ${normalizeGiftCode(text)}`);
            } else {
                await logAction(ctx.from.id, Actions.DELETE_GIFTCODE, gift.code, { amount: gift.amount, usedCount: gift.usedCount });
                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã xoá mã \`${gift.code}\``, { parse_mode: "Markdown" });
            }
            return sendGiftCodeScreen(ctx, false);
        }

        // Change price flow
        if (session.action === "CHANGE_PRICE") {
            const newPrice = parseInt(text.replace(/[,.]/g, ""), 10);
            if (isNaN(newPrice) || newPrice <= 0) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Giá không hợp lệ. Nhập lại:`);
            }

            await prisma.product.update({
                where: { id: session.productId },
                data: { price: newPrice },
            });
            invalidateCategoryCache();

            adminSessions.delete(ctx.from.id);
            const priceLabel = session.currency === "USD" ? `$${newPrice.toLocaleString("en-US")}` : `${newPrice.toLocaleString("vi-VN")}đ`;
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi giá ${session.productName} thành ${priceLabel}`);
            return;
        }

        // Change product icon flow
        if (session.action === "CHANGE_PRODUCT_ICON") {
            const iconPayload = extractIconPayloadFromTextMessage(ctx.message, session.currentIcon);
            if (text.toLowerCase() === "reset") {
                await prisma.product.update({
                    where: { id: session.productId },
                    data: { icon: null, iconEmojiId: null },
                });
                invalidateCategoryCache();
                invalidateEmojiCache();
                adminSessions.delete(ctx.from.id);
                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã xóa icon tùy chỉnh. ${session.productName} sẽ dùng icon tự động.`);
                return;
            }
            if (!iconPayload?.icon) return ctx.reply(`${iconOf("STATUS_ERROR")} Không đọc được icon. Gửi lại emoji hoặc sticker.`);
            await prisma.product.update({
                where: { id: session.productId },
                data: { icon: iconPayload.icon, iconEmojiId: iconPayload.iconEmojiId },
            });
            invalidateCategoryCache();
            invalidateEmojiCache();
            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi icon ${session.productName} thành: ${iconPayload.icon}`);
            return;
        }

        // Change payload flow
        if (session.action === "CHANGE_PAYLOAD") {
            const updated = await prisma.product.update({
                where: { id: session.productId },
                data: { payload: text },
            });
            invalidateCategoryCache();
            if (updated?.isActive !== false && updated?.unlisted !== true) {
                notifyProductsPutOnSale({ prisma, bot, products: [updated] }).catch((e) => {
                    console.error("[admin:change_payload] auto restock notify error:", e.message);
                });
            }

            await logAction(ctx.from.id, Actions.CHANGE_PAYLOAD, session.productName);
            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã cập nhật payload cho ${session.productName}`);
            return;
        }

        // Change description flow
        if (session.action === "CHANGE_DESC") {
            const newDesc = text.toLowerCase().trim() === "xoa" ? null : text.trim();

            await prisma.product.update({
                where: { id: session.productId },
                data: { description: newDesc },
            });
            invalidateCategoryCache();

            await logAction(ctx.from.id, Actions.CHANGE_DESC, session.productName);
            adminSessions.delete(ctx.from.id);

            await ctx.reply(
                newDesc
                    ? `${iconOf("STATUS_SUCCESS")} Đã cập nhật mô tả cho <b>${escapeHtml(session.productName)}</b>:\n\n<blockquote>${escapeHtml(newDesc)}</blockquote>`
                    : `${iconOf("STATUS_SUCCESS")} Đã xóa mô tả của <b>${escapeHtml(session.productName)}</b>`,
                {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${session.productId}`)]]),
                }
            );
            return;
        }

        // Rename product
        if (session.action === "RENAME_PRODUCT") {
            if (!text.trim()) return ctx.reply(`${iconOf("STATUS_ERROR")} Tên không được trống`);
            await prisma.product.update({ where: { id: session.productId }, data: { name: text.trim() } });
            invalidateCategoryCache();
            adminSessions.delete(ctx.from.id);
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} Đã đổi tên thành <b>${escapeHtml(text.trim())}</b>`,
                { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${session.productId}`)]])}
            );
            return;
        }

        // Recode product
        if (session.action === "RECODE_PRODUCT") {
            const newCode = text.trim().toUpperCase();
            if (!newCode) return ctx.reply(`${iconOf("STATUS_ERROR")} Mã không được trống`);
            try {
                await prisma.product.update({ where: { id: session.productId }, data: { code: newCode } });
                invalidateCategoryCache();
                adminSessions.delete(ctx.from.id);
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} Đã đổi mã thành <code>${escapeHtml(newCode)}</code>`,
                    { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${session.productId}`)]])}
                );
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Mã đã tồn tại hoặc không hợp lệ: ${e.message}`);
            }
            return;
        }

        // Change VIP price
        if (session.action === "CHANGE_VIP_PRICE") {
            const newVip = text.toLowerCase().trim() === "xoa" ? null : parseInt(text.replace(/[,.]/g, ""), 10);
            if (newVip !== null && (isNaN(newVip) || newVip < 0)) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Giá không hợp lệ. Nhập số hoặc gửi 'xoa' để xóa:`);
            }
            await prisma.product.update({ where: { id: session.productId }, data: { vipPrice: newVip } });
            invalidateCategoryCache();
            adminSessions.delete(ctx.from.id);
            await ctx.reply(
                newVip !== null
                    ? `${iconOf("STATUS_SUCCESS")} Giá VIP <b>${escapeHtml(session.productName)}</b>: <b>${session.currency === "USD" ? `$${newVip.toLocaleString("en-US")}` : `${newVip.toLocaleString("vi-VN")}đ`}</b>`
                    : `${iconOf("STATUS_SUCCESS")} Đã xóa giá VIP của <b>${escapeHtml(session.productName)}</b>`,
                { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${session.productId}`)]])}
            );
            return;
        }

        // Change fake sold count
        if (session.action === "CHANGE_FAKE_SOLD") {
            const num = parseInt(text.replace(/[,.]/g, ""), 10);
            if (isNaN(num) || num < 0) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Số không hợp lệ. Nhập số nguyên >= 0:`);
            }

            await prisma.product.update({
                where: { id: session.productId },
                data: { soldFake: num },
            });
            invalidateCategoryCache();

            adminSessions.delete(ctx.from.id);
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} Đã cập nhật lượt bán ảo cho <b>${escapeHtml(session.productName)}</b>: <b>+${num.toLocaleString("vi-VN")}</b>`,
                {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("NAV_BACK")} Về sản phẩm`, `ADMIN:EDIT:${session.productId}`)]]),
                }
            );
            return;
        }

        // Add category - enter name
        if (session.action === "ADD_CATEGORY_NAME") {
            adminSessions.set(ctx.from.id, { action: "ADD_CATEGORY_ICON", name: text });
            await ctx.reply(
                `${iconOf("ADMIN_ICON_EDIT")} *ICON DANH MỤC*\n\nNhập emoji hoặc dán Custom Emoji ID:\n\n_Ví dụ: 📧 hoặc 5368324170671202286_`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        // Add category - enter icon
        if (session.action === "ADD_CATEGORY_ICON") {
            await saveCategoryIconSession(ctx, session, extractIconPayloadFromTextMessage(ctx.message, session.currentIcon || iconOf("ADMIN_CATEGORIES")));
            return;
        }

        // Legacy add category icon block kept below for compatibility
        if (session.action === "ADD_CATEGORY_ICON") {
            const maxOrder = await prisma.category.findFirst({
                orderBy: { order: 'desc' },
                select: { order: true }
            });
            const nextOrder = (maxOrder?.order || 0) + 1;

            await prisma.category.create({
                data: {
                    name: session.name,
                    icon: text,
                    order: nextOrder
                }
            });
            invalidateCategoryCache();

            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã tạo danh mục: ${text} ${session.name}`);
            return;
        }

        // Edit category name
        if (session.action === "EDIT_CATEGORY_NAME") {
            await prisma.category.update({
                where: { id: session.categoryId },
                data: { name: text }
            });
            invalidateCategoryCache();

            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi tên danh mục thành: ${text}`);
            return;
        }

        // Edit category icon
        if (session.action === "EDIT_CATEGORY_ICON") {
            await saveCategoryIconSession(ctx, session, extractIconPayloadFromTextMessage(ctx.message, session.currentIcon || iconOf("ADMIN_CATEGORIES")));
            return;
        }

        // Legacy edit category icon block kept below for compatibility
        if (session.action === "EDIT_CATEGORY_ICON") {
            await prisma.category.update({
                where: { id: session.categoryId },
                data: { icon: text }
            });
            invalidateCategoryCache();

            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi icon danh mục thành: ${text}`);
            return;
        }

        // Edit category order
        if (session.action === "EDIT_CATEGORY_ORDER") {
            const order = parseInt(text, 10);
            if (isNaN(order) || order < 1) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Thứ tự không hợp lệ. Nhập số > 0:`);
            }

            await prisma.category.update({
                where: { id: session.categoryId },
                data: { order }
            });
            invalidateCategoryCache();

            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã đổi thứ tự danh mục thành: ${order}`);
            return;
        }

        // Edit category description
        if (session.action === "EDIT_CATEGORY_DESC") {
            const desc = text.trim() === "-" ? null : text.trim();
            await prisma.category.update({
                where: { id: session.categoryId },
                data: { description: desc }
            });
            invalidateCategoryCache();
            adminSessions.delete(ctx.from.id);
            await ctx.reply(desc ? `${iconOf("STATUS_SUCCESS")} Đã cập nhật mô tả danh mục.` : `${iconOf("STATUS_SUCCESS")} Đã xoá mô tả danh mục.`);
            return;
        }

        // Edit category image (text "-" to remove)
        if (session.action === "EDIT_CATEGORY_IMAGE") {
            if (text.trim() === "-") {
                await prisma.category.update({
                    where: { id: session.categoryId },
                    data: { imageFileId: null }
                });
                invalidateCategoryCache();
                adminSessions.delete(ctx.from.id);
                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã xoá ảnh banner danh mục.`);
                return;
            }
            await ctx.reply(`${iconOf("STATUS_ERROR")} Vui lòng gửi một hình ảnh hoặc gửi "-" để xoá ảnh.`);
            return;
        }

        // Set VIP flow
        if (session.action === "SET_VIP") {
            const parts = text.split("|").map(s => s.trim());
            if (parts.length !== 2) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: TELEGRAM_ID|LEVEL`);
            }

            const [telegramId, levelStr] = parts;
            const level = parseInt(levelStr, 10);

            if (isNaN(level) || level < 0 || level > 3) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Level không hợp lệ (0-3)`);
            }

            try {
                const user = await prisma.user.findUnique({ where: { telegramId } });
                if (!user) {
                    return ctx.reply(`${iconOf("STATUS_ERROR")} Không tìm thấy user`);
                }

                await setVipLevel(user.id, level);
                await logAction(ctx.from.id, Actions.SET_VIP, telegramId, { level });
                adminSessions.delete(ctx.from.id);
                await ctx.reply(`${iconOf("STATUS_SUCCESS")} Đã set VIP Level ${level} cho ${user.firstName || telegramId}`);
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Wallet check balance
        if (session.action === "WALLET_CHECK") {
            const telegramId = text.trim();

            try {
                const balance = await getBalance(telegramId);
                const transactions = await getTransactionHistory(telegramId, 5);

                let msg = `${iconOf("ADMIN_MONEY")} *Số dư ví*\n\n` +
                    `${iconOf("ACCOUNT")} User: \`${telegramId}\`\n` +
                    `${iconOf("ADMIN_MONEY")} Số dư: *${balance.toLocaleString()}đ*\n\n`;

                if (transactions.length > 0) {
                    msg += `${iconOf("ADMIN_STATS")} *Giao dịch gần đây:*\n`;
                    for (const tx of transactions) {
                        const sign = tx.amount >= 0 ? "+" : "";
                        const date = new Date(tx.createdAt).toLocaleDateString("vi-VN");
                        msg += `• ${date}: ${sign}${tx.amount.toLocaleString()}đ (${tx.type})\n`;
                    }
                }

                adminSessions.delete(ctx.from.id);
                await ctx.reply(msg, { parse_mode: "Markdown" });
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Wallet add balance
        if (session.action === "WALLET_ADD") {
            const parts = text.split("|").map(s => s.trim());
            if (parts.length < 2) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: TELEGRAM_ID|SỐ_TIỀN|LÝ_DO`);
            }

            const [telegramId, amountStr, reason] = parts;
            const amount = parseInt(amountStr.replace(/[,.]/g, ""), 10);

            if (isNaN(amount) || amount <= 0) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Số tiền không hợp lệ`);
            }

            try {
                const result = await adminAddBalance(telegramId, amount, ctx.from.id, reason);

                if (result.success) {
                    await logAction(ctx.from.id, "WALLET_ADD", telegramId, { amount, reason });
                    adminSessions.delete(ctx.from.id);
                    await ctx.reply(
                        `${iconOf("STATUS_SUCCESS")} *Đã cộng tiền!*\n\n` +
                        `${iconOf("ACCOUNT")} User: \`${telegramId}\`\n` +
                        `${iconOf("ADMIN_MONEY")} Số tiền: +${amount.toLocaleString()}đ\n` +
                        `${iconOf("ADMIN_MONEY")} Số dư mới: ${result.newBalance.toLocaleString()}đ`,
                        { parse_mode: "Markdown" }
                    );

                    // Notify user
                    try {
                        await bot.telegram.sendMessage(
                            telegramId,
                            `${iconOf("STATUS_SUCCESS")} *SỐ DƯ CẬP NHẬT*\n\n` +
                            `${iconOf("ADMIN_MONEY")} Số tiền: +${amount.toLocaleString()}đ\n` +
                            `${iconOf("ADMIN_MONEY")} Số dư mới: ${result.newBalance.toLocaleString()}đ\n` +
                            `${iconOf("ADMIN_NOTE")} Lý do: ${reason || "Admin cộng tiền"}`,
                            { parse_mode: "Markdown" }
                        );
                    } catch (e) { }
                } else {
                    await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${result.error}`);
                }
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Wallet deduct balance
        if (session.action === "WALLET_DEDUCT") {
            const parts = text.split("|").map(s => s.trim());
            if (parts.length < 2) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Sai format. Nhập lại: TELEGRAM_ID|SỐ_TIỀN|LÝ_DO`);
            }

            const [telegramId, amountStr, reason] = parts;
            const amount = parseInt(amountStr.replace(/[,.]/g, ""), 10);

            if (isNaN(amount) || amount <= 0) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} Số tiền không hợp lệ`);
            }

            try {
                const result = await adminDeductBalance(telegramId, amount, ctx.from.id, reason);

                if (result.success) {
                    await logAction(ctx.from.id, "WALLET_DEDUCT", telegramId, { amount, reason });
                    adminSessions.delete(ctx.from.id);
                    await ctx.reply(
                        `${iconOf("STATUS_SUCCESS")} *Đã trừ tiền!*\n\n` +
                        `${iconOf("ACCOUNT")} User: \`${telegramId}\`\n` +
                        `${iconOf("ADMIN_MONEY")} Số tiền: -${amount.toLocaleString()}đ\n` +
                        `${iconOf("ADMIN_MONEY")} Số dư mới: ${result.newBalance.toLocaleString()}đ`,
                        { parse_mode: "Markdown" }
                    );

                    // Notify user
                    try {
                        await bot.telegram.sendMessage(
                            telegramId,
                            `${iconOf("STATUS_WARNING")} *SỐ DƯ CẬP NHẬT*\n\n` +
                            `${iconOf("ADMIN_MONEY")} Số tiền: -${amount.toLocaleString()}đ\n` +
                            `${iconOf("ADMIN_MONEY")} Số dư mới: ${result.newBalance.toLocaleString()}đ\n` +
                            `${iconOf("ADMIN_NOTE")} Lý do: ${reason || "Admin trừ tiền"}`,
                            { parse_mode: "Markdown" }
                        );
                    } catch (e) { }
                } else {
                    await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${result.error}`);
                }
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
            }
            return;
        }

        // Create API key flow
        if (session.action === "CREATE_API_KEY") {
            adminSessions.delete(ctx.from.id);
            if (!text.trim()) return ctx.reply(`${iconOf("STATUS_ERROR")} Tên không được trống.`);
            const { randomBytes } = await import("node:crypto");
            const { SELLER_SCOPES, withSellerKeysStoreLock } = await import("./seller-api.js");
            const newKey = {
                id: randomBytes(8).toString("hex"),
                name: text.trim().slice(0, 80),
                telegramId: null,
                key: generateApiKey(),
                createdAt: new Date().toISOString(),
                active: true,
                role: "SUPPLIER",
                scopes: [SELLER_SCOPES.KEYS, SELLER_SCOPES.STOCK, SELLER_SCOPES.ORDERS, SELLER_SCOPES.SHOP_STATS],
                maxKeysPerDay: 0,
                maxTokensPerDay: 0,
            };
            await withSellerKeysStoreLock(async () => {
                const keys = await getSellerKeys();
                keys.push(newKey);
                await saveSellerKeys(keys);
            });
            logAction(ctx.from.id, "CREATE_API_KEY", newKey.id, { name: newKey.name, role: newKey.role });
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} <b>Đã tạo API Key!</b>\n\n<b>Tên:</b> ${escapeHtml(newKey.name)}\n<b>Vai trò:</b> SUPPLIER\n<b>Key (lưu ngay):</b>\n<code>${escapeHtml(newKey.key)}</code>\n\n${iconOf("STATUS_WARNING")} Key chỉ hiển thị 1 lần duy nhất.`,
                { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback(`${iconOf("ADMIN_SELLER_API")} Xem API`, "ADMIN:SELLER_API")]]) }
            );
            return;
        }

        // Broadcast flow
        if (session.action === "BROADCAST") {
            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("ADMIN_BROADCAST")} Đang gửi broadcast...`);
            try {
                const result = await sendBroadcast(bot, text, ctx.from.id);
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} *Broadcast hoàn tất!*\n\n` +
                    `${iconOf("ADMIN_EXPORT")} Đã gửi: ${result.sentCount}\n` +
                    `${iconOf("STATUS_ERROR")} Thất bại: ${result.failCount}\n` +
                    `${iconOf("ADMIN_STATS")} Tổng: ${result.total}`,
                    { parse_mode: "Markdown" }
                );
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi broadcast: ${e.message}`);
            }
            return;
        }

        // VIP Broadcast flow
        if (session.action === "VIP_BROADCAST") {
            adminSessions.delete(ctx.from.id);
            await ctx.reply(`${iconOf("ADMIN_VIP")} Đang gửi VIP broadcast...`);
            try {
                const { sendVipBroadcast } = await import("./broadcast.js");
                const result = await sendVipBroadcast(bot, text, 1, ctx.from.id);
                await ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} *VIP Broadcast hoàn tất!*\n\n` +
                    `${iconOf("ADMIN_EXPORT")} Đã gửi: ${result.sentCount}\n` +
                    `${iconOf("STATUS_ERROR")} Thất bại: ${result.failCount}\n` +
                    `${iconOf("ADMIN_STATS")} Tổng VIP: ${result.total}`,
                    { parse_mode: "Markdown" }
                );
            } catch (e) {
                await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi VIP broadcast: ${e.message}`);
            }
            return;
        }

        // Flash sale wizard (5 bước) — logic ở flash-sale-admin.js, nhưng PHẢI điều phối
        // từ router này để thứ tự middleware không phụ thuộc vào chỗ nào đăng ký trước.
        if (session.action === "CREATE_FLASHSALE") {
            await handleFlashSaleWizardText(ctx, session, text, { sessions: adminSessions });
            return;
        }

        return next();
    });

    // Mode selection for add product
    bot.action(/^ADMIN:MODE:(.+)$/, adminOnly, async (ctx) => {
        answerCallback(ctx);
        const mode = ctx.match[1];
        const session = adminSessions.get(ctx.from.id);

        if (!session || session.action !== "ADD_PRODUCT") {
            return ctx.reply(`${iconOf("STATUS_ERROR")} Session expired`);
        }

        try {
            const product = await prisma.product.create({
                data: {
                    code: session.code,
                    name: session.name,
                    description: session.notes || null,
                    price: session.price,
                    deliveryMode: mode,
                    payload: mode === "TEXT" ? "Default payload" : "",
                    currency: "VND",
                    categoryId: session.categoryId,
                    isActive: true,
                },
            });

            invalidateCategoryCache();

            await logAction(ctx.from.id, Actions.ADD_PRODUCT, session.name);
            adminSessions.delete(ctx.from.id);

            const notesInfo = session.notes ? `\n${iconOf("ADMIN_NOTE")} Lưu ý: ${session.notes}` : '';
            await ctx.reply(
                `${iconOf("STATUS_SUCCESS")} Đã tạo sản phẩm!\n\n` +
                `${iconOf("ADMIN_CATEGORIES")} Danh mục: ${session.categoryName}\n` +
                `${iconOf("ADMIN_NOTE")} Tên: ${session.name}\n` +
                `${iconOf("ADMIN_MONEY")} Giá: ${session.price.toLocaleString()}đ\n` +
                `${iconOf("ADMIN_STATS")} Mode: ${mode}` +
                notesInfo
            );
        } catch (e) {
            await ctx.reply(`${iconOf("STATUS_ERROR")} Lỗi: ${e.message}`);
        }
    });

    // Flash sale: danh sách / wizard / chi tiết / đóng / dừng gửi / xoá.
    // Truyền `adminSessions` vào thay vì để module đó import ngược — tránh import vòng.
    registerFlashSaleAdmin(bot, { sessions: adminSessions, isAdmin });

    console.log(`${iconOf("STATUS_SUCCESS")} Admin v2 commands registered`);
}
