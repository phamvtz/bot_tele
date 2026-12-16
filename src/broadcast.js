import { prisma } from "./db.js";
import { logAction, Actions } from "./audit.js";
import { formatUsdPrimary, liveUsdVndRate } from "./money-display.js";
import { isOrderBotBroadcastEnabled } from "./shop-config.js";
import { getProductDeepLink } from "./telegram-links.js";
import { DEFAULT_ICONS, getMenuIconIds, getMenuIcons, iconOf } from "./menu-config.js";
import { renderTelegramEmoji } from "./bot-ui/format.js";
import { isOrderNotificationMuted } from "./order-notifications.js";
import { formatTokens } from "./apikey-pricing.js";
import { getProfiles } from "./gpt2api.js";
import { getProductTranslations, normalizeLangCode, resolveProductCopy } from "./product-i18n.js";

/**
 * Broadcast Module
 * Send mass notifications to all users
 */

const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map(id => id.trim()).filter(Boolean);

/**
 * Send broadcast message to all users
 */
export async function sendBroadcast(bot, message, adminId) {
    const users = await prisma.user.findMany({
        where: { isBlocked: false },
        select: { telegramId: true },
    });

    // Create broadcast log record — non-fatal if table doesn't exist
    let broadcastId = null;
    try {
        const record = await prisma.broadcast.create({ data: { message, status: "SENDING" } });
        broadcastId = record.id;
    } catch (_) {}

    let sentCount = 0;
    let failCount = 0;

    for (const user of users) {
        try {
            await bot.telegram.sendMessage(user.telegramId, message, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
            });
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await bot.telegram.sendMessage(user.telegramId, message, {
                        parse_mode: "HTML",
                        disable_web_page_preview: true,
                    });
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            failCount++;
            console.log(`[broadcast] Failed to send to ${user.telegramId}:`, error.message);
            if (error.code === 403) {
                await prisma.user.update({
                    where: { telegramId: user.telegramId },
                    data: { isBlocked: true },
                }).catch(() => {});
            }
        }
    }

    // Update log record — non-fatal
    if (broadcastId) {
        try {
            await prisma.broadcast.update({
                where: { id: broadcastId },
                data: { sentCount, failCount, status: "COMPLETED" },
            });
        } catch (_) {}
    }

    try { await logAction(adminId, Actions.BROADCAST, null, { sentCount, failCount, total: users.length }); } catch (_) {}

    return { sentCount, failCount, total: users.length };
}

/**
 * Broadcast a photo + caption to all users (or VIP users when minVipLevel > 0)
 */
export async function sendBroadcastPhoto(bot, fileId, caption, adminId, { minVipLevel = 0 } = {}) {
    const where = minVipLevel > 0
        ? { isBlocked: false, vipLevel: { gte: minVipLevel } }
        : { isBlocked: false };
    const users = await prisma.user.findMany({
        where,
        select: { telegramId: true },
    });

    let sentCount = 0;
    let failCount = 0;

    for (const user of users) {
        try {
            await bot.telegram.sendPhoto(user.telegramId, fileId, {
                caption: caption || "",
                parse_mode: "HTML",
            });
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await bot.telegram.sendPhoto(user.telegramId, fileId, {
                        caption: caption || "",
                        parse_mode: "HTML",
                    });
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            if (error.code === 403) {
                await prisma.user.update({
                    where: { telegramId: user.telegramId },
                    data: { isBlocked: true },
                }).catch(() => {});
            }
            failCount++;
        }
    }

    try { await logAction(adminId, Actions.BROADCAST, minVipLevel > 0 ? `VIP_PHOTO_${minVipLevel}` : "PHOTO", { sentCount, failCount, total: users.length }); } catch (_) {}

    return { sentCount, failCount, total: users.length };
}

/**
 * Get broadcast history
 */
export async function getBroadcastHistory(limit = 10) {
    return await prisma.broadcast.findMany({
        orderBy: { createdAt: "desc" },
        take: limit,
    });
}

/**
 * Send targeted broadcast to VIP users only
 */
export async function sendVipBroadcast(bot, message, minLevel = 1, adminId) {
    const users = await prisma.user.findMany({
        where: {
            isBlocked: false,
            vipLevel: { gte: minLevel },
        },
        select: { telegramId: true },
    });

    let sentCount = 0;
    let failCount = 0;
    const safeVipHtml = `${iconOf("BROADCAST_VIP")} <b>Thông báo VIP</b>\n\n${String(message || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}`;

    for (const user of users) {
        try {
            await bot.telegram.sendMessage(user.telegramId, safeVipHtml, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
            });
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await bot.telegram.sendMessage(user.telegramId, safeVipHtml, {
                        parse_mode: "HTML",
                        disable_web_page_preview: true,
                    });
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            if (error.code === 403) {
                await prisma.user.update({
                    where: { telegramId: user.telegramId },
                    data: { isBlocked: true },
                }).catch(() => {});
            }
            failCount++;
        }
    }

    try { await logAction(adminId, Actions.BROADCAST, `VIP_${minLevel}`, { sentCount, failCount }); } catch (_) {}

    return { sentCount, failCount, total: users.length };
}

function escapeHtml(str) {
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Broadcast stock restock notification to all users with photo + caption if available
 */
function configuredActionButton(action, label, target, icons = null, iconIds = null) {
    const id = iconIds?.[action];
    const fallbackIcon = icons?.[action] ?? iconOf(action) ?? DEFAULT_ICONS[action] ?? "";
    return {
        text: id ? label : `${fallbackIcon} ${label}`.trim(),
        ...target,
        ...(id ? { icon_custom_emoji_id: id } : {}),
    };
}

const STOCK_BROADCAST_COPY = {
    vi: {
        title: "Kho hàng vừa được bổ sung!",
        price: "Giá:",
        added: "Thêm:",
        currentStock: "Tồn kho hiện tại:",
        buyNow: "Mua ngay",
        mute: "Tắt thông báo 1 ngày",
    },
    en: {
        title: "Stock just replenished!",
        price: "Price:",
        added: "Added:",
        currentStock: "In stock:",
        buyNow: "Buy now",
        mute: "Mute for 1 day",
    },
    zh: {
        title: "库存已补充！",
        price: "价格：",
        added: "新增：",
        currentStock: "当前库存：",
        buyNow: "立即购买",
        mute: "静音一天",
    },
};

function stockBroadcastCopy(lang = "vi") {
    return STOCK_BROADCAST_COPY[normalizeLangCode(lang)] || STOCK_BROADCAST_COPY.vi;
}

export async function broadcastStockNotify(
    bot,
    productName,
    productId,
    addedCount,
    currentStock,
    imageSource = null,
    { unitLabel = "dòng", showPlus = false, price = null, currency = "VND" } = {},
) {
    let botUsername = bot.botInfo?.username || process.env.TELEGRAM_BOT_USERNAME || "";
    if (!botUsername) {
        try { const me = await bot.telegram.getMe(); botUsername = me.username || ""; } catch (_) {}
    }
    const shopUrl = botUsername ? `https://t.me/${botUsername}?start=product_${productId}` : null;

    const hasExplicitPrice = price !== null && price !== undefined && Number.isFinite(Number(price));
    const now = Date.now();
    const [[menuIcons, menuIconIds, productTranslations, dbProduct], users] = await Promise.all([
        Promise.all([
            getMenuIcons().catch(() => ({})),
            getMenuIconIds().catch(() => ({})),
            getProductTranslations({ prisma }).catch(() => ({})),
            !hasExplicitPrice && productId && prisma?.product?.findUnique
                ? prisma.product.findUnique({ where: { id: productId }, select: { price: true, currency: true } }).catch(() => null)
                : Promise.resolve(null),
        ]),
        prisma.user.findMany({
            where: { isBlocked: false },
            select: { telegramId: true, notifyMutedUntil: true, language: true },
        }),
    ]);

    const effectivePrice = hasExplicitPrice
        ? Number(price)
        : (Number.isFinite(Number(dbProduct?.price)) ? Number(dbProduct.price) : 0);
    const effectiveCurrency = hasExplicitPrice
        ? (currency || "VND")
        : (dbProduct?.currency || currency || "VND");
    const rate = liveUsdVndRate();

    const addedValue = showPlus ? `+${addedCount}` : `${addedCount}`;
    const addedSuffix = unitLabel ? ` ${escapeHtml(unitLabel)}` : "";
    const payloadByLang = new Map();
    const buildPayloadForLang = (rawLang) => {
        const normLang = normalizeLangCode(rawLang);
        if (payloadByLang.has(normLang)) return payloadByLang.get(normLang);

        const copy = stockBroadcastCopy(normLang);
        const localizedName = resolveProductCopy(
            { id: productId, name: productName },
            normLang,
            productTranslations,
        ).name || productName;
        const safeName = escapeHtml(localizedName);
        const priceLine = effectivePrice > 0
            ? `${broadcastIcon("BC_PRICE", menuIcons, menuIconIds)} ${copy.price} <b>${escapeHtml(formatUsdPrimary(effectivePrice, effectiveCurrency, { lang: normLang, rate }))}</b>\n`
            : "";

        // Dùng bộ key riêng nhóm "Nhập kho" + broadcastIcon để render cả custom emoji (<tg-emoji>)
        // lẫn emoji thường khi CUSTOM_EMOJI_ICONS bật.
        const text = `${broadcastIcon("RESTOCK_TITLE", menuIcons, menuIconIds)} <b>${copy.title}</b>\n\n`
            + `${broadcastIcon("RESTOCK_PRODUCT", menuIcons, menuIconIds)} <b>${safeName}</b>\n`
            + priceLine
            + `${broadcastIcon("RESTOCK_ADDED", menuIcons, menuIconIds)} ${copy.added} <b>${addedValue}</b>${addedSuffix}\n`
            + `${broadcastIcon("RESTOCK_TOTAL", menuIcons, menuIconIds)} ${copy.currentStock} <b>${currentStock}</b>`;

        const replyMarkup = {
            inline_keyboard: [
                ...(shopUrl ? [[configuredActionButton("LIST_PRODUCTS", copy.buyNow, { url: shopUrl }, menuIcons, menuIconIds)]] : []),
                [configuredActionButton("MUTE_NOTIFY", copy.mute, { callback_data: "MUTE_STOCK_NOTIFY" }, menuIcons, menuIconIds)],
            ],
        };
        const built = { text, replyMarkup };
        payloadByLang.set(normLang, built);
        return built;
    };

    // Đường dẫn local tương đối ("/uploads/...") không phải URL/file_id hợp lệ của Telegram.
    let usableImage = imageSource && !String(imageSource).trim().startsWith("/") ? imageSource : null;
    console.log(`[broadcastStockNotify] Bắt đầu gửi tới ${users.length} users — SP: ${productName} — ảnh: ${usableImage ? "có" : "không"}`);

    let sentCount = 0;
    let failCount = 0;
    let skippedMuted = 0;
    let firstError = null;

    const deliverOne = async (telegramId, { text, replyMarkup }) => {
        if (usableImage) {
            try {
                await bot.telegram.sendPhoto(telegramId, usableImage, {
                    caption: text,
                    parse_mode: "HTML",
                    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
                });
                return;
            } catch (photoErr) {
                const code = photoErr?.code ?? photoErr?.response?.error_code;
                if (code === 400) {
                    usableImage = null;
                } else {
                    throw photoErr;
                }
            }
        }
        await bot.telegram.sendMessage(telegramId, text, {
            parse_mode: "HTML",
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
    };

    for (const user of users) {
        if (isOrderNotificationMuted(user.notifyMutedUntil, now)) {
            skippedMuted++;
            continue;
        }
        const payload = buildPayloadForLang(user.language);
        try {
            await deliverOne(user.telegramId, payload);
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (!firstError) firstError = error;
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await deliverOne(user.telegramId, payload);
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            if (error.code === 403) {
                await prisma.user.update({
                    where: { telegramId: user.telegramId },
                    data: { isBlocked: true },
                }).catch(() => {});
            }
            failCount++;
        }
    }

    console.log(`[broadcastStockNotify] Xong: sent=${sentCount} fail=${failCount} muted=${skippedMuted}${firstError ? ` firstError=${firstError.message}` : ""}`);
    return { sentCount, failCount, skippedMuted, total: users.length };
}

const LOW_STOCK_BROADCAST_COPY = {
    vi: {
        title: "Sắp hết hàng!",
        remaining: (n) => `Chỉ còn <b>${n}</b> sản phẩm.`,
        cta: "Nhanh tay đặt trước khi hết nhé!",
        buyNow: "Mua ngay",
        otherProducts: "Sản phẩm khác",
    },
    en: {
        title: "Running low on stock!",
        remaining: (n) => `Only <b>${n}</b> left in stock.`,
        cta: "Order now before it sells out!",
        buyNow: "Buy now",
        otherProducts: "Other products",
    },
    zh: {
        title: "库存告急！",
        remaining: (n) => `仅剩 <b>${n}</b> 件商品。`,
        cta: "售完即止，赶快下单吧！",
        buyNow: "立即购买",
        otherProducts: "其他商品",
    },
};

function lowStockBroadcastCopy(lang = "vi") {
    return LOW_STOCK_BROADCAST_COPY[normalizeLangCode(lang)] || LOW_STOCK_BROADCAST_COPY.vi;
}

/**
 * Gửi thông báo "Sắp hết hàng!" cho toàn bộ user khi sản phẩm giảm tồn kho xuống dưới ngưỡng.
 */
export async function broadcastLowStockNotify(bot, productName, productId, currentStock) {
    const now = Date.now();
    const [[menuIcons, menuIconIds, productTranslations], users] = await Promise.all([
        Promise.all([
            getMenuIcons().catch(() => ({})),
            getMenuIconIds().catch(() => ({})),
            getProductTranslations({ prisma }).catch(() => ({})),
        ]),
        prisma.user.findMany({
            where: { isBlocked: false },
            select: { telegramId: true, notifyMutedUntil: true, language: true },
        }),
    ]);

    const payloadByLang = new Map();
    const buildPayloadForLang = (rawLang) => {
        const normLang = normalizeLangCode(rawLang);
        if (payloadByLang.has(normLang)) return payloadByLang.get(normLang);

        const copy = lowStockBroadcastCopy(normLang);
        const localizedName = resolveProductCopy(
            { id: productId, name: productName },
            normLang,
            productTranslations,
        ).name || productName;
        const safeName = escapeHtml(localizedName);

        const text = `${broadcastIcon("LOW_STOCK_TITLE", menuIcons, menuIconIds)} <b>${copy.title}</b>\n\n`
            + `${broadcastIcon("LOW_STOCK_PRODUCT", menuIcons, menuIconIds)} ${safeName}\n`
            + `${broadcastIcon("LOW_STOCK_COUNT", menuIcons, menuIconIds)} ${copy.remaining(currentStock)}\n\n`
            + `${copy.cta}`;

        const replyMarkup = {
            inline_keyboard: [
                [{
                    ...configuredActionButton("LIST_PRODUCTS", copy.buyNow, { callback_data: `product:${productId}` }, menuIcons, menuIconIds),
                    style: "success",
                }],
                [{
                    ...configuredActionButton("LOW_STOCK_OTHER", copy.otherProducts, { callback_data: "LIST_PRODUCTS" }, menuIcons, menuIconIds),
                    style: "primary",
                }],
            ],
        };
        const built = { text, replyMarkup };
        payloadByLang.set(normLang, built);
        return built;
    };

    console.log(`[broadcastLowStockNotify] Bắt đầu gửi tới ${users.length} users — SP: ${productName} — còn: ${currentStock}`);

    let sentCount = 0;
    let failCount = 0;
    let skippedMuted = 0;
    let firstError = null;

    for (const user of users) {
        if (isOrderNotificationMuted(user.notifyMutedUntil, now)) {
            skippedMuted++;
            continue;
        }
        const payload = buildPayloadForLang(user.language);
        try {
            await bot.telegram.sendMessage(user.telegramId, payload.text, {
                parse_mode: "HTML",
                reply_markup: payload.replyMarkup,
            });
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (!firstError) firstError = error;
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await bot.telegram.sendMessage(user.telegramId, payload.text, {
                        parse_mode: "HTML",
                        reply_markup: payload.replyMarkup,
                    });
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            if (error.code === 403) {
                await prisma.user.update({
                    where: { telegramId: user.telegramId },
                    data: { isBlocked: true },
                }).catch(() => {});
            }
            failCount++;
        }
    }

    console.log(`[broadcastLowStockNotify] Xong: sent=${sentCount} fail=${failCount} muted=${skippedMuted}${firstError ? ` firstError=${firstError.message}` : ""}`);
    return { sentCount, failCount, skippedMuted, total: users.length };
}

/**
 * Che tên người mua để bảo vệ riêng tư: nguyenhuy -> ngu***.
 */
export function maskBuyerName(name) {
    const chars = Array.from(String(name || "").trim().replace(/^@/, "") || "user");
    return `${chars.slice(0, Math.min(3, chars.length)).join("")}***`;
}

const ORDER_BROADCAST_COPY = {
    vi: {
        title: "ĐƠN HÀNG MỚI!",
        purchased: "vừa mua đơn",
        price: "Giá",
        delivery: "Giao tự động trong vài giây!",
        urgency: "Số lượng có hạn — mua ngay kẻo hết!",
        buy: "Mua",
        deposit: "Nạp tiền",
        mute: "Tắt thông báo 1 ngày",
        server: "Server",
        apikeySpec: ({ tokens, rpm, validDays }) => [
            `${formatTokens(tokens)} token`,
            rpm > 0 ? `RPM ${rpm}` : null,
            validDays > 0 ? `${validDays} ngày` : "không hết hạn",
        ].filter(Boolean).join(" · "),
        renewTitle: "VỪA GIA HẠN KEY!",
        renewed: "vừa gia hạn API key",
        renewSpec: ({ addTokens, addDays }) => [
            addTokens > 0 ? `+${formatTokens(addTokens)} token` : null,
            addDays > 0 ? `+${addDays} ngày` : null,
        ].filter(Boolean).join(" · "),
        renewTotal: (n) => `Còn lại: ${formatTokens(n)} token`,
        renewDelivery: "Gia hạn tại chỗ — key giữ nguyên, không phải sửa gì trong app!",
        renewUrgency: "Key sắp hết? Gia hạn ngay để khỏi gián đoạn!",
        renewBtn: "Key của tôi",
    },
    en: {
        title: "NEW ORDER!",
        purchased: "just purchased",
        price: "Price",
        delivery: "Automatic delivery in a few seconds!",
        urgency: "Limited availability — order before it runs out!",
        buy: "Buy",
        deposit: "Deposit",
        mute: "Mute for 1 day",
        server: "Server",
        apikeySpec: ({ tokens, rpm, validDays }) => [
            `${formatTokens(tokens)} tokens`,
            rpm > 0 ? `RPM ${rpm}` : null,
            validDays > 0 ? `${validDays} days` : "no expiry",
        ].filter(Boolean).join(" · "),
        renewTitle: "KEY JUST RENEWED!",
        renewed: "just renewed an API key",
        renewSpec: ({ addTokens, addDays }) => [
            addTokens > 0 ? `+${formatTokens(addTokens)} tokens` : null,
            addDays > 0 ? `+${addDays} days` : null,
        ].filter(Boolean).join(" · "),
        renewTotal: (n) => `Remaining: ${formatTokens(n)} tokens`,
        renewDelivery: "Renewed in place — same key, nothing to change in your app!",
        renewUrgency: "Key running low? Renew now to avoid interruption!",
        renewBtn: "My API keys",
    },
    zh: {
        title: "新订单！",
        purchased: "刚刚购买了",
        price: "价格",
        delivery: "几秒内自动发货！",
        urgency: "数量有限，请及时购买！",
        buy: "购买",
        deposit: "充值",
        mute: "静音一天",
        server: "服务器",
        apikeySpec: ({ tokens, rpm, validDays }) => [
            `${formatTokens(tokens)} token`,
            rpm > 0 ? `RPM ${rpm}` : null,
            validDays > 0 ? `${validDays} 天` : "永不过期",
        ].filter(Boolean).join(" · "),
        renewTitle: "刚刚续期了密钥！",
        renewed: "刚刚续期了 API 密钥",
        renewSpec: ({ addTokens, addDays }) => [
            addTokens > 0 ? `+${formatTokens(addTokens)} token` : null,
            addDays > 0 ? `+${addDays} 天` : null,
        ].filter(Boolean).join(" · "),
        renewTotal: (n) => `剩余：${formatTokens(n)} token`,
        renewDelivery: "原地续期 —— 密钥不变，无需修改应用配置！",
        renewUrgency: "密钥快用完了？立即续期，避免中断！",
        renewBtn: "我的 API 密钥",
    },
};

function orderBroadcastCopy(lang = "vi") {
    return ORDER_BROADCAST_COPY[lang] || ORDER_BROADCAST_COPY.vi;
}

/**
 * Icon trong thân tin broadcast cũng phải dùng cùng custom-emoji ID với nút.
 * Không truyền cấu hình (các caller/test thuần) thì giữ nguyên emoji mặc định.
 */
function broadcastIcon(action, icons = null, iconIds = null) {
    const icon = icons?.[action] ?? iconOf(action) ?? DEFAULT_ICONS[action] ?? "";
    const id = iconIds?.[action] ?? null;
    return renderTelegramEmoji(icon, id);
}

/**
 * Thân tin "ĐƠN HÀNG MỚI". Tách riêng cho test được mà không cần Telegram/DB
 * (giống buildGiftRedeemMessage) — `masked`/`safeName` đã escape sẵn ở caller.
 *
 * `serverName` rỗng = KHÔNG hiện dòng server. Caller quyết định: tên chỉ có
 * nghĩa khi shop mở nhiều server, một server thì đó chỉ là chữ thừa.
 */
export function buildNewOrderText({
    lang = "vi", masked = "", safeName = "", quantity = 1,
    price = 0, currency = "VND", apikey = null, serverName = "", renew = null,
    icons = null, iconIds = null,
} = {}) {
    const copy = orderBroadcastCopy(lang);
    const priceText = escapeHtml(formatUsdPrimary(price, currency, { lang: lang || "vi", rate: liveUsdVndRate() }));
    // Mỗi server một nhóm model + một giá, nên đây là thông tin bán hàng thật:
    // người xem biết đơn vừa rồi là của server nào.
    const serverLine = serverName
        ? `${broadcastIcon("BC_SERVER", icons, iconIds)} ${copy.server}: <b>${escapeHtml(serverName)}</b>\n`
        : "";

    // Đơn GIA HẠN kể một câu chuyện khác đơn mua: không có "sản phẩm" nào được
    // bán, mà là một khách CŨ quay lại nạp thêm. Đó mới là bằng chứng xã hội —
    // hàng ai cũng mua được, nhưng khách quay lại thì phải đáng tiền.
    if (renew && (renew.addTokens > 0 || renew.addDays > 0)) {
        const totalLine = renew.newTokens > 0
            ? `${broadcastIcon("BC_RENEW_TOTAL", icons, iconIds)} ${escapeHtml(copy.renewTotal(renew.newTokens))}\n`
            : "";
        return `${broadcastIcon("SOCIAL_PROOF_RENEW", icons, iconIds)} <b>${copy.renewTitle}</b>\n\n`
            + `${broadcastIcon("BC_BUYER", icons, iconIds)} <b>${masked}</b> ${copy.renewed}\n`
            + `${broadcastIcon("BC_PRICE", icons, iconIds)} ${copy.price}: <b>${priceText}</b>\n`
            + `${broadcastIcon("BC_RENEW_SPEC", icons, iconIds)} <b>${escapeHtml(copy.renewSpec(renew))}</b>\n`
            + totalLine
            + serverLine
            + `${broadcastIcon("BC_DELIVERY", icons, iconIds)} ${copy.renewDelivery}\n`
            + `${broadcastIcon("BC_URGENCY", icons, iconIds)} ${copy.renewUrgency}`;
    }

    const quantityText = Number(quantity) > 1 ? ` × ${Number(quantity)}` : "";
    const apikeyLine = apikey && apikey.tokens > 0
        ? `${broadcastIcon("BC_SPEC", icons, iconIds)} ${escapeHtml(copy.apikeySpec(apikey))}\n`
        : "";
    // Icon RIÊNG cho tin hype (nhóm "broadcast" trong panel icon). Mượn icon nút
    // menu như trước thì admin đổi icon tin nhắn là đổi luôn nút ở menu chính.
    return `${broadcastIcon("SOCIAL_PROOF", icons, iconIds)} <b>${copy.title}</b>\n\n`
        + `${broadcastIcon("BC_BUYER", icons, iconIds)} <b>${masked}</b> ${copy.purchased} “<b>${safeName}</b>”${quantityText}\n`
        + `${broadcastIcon("BC_PRICE", icons, iconIds)} ${copy.price}: <b>${priceText}</b>\n`
        + apikeyLine
        + serverLine
        + `${broadcastIcon("BC_DELIVERY", icons, iconIds)} ${copy.delivery}\n`
        + `${broadcastIcon("BC_URGENCY", icons, iconIds)} ${copy.urgency}`;
}

// Hàng đợi tuần tự cho các broadcast social-proof (ĐƠN HÀNG MỚI / NHẬN QUÀ):
// ngăn nhiều đơn mua đồng thời mở nhiều vòng lặp gửi tin chồng lên nhau gây bão 429.
let _socialBroadcastChain = Promise.resolve();
function enqueueSocialBroadcast(taskFn) {
    const next = _socialBroadcastChain.then(taskFn, taskFn);
    _socialBroadcastChain = next.catch(() => {});
    return next;
}

/**
 * Broadcast thông báo "ĐƠN HÀNG MỚI" tới tất cả user (trừ người mua và những
 * ai đã tắt thông báo). Chạy nền (fire-and-forget) — KHÔNG await trong luồng giao hàng.
 *
 * @param {{telegram: object}} botLike - object có .telegram (giống trong delivery.js)
 * @param {object} info - { productName, productId, quantity, price, currency, buyerName, buyerTelegramId }
 */
export async function broadcastNewOrder(botLike, info) {
    return enqueueSocialBroadcast(() => _runBroadcastNewOrder(botLike, info));
}

async function _runBroadcastNewOrder(botLike, info) {
    if (!(await isOrderBotBroadcastEnabled())) return { skipped: true };
    const telegram = botLike?.telegram;
    if (!telegram) return { skipped: true };

    const {
        productName = "Sản phẩm", productId = "", quantity = 1,
        price = 0, currency = "VND", buyerName = "", buyerTelegramId = "",
        buyUrl = null, apikey = null, renew = null,
    } = info || {};

    const isRenew = !!(renew && (renew.addTokens > 0 || renew.addDays > 0));
    const masked = escapeHtml(maskBuyerName(buyerName));
    const safeName = escapeHtml(productName);
    // buyUrl override (vd deep link Claude Key). Nếu không có thì dùng deep link sản phẩm.
    // Tin gia hạn KHÔNG dẫn tới trang mua sản phẩm ẩn "API Key" — bấm vào đó là
    // rơi vào luồng mua key MỚI, trong khi thứ tin này quảng cáo là gia hạn key
    // đang có. Nút của nó dẫn về /mykey.
    const productUrl = isRenew ? null : (buyUrl || (productId ? await getProductDeepLink(telegram, productId) : null));
    const hasBuyTarget = !isRenew && !!(productUrl || productId);

    // Tên server chỉ có nghĩa khi khách THẬT SỰ được chọn server lúc mua, tức là
    // đếm theo server ĐANG BẬT (giống điều kiện hiện bước 0 ở luồng mua). Server
    // tạo sẵn mà còn tắt thì với khách chưa tồn tại — hiện tên chỉ là chữ thừa.
    // Hỏi một lần cho cả đợt broadcast, không phải mỗi người nhận; cache 30s.
    const serverName = String((isRenew ? renew.server : apikey?.server) || "").trim();
    const showServer = serverName
        ? await getProfiles({ onlyEnabled: true }).then((list) => (list?.length || 0) > 1).catch(() => false)
        : false;

    const now = Date.now();
    const [users, menuIcons, menuIconIds] = await Promise.all([
        prisma.user.findMany({
            where: { isBlocked: false },
            select: { telegramId: true, notifyMutedUntil: true, language: true },
        }),
        getMenuIcons(),
        getMenuIconIds(),
    ]);
    const configuredButton = (action, label, target) =>
        configuredActionButton(action, label, target, menuIcons, menuIconIds);

    let sentCount = 0;
    let failCount = 0;
    for (const user of users) {
        // Bỏ qua người mua và người đã tắt thông báo (mute còn hiệu lực)
        if (String(user.telegramId) === String(buyerTelegramId)) continue;
        if (isOrderNotificationMuted(user.notifyMutedUntil, now)) continue;

        const copy = orderBroadcastCopy(user.language);
        const text = buildNewOrderText({
            lang: user.language, masked, safeName, quantity, price, currency,
            apikey, renew, serverName: showServer ? serverName : "", icons: menuIcons, iconIds: menuIconIds,
        });
        const buyLabel = `${copy.buy} ${productName}`.slice(0, 40);
        const reply_markup = {
            inline_keyboard: [
                // Tin gia hạn: đưa người xem tới key CỦA HỌ, nơi có sẵn nút gia hạn.
                isRenew ? [configuredButton("APIKEY_MY_KEYS", copy.renewBtn, { callback_data: "APIKEY_MINE" })] : [],
                hasBuyTarget ? [configuredButton(
                    "BROADCAST_BUY",
                    buyLabel,
                    productUrl ? { url: productUrl } : { callback_data: `product:${productId}` },
                )] : [],
                [configuredButton("WALLET_DEPOSIT", copy.deposit, { callback_data: "WALLET" })],
                [configuredButton("MUTE_NOTIFY", copy.mute, { callback_data: "MUTE_ORDER_NOTIFY" })],
            ].filter(row => row.length),
        };

        try {
            await telegram.sendMessage(user.telegramId, text, { parse_mode: "HTML", reply_markup });
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await telegram.sendMessage(user.telegramId, text, { parse_mode: "HTML", reply_markup });
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            if (error.code === 403) {
                await prisma.user.update({ where: { telegramId: user.telegramId }, data: { isBlocked: true } }).catch(() => {});
            }
            failCount++;
        }
    }
    return { sentCount, failCount, total: users.length };
}

const GIFT_BROADCAST_COPY = {
    vi: {
        title: "CÓ NGƯỜI NHẬN QUÀ!",
        got: "vừa nhận quà",
        reward: "Phần thưởng",
        apikey: (t) => `API key ${t} token miễn phí`,
        wallet: "Quà tặng vào ví",
        cta: "Nhập GIFTCODE ngay",
        mute: "Tắt thông báo 1 ngày",
    },
    en: {
        title: "SOMEONE GOT A GIFT!",
        got: "just claimed a gift",
        reward: "Reward",
        apikey: (t) => `${t} tokens free API key`,
        wallet: "Wallet gift",
        cta: "Enter a GIFTCODE",
        mute: "Mute for 1 day",
    },
    zh: {
        title: "有人领取了礼物！",
        got: "刚刚领取了礼物",
        reward: "奖励",
        apikey: (t) => `${t} token 免费 API 密钥`,
        wallet: "钱包礼物",
        cta: "立即输入礼品码",
        mute: "静音一天",
    },
};

function giftBroadcastCopy(lang = "vi") {
    return GIFT_BROADCAST_COPY[lang] || GIFT_BROADCAST_COPY.vi;
}

/**
 * Dựng nội dung + bàn phím cho broadcast "nhận quà". THUẦN (không I/O) để test —
 * `button` là hàm dựng nút (inject để đỡ phụ thuộc menu-config trong test).
 */
export function buildGiftRedeemMessage({ rewardType = "WALLET", quotaTokens = 0, receiverName = "", lang = "vi" } = {}, button = (_a, label, target) => ({ text: label, ...target })) {
    const copy = giftBroadcastCopy(lang);
    const masked = escapeHtml(maskBuyerName(receiverName));
    const rewardText = rewardType === "APIKEY"
        ? copy.apikey(formatTokens(quotaTokens))
        : copy.wallet;
    // Icon riêng của tin hype — xem giải thích ở buildNewOrderText.
    const text = `${iconOf("SOCIAL_PROOF_GIFT")} <b>${copy.title}</b>\n\n`
        + `${iconOf("BC_GIFT_RECEIVER")} <b>${masked}</b> ${copy.got}\n`
        + `${iconOf("BC_GIFT_REWARD")} ${copy.reward}: <b>${escapeHtml(rewardText)}</b>`;
    const reply_markup = {
        inline_keyboard: [
            [button("REDEEM_GIFTCODE", copy.cta, { callback_data: "REDEEM_GIFTCODE" })],
            [button("MUTE_NOTIFY", copy.mute, { callback_data: "MUTE_ORDER_NOTIFY" })],
        ],
    };
    return { text, reply_markup };
}

/**
 * Broadcast "CÓ NGƯỜI NHẬN QUÀ" tới tất cả user khi có người đổi giftcode thành
 * công. KHÁC broadcastNewOrder: đây là quà (miễn phí), không phải đơn mua — dùng
 * từ "nhận quà", không "mua đơn".
 *
 * Gate và mute DÙNG CHUNG với broadcast đơn hàng (isOrderBotBroadcastEnabled +
 * notifyMutedUntil) — user đã tắt thông báo hype thì tắt cả hai loại.
 *
 * @param {{telegram: object}} botLike
 * @param {object} info - { rewardType, quotaTokens, receiverName, receiverTelegramId }
 */
export async function broadcastGiftRedeem(botLike, info) {
    return enqueueSocialBroadcast(() => _runBroadcastGiftRedeem(botLike, info));
}

async function _runBroadcastGiftRedeem(botLike, info) {
    if (!(await isOrderBotBroadcastEnabled())) return { skipped: true };
    const telegram = botLike?.telegram;
    if (!telegram) return { skipped: true };

    const {
        rewardType = "WALLET", quotaTokens = 0,
        receiverName = "", receiverTelegramId = "",
    } = info || {};

    const now = Date.now();
    const [users, menuIcons, menuIconIds] = await Promise.all([
        prisma.user.findMany({
            where: { isBlocked: false },
            select: { telegramId: true, notifyMutedUntil: true, language: true },
        }),
        getMenuIcons(),
        getMenuIconIds(),
    ]);
    const configuredButton = (action, label, target) =>
        configuredActionButton(action, label, target, menuIcons, menuIconIds);

    let sentCount = 0;
    let failCount = 0;
    for (const user of users) {
        if (String(user.telegramId) === String(receiverTelegramId)) continue;
        if (isOrderNotificationMuted(user.notifyMutedUntil, now)) continue;

        const { text, reply_markup } = buildGiftRedeemMessage(
            { rewardType, quotaTokens, receiverName, lang: user.language },
            configuredButton,
        );

        try {
            await telegram.sendMessage(user.telegramId, text, { parse_mode: "HTML", reply_markup });
            sentCount++;
            await sleep(50);
        } catch (error) {
            if (error.code === 429) {
                const retryAfter = (error.parameters?.retry_after || 5) * 1000;
                await sleep(retryAfter);
                try {
                    await telegram.sendMessage(user.telegramId, text, { parse_mode: "HTML", reply_markup });
                    sentCount++;
                } catch (_) { failCount++; }
                continue;
            }
            if (error.code === 403) {
                await prisma.user.update({ where: { telegramId: user.telegramId }, data: { isBlocked: true } }).catch(() => {});
            }
            failCount++;
        }
    }
    return { sentCount, failCount, total: users.length };
}

/**
 * Notify admins
 */
export async function notifyAdmins(bot, message) {
    for (const adminId of ADMIN_IDS) {
        try {
            await bot.telegram.sendMessage(adminId, message, {
                parse_mode: "Markdown",
                disable_web_page_preview: true,
            });
        } catch {
            try {
                await bot.telegram.sendMessage(adminId, String(message || ""), {
                    disable_web_page_preview: true,
                });
            } catch {
                console.log(`Failed to notify admin ${adminId}`);
            }
        }
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export default {
    sendBroadcast,
    getBroadcastHistory,
    sendVipBroadcast,
    broadcastNewOrder,
    broadcastGiftRedeem,
    notifyAdmins,
};
