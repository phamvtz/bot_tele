import { Telegraf, Markup, session, Telegram } from "telegraf";
import { Agent as HttpsAgent } from "node:https";
import { Agent as HttpAgent } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import QRCode from "qrcode";
import { createMongoSessionStore } from "./lib/session-store.js";
import { balanceCache, userCache } from "./lib/cache.js";
import {
    safeDeleteBatch,
    isChatMemberActiveStatus,
    matchesRequiredGroup,
    createGroupMemberCache,
    computeReplyKeyboardVersion,
} from "./lib/telegram-tuning.js";
import { prisma } from "./db.js";
import { t, getLanguages } from "./i18n/index.js";
import { rateLimitMiddleware } from "./ratelimit.js";
import { getStockCount } from "./inventory.js";
import { getApiCallStockCount } from "./api-provider-stock.js";
import { isProductInStock, getApiPurchaseRequirements } from "./api-provider.js";
import { validateCoupon, validateCouponObject, calculateDiscount, reserveCouponForOrder, releaseOrderCoupon } from "./coupon.js";
import { redeemGiftCode, GiftCodeError, GiftRewardType } from "./giftcode.js";
import { broadcastGiftRedeem } from "./broadcast.js";
import { getConfig as getGpt2apiConfig, getProfiles, getProfileConfig, createApiKey, listKeyStatusesCached, getKeyStatus, peekKeyStatuses, peekKeyStatusesForProfiles, warmKeyStatuses, warmKeyStatusesForProfiles, getKeyStatusesFor } from "./gpt2api.js";
import { listIssuedKeys, saveIssuedKey, KeySource } from "./apikey-store.js";
import {
    parseTokenAmount,
    parseRpmAmount,
    parseDaysAmount,
    priceUsdForTokens,
    priceUsdForKey,
    keyPriceFactors,
    priceBreakdown,
    formatMultiplier,
    formatUsdPrecise,
    formatTokens,
    DEFAULT_BUY_PRESETS_M,
    MIN_BUY_TOKENS,
    MAX_BUY_TOKENS,
    MIN_KEY_RPM,
    MAX_KEY_RPM,
    DEFAULT_RPM_PRESETS,
    MIN_KEY_DAYS,
    MAX_KEY_DAYS,
    DEFAULT_DAYS_PRESETS,
    MIN_KEY_TPM,
    MAX_KEY_TPM,
    DEFAULT_KEY_TPM,
    parseTpmAmount,
    formatTpm,
} from "./apikey-pricing.js";
import { apiKeyMessage, myKeysMessage } from "./bot-ui/apikey-messages.js";
import {
    keyLifecycle, renewability, priceAddTokens, priceAddDays, priceUpgradeRpm, renewPriceBreakdown, remainingDaysForPricing, renewDayBasis, renewBlockReason,
    toDisplayTokens, decorateKeys, arrangeKeys, normalizeKeyFilter,
} from "./apikey-renew.js";
import { applyQuantityDiscount, getQuantityDiscountPercent } from "./quantity-discount.js";
import { getBankConfigSync, getMaxDeposit, getDepositPresets, resolvePublicBaseUrl, getMiniAppUrl } from "./shop-config.js";
import { getOrCreateUser, getReferralStats, getReferralLink, grantReferralReward, getReferralRewardInfo, getReferralConfig } from "./referral.js";
import { parseReferralStartParam } from "./referral-math.js";
import { createReferralBotModule } from "./bot-referral.js";
import { webLoginStore } from "./web-login.js";
import { signTmaSessionToken, signReplyMiniAppToken } from "./middleware/tmaAuth.js";
import { renderCategoryList, renderProductsInCategory, renderAllProducts, getCategoriesByIdMap, getHiddenCategoryIds, invalidateCategoryCache } from "./category.js";
import { applyCategoryIconToProduct, getProductEmojis } from "./emoji-map.js";
import { filterProductsByVisibleCategories, isProductHiddenByCategory } from "./catalog-visibility.js";
import {
    applyFlashToProduct, applyFlashToProducts, applyOfferToProduct, getActiveFlashOffer, invalidateFlashOfferCache,
    acceptOffer, skipOffer, progressOf, FLASH_STATUS, discountedUsdTotal, getFlashSale,
} from "./flash-sale.js";
import { buildFlashSaleDeepLink } from "./telegram-links.js";
import { buildClaimText, buildSkipText, buildDoneText, flashButtons, flashViewOf, flashListLabel, flashPricePair } from "./flash-sale-text.js";
import { getMenuIcons, getMenuIconIds, getMenuButtonStyles, getMenuIconsSync, getMenuIconIdsSync, isMenuActionVisibleSync, iconOf, iconPair, BUTTON_LABELS, DEFAULT_ICONS, getWelcomeGreeting } from "./menu-config.js";
import { showAdminPanel, hasAdminSession } from "./admin.js";
import { createCheckout, getPaymentMessage, getExpireMinutes } from "./payment/provider.js";
import { generateQRUrl, fetchVietQrImageBuffer } from "./payment/vietqr.js";
import {
    buildCryptoPaymentRef,
    buildCryptoDepositRef,
    createCryptoCheckout,
    createCryptoDepositCheckout,
    cryptoNetworkLabel,
    cryptoNetworkSupportsQr,
    formatCryptoDepositMessage,
    formatCryptoPaymentMessage,
    getEnabledCryptoNetworks,
    getUsdVndRate,
    isCryptoPaymentMethod,
    restoreCryptoCheckout,
} from "./payment/crypto.js";
import {
    getBalance,
    createDeposit,
    confirmDepositByBankScan,
    getTransactionHistory,
    generateDepositContent,
    purchase as walletPurchase,
    refund as walletRefund,
    invalidateWalletCache,
    findSuccessfulWalletPurchase,
    promoteSettledWalletOrder,
} from "./wallet.js";
import { SETTLED_ORDER_STATUSES } from "./lib/payment-events.js";
import { deliverOrder, isPaidUpfrontMethod } from "./delivery.js";
import { isWalletPaymentMethod } from "./wallet.js";
import { confirmOrderByBankScan } from "./bank-poller.js";
import { confirmDepositByCryptoScan, confirmOrderByCryptoScan, getTakenCryptoAmounts } from "./crypto-poller.js";
import {
    createCryptoPayInvoice,
    getCryptoPayConfig,
    getCryptoPayInvoices,
    formatCryptoPayOrderMessage,
    formatCryptoPayDepositMessage,
    isCryptoPayConfigured,
    processCryptoPayInvoicePaid,
} from "./payment/cryptopay.js";
import { sendLog } from "./lib/logger.js";
import { classifyTelegramInteraction, recordUserLog } from "./user-log.js";
// Cờ "đang tạo key" có TTL — chống khoá khách vĩnh viễn khi process chết giữa lúc
// giao hàng mà cờ đã kịp persist xuống Mongo. Xem giải thích dài trong module.
import {
    isApikeyProcessingActive as isApikeyBusy,
    claimApikeyProcessing,
    releaseApikeyProcessing,
} from "./lib/apikey-processing-flag.js";
import {
    DIVIDER,
    formatCurrency,
    escapeHtml,
    formatDateTime,
    renderTelegramEmoji,
    truncateText,
    truncateHtmlCaption,
} from "./bot-ui/format.js";
import {
    accountMessage,
    checkoutMessage,
    contactProductMessage,
    mainMenuMessage,
    orderDetailMessage,
    ordersMessage,
    orderSuccessMessage,
    productDetailMessage,
    searchPromptMessage,
    supportMessage,
    walletMessage,
} from "./bot-ui/messages.js";
import {
    buildAccountKeyboard,
    buildApiKeyBuyKeyboard,
    buildApiKeyServerKeyboard,
    buildApiKeyRpmKeyboard,
    buildApiKeyDaysKeyboard,
    buildApiKeyDeliveredKeyboard,
    buildMyKeysKeyboard,
    buildApiKeyRenewKeyboard,
    buildBankDepositKeyboard,
    buildCheckoutKeyboard,
    buildCryptoDepositRows,
    buildContactProductKeyboard,
    buildMainMenuKeyboard,
    buildOrderDetailKeyboard,
    buildOrderListKeyboard,
    buildProductDetailKeyboard,
    buildReplyKeyboard,
    buildSupportKeyboard,
    buildWalletKeyboard,
    iconUrlBtn,
    iconWebAppBtn,
    navBtn,
    resolveProductButtonIcon,
} from "./bot-ui/keyboards.js";
import { answerCallback, safeEditOrReply, sendChatAction } from "./bot-ui/safe.js";
import { getVipLevels, getVipEmoji, getVipDiscount, getVipLevelsVersion } from "./vip.js";
import { formatRateHint, formatUsdPrimary, isUsdCurrency, liveUsdVndRate, orderDisplayRate, toVndAmount } from "./money-display.js";
import { getOrderNotificationMutedUntil } from "./order-notifications.js";

/**

/**
 * Create and configure the Telegram bot v3
 * VietQR payment only
 */
export function createBot({ paymentProvider }) {
    const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "";
    if (!botToken) {
        throw new Error("Missing BOT_TOKEN (or TELEGRAM_BOT_TOKEN) in environment");
    }
    const webhookMode = Boolean(process.env.WEBHOOK_URL)
        && process.env.WEBHOOK_ENABLED !== "false"
        && String(process.env.BOT_MODE || "").toLowerCase() !== "polling";
    // Keep-alive: tái dùng kết nối TLS → mỗi lần render menu không phải bắt tay TLS
    // lại (~200-500ms/request). Ở POLLING mode mặc định BẬT cho nhanh; chỉ tắt nếu
    // đặt TELEGRAM_KEEP_ALIVE=false tường minh. Webhook mode giữ mặc định tắt (Windows
    // VPS trước đây hay bị stale socket khi upload multipart).
    const configuredFamily = Number(process.env.TELEGRAM_IP_FAMILY || 4);
    const tgFamily = configuredFamily === 6 ? 6 : 4;
    const apiRoot = process.env.TELEGRAM_API_ROOT || "https://api.telegram.org";
    const isHttpApiRoot = apiRoot.startsWith("http://");
    const keepAliveEnv = String(process.env.TELEGRAM_KEEP_ALIVE || "").toLowerCase();
    const tgKeepAlive = keepAliveEnv === "true" ? true
        : keepAliveEnv === "false" ? false
        : (isHttpApiRoot || !webhookMode); // polling hoặc Local Bot API HTTP: bật keep-alive
    const AgentCtor = isHttpApiRoot ? HttpAgent : HttpsAgent;
    const tgAgent = new AgentCtor({
        keepAlive: tgKeepAlive,
        maxSockets: Number(process.env.TELEGRAM_MAX_SOCKETS || 16),
        keepAliveMsecs: 15000,
        family: tgFamily,
    });
    const bot = new Telegraf(botToken, {
        telegram: {
            agent: tgAgent,
            apiRoot,
            // webhookReply: gửi phản hồi ĐẦU TIÊN ngay trong HTTP response của webhook
            // → tiết kiệm 1 round-trip VPS→Telegram cho mỗi lần bấm nút (mượt hơn rõ khi
            //   mạng chậm). Chỉ dùng nếu chạy webhook mode.
            webhookReply: webhookMode,
        },
        handlerTimeout: 90_000,
    });
    if (isHttpApiRoot && tgKeepAlive) {
        // Telegraf ApiClient strips options.agent for http:// roots on every update;
        // restore keep-alive agent on bot.telegram and each per-update ctx.telegram.
        bot.telegram.options.agent = tgAgent;
        bot.use((ctx, next) => {
            if (ctx.telegram?.options) ctx.telegram.options.agent = tgAgent;
            return next();
        });
    }

    // In rõ trạng thái keep-alive lúc khởi động để chẩn đoán độ trễ menu qua pm2 logs
    // mà không phải chạy lệnh kiểm tra .env thủ công.
    console.log(`🔌 Telegram keep-alive: ${tgKeepAlive ? "BẬT (menu nhanh)" : "TẮT (mỗi request bắt tay TLS lại ~300ms — đặt TELEGRAM_KEEP_ALIVE=true)"} | mode=${webhookMode ? "webhook" : "polling"}`);

    // ── Giữ sẵn vài socket NÓNG tới api.telegram.org ────────────────────────────
    // Đo trên VPS Singapore: socket nguội (bắt tay TCP+TLS) = ~500ms/call, socket
    // đã dùng lại = ~160ms — chênh 3 lần, và socket sống được >90s khi rảnh.
    // keepAlive chỉ GIỮ socket đã có, không tự tạo trước: mỗi lần khách bấm nút,
    // bot bắn 3 request SONG SONG (answerCallbackQuery + sendChatAction +
    // editMessageText) nên cần 3 socket rảnh cùng lúc. Pool rỗng (vừa restart, hoặc
    // vừa có burst nhiều khách) → phải bắt tay TLS mới, khách chờ thêm ~340ms/nút.
    // Bắn vài getMe song song định kỳ để pool luôn có sẵn ngần đó socket nóng.
    // getMe rất nhẹ và không tính vào giới hạn gửi tin.
    const warmSockets = Math.max(0, Number(process.env.TELEGRAM_WARM_SOCKETS ?? 4));
    const warmIntervalMs = Math.max(5000, Number(process.env.TELEGRAM_WARM_INTERVAL_MS) || 60000);
    if (tgKeepAlive && warmSockets > 0) {
        const warmPool = () => Promise.allSettled(
            Array.from({ length: warmSockets }, () => bot.telegram.getMe()),
        ).catch(() => {});
        warmPool();
        setInterval(warmPool, warmIntervalMs).unref?.();
    }

    // ============================================
    // CHAT STATE MANAGEMENT (CORE)
    // ============================================
    const chatState = new Map();

    // Dá»n state cÅ© má»—i 10 phÃºt â€” trÃ¡nh memory leak
    const _vipDisplayCache = new Map();
    const VIP_DISPLAY_CACHE_MAX = 5000;
    const _ownKeyStatusCache = new Map();
    const OWN_KEY_STATUS_TTL_MS = 15_000;
    const OWN_KEY_STATUS_CACHE_MAX = 1000;
    setInterval(() => {
        const now = Date.now();
        const cutoff = now - 15 * 60 * 1000;
        for (const [id, s] of chatState.entries()) {
            if ((s.lastActionAt || 0) < cutoff) chatState.delete(id);
        }
        for (const [tgKey, entry] of _vipDisplayCache.entries()) {
            if (!entry || now - entry.ts >= 30000) _vipDisplayCache.delete(tgKey);
        }
        for (const [extKey, entry] of _ownKeyStatusCache.entries()) {
            if (!entry || now - entry.ts >= OWN_KEY_STATUS_TTL_MS) _ownKeyStatusCache.delete(extKey);
        }
    }, 5 * 60 * 1000).unref?.();

    // Cache bot info â€” trÃ¡nh gá»i API má»—i láº§n báº¥m REFERRAL
    let _botInfo = null;
    const getBotInfo = () => {
        _botInfo ??= bot.telegram.getMe().catch((err) => {
            _botInfo = null;
            throw err;
        });
        return _botInfo;
    };
    /*
    chatState = {
      chatId: {
        lastMenuId: number,      // ID menu cuá»‘i cÃ¹ng
        tempMessages: number[],  // CÃ¡c tin nháº¯n táº¡m
        paymentMessages: Map,    // QR/order/deposit messages to clean up
        actionAt: Map,           // key action -> thoi diem bam cuoi (isSpam)
        lastActionAt: number     // Thá»i Ä‘iá»ƒm action cuá»‘i
      }
    }
    */

    // Get or create chat state for user
    const getState = (chatId) => {
        const stateKey = String(chatId);
        if (!chatState.has(stateKey)) {
            chatState.set(stateKey, {
                lastMenuId: null,
                tempMessages: [],
                paymentMessages: new Map(),
                lastActionAt: 0,
                actionAt: new Map(),
            });
        }
        const state = chatState.get(stateKey);
        if (!Array.isArray(state.tempMessages)) state.tempMessages = [];
        if (!(state.paymentMessages instanceof Map)) state.paymentMessages = new Map();
        if (!(state.actionAt instanceof Map)) state.actionAt = new Map();
        return state;
    };

    // Rate limit check - chống spam bấm nút.
    // `key` tách mốc theo từng loại action: debounce nút [Kiểm tra] 15s (M2) không
    // được khoá lây các nút khác, và hai đơn khác nhau phải độc lập với nhau.
    // Mốc nằm trong chatState nên được dọn chung với state, không rò bộ nhớ.
    const isSpam = (chatId, delay = 800, key = "default") => {
        const state = getState(chatId);
        const now = Date.now();
        const last = state.actionAt.get(key) || 0;
        state.lastActionAt = now; // mốc cho bộ dọn state định kỳ
        if (now - last < delay) return true;
        state.actionAt.set(key, now);
        return false;
    };

    // Khoảng nghỉ giữa hai lần bấm [Kiểm tra] USDT trên cùng một đơn (M2).
    // Blockchain cần vài chục giây để confirm, bấm dày hơn cũng không ra kết quả mới.
    const CRYPTO_CHECK_DEBOUNCE_MS = Math.max(0, Number(process.env.CRYPTO_CHECK_DEBOUNCE_MS || 15000));

    // Safe delete message (khÃ´ng throw error)
    const safeDelete = async (ctx, messageId = null) => {
        try {
            if (messageId) {
                await ctx.telegram.deleteMessage(ctx.chat.id, messageId);
            } else if (ctx.callbackQuery?.message?.message_id) {
                await ctx.deleteMessage();
            }
        } catch (e) {
            // Ignore - message already deleted or too old
        }
    };

    const safeDeleteByChat = async (chatId, messageId) => {
        if (!chatId || !messageId) return false;
        try {
            await bot.telegram.deleteMessage(chatId, messageId);
            return true;
        } catch {
            return false;
        }
    };

    const rememberPaymentMessage = (ctx, paymentKey, message) => {
        const messageId = message?.message_id;
        if (!paymentKey || !messageId) return message;
        const state = getState(ctx.chat.id);
        if (!state.paymentMessages.has(paymentKey)) {
            state.paymentMessages.set(paymentKey, new Set());
        }
        state.paymentMessages.get(paymentKey).add(messageId);
        return message;
    };

    const isPaymentMessageActive = (chatId, paymentKey) => {
        return getState(chatId).paymentMessages.has(paymentKey);
    };

    const collectPaymentMessageIds = (chatId, paymentKey = null) => {
        const state = getState(chatId);
        const keys = paymentKey ? [paymentKey] : [...state.paymentMessages.keys()];
        const toDelete = [];

        for (const key of keys) {
            const ids = state.paymentMessages.get(key);
            if (!ids) continue;
            for (const id of ids) {
                toDelete.push(id);
                if (state.lastMenuId === id) state.lastMenuId = null;
            }
            state.paymentMessages.delete(key);
        }

        if (!paymentKey || paymentKey.startsWith("deposit:")) {
            if (state.cryptoDepositCheckMsg?.messageId) {
                toDelete.push(state.cryptoDepositCheckMsg.messageId);
            }
            state.cryptoDepositCheckMsg = null;
            if (state.bankDepositCheckMsg?.messageId) {
                toDelete.push(state.bankDepositCheckMsg.messageId);
            }
            state.bankDepositCheckMsg = null;
        }
        if (!paymentKey || paymentKey.startsWith("order:")) {
            if (state.cryptoOrderCheckMsg?.messageId) {
                toDelete.push(state.cryptoOrderCheckMsg.messageId);
            }
            state.cryptoOrderCheckMsg = null;
            if (state.bankCheckMsg?.messageId) {
                toDelete.push(state.bankCheckMsg.messageId);
            }
            state.bankCheckMsg = null;
        }

        return toDelete;
    };

    const clearPaymentMessages = async (chatId, paymentKey = null) => {
        const ids = collectPaymentMessageIds(chatId, paymentKey);
        return safeDeleteBatch(bot.telegram, chatId, ids);
    };

    const deleteCurrentCallbackMessage = async (ctx) => {
        const messageId = ctx.callbackQuery?.message?.message_id;
        if (!messageId) return;
        await safeDelete(ctx, messageId);
        const state = getState(ctx.chat.id);
        if (state.lastMenuId === messageId) state.lastMenuId = null;
        for (const [key, ids] of state.paymentMessages.entries()) {
            ids.delete(messageId);
            if (ids.size === 0) state.paymentMessages.delete(key);
        }
    };

    bot.clearPaymentMessages = clearPaymentMessages;

    // Send MENU - tá»± Ä‘á»™ng xÃ³a menu cÅ© (QUAN TRá»ŒNG NHáº¤T)
    const sendMenu = async (ctx, text, options = {}, keepOldMenu = false) => {
        const chatId = ctx.chat.id;
        const state = getState(chatId);

        // Gui menu moi TRUOC de user thay phan hoi ngay; don tin cu chay nen.
        // Truoc day xoa tuan tu (await) 2-4 tin trc khi reply -> moi lan bam cho vai round-trip.
        const oldMenuId = (state.lastMenuId && !keepOldMenu) ? state.lastMenuId : null;
        const userMsgId = ctx.message?.message_id || null;

        const msg = await ctx.reply(text, { parse_mode: "Markdown", ...options });
        state.lastMenuId = msg.message_id;

        const staleIds = [
            ...state.tempMessages.splice(0),
            ...collectPaymentMessageIds(chatId),
            userMsgId,
            oldMenuId,
        ];
        safeDeleteBatch(ctx.telegram, chatId, staleIds).catch(() => {});

        return msg;
    };

    // Send TEMP message - tá»± Ä‘á»™ng xÃ³a sau TTL
    const sendTemp = async (ctx, text, options = {}, ttl = 30000) => {
        const chatId = ctx.chat.id;
        const state = getState(chatId);

        const msg = await ctx.reply(text, { parse_mode: "Markdown", ...options });
        state.tempMessages.push(msg.message_id);

        // Auto delete after TTL
        setTimeout(() => {
            safeDelete(ctx, msg.message_id);
            state.tempMessages = state.tempMessages.filter(id => id !== msg.message_id);
        }, ttl);

        return msg;
    };

    // Send IMPORTANT message - KHÃ”NG BAO GIá»œ XÃ“A (náº¡p/Ä‘Æ¡n thÃ nh cÃ´ng)
    const sendImportant = async (ctx, text, options = {}) => {
        return ctx.reply(text, { parse_mode: "Markdown", ...options });
    };

    // Clear all temp messages (khi quay vá» menu chÃ­nh)
    const clearTemp = async (ctx) => {
        const state = getState(ctx.chat.id);
        const ids = state.tempMessages.splice(0);
        await safeDeleteBatch(ctx.telegram, ctx.chat.id, ids);
    };

    const editMenu = async (ctx, text, options = {}) => {
        const msg = await safeEditOrReply(ctx, text, options);
        const messageId = msg?.message_id || ctx.callbackQuery?.message?.message_id;
        if (messageId) {
            getState(ctx.chat.id).lastMenuId = messageId;
        }
        return msg;
    };

    // Edit message smoothly (for callback queries).
    // Bỏ throttle 500ms — rate-limit thật nằm ở src/ratelimit.js (30 req/phút).
    // Throttle ở đây gây cảm giác delay khi user click nhanh.
    const smoothEdit = async (ctx, text, options = {}) => {
        try {
            await ctx.answerCbQuery();
            await ctx.editMessageText(text, { parse_mode: "Markdown", ...options });
        } catch (e) {
            if (e.message?.includes("message is not modified")) {
                // Message is identical, ignore
                return;
            }
            if (e.message?.includes("there is no text in the message")) {
                // Original message was photo/document, delete and send new text message
                try {
                    await safeDelete(ctx);
                    await ctx.reply(text, { parse_mode: "Markdown", ...options });
                } catch (fallbackErr) {
                    console.log("smoothEdit fallback error:", fallbackErr.message);
                }
            } else {
                console.log("smoothEdit error:", e.message);
            }
        }
    };

    // ============================================
    // END CHAT STATE MANAGEMENT
    // ============================================

    // ── Đo tốc độ xử lý (bật bằng PERF_LOG=true) ──────────────────────────────
    // Log mili-giây từ lúc nhận update tới lúc handler xong. Chỉ log khi vượt ngưỡng
    // PERF_LOG_MS (mặc định 500ms) để không spam. Đặt ĐẦU TIÊN để bao cả session store.
    const PERF_LOG = String(process.env.PERF_LOG || "").toLowerCase() === "true";
    const PERF_LOG_MS = Number(process.env.PERF_LOG_MS) || 500;
    // PERF_LOG_CALLS=true → in kèm từng method Telegram và ms của nó
    const PERF_LOG_CALLS = String(process.env.PERF_LOG_CALLS || "").toLowerCase() === "true";
    const _perfStore = new AsyncLocalStorage();
    if (PERF_LOG) {
        // Tách thời gian gọi Telegram API ra khỏi tổng, để biết delay là do network
        // tới Telegram hay do code/DB. AsyncLocalStorage để 2 update chạy song song
        // không cộng lẫn số của nhau.
        //
        // PHẢI vá Telegram.prototype, KHÔNG phải bot.telegram: Telegraf 4.16
        // (telegraf.js:228) dựng MỘT instance Telegram MỚI cho MỖI update
        // (`new Telegram(token, this.telegram.options, webhookResponse)`), nên
        // ctx.telegram không phải bot.telegram. Vá instance chỉ bắt được các call
        // đi thẳng qua bot.telegram (vd getChatMember ở cổng nhóm) — mọi
        // ctx.reply/editMessageText đều lọt sổ, khiến log ghi tg=0ms/0call và đổ
        // toàn bộ thời gian mạng Telegram sang cột "other" (vốn để chỉ DB + code).
        const _origCallApi = Telegram.prototype.callApi;
        Telegram.prototype.callApi = async function (method, payload, opts) {
            const store = _perfStore.getStore();
            if (!store) return _origCallApi.call(this, method, payload, opts);
            const s = Date.now();
            try {
                return await _origCallApi.call(this, method, payload, opts);
            } finally {
                const d = Date.now() - s;
                store.tgMs += d;
                store.tgN += 1;
                store.calls.push(`${method}:${d}`);
            }
        };

        bot.use(async (ctx, next) => {
            const t0 = Date.now();
            const label = ctx.callbackQuery?.data
                ? `cb:${ctx.callbackQuery.data}`
                : ctx.message?.text
                    ? `msg:${String(ctx.message.text).slice(0, 40)}`
                    : ctx.updateType || "update";
            const store = { tgMs: 0, tgN: 0, calls: [] };
            try {
                await _perfStore.run(store, next);
            } finally {
                const ms = Date.now() - t0;
                if (ms >= PERF_LOG_MS) {
                    // tg = tổng thời gian NẰM TRONG các call Telegram (có thể chồng lấn
                    // nếu chạy song song). other = phần còn lại: DB + code.
                    const other = Math.max(0, ms - store.tgMs);
                    const detail = PERF_LOG_CALLS ? `  [${store.calls.join(" ")}]` : "";
                    console.warn(
                        `[PERF] ${ms}ms  tg=${store.tgMs}ms/${store.tgN}call  other=${other}ms  ${label}  (uid=${ctx.from?.id || "?"})${detail}`
                    );
                }
            }
        });
    }

    const REQUIRED_GROUP = process.env.REQUIRED_GROUP || process.env.ORDER_NOTIFY_CHANNEL || "";
    const REQUIRE_GROUP_JOIN = process.env.REQUIRE_GROUP_JOIN !== "false";
    const groupMemberCache = createGroupMemberCache();

    // Nhận push real-time từ Telegram khi user vào/rời nhóm/kênh bắt buộc —
    // đặt TRƯỚC session() và rateLimitMiddleware() để không tốn query Mongo hay đếm spam.
    bot.on("chat_member", (ctx) => {
        if (!REQUIRE_GROUP_JOIN || !REQUIRED_GROUP) return;
        const cm = ctx.chatMember || ctx.update?.chat_member;
        if (!cm || !matchesRequiredGroup(cm.chat, REQUIRED_GROUP)) return;
        const uid = cm.new_chat_member?.user?.id;
        if (!uid) return;
        groupMemberCache.set(uid, isChatMemberActiveStatus(cm.new_chat_member), { fromPush: true });
    });

    // Session middleware — persistent qua MongoDB. Session vẫn tồn tại sau restart.
    bot.use(session({
        defaultSession: () => ({ language: "vi", pendingOrder: null }),
        store: createMongoSessionStore(),
    }));

    // Rate limiting middleware
    bot.use(rateLimitMiddleware());

    // Admin ban enforcement — chặn tài khoản bị Admin khoá (isBanned === true), bỏ qua Admin IDs.
    const _adminIdSet = new Set(
        String(process.env.ADMIN_IDS || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    );
    bot.use(async (ctx, next) => {
        const uid = ctx.from?.id ? String(ctx.from.id) : "";
        if (!uid) return next();
        if (!_adminIdSet.has(uid)) {
            let cached = userCache.get(`user:${uid}`);
            if (!cached && prisma.user?.findUnique) {
                cached = await prisma.user.findUnique({ where: { telegramId: uid } }).catch(() => null);
                if (cached) userCache.set(`user:${uid}`, cached);
            }
            if (cached?.isBanned === true) {
                const blockedInfo = classifyTelegramInteraction(ctx);
                recordUserLog({
                    telegramId: uid,
                    category: "BOT",
                    action: "BLOCKED_ATTEMPT",
                    level: "WARN",
                    summary: `Tài khoản đang bị khóa cố thao tác: ${blockedInfo.summary}`,
                    payload: blockedInfo.payload,
                });
                if (ctx.callbackQuery) {
                    await ctx.answerCbQuery("⛔ Tài khoản của bạn đã bị khóa bởi quản trị viên.", { show_alert: true }).catch(() => {});
                } else if (ctx.message) {
                    await ctx.reply("⛔ Tài khoản của bạn đã bị khóa bởi quản trị viên.").catch(() => {});
                }
                return;
            }
        }
        const logT0 = Date.now();
        const interaction = classifyTelegramInteraction(ctx);
        try {
            return await next();
        } finally {
            if (!ctx.from?.is_bot) {
                const elapsed = Date.now() - logT0;
                recordUserLog({
                    telegramId: uid,
                    category: "BOT",
                    action: interaction.action,
                    level: elapsed >= 3500 ? "WARN" : "INFO",
                    summary: interaction.summary,
                    payload: interaction.payload,
                    durationMs: elapsed,
                });
            }
        }
    });

    // Helper to get user language
    const getLang = (ctx) => ctx.session?.language || "vi";

    const USER_UI = {
        vi: {
            genericError: "Có lỗi xảy ra, vui lòng thử lại hoặc liên hệ hỗ trợ.",
            depositTitle: "Nạp tiền vào ví",
            amount: "Số tiền",
            transferContent: "Nội dung CK",
            bank: "Ngân hàng",
            bankAccount: "STK",
            bankOwner: "Chủ TK",
            depositNote: (minutes) => `Chuyển đúng số tiền và đúng nội dung. Hết hạn sau <b>${minutes} phút</b>.`,
            openQr: "Mở QR để quét",
            checkBank: "Tôi đã chuyển, kiểm tra",
            backWallet: "Quay lại ví",
            cancel: "Hủy",
            menu: "Menu",
            products: "Danh mục",
            buy: "Mua hàng",
            viewWallet: "Xem ví",
            viewOrder: "Xem đơn hàng",
            noProductsAlert: "Gói này hiện không khả dụng. Vui lòng chọn gói khác.",
            newPackages: "Gói mới",
            noNewPackages: "Hiện chưa có gói nào đang mở bán.",
            quickMenuReady: (name) => `Chào <b>${escapeHtml(name || "bạn")}</b>. Menu nhanh đã sẵn sàng ở bàn phím bên dưới.`,
            productUnavailable: "Sản phẩm không khả dụng.",
            notEnoughStock: (stock) => `Không đủ hàng. Hiện chỉ còn ${stock} sản phẩm.`,
            orderNotFound: "Không tìm thấy đơn hàng.",
            noOrderPermission: "Bạn không có quyền xem đơn hàng này.",
            noCancelPermission: "Bạn không có quyền hủy đơn hàng này.",
            noCancelPermissionShort: "Bạn không có quyền hủy đơn này.",
            cannotCancelDelivered: "Không thể hủy đơn hàng đã giao.",
            orderCanceledAlready: "Đơn hàng đã bị hủy trước đó.",
            orderCanceled: "Đơn hàng đã bị hủy.",
            cannotCancelChanged: "Không thể hủy đơn hàng (trạng thái đã thay đổi).",
            deliveredWhileCancel: "Đơn hàng đã được giao trong lúc bạn hủy. Không thể hoàn tiền.",
            cancelNowError: "Không thể hủy đơn hàng lúc này. Vui lòng liên hệ admin.",
            cancelConfirmTitle: "Xác nhận hủy đơn",
            orderCode: "Mã đơn",
            product: "Sản phẩm",
            refundToWallet: "Số tiền sẽ được hoàn lại vào ví của bạn.",
            cancelConfirmQuestion: "Bạn có chắc chắn muốn hủy đơn hàng này?",
            confirmCancel: "Xác nhận hủy",
            backOrder: "Quay lại đơn",
            refundFailed: (error) => `Hoàn tiền thất bại: ${escapeHtml(error || "lỗi không xác định")}.\nVui lòng liên hệ admin.`,
            canceledTitle: "Đã hủy đơn hàng",
            refunded: "Đã hoàn",
            newBalance: "Số dư mới",
            orderList: "Đơn hàng",
            customDepositTitle: "Nạp tiền tùy chỉnh",
            enterDepositAmount: "Nhập số tiền muốn nạp.",
            minDeposit: "Tối thiểu: <b>10.000đ</b>",
            depositExample: "Ví dụ: <code>50000</code>",
            txHistoryTitle: "Lịch sử giao dịch",
            noTransactions: "Chưa có giao dịch nào.",
            success: "Thành công",
            pending: "Đang chờ",
            failed: "Thất bại",
            balance: "Số dư",
            invalidDepositAmount: "Số tiền không hợp lệ. Tối thiểu 10.000đ. Vui lòng nhập lại:",
            maxDepositAmount: (max) => `Số tiền vượt mức tối đa ${max.toLocaleString("vi-VN")}đ mỗi lần nạp. Vui lòng nhập lại:`,
            checking: "Đang kiểm tra...",
            checkingBank: "Đang kiểm tra giao dịch...",
            creatingPayment: "⏳ Đang tạo mã thanh toán...",
            sessionExpired: "Phiên thanh toán đã hết hạn. Vui lòng đặt lại.",
            processingOrder: "⏳ Đơn hàng đang được xử lý, vui lòng chờ.",
            paymentCreateErrorTitle: "Lỗi tạo thanh toán",
            cancelOrder: "Hủy đơn",
            paidCheckAgain: "Tôi đã chuyển, kiểm tra",
            alreadyProcessed: "Giao dịch đã được xử lý",
            currentBalance: "Số dư hiện tại",
            depositSuccessTitle: "Nạp tiền thành công!",
            depositSuccessAmount: "Số tiền",
            txNotFoundTitle: "Chưa tìm thấy giao dịch",
            bankWait: "Nếu vừa chuyển khoản, hãy chờ 15-30 giây rồi bấm kiểm tra lại.",
            bankOrderWait: "Nếu vừa chuyển khoản, hãy chờ 30-60 giây rồi bấm kiểm tra lại.",
            cannotCheckTitle: "Không kiểm tra được lúc này",
            tryLater: "Vui lòng thử lại sau ít phút.",
            bankSlow: "Máy chủ ngân hàng phản hồi chậm. Vui lòng thử lại.",
            paymentReceivedTitle: "Đã nhận thanh toán",
            deliveringWait: "Bot đang giao hàng. Nếu Telegram gửi file chậm, vui lòng chờ thêm ít phút.",
            cannotCancelThisOrder: "Không thể hủy đơn này.",
            insufficientBalance: "Số dư không đủ. Vui lòng nạp thêm.",
            depositWallet: "Nạp ví",
            checkoutCanceled: "Đã hủy thao tác thanh toán.",
            processingPayment: "⏳ Đang xử lý thanh toán...",
            loadingQr: "⏳ Đang tải QR...",
            bankDepositTitle: "Nạp ví bằng QR ngân hàng",
            chooseBankDepositAmount: "Chọn số tiền VNĐ muốn chuyển. Bot sẽ hiển thị USD tương đương để bạn dễ hình dung.",
            exactBankAmount: "Cần chuyển ngân hàng",
            usdEquivalent: "Quy đổi",
            walletUsdOnly: "Sản phẩm giá USD cần nạp ví trước rồi thanh toán bằng số dư.",
            productUnavailableLong: "Sản phẩm không tồn tại hoặc đã ngừng bán.",
            quantityPrompt: (range) => `${iconOf("BUY_QUANTITY")} Vui lòng nhập số lượng muốn mua${range}:`,
            chooseProductToChangeQuantity: "Bấm vào sản phẩm để chọn lại số lượng.",
            preparingOrder: "Đang chuẩn bị đơn hàng...",
            price: "Giá",
            each: "cái",
            stockLeft: (count) => `kho còn ${count}`,
            enterQuantityTitle: "Nhập số lượng",
            enterQuantity: "Nhập số lượng muốn mua",
            quantityExample: "Gửi số lượng bạn muốn mua, ví dụ: <code>15</code>",
            invalidQuantity: "Số lượng không hợp lệ.\n\nVui lòng nhập số nguyên dương, ví dụ: 5, 10, 15.",
            quantityTooLarge: "Số lượng quá lớn.\n\nVui lòng nhập số nhỏ hơn 1000.",
            backProduct: "Quay lại gói",
            stockShortageDetail: (stock, wanted) => `Không đủ hàng.\n\nCòn: ${stock}\nBạn muốn: ${wanted}`,
            menuHidden: "Đã ẩn menu. Gõ /start hoặc /menu để mở lại.",
            giftcodeTitle: "Nhập giftcode",
            giftcodePrompt: "Gửi mã giftcode của bạn để nhận API key token miễn phí.\n/cancel để thoát.",
            giftcodeExample: "Ví dụ: <code>WELCOME2</code>",
            giftcodeHint: "Mã không phân biệt chữ hoa/thường.",
            giftcodeSuccessTitle: "Đổi giftcode thành công!",
            giftcodeAmount: "Được cộng",
            giftcodeInvalid: "Mã giftcode không tồn tại. Kiểm tra lại và gửi mã khác:",
            giftcodeInactive: "Mã này đã bị tắt.",
            giftcodeExpired: "Mã này đã hết hạn.",
            giftcodeUsedUp: "Mã này đã hết lượt sử dụng.",
            giftcodeAlreadyUsed: "Bạn đã dùng mã này rồi.",
            giftcodeVipRequired: (level) => `Mã này chỉ dành cho thành viên VIP${level > 1 ? ` cấp ${level}` : ""}+.`,
            giftcodeFailed: "Không cộng được tiền vào ví lúc này. Mã của bạn chưa bị dùng, vui lòng thử lại sau.",
            giftcodeKeyFailed: "Không tạo được API key lúc này. Mã của bạn CHƯA bị dùng, vui lòng thử lại sau ít phút.",
            giftcodeCanceled: "Đã thoát nhập giftcode.",
            apikeyBuyTitle: "Tạo API key",
            // `total` vì luồng dài thêm một bước khi shop mở nhiều server.
            apikeyStepLabel: (n, total = 3) => `Bước ${n}/${total}`,
            apikeyServerTitle: "Chọn server",
            apikeyServerPrompt: `📖 <b>Server</b> = nhóm model mà key của bạn được phép chạy qua.

👉 Mỗi server khác nhau về tốc độ, độ ổn định và giá. Key đã tạo <b>không đổi được server</b> — cần server khác thì tạo key mới.
✏️ Bấm một server bên dưới để xem gói token và giá của server đó.`,
            apikeyServerLabel: "Server",
            apikeyBuyIntro: (perM) => `📖 <b>Token</b> = đơn vị đo lượng chữ Claude xử lý. 1M token ≈ 750K từ ≈ 250 câu hỏi code trung bình.

👉 <b>Gợi ý chọn số token:</b>
• <b>100M</b> — Cá nhân dùng vài ngày, chat/code nhẹ.
• <b>200M</b> — Cá nhân dùng cả tuần, IDE AI thường xuyên.
• <b>400M</b> — Dev fulltime, code hàng ngày.
• <b>600–800M</b> — Team nhỏ, dự án lớn, chạy nhiều agent.
• <b>1000M+</b> — Bot/agent 24/7, workflow công nghiệp.

💡 Giá token: <b>$${perM}</b> / 1 triệu. RPM cao và thời hạn dài tính thêm phí — giá cuối hiện ở màn xác nhận.
✏️ Bấm gói sẵn bên dưới, hoặc "Tự chọn số token" để nhập số bất kỳ (tối thiểu 1M).`,
            apikeyBuyBalance: "Số dư ví",
            apikeyCustomTitle: "Tự chọn số token",
            apikeyCustomPrompt: "Nhập số token bạn muốn mua (tối thiểu 1.000.000, không giới hạn trên).",
            apikeyCustomExample: "Ví dụ: <code>3000000</code>, <code>3m</code> = 3M token, hoặc <code>3b</code> = 3 tỉ token.",
            apikeyConfirmTitle: "Xác nhận tạo API key",
            apikeyTokens: "Số token",
            apikeyPrice: "Giá",
            apikeyPriceFormula: (b, { daysText }) => `🧮 <b>Cách tính giá</b>
<code>giá = token × hệ số RPM × hệ số ngày</code>
• Token: ${formatTokens(b.tokensM * 1_000_000)} × $${b.perM}/1 triệu = <b>$${formatUsdPrecise(b.base)}</b>
• RPM ${b.rpm}: ${b.rpm <= b.rpmIncluded
    ? `trong mức gồm sẵn ${b.rpmIncluded} → <b>×${formatMultiplier(b.rpmMult)}</b>`
    : `vượt ${b.rpm - b.rpmIncluded} so với ${b.rpmIncluded} gồm sẵn, +${b.rpmSurchargePct}% mỗi ${b.rpmIncluded} → <b>×${formatMultiplier(b.rpmMult)}</b>`}
• ${daysText}: ${b.validDays > 0
    ? (b.extraDays > 0
        ? `ngày đầu miễn phụ phí, +${b.daySurchargePct}% mỗi ngày từ ngày 2 (${b.extraDays} ngày) → <b>×${formatMultiplier(b.daysMult)}</b>`
        : `ngày đầu miễn phụ phí → <b>×${formatMultiplier(b.daysMult)}</b>`)
    : `key vĩnh viễn → <b>×${formatMultiplier(b.daysMult)}</b>`}
• Tổng: $${formatUsdPrecise(b.base)} × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.daysMult)} → làm tròn lên = <b>$${b.total.toFixed(2)}</b>`,
            apikeyRenewPriceFormula: (b) => b.mode === "tokens"
                ? `🧮 <b>Cách tính giá</b>
<code>giá = token nạp thêm × hệ số RPM × hệ số thời hạn còn lại</code>
• Token nạp thêm: ${formatTokens(b.addTokens)} × $${b.perM}/1 triệu = <b>$${formatUsdPrecise(b.base)}</b>
• RPM ${b.rpm}: ${b.rpm <= b.rpmIncluded
    ? `trong mức gồm sẵn ${b.rpmIncluded} → <b>×${formatMultiplier(b.rpmMult)}</b>`
    : `vượt ${b.rpm - b.rpmIncluded} so với ${b.rpmIncluded} gồm sẵn, +${b.rpmSurchargePct}% mỗi ${b.rpmIncluded} → <b>×${formatMultiplier(b.rpmMult)}</b>`}
• Thời hạn: ${b.noExpiry
    ? `key không hết hạn → <b>×${formatMultiplier(b.timeMult)}</b>`
    : b.timeDays > 1
        ? `key còn ${b.timeDays} ngày: ngày đầu miễn phụ phí, +${b.daySurchargePct}% mỗi ngày từ ngày 2 → <b>×${formatMultiplier(b.timeMult)}</b>`
        : `key còn ≤ 1 ngày: không phụ phí → <b>×${formatMultiplier(b.timeMult)}</b>`}
• Tổng: $${formatUsdPrecise(b.base)} × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.timeMult)} → làm tròn lên = <b>$${b.total.toFixed(2)}</b>`
                : b.mode === "both"
                    ? `🧮 <b>Cách tính giá</b>
<code>giá = nạp token + gia hạn ngày</code>
• Nạp thêm token: ${formatTokens(b.addTokens)} × $${b.perM}/1 triệu × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.timeMult)} (thời hạn) → <b>$${formatUsdPrecise(b.tokenTotal)}</b>
• Giữ ${b.dayBasisRemaining ? "phần token còn lại" : "key hiện tại"} ${formatTokens(b.keyTokens)} thêm ${b.addDays} ngày: phụ phí <b>${b.extraPct}%</b> → <b>$${formatUsdPrecise(b.dayTotal)}</b>
• Tổng: $${formatUsdPrecise(b.tokenTotal)} + $${formatUsdPrecise(b.dayTotal)} → làm tròn lên = <b>$${b.total.toFixed(2)}</b>`
                : `🧮 <b>Cách tính giá</b>
<code>giá = giá gốc của key × phụ phí số ngày</code>
• ${b.dayBasisRemaining ? "Token còn lại" : "Key đang có"} ${formatTokens(b.keyTokens)} × ${b.perM}/1 triệu × ${formatMultiplier(b.rpmMult)} (RPM ${b.rpm}) = <b>$${formatUsdPrecise(b.baseWithRpm)}</b>
• Thêm ${b.addDays} ngày: +${b.daySurchargePct}% mỗi ngày → phụ phí <b>${b.extraPct}%</b>
• Tổng: $${formatUsdPrecise(b.baseWithRpm)} × ${b.extraPct}% → làm tròn lên = <b>$${b.total.toFixed(2)}</b>
<i>Bạn chỉ trả phần thời hạn — số token đã mua vẫn giữ nguyên.</i>`,
            apikeyPayWallet: (price) => `Trừ ví — ${price}`,
            // Ngân hàng/USDT KHÔNG cần số dư ví — hai nút này hiện cả khi ví thiếu tiền.
            apikeyPayQr: (price) => `QR ngân hàng — ${price}`,
            apikeyPayCrypto: (net, price) => `USDT ${net} — ${price}`,
            apikeyPayPickTitle: "Chọn cách thanh toán",
            apikeyTopupNeeded: (missing) => `Nạp ví (còn thiếu ${missing})`,
            apikeyInvalidAmount: "Số token không hợp lệ. Nhập một số, ví dụ 3000000, 3m hoặc 3b:",
            apikeyMinAmount: (min) => `Tối thiểu ${min.toLocaleString("vi-VN")} token. Nhập lại:`,
            apikeyMaxAmount: (max) => `Tối đa ${max.toLocaleString("vi-VN")} token. Nhập lại:`,
            apikeyNotConfigured: "Tính năng API key chưa được cấu hình. Vui lòng liên hệ admin.",
            // Khác apikeyNotConfigured: shop cấu hình xong xuôi, chỉ là không còn
            // server nào đang mở bán. Nói "chưa cấu hình" ở đây là báo sai lý do.
            apikeyClosed: "Hiện chưa có server nào đang mở bán. Vui lòng quay lại sau hoặc liên hệ admin.",
            apikeyRenewTitle: "Gia hạn API key",
            apikeyRenewConfirmTitle: "Xác nhận gia hạn",
            apikeyRenewPrompt: "Chọn gói nạp thêm token hoặc gia hạn ngày. Key giữ nguyên — bạn không phải sửa gì trong ứng dụng.",
            apikeyRenewNothing: "Key này không gia hạn được (quota hoặc thời hạn đang là vô hạn).",
            apikeyRenewAddRpm: "Nâng RPM",
            apikeyRenewBundleLabel: "Hồi sinh",
            apikeyRenewExpiredHint: "Key đã hết hạn nên chưa thể chỉ nạp token — hãy gia hạn ngày hoặc chọn gói Hồi sinh (token + ngày) bên trên.",
            apikeyRenewCustomTokensPrompt: (max) => `Nhập số token muốn nạp thêm (ví dụ <code>150m</code> hoặc <code>2b</code>, tối đa ${max.toLocaleString("vi-VN")}).`,
            apikeyRenewCustomDaysPrompt: (max) => `Nhập số ngày muốn gia hạn thêm (1–${max}).`,
            apikeyRenewCustomRpmPrompt: (cur, max) => `Nhập RPM mới (phải cao hơn hiện tại ${cur || "—"}, tối đa ${max.toLocaleString("vi-VN")}).`,
            apikeyRenewRpmNotHigher: (cur) => `RPM mới phải cao hơn RPM hiện tại (${cur}). Nhập lại:`,
            apikeyRenewDaysMin: "Số ngày gia hạn tối thiểu là 1. Nhập lại:",
            apikeyRenewBlockedReason: (code) => ({
                disabled: "Key này đã bị tắt/thu hồi nên không thể gia hạn — gia hạn không bật lại key. Vui lòng liên hệ hỗ trợ.",
                locked: "Key này đang bị khoá nên không thể gia hạn. Vui lòng liên hệ hỗ trợ.",
                rpm_not_higher: "RPM mới phải cao hơn RPM hiện tại của key.",
                rpm_over_max: "RPM vượt mức tối đa cho phép.",
                rpm_unlimited: "Key quota vô hạn không nâng RPM được.",
                tokens_over_max: "Số token vượt mức tối đa mỗi lần nạp.",
                exhausted_days_only: "Key đã dùng hết token nên không thể chỉ gia hạn ngày — hãy nạp thêm token trước (hoặc chọn gói Hồi sinh).",
                expired_no_days: "Key đã hết hạn nên không thể chỉ nạp token / nâng RPM — hãy gia hạn ngày trước (hoặc chọn gói Hồi sinh).",
                nothing: "Chưa chọn nội dung gia hạn.",
                no_price: "Lựa chọn này không có gì để tính phí (ví dụ key không còn token để nâng RPM).",
            }[code] || "Không thể gia hạn lựa chọn này."),
            apikeyRenewRpmFormula: (b) => `🧮 <b>Cách tính giá</b>
<code>giá = token còn lại × chênh hệ số RPM × hệ số thời hạn (+ phần nạp token / gia hạn ngày nếu có)</code>
• Token còn lại: ${formatTokens(b.remainingTokens)} × ${b.perM}/1 triệu = <b>${formatUsdPrecise((b.remainingTokens / 1_000_000) * b.perM)}</b>
• RPM ${b.rpmFrom || "—"} → ${b.rpmTo}: hệ số <b>×${formatMultiplier(b.rpmFromMult)} → ×${formatMultiplier(b.rpmMult)}</b> (chỉ trả phần chênh)
• Thời hạn: ${b.noExpiry
    ? `key không hết hạn → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`
    : b.timeDays > 1
        ? `key còn ${b.timeDays} ngày: ngày đầu miễn phụ phí, +${b.daySurchargePct}% mỗi ngày từ ngày 2 → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`
        : `key còn ≤ 1 ngày: không phụ phí → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`}
• Nâng RPM: <b>${formatUsdPrecise(b.rpmUpgradeTotal)}</b>${b.addTokens > 0 ? `
• Nạp thêm ${formatTokens(b.addTokens)} (theo RPM mới): <b>${formatUsdPrecise(b.tokenTotal)}</b>` : ""}${b.addDays > 0 ? `
• Gia hạn thêm ${b.addDays} ngày: <b>${formatUsdPrecise(b.dayTotal)}</b>` : ""}
• Tổng → làm tròn lên = <b>${b.total.toFixed(2)}</b>
<i>Chỉ tính trên token chưa dùng — token đã dùng không bị tính lại.</i>`,
            apikeyRenewExhaustedHint: "Key đã dùng hết token nên chưa thể gia hạn ngày — hãy nạp thêm token trước. Gia hạn ngày chỉ có ích khi key còn token để dùng.",
            apikeyRenewUnavailable: "Không đọc được key này bên nhà cung cấp. Có thể key đã bị xoá.",
            apikeyRenewAddTokens: "Nạp thêm",
            apikeyRenewAddDays: "Gia hạn thêm",
            apikeyUsed: "đã dùng",
            apikeyUnlimited: "không giới hạn",
            apikeyCreateFailed: "Không tạo được API key. Nếu đã bị trừ tiền, số dư đã được hoàn lại.",
            apikeyProcessing: "Đang tạo key, vui lòng đợi...",
            apikeyBusy: "Đang xử lý giao dịch trước đó, vui lòng đợi.",
            apikeyChooseAgain: "Chọn lại",
            apikeyRpmTitle: "Chọn RPM",
            apikeyRpmPrompt: (tokens, min, max, fee) => `📖 <b>RPM (Requests Per Minute)</b> = số lệnh gửi cho Claude mỗi phút.

👉 <b>Tư vấn chọn RPM phù hợp:</b>
• <b>200 RPM</b> — Cá nhân chat/code thường, hỏi đáp đơn lẻ (≤3 lệnh/giây). Đủ cho 90% người dùng.
• <b>500 RPM</b> — Lập trình viên, build app nhỏ, dùng IDE AI thường xuyên.
• <b>1000 RPM</b> — Auto/bot, agentic IDE (Cursor, Cline, Roo Code), nhiều tab cùng lúc.
• <b>2000 RPM</b> — Workflow nặng, multi-agent, scrape AI số lượng lớn.
• <b>3000 RPM</b> — Power user, team, chạy parallel agents quy mô doanh nghiệp.

💡 RPM cao hơn = trả lời nhanh, ít nghẽn khi chạy nhiều prompt nặng. Không chắc thì chọn mốc thấp — cần hơn thì mua thêm key mới với RPM cao hơn.
💵 <b>Ảnh hưởng giá:</b> giá đã gồm sẵn <b>${fee.included}</b> RPM. Mỗi <b>${fee.included}</b> RPM vượt mức cộng thêm <b>${fee.pct}%</b> giá token.
✏️ Hoặc nhập số trong khoảng ${min.toLocaleString("vi-VN")}–${max.toLocaleString("vi-VN")}.

🧩 Đang chọn: <b>${tokens}</b> token`,
            apikeyRpmCustomTitle: "Tự nhập RPM",
            apikeyRpmCustomPrompt: (min, max) => `Nhập RPM bạn muốn (từ ${min.toLocaleString("vi-VN")} đến ${max.toLocaleString("vi-VN")}).`,
            apikeyRpmCustomExample: "Ví dụ: <code>500</code>",
            apikeyInvalidRpm: "RPM không hợp lệ. Nhập một số nguyên, ví dụ 500:",
            apikeyMinRpm: (min) => `RPM tối thiểu ${min.toLocaleString("vi-VN")}. Nhập lại:`,
            apikeyMaxRpm: (max) => `RPM tối đa ${max.toLocaleString("vi-VN")}. Nhập lại:`,
            apikeyDaysTitle: "Chọn số ngày hiệu lực",
            apikeyDaysPrompt: (tokens, rpm, min, max, fee) => `📖 Key sẽ hết hạn theo <b>thời gian</b> HOẶC <b>token</b>, cái nào đến trước.

👉 <b>Gợi ý chọn thời hạn:</b>
• <b>1 ngày</b> — Test rất nhanh, dùng trong ngày.
• <b>3 ngày</b> — Test kỹ, dự án ngắn.
• <b>7 ngày</b> — Cân bằng nhất cho hầu hết user.
• <b>10–14 ngày</b> — Dự án 1–2 tuần, dùng thoải mái.
• <b>30 ngày</b> — Dùng cả tháng, giá tốt nhất tính theo ngày.

💡 Thời hạn dài hơn tính thêm phí. Chọn <b>"Không hết hạn"</b> thì key chỉ hết khi dùng cạn token.
💵 <b>Ảnh hưởng giá:</b> <b>ngày đầu tiên không phụ phí</b>, từ <b>ngày thứ 2</b> mỗi ngày cộng thêm <b>${fee.pct}%</b> giá token; chọn "Không hết hạn" thì nhân <b>×${fee.noExpiryMult}</b>.
✏️ Hoặc nhập số trong khoảng ${min}–${max}, hoặc 0 = không hết hạn.

🧩 Đang chọn: <b>${tokens}</b> token · RPM <b>${rpm}</b>`,
            apikeyDaysCustomTitle: "Tự nhập số ngày",
            apikeyDaysCustomPrompt: (min, max) => `Nhập số ngày (từ ${min} đến ${max}). Gõ <code>0</code> nghĩa là không hết hạn.`,
            apikeyDaysCustomExample: "Ví dụ: <code>45</code> hoặc <code>0</code>",
            apikeyInvalidDays: "Số ngày không hợp lệ. Nhập một số nguyên, ví dụ 30 (hoặc 0 = không hết hạn):",
            apikeyMinDays: (min) => `Tối thiểu ${min} ngày (hoặc 0 = không hết hạn). Nhập lại:`,
            apikeyMaxDays: (max) => `Tối đa ${max} ngày. Nhập lại:`,
            apikeyDaysLabel: "ngày",
            apikeyDaysUnlimited: "Không hết hạn",
            apikeyValidDays: "Hiệu lực",
            apikeyTpmCustomTitle: "Tự nhập TPM",
            apikeyTpmCustomPrompt: (min, max) => `Nhập TPM bạn muốn (từ ${min.toLocaleString("vi-VN")} đến ${max.toLocaleString("vi-VN")}). Gõ <code>0</code> nghĩa là theo mặc định của nhóm.`,
            apikeyTpmCustomExample: "Ví dụ: <code>60000</code>, <code>150k</code> hoặc <code>0</code>",
            apikeyInvalidTpm: "TPM không hợp lệ. Nhập một số nguyên, ví dụ 60000 (hoặc 0 = mặc định nhóm):",
            apikeyMinTpm: (min) => `TPM tối thiểu ${min.toLocaleString("vi-VN")}. Nhập lại:`,
            apikeyMaxTpm: (max) => `TPM tối đa ${max.toLocaleString("vi-VN")}. Nhập lại:`,
        },
        en: {
            genericError: "Something went wrong. Please try again or contact support.",
            depositTitle: "Top up wallet",
            amount: "Amount",
            transferContent: "Transfer note",
            bank: "Bank",
            bankAccount: "Account no.",
            bankOwner: "Account name",
            depositNote: (minutes) => `Send the exact amount and note. Expires in <b>${minutes} minutes</b>.`,
            openQr: "Open QR to scan",
            checkBank: "I have paid, check",
            backWallet: "Back to wallet",
            cancel: "Cancel",
            menu: "Menu",
            products: "Categories",
            buy: "Buy",
            viewWallet: "View wallet",
            viewOrder: "View order",
            noProductsAlert: "This package is not available. Please choose another one.",
            newPackages: "New packages",
            noNewPackages: "No packages are on sale right now.",
            quickMenuReady: (name) => `Hi <b>${escapeHtml(name || "there")}</b>. Your quick menu is ready below.`,
            productUnavailable: "Product is not available.",
            notEnoughStock: (stock) => `Not enough stock. Only ${stock} item(s) left.`,
            orderNotFound: "Order not found.",
            noOrderPermission: "You do not have permission to view this order.",
            noCancelPermission: "You do not have permission to cancel this order.",
            noCancelPermissionShort: "You do not have permission to cancel this order.",
            cannotCancelDelivered: "Delivered orders cannot be canceled.",
            orderCanceledAlready: "This order was already canceled.",
            orderCanceled: "Order has been canceled.",
            cannotCancelChanged: "Cannot cancel this order because its status changed.",
            deliveredWhileCancel: "The order was delivered while you were canceling. Refund is not possible.",
            cancelNowError: "Cannot cancel this order right now. Please contact support.",
            cancelConfirmTitle: "Confirm cancellation",
            orderCode: "Order code",
            product: "Product",
            refundToWallet: "The amount will be refunded to your wallet.",
            cancelConfirmQuestion: "Are you sure you want to cancel this order?",
            confirmCancel: "Confirm cancellation",
            backOrder: "Back to order",
            refundFailed: (error) => `Refund failed: ${escapeHtml(error || "unknown error")}.\nPlease contact support.`,
            canceledTitle: "Order canceled",
            refunded: "Refunded",
            newBalance: "New balance",
            orderList: "Orders",
            customDepositTitle: "Custom top-up",
            enterDepositAmount: "Enter the amount you want to top up.",
            minDeposit: "Minimum: <b>10,000 VND</b>",
            depositExample: "Example: <code>50000</code>",
            txHistoryTitle: "Transaction history",
            noTransactions: "No transactions yet.",
            success: "Success",
            pending: "Pending",
            failed: "Failed",
            balance: "Balance",
            invalidDepositAmount: "Invalid amount. Minimum is 10,000 VND. Please enter again:",
            maxDepositAmount: (max) => `Amount exceeds the maximum ${max.toLocaleString("vi-VN")} VND per top-up. Please enter again:`,
            checking: "Checking...",
            checkingBank: "Checking transaction...",
            creatingPayment: "⏳ Creating payment QR...",
            sessionExpired: "Payment session expired. Please place the order again.",
            processingOrder: "⏳ Your order is being processed. Please wait.",
            paymentCreateErrorTitle: "Payment creation error",
            cancelOrder: "Cancel order",
            paidCheckAgain: "I have paid, check",
            alreadyProcessed: "Transaction already processed",
            currentBalance: "Current balance",
            depositSuccessTitle: "Top-up successful!",
            depositSuccessAmount: "Amount",
            txNotFoundTitle: "Transaction not found yet",
            bankWait: "If you just paid, wait 15-30 seconds and check again.",
            bankOrderWait: "If you just paid, wait 30-60 seconds and check again.",
            cannotCheckTitle: "Cannot check right now",
            tryLater: "Please try again in a few minutes.",
            bankSlow: "The bank server is responding slowly. Please try again.",
            paymentReceivedTitle: "Payment received",
            deliveringWait: "The bot is delivering your order. If Telegram sends files slowly, please wait a few minutes.",
            cannotCancelThisOrder: "This order cannot be canceled.",
            insufficientBalance: "Insufficient balance. Please top up your wallet.",
            depositWallet: "Top up wallet",
            checkoutCanceled: "Payment step canceled.",
            processingPayment: "⏳ Processing payment...",
            loadingQr: "⏳ Loading QR...",
            bankDepositTitle: "Top up wallet by bank QR",
            chooseBankDepositAmount: "Choose the VND amount to transfer. The bot will show the USD equivalent for clarity.",
            exactBankAmount: "Bank transfer amount",
            usdEquivalent: "Equivalent",
            walletUsdOnly: "USD-priced products must be paid from wallet balance. Please top up first.",
            productUnavailableLong: "Product does not exist or is no longer on sale.",
            quantityPrompt: (range) => `${iconOf("BUY_QUANTITY")} Enter the quantity you want to buy${range}:`,
            chooseProductToChangeQuantity: "Tap the product to choose quantity again.",
            preparingOrder: "Preparing your order...",
            price: "Price",
            each: "item",
            stockLeft: (count) => `${count} left in stock`,
            enterQuantityTitle: "Enter quantity",
            enterQuantity: "Enter the quantity you want to buy",
            quantityExample: "Send the quantity you want, for example: <code>15</code>",
            invalidQuantity: "Invalid quantity.\n\nPlease enter a positive whole number, for example: 5, 10, 15.",
            quantityTooLarge: "Quantity is too large.\n\nPlease enter a number below 1000.",
            backProduct: "Back to product",
            stockShortageDetail: (stock, wanted) => `Not enough stock.\n\nLeft: ${stock}\nYou want: ${wanted}`,
            menuHidden: "Menu hidden. Type /start or /menu to open it again.",
            giftcodeTitle: "Enter gift code",
            giftcodePrompt: "Send your gift code to get a free token API key.\n/cancel to abort.",
            giftcodeExample: "E.g. <code>WELCOME2</code>",
            giftcodeHint: "Codes are not case sensitive.",
            giftcodeSuccessTitle: "Giftcode redeemed!",
            giftcodeAmount: "Credited",
            giftcodeInvalid: "This giftcode does not exist. Check it and send another code:",
            giftcodeInactive: "This code has been disabled.",
            giftcodeExpired: "This code has expired.",
            giftcodeUsedUp: "This code has no uses left.",
            giftcodeAlreadyUsed: "You have already used this code.",
            giftcodeVipRequired: (level) => `This code is for VIP${level > 1 ? ` level ${level}` : ""}+ members only.`,
            giftcodeFailed: "Could not credit your wallet right now. Your code was not consumed, please try again later.",
            giftcodeKeyFailed: "Could not create the API key right now. Your code was NOT consumed, please try again in a few minutes.",
            giftcodeCanceled: "Gift code entry canceled.",
            apikeyBuyTitle: "Create API key",
            apikeyStepLabel: (n, total = 3) => `Step ${n}/${total}`,
            apikeyServerTitle: "Choose server",
            apikeyServerPrompt: `📖 <b>Server</b> = the model group your key is allowed to run through.

👉 Servers differ in speed, stability and price. A key's server <b>cannot be changed</b> once created — create a new key instead.
✏️ Tap a server below to see its token packages and prices.`,
            apikeyServerLabel: "Server",
            apikeyBuyIntro: (perM) => `📖 <b>Tokens</b> measure how much text Claude processes. 1M tokens ≈ 750K words ≈ 250 average coding questions.

👉 <b>How much to pick:</b>
• <b>100M</b> — Personal use for a few days, light chat/code.
• <b>200M</b> — Personal use for a week, regular AI IDE.
• <b>400M</b> — Full-time dev, daily coding.
• <b>600–800M</b> — Small team, big project, several agents.
• <b>1000M+</b> — 24/7 bot/agent, industrial workflow.

💡 Token price: <b>$${perM}</b> per 1M. Higher RPM and longer validity cost extra — final price shown on the confirm screen.
✏️ Tap a package below, or "Custom token amount" to enter any number (min 1M).`,
            apikeyBuyBalance: "Wallet balance",
            apikeyCustomTitle: "Custom token amount",
            apikeyCustomPrompt: "Enter the number of tokens you want to buy (min 1,000,000, no upper limit).",
            apikeyCustomExample: "E.g. <code>3000000</code>, <code>3m</code> = 3M tokens, or <code>3b</code> = 3 billion tokens.",
            apikeyConfirmTitle: "Confirm API key purchase",
            apikeyTokens: "Tokens",
            apikeyPrice: "Price",
            apikeyPriceFormula: (b, { daysText }) => `🧮 <b>How the price is calculated</b>
<code>price = tokens × RPM factor × validity factor</code>
• Tokens: ${formatTokens(b.tokensM * 1_000_000)} × $${b.perM}/1M = <b>$${formatUsdPrecise(b.base)}</b>
• RPM ${b.rpm}: ${b.rpm <= b.rpmIncluded
    ? `within the included ${b.rpmIncluded} → <b>×${formatMultiplier(b.rpmMult)}</b>`
    : `${b.rpm - b.rpmIncluded} over the included ${b.rpmIncluded}, +${b.rpmSurchargePct}% per ${b.rpmIncluded} → <b>×${formatMultiplier(b.rpmMult)}</b>`}
• ${daysText}: ${b.validDays > 0
    ? (b.extraDays > 0
        ? `first day has no surcharge, +${b.daySurchargePct}% per day from day 2 (${b.extraDays} day(s)) → <b>×${formatMultiplier(b.daysMult)}</b>`
        : `first day has no surcharge → <b>×${formatMultiplier(b.daysMult)}</b>`)
    : `never-expiring key → <b>×${formatMultiplier(b.daysMult)}</b>`}
• Total: $${formatUsdPrecise(b.base)} × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.daysMult)} → rounded up = <b>$${b.total.toFixed(2)}</b>`,
            apikeyRenewPriceFormula: (b) => b.mode === "tokens"
                ? `🧮 <b>How the price is calculated</b>
<code>price = added tokens × RPM factor × remaining-time factor</code>
• Added tokens: ${formatTokens(b.addTokens)} × $${b.perM}/1M = <b>$${formatUsdPrecise(b.base)}</b>
• RPM ${b.rpm} → <b>×${formatMultiplier(b.rpmMult)}</b>
• Validity: ${b.noExpiry
    ? `never-expiring key → <b>×${formatMultiplier(b.timeMult)}</b>`
    : b.timeDays > 1
        ? `key has ${b.timeDays} days left: first day has no surcharge, +${b.daySurchargePct}% per day from day 2 → <b>×${formatMultiplier(b.timeMult)}</b>`
        : `key has ≤ 1 day left: no surcharge → <b>×${formatMultiplier(b.timeMult)}</b>`}
• Total: $${formatUsdPrecise(b.base)} × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.timeMult)} → rounded up = <b>$${b.total.toFixed(2)}</b>`
                : b.mode === "both"
                    ? `🧮 <b>How the price is calculated</b>
<code>price = token top-up + time extension</code>
• Added tokens: ${formatTokens(b.addTokens)} × $${b.perM}/1M × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.timeMult)} (validity) → <b>$${formatUsdPrecise(b.tokenTotal)}</b>
• Keep ${b.dayBasisRemaining ? "the remaining" : "the current"} ${formatTokens(b.keyTokens)} tokens for ${b.addDays} more days: surcharge <b>${b.extraPct}%</b> → <b>$${formatUsdPrecise(b.dayTotal)}</b>
• Total: $${formatUsdPrecise(b.tokenTotal)} + $${formatUsdPrecise(b.dayTotal)} → rounded up = <b>$${b.total.toFixed(2)}</b>`
                : `🧮 <b>How the price is calculated</b>
<code>price = key base price × validity surcharge</code>
• ${b.dayBasisRemaining ? "Remaining tokens" : "Key holds"} ${formatTokens(b.keyTokens)} × ${b.perM}/1M × ${formatMultiplier(b.rpmMult)} (RPM ${b.rpm}) = <b>$${formatUsdPrecise(b.baseWithRpm)}</b>
• +${b.addDays} days: +${b.daySurchargePct}% per day → surcharge <b>${b.extraPct}%</b>
• Total: $${formatUsdPrecise(b.baseWithRpm)} × ${b.extraPct}% → rounded up = <b>$${b.total.toFixed(2)}</b>
<i>You only pay for the extra time — your tokens stay as they are.</i>`,
            apikeyPayWallet: (price) => `Pay from wallet — ${price}`,
            apikeyPayQr: (price) => `Bank QR — ${price}`,
            apikeyPayCrypto: (net, price) => `USDT ${net} — ${price}`,
            apikeyPayPickTitle: "Choose a payment method",
            apikeyTopupNeeded: (missing) => `Top up wallet (${missing} short)`,
            apikeyInvalidAmount: "Invalid token amount. Enter a number, e.g. 3000000, 3m or 3b:",
            apikeyMinAmount: (min) => `Minimum ${min.toLocaleString("en-US")} tokens. Enter again:`,
            apikeyMaxAmount: (max) => `Maximum ${max.toLocaleString("en-US")} tokens. Enter again:`,
            apikeyNotConfigured: "The API key feature is not configured yet. Please contact support.",
            apikeyClosed: "No server is open for sale right now. Please check back later or contact support.",
            apikeyRenewTitle: "Renew API key",
            apikeyRenewConfirmTitle: "Confirm renewal",
            apikeyRenewPrompt: "Pick a token top-up or a time extension. The key stays the same — nothing to change in your app.",
            apikeyRenewNothing: "This key cannot be renewed (its quota or expiry is unlimited).",
            apikeyRenewAddRpm: "RPM upgrade",
            apikeyRenewBundleLabel: "Revive",
            apikeyRenewExpiredHint: "This key has expired, so a token top-up alone is not available — extend its time or pick a Revive bundle (tokens + days) above.",
            apikeyRenewCustomTokensPrompt: (max) => `Enter the tokens to add (e.g. <code>150m</code> or <code>2b</code>, up to ${max.toLocaleString("en-US")}).`,
            apikeyRenewCustomDaysPrompt: (max) => `Enter the number of days to add (1–${max}).`,
            apikeyRenewCustomRpmPrompt: (cur, max) => `Enter the new RPM (must be higher than the current ${cur || "—"}, up to ${max.toLocaleString("en-US")}).`,
            apikeyRenewRpmNotHigher: (cur) => `The new RPM must be higher than the current one (${cur}). Enter again:`,
            apikeyRenewDaysMin: "Minimum is 1 day. Enter again:",
            apikeyRenewBlockedReason: (code) => ({
                disabled: "This key was disabled/revoked so it cannot be renewed — renewing does not re-enable it. Please contact support.",
                locked: "This key is locked so it cannot be renewed. Please contact support.",
                rpm_not_higher: "The new RPM must be higher than the key's current RPM.",
                rpm_over_max: "That RPM is above the allowed maximum.",
                rpm_unlimited: "Unlimited-quota keys cannot be upgraded to a higher RPM.",
                tokens_over_max: "That token amount is above the per-top-up maximum.",
                exhausted_days_only: "This key has run out of tokens so extending time alone is not available — top up tokens first (or pick a Revive bundle).",
                expired_no_days: "This key has expired so a token top-up / RPM upgrade alone is not available — extend its time first (or pick a Revive bundle).",
                nothing: "Nothing selected to renew.",
                no_price: "This choice has nothing to charge (e.g. the key has no tokens left to upgrade RPM on).",
            }[code] || "This renewal cannot be processed."),
            apikeyRenewRpmFormula: (b) => `🧮 <b>How the price is calculated</b>
<code>price = remaining tokens × RPM factor difference × remaining-time factor (+ top-up / extra days if any)</code>
• Remaining tokens: ${formatTokens(b.remainingTokens)} × ${b.perM}/1M = <b>${formatUsdPrecise((b.remainingTokens / 1_000_000) * b.perM)}</b>
• RPM ${b.rpmFrom || "—"} → ${b.rpmTo}: factor <b>×${formatMultiplier(b.rpmFromMult)} → ×${formatMultiplier(b.rpmMult)}</b> (you only pay the difference)
• Validity: ${b.noExpiry
    ? `never-expiring key → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`
    : b.timeDays > 1
        ? `key has ${b.timeDays} days left: first day has no surcharge, +${b.daySurchargePct}% per day from day 2 → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`
        : `key has ≤ 1 day left: no surcharge → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`}
• RPM upgrade: <b>${formatUsdPrecise(b.rpmUpgradeTotal)}</b>${b.addTokens > 0 ? `
• Added ${formatTokens(b.addTokens)} (at the new RPM): <b>${formatUsdPrecise(b.tokenTotal)}</b>` : ""}${b.addDays > 0 ? `
• Extra ${b.addDays} days: <b>${formatUsdPrecise(b.dayTotal)}</b>` : ""}
• Total → rounded up = <b>${b.total.toFixed(2)}</b>
<i>Only unused tokens are charged — tokens already used are not billed again.</i>`,
            apikeyRenewExhaustedHint: "This key has run out of tokens, so extending its time is not available — top up tokens first. Extra days only help while the key still has tokens.",
            apikeyRenewUnavailable: "Could not read this key from the provider. It may have been deleted.",
            apikeyRenewAddTokens: "Top up",
            apikeyRenewAddDays: "Extend by",
            apikeyUsed: "used",
            apikeyUnlimited: "unlimited",
            apikeyCreateFailed: "Could not create the API key. If you were charged, the amount has been refunded.",
            apikeyProcessing: "Creating your key, please wait...",
            apikeyBusy: "A previous transaction is still processing, please wait.",
            apikeyChooseAgain: "Choose again",
            apikeyRpmTitle: "Choose RPM",
            apikeyRpmPrompt: (tokens, min, max, fee) => `📖 <b>RPM (Requests Per Minute)</b> = how many requests you send to Claude each minute.

👉 <b>Choosing an RPM:</b>
• <b>200 RPM</b> — Personal chat/code, one-off questions (≤3 req/s). Enough for 90% of users.
• <b>500 RPM</b> — Developer, small app builds, regular AI IDE use.
• <b>1000 RPM</b> — Auto/bot, agentic IDEs (Cursor, Cline, Roo Code), many tabs at once.
• <b>2000 RPM</b> — Heavy workflows, multi-agent, large-scale AI scraping.
• <b>3000 RPM</b> — Power user, team, enterprise-scale parallel agents.

💡 Higher RPM = faster replies, fewer stalls under heavy parallel prompts. Not sure → pick a lower tier; buy another key at higher RPM if you outgrow it.
💵 <b>Price impact:</b> <b>${fee.included}</b> RPM is already included. Every extra <b>${fee.included}</b> RPM adds <b>${fee.pct}%</b> to the token price.
✏️ Or enter a number between ${min.toLocaleString("en-US")} and ${max.toLocaleString("en-US")}.

🧩 Selected: <b>${tokens}</b> tokens`,
            apikeyRpmCustomTitle: "Custom RPM",
            apikeyRpmCustomPrompt: (min, max) => `Enter the RPM you want (${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}).`,
            apikeyRpmCustomExample: "E.g. <code>500</code>",
            apikeyInvalidRpm: "Invalid RPM. Enter a whole number, e.g. 500:",
            apikeyMinRpm: (min) => `Minimum RPM is ${min.toLocaleString("en-US")}. Enter again:`,
            apikeyMaxRpm: (max) => `Maximum RPM is ${max.toLocaleString("en-US")}. Enter again:`,
            apikeyDaysTitle: "Choose validity period",
            apikeyDaysPrompt: (tokens, rpm, min, max, fee) => `📖 The key expires on <b>time</b> OR <b>tokens</b>, whichever comes first.

👉 <b>Choosing a validity period:</b>
• <b>1 day</b> — Quick test, same-day use.
• <b>3 days</b> — Thorough test, short project.
• <b>7 days</b> — Best balance for most users.
• <b>10–14 days</b> — 1–2 week project, comfortable margin.
• <b>30 days</b> — Full month, best price per day.

💡 Longer validity costs extra. Pick <b>"Never expires"</b> and the key only ends when the tokens run out.
💵 <b>Price impact:</b> the <b>first day has no surcharge</b>; from <b>day 2</b> every day adds <b>${fee.pct}%</b> to the token price; "Never expires" multiplies it by <b>×${fee.noExpiryMult}</b>.
✏️ Or enter a number between ${min} and ${max}, or 0 for no expiry.

🧩 Selected: <b>${tokens}</b> tokens · RPM <b>${rpm}</b>`,
            apikeyDaysCustomTitle: "Custom days",
            apikeyDaysCustomPrompt: (min, max) => `Enter the number of days (${min} to ${max}). Type <code>0</code> for no expiry.`,
            apikeyDaysCustomExample: "E.g. <code>45</code> or <code>0</code>",
            apikeyInvalidDays: "Invalid number of days. Enter a whole number, e.g. 30 (or 0 for no expiry):",
            apikeyMinDays: (min) => `Minimum ${min} day(s), or 0 for no expiry. Enter again:`,
            apikeyMaxDays: (max) => `Maximum ${max} days. Enter again:`,
            apikeyDaysLabel: "days",
            apikeyDaysUnlimited: "Never expires",
            apikeyValidDays: "Valid for",
            apikeyTpmCustomTitle: "Custom TPM",
            apikeyTpmCustomPrompt: (min, max) => `Enter the TPM you want (${min.toLocaleString("vi-VN")} to ${max.toLocaleString("vi-VN")}). Type <code>0</code> to use the group default.`,
            apikeyTpmCustomExample: "E.g. <code>60000</code>, <code>150k</code> or <code>0</code>",
            apikeyInvalidTpm: "Invalid TPM. Enter a whole number, e.g. 60000 (or 0 = group default):",
            apikeyMinTpm: (min) => `Minimum TPM is ${min.toLocaleString("vi-VN")}. Enter again:`,
            apikeyMaxTpm: (max) => `Maximum TPM is ${max.toLocaleString("vi-VN")}. Enter again:`,
        },
        zh: {
            genericError: "发生错误，请重试或联系客服。",
            depositTitle: "充值钱包",
            amount: "金额",
            transferContent: "转账备注",
            bank: "银行",
            bankAccount: "账号",
            bankOwner: "户名",
            depositNote: (minutes) => `请转入准确金额并填写正确备注。<b>${minutes} 分钟</b>后过期。`,
            openQr: "打开二维码扫码",
            checkBank: "我已付款，检查",
            backWallet: "返回钱包",
            cancel: "取消",
            menu: "菜单",
            products: "分类",
            buy: "购买",
            viewWallet: "查看钱包",
            viewOrder: "查看订单",
            noProductsAlert: "该套餐暂不可用，请选择其他套餐。",
            newPackages: "新套餐",
            noNewPackages: "当前没有在售套餐。",
            quickMenuReady: (name) => `您好 <b>${escapeHtml(name || "朋友")}</b>，快捷菜单已准备好。`,
            productUnavailable: "商品不可用。",
            notEnoughStock: (stock) => `库存不足。目前仅剩 ${stock} 件。`,
            orderNotFound: "未找到订单。",
            noOrderPermission: "您无权查看此订单。",
            noCancelPermission: "您无权取消此订单。",
            noCancelPermissionShort: "您无权取消此订单。",
            cannotCancelDelivered: "已发货订单无法取消。",
            orderCanceledAlready: "该订单此前已取消。",
            orderCanceled: "订单已取消。",
            cannotCancelChanged: "订单状态已变化，无法取消。",
            deliveredWhileCancel: "订单在取消时已发货，无法退款。",
            cancelNowError: "当前无法取消订单，请联系客服。",
            cancelConfirmTitle: "确认取消订单",
            orderCode: "订单号",
            product: "商品",
            refundToWallet: "金额将退回您的钱包。",
            cancelConfirmQuestion: "您确定要取消此订单吗？",
            confirmCancel: "确认取消",
            backOrder: "返回订单",
            refundFailed: (error) => `退款失败：${escapeHtml(error || "未知错误")}。\n请联系客服。`,
            canceledTitle: "订单已取消",
            refunded: "已退款",
            newBalance: "新余额",
            orderList: "订单",
            customDepositTitle: "自定义充值",
            enterDepositAmount: "请输入要充值的金额。",
            minDeposit: "最低：<b>10,000 VND</b>",
            depositExample: "例如：<code>50000</code>",
            txHistoryTitle: "交易记录",
            noTransactions: "暂无交易。",
            success: "成功",
            pending: "处理中",
            failed: "失败",
            balance: "余额",
            invalidDepositAmount: "金额无效。最低 10,000 VND，请重新输入：",
            maxDepositAmount: (max) => `金额超过单次最高 ${max.toLocaleString("vi-VN")} VND，请重新输入：`,
            checking: "正在检查...",
            checkingBank: "正在检查交易...",
            creatingPayment: "⏳ 正在创建支付二维码...",
            sessionExpired: "支付会话已过期，请重新下单。",
            processingOrder: "⏳ 订单正在处理，请稍候。",
            paymentCreateErrorTitle: "创建支付失败",
            cancelOrder: "取消订单",
            paidCheckAgain: "我已付款，检查",
            alreadyProcessed: "交易已处理",
            currentBalance: "当前余额",
            depositSuccessTitle: "充值成功！",
            depositSuccessAmount: "金额",
            txNotFoundTitle: "暂未找到交易",
            bankWait: "如果刚刚付款，请等待 15-30 秒后再次检查。",
            bankOrderWait: "如果刚刚付款，请等待 30-60 秒后再次检查。",
            cannotCheckTitle: "暂时无法检查",
            tryLater: "请稍后再试。",
            bankSlow: "银行服务器响应较慢，请重试。",
            paymentReceivedTitle: "已收到付款",
            deliveringWait: "机器人正在发货。如果 Telegram 发送文件较慢，请稍等几分钟。",
            cannotCancelThisOrder: "此订单无法取消。",
            insufficientBalance: "余额不足，请先充值钱包。",
            depositWallet: "充值钱包",
            checkoutCanceled: "已取消支付步骤。",
            processingPayment: "⏳ 正在处理付款...",
            loadingQr: "⏳ 正在加载二维码...",
            bankDepositTitle: "银行二维码充值钱包",
            chooseBankDepositAmount: "请选择要转账的 VND 金额，机器人会显示对应 USD/CNY 方便确认。",
            exactBankAmount: "银行转账金额",
            usdEquivalent: "折算",
            walletUsdOnly: "USD 商品需先充值钱包，再用余额购买。",
            productUnavailableLong: "商品不存在或已下架。",
            quantityPrompt: (range) => `${iconOf("BUY_QUANTITY")} 请输入要购买的数量${range}:`,
            chooseProductToChangeQuantity: "请点击商品重新选择数量。",
            preparingOrder: "正在准备订单...",
            price: "价格",
            each: "件",
            stockLeft: (count) => `库存剩余 ${count}`,
            enterQuantityTitle: "输入数量",
            enterQuantity: "请输入要购买的数量",
            quantityExample: "发送要购买的数量，例如：<code>15</code>",
            invalidQuantity: "数量无效。\n\n请输入正整数，例如：5、10、15。",
            quantityTooLarge: "数量过大。\n\n请输入小于 1000 的数字。",
            backProduct: "返回商品",
            stockShortageDetail: (stock, wanted) => `库存不足。\n\n剩余：${stock}\n您想购买：${wanted}`,
            menuHidden: "菜单已隐藏。输入 /start 或 /menu 可重新打开。",
            giftcodeTitle: "兑换礼品码",
            giftcodePrompt: "发送您的礼品码即可获得免费 token API 密钥。\n/cancel 退出。",
            giftcodeExample: "例如：<code>WELCOME2</code>",
            giftcodeHint: "礼品码不区分大小写。",
            giftcodeSuccessTitle: "礼品码兑换成功！",
            giftcodeAmount: "已入账",
            giftcodeInvalid: "该礼品码不存在，请检查后重新发送：",
            giftcodeInactive: "该礼品码已停用。",
            giftcodeExpired: "该礼品码已过期。",
            giftcodeUsedUp: "该礼品码已无可用次数。",
            giftcodeAlreadyUsed: "您已使用过该礼品码。",
            giftcodeVipRequired: (level) => `该礼品码仅限 VIP${level > 1 ? ` ${level} 级` : ""} 及以上会员使用。`,
            giftcodeFailed: "当前无法入账。您的礼品码尚未被消耗，请稍后重试。",
            giftcodeKeyFailed: "当前无法创建 API 密钥。您的礼品码尚未被消耗，请几分钟后重试。",
            giftcodeCanceled: "已退出礼品码输入。",
            apikeyBuyTitle: "创建 API 密钥",
            apikeyStepLabel: (n, total = 3) => `第 ${n}/${total} 步`,
            apikeyServerTitle: "选择服务器",
            apikeyServerPrompt: `📖 <b>服务器</b> = 您的密钥可以调用的模型组。

👉 各服务器在速度、稳定性和价格上有所不同。密钥创建后<b>无法更换服务器</b> — 请另建新密钥。
✏️ 点击下方任一服务器，查看该服务器的套餐与价格。`,
            apikeyServerLabel: "服务器",
            apikeyBuyIntro: (perM) => `📖 <b>Token</b> 是衡量 Claude 处理文字量的单位。1M token ≈ 75 万字 ≈ 250 个普通代码问题。

👉 <b>如何选择 token 数量：</b>
• <b>100M</b> —— 个人用几天，轻度聊天/写代码。
• <b>200M</b> —— 个人用一周，经常使用 AI IDE。
• <b>400M</b> —— 全职开发，每天写代码。
• <b>600–800M</b> —— 小团队、大项目，运行多个 agent。
• <b>1000M+</b> —— 7×24 小时 bot/agent，工业级工作流。

💡 Token 价格：<b>$${perM}</b> / 100 万。RPM 越高、有效期越长，价格越高 —— 最终价格在确认页显示。
✏️ 点击下方套餐，或"自定义 token 数量"输入任意数值（最少 1M）。`,
            apikeyBuyBalance: "钱包余额",
            apikeyCustomTitle: "自定义 token 数量",
            apikeyCustomPrompt: "请输入要购买的 token 数量（最少 1,000,000，无上限）。",
            apikeyCustomExample: "例如：<code>3000000</code>、<code>3m</code> = 300 万 token，或 <code>3b</code> = 30 亿 token。",
            apikeyConfirmTitle: "确认购买 API 密钥",
            apikeyTokens: "Token 数量",
            apikeyPrice: "价格",
            apikeyPriceFormula: (b, { daysText }) => `🧮 <b>价格计算方式</b>
<code>价格 = token × RPM 系数 × 有效期系数</code>
• Token：${formatTokens(b.tokensM * 1_000_000)} × $${b.perM}/100 万 = <b>$${formatUsdPrecise(b.base)}</b>
• RPM ${b.rpm}：${b.rpm <= b.rpmIncluded
    ? `在已含的 ${b.rpmIncluded} 之内 → <b>×${formatMultiplier(b.rpmMult)}</b>`
    : `超出已含 ${b.rpmIncluded} 共 ${b.rpm - b.rpmIncluded}，每 ${b.rpmIncluded} 加 ${b.rpmSurchargePct}% → <b>×${formatMultiplier(b.rpmMult)}</b>`}
• ${daysText}：${b.validDays > 0
    ? (b.extraDays > 0
        ? `第 1 天不加价，从第 2 天起每天加 ${b.daySurchargePct}%（${b.extraDays} 天）→ <b>×${formatMultiplier(b.daysMult)}</b>`
        : `第 1 天不加价 → <b>×${formatMultiplier(b.daysMult)}</b>`)
    : `永不过期密钥 → <b>×${formatMultiplier(b.daysMult)}</b>`}
• 合计：$${formatUsdPrecise(b.base)} × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.daysMult)} → 向上取整 = <b>$${b.total.toFixed(2)}</b>`,
            apikeyRenewPriceFormula: (b) => b.mode === "tokens"
                ? `🧮 <b>价格计算方式</b>
<code>价格 = 加购 token × RPM 系数 × 剩余时长系数</code>
• 加购 token：${formatTokens(b.addTokens)} × $${b.perM}/1M = <b>$${formatUsdPrecise(b.base)}</b>
• RPM ${b.rpm} → <b>×${formatMultiplier(b.rpmMult)}</b>
• 有效期：${b.noExpiry
    ? `永不过期密钥 → <b>×${formatMultiplier(b.timeMult)}</b>`
    : b.timeDays > 1
        ? `密钥还剩 ${b.timeDays} 天：第 1 天不加价，从第 2 天起每天 +${b.daySurchargePct}% → <b>×${formatMultiplier(b.timeMult)}</b>`
        : `密钥剩余 ≤ 1 天：不加价 → <b>×${formatMultiplier(b.timeMult)}</b>`}
• 合计：$${formatUsdPrecise(b.base)} × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.timeMult)} → 向上取整 = <b>$${b.total.toFixed(2)}</b>`
                : b.mode === "both"
                    ? `🧮 <b>价格计算方式</b>
<code>价格 = 加购 token + 延长时长</code>
• 加购 token：${formatTokens(b.addTokens)} × $${b.perM}/1M × ${formatMultiplier(b.rpmMult)} × ${formatMultiplier(b.timeMult)}（有效期）→ <b>$${formatUsdPrecise(b.tokenTotal)}</b>
• ${b.dayBasisRemaining ? "剩余" : "当前"} ${formatTokens(b.keyTokens)} token 延长 ${b.addDays} 天：附加费 <b>${b.extraPct}%</b> → <b>$${formatUsdPrecise(b.dayTotal)}</b>
• 合计：$${formatUsdPrecise(b.tokenTotal)} + $${formatUsdPrecise(b.dayTotal)} → 向上取整 = <b>$${b.total.toFixed(2)}</b>`
                : `🧮 <b>价格计算方式</b>
<code>价格 = 密钥基础价 × 时长附加费</code>
• ${b.dayBasisRemaining ? "剩余 token" : "密钥现有"} ${formatTokens(b.keyTokens)} × ${b.perM}/1M × ${formatMultiplier(b.rpmMult)}（RPM ${b.rpm}）= <b>$${formatUsdPrecise(b.baseWithRpm)}</b>
• 加 ${b.addDays} 天：每天 +${b.daySurchargePct}% → 附加费 <b>${b.extraPct}%</b>
• 合计：$${formatUsdPrecise(b.baseWithRpm)} × ${b.extraPct}% → 向上取整 = <b>$${b.total.toFixed(2)}</b>
<i>您只为延长时长付费 — token 保持不变。</i>`,
            apikeyPayWallet: (price) => `钱包支付 — ${price}`,
            apikeyPayQr: (price) => `银行二维码 — ${price}`,
            apikeyPayCrypto: (net, price) => `USDT ${net} — ${price}`,
            apikeyPayPickTitle: "选择支付方式",
            apikeyTopupNeeded: (missing) => `充值钱包（还差 ${missing}）`,
            apikeyInvalidAmount: "token 数量无效。请输入数字，例如 3000000、3m 或 3b：",
            apikeyMinAmount: (min) => `最少 ${min.toLocaleString("en-US")} token。请重新输入：`,
            apikeyMaxAmount: (max) => `最多 ${max.toLocaleString("en-US")} token。请重新输入：`,
            apikeyNotConfigured: "API 密钥功能尚未配置，请联系管理员。",
            apikeyClosed: "目前没有开放销售的服务器，请稍后再来或联系管理员。",
            apikeyRenewTitle: "续期 API 密钥",
            apikeyRenewConfirmTitle: "确认续期",
            apikeyRenewPrompt: "请选择加购 token 或延长有效期。密钥不变，您无需修改应用配置。",
            apikeyRenewNothing: "此密钥无法续期（配额或有效期为无限）。",
            apikeyRenewAddRpm: "提升 RPM",
            apikeyRenewBundleLabel: "复活",
            apikeyRenewExpiredHint: "此密钥已过期，暂时不能只加购 token — 请先延长有效期，或选择上方的“复活”套餐（token + 天数）。",
            apikeyRenewCustomTokensPrompt: (max) => `请输入要加购的 token 数（例如 <code>150m</code> 或 <code>2b</code>，最多 ${max.toLocaleString("en-US")}）。`,
            apikeyRenewCustomDaysPrompt: (max) => `请输入要延长的天数（1–${max}）。`,
            apikeyRenewCustomRpmPrompt: (cur, max) => `请输入新的 RPM（必须高于当前 ${cur || "—"}，最高 ${max.toLocaleString("en-US")}）。`,
            apikeyRenewRpmNotHigher: (cur) => `新 RPM 必须高于当前 RPM（${cur}）。请重新输入：`,
            apikeyRenewDaysMin: "最少 1 天。请重新输入：",
            apikeyRenewBlockedReason: (code) => ({
                disabled: "此密钥已被停用/回收，无法续期 — 续期不会重新启用密钥。请联系客服。",
                locked: "此密钥已被锁定，无法续期。请联系客服。",
                rpm_not_higher: "新 RPM 必须高于密钥当前的 RPM。",
                rpm_over_max: "RPM 超过允许的上限。",
                rpm_unlimited: "无限配额的密钥无法提升 RPM。",
                tokens_over_max: "token 数量超过单次加购上限。",
                exhausted_days_only: "此密钥 token 已用完，不能只延长天数 — 请先加购 token（或选择“复活”套餐）。",
                expired_no_days: "此密钥已过期，不能只加购 token / 提升 RPM — 请先延长有效期（或选择“复活”套餐）。",
                nothing: "尚未选择续期内容。",
                no_price: "此选项无需收费（例如密钥已无剩余 token 可提升 RPM）。",
            }[code] || "无法处理此续期。"),
            apikeyRenewRpmFormula: (b) => `🧮 <b>价格计算方式</b>
<code>价格 = 剩余 token × RPM 系数差 × 剩余时长系数（+ 加购 token / 延长天数）</code>
• 剩余 token：${formatTokens(b.remainingTokens)} × ${b.perM}/1M = <b>${formatUsdPrecise((b.remainingTokens / 1_000_000) * b.perM)}</b>
• RPM ${b.rpmFrom || "—"} → ${b.rpmTo}：系数 <b>×${formatMultiplier(b.rpmFromMult)} → ×${formatMultiplier(b.rpmMult)}</b>（只付差额）
• 有效期：${b.noExpiry
    ? `永不过期密钥 → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`
    : b.timeDays > 1
        ? `密钥还剩 ${b.timeDays} 天：第 1 天不加价，从第 2 天起每天 +${b.daySurchargePct}% → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`
        : `密钥剩余 ≤ 1 天：不加价 → <b>×${formatMultiplier(b.rpmTimeMult)}</b>`}
• 提升 RPM：<b>${formatUsdPrecise(b.rpmUpgradeTotal)}</b>${b.addTokens > 0 ? `
• 加购 ${formatTokens(b.addTokens)}（按新 RPM）：<b>${formatUsdPrecise(b.tokenTotal)}</b>` : ""}${b.addDays > 0 ? `
• 延长 ${b.addDays} 天：<b>${formatUsdPrecise(b.dayTotal)}</b>` : ""}
• 合计 → 向上取整 = <b>${b.total.toFixed(2)}</b>
<i>只对未使用的 token 收费 — 已用 token 不会重复计费。</i>`,
            apikeyRenewExhaustedHint: "此密钥的 token 已用完，暂时无法延长有效期 — 请先加购 token。只有密钥还有 token 时延长天数才有意义。",
            apikeyRenewUnavailable: "无法从服务商读取此密钥，可能已被删除。",
            apikeyRenewAddTokens: "加购",
            apikeyRenewAddDays: "延长",
            apikeyUsed: "已用",
            apikeyUnlimited: "无限",
            apikeyCreateFailed: "无法创建 API 密钥。如已扣款，金额已退回。",
            apikeyProcessing: "正在创建密钥，请稍候...",
            apikeyBusy: "上一笔交易仍在处理中，请稍候。",
            apikeyChooseAgain: "重新选择",
            apikeyRpmTitle: "选择 RPM",
            apikeyRpmPrompt: (tokens, min, max, fee) => `📖 <b>RPM（每分钟请求数）</b> = 每分钟向 Claude 发送的请求数。

👉 <b>如何选择 RPM：</b>
• <b>200 RPM</b> —— 个人聊天/写代码、单条问答（≤3 次/秒）。满足 90% 用户。
• <b>500 RPM</b> —— 开发者、构建小应用、经常使用 AI IDE。
• <b>1000 RPM</b> —— 自动化/bot、agentic IDE（Cursor、Cline、Roo Code）、多标签同时。
• <b>2000 RPM</b> —— 重度工作流、多 agent、大量 AI 抓取。
• <b>3000 RPM</b> —— 高级用户、团队、企业级并行 agent。

💡 RPM 越高 = 响应越快，跑大量重任务时更少卡顿。不确定就选较低档，不够用再单独加购更高 RPM 的密钥。
💵 <b>对价格的影响：</b>价格已含 <b>${fee.included}</b> RPM。每超出 <b>${fee.included}</b> RPM，token 价格加 <b>${fee.pct}%</b>。
✏️ 或输入 ${min.toLocaleString("en-US")}–${max.toLocaleString("en-US")} 之间的数值。

🧩 已选择：<b>${tokens}</b> token`,
            apikeyRpmCustomTitle: "自定义 RPM",
            apikeyRpmCustomPrompt: (min, max) => `请输入想要的 RPM（${min.toLocaleString("en-US")} 至 ${max.toLocaleString("en-US")}）。`,
            apikeyRpmCustomExample: "例如：<code>500</code>",
            apikeyInvalidRpm: "RPM 无效。请输入整数，例如 500：",
            apikeyMinRpm: (min) => `RPM 最少为 ${min.toLocaleString("en-US")}。请重新输入：`,
            apikeyMaxRpm: (max) => `RPM 最多为 ${max.toLocaleString("en-US")}。请重新输入：`,
            apikeyDaysTitle: "选择有效天数",
            apikeyDaysPrompt: (tokens, rpm, min, max, fee) => `📖 密钥按<b>时间</b>或<b>token</b>过期，以先到者为准。

👉 <b>如何选择有效期：</b>
• <b>1 天</b> —— 快速测试，当天使用。
• <b>3 天</b> —— 仔细测试，短期项目。
• <b>7 天</b> —— 大多数用户最平衡的选择。
• <b>10–14 天</b> —— 1–2 周的项目，留有余量。
• <b>30 天</b> —— 用满一个月，按天算最划算。

💡 有效期越长价格越高。选择<b>"永不过期"</b>则密钥仅在 token 用尽后失效。
💵 <b>对价格的影响：</b><b>第 1 天不加价</b>，从<b>第 2 天</b>起每天 token 价格加 <b>${fee.pct}%</b>；选择"永不过期"则乘 <b>×${fee.noExpiryMult}</b>。
✏️ 或输入 ${min}–${max} 之间的数值，或输入 0 表示永不过期。

🧩 已选择：<b>${tokens}</b> token · RPM <b>${rpm}</b>`,
            apikeyDaysCustomTitle: "自定义天数",
            apikeyDaysCustomPrompt: (min, max) => `请输入天数（${min} 至 ${max}）。输入 <code>0</code> 表示永不过期。`,
            apikeyDaysCustomExample: "例如：<code>45</code> 或 <code>0</code>",
            apikeyInvalidDays: "天数无效。请输入整数，例如 30（或 0 表示永不过期）：",
            apikeyMinDays: (min) => `最少 ${min} 天，或输入 0 表示永不过期。请重新输入：`,
            apikeyMaxDays: (max) => `最多 ${max} 天。请重新输入：`,
            apikeyDaysLabel: "天",
            apikeyDaysUnlimited: "永不过期",
            apikeyValidDays: "有效期",
            apikeyTpmCustomTitle: "自定义 TPM",
            apikeyTpmCustomPrompt: (min, max) => `请输入 TPM（${min.toLocaleString("vi-VN")} 至 ${max.toLocaleString("vi-VN")}）。输入 <code>0</code> 表示使用分组默认值。`,
            apikeyTpmCustomExample: "例如：<code>60000</code>、<code>150k</code> 或 <code>0</code>",
            apikeyInvalidTpm: "TPM 无效。请输入整数，例如 60000（或 0 = 分组默认）：",
            apikeyMinTpm: (min) => `TPM 最小值为 ${min.toLocaleString("vi-VN")}。请重新输入：`,
            apikeyMaxTpm: (max) => `TPM 最大值为 ${max.toLocaleString("vi-VN")}。请重新输入：`,
        },
    };
    /**
     * Nút inline có icon lấy từ config (admin đổi được).
     */
    const LEADING_ICON_RE = /^[\p{Extended_Pictographic}\u2000-\u3300\uE000-\uF8FF\uFE00-\uFE0F\s←→⬆️⬇️🔄💬✔️✓✅❌👛🔙🔜]+\s*/u;
    const stripLeadingEmoji = (label) => {
        if (typeof label !== "string") return label;
        const stripped = label.replace(LEADING_ICON_RE, "").trim();
        return stripped || label;
    };

    const iconBtn = (iconKey, label, callbackData) => {
        const { icon, id } = iconPair(iconKey);
        const clean = stripLeadingEmoji(label);
        const btn = { text: id ? clean : `${icon} ${clean}`.trim(), callback_data: callbackData };
        if (id) btn.icon_custom_emoji_id = id;
        return btn;
    };
    const iconUrl = (iconKey, label, url) => {
        const { icon, id } = iconPair(iconKey);
        const clean = stripLeadingEmoji(label);
        const btn = { text: id ? clean : `${icon} ${clean}`.trim(), url };
        if (id) btn.icon_custom_emoji_id = id;
        return btn;
    };

    // Nhãn nút nào cần prefix icon — icon lấy từ menu-config nên admin đổi được.
    // Chỉ prefix emoji tĩnh (đây là text nút / text ngắn, không phải HTML body).
    const UI_ICON_KEYS = {
        openQr: "OPEN_QR",
        checkBank: "CHECK_PAID",
        backWallet: "BACK_WALLET",
        menu: "BACK_HOME",
        products: "NAV_CATS",
        buy: "LIST_PRODUCTS",
        viewWallet: "VIEW_WALLET",
        backOrder: "NAV_BACK",
        orderList: "MY_ORDERS",
        checking: "STATUS_CHECKING",
        checkingBank: "STATUS_CHECKING",
        cancelOrder: "CANCEL_ORDER",
        paidCheckAgain: "CHECK_PAID",
        depositWallet: "WALLET_DEPOSIT",
        backProduct: "NAV_BACK",
    };
    const userUi = (lang = "vi") => {
        const base = USER_UI[["vi", "en", "zh"].includes(lang) ? lang : "vi"];
        // Trả proxy để icon đọc lại cache mỗi lần dùng — admin đổi icon là áp dụng ngay.
        return new Proxy(base, {
            get(target, prop) {
                const value = target[prop];
                const iconKey = UI_ICON_KEYS[prop];
                if (!iconKey || typeof value !== "string") return value;
                const icon = iconOf(iconKey);
                return icon ? `${icon} ${value}` : value;
            },
        });
    };

    // Error handling
    bot.catch((err, ctx) => {
        console.error(`Bot error for ${ctx.updateType}:`, err);
        sendLog("ERROR", `⚠️ Bot caught error: ${err.message}\nUser: ${ctx.from?.id || "unknown"}`);
        if (ctx.from?.id) {
            const info = classifyTelegramInteraction(ctx);
            recordUserLog({
                telegramId: String(ctx.from.id),
                category: "BOT",
                action: "BOT_ERROR",
                level: "ERROR",
                summary: `Lỗi xử lý Bot: ${err.message}`,
                payload: info.payload,
                meta: { updateType: ctx.updateType || null, triggerAction: info.action },
            });
        }
        ctx.reply(userUi(getLang(ctx)).genericError).catch(() => { });
    });



    const buildDepositMsg = ({ amount, depositContent, bankName, bankAccount, accountName, expireMinutes, lang = "vi" }) => {
        const ui = userUi(lang);
        return `${iconOf("PAY_QR")} <b>${ui.depositTitle}</b>\n${DIVIDER}\n`
            + `${iconOf("ORDER_TOTAL")} ${ui.usdEquivalent}: <b>${formatUsdPrimary(amount, "VND", { lang, rate: liveUsdVndRate() })}</b>\n`
            + `${iconOf("FIELD_PRICE")} ${ui.exactBankAmount}: <b>${formatPrice(amount)}</b>\n`
            + `${iconOf("ADMIN_NOTE")} ${ui.transferContent}: <code>${escapeHtml(depositContent)}</code>\n\n`
            + `${iconOf("DEPOSIT_BANK")} ${ui.bank}: <b>${escapeHtml(bankName)}</b>\n`
            + `${iconOf("ORDER_PAYMENT")} ${ui.bankAccount}: <code>${escapeHtml(bankAccount)}</code>\n`
            + `${iconOf("ACCOUNT")} ${ui.bankOwner}: <b>${escapeHtml(accountName)}</b>\n\n`
            + `${iconOf("STATUS_WARNING")} ${ui.depositNote(expireMinutes)}`;
    };

    // Helper to format price
    const formatPrice = (amount, currency = "VND") => {
        return formatCurrency(amount, currency);
    };

    const scheduleOrderDelivery = ({ telegram, order, source = "manual" }) => {
        if (!order?.id) return;
        setTimeout(async () => {
            try {
                await deliverOrder({ prisma, telegram, order });
            } catch (error) {
                console.error(`[delivery:${source}] pending order ${order.id}:`, error.message);
                sendLog("ERROR", `⚠️ Delivery pending (${source}): Order ${order.id} - ${error.message}`);
            }
        }, 0);
    };

    const parseUsdtInput = (value) => {
        const raw = String(value || "").trim().replace(/\s+/g, "");
        if (!raw) return NaN;
        const normalized = raw.includes(",") && !raw.includes(".")
            ? raw.replace(",", ".")
            : raw.replace(/,/g, "");
        return Number(normalized);
    };

    // Cache buffer QR theo nội dung / URL — mở lại màn thanh toán không phải sinh lại,
    // và không tải lại từ mạng nhiều lần.
    const _qrBufferCache = new Map();
    const getQrBuffer = async (qrText) => {
        if (_qrBufferCache.has(qrText)) return _qrBufferCache.get(qrText);
        const buf = await QRCode.toBuffer(qrText, { type: "png", width: 520, margin: 3, errorCorrectionLevel: "M" });
        _qrBufferCache.set(qrText, buf);
        if (_qrBufferCache.size > 200) _qrBufferCache.delete(_qrBufferCache.keys().next().value);
        return buf;
    };

    // Gửi ảnh QR chuyển khoản ngân hàng (chạy nền).
    // Xử lý thông minh: lấy buffer QR (từ cache -> VietQR SVG bóc tách PNG -> dự phòng sinh EMVCo local)
    // Tránh lỗi Telegram 400 Bad Request do VietQR trả về định dạng image/svg+xml không được hỗ trợ bởi sendPhoto.
    const sendQrPhoto = (ctx, paymentKey, qrUrl, amount, captionOverride = null) => {
        (async () => {
            const caption = captionOverride || `${iconOf("OPEN_QR")} QR chuyển khoản — ${formatPrice(amount)}`;
            if (!isPaymentMessageActive(ctx.chat.id, paymentKey)) return;

            // Nếu URL không phải từ vietqr.io (ví dụ USDT hoặc static image), thử để Telegram tự fetch trước
            const isVietQr = typeof qrUrl === "string" && qrUrl.includes("vietqr.io");
            if (!isVietQr && typeof qrUrl === "string" && qrUrl.startsWith("http")) {
                try {
                    const qrMsg = await ctx.replyWithPhoto(qrUrl, { caption });
                    if (isPaymentMessageActive(ctx.chat.id, paymentKey)) rememberPaymentMessage(ctx, paymentKey, qrMsg);
                    return;
                } catch (e) {
                    console.log("[sendQrPhoto] Telegram fetch URL lỗi, thử tải buffer:", e.message);
                }
            }

            try {
                let qrBuffer = _qrBufferCache.get(qrUrl);
                if (!qrBuffer) {
                    qrBuffer = await fetchVietQrImageBuffer(qrUrl, { amount });
                    if (qrBuffer) {
                        _qrBufferCache.set(qrUrl, qrBuffer);
                        if (_qrBufferCache.size > 200) _qrBufferCache.delete(_qrBufferCache.keys().next().value);
                    }
                }
                if (!qrBuffer) {
                    // Mọi nguồn ảnh QR đều chết — không được im lặng: khách phải
                    // vẫn có đường mở QR (link) thay vì tưởng bot hỏng.
                    console.warn("[sendQrPhoto] Không tải được ảnh QR từ mọi nguồn:", qrUrl);
                    if (isPaymentMessageActive(ctx.chat.id, paymentKey) && typeof qrUrl === "string" && qrUrl.startsWith("http")) {
                        const lang = getLang(ctx);
                        const text = lang === "en"
                            ? `⚠️ QR image unavailable — open the QR here:\n${qrUrl}`
                            : `⚠️ Không tải được ảnh QR — mở QR tại đây:\n${qrUrl}`;
                        const fallbackMsg = await ctx.reply(text).catch(() => null);
                        if (fallbackMsg) rememberPaymentMessage(ctx, paymentKey, fallbackMsg);
                    }
                    return;
                }
                if (!isPaymentMessageActive(ctx.chat.id, paymentKey)) return;
                const qrMsg = await ctx.replyWithPhoto({ source: qrBuffer, filename: "vietqr.png" }, { caption });
                if (isPaymentMessageActive(ctx.chat.id, paymentKey)) rememberPaymentMessage(ctx, paymentKey, qrMsg);
            } catch (e) {
                console.log("[sendQrPhoto] Gửi QR buffer thất bại:", e.message);
            }
        })();
    };

    const sendGeneratedQrPhoto = async (ctx, paymentKey, qrText, caption) => {
        if (!isPaymentMessageActive(ctx.chat.id, paymentKey)) return null;
        const withTimeout = (promise, ms = 8000) => Promise.race([
            promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
        ]);
        // Ưu tiên buffer sinh LOCAL: nhanh, không phụ thuộc độ trễ của QR server ngoài.
        try {
            const qrBuffer = await getQrBuffer(qrText);
            if (!isPaymentMessageActive(ctx.chat.id, paymentKey)) return null;
            const qrMsg = await withTimeout(ctx.replyWithPhoto({ source: qrBuffer, filename: "usdt-qr.png" }, { caption }));
            if (isPaymentMessageActive(ctx.chat.id, paymentKey)) rememberPaymentMessage(ctx, paymentKey, qrMsg);
            return qrMsg;
        } catch (localError) {
            console.log("[sendGeneratedQrPhoto] Gửi QR local lỗi, thử URL ngoài:", localError.message);
        }
        if (!isPaymentMessageActive(ctx.chat.id, paymentKey)) return null;
        try {
            const qrMsg = await withTimeout(ctx.replyWithPhoto(buildExternalQrUrl(qrText), { caption }), 12000);
            if (isPaymentMessageActive(ctx.chat.id, paymentKey)) rememberPaymentMessage(ctx, paymentKey, qrMsg);
            return qrMsg;
        } catch (error) {
            console.log("[sendGeneratedQrPhoto] Tạo/gửi QR lỗi:", error.message);
            return null;
        }
    };

    const buildExternalQrUrl = (qrText) => {
        const size = "360x360";
        return `https://api.qrserver.com/v1/create-qr-code/?size=${size}&margin=12&data=${encodeURIComponent(qrText)}`;
    };

    const buildCryptoQrPayload = (checkout) =>
        `USDT ${checkout.networkLabel}\nAddress: ${checkout.address}\nAmount: ${checkout.amountToken.toFixed(6)} USDT`;

    const cryptoUi = (lang = "vi") => ({
        vi: {
            openQr: "Mở QR USDT",
            check: "Tôi đã chuyển USDT, kiểm tra",
            cancel: "Hủy đơn",
            backWallet: "Quay lại ví",
            qrCaption: (network, amount) => `QR ví ${network} - chuyển đúng ${amount} USDT`,
            creating: "⏳ Đang tạo thanh toán USDT...",
            checking: `${iconOf("STATUS_CHECKING")} Đang kiểm tra USDT...`,
            checkTooSoon: "⏳ Vừa kiểm tra xong, chờ vài giây rồi bấm lại nhé.",
            notConfigured: (network) => `Nạp USDT ${cryptoNetworkLabel(network)} chưa được cấu hình. Vui lòng chọn nạp ngân hàng hoặc liên hệ admin.`,
            depositTitle: (network) => `Nạp ví bằng USDT ${cryptoNetworkLabel(network)}`,
            enterAmount: "Nhập số USDT muốn nạp vào ví.",
            minAmount: (min) => `Tối thiểu: <b>${min} USDT</b>`,
            example: "Ví dụ: <code>10</code> hoặc <code>10.5</code>",
            note: "Bot sẽ quy đổi sang VND để cộng vào ví theo tỷ giá USDT/VND thị trường hiện tại.",
            invalidAmount: (min) => `Số tiền không hợp lệ. Tối thiểu ${min} USDT. Vui lòng nhập lại:`,
            maxAmount: (max) => `Số tiền vượt mức tối đa ${max.toFixed(2)} USDT mỗi lần nạp. Vui lòng nhập lại:`,
        },
        en: {
            openQr: "Open USDT QR",
            check: "I sent USDT, check",
            cancel: "Cancel order",
            backWallet: "Back to wallet",
            qrCaption: (network, amount) => `${network} wallet QR - send exactly ${amount} USDT`,
            creating: "⏳ Creating USDT payment...",
            checking: `${iconOf("STATUS_CHECKING")} Checking USDT...`,
            checkTooSoon: "⏳ Just checked. Please wait a few seconds and tap again.",
            notConfigured: (network) => `USDT ${cryptoNetworkLabel(network)} top-up is not configured. Please use bank top-up or contact support.`,
            depositTitle: (network) => `Top up wallet with USDT ${cryptoNetworkLabel(network)}`,
            enterAmount: "Enter the USDT amount you want to top up.",
            minAmount: (min) => `Minimum: <b>${min} USDT</b>`,
            example: "Example: <code>10</code> or <code>10.5</code>",
            note: "The bot converts it to VND wallet balance using the current USDT/VND market rate.",
            invalidAmount: (min) => `Invalid amount. Minimum is ${min} USDT. Please enter again:`,
            maxAmount: (max) => `Amount exceeds the maximum ${max.toFixed(2)} USDT per top-up. Please enter again:`,
        },
        zh: {
            openQr: "打开 USDT 二维码",
            check: "我已转 USDT，检查",
            cancel: "取消订单",
            backWallet: "返回钱包",
            qrCaption: (network, amount) => `${network} 钱包二维码 - 请转入 ${amount} USDT`,
            creating: "⏳ 正在创建 USDT 支付...",
            checking: `${iconOf("STATUS_CHECKING")} 正在检查 USDT...`,
            checkTooSoon: "⏳ 刚刚已检查，请等几秒后再点击。",
            notConfigured: (network) => `USDT ${cryptoNetworkLabel(network)} 充值尚未配置。请使用银行充值或联系管理员。`,
            depositTitle: (network) => `使用 USDT ${cryptoNetworkLabel(network)} 充值钱包`,
            enterAmount: "请输入要充值的 USDT 数量。",
            minAmount: (min) => `最低：<b>${min} USDT</b>`,
            example: "例如：<code>10</code> 或 <code>10.5</code>",
            note: "机器人会按当前 USDT/VND 市场汇率换算为 VND 钱包余额。",
            invalidAmount: (min) => `金额无效。最低 ${min} USDT，请重新输入：`,
            maxAmount: (max) => `金额超过单次最高 ${max.toFixed(2)} USDT，请重新输入：`,
        },
    }[["vi", "en", "zh"].includes(lang) ? lang : "vi"]);

    // cleanReply = alias for sendMenu (backward compatibility)
    const cleanReply = sendMenu;

    // Helper to build dynamic main menu — nhận productCount từ ngoài, không query thêm
    const buildMainMenu = async (ctx) => {
        const [icons, iconIds, buttonStyles] = await Promise.all([getMenuIcons(), getMenuIconIds(), getMenuButtonStyles()]);
        return buildMainMenuKeyboard({ isAdmin: isAdmin(ctx.from.id), icons, iconIds, buttonStyles, lang: getLang(ctx) });
    };

    // Share icon fetch between buildMainMenu and getUserKeyboard when called together
    // Phải await cả iconIds — bàn phím reply dùng icon_custom_emoji_id, đọc cache
    // đồng bộ lúc nguội sẽ ra {} và Telegram cache bàn phím thiếu icon trên máy user.
    const getUserKeyboard = async (userId, iconsCache, lang = "vi", iconIdsCache, buttonStylesCache) => {
        const [icons, iconIds, buttonStyles] = await Promise.all([
            iconsCache || getMenuIcons(),
            iconIdsCache || getMenuIconIds(),
            buttonStylesCache || getMenuButtonStyles(),
        ]);
        const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "";
        const miniAppSessionToken = signReplyMiniAppToken(userId, botToken);
        return buildReplyKeyboard({
            isAdmin: isAdmin(userId),
            icons,
            iconIds,
            buttonStyles,
            miniAppSessionToken,
            lang,
        });
    };

    const _adminSet = new Set((process.env.ADMIN_IDS || "").split(",").filter(Boolean));
    const isAdmin = (userId) => _adminSet.has(String(userId));

    // ─── Flash sale: GIÁ LÀ THEO TỪNG KHÁCH ────────────────────────────────────────
    // Hai hàm này là chỗ DUY NHẤT quyết định "màn hình này hiện giá của ai".
    //
    // Admin LUÔN thấy giá gốc (§4): màn sửa giá trong /admin mà bị chính ưu đãi che
    // mất thì admin không biết mình đang sửa từ con số nào, và một lượt lưu sẽ ghim
    // giá giảm thành giá niêm yết cho MỌI khách.
    //
    // KHÔNG BAO GIỜ mutate product: `_productCache` ở trên và cache 30 phút của
    // category.js đều dùng lại cùng một object cho mọi khách. `applyFlashToProduct`
    // trả bản copy vì lý do đó.
    const flashCtx = (ctx) => ({ telegramId: ctx.from?.id, isAdmin: false });
    const flashProduct = (product, ctx) => applyFlashToProduct(product, ctx.from?.id, { isAdmin: false });
    const flashProductList = (products, ctx) => applyFlashToProducts(products, ctx.from?.id, { isAdmin: false });
    // Kế thừa icon danh mục (custom emoji hoặc emoji thường) cho sản phẩm nếu sản phẩm
    // không tự set iconEmojiId — giữ nguyên ưu tiên icon_overrides nếu admin từng cấu hình.
    const withResolvedProductIcon = async (product, iconSetting = null) => {
        if (!product) return product;
        let resolved = product;
        try {
            const iconOverrides = iconSetting?.value ? JSON.parse(iconSetting.value) : {};
            const ov = iconOverrides[product.id];
            if (typeof ov === "string" && ov && !String(resolved.iconEmojiId || "").trim()) {
                if (ov.startsWith("tg:")) {
                    resolved = { ...resolved, iconEmojiId: ov.slice(3) };
                } else if (!String(resolved.icon || "").trim()) {
                    resolved = { ...resolved, icon: ov };
                }
            }
        } catch {}
        if (!String(resolved.iconEmojiId || "").trim() && resolved.categoryId) {
            const categoriesById = await getCategoriesByIdMap().catch(() => new Map());
            const cat = categoriesById.get(resolved.categoryId) || null;
            if (cat) resolved = applyCategoryIconToProduct(resolved, cat);
        }
        return resolved;
    };
    // Một dòng giá, có gạch-ngang khi khách đang giữ ưu đãi. Dùng ở các màn prompt số
    // lượng và danh sách — những chỗ không đi qua productDetailMessage.
    const flashPriceHtml = (product, lang, flash) => (flash
        ? flashPricePair({ priceBefore: flash.priceBefore, priceAfter: product.price, currency: product.currency, lang, pct: flash.pct })
        : formatUsdPrimary(product.price, product.currency, { lang, rate: liveUsdVndRate() }));

    // ============================================
    // ONBOARDING GATE — yêu cầu tham gia nhóm/kênh
    // ============================================
    const GROUP_LINK = process.env.REQUIRED_GROUP_URL || process.env.SUPPORT_CHANNEL_URL || "https://t.me/vpluschannelkh";
    // Mặc định FAIL-CLOSED: nếu bot không kiểm tra được (chưa là admin của nhóm) thì
    // CHẶN, buộc chủ shop phải thêm bot làm admin. Đặt GROUP_GATE_FAILOPEN=true để cho qua.
    const GROUP_GATE_FAILOPEN = process.env.GROUP_GATE_FAILOPEN === "true";
    // Mặc định admin KHÔNG được bỏ qua cổng (để test được + admin vốn đã ở trong nhóm).
    // Đặt GROUP_GATE_ADMIN_BYPASS=true nếu muốn admin luôn bỏ qua.
    const GROUP_GATE_ADMIN_BYPASS = process.env.GROUP_GATE_ADMIN_BYPASS === "true";
    const ONBOARDING_FLOW_VERSION = 2;

    // Kiểm tra user đã là thành viên nhóm/kênh bắt buộc chưa (ưu tiên cache từ chat_member push).
    const isGroupMember = async (userId, { forceFresh = false } = {}) => {
        if (!REQUIRE_GROUP_JOIN || !REQUIRED_GROUP) return true;
        if (GROUP_GATE_ADMIN_BYPASS && isAdmin(userId)) return true;
        if (!forceFresh) {
            const cached = groupMemberCache.get(userId);
            if (cached !== undefined) return cached.isMember;
        }
        try {
            const member = await bot.telegram.getChatMember(REQUIRED_GROUP, userId);
            const ok = isChatMemberActiveStatus(member);
            groupMemberCache.set(userId, ok);
            return ok;
        } catch (e) {
            console.error(`[group-gate] KHÔNG kiểm tra được thành viên ${REQUIRED_GROUP}: ${e.message}. ` +
                `Bot PHẢI là ADMIN của nhóm/kênh này. ${GROUP_GATE_FAILOPEN ? "Tạm cho qua (FAILOPEN=true)." : "Đang CHẶN (đặt GROUP_GATE_FAILOPEN=true để cho qua)."}`);
            return GROUP_GATE_FAILOPEN;
        }
    };

    const buildJoinKeyboard = (lang) => Markup.inlineKeyboard([
        [iconUrlBtn("JOIN_GROUP", t("joinGroupButton", lang), GROUP_LINK)],
        [navBtn("VERIFY_JOIN", t("joinedButton", lang), "VERIFY_JOIN")],
    ]);

    const showLanguageGate = async (ctx) => {
        const languages = getLanguages();
        await ctx.reply(t("selectLanguage", getLang(ctx)), Markup.inlineKeyboard(
            languages.map((l) => [Markup.button.callback(l.name, `ONBOARD_LANG:${l.code}`)])
        ));
    };

    const showJoinGate = async (ctx, { edit = false } = {}) => {
        const lang = getLang(ctx);
        const text = `${t("joinGroupTitle", lang)}\n${DIVIDER}\n${t("joinGroupPrompt", lang)}`;
        const kb = buildJoinKeyboard(lang);
        if (edit && ctx.callbackQuery) return editMenu(ctx, text, { parse_mode: "HTML", ...kb });
        return ctx.reply(text, { parse_mode: "HTML", ...kb });
    };

    // ── Quà mời bạn ─────────────────────────────────────────────────────────
    // Mời 1 người → CẢ HAI bên nhận một API key miễn phí (mặc định 20M token,
    // hạn 1 ngày). Phát khi người ĐƯỢC MỜI qua xong cổng onboarding — vào bằng
    // link ref rồi bỏ đi giữa chừng thì không có quà.
    const REFERRAL_REWARD_COPY = {
        vi: {
            inviterTitle: "Mời bạn thành công!",
            inviterIntro: (who) => `${who} vừa vào bot bằng link giới thiệu của bạn. Quà của bạn:`,
            inviteeNote: "Quà mời bạn — người giới thiệu bạn cũng nhận một key tương tự.",
            someone: "Một người bạn",
        },
        en: {
            inviterTitle: "Referral successful!",
            inviterIntro: (who) => `${who} just joined the bot with your referral link. Your reward:`,
            inviteeNote: "Referral gift — the person who invited you got the same key.",
            someone: "A friend",
        },
        zh: {
            inviterTitle: "推荐成功！",
            inviterIntro: (who) => `${who} 刚通过您的推荐链接进入机器人。您的奖励：`,
            inviteeNote: "推荐礼物 — 邀请您的人也获得了同样的密钥。",
            someone: "一位朋友",
        },
    };
    const referralRewardCopy = (lang) => REFERRAL_REWARD_COPY[lang] || REFERRAL_REWARD_COPY.vi;

    /** "1 ngày" / "1 day(s)" / "1 天"; 0 ngày = key chỉ hết khi cạn quota. */
    const rewardDaysText = (lang, days) => {
        const table = days > 0
            ? { vi: `${days} ngày`, en: `${days} day(s)`, zh: `${days} 天` }
            : { vi: "không hết hạn", en: "no expiry", zh: "无期限" };
        return table[lang] || table.vi;
    };

    const sendReferralKey = (ctx, reward, { header = "", note = null } = {}) => {
        const text = apiKeyMessage({
            key: reward.key,
            quotaTokens: reward.quotaTokens,
            rpm: reward.rpm,
            expiresAt: reward.expiresAt,
            models: reward.models,
            endpoint: reward.endpoint,
            usageUrl: reward.usageUrl,
            kind: "gift",
            note,
            lang: reward.language,
            icon: iconOf,
        });
        return ctx.telegram.sendMessage(reward.telegramId, header ? `${header}\n\n${text}` : text, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...buildApiKeyDeliveredKeyboard({ lang: reward.language, docUrl: reward.docUrl }),
        });
    };

    const isReferralChannelMember = async (userId) => {
        const cfg = await getReferralConfig().catch(() => null);
        const targetGroup = cfg?.channelId || REQUIRED_GROUP;
        if (!targetGroup) return true;
        if (GROUP_GATE_ADMIN_BYPASS && isAdmin(userId)) return true;
        try {
            const member = await bot.telegram.getChatMember(targetGroup, userId);
            const status = member?.status;
            if (status === "restricted") return member?.is_member !== false;
            return ["creator", "administrator", "member"].includes(status);
        } catch (e) {
            console.error(
                `[referral-channel] KHÔNG kiểm tra được thành viên ${targetGroup}: ${e.message}. ` +
                `Bot cần quyền ADMIN trong kênh này.`
            );
            return GROUP_GATE_FAILOPEN;
        }
    };

    const referralBot = createReferralBotModule({
        getLang,
        editMenu,
        cleanReply,
        safeDelete,
        getBotInfo,
        isGroupMember: isReferralChannelMember,
        iconOf,
        iconBtn,
        navBtn,
        iconUrlBtn,
        buildApiKeyDeliveredKeyboard,
        formatUsdPrimary,
        liveUsdVndRate,
        MENU_KEYWORDS: () => MENU_KEYWORDS,
    });

    // KHÔNG await ở call-site: xử lý Welcome Key + Age Gate + Cộng điểm + Referral Key 30d chạy nền
    const deliverReferralRewards = async (ctx) => {
        await referralBot.runAndDeliverOnboarding(ctx);
    };

    async function handleWebLoginStartParam(ctx, token) {
        const ch = webLoginStore.getChallenge(token);
        if (!ch) {
            await ctx.reply("⌛ Yêu cầu đăng nhập Web đã hết hạn hoặc không hợp lệ. Vui lòng quay lại trình duyệt và bấm Đăng nhập lại.", {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([[navBtn("NAV_HOME", userUi(getLang(ctx)).backHome, "HOME")]]),
            }).catch(() => {});
            return;
        }
        await ctx.reply(
            `🔐 <b>Xác nhận đăng nhập Web Storefront</b>\n${DIVIDER}\nBấm xác nhận bên dưới để đồng bộ tài khoản, số dư Ví, đơn hàng và <b>API Key của bạn</b> lên trình duyệt Web.\n\n<i>Nếu không phải bạn yêu cầu, hãy bấm Hủy bỏ.</i>`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback("✅ Xác nhận đăng nhập Web", `WEBLOGIN_OK:${token}`)],
                    [Markup.button.callback("❌ Hủy bỏ", `WEBLOGIN_NO:${token}`)],
                ]),
            },
        );
    }

    // Sau khi qua cổng onboarding → hiện menu chính + reply keyboard.
    const finishOnboarding = async (ctx) => {
        ctx.session.onboarded = true;
        ctx.session.onboardingFlowVersion = ONBOARDING_FLOW_VERSION;
        ctx.session.groupVerifiedAt = Date.now();
        const startParam = ctx.session.pendingStartParam;
        ctx.session.pendingStartParam = null;
        const lang = getLang(ctx);
        // Đảm bảo User đã tồn tại trong DB kể cả khi khách nhắn chữ bất kỳ trước /start
        await getOrCreateUser(ctx.from).catch(() => null);
        // Quà mời bạn — chạy nền, không chặn menu (xem deliverReferralRewards).
        deliverReferralRewards(ctx).catch(() => {});
        // getUserKeyboard chạy song song với showMainMenu — hai việc độc lập,
        // trước đây chờ tuần tự làm chậm thêm 1 round-trip DB.
        const [, replyKbd] = await Promise.all([
            showMainMenu(ctx, { forceNew: true }),
            getUserKeyboard(ctx.from.id, null, lang),
        ]);
        // Câu ngắn để đính bàn phím dưới — chỉ gửi khi client chưa có đúng bản mới nhất.
        await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang, { force: true });

        const spLower = String(startParam || "").toLowerCase();
        if (spLower === "key1b") {
            await referralBot.showKey1bIntro(ctx, { edit: false });
            return;
        }
        if (spLower === "apikey") {
            await apikeyShowStore(ctx, { edit: false });
            return;
        }
        if (spLower === "mykey") {
            const { text, kb } = await buildMyKeysScreen(ctx);
            await sendMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...kb });
            return;
        }
        if (spLower === "ref") {
            await referralBot.showReferralMenu(ctx, { edit: false });
            return;
        }
        if (spLower === "wallet") {
            const [balance, presets] = await Promise.all([getBalance(ctx.from.id), getDepositPresets()]);
            await sendMenu(ctx, walletMessage(balance, { lang }), {
                parse_mode: "HTML",
                ...buildWalletKeyboard(presets, { lang }),
            });
            return;
        }
        if (startParam?.startsWith("weblogin_")) {
            await handleWebLoginStartParam(ctx, startParam.slice("weblogin_".length));
            return;
        }

        if (startParam?.startsWith("flash_")) {
            const saleId = startParam.slice("flash_".length);
            await navigateToFlashSale(ctx, saleId, { edit: false });
            return;
        }

        if (startParam?.startsWith("product_")) {
            const productId = startParam.replace("product_", "");
            const product = await prisma.product.findUnique({ where: { id: productId } }).catch(() => null);
            // Đơn API key dùng Product ẩn (code=__API_KEY__, isActive=false). Link
            // "Mua API key" trong tin broadcast/kênh phải mở CỬA HÀNG API KEY.
            if (product && (product.code === "__API_KEY__" || product.deliveryMode === "API_KEY")) {
                await apikeyShowStore(ctx, { edit: false });
                return;
            }
            if (await isProductSellable(product)) {
                const [stockCount, soldCount, iconSetting2] = await Promise.all([
                    getProductLiveStock(product),
                    getCachedSoldCount(product.id),
                    getCachedIconOverrides(),
                ]);
                const resolvedProduct = await withResolvedProductIcon(product, iconSetting2);
                const productDisplay = await flashProduct(resolvedProduct, ctx);
                const lang = getLang(ctx);
                const inStock = isProductInStock(product, stockCount);
                const inputReqs = inStock && productDisplay.price > 0 ? getApiPurchaseRequirements(product) : null;
                await ctx.reply(
                    productDetailMessage({ product: productDisplay, stockCount, soldCount: soldCount + (product.soldFake || 0), lang, flash: flashViewOf(productDisplay) }),
                    {
                        parse_mode: "HTML",
                        ...buildProductDetailKeyboard({
                            productId: product.id,
                            inStock,
                            categoryId: product.categoryId,
                            stockCount,
                            deliveryMode: product.deliveryMode,
                            promptMode: Boolean(inputReqs),
                            lang,
                        }),
                    },
                );
                if (inputReqs) await promptApiCustomerInput(ctx, product, inputReqs, lang);
                return;
            }
            // Hàng đã tắt: báo rõ thay vì im lặng. Hàng unlisted không rơi vào đây.
            if (productId) {
                await ctx.reply(userUi(getLang(ctx)).productUnavailable).catch(() => {});
            }
        }
    };

    // Middleware chặn toàn cục: user CHƯA vào nhóm không dùng được bất kỳ chức năng
    // nào (kể cả bấm nút reply keyboard cũ). Chỉ cho phép /start và các nút onboarding.
    const GROUP_VERIFY_TTL = 24 * 60 * 60 * 1000; // 24h cache trong session
    bot.use(async (ctx, next) => {
        if (!REQUIRE_GROUP_JOIN || !REQUIRED_GROUP) return next();
        if (ctx.chat?.type && ctx.chat.type !== "private") return next(); // bỏ qua update từ nhóm/kênh
        if (!ctx.from) return next();
        if (GROUP_GATE_ADMIN_BYPASS && isAdmin(ctx.from.id)) return next();

        // Cho phép /start (tự xử lý cổng) và các callback onboarding
        const text = ctx.message?.text || "";
        if (text.startsWith("/start")) return next();
        const data = ctx.callbackQuery?.data || "";
        if (data.startsWith("ONBOARD_LANG:") || data === "VERIFY_JOIN") return next();

        // Chưa chọn ngôn ngữ → ép về luồng /start (chọn ngôn ngữ trước)
        if (!ctx.session?.langChosen) {
            await showLanguageGate(ctx).catch(() => {});
            return;
        }

        // Kiểm tra push cache trước: user vừa rời kênh bị chặn ngay, còn thành viên đang ở kênh qua 0ms
        const cachedMember = groupMemberCache.get(ctx.from.id);
        if (cachedMember?.isMember === false) {
            if (ctx.session) ctx.session.groupVerifiedAt = 0;
        } else if (cachedMember?.isMember === true) {
            if (ctx.session) ctx.session.groupVerifiedAt = Date.now();
            return next();
        }

        // Đã verify gần đây trong session → cho qua, khỏi gọi API
        const verifiedAt = ctx.session?.groupVerifiedAt || 0;
        if (verifiedAt && Date.now() - verifiedAt < GROUP_VERIFY_TTL) return next();

        if (await isGroupMember(ctx.from.id)) {
            if (ctx.session) ctx.session.groupVerifiedAt = Date.now();
            return next();
        }

        // Chưa vào nhóm → chặn và hiện cổng tham gia
        if (ctx.callbackQuery) {
            await ctx.answerCbQuery(t("notJoinedYet", getLang(ctx)), { show_alert: true }).catch(() => {});
        }
        await showJoinGate(ctx).catch(() => {});
    });

    // Cache productCount 60s to reduce DB queries on every menu open
    let _productCountCache = { count: 0, ts: 0 };
    const getCachedProductCount = async () => {
        if (Date.now() - _productCountCache.ts < 60000) return _productCountCache.count;
        try {
            const [rows, hiddenCategoryIds] = await Promise.all([
                prisma.product.findMany({
                    where: { isActive: true, unlisted: { not: true } },
                    select: { id: true, categoryId: true },
                }),
                getHiddenCategoryIds().catch(() => new Set()),
            ]);
            const count = filterProductsByVisibleCategories(rows, hiddenCategoryIds).length;
            _productCountCache = { count, ts: Date.now() };
            return count;
        } catch {
            return _productCountCache.count;
        }
    };

    // Cache product detail 120s
    const _productCache = new Map();
    const getCachedProduct = async (productId) => {
        const entry = _productCache.get(productId);
        if (entry && Date.now() - entry.ts < 120000) return entry.value;
        const product = await prisma.product.findUnique({ where: { id: productId }, include: { category: true } });
        if (product) _productCache.set(productId, { value: product, ts: Date.now() });
        return product;
    };
    const invalidateProductCache = (productId) => { if (productId) _productCache.delete(productId); else _productCache.clear(); };

    const cacheProductImageFileId = (product, msg) => {
        if (!product?.id || product.imageFileId || !product.imageUrl) return;
        const photos = msg?.photo;
        const fileId = Array.isArray(photos) && photos.length ? photos[photos.length - 1]?.file_id : null;
        if (!fileId) return;
        prisma.product.update({
            where: { id: product.id },
            data: { imageFileId: fileId },
        }).then(() => {
            invalidateProductCache(product.id);
            invalidateCategoryCache();
        }).catch(() => {});
    };

    const sendReplyKeyboardIfNeeded = async (ctx, replyKbd, lang, { force = false } = {}) => {
        const ver = computeReplyKeyboardVersion(replyKbd);
        if (!force && ctx.session?.onboarded && ctx.session?.replyKbdVer === ver) {
            return;
        }
        await ctx.reply(userUi(lang).quickMenuReady(ctx.from.first_name), { parse_mode: "HTML", ...replyKbd }).catch(() => {});
        if (ctx.session) ctx.session.replyKbdVer = ver;
    };

    // Cache icon_overrides setting 5 min (changes only when admin edits icons)
    let _iconOverridesCache = { value: null, ts: 0 };
    const getCachedIconOverrides = async () => {
        if (Date.now() - _iconOverridesCache.ts < 300000) return _iconOverridesCache.value;
        const setting = await prisma.setting.findUnique({ where: { key: 'icon_overrides' } }).catch(() => null);
        _iconOverridesCache = { value: setting, ts: Date.now() };
        return setting;
    };

    // Cache sold quantity sum per product 60s
    const _soldCountCache = new Map();
    const getCachedSoldCount = async (productId) => {
        const entry = _soldCountCache.get(productId);
        if (entry && Date.now() - entry.ts < 60000) return entry.value;
        const count = prisma.order.aggregate
            ? Number((await prisma.order.aggregate({
                where: { productId, status: { in: ["PAID", "DELIVERED"] } },
                _sum: { quantity: true },
            }))?._sum?.quantity) || 0
            : await prisma.order.count({ where: { productId, status: { in: ["PAID", "DELIVERED"] } } });
        _soldCountCache.set(productId, { value: count, ts: Date.now() });
        return count;
    };
    const invalidateSoldCountCache = (productId) => { if (productId) _soldCountCache.delete(productId); else _soldCountCache.clear(); };

    // ASYNC vì phải tra ưu đãi flash sale của CHÍNH khách này trước khi chốt giá.
    //
    // Giảm áp lên GIÁ NIÊM YẾT, TRƯỚC bước quy đổi VND — không phải sau. Lý do:
    // `processPaymentFlow` khoá tỷ giá lúc mua, và với hàng giá USD thì
    // `floor(giá_usd × %) × tỷ_giá` khác `floor(giá_vnd × %)`. Giảm trước khi quy đổi
    // thì cả hai đường (hiển thị và thu tiền) đều đi qua đúng một con số.
    const createPendingOrder = async (ctx, product, quantity) => {
        const flashed = await flashProduct(product, ctx);
        const usdVndRate = getUsdVndRate();
        const unitPriceVnd = toVndAmount(flashed.price, flashed.currency, { rate: usdVndRate });
        ctx.session.pendingOrder = {
            productId: flashed.id,
            productName: flashed.name,
            quantity,
            unitPrice: unitPriceVnd,
            amount: unitPriceVnd * quantity,
            currency: "VND",
            displayCurrency: flashed.currency,
            displayUnitPrice: Number(flashed.price),
            usdVndRate,
            requiresWalletTopup: isUsdCurrency(flashed.currency),
            discount: 0,
            finalAmount: unitPriceVnd * quantity,
            // Dấu vết flash sale. `flashListUnitPrice` là giá NIÊM YẾT để sau này tính
            // "💸 tổng tiền đã giảm" (§6) từ số thật, không phải từ ước lượng.
            flashPct: Number(flashed.flashPct) || 0,
            flashExpiresAt: flashed.flashOffer?.expiresAt || null,
            flashSaleId: flashed.flashOffer?.saleId || null,
            flashListUnitPrice: Number(flashed.priceBeforeFlash ?? flashed.price) || 0,
        };
        return ctx.session.pendingOrder;
    };

    const isProductSellable = async (product, { allowUnlisted = true } = {}) => {
        if (!product || !product.isActive) return false;
        if (allowUnlisted && product.unlisted) return true;
        const hiddenIds = await getHiddenCategoryIds().catch(() => new Set());
        return !isProductHiddenByCategory(product, hiddenIds);
    };

    const getProductLiveStock = async (product, { timeoutMs = 2000 } = {}) => {
        if (!product) return null;
        if (product.deliveryMode === "STOCK_LINES") return getStockCount(product.id);
        if (product.deliveryMode === "API_CALL") return getApiCallStockCount(product, { timeoutMs });
        return null;
    };

    const validateStockForQuantity = async (product, quantity, lang = "vi") => {
        const ui = userUi(lang);
        const [sellable, stockCount] = await Promise.all([
            isProductSellable(product),
            getProductLiveStock(product),
        ]);
        if (!sellable) {
            return { ok: false, message: ui.productUnavailable };
        }
        if (stockCount === null || stockCount === undefined) {
            return { ok: true, stockCount };
        }
        if (stockCount <= 0) {
            return { ok: false, message: t("productOutOfStock", lang) };
        }
        if (stockCount < quantity) {
            return { ok: false, message: ui.notEnoughStock(stockCount) };
        }
        return { ok: true, stockCount };
    };

    // Cache user count + offset 30 min
    let _userCountCache = { value: null, ts: 0 };
    const getCachedMemberCount = async () => {
        if (_userCountCache.value !== null && Date.now() - _userCountCache.ts < 1800000) return _userCountCache.value;
        try {
            const [total, offsetSetting] = await Promise.all([
                prisma.user.count(),
                prisma.setting.findUnique({ where: { key: "USER_COUNT_OFFSET" } }),
            ]);
            const offset = Number(offsetSetting?.value || 0) || 0;
            _userCountCache = { value: total + offset, ts: Date.now() };
        } catch { _userCountCache = { value: null, ts: Date.now() }; }
        return _userCountCache.value;
    };

    // Cache VIP display data per-user 30s — tránh query user mỗi lần mở/điều hướng menu.
    const getCachedVipDisplay = async (telegramId) => {
        const vipVer = getVipLevelsVersion();
        const tgKey = String(telegramId);
        const entry = _vipDisplayCache.get(tgKey);
        if (entry && entry.ver === vipVer && Date.now() - entry.ts < 30000) return entry.value;
        const cachedUser = userCache.get(`user:${tgKey}`);
        const [user, levels] = await Promise.all([
            cachedUser
                ? Promise.resolve(cachedUser)
                : prisma.user.findUnique({ where: { telegramId: tgKey }, select: { vipLevel: true, totalSpent: true } }),
            getVipLevels(),
        ]);
        let value = {};
        if (user && levels?.length) {
            const currentLevel = levels.find(l => l.level === user.vipLevel) || levels[0];
            const nextLevel = levels.find(l => l.level === (user.vipLevel ?? 0) + 1) || null;
            value = {
                vipEmoji: getVipEmoji(user.vipLevel ?? 0),
                vipName: currentLevel?.name || "Thường",
                totalSpent: user.totalSpent || 0,
                nextLevelName: nextLevel?.name || null,
                nextLevelMinSpent: nextLevel?.minSpent || 0,
            };
        }
        if (_vipDisplayCache.has(tgKey)) {
            _vipDisplayCache.delete(tgKey);
        } else if (_vipDisplayCache.size >= VIP_DISPLAY_CACHE_MAX) {
            const oldestKey = _vipDisplayCache.keys().next().value;
            if (oldestKey !== undefined) _vipDisplayCache.delete(oldestKey);
        }
        _vipDisplayCache.set(tgKey, { value, ts: Date.now(), ver: vipVer });
        return value;
    };

    const showMainMenu = async (ctx, { edit = false, forceNew = false } = {}) => {
        const [balance, productCount, keyboard, vipData, memberCount, refCfg, botInfo] = await Promise.all([
            getBalance(ctx.from.id).catch(() => 0),
            getCachedProductCount(),
            buildMainMenu(ctx),
            getCachedVipDisplay(ctx.from.id).catch(() => ({})),
            getCachedMemberCount().catch(() => null),
            getReferralConfig().catch(() => null),
            getBotInfo().catch(() => null),
        ]);
        const referralGuide = (refCfg?.enabled && isMenuActionVisibleSync("REFERRAL"))
            ? {
                ...refCfg,
                link: botInfo?.username ? getReferralLink(botInfo.username, ctx.from.id) : "",
            }
            : null;
        const text = mainMenuMessage({
            firstName: ctx.from.first_name || "bạn",
            balance,
            productCount,
            memberCount,
            lang: getLang(ctx),
            referralGuide,
            ...vipData,
        });

        if (!forceNew && (edit || ctx.callbackQuery)) {
            // Hiện menu NGAY (edit tại chỗ), dọn tin cũ chạy nền — không bắt user đợi
            // 2-4 round-trip xóa tin trước khi thấy phản hồi.
            const result = await editMenu(ctx, text, { disable_web_page_preview: true, ...keyboard });
            clearTemp(ctx).catch(() => {});
            clearPaymentMessages(ctx.chat.id).catch(() => {});
            return result;
        }

        return sendMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...keyboard });
    };

    // No products action
    bot.action("NO_PRODUCTS", async (ctx) => {
        await ctx.answerCbQuery(userUi(getLang(ctx)).noProductsAlert, { show_alert: true });
    });

    bot.action("SEARCH_PRODUCTS", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        await editMenu(ctx, searchPromptMessage(), {
            ...Markup.inlineKeyboard([
                [Markup.button.callback(userUi(lang).products, "LIST_PRODUCTS")],
                [Markup.button.callback(userUi(lang).menu, "BACK_HOME")],
            ]),
        });
    });

    bot.action("HOT_PRODUCTS", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const products = await prisma.product.findMany({
            where: { isActive: true, unlisted: { not: true }, price: { gt: 0 } },
            orderBy: { createdAt: "desc" },
            take: 6,
        });

        if (!products.length) {
            return editMenu(ctx, `<b>${uiText.newPackages}</b>\n${DIVIDER}\n${uiText.noNewPackages}`, {
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(uiText.products, "LIST_PRODUCTS")],
                    [Markup.button.callback(uiText.menu, "BACK_HOME")],
                ]),
            });
        }

        // Danh sách này CÓ hiện giá, nên khách giữ ưu đãi phải thấy giá của chính họ
        // ngay ở đây (§2). Bản gộp nên chỉ tốn hai query cho cả danh sách, không phải 2N.
        const categoriesById = await getCategoriesByIdMap().catch(() => new Map());
        const [pricedProducts, emojiById] = await Promise.all([
            flashProductList(products, ctx),
            getProductEmojis(products, { categoriesById }),
        ]);
        const lines = pricedProducts.map((product, index) => (Number(product.flashPct) > 0
            ? `<b>${index + 1}.</b> ${flashListLabel({
                name: product.name, priceAfter: product.price, currency: product.currency,
                pct: product.flashPct, lang,
            })}\n<s>${escapeHtml(formatUsdPrimary(product.priceBeforeFlash, product.currency, { lang, showEquivalent: false, rate: liveUsdVndRate() }))}</s>`
            : `<b>${index + 1}.</b> ${escapeHtml(product.name)}\n${formatUsdPrimary(product.price, product.currency, { lang, rate: liveUsdVndRate() })}`));
        await editMenu(ctx, `<b>${uiText.newPackages}</b>\n${DIVIDER}\n${lines.join("\n\n")}`, {
            ...Markup.inlineKeyboard([
                ...products.map((product) => {
                    const cat = product.categoryId ? categoriesById.get(product.categoryId) || null : null;
                    const { customEmojiId, unicodeIcon } = resolveProductButtonIcon(product, { emojiById, category: cat });
                    const rawName = String(product.name || "");
                    const label = unicodeIcon && !rawName.trimStart().startsWith(unicodeIcon)
                        ? `${unicodeIcon} ${truncateText(rawName, 53)}`
                        : truncateText(rawName, 56);
                    const btn = { text: label, callback_data: `product:${product.id}` };
                    if (customEmojiId) btn.icon_custom_emoji_id = customEmojiId;
                    return [btn];
                }),
                [Markup.button.callback(uiText.products, "LIST_PRODUCTS")],
                [Markup.button.callback(uiText.menu, "BACK_HOME")],
            ]),
        });
    });

    bot.action("ALL_PRODUCTS", async (ctx) => {
        await answerCallback(ctx);
        const ui = await renderAllProducts(1, { lang: getLang(ctx), ...flashCtx(ctx) });
        await editMenu(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
    });

    bot.action(/^all_products:(\d+)$/i, async (ctx) => {
        await answerCallback(ctx);
        const ui = await renderAllProducts(Number(ctx.match[1]), { lang: getLang(ctx), ...flashCtx(ctx) });
        await editMenu(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
    });

    bot.action(/^all_products_refresh:(\d+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        const toast = lang === "en" ? "🔄 Stock refreshed" : lang === "zh" ? "🔄 库存已刷新" : "🔄 Đã làm mới tồn kho";
        await answerCallback(ctx, toast);
        const ui = await renderAllProducts(Number(ctx.match[1]), { lang, ...flashCtx(ctx), forceRefresh: true });
        await editMenu(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
    });

    // /start command — show reply keyboard + category list with optional banner
    bot.start(async (ctx) => {
        const startParam = ctx.message.text.split(" ")[1];
        const parsedRef = parseReferralStartParam(startParam);
        const referralParam = parsedRef ? startParam : null;
        // getOrCreateUser đã trả về user (có cache) — hỗ trợ cả ref<telegramId> và ref_<code>
        const existingUser = await getOrCreateUser(ctx.from, referralParam).catch(() => null);
        if (existingUser?.language && !ctx.session.language) {
            ctx.session.language = existingUser.language;
        }
        ctx.session.pendingStartParam = startParam || null;
        if (ctx.session.onboardingFlowVersion !== ONBOARDING_FLOW_VERSION) {
            ctx.session.langChosen = false;
            ctx.session.onboarded = false;
            ctx.session.groupVerifiedAt = 0;
        }

        // ── Cổng onboarding ─────────────────────────────────────────────
        // 1) Mở đầu onboarding: chọn ngôn ngữ (VI/EN/ZH).
        // 2) Sau khi chọn ngôn ngữ: yêu cầu tham gia nhóm bằng ngôn ngữ đó.
        // 3) Xác minh xong mới vào menu.
        if (!ctx.session.onboarded && !ctx.session.langChosen) {
            await safeDelete(ctx, ctx.message.message_id);
            return showLanguageGate(ctx);
        }
        const START_GROUP_VERIFY_TTL = 5 * 60 * 1000;
        const skipStartGroupCheck = Boolean(
            ctx.session.onboarded
            && ctx.session.groupVerifiedAt
            && Date.now() - ctx.session.groupVerifiedAt < START_GROUP_VERIFY_TTL
        );
        if (!skipStartGroupCheck && !(await isGroupMember(ctx.from.id))) {
            await safeDelete(ctx, ctx.message.message_id);
            return showJoinGate(ctx);
        }
        ctx.session.onboarded = true;
        ctx.session.onboardingFlowVersion = ONBOARDING_FLOW_VERSION;
        ctx.session.groupVerifiedAt = Date.now();

        // Quà mời bạn — chạy nền. Truyền user đã fetch để KHỎI query lại: người
        // không có referredBy thoát ngay, /start của khách cũ không tốn thêm gì.
        if (existingUser) deliverReferralRewards(ctx, existingUser).catch(() => {});

        const spLower = String(startParam || "").toLowerCase();
        if (spLower === "key1b") {
            const lang = getLang(ctx);
            const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            await referralBot.showKey1bIntro(ctx, { edit: false });
            return;
        }
        if (spLower === "apikey") {
            const lang = getLang(ctx);
            const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            await apikeyShowStore(ctx, { edit: false });
            return;
        }
        if (spLower === "mykey") {
            const lang = getLang(ctx);
            const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            const { text, kb } = await buildMyKeysScreen(ctx);
            await sendMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...kb });
            return;
        }
        if (spLower === "ref") {
            const lang = getLang(ctx);
            const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            await referralBot.showReferralMenu(ctx, { edit: false });
            return;
        }
        if (spLower === "wallet") {
            const lang = getLang(ctx);
            const [replyKbd, balance, presets] = await Promise.all([
                getUserKeyboard(ctx.from.id, null, lang),
                getBalance(ctx.from.id),
                getDepositPresets(),
            ]);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            await sendMenu(ctx, walletMessage(balance, { lang }), {
                parse_mode: "HTML",
                ...buildWalletKeyboard(presets, { lang }),
            });
            return;
        }
        if (startParam?.startsWith("weblogin_")) {
            const lang = getLang(ctx);
            const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            await handleWebLoginStartParam(ctx, startParam.slice("weblogin_".length));
            return;
        }

        if (startParam?.startsWith("flash_")) {
            const saleId = startParam.slice("flash_".length);
            const lang = getLang(ctx);
            const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
            await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
            await navigateToFlashSale(ctx, saleId, { edit: false });
            return;
        }
        // Deep link: /start product_PRODUCTID → mở thẳng sản phẩm
        if (startParam?.startsWith("product_")) {
            const productId = startParam.replace("product_", "");
            const product = await prisma.product.findUnique({ where: { id: productId } }).catch(() => null);
            // Đơn API key dùng Product ẩn (code=__API_KEY__, isActive=false). Link
            // "Mua API key" trong tin broadcast/kênh phải mở CỬA HÀNG API KEY.
            if (product && (product.code === "__API_KEY__" || product.deliveryMode === "API_KEY")) {
                const lang = getLang(ctx);
                const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
                await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
                await apikeyShowStore(ctx, { edit: false });
                return;
            }
            if (await isProductSellable(product)) {
                const lang = getLang(ctx);
                const replyKbd = await getUserKeyboard(ctx.from.id, null, lang);
                await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
                const [stockCount, soldCount, iconSetting2] = await Promise.all([
                    getProductLiveStock(product),
                    getCachedSoldCount(product.id),
                    getCachedIconOverrides(),
                ]);
                const inStock = isProductInStock(product, stockCount);
                let productDisplay2 = await withResolvedProductIcon(product, iconSetting2);
                productDisplay2 = await flashProduct(productDisplay2, ctx);
                const inputReqs2 = inStock && productDisplay2.price > 0 ? getApiPurchaseRequirements(product) : null;
                const text = productDetailMessage({ product: productDisplay2, stockCount, soldCount: soldCount + (product.soldFake || 0), lang, flash: flashViewOf(productDisplay2) });
                const keyboard = buildProductDetailKeyboard({ productId: product.id, inStock, categoryId: product.categoryId, stockCount, deliveryMode: product.deliveryMode, promptMode: Boolean(inputReqs2), lang });
                const imageSource2 = product.imageFileId || product.imageUrl;
                if (imageSource2) {
                    try {
                        const caption = truncateHtmlCaption(text, 1000);
                        const msg = await ctx.replyWithPhoto(imageSource2, { caption, parse_mode: "HTML", ...keyboard });
                        getState(ctx.chat.id).lastMenuId = msg.message_id;
                        cacheProductImageFileId(product, msg);
                        if (inputReqs2) await promptApiCustomerInput(ctx, product, inputReqs2, lang);
                        return;
                    } catch {}
                }
                await sendMenu(ctx, text, { parse_mode: "HTML", ...keyboard });
                if (inputReqs2) await promptApiCustomerInput(ctx, product, inputReqs2, lang);
                return;
            }
            // Link trỏ tới hàng đã tắt: trước đây bot im lặng hoàn toàn, khách không
            // biết vì sao bấm link mà không có gì xảy ra. Hàng unlisted KHÔNG rơi vào
            // đây (vẫn isActive=true) — chỉ hàng bị tắt thật.
            if (productId) {
                await ctx.reply(userUi(getLang(ctx)).productUnavailable).catch(() => {});
            }
        }

        // Dọn tin cũ chạy nền bằng 1 call deleteMessages — không bắt user đợi 4 round-trip xóa trước khi thấy menu.
        const state = getState(ctx.chat.id);
        const oldMenuId = state.lastMenuId || null;
        state.lastMenuId = null;
        const staleStartIds = [
            ...state.tempMessages.splice(0),
            ...collectPaymentMessageIds(ctx.chat.id),
            oldMenuId,
            ctx.message?.message_id,
        ];
        safeDeleteBatch(ctx.telegram, ctx.chat.id, staleStartIds).catch(() => {});

        const lang = getLang(ctx);
        // Song song: getUserKeyboard (1 query DB) không phụ thuộc showMainMenu.
        const [, replyKbd] = await Promise.all([
            showMainMenu(ctx),
            getUserKeyboard(ctx.from.id, null, lang),
        ]);
        // Bỏ tin thứ 2 nếu khách đã có đúng ReplyKeyboard hiện tại (giảm ~50% thời gian /start).
        await sendReplyKeyboardIfNeeded(ctx, replyKbd, lang);
    });

    bot.action(/^WEBLOGIN_(OK|NO):([A-Za-z0-9_-]{12,48})$/, async (ctx) => {
        await answerCallback(ctx);
        const action = ctx.match[1];
        const token = ctx.match[2];

        if (action === "NO") {
            webLoginStore.reject(token);
            await ctx.editMessageText("❌ Đã hủy yêu cầu đăng nhập Web.", { parse_mode: "HTML" }).catch(() => {});
            return;
        }

        const user = await getOrCreateUser(ctx.from).catch(() => null);
        if (!user || user.isBanned === true) {
            await ctx.editMessageText("⛔ Tài khoản của bạn hiện không thể đăng nhập Web.", { parse_mode: "HTML" }).catch(() => {});
            return;
        }
        const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "";
        if (!botToken) {
            await ctx.editMessageText("⚠️ Máy chủ chưa cấu hình BOT_TOKEN.", { parse_mode: "HTML" }).catch(() => {});
            return;
        }
        const sessionToken = signTmaSessionToken(
            { telegramId: user.telegramId, isPremium: Boolean(user.isTelegramPremium) },
            botToken,
        );
        const approved = webLoginStore.approve(token, { telegramId: user.telegramId, sessionToken });
        if (!approved.ok) {
            await ctx.editMessageText("⌛ Yêu cầu đăng nhập Web đã hết hạn. Vui lòng bấm Đăng nhập lại trên trình duyệt.", { parse_mode: "HTML" }).catch(() => {});
            return;
        }
        await ctx.editMessageText(
            "✅ <b>Đã xác nhận đăng nhập Web thành công!</b>\n\nHãy quay lại trình duyệt — danh sách <b>Key của tôi</b>, số dư Ví & đơn hàng sẽ tự động hiện ngay.",
            { parse_mode: "HTML" },
        ).catch(() => {});
    });

    // /menu command — show main menu
    bot.command("menu", async (ctx) => {
        await showMainMenu(ctx);
    });

    // /api — Personal API key + docs
    const showApiInfo = async (ctx) => {
        const dbUser = await getOrCreateUser(ctx.from).catch(() => null);
        if (dbUser?.isBanned === true) {
            return ctx.reply("⛔ Tài khoản của bạn đã bị khóa bởi quản trị viên.");
        }
        const { getUserApiKey } = await import("./user-api.js");
        const { getOrCreateSellerKeyForUser } = await import("./seller-api.js");
        const telegramId = ctx.from.id;
        let userKey;
        try {
            const sellerKeyObj = await getOrCreateSellerKeyForUser({
                telegramId,
                name: ctx.from.first_name || "",
                username: ctx.from.username || "",
            }).catch((err) => {
                console.error("getOrCreateSellerKeyForUser error:", err.message);
                return null;
            });
            if (sellerKeyObj && sellerKeyObj.active === false) {
                return ctx.reply("⛔ API Key Seller của bạn hiện đang bị quản trị viên tạm khóa. Vui lòng liên hệ hỗ trợ.");
            }
            userKey = sellerKeyObj?.key || getUserApiKey(telegramId);
        } catch (error) {
            console.error("User API key unavailable:", error.message);
            return ctx.reply("API người dùng chưa được cấu hình. Vui lòng liên hệ admin.");
        }
        const publicBase = resolvePublicBaseUrl();
        const originLabel = publicBase || "https://domain-shop.com";
        const sellerBase = `${originLabel}/api/seller`;
        const userBase = `${originLabel}/api/user`;
        const balance = await getBalance(telegramId).catch(() => 0);

        const safeKey = escapeHtml(userKey);
        const safeSellerBase = escapeHtml(sellerBase);
        const safeUserBase = escapeHtml(userBase);
        const safeBalance = escapeHtml(formatCurrency(balance));

        const msg = `${iconOf("API_LINK")} <b>API SELLER — KẾT NỐI TỰ ĐỘNG CẤP KEY</b>
━━━━━━━━━━━━━━━━
🔑 <b>API Key Seller của bạn:</b>
<code>${safeKey}</code>
<i>(Chạm vào key trên để sao chép — Key này tự động liên kết với ví bot của bạn)</i>

💰 <b>Số dư ví bot:</b> <b>${safeBalance}</b>
🌐 <b>Base URL (Seller API):</b> <code>${safeSellerBase}</code>
🌐 <b>Base URL (Mua lẻ):</b> <code>${safeUserBase}</code>

⚡ <b>CẤP &amp; QUẢN LÝ KEY AI (<code>/api/seller</code>):</b>
• <code>GET  /profiles</code> — Bảng giá &amp; danh sách gói token
• <code>POST /keys</code> — <b>Tạo Key AI cho khách</b> <i>(Trừ ví tự động)</i>
• <code>GET  /keys</code> — Danh sách Key AI bạn đã cấp
• <code>GET  /keys/:id</code> — Chi tiết dung lượng token còn lại
• <code>PATCH /keys/:id</code> — <b>Gia hạn Token / Ngày</b> <i>(Trừ ví)</i>
• <code>PATCH /keys/:id/enabled</code> — Tạm khóa / Mở lại Key
• <code>DELETE /keys/:id</code> — Thu hồi Key
• <code>POST /giftcode/redeem</code> — Đổi mã quà tặng
• <code>GET  /me</code> hoặc <code>/balance</code> — Kiểm tra số dư ví

📦 <b>SẢN PHẨM KHÁC &amp; ĐƠN HÀNG (<code>/api/user</code>):</b>
• <code>GET  /products</code> — Danh sách sản phẩm thông thường
• <code>POST /purchase</code> — Mua tài khoản/thẻ bằng ví
• <code>GET  /orders</code> — Danh sách đơn hàng đã mua

💡 <b>Ví dụ tạo Key AI 1M Token (cURL):</b>
<code>curl -X POST "${safeSellerBase}/keys" \\
  -H "Authorization: Bearer ${safeKey}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "tokens": 1000000,
    "name": "DonHang_01",
    "validDays": 30
  }'</code>

<i>* Lưu ý: Hãy nạp tiền vào ví bot trước khi gọi API. Tiền được trừ tự động khi tạo key thành công; nếu lỗi provider, tiền tự động hoàn 100% vào ví.</i>`;

        const btns = [
            [
                Markup.button.callback("💰 Nạp tiền vào ví", "WALLET"),
                Markup.button.callback("🔑 Key AI của tôi", "APIKEY_MINE"),
            ],
        ];
        if (publicBase) {
            btns.push([
                Markup.button.url("📖 Tài liệu API đầy đủ", `${publicBase}/api/user/docs`),
            ]);
        }
        if (isAdmin(telegramId)) {
            btns.push([
                iconBtn("ADMIN_SELLER_API", "🛠 Quản trị Seller (Admin)", "ADMIN:SELLER_API"),
            ]);
        }

        await ctx.reply(msg, { parse_mode: "HTML", ...(btns.length ? Markup.inlineKeyboard(btns) : {}) });
    };

    bot.command("api", showApiInfo);

    // Handle API button — match any single emoji/icon prefix + "API"
    bot.hears(/^.{0,5}\s?API$/u, showApiInfo);


    bot.command("products", async (ctx) => {
        const ui = await renderCategoryList(1, { lang: getLang(ctx) });
        await sendMenu(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
    });

    const showMiniAppLauncher = async (ctx) => {
        const lang = getLang(ctx);
        const miniAppUrl = await getMiniAppUrl().catch(() => "");
        if (!miniAppUrl) {
            await showMainMenu(ctx);
            return;
        }
        const label = lang === "en" ? "Open Shop Mini App" : lang === "zh" ? "打开迷你商店" : "Mở Cửa Hàng Mini App";
        const promptText = lang === "en"
            ? "🛍 <b>Open Mini App Storefront</b>\nTap the button below to launch the interactive Mini App directly inside Telegram."
            : lang === "zh"
                ? "🛍 <b>打开迷你商店</b>\n点击下方按钮直接在 Telegram 内打开迷你商店。"
                : "🛍 <b>Mở Cửa Hàng Mini App</b>\nBấm nút bên dưới để mở giao diện cửa hàng trực quan ngay trong Telegram.";
        const styles = await getMenuButtonStyles();
        await ctx.reply(promptText, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconWebAppBtn("OPEN_MINI_APP", label, miniAppUrl, styles.OPEN_MINI_APP)]]),
        });
    };

    bot.command(["app", "miniapp", "shop"], showMiniAppLauncher);

    bot.command("product", async (ctx) => {
        const ui = await renderAllProducts(1, { lang: getLang(ctx), ...flashCtx(ctx) });
        await sendMenu(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
    });

    // /topup command — quick access to wallet top-up
    bot.command("topup", async (ctx) => {
        const lang = getLang(ctx);
        const [balance, presets] = await Promise.all([getBalance(ctx.from.id), getDepositPresets()]);
        await sendMenu(ctx, walletMessage(balance, { lang }), { parse_mode: "HTML", ...buildWalletKeyboard(presets, { lang }) });
    });

    // /orders command — show user's orders
    bot.command("orders", async (ctx) => {
        const lang = getLang(ctx);
        const telegramId = String(ctx.from.id);
        const orders = await prisma.order.findMany({
            where: { odelegramId: telegramId },
            include: { product: true },
            orderBy: { createdAt: "desc" },
            take: 20,
        });
        await sendMenu(ctx, ordersMessage(orders, { lang }), { parse_mode: "HTML", ...buildOrderListKeyboard(orders, { lang }) });
    });

    // /support command — show support screen
    bot.command("support", async (ctx) => {
        const lang = getLang(ctx);
        const adminUsername = process.env.ADMIN_TELEGRAM || "admin";
        await sendMenu(ctx, supportMessage(adminUsername, { lang }), { parse_mode: "HTML", ...buildSupportKeyboard(adminUsername, { lang }) });
    });

    // Back to home - edit current message
    bot.action("BACK_HOME", async (ctx) => {
        await answerCallback(ctx);
        delete ctx.session?.customQuantityProduct;
        await showMainMenu(ctx, { edit: true });
    });

    bot.action("main_menu", async (ctx) => {
        await answerCallback(ctx);
        await showMainMenu(ctx, { edit: true });
    });

    // Language selection
    bot.action("LANGUAGE", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const languages = getLanguages();

        await editMenu(
            ctx,
            t("selectLanguage", lang),
            Markup.inlineKeyboard([
                ...languages.map((l) => [Markup.button.callback(l.name, `SET_LANG:${l.code}`)]),
                [navBtn("NAV_BACK", t("back", lang), "BACK_HOME")],
            ])
        );
    });

    bot.action(/^SET_LANG:(.+)$/, async (ctx) => {
        await answerCallback(ctx);
        const newLang = ctx.match[1];
        ctx.session.language = newLang; // render dùng ngay từ session, không đợi DB

        // Lưu ngôn ngữ vào DB CHẠY NỀN — update thẳng theo telegramId (bỏ findUnique thừa),
        // không chặn việc hiện menu mới cho user.
        prisma.user.update({
            where: { telegramId: String(ctx.from.id) },
            data: { language: newLang },
        }).then(() => {
            userCache.invalidate(`user:${ctx.from.id}`);
        }).catch(() => {});

        await editMenu(
            ctx,
            t("languageChanged", newLang),
            Markup.inlineKeyboard([[navBtn("NAV_BACK", t("back", newLang), "BACK_HOME")]])
        );
        const replyKbd = await getUserKeyboard(ctx.from.id, null, newLang);
        await ctx.reply(t("languageChanged", newLang), { parse_mode: "HTML", ...replyKbd }).catch(() => {});
        if (ctx.session) ctx.session.replyKbdVer = computeReplyKeyboardVersion(replyKbd);
    });

    // Onboarding: chọn ngôn ngữ lần đầu → chuyển sang cổng tham gia nhóm.
    bot.action(/^ONBOARD_LANG:(.+)$/, async (ctx) => {
        await answerCallback(ctx);
        const newLang = ctx.match[1];
        ctx.session.language = newLang;
        ctx.session.langChosen = true;

        // Khởi tạo user + cập nhật ngôn ngữ song song với kiểm tra nhóm.
        const userUpdatePromise = getOrCreateUser(ctx.from)
            .then(() => prisma.user.update({
                where: { telegramId: String(ctx.from.id) },
                data: { language: newLang },
            }))
            .then(() => userCache.invalidate(`user:${ctx.from.id}`))
            .catch(() => {});

        const [, inGroup] = await Promise.all([
            userUpdatePromise,
            isGroupMember(ctx.from.id),
        ]);

        // Chưa vào nhóm → hiện cổng tham gia. Đã vào (hoặc không yêu cầu) → vào menu.
        if (!inGroup) {
            return showJoinGate(ctx, { edit: true });
        }
        deleteCurrentCallbackMessage(ctx).catch(() => {});
        await finishOnboarding(ctx);
    });

    // Onboarding: kiểm tra đã tham gia nhóm chưa.
    bot.action("VERIFY_JOIN", async (ctx) => {
        const lang = getLang(ctx);
        const alreadyPushedIn = groupMemberCache.get(ctx.from.id)?.isMember === true;
        if (!alreadyPushedIn && !(await isGroupMember(ctx.from.id, { forceFresh: true }))) {
            return ctx.answerCbQuery(t("notJoinedYet", lang), { show_alert: true }).catch(() => {});
        }
        // answerCbQuery + xoá tin cổng chạy nền: cả hai không ảnh hưởng nội dung
        // hiển thị tiếp theo, không cần bắt user đợi 2 round-trip Telegram.
        ctx.answerCbQuery(t("joinedOk", lang)).catch(() => {});
        deleteCurrentCallbackMessage(ctx).catch(() => {});
        await finishOnboarding(ctx);
    });

    // Tắt thông báo "đơn hàng mới" / "bổ sung kho" trong 24 giờ.
    bot.action(["MUTE_ORDER_NOTIFY", "MUTE_STOCK_NOTIFY"], async (ctx) => {
        const lang = getLang(ctx);
        const isStock = ctx.match?.[0] === "MUTE_STOCK_NOTIFY";
        const copies = {
            vi: {
                ok: isStock
                    ? `${iconOf("MUTE_NOTIFY")} Đã tắt thông báo nhập kho & tin mới trong 24 giờ.`
                    : `${iconOf("MUTE_NOTIFY")} Đã ẩn thông báo đơn mới trong 24 giờ.`,
                fail: "Không thể tắt thông báo lúc này, vui lòng thử lại.",
            },
            en: {
                ok: isStock
                    ? `${iconOf("MUTE_NOTIFY")} Restock & shop alerts are muted for 24 hours.`
                    : `${iconOf("MUTE_NOTIFY")} New-order notifications are muted for 24 hours.`,
                fail: "Could not mute notifications. Please try again.",
            },
            zh: {
                ok: isStock
                    ? `${iconOf("MUTE_NOTIFY")} 补货与商店通知已静音24小时。`
                    : `${iconOf("MUTE_NOTIFY")} 新订单通知已静音24小时。`,
                fail: "暂时无法静音通知，请重试。",
            },
        };
        const copy = copies[lang] || copies.vi;
        const until = getOrderNotificationMutedUntil("muted_24h");
        try {
            await prisma.user.update({
                where: { telegramId: String(ctx.from.id) },
                data: { notifyMutedUntil: until },
            });
            await ctx.answerCbQuery(copy.ok, { show_alert: true }).catch(() => {});
            await deleteCurrentCallbackMessage(ctx).catch(() => {});
        } catch {
            await ctx.answerCbQuery(copy.fail, { show_alert: true }).catch(() => {});
        }
    });

    // Help - Main menu
    bot.action("HELP", async (ctx) => {
        await answerCallback(ctx);
        const adminUsername = process.env.ADMIN_TELEGRAM || "admin";
        const lang = getLang(ctx);
        await editMenu(ctx, supportMessage(adminUsername, { lang }), buildSupportKeyboard(adminUsername, { lang }));
    });

    bot.action("HELP:BUYING", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        await editMenu(ctx, t("helpBuyingText", lang), {
            ...Markup.inlineKeyboard([
                [Markup.button.callback(t("menuProducts", lang), "LIST_PRODUCTS")],
                [navBtn("NAV_BACK", t("back", lang), "HELP")],
            ]),
        });
    });

    bot.action("HELP:WALLET", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const walletLabel = `${iconOf("WALLET_DEPOSIT")} ` + (lang === "en" ? "Wallet" : lang === "zh" ? "钱包" : "Ví");
        await editMenu(ctx, t("helpWalletText", lang), {
            ...Markup.inlineKeyboard([
                [Markup.button.callback(walletLabel, "WALLET")],
                [navBtn("NAV_BACK", t("back", lang), "HELP")],
            ]),
        });
    });

    bot.action("HELP:PAYMENT", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        await editMenu(ctx, t("helpPaymentText", lang), {
            ...Markup.inlineKeyboard([[navBtn("NAV_BACK", t("back", lang), "HELP")]]),
        });
    });

    bot.action("HELP:REFERRAL", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const cfg = await getReferralConfig();
        const params = {
            tokens: formatTokens(cfg.inviteTokenAmount),
            days: rewardDaysText(lang, cfg.inviteTokenDays),
            minTokens: formatTokens(cfg.inviteReferrerMinTokens),
            maxTokens: formatTokens(cfg.inviteReferrerMaxTokens),
            referrerKeyDays: String(cfg.inviteReferrerKeyDays || 30),
            milestone5: formatTokens(cfg.milestone5Tokens),
            milestone10: formatTokens(cfg.milestone10Tokens),
            milestone20: formatTokens(cfg.milestone20Tokens),
            top1: formatTokens(cfg.dailyTop1Tokens),
            top2: formatTokens(cfg.dailyTop2Tokens),
            top3: formatTokens(cfg.dailyTop3Tokens),
            pointJoin: String(cfg.pointJoinChannel || 1),
            pointPurchase: String(cfg.pointPurchase || 3),
            tokenPerPoint: formatTokens(cfg.tokenPerPoint),
        };
        const refBtnLabel = lang === "en" ? "Referral & Points" : lang === "zh" ? "推荐与积分" : "Giới thiệu & Điểm";
        const icons = getMenuIconsSync();
        const iconIds = getMenuIconIdsSync();
        const helpIc = (key, fb) => renderTelegramEmoji(icons[key] ?? DEFAULT_ICONS[key] ?? fb, iconIds[key] ?? null);
        const rawHelp = t("helpReferralText", lang, params);
        const helpText = rawHelp
            .replace(/^🔥 /gm, `${helpIc("REF_MENU_FIRE", "🔥")} `)
            .replace(/^🔰 /gm, `${helpIc("REF_MENU_YOU", "🔰")} `)
            .replace(/^👉 /gm, `${helpIc("REF_MENU_POINT_TO", "👉")} `)
            .replace(/^🎁 /gm, `${helpIc("REF_MENU_FRIEND", "🎁")} `)
            .replace(/^1️⃣ /gm, `${helpIc("REF_STEP_1", "1️⃣")} `)
            .replace(/^2️⃣ /gm, `${helpIc("REF_STEP_2", "2️⃣")} `)
            .replace(/^3️⃣ /gm, `${helpIc("REF_STEP_3", "3️⃣")} `)
            .replace(/^🈶 /gm, `${helpIc("REF_MILESTONE_BADGE", "🈶")} `)
            .replace(/^👑 /gm, `${helpIc("REF_DAILY_CROWN", "👑")} `)
            .replace(/^⭐ /gm, `${helpIc("REF_POINT_STAR", "⭐")} `)
            .replace(/^🔋 /gm, `${helpIc("REF_REDEEM_BATTERY", "🔋")} `)
            .replace(/^⚠️ /gm, `${helpIc("REF_WARN", "⚠️")} `);
        await editMenu(ctx, helpText, {
            ...Markup.inlineKeyboard([
                [navBtn("REFERRAL", refBtnLabel, "REFERRAL")],
                [navBtn("NAV_BACK", t("back", lang), "HELP")],
            ]),
        });
    });

    bot.action("HELP:CONTACT", async (ctx) => {
        await answerCallback(ctx);

        const adminUsername = process.env.ADMIN_TELEGRAM || "admin";

        const lang = getLang(ctx);
        await editMenu(ctx, supportMessage(adminUsername, { lang }), buildSupportKeyboard(adminUsername, { lang }));
    });

    // === USER PROFILE SECTION ===

    // Thống kê tài khoản KHÔNG scan toàn bộ Order: đọc balance + user.totalSpent (field
    // được addSpending() cộng dồn khi giao hàng) + đếm số đơn (countDocuments, rẻ).
    // Trước đây findMany TẤT CẢ order rồi filter/reduce trong JS — nặng với khách mua nhiều.
    // Dùng user.totalSpent cũng giúp màn Tài khoản KHỚP với VIP ở menu chính (cùng nguồn).
    const getAccountStats = async (ctx) => {
        const telegramId = String(ctx.from.id);
        const [balance, user, orderCount] = await Promise.all([
            getBalance(ctx.from.id).catch(() => 0),
            prisma.user.findUnique({ where: { telegramId }, select: { totalSpent: true } }).catch(() => null),
            prisma.order.count({ where: { odelegramId: telegramId } }).catch(() => 0),
        ]);
        return { balance, orderCount, totalSpent: user?.totalSpent || 0 };
    };

    // /me command - User profile with order stats
    bot.command("me", async (ctx) => {
        const lang = getLang(ctx);
        const { balance, orderCount, totalSpent } = await getAccountStats(ctx);
        await sendMenu(
            ctx,
            accountMessage({ ctx, balance, orderCount, totalSpent, lang }),
            {
                parse_mode: "HTML",
                ...buildAccountKeyboard({ lang }),
            }
        );
    });

    bot.action("ACCOUNT", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const { balance, orderCount, totalSpent } = await getAccountStats(ctx);
        await editMenu(ctx, accountMessage({
            ctx,
            balance,
            orderCount,
            totalSpent,
            lang,
        }), {
            ...buildAccountKeyboard({ lang }),
        });
    });

    // Lấy đơn kèm tên sản phẩm mà KHÔNG bị N+1: adapter Mongo include:{product} chạy
    // 1 findUnique riêng cho MỖI đơn (tới 20 query). Nhiều đơn thường trỏ cùng vài
    // product → gộp thành 1 findMany({id:{in:[...]}}) rồi gắn product vào từng đơn.
    const loadOrdersWithProduct = async (telegramId, take) => {
        const orders = await prisma.order.findMany({
            where: { odelegramId: telegramId },
            orderBy: { createdAt: "desc" },
            take,
        });
        const ids = [...new Set(orders.map(o => o.productId).filter(Boolean))];
        if (ids.length) {
            const products = await prisma.product.findMany({ where: { id: { in: ids } } });
            const byId = new Map(products.map(p => [p.id, p]));
            for (const o of orders) o.product = o.productId ? byId.get(o.productId) || null : null;
        }
        return orders;
    };

    // MY_ORDERS - Show user's orders with clickable list
    bot.action("MY_ORDERS", async (ctx) => {
        answerCallback(ctx);
        const lang = getLang(ctx);
        const telegramId = String(ctx.from.id);

        const orders = await loadOrdersWithProduct(telegramId, 20);

        await editMenu(ctx, ordersMessage(orders, { lang }), buildOrderListKeyboard(orders, { lang }));
    });

    // ORDER detail - Show single order details
    bot.action(/^ORDER:(.+)$/, async (ctx) => {
        answerCallback(ctx);
        const lang = getLang(ctx);
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: {
                product: {
                    include: { category: true }
                }
            },
        });

        if (!order) {
            return ctx.reply(userUi(lang).orderNotFound);
        }

        if (order.odelegramId !== String(ctx.from.id) && !isAdmin(ctx.from.id)) {
            return ctx.reply(userUi(lang).noOrderPermission);
        }

        await editMenu(ctx, orderDetailMessage(order, { lang }), buildOrderDetailKeyboard(order, { lang }));
    });

    // Cancel order - Confirmation
    bot.action(/^CANCEL_ORDER:(.+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: { product: true }
        });

        if (!order) {
            return ctx.reply(uiText.orderNotFound);
        }

        // Verify ownership
        if (order.odelegramId !== String(ctx.from.id)) {
            return ctx.reply(uiText.noCancelPermission);
        }

        // Check if can cancel
        if (order.status === "DELIVERED") {
            return ctx.reply(uiText.cannotCancelDelivered);
        }

        if (order.status === "CANCELED") {
            return ctx.reply(uiText.orderCanceledAlready);
        }

        // Clear QR payment messages before showing cancel confirmation so the photo
        // doesn't get deleted by safeEditOrReply's fallback when the callback is on a photo msg.
        await clearPaymentMessages(ctx.chat.id, `order:${orderId}`);

        const confirmText = `<b>${uiText.cancelConfirmTitle}</b>
${DIVIDER}
${uiText.orderCode}: <code>${escapeHtml(order.id.slice(-8).toUpperCase())}</code>
${uiText.product}: <b>${escapeHtml(order.product?.name || uiText.product || "Sản phẩm")}</b>
${uiText.amount}: <b>${formatUsdPrimary(order.finalAmount, order.currency || "VND", { lang, rate: orderDisplayRate(order) })}</b>

${order.status === "PAID" && isPaidUpfrontMethod(order.paymentMethod)
            ? `${uiText.refundToWallet}\n\n`
            : ""}${uiText.cancelConfirmQuestion}`;
        const confirmKeyboard = Markup.inlineKeyboard([
            [Markup.button.callback(uiText.confirmCancel, `CONFIRM_CANCEL:${orderId}`)],
            [Markup.button.callback(uiText.backOrder, `ORDER:${orderId}`)],
        ]);

        // The callback may come from a photo message (QR) — delete it first, then reply
        const cbMsg = ctx.callbackQuery?.message;
        if (cbMsg?.photo || cbMsg?.document) {
            await ctx.deleteMessage().catch(() => {});
            const confirmMsg = await ctx.reply(confirmText, { parse_mode: "HTML", ...confirmKeyboard });
            getState(ctx.chat.id).lastMenuId = confirmMsg.message_id;
        } else {
            await editMenu(ctx, confirmText, confirmKeyboard);
        }
    });

    // Confirm cancel order
    bot.action(/^CONFIRM_CANCEL:(.+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: { product: true, user: true }
        });

        if (!order) {
            return ctx.reply(uiText.orderNotFound);
        }

        // Verify ownership
        if (order.odelegramId !== String(ctx.from.id)) {
            return ctx.reply(uiText.noCancelPermission);
        }

        // Check if already canceled
        if (order.status === "CANCELED") {
            return ctx.reply(uiText.orderCanceled);
        }

        // Check if delivered
        if (order.status === "DELIVERED") {
            return ctx.reply(uiText.cannotCancelDelivered);
        }

        try {
            // Có thể ví đã bị trừ nhưng process chết trước khi order PENDING được
            // promote thành PAID. Khi hủy phải xem PURCHASE SUCCESS là đã thanh toán,
            // nếu không khách mất tiền mà order vẫn bị hủy.
            const settledWalletPurchase = order.status === "PENDING"
                && isWalletPaymentMethod(order.paymentMethod)
                ? await findSuccessfulWalletPurchase(order.id)
                : null;

            // Atomic gate: chỉ cancel được nếu order vẫn ở PENDING/PAID.
            // Tránh race: user spam cancel trong khi deliverOrder đang chạy.
            const claimed = await prisma.order.updateMany({
                where: { id: orderId, status: { in: ["PENDING", "PAID"] } },
                data: { status: "CANCELING" },
            });
            if (claimed.count === 0) {
                const fresh = await prisma.order.findUnique({ where: { id: orderId } });
                if (fresh?.status === "DELIVERED") {
                    return ctx.reply(uiText.deliveredWhileCancel);
                }
                return ctx.reply(uiText.cannotCancelChanged);
            }

            // Hoàn tiền cho MỌI phương thức đã trả trước, không riêng ví — xem
            // `isPaidUpfrontMethod` trong delivery.js. Chuyển khoản ngân hàng và USDT
            // đều không đảo ngược được ở đầu kia, nên hoàn vào VÍ là đường duy nhất,
            // đúng chính sách delivery.js vẫn dùng khi giao lỗi.
            //
            // Chỗ này từng gác bằng `=== "wallet"`: khách trả QR/USDT, đơn đã PAID, bấm
            // huỷ → đơn CANCELED, tiền nằm lại tài khoản shop, không khoản hoàn, và log
            // admin chỉ có "ĐƠN HÀNG BỊ HUỶ" — không một dấu hiệu nào để ai đó hoàn tay.
            // `settledWalletPurchase` vẫn chỉ hỏi cho đơn VÍ: đó là ca ví đã trừ mà
            // process chết trước khi promote, không áp dụng được cho QR/USDT.
            let refundAmount = 0;
            let refundResult = null;
            if ((order.status === "PAID" || settledWalletPurchase) && isPaidUpfrontMethod(order.paymentMethod)) {
                refundAmount = order.finalAmount;
                refundResult = await walletRefund(
                    order.odelegramId,
                    refundAmount,
                    order.id,
                    `Hoàn tiền đơn hàng #${order.id.slice(-8).toUpperCase()}`
                );
                if (!refundResult?.success) {
                    // Hoàn tiền không chạy được thì ĐỪNG huỷ: tiền đã vào shop (QR/USDT
                    // không đảo ngược được) mà đơn CANCELED là khách mất trắng. Trả đơn
                    // về ĐÚNG trạng thái trước khi claim — trước đây chỗ này hardcode
                    // "PAID", nên một đơn VÍ còn PENDING (đã trừ ví, promote chưa kịp)
                    // bị âm thầm đẩy lên PAID chỉ vì lượt huỷ thất bại.
                    // Gate `status: "CANCELING"`: chỉ rollback đúng lượt claim của mình.
                    await prisma.order.updateMany({
                        where: { id: orderId, status: "CANCELING" },
                        data: { status: order.status === "PAID" ? "PAID" : "PENDING" },
                    }).catch(() => {});
                    // Báo admin: đây là ca tiền đã thu mà máy không tự hoàn được, phải
                    // có người hoàn tay. Không log là không ai biết.
                    sendLog("ERROR",
                        `⚠️ *HUỶ ĐƠN THẤT BẠI — CẦN HOÀN TIỀN TAY*\n` +
                        `👤 User: \`${order.odelegramId}\`\n` +
                        `🆔 Order: \`${order.id.slice(-8).toUpperCase()}\`\n` +
                        `💳 Phương thức: \`${order.paymentMethod}\`\n` +
                        `💰 Số tiền: ${Number(order.finalAmount || 0).toLocaleString()}đ\n` +
                        `❌ Lỗi hoàn ví: ${refundResult?.error || "không rõ"}`
                    );
                    return ctx.reply(
                        `${iconOf("STATUS_ERROR")} <b>${uiText.cancelNowError}</b>\n${DIVIDER}\n${uiText.refundFailed(refundResult?.error)}`,
                        { parse_mode: "HTML" }
                    );
                }
            }

            // Update order status (CANCELING → CANCELED)
            await prisma.order.update({
                where: { id: orderId },
                data: { status: "CANCELED", canceledAt: new Date(), cancelReason: "User canceled" }
            });
            // Release coupon usage if order had one applied
            if (order.couponId) await releaseOrderCoupon(order.id).catch(() => {});

            // Success message
            const productName = order.product?.name || uiText.product || "Sản phẩm";
            let successMsg = `<b>${uiText.canceledTitle}</b>
${DIVIDER}
${uiText.orderCode}: <code>${escapeHtml(order.id.slice(-8).toUpperCase())}</code>
${uiText.product}: <b>${escapeHtml(productName)}</b>`;

            if (refundAmount > 0) {
                successMsg += `\n\n${uiText.refunded}: <b>${formatUsdPrimary(refundAmount, "VND", { lang, rate: liveUsdVndRate() })}</b>\n`;
                successMsg += `${uiText.newBalance}: <b>${formatUsdPrimary(refundResult.newBalance, "VND", { lang, rate: liveUsdVndRate() })}</b>`;
            }

            await editMenu(ctx, successMsg, {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(uiText.orderList, "MY_ORDERS")],
                    [Markup.button.callback(uiText.menu, "BACK_HOME")]
                ])
            });

            // Notify admin
            sendLog("ORDER",
                `❌ *ĐƠN HÀNG BỊ HUỶ*\n` +
                `👤 User: \`${order.odelegramId}\`\n` +
                `🆔 Order: \`${order.id.slice(-8)}\`\n` +
                `📦 SP: ${productName}\n` +
                `💰 Số tiền: ${order.finalAmount.toLocaleString()}đ\n` +
                (refundAmount > 0 ? `🔁 Đã hoàn về ví: ${refundAmount.toLocaleString()}đ` : "")
            );

        } catch (error) {
            console.error("Cancel order error:", error);
            await ctx.reply(uiText.cancelNowError);
        }
    });

    // ─── FLASH SALE: khách bấm Nhận / Bỏ qua (§2) ───────────────────────────────────
    // $/1M token chỉ cần cho đợt giảm trên TỔNG đơn (API key). gpt2api.js cache sẵn;
    // shop chưa cấu hình thì trả 0 để tin ưu đãi chỉ nêu %, không bịa ra một con số.
    async function flashPerMUsd(sale) {
        if (!sale?.totalDiscount) return 0;
        try { return Number((await getGpt2apiConfig())?.usdPerMtoken) || 0; } catch { return 0; }
    }

    async function navigateToFlashSale(ctx, saleId, { edit = false } = {}) {
        const lang = getLang(ctx);
        const sale = await getFlashSale(saleId).catch(() => null);
        if (!sale) {
            const msg = userUi(lang).productUnavailable;
            if (edit) {
                await editMenu(ctx, msg).catch(() => {});
            } else {
                await ctx.reply(msg).catch(() => {});
            }
            return;
        }

        let response = await prisma.flashSaleResponse.findFirst({
            where: { flashSaleId: sale.id, telegramId: String(ctx.from.id) },
        }).catch(() => null);

        if (!response || response.kind !== "ACCEPT") {
            let acceptResult = null;
            try {
                acceptResult = await acceptOffer(ctx.from.id, sale.id);
            } catch (err) {
                console.error("[flash-sale] auto-accept error:", err?.message);
            }
            const icons = getMenuIconsSync?.() || {};
            const iconIds = getMenuIconIdsSync?.() || {};
            if (acceptResult?.ok) {
                response = { kind: "ACCEPT", expiresAt: acceptResult.expiresAt };
                const perMUsd = await flashPerMUsd(acceptResult.sale);
                const out = buildClaimText({
                    decision: acceptResult,
                    sale: acceptResult.sale,
                    view: acceptResult.view,
                    language: lang,
                    perMUsd,
                    icons,
                    iconIds,
                });
                if (!edit) {
                    await ctx.reply(out.text, { parse_mode: "HTML" }).catch(() => {});
                }
            } else {
                const decision = acceptResult || { ok: false, reason: "closed" };
                const out = buildClaimText({ decision, language: lang, icons, iconIds });
                if (edit) {
                    await editMenu(ctx, out.text, { parse_mode: "HTML" }).catch(() => {});
                } else {
                    await ctx.reply(out.text, { parse_mode: "HTML" }).catch(() => {});
                }
                return;
            }
        }

        if (response.expiresAt && new Date(response.expiresAt).getTime() <= Date.now()) {
            const icons = getMenuIconsSync?.() || {};
            const iconIds = getMenuIconIdsSync?.() || {};
            const out = buildClaimText({ decision: { ok: false, reason: "expired" }, language: lang, icons, iconIds });
            if (edit) {
                await editMenu(ctx, out.text, { parse_mode: "HTML" }).catch(() => {});
            } else {
                await ctx.reply(out.text, { parse_mode: "HTML" }).catch(() => {});
            }
            return;
        }

        const product = await prisma.product.findUnique({ where: { id: sale.productId } }).catch(() => null);
        if (!product) {
            const msg = userUi(lang).productUnavailable;
            if (edit) {
                await editMenu(ctx, msg).catch(() => {});
            } else {
                await ctx.reply(msg).catch(() => {});
            }
            return;
        }

        if (product.code === "__API_KEY__" || product.deliveryMode === "API_KEY") {
            const profiles = await getProfiles({ onlyEnabled: true }).catch(() => []);
            if (sale.targetProfileId !== null && sale.targetProfileId !== undefined) {
                const profile = profiles.find((p) => Number(p.profileId) === Number(sale.targetProfileId));
                if (!profile) {
                    const msg = "Server của ưu đãi đã bị tắt hoặc xoá. Vui lòng liên hệ admin.";
                    if (edit) {
                        await editMenu(ctx, msg).catch(() => {});
                    } else {
                        await ctx.reply(msg).catch(() => {});
                    }
                    return;
                }
                await apikeyShowTokens(ctx, profile.profileId, { edit }).catch(() => {});
                return;
            }
            await apikeyShowStore(ctx, { edit }).catch(() => {});
            return;
        }

        if (!product.isActive) {
            const msg = userUi(lang).productUnavailable;
            if (edit) {
                await editMenu(ctx, msg).catch(() => {});
            } else {
                await ctx.reply(msg).catch(() => {});
            }
            return;
        }

        await showProductDetail(ctx, product.id, 1);
    }

    bot.action(/^FLASH_ACC:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const saleId = ctx.match[1];
        const icons = getMenuIconsSync?.() || {};
        const iconIds = getMenuIconIdsSync?.() || {};
        let result;
        try {
            result = await acceptOffer(ctx.from.id, saleId);
        } catch (err) {
            console.error("[flash-sale] acceptOffer handler:", err?.message);
            return answerCallback(ctx, buildClaimText({ decision: { ok: false, reason: "error" }, language: lang, icons, iconIds }).text, { show_alert: true });
        }
        const perMUsd = await flashPerMUsd(result.sale);
        const out = buildClaimText({ decision: result, sale: result.sale, view: result.view, language: lang, perMUsd, icons, iconIds });

        if (out.alert) {
            // Popup và KHÔNG sửa tin. Mọi ca từ chối (chưa mở / hết suất / đã kết thúc /
            // hết hạn) đều không đổi trạng thái nút, và sửa tin ở đây là xoá mất nút
            // Nhận trong khi khách vẫn còn cơ hội ở lượt sau.
            return answerCallback(ctx, out.text, { show_alert: true });
        }
        await answerCallback(ctx);
        // Thành công: viết đè tin ưu đãi bằng xác nhận (giá mới + hạn HH:MM) và chốt nút.
        await editMenu(ctx, out.text, { parse_mode: "HTML", ...flashButtons("accepted", saleId, lang, icons, iconIds) });
    });

    bot.action(/^FLASH_SKIP:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const saleId = ctx.match[1];
        const icons = getMenuIconsSync?.() || {};
        const iconIds = getMenuIconIdsSync?.() || {};
        const result = await skipOffer(ctx.from.id, saleId).catch((err) => {
            console.error("[flash-sale] skipOffer handler:", err?.message);
            return { ok: false };
        });
        await answerCallback(ctx, result?.ok ? buildSkipText({ language: lang }) : undefined);
        if (!result?.ok) return;
        // Chỉ đổi NHÃN nút Bỏ qua, GIỮ NGUYÊN nút Nhận — §2: bỏ qua rồi vẫn nhận lại
        // được nếu đợt còn mở và còn suất. Ẩn nút Nhận là biến câu hứa đó thành hứa suông.
        await ctx.editMessageReplyMarkup(flashButtons("skipped", saleId, lang, icons, iconIds)).catch(() => {});
    });

    bot.action(/^FLASH_DONE:(.+)$/, async (ctx) => {
        // Nút đã chốt trạng thái, chỉ trả lời "của bạn đang thế nào". KHÔNG gọi lại
        // acceptOffer: sau khi Bỏ qua, nút này vẫn sống cạnh nút Nhận, và nếu bấm nó
        // mà đi chiếm suất thì một cú bấm nhầm đổi thành một lượt mua giá giảm.
        const lang = getLang(ctx);
        const row = await prisma.flashSaleResponse
            .findFirst({ where: { flashSaleId: ctx.match[1], telegramId: String(ctx.from.id) } })
            .catch(() => null);
        return answerCallback(
            ctx,
            buildDoneText({ kind: row?.kind || "", expiresAt: row?.expiresAt || null, lang }),
            { show_alert: true },
        );
    });

    bot.action(/^FLASH_BUY:(.+)$/, async (ctx) => {
        await answerCallback(ctx);
        const saleId = ctx.match[1];
        await navigateToFlashSale(ctx, saleId, { edit: true });
    });

    // === WALLET SECTION ===

    // /wallet command - quick access to wallet
    bot.command("wallet", async (ctx) => {
        const lang = getLang(ctx);
        const [balance, presets] = await Promise.all([getBalance(ctx.from.id), getDepositPresets()]);

        await sendMenu(
            ctx,
            walletMessage(balance, { lang }),
            {
                parse_mode: "HTML",
                ...buildWalletKeyboard(presets, { lang }),
            }
        );
    });

    // ============================================
    // GIFTCODE + API KEY STORE
    // ============================================

    // Màn nhập giftcode — dùng chung cho nút menu chính, nút trong Ví, và /giftcode.
    const giftcodePromptText = (lang) => {
        const ui = userUi(lang);
        return `${iconOf("REDEEM_GIFTCODE")} <b>${ui.giftcodeTitle}</b>
${DIVIDER}
${ui.giftcodePrompt}

${ui.giftcodeExample}
${ui.giftcodeHint}`;
    };

    // Hai nhãn dùng ở cả bot.js và keyboards.js; uiLabel() là hàm nội bộ của
    // keyboards.js nên bot.js giữ bản rút gọn riêng.
    const uiLabelFallback = (lang, key) => {
        const map = {
            myApiKeys: { vi: "API key của tôi", en: "My API keys", zh: "我的 API 密钥" },
            document: { vi: "Tài liệu", en: "Document", zh: "文档" },
        };
        return map[key]?.[lang] || map[key]?.vi || key;
    };

    const giftcodePromptKeyboard = (lang) => Markup.inlineKeyboard([
        [navBtn("APIKEY_MY_KEYS", uiLabelFallback(lang, "myApiKeys"), "APIKEY_MINE")],
        [navBtn("BACK_HOME", userUi(lang).menu, "BACK_HOME")],
    ]);

    const giftcodeErrorText = (lang, result) => {
        const ui = userUi(lang);
        switch (result.error) {
            case GiftCodeError.INACTIVE: return ui.giftcodeInactive;
            case GiftCodeError.EXPIRED: return ui.giftcodeExpired;
            case GiftCodeError.USED_UP: return ui.giftcodeUsedUp;
            case GiftCodeError.ALREADY_USED: return ui.giftcodeAlreadyUsed;
            case GiftCodeError.VIP_REQUIRED: return ui.giftcodeVipRequired(result.vipLevel || 1);
            case GiftCodeError.CREDIT_FAILED: return ui.giftcodeFailed;
            case GiftCodeError.KEY_FAILED: return ui.giftcodeKeyFailed;
            default: return ui.giftcodeInvalid;
        }
    };

    /**
     * Gửi tin nhắn phần thưởng sau khi đổi mã thành công.
     * Mã ví → tin nhắn số dư như cũ. Mã API key → tin nhắn key kèm hướng dẫn dùng.
     */
    const sendGiftReward = async (ctx, result, lang) => {
        const ui = userUi(lang);

        if (result.rewardType === GiftRewardType.APIKEY) {
            const cfg = await getGpt2apiConfig().catch(() => ({}));
            const text = apiKeyMessage({
                key: result.key,
                quotaTokens: result.quotaTokens,
                rpm: result.rpm,
                expiresAt: result.expiresAt || null,
                models: result.models,
                endpoint: result.endpoint,
                usageUrl: cfg.usageUrl || "",
                kind: "gift",
                note: result.note,
                lang,
                icon: iconOf,
            });
            return ctx.reply(text, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                ...buildApiKeyDeliveredKeyboard({ lang, docUrl: result.docUrl }),
            });
        }

        const rate = liveUsdVndRate();
        return ctx.reply(`${iconOf("STATUS_SUCCESS")} <b>${ui.giftcodeSuccessTitle}</b>
${DIVIDER}
${iconOf("WALLET_TX_GIFTCODE")} ${ui.giftcodeAmount}: <b>${formatUsdPrimary(result.amount, "VND", { lang, rate })}</b>
${iconOf("WALLET")} ${ui.currentBalance}: <b>${formatUsdPrimary(result.newBalance, "VND", { lang, rate })}</b>`
            + (result.note ? `\n\n${iconOf("ADMIN_NOTE")} ${escapeHtml(result.note)}` : ""), {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
                [navBtn("BACK_WALLET", ui.backWallet, "WALLET")],
                [navBtn("LIST_PRODUCTS", ui.buy, "LIST_PRODUCTS")],
            ]),
        });
    };

    const logGiftRedeem = (ctx, result) => {
        const detail = result.rewardType === GiftRewardType.APIKEY
            ? `key ${formatTokens(result.quotaTokens)} token`
            : `+${result.amount} VND`;
        sendLog("GIFTCODE", `User ${ctx.from.id} đổi giftcode ${result.code}: ${detail}`);

        // Social proof: loan báo "X vừa nhận quà" tới các user khác (chạy nền,
        // KHÔNG await — không làm chậm màn trả key cho khách). Dùng chung gate/mute
        // với broadcast đơn hàng.
        broadcastGiftRedeem({ telegram: ctx.telegram }, {
            rewardType: result.rewardType,
            quotaTokens: result.quotaTokens || 0,
            receiverName: ctx.from.username || ctx.from.first_name || "",
            receiverTelegramId: ctx.from.id,
        }).catch((e) => console.error("[broadcastGiftRedeem]", e.message));
    };

    // /giftcode [MÃ] — đổi trực tiếp, không tham số thì mở màn nhập mã
    bot.command("giftcode", async (ctx) => {
        const lang = getLang(ctx);
        const arg = ctx.message.text.split(/\s+/).slice(1).join("");

        if (!arg) {
            ctx.session.pendingAction = "REDEEM_GIFTCODE";
            return sendMenu(ctx, giftcodePromptText(lang), {
                parse_mode: "HTML",
                ...giftcodePromptKeyboard(lang),
            });
        }

        const result = await redeemGiftCode(ctx.from.id, arg);
        if (!result.success) {
            return ctx.reply(`${iconOf("STATUS_ERROR")} ${giftcodeErrorText(lang, result)}`, {
                parse_mode: "HTML",
                ...giftcodePromptKeyboard(lang),
            });
        }

        logGiftRedeem(ctx, result);
        await sendGiftReward(ctx, result, lang);
    });

    // /cancel — thoát mọi flow đang chờ nhập liệu (giftcode, số token, số tiền nạp)
    bot.command("cancel", async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const had = Boolean(ctx.session?.pendingAction);
        ctx.session.pendingAction = null;
        delete ctx.session?.apikeyBuy;
        if (!had) return;
        await ctx.reply(`${iconOf("STATUS_SUCCESS")} ${uiText.giftcodeCanceled}`, {
            ...Markup.inlineKeyboard([[navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]]),
        });
    });

    // ── Mua API key: chọn gói → xác nhận → trừ ví → tạo key ─────────────────────
    //
    // CHỈ TRỪ VÍ. Key tính giá theo USD, mà repo có luật cứng: hàng giá USD không
    // thanh toán trực tiếp bằng QR ngân hàng / USDT — hai kênh đó chỉ để NẠP VÍ
    // (xem uiText.walletUsdOnly và requiresWalletTopup ở luồng mua hàng thường).

    const apikeyBuyPresets = (cfg) => {
        const raw = cfg?.buyPresetsM;
        const list = Array.isArray(raw) && raw.length ? raw : DEFAULT_BUY_PRESETS_M;
        const maxTok = cfg?.maxBuyTokens || MAX_BUY_TOKENS;
        return list
            .map((m) => Math.floor(Number(m)))
            .filter((m) => m > 0 && m * 1_000_000 >= MIN_BUY_TOKENS && m * 1_000_000 <= maxTok)
            .slice(0, 12);
    };

    /**
     * Các "server" khách được chọn. Một phần tử = shop chạy một server: bot BỎ QUA
     * bước 0 để luồng không dài thêm vô ích, và số bước hiện là 3 như trước.
     */
    const apikeyProfileList = async () => {
        const list = await getProfiles({ onlyEnabled: true }).catch(() => []);
        return Array.isArray(list) ? list : [];
    };

    // Đánh số bước: có bước chọn server thì mọi bước sau dịch lên 1 và tổng là 4.
    const apikeyStep = (uiText, n, multi) => uiText.apikeyStepLabel(multi ? n + 1 : n, multi ? 4 : 3);

    // `closed = true` khi shop đã cấu hình xong và đang bật, chỉ là không còn
    // server nào mở bán — lý do khác hẳn "chưa cấu hình", nói nhầm thì khách
    // tưởng bot hỏng và admin không nhận được phản hồi gì.
    const apikeyNotConfigured = async (ctx, { edit = true, closed = false } = {}) => {
        const uiText = userUi(getLang(ctx));
        const reason = closed ? uiText.apikeyClosed : uiText.apikeyNotConfigured;
        const text = `${iconOf("APIKEY_BUY")} <b>${uiText.apikeyBuyTitle}</b>\n${DIVIDER}\n${reason}`;
        const kb = Markup.inlineKeyboard([[navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]]);
        if (edit) await editMenu(ctx, text, { parse_mode: "HTML", ...kb });
        else await sendMenu(ctx, text, { parse_mode: "HTML", ...kb });
        return false;
    };

    // Bước 0 — chọn server. Nhãn nút kèm đơn giá để khách so sánh ngay tại đây,
    // khỏi phải vào từng server rồi lùi ra.
    const apikeyShowServers = async (ctx, profiles, { edit = true } = {}) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);

        const product = await getApiKeyProduct().catch(() => null);
        const offersByPid = new Map();
        if (product && ctx?.from?.id) {
            await Promise.all(profiles.map(async (p) => {
                const off = await getActiveFlashOffer(ctx.from.id, product.id, { profileId: p.profileId }).catch(() => null);
                if (off && off.discountPct > 0) offersByPid.set(p.profileId, off.discountPct);
            }));
        }

        const buttons = profiles.map((p) => {
            const flashPct = offersByPid.get(p.profileId);
            const flashTag = flashPct ? ` ⚡ −${flashPct}%` : "";
            return {
                id: p.profileId,
                label: `${p.profileName}${flashTag} · $${p.usdPerMtoken}/1M`,
            };
        });
        const noteLines = profiles
            .filter((p) => p.profileNote)
            .map((p) => `• <b>${escapeHtml(p.profileName)}</b>: ${escapeHtml(p.profileNote)}`)
            .join("\n");

        const text = `${iconOf("APIKEY_BUY")} <b>${apikeyStep(uiText, 0, true)} — ${uiText.apikeyServerTitle}</b>
${DIVIDER}
${uiText.apikeyServerPrompt}${noteLines ? `\n\n${noteLines}` : ""}`;
        const kb = buildApiKeyServerKeyboard(buttons, { lang });

        if (edit) await editMenu(ctx, text, { parse_mode: "HTML", ...kb });
        else await sendMenu(ctx, text, { parse_mode: "HTML", ...kb });
        return true;
    };

    // Bước 1 — chọn gói token CỦA MỘT SERVER. Giá lấy từ profile chứ không phải
    // cấu hình chung: mỗi server có $/1M riêng.
    const apikeyShowTokens = async (ctx, pid, { edit = true, multi = null } = {}) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.configured) return apikeyNotConfigured(ctx, { edit });

        const profiles = await apikeyProfileList();
        const isMulti = multi === null ? profiles.length > 1 : multi;
        // Chỉ RIÊNG server này tắt (admin tắt lúc khách đang xem, hoặc khách bấm
        // nút trong tin nhắn cũ) → về màn store để chọn server còn bán, thay vì
        // báo "chưa cấu hình" (sai lý do, khách tưởng shop hỏng).
        //
        // Điều kiện phải là "store sẽ dẫn đi CHỖ KHÁC", KHÔNG phải `isMulti`:
        // isMulti đếm trên danh sách server đang bật, nên vừa tắt bớt còn đúng
        // một server là nó thành false và khách bấm nút cũ rơi thẳng vào màn
        // "chưa cấu hình". Còn nếu store lại quay về đúng pid này thì hai màn đá
        // nhau vô tận — nên mới cần điều kiện "có server khác".
        if (!cfg.profileEnabled && profiles.some((p) => p.profileId !== cfg.profileId)) {
            return apikeyShowStore(ctx, { edit });
        }
        // Tới đây mà vẫn tắt = hoặc cả cửa hàng tắt, hoặc mọi server đều tắt.
        // Trường hợp sau không phải "chưa cấu hình" — báo đúng lý do.
        if (!cfg.enabled) return apikeyNotConfigured(ctx, { edit, closed: cfg.shopEnabled === true });
        const balance = await getBalance(ctx.from.id);
        const presetsM = apikeyBuyPresets(cfg);
        const rate = liveUsdVndRate();
        // Nhãn gói phải CÙNG giá với màn xác nhận: khách đã nhận flash sale / có VIP mà
        // nút gói vẫn hiện giá gốc thì tới xác nhận thấy một giá khác hẳn. Tra % giảm
        // một lần (probe 1.0, như màn gia hạn) rồi áp lên từng gói bằng đúng hàm tính
        // tiền thật `discountedUsdTotal`.
        const probe = await apikeyFlashQuote(ctx, 1.0, cfg.profileId).catch(() => null);
        const discountPct = Number(probe?.flashPct) || 0;
        const priceOf = (tokens) => {
            const list = priceUsdForTokens(tokens, cfg.usdPerMtoken);
            if (!discountPct) return `$${list.toFixed(2)}`;
            const net = discountedUsdTotal(list, discountPct);
            return net < list ? `$${net.toFixed(2)} (-${discountPct}%)` : `$${list.toFixed(2)}`;
        };

        // Tên server hiện ngay trên tiêu đề — khách phải luôn biết đang mua của ai,
        // vì giá ở đây khác giá server bên cạnh.
        const serverLine = isMulti
            ? `\n${iconOf("APIKEY_QUOTA")} ${uiText.apikeyServerLabel}: <b>${escapeHtml(cfg.profileName)}</b>`
            : "";

        const text = `${iconOf("APIKEY_BUY")} <b>${apikeyStep(uiText, 1, isMulti)} — ${uiText.apikeyBuyTitle}</b>
${DIVIDER}${serverLine}
${uiText.apikeyBuyIntro(cfg.usdPerMtoken)}

${iconOf("WALLET")} ${uiText.apikeyBuyBalance}: <b>${formatUsdPrimary(balance, "VND", { lang, rate })}</b>`;
        const kb = buildApiKeyBuyKeyboard(presetsM, priceOf, { lang, pid: cfg.profileId, showBack: isMulti });

        if (edit) await editMenu(ctx, text, { parse_mode: "HTML", ...kb });
        else await sendMenu(ctx, text, { parse_mode: "HTML", ...kb });
        return true;
    };

    /**
     * Điểm vào luồng mua. Nhiều server → màn chọn server; một server → vào thẳng
     * bước token (luồng y hệt trước khi có tính năng này).
     * Trả false nếu tính năng chưa cấu hình (đã tự render thông báo).
     */
    const apikeyShowStore = async (ctx, { edit = true } = {}) => {
        const cfg = await getGpt2apiConfig().catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyNotConfigured(ctx, { edit });

        const profiles = await apikeyProfileList();
        if (profiles.length > 1) return apikeyShowServers(ctx, profiles, { edit });
        return apikeyShowTokens(ctx, profiles[0]?.profileId, { edit, multi: false });
    };

    // Bước 2 — chọn RPM cho lượng token đã chọn.
    const apikeyShowRpm = async (ctx, pid, tokens, { edit = true } = {}) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyShowStore(ctx, { edit });
        const isMulti = (await apikeyProfileList()).length > 1;

        // RPM cấu hình sẵn của shop luôn có mặt trong danh sách để khách chọn được
        // đúng mốc mặc định, kể cả khi nó không nằm trong DEFAULT_RPM_PRESETS.
        const defaultRpm = cfg.rpm > 0 ? cfg.rpm : 0;
        const presets = [...new Set([...(cfg.rpmPresets || DEFAULT_RPM_PRESETS), defaultRpm])]
            .filter((r) => r >= MIN_KEY_RPM && r <= MAX_KEY_RPM)
            .sort((a, b) => a - b);

        // Luật phụ phí RPM lấy từ cùng nguồn với lúc tính tiền (admin đổi trong web
        // admin là câu hướng dẫn đổi theo, không phải sửa text).
        const k = priceBreakdown({ tokens, rpm: 0, validDays: 0 }, cfg.usdPerMtoken, cfg);
        const fee = { included: k.rpmIncluded, pct: k.rpmSurchargePct };

        const text = `${iconOf("APIKEY_RPM")} <b>${apikeyStep(uiText, 2, isMulti)} — ${uiText.apikeyRpmTitle}</b>
${DIVIDER}${isMulti ? `\n${iconOf("APIKEY_QUOTA")} ${uiText.apikeyServerLabel}: <b>${escapeHtml(cfg.profileName)}</b>` : ""}
${uiText.apikeyRpmPrompt(formatTokens(tokens), MIN_KEY_RPM, MAX_KEY_RPM, fee)}`;
        const kb = buildApiKeyRpmKeyboard(cfg.profileId, tokens, presets, { lang, defaultRpm });

        if (edit) await editMenu(ctx, text, { parse_mode: "HTML", ...kb });
        else await sendMenu(ctx, text, { parse_mode: "HTML", ...kb });
        return true;
    };

    // Bước 3 — chọn số ngày hiệu lực. TPM đi kèm trong callback data: bước chọn TPM
    // đã bỏ khỏi UI (luôn DEFAULT_KEY_TPM) nhưng callback vẫn mang tpm để các tin
    // nhắn cũ trong lịch sử chat và flow gia hạn vẫn resolve được.
    const apikeyShowDays = async (ctx, pid, tokens, rpm, tpm = DEFAULT_KEY_TPM, { edit = true } = {}) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyShowStore(ctx, { edit });
        const isMulti = (await apikeyProfileList()).length > 1;

        const presets = (cfg.daysPresets || DEFAULT_DAYS_PRESETS).filter((d) => d >= MIN_KEY_DAYS && d <= MAX_KEY_DAYS);
        // Luật phụ phí ngày lấy từ cùng nguồn với lúc tính tiền — xem apikeyShowRpm.
        const k = priceBreakdown({ tokens, rpm, validDays: 0 }, cfg.usdPerMtoken, cfg);
        const fee = { pct: k.daySurchargePct, noExpiryMult: formatMultiplier(k.noExpiryMult) };

        const text = `${iconOf("APIKEY_DAYS")} <b>${apikeyStep(uiText, 3, isMulti)} — ${uiText.apikeyDaysTitle}</b>
${DIVIDER}${isMulti ? `\n${iconOf("APIKEY_QUOTA")} ${uiText.apikeyServerLabel}: <b>${escapeHtml(cfg.profileName)}</b>` : ""}
${uiText.apikeyDaysPrompt(formatTokens(tokens), rpm, MIN_KEY_DAYS, MAX_KEY_DAYS, fee)}`;
        const kb = buildApiKeyDaysKeyboard(cfg.profileId, tokens, rpm, tpm, presets, { lang, dayLabel: uiText.apikeyDaysLabel });

        if (edit) await editMenu(ctx, text, { parse_mode: "HTML", ...kb });
        else await sendMenu(ctx, text, { parse_mode: "HTML", ...kb });
        return true;
    };

    // Icon nút USDT theo từng mạng — khớp CRYPTO_BUTTONS bên keyboards.js để admin
    // đổi icon ở tab "Icon" là đổi cả nút mua hàng lẫn nút mua API key.
    const APIKEY_CRYPTO_ICON = {
        trc20: "PAY_TRC20",
        bep20: "PAY_BEP20",
        binance_pay: "PAY_BINANCE_PAY",
    };

    // Dựng nội dung màn xác nhận cho một lượng token. Trả null nếu tính năng chưa
    // cấu hình — caller đưa khách về màn store (đã tự báo lý do).
    // rpm/validDays do khách chọn ở hai bước trước; validDays = 0 = không hết hạn.
    /**
     * Flash sale trên đơn API key — MỘT hàm dùng chung cho cả ba chỗ tính giá.
     *
     * Ba chỗ đó là: màn xác nhận (`apikeyBuildConfirm`), báo giá lúc bấm thanh toán
     * (`apikeyQuoteForPay`), và một bản COPY inline trong `APIKEY_PAY`. Giảm giá chỉ
     * ở một trong ba là khách thấy một giá và bị thu một giá khác — riêng nhánh ví thì
     * tiền trừ ngay trong handler nên sai là mất tiền thật, không có poller nào sửa hộ.
     *
     * Giảm vào TỔNG ĐƠN, sau mọi hệ số RPM/ngày, KHÔNG vào giá mỗi 1M token: giá 1M là
     * 1 cent, nhân 0.7 ra 0.7 cent rồi `ceilCents` đẩy ngược về 1 cent — khách mua 100M
     * token vẫn trả đủ 100 cent và ưu đãi biến mất không dấu vết (§4).
     *
     * Admin luôn nhận giá gốc (`isAdmin`), và shop chưa tạo đợt nào trên sản phẩm API key
     * thì hàm trả nguyên giá — không có nhánh nào làm chậm luồng mua thông thường.
     */
    const apikeyFlashQuote = async (ctx, priceUsd, pid = null) => {
        const plain = { priceUsd, flashPct: 0, flashSaleId: null, flashExpiresAt: null, flashListUsd: priceUsd, isVip: false };
        const product = await getApiKeyProduct().catch(() => null);
        if (!product) return plain;
        const offer = await getActiveFlashOffer(ctx?.from?.id, product.id, { isAdmin: false, profileId: pid });
        let pct = Number(offer?.discountPct) || 0;
        let isFlash = pct > 0;
        let saleId = offer?.saleId || null;
        let expiresAt = offer?.expiresAt || null;

        // Fallback to VIP discount if user has VIP level and no flash sale
        if (!pct && ctx?.from?.id) {
            const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) } });
            if (user && user.vipLevel > 0) {
                const vipPct = await getVipDiscount(user.id);
                if (vipPct > 0) {
                    pct = vipPct;
                }
            }
        }

        if (!pct) return plain;
        const discounted = discountedUsdTotal(priceUsd, pct);
        // Giảm bằng 0 sau khi làm tròn (đơn quá nhỏ) → KHÔNG gắn cờ flash
        if (!(discounted < Number(priceUsd))) return plain;
        return {
            priceUsd: discounted,
            flashPct: pct,
            flashSaleId: saleId,
            flashExpiresAt: expiresAt,
            flashListUsd: Number(priceUsd),
            isVip: !isFlash,
        };
    };

    const apikeyBuildConfirm = async (ctx, pid, tokens, rpm, tpm, validDays) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return null;
        const isMulti = (await apikeyProfileList()).length > 1;
        // Trần token có thể đã bị hạ trong web admin sau khi callback được sinh ra.
        if (Number(tokens) > cfg.maxBuyTokens) return null;

        const listPriceUsd = priceUsdForKey({ tokens, rpm, validDays }, cfg.usdPerMtoken, cfg);
        const rate = liveUsdVndRate();
        const flash = await apikeyFlashQuote(ctx, listPriceUsd, cfg.profileId);
        const priceUsd = flash.priceUsd;
        const priceVnd = Math.round(priceUsd * rate);

        balanceCache.invalidate(String(ctx.from.id));
        const balance = await getBalance(ctx.from.id);
        const enough = balance >= priceVnd;

        // Lưu để handler thanh toán không phải tin callback data (vẫn re-quote lại
        // ở APIKEY_PAY vì tỷ giá có thể đổi giữa hai lần bấm).
        ctx.session.apikeyBuy = { profileId: cfg.profileId, tokens, rpm, tpm, validDays, priceUsd, priceVnd };

        const daysText = validDays > 0
            ? `${validDays} ${uiText.apikeyDaysLabel}`
            : uiText.apikeyDaysUnlimited;

        // Phụ phí RPM / thời hạn — hiện "+X%" ngay cạnh dòng tương ứng để khách
        // hiểu vì sao giá cao hơn giá token gốc. Không phụ phí thì không thêm gì.
        const { rpmPct, daysPct } = keyPriceFactors({ rpm, validDays }, cfg);
        const rpmExtra = rpmPct > 0 ? ` <i>(+${rpmPct}%)</i>` : "";
        const daysExtra = daysPct > 0 ? ` <i>(+${daysPct}%)</i>` : "";

        // Bảng "cách tính giá" — dựng từ priceBreakdown, tức cùng hàm tính tiền
        // thật, nên con số giải thích không thể lệch khỏi số bị trừ khỏi ví.
        const bd = priceBreakdown({ tokens, rpm, validDays }, cfg.usdPerMtoken, cfg);

        // Bảng "Cách tính giá" ở dưới dựng từ GIÁ NIÊM YẾT, nên khi có flash sale phải
        // có một dòng nói rõ phần giảm — không thì bảng cộng ra một số khác số bot sắp
        // trừ khỏi ví, đúng loại lỗi CLAUDE.md gọi là "khách đọc một đằng trả một nẻo".
        const flashLine = flash.flashPct
            ? `\n${iconOf(flash.isVip ? "VIP_DISCOUNT" : "ORDER_DISCOUNT")} ${flash.isVip ? "🎁" : "⚡"} <b>${flash.isVip ? "Giảm VIP" : "Flash sale"} −${flash.flashPct}%</b>: `
                + `<s>${formatUsdPrimary(Math.round(flash.flashListUsd * rate), "VND", { lang, rate })}</s>`
                + ` → <b>-${formatUsdPrimary(Math.round((flash.flashListUsd - flash.priceUsd) * rate), "VND", { lang, rate })}</b>`
            : "";

        const text = `${iconOf("APIKEY_CONFIRM")} <b>${uiText.apikeyConfirmTitle}</b>
${DIVIDER}${isMulti ? `\n${iconOf("APIKEY_BUY")} ${uiText.apikeyServerLabel}: <b>${escapeHtml(cfg.profileName)}</b>` : ""}
${iconOf("APIKEY_QUOTA")} ${uiText.apikeyTokens}: <b>${formatTokens(tokens)}</b> (${tokens.toLocaleString("en-US")})
${iconOf("APIKEY_RPM")} RPM: <b>${rpm}</b>${rpmExtra}
${iconOf("APIKEY_TPM")} TPM: <b>${formatTpm(tpm, { lang })}</b>
${iconOf("APIKEY_DAYS")} ${uiText.apikeyValidDays}: <b>${daysText}</b>${daysExtra}
${iconOf("FIELD_PRICE")} ${uiText.apikeyPrice}: <b>${formatUsdPrimary(priceVnd, "VND", { lang, rate })}</b>
${iconOf("WALLET")} ${uiText.apikeyBuyBalance}: <b>${formatUsdPrimary(balance, "VND", { lang, rate })}</b>

${uiText.apikeyPriceFormula(bd, { daysText })}${flashLine}`;

        const rows = [];
        const priceLabel = formatUsdPrimary(priceVnd, "VND", { lang, rate, showEquivalent: false });
        const suffix = `${cfg.profileId}:${tokens}:${rpm}:${tpm}:${validDays}`;
        // Trừ ví chỉ hiện khi đủ số dư; QR ngân hàng và USDT thì KHÔNG phụ thuộc ví
        // nên luôn hiện — ví thiếu tiền không còn là ngõ cụt "chỉ có nạp ví".
        if (enough) {
            rows.push([iconBtn("PAY_WALLET", uiText.apikeyPayWallet(priceLabel), `APIKEY_PAY:${suffix}`)]);
        }
        rows.push([iconBtn("PAY_QR", uiText.apikeyPayQr(priceLabel), `APIKEY_PAYQR:${suffix}`)]);
        rows.push(...buildCryptoDepositRows({ lang }));
        if (!enough) {
            rows.push([iconBtn("WALLET_DEPOSIT", uiText.apikeyTopupNeeded(formatUsdPrimary(priceVnd - balance, "VND", { lang, rate, showEquivalent: false })), "WALLET")]);
        }
        rows.push([iconBtn("ADMIN_EDIT", uiText.apikeyChooseAgain, "APIKEY_BUY")]);
        rows.push([navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]);

        return { text, keyboard: Markup.inlineKeyboard(rows) };
    };

    // Từ callback (có tin nhắn để sửa).
    const apikeyShowConfirm = async (ctx, pid, tokens, rpm, tpm, validDays) => {
        const built = await apikeyBuildConfirm(ctx, pid, tokens, rpm, tpm, validDays);
        if (!built) return apikeyShowStore(ctx);
        await editMenu(ctx, built.text, { parse_mode: "HTML", ...built.keyboard });
    };

    // Từ luồng text (không có callbackQuery nên phải gửi tin mới).
    const apikeyShowConfirmReply = async (ctx, pid, tokens, rpm, tpm, validDays) => {
        const built = await apikeyBuildConfirm(ctx, pid, tokens, rpm, tpm, validDays);
        if (!built) return apikeyShowStore(ctx, { edit: false });
        await sendMenu(ctx, built.text, { parse_mode: "HTML", ...built.keyboard });
    };

    // Dọn tin nhắn khách vừa gõ + tin menu cũ rồi gửi màn mới. Dùng cho các bước
    // tự nhập (token/RPM/ngày): editMenu cần một tin menu để sửa, mà luồng text
    // không có callbackQuery nên phải gửi mới rồi ghi lại lastMenuId.
    const apikeyResetMenuForReply = async (ctx) => {
        safeDelete(ctx, ctx.message.message_id).catch(() => {});
        const state = getState(ctx.chat.id);
        const oldMenuId = state.lastMenuId;
        if (oldMenuId) safeDelete(ctx, oldMenuId).catch(() => {});
        state.lastMenuId = null;
    };

    bot.action("APIKEY_BUY", async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        await apikeyShowStore(ctx);
    });

    bot.action("APIKEY_REWARDS", async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        await referralBot.showApiKeyRewardsMenu(ctx, { edit: true });
    });

    bot.command("apikey", async (ctx) => {
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        await apikeyShowStore(ctx, { edit: false });
    });

    /**
     * Callback SINH RA TRƯỚC khi shop có nhiều server — tin nhắn cũ vẫn nằm trong
     * lịch sử chat và khách vẫn bấm được. Chúng thiếu profile id, mà đoán bừa
     * server là chuyện đụng tới tiền (giá mỗi server một khác), nên đưa về đầu
     * luồng để khách chọn lại thay vì im lặng không phản hồi.
     */
    // Giữ regex TRÊN CÙNG DÒNG với bot.action( — test/apikey-buy-flow.test.js rút
    // handler bằng regex trên source, xuống dòng là nó không thấy và tưởng nút chết.
    bot.action(/^APIKEY_(?:BUY_TOK:\d+|RPM:\d+:\d+|RPM_CUSTOM:\d+|DAYS:\d+:\d+:\d+|DAYS_CUSTOM:\d+:\d+|PAY:\d+:\d+:\d+|BUY_CUSTOM)$/, async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        await apikeyShowStore(ctx);
    });

    // Bước 0 → 1: đã chọn server, hiện gói token của riêng server đó.
    bot.action(/^APIKEY_SRV:(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        await apikeyShowTokens(ctx, Number(ctx.match[1]));
    });

    bot.action(/^APIKEY_BUY_TOK:(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        // Callback đến từ tin nhắn cũ có thể mang số ngoài miền → kẹp lại thay vì
        // báo giá cho lượng token mà provider sẽ từ chối.
        const pid = Number(ctx.match[1]);
        const tokens = Number(ctx.match[2]);
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }
        await apikeyShowRpm(ctx, pid, tokens);
    });

    // Chọn RPM từ nút preset → sang bước chọn số ngày.
    bot.action(/^APIKEY_RPM:(\d+):(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        const pid = Number(ctx.match[1]);
        const tokens = Number(ctx.match[2]);
        const rpm = Number(ctx.match[3]);
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }
        if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
            return apikeyShowRpm(ctx, pid, tokens);
        }
        await apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM);
    });

    bot.action(/^APIKEY_RPM_CUSTOM:(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const pid = Number(ctx.match[1]);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyShowStore(ctx);

        const tokens = Number(ctx.match[2]);
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }

        // Server + token đi kèm pendingAction: handler text cần biết khách đang mua
        // gói nào CỦA SERVER NÀO — session chết sau restart thì chuỗi này cũng mất,
        // nhưng lúc đó khách chỉ mất bước nhập, không mất tiền.
        ctx.session.pendingAction = `APIKEY_RPM:${cfg.profileId}:${tokens}`;
        await editMenu(ctx, `${iconOf("APIKEY_CUSTOM")} <b>${uiText.apikeyRpmCustomTitle}</b>
${DIVIDER}
${uiText.apikeyRpmCustomPrompt(MIN_KEY_RPM, MAX_KEY_RPM)}

${uiText.apikeyRpmCustomExample}`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_BUY_TOK:${cfg.profileId}:${tokens}`)]]),
        });
    });

    // Bước chọn TPM đã bỏ khỏi luồng chính (luôn DEFAULT_KEY_TPM), nhưng tin nhắn
    // cũ trong lịch sử chat vẫn mang callback APIKEY_TPM → handler phải còn để
    // nút không chết im lặng.
    bot.action(/^APIKEY_TPM:(\d+):(\d+):(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        const pid = Number(ctx.match[1]);
        const tokens = Number(ctx.match[2]);
        const rpm = Number(ctx.match[3]);
        const tpm = Number(ctx.match[4]);
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }
        if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
            return apikeyShowRpm(ctx, pid, tokens);
        }
        if (!Number.isFinite(tpm) || tpm < MIN_KEY_TPM || tpm > MAX_KEY_TPM) {
            return apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM);
        }
        await apikeyShowDays(ctx, pid, tokens, rpm, tpm);
    });

    bot.action(/^APIKEY_TPM_CUSTOM:(\d+):(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const pid = Number(ctx.match[1]);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyShowStore(ctx);

        const tokens = Number(ctx.match[2]);
        const rpm = Number(ctx.match[3]);
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }
        if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
            return apikeyShowRpm(ctx, pid, tokens);
        }

        ctx.session.pendingAction = `APIKEY_TPM:${cfg.profileId}:${tokens}:${rpm}`;
        await editMenu(ctx, `${iconOf("APIKEY_CUSTOM")} <b>${uiText.apikeyTpmCustomTitle}</b>
${DIVIDER}
${uiText.apikeyTpmCustomPrompt(MIN_KEY_TPM, MAX_KEY_TPM)}

${uiText.apikeyTpmCustomExample}`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RPM:${cfg.profileId}:${tokens}:${rpm}`)]]),
        });
    });

    // Chọn số ngày → sang màn xác nhận. days=0 là hợp lệ (không hết hạn).
    // Callback mới mang tpm ở vị trí thứ 4; callback cũ (đang nằm trong lịch sử
    // chat) chỉ có 4 phần — vị trí thứ 4 khi đó là days và tpm = DEFAULT_KEY_TPM.
    bot.action(/^APIKEY_DAYS:(\d+):(\d+):(\d+):(\d+)(?::(\d+))?$/, async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        const pid = Number(ctx.match[1]);
        const tokens = Number(ctx.match[2]);
        const rpm = Number(ctx.match[3]);
        const hasTpm = ctx.match[5] !== undefined;
        const tpm = hasTpm ? Number(ctx.match[4]) : DEFAULT_KEY_TPM;
        const days = Number(hasTpm ? ctx.match[5] : ctx.match[4]);
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }
        if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
            return apikeyShowRpm(ctx, pid, tokens);
        }
        if (!Number.isFinite(tpm) || tpm < MIN_KEY_TPM || tpm > MAX_KEY_TPM) {
            return apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM);
        }
        if (!Number.isFinite(days) || days < 0 || days > MAX_KEY_DAYS) {
            return apikeyShowDays(ctx, pid, tokens, rpm, tpm);
        }
        await apikeyShowConfirm(ctx, pid, tokens, rpm, tpm, days);
    });

    bot.action(/^APIKEY_DAYS_CUSTOM:(\d+):(\d+):(\d+)(?::(\d+))?$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const pid = Number(ctx.match[1]);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyShowStore(ctx);

        const tokens = Number(ctx.match[2]);
        const rpm = Number(ctx.match[3]);
        const tpm = ctx.match[4] !== undefined ? Number(ctx.match[4]) : DEFAULT_KEY_TPM;
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            return apikeyShowTokens(ctx, pid);
        }
        if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
            return apikeyShowRpm(ctx, pid, tokens);
        }
        if (!Number.isFinite(tpm) || tpm < MIN_KEY_TPM || tpm > MAX_KEY_TPM) {
            return apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM);
        }

        ctx.session.pendingAction = `APIKEY_DAYS:${cfg.profileId}:${tokens}:${rpm}:${tpm}`;
        await editMenu(ctx, `${iconOf("APIKEY_CUSTOM")} <b>${uiText.apikeyDaysCustomTitle}</b>
${DIVIDER}
${uiText.apikeyDaysCustomPrompt(MIN_KEY_DAYS, MAX_KEY_DAYS)}

${uiText.apikeyDaysCustomExample}`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RPM:${cfg.profileId}:${tokens}:${rpm}`)]]),
        });
    });

    bot.action(/^APIKEY_BUY_CUSTOM:(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const pid = Number(ctx.match[1]);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (!cfg?.enabled || !cfg?.configured) return apikeyShowStore(ctx);

        ctx.session.pendingAction = `APIKEY_TOKENS:${cfg.profileId}`;
        await editMenu(ctx, `${iconOf("APIKEY_CUSTOM")} <b>${uiText.apikeyCustomTitle}</b>
${DIVIDER}
${uiText.apikeyCustomPrompt}

${uiText.apikeyCustomExample}`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_SRV:${cfg.profileId}`)]]),
        });
    });

    /**
     * Dựng màn "API key của tôi": danh sách + bàn phím, dùng chung cho /mykey,
     * nút APIKEY_MINE và nút bật/tắt ẩn key hết.
     *
     * Số liệu provider (đã dùng bao nhiêu %) lấy MỘT request cho toàn bộ key
     * (listKeyStatuses). Lỗi mạng → statusById rỗng, màn vẫn hiện đủ key theo
     * dữ liệu bot: khách không bao giờ bị chặn xem key của mình vì provider hắt hơi.
     */
    // Đếm trên tất cả key của khách, nhưng chỉ VẼ ngần này dòng: 10 dòng đo được
    // ~2000 ký tự, còn xa trần 4096 của Telegram; nới thêm là có ngày tin không
    // gửi được và khách không xem được key nào cả.
    const MYKEYS_SCAN_LIMIT = 200;
    const MYKEYS_RENDER_MAX = 10;

    /**
     * Số liệu sống cho màn "API key của tôi" — KHÔNG bao giờ để khách chờ cả lượt quét.
     *
     * Đọc toàn bộ key của shop mất 12–15 giây khi có ~3.300 key (đo trên VPS thật). Nên:
     *  - có cache (kể cả cũ ≤ 15 phút): trả NGAY, làm mới ngầm;
     *  - cache nguội: chỉ hỏi đúng key CỦA KHÁCH này (~0,25s/key, song song, ngân sách
     *    3,5s), đồng thời làm ấm cache toàn shop ở nền cho người sau.
     * Thiếu số liệu thì màn hình vẫn dựng từ dữ liệu trong DB, không treo.
     */
    const MYKEYS_STALE_MS = 15 * 60_000;
    const loadKeyStatusesForScreen = async (keys) => {
        const empty = { ok: false, byId: new Map() };
        const profileIds = [...new Set((keys || []).filter((k) => k.externalId).map((k) => k.profileId ?? null))];
        const peekAll = peekKeyStatusesForProfiles(profileIds.length ? profileIds : [null], MYKEYS_STALE_MS);
        if (peekAll) return peekAll;
        warmKeyStatusesForProfiles(profileIds.length ? profileIds : [null]);
        const own = (keys || []).filter((k) => k.externalId).slice(0, 20)
            .map((k) => ({ externalId: k.externalId, profileId: k.profileId ?? null }));
        if (!own.length) return empty;
        return getKeyStatusesFor(own, { concurrency: 3, budgetMs: 3500 }).catch(() => empty);
    };

    const buildMyKeysScreen = async (ctx) => {
        const lang = getLang(ctx);
        const [keys, cfg, user] = await Promise.all([
            // Nạp TOÀN BỘ key của khách (trần an toàn), không phải một trang: số
            // đếm trên nút lọc đọc như tổng ("Còn dùng (0)"), nên cắt đầu vào
            // trước khi đếm là nói dối — khách có key còn dùng nằm ngoài trang
            // đầu sẽ thấy 0 và một danh sách rỗng. Số DÒNG hiện ra vẫn bị giới
            // hạn bên dưới, vì tin Telegram tối đa 4096 ký tự.
            listIssuedKeys(ctx.from.id, MYKEYS_SCAN_LIMIT),
            getGpt2apiConfig().catch(() => ({})),
            prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) } }).catch(() => null),
        ]);
        const statuses = await loadKeyStatusesForScreen(keys);
        const now = Date.now();
        const statusById = statuses?.byId instanceof Map ? statuses.byId : new Map();
        // hideExpiredKeys là cờ đời trước (chỉ ẩn/hiện). Khách từng bật nó thì
        // hiểu là họ muốn xem "còn dùng được" — đừng bắt họ chọn lại.
        const filter = normalizeKeyFilter(user?.keyFilter || (user?.hideExpiredKeys === true ? "active" : "all"));

        // Tính MỘT lần, tin nhắn và bàn phím dùng chung — nút "Gia hạn #3" phải
        // trỏ đúng key ở dòng số 3.
        const arranged = arrangeKeys(decorateKeys(keys, { statusById, now }), filter, { limit: MYKEYS_RENDER_MAX });
        const text = myKeysMessage(keys, {
            lang, icon: iconOf, statusById, now, arranged, quotaRefPrice: cfg.quotaRefPrice ?? 0,
        });

        const renewable = arranged.shown
            .map((d, i) => ({ d, n: i + 1 }))
            // Không có externalId (key đời rất cũ) thì không gia hạn được — provider
            // không có gì để PATCH. Mời chào rồi báo lỗi còn tệ hơn không mời.
            .filter(({ d }) => d.key.externalId)
            .map(({ d, n }) => ({ n, id: d.key.id }));

        const kb = buildMyKeysKeyboard({
            lang, docUrl: cfg.docUrl || "",
            renewable, filter: arranged.filter, counts: arranged.counts,
        });
        return { text, kb };
    };

    bot.action("APIKEY_MINE", async (ctx) => {
        await answerCallback(ctx);
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        const { text, kb } = await buildMyKeysScreen(ctx);
        await editMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...kb });
    });

    bot.command("mykey", async (ctx) => {
        const { text, kb } = await buildMyKeysScreen(ctx);
        await sendMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...kb });
    });

    // ── Gia hạn key ──────────────────────────────────────────────────────────
    // Gia hạn TẠI CHỖ trên key cũ (PATCH quota_limit / expires_at), khách giữ
    // nguyên chuỗi sk-* nên không phải sửa cấu hình ở ứng dụng của họ.

    /** Nạp dữ liệu một key của CHÍNH khách này + số liệu provider + cấu hình server (cache ngắn 15s khi chuyển bước wizard). */
    const invalidateOwnKeyStatusCache = (externalId, profileId = null) => {
        if (!externalId) return;
        _ownKeyStatusCache.delete(`${profileId ?? "default"}:${externalId}`);
    };
    const loadOwnKey = async (ctx, keyId, { fresh = false } = {}) => {
        const row = await prisma.issuedApiKey.findUnique({ where: { id: String(keyId) } }).catch(() => null);
        // Kiểm chủ sở hữu: id key nằm trong callback data, không được để ai bấm
        // id của người khác rồi gia hạn hộ (hoặc đọc trộm số liệu).
        if (!row || String(row.telegramId) !== String(ctx.from.id)) return null;
        const cfg = await getProfileConfig(row.profileId ?? null).catch(() => null);
        if (!cfg?.configured) return null;
        let status;
        if (!row.externalId) {
            status = { ok: false, code: "no_external_id" };
        } else {
            const cacheKey = `${row.profileId ?? "default"}:${row.externalId}`;
            const cached = !fresh ? _ownKeyStatusCache.get(cacheKey) : null;
            if (cached && Date.now() - cached.ts < OWN_KEY_STATUS_TTL_MS) {
                status = cached.status;
            } else {
                status = await getKeyStatus(row.externalId, row.profileId ?? null);
                if (status?.ok) {
                    if (_ownKeyStatusCache.has(cacheKey)) {
                        _ownKeyStatusCache.delete(cacheKey);
                    } else if (_ownKeyStatusCache.size >= OWN_KEY_STATUS_CACHE_MAX) {
                        const oldestKey = _ownKeyStatusCache.keys().next().value;
                        if (oldestKey !== undefined) _ownKeyStatusCache.delete(oldestKey);
                    }
                    _ownKeyStatusCache.set(cacheKey, { status, ts: Date.now() });
                }
            }
        }
        return { row, cfg, status };
    };

    const RENEW_TOKEN_PRESETS_M = [50, 100, 200, 500];
    const RENEW_DAY_PRESETS = [1, 7, 30, 90];
    const RENEW_RPM_PRESETS = [200, 500, 1000, 2000, 3000];
    // [triệu token, ngày] cho gói hồi sinh key đã chết.
    const RENEW_BUNDLE_PRESETS = [[100, 30], [200, 30], [500, 90]];

    bot.action(/^APIKEY_RN:([A-Za-z0-9_-]+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const loaded = await loadOwnKey(ctx, ctx.match[1]);
        if (!loaded) return apikeyShowStore(ctx);
        const { row, cfg, status } = loaded;

        if (!status.ok) {
            return editMenu(ctx, `${iconOf("STATUS_ERROR")} <b>${uiText.apikeyRenewTitle}</b>\n${DIVIDER}\n${uiText.apikeyRenewUnavailable}`, {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, "APIKEY_MINE")]]),
            });
        }

        const can = renewability(status);
        const life = keyLifecycle(status, Date.now());
        const rate = liveUsdVndRate();
        const keyTokens = toDisplayTokens(status.quotaLimit, cfg.quotaRefPrice ?? 0) || row.quotaTokens;
        const money = (usd) => formatUsdPrimary(Math.round(usd * rate), "VND", { lang, rate, showEquivalent: false });
        // RPM THẬT đang áp (provider) — bot và provider khớp, nhưng admin sửa tay thì lệch.
        const curRpm = status.rpm > 0 ? status.rpm : (row.rpm || 0);
        const factorsFn = (o) => keyPriceFactors(o, cfg);
        const usedTokens = toDisplayTokens(status.quotaUsed, cfg.quotaRefPrice ?? 0);
        const remainingTokens = life.unlimitedQuota ? 0 : Math.max(0, keyTokens - usedTokens);
        const dayBasis = renewDayBasis({ life, keyTokens, remainingTokens });
        // Key bị admin tắt/khoá: gia hạn KHÔNG bật lại key nên không bán gì cả.
        const keyBlocked = status.enabled === false ? "disabled" : (status.lockReason || status.lockedAt) ? "locked" : null;

        // Flash sale / ưu đãi cho gia hạn ngày (không áp dụng cho nạp token)
        let renewFlash = null;
        if (can.canAddDays) {
            renewFlash = await apikeyFlashQuote(ctx, 1.0, row.profileId).catch(() => null);
        }
        const flashPct = renewFlash && renewFlash.flashPct > 0 ? renewFlash.flashPct : 0;
        const flashTag = flashPct > 0 ? (renewFlash.isVip ? ` 🎁 −${flashPct}%` : ` ⚡ −${flashPct}%`) : "";

        // Nạp thêm token trên key cũ: Không áp dụng khuyến mãi. Giá tính theo số ngày
        // CÒN LẠI của key (cùng luật với mua mới) — xem priceAddTokens.
        const daysLeft = remainingDaysForPricing(status, Date.now());
        // Key đã HẾT HẠN mà chỉ nạp token thì khách trả tiền cho một key vẫn chết — ẩn nút,
        // dẫn sang gia hạn ngày / gói hồi sinh (cùng lý do với "cạn token mà bán ngày").
        const tokensUseless = life.expired;
        const tokenOpts = can.canAddTokens && !tokensUseless
            ? RENEW_TOKEN_PRESETS_M.map((m) => ({
                v: m,
                label: `+${formatTokens(m * 1_000_000)} · ${money(priceAddTokens(m * 1_000_000, { usdPerMtoken: cfg.usdPerMtoken, rpm: curRpm, factors: factorsFn, daysLeft }))}`,
            }))
            : [];
        // Key đã cạn token thì gia hạn ngày vô ích (khách trả tiền cho một key không
        // chạy được) — ẩn lựa chọn và dẫn khách sang nạp token.
        const daysUseless = life.exhausted && !life.unlimitedQuota;
        // Gia hạn key (thêm ngày): Áp dụng khuyến mãi Flash sale hoặc VIP theo cấu hình
        const dayOpts = can.canAddDays && !daysUseless
            ? RENEW_DAY_PRESETS.map((d) => {
                const listUsd = priceAddDays(d, { keyTokens: dayBasis.tokens, usdPerMtoken: cfg.usdPerMtoken, rpm: curRpm, factors: factorsFn });
                const finalUsd = flashPct > 0 ? discountedUsdTotal(listUsd, flashPct) : listUsd;
                return {
                    v: d,
                    label: `+${d} ${uiText.apikeyDaysLabel} · ${money(finalUsd)}${flashTag}`,
                };
            })
            : [];

        // Nâng RPM: chỉ có ý nghĩa khi key còn token và còn hạn (nâng tốc độ cho một key
        // không chạy được là vô ích). Giá tính trên token CÒN LẠI — xem priceUpgradeRpm.
        const rpmUseless = life.unlimitedQuota || life.expired || remainingTokens <= 0 || curRpm >= MAX_KEY_RPM;
        const rpmOpts = rpmUseless
            ? []
            : RENEW_RPM_PRESETS.filter((r) => r > curRpm && r <= MAX_KEY_RPM).map((r) => ({
                v: r,
                usd: priceUpgradeRpm({ remainingTokens, usdPerMtoken: cfg.usdPerMtoken, fromRpm: curRpm, toRpm: r, factors: factorsFn, daysLeft }),
            })).filter((o) => o.usd > 0).map((o) => ({ v: o.v, label: `RPM ${curRpm || "—"} → ${o.v} · ${money(o.usd)}` }));

        // Gói HỒI SINH: key đã chết (hết hạn và/hoặc cạn token) cần cả token lẫn ngày —
        // một đơn thay vì hai. Giá = đúng renewPriceBreakdown của đơn gộp.
        const bundleOpts = (life.expired || life.exhausted) && can.canAddTokens && can.canAddDays
            ? RENEW_BUNDLE_PRESETS.map(([m, d]) => {
                const bd = renewPriceBreakdown({
                    addTokens: m * 1_000_000, addDays: d, keyTokens: dayBasis.tokens, usdPerMtoken: cfg.usdPerMtoken,
                    rpm: curRpm, factors: factorsFn, knobs: cfg, daysLeft,
                });
                return { m, d, usd: bd.total };
            }).filter((o) => o.usd > 0).map((o) => ({
                m: o.m, d: o.d,
                label: `${uiText.apikeyRenewBundleLabel} +${formatTokens(o.m * 1_000_000)} · +${o.d} ${uiText.apikeyDaysLabel} · ${money(o.usd)}`,
            }))
            : [];

        // Key ĐÃ HẾT HẠN còn token: vừa gia hạn ngày vừa nâng RPM trong MỘT đơn (nâng RPM
        // một mình bị chặn vì key chưa sống lại). Chỉ gợi ý gói 30 ngày để khỏi rối nút.
        const comboOpts = life.expired && can.canAddDays && !life.unlimitedQuota && remainingTokens > 0 && curRpm < MAX_KEY_RPM
            ? RENEW_RPM_PRESETS.filter((r) => r > curRpm && r <= MAX_KEY_RPM).slice(0, 3).map((r) => ({
                d: 30, r,
                usd: renewPriceBreakdown({
                    addDays: 30, keyTokens: dayBasis.tokens, usdPerMtoken: cfg.usdPerMtoken, rpm: curRpm,
                    factors: factorsFn, knobs: cfg, daysLeft, newRpm: r, remainingTokens,
                }).total,
            })).filter((o) => o.usd > 0).map((o) => ({
                d: o.d, r: o.r,
                label: `+${o.d} ${uiText.apikeyDaysLabel} · RPM ${curRpm || "—"} → ${o.r} · ${money(o.usd)}`,
            }))
            : [];

        const used = life.unlimitedQuota ? uiText.apikeyUnlimited : `${Math.round(life.usedPct)}%`;
        const expLine = status.expiresAt
            ? new Date(status.expiresAt).toLocaleDateString("vi-VN")
            : uiText.apikeyDaysUnlimited;
        const text = `${iconOf("APIKEY_RENEW")} <b>${uiText.apikeyRenewTitle}</b>
${DIVIDER}
<code>${escapeHtml(row.key)}</code>

${iconOf("APIKEY_QUOTA")} ${uiText.apikeyTokens}: <b>${formatTokens(keyTokens)}</b> · ${uiText.apikeyUsed} <b>${used}</b>
${iconOf("APIKEY_RPM")} RPM: <b>${curRpm || "—"}</b>
${iconOf("APIKEY_DAYS")} ${uiText.apikeyValidDays}: <b>${expLine}</b>

${keyBlocked ? uiText.apikeyRenewBlockedReason(keyBlocked) : tokenOpts.length || dayOpts.length || rpmOpts.length || bundleOpts.length || comboOpts.length ? uiText.apikeyRenewPrompt : uiText.apikeyRenewNothing}${keyBlocked ? "" : daysUseless && can.canAddDays ? `\n\n${iconOf("STATUS_WARNING")} ${uiText.apikeyRenewExhaustedHint}` : ""}${keyBlocked ? "" : tokensUseless && can.canAddTokens ? `\n\n${iconOf("STATUS_WARNING")} ${uiText.apikeyRenewExpiredHint}` : ""}`;

        await editMenu(ctx, text, {
            parse_mode: "HTML",
            ...buildApiKeyRenewKeyboard(row.id, keyBlocked
                ? { lang }
                : {
                    lang, tokenOpts, dayOpts, rpmOpts, bundleOpts, comboOpts,
                    customTokens: can.canAddTokens && !tokensUseless,
                    customDays: can.canAddDays && !daysUseless,
                    customRpm: !rpmUseless,
                }),
        });
    });

    /**
     * Tra key + BÁO GIÁ LẠI cho một lượt gia hạn. Dùng chung cho màn xác nhận và
     * cả ba đường thanh toán — giá cộng ngày phụ thuộc quota HIỆN TẠI của key
     * (`priceAddDays`), nên tính ở nhiều chỗ là nhiều chỗ ra số khác nhau.
     * Trả null nếu không hợp lệ (caller đưa khách về màn store).
     */
    const apikeyRenewQuote = async (ctx, keyId, addM, addDays, wantRpm = 0) => {
        const loaded = await loadOwnKey(ctx, keyId);
        if (!loaded) return null;
        const { row, cfg, status } = loaded;
        if (!status.ok) return null;

        const addTokens = Math.max(0, Math.floor(Number(addM) || 0)) * 1_000_000;
        const days = Math.max(0, Math.floor(Number(addDays) || 0));
        const keyTokens = toDisplayTokens(status.quotaLimit, cfg.quotaRefPrice ?? 0) || row.quotaTokens;
        const factors = (o) => keyPriceFactors(o, cfg);
        const curRpm = status.rpm > 0 ? status.rpm : (row.rpm || 0);
        const newRpm = Math.max(0, Math.floor(Number(wantRpm) || 0));
        // Bảng giải thích dựng từ CHÍNH hai hàm tính tiền (renewPriceBreakdown gọi
        // thẳng priceAddTokens/priceAddDays), nên số khách đọc không thể lệch số
        // bị trừ khỏi ví. Lấy priceUsd từ đây luôn thay vì tính lần thứ hai.
        const life = keyLifecycle(status, Date.now());
        // MỌI chốt chặn nằm ở MỘT hàm thuần (tắt/khoá, trần RPM/token, key hết hạn, cạn
        // token…) — và trả LÝ DO để báo khách, không trả null im lặng đưa về cửa hàng.
        const blocked = renewBlockReason({
            status, life, addTokens, days, newRpm, curRpm,
            maxRpm: MAX_KEY_RPM, maxTokens: cfg.maxBuyTokens,
        });
        if (blocked) return { blocked, row, status };
        const usedTokens = toDisplayTokens(status.quotaUsed, cfg.quotaRefPrice ?? 0);
        const remainingTokens = life.unlimitedQuota ? 0 : Math.max(0, keyTokens - usedTokens);
        // Giá NGÀY tính trên hạn mức (key còn hạn) hoặc trên token CÒN LẠI (key đã hết
        // hạn) — hồi sinh key chết không phải trả tiền ngày cho token đã dùng hết.
        const dayBasis = renewDayBasis({ life, keyTokens, remainingTokens });
        const bd = renewPriceBreakdown({
            addTokens, addDays: days, keyTokens: dayBasis.tokens,
            usdPerMtoken: cfg.usdPerMtoken, rpm: curRpm, factors, knobs: cfg,
            daysLeft: remainingDaysForPricing(status, Date.now()),
            newRpm, remainingTokens,
        });
        bd.dayBasisRemaining = dayBasis.remaining;
        const listPriceUsd = bd.total;
        if (listPriceUsd <= 0) return { blocked: "no_price", row, status };

        const rate = liveUsdVndRate();

        // Quy tắc khuyến mãi:
        // - Nạp thêm token trên key cũ (addTokens > 0): Không áp dụng khuyến mãi.
        // - Gia hạn key (thêm ngày, days > 0 && addTokens === 0): Có thể nhận khuyến mãi Flash Sale hoặc VIP.
        let flash = { priceUsd: listPriceUsd, flashPct: 0, flashSaleId: null, flashExpiresAt: null, flashListUsd: listPriceUsd, isVip: false };
        if (days > 0 && addTokens === 0 && newRpm === 0) {
            flash = await apikeyFlashQuote(ctx, listPriceUsd, row.profileId);
        }

        const priceUsd = flash.priceUsd;
        return {
            row, cfg, status, addTokens, days, newRpm, bd, flash,
            listPriceUsd, priceUsd, rate,
            priceVnd: Math.round(priceUsd * rate),
        };
    };

    /** Báo khách ĐÚNG lý do lượt gia hạn bị chặn, kèm nút quay lại màn gia hạn của key. */
    const apikeyRenewBlocked = async (ctx, quote, { edit = false } = {}) => {
        const uiText = userUi(getLang(ctx));
        const keyId = quote?.row?.id;
        const text = `${iconOf("STATUS_ERROR")} ${uiText.apikeyRenewBlockedReason(quote.blocked)}`;
        const extra = {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, keyId ? `APIKEY_RN:${keyId}` : "APIKEY_MINE")]]),
        };
        if (edit && ctx.callbackQuery) return editMenu(ctx, text, extra);
        return ctx.reply(text, extra);
    };

    /** Tạo đơn GIA HẠN PENDING cho một phương thức thanh toán bất kỳ. */
    const apikeyCreateRenewOrder = async (ctx, { row, addTokens, days, newRpm = 0, priceUsd, priceVnd, rate, paymentMethod, flash = null }) => {
        const [user, product] = await Promise.all([getOrCreateUser(ctx.from), getApiKeyProduct()]);
        if (!product) throw new Error("Không khởi tạo được sản phẩm API Key");
        const flashFields = apikeyFlashOrderFields(flash, priceUsd, priceVnd, rate);
        return prisma.order.create({
            data: {
                odelegramId: String(ctx.from.id), chatId: String(ctx.chat.id),
                productId: product.id, quantity: 1,
                amount: priceVnd, discount: flashFields.flashDiscountAmount || 0,
                finalAmount: priceVnd, currency: "VND",
                status: "PENDING", paymentMethod, userId: user.id,
                cryptoUsdVndRate: rate, displayCurrency: "USD",
                ...flashFields,
                // Đơn GIA HẠN: mang id key cần sửa + phần cộng thêm. deliverApiKey
                // thấy apikeyRenewKeyId thì đi nhánh PATCH thay vì tạo key mới.
                apikeyRenewKeyId: row.id,
                apikeyAddTokens: addTokens,
                apikeyAddDays: days,
                apikeyNewRpm: newRpm,
                apikeyProfile: row.profileId ?? null,
            },
        });
    };

    /** Mô tả ngắn phần gia hạn: "+100M · +30 ngày · RPM 500". */
    const apikeyRenewSummary = (addTokens, days, newRpm, uiText) => [
        addTokens > 0 ? `+${formatTokens(addTokens)}` : null,
        days > 0 ? `+${days} ${uiText.apikeyDaysLabel}` : null,
        newRpm > 0 ? `RPM ${newRpm}` : null,
    ].filter(Boolean).join(" · ");

    /** Tên hiện trên tin thanh toán QR/USDT của đơn gia hạn. */
    const apikeyRenewOrderName = (addTokens, days, lang, newRpm = 0) => {
        const ui = userUi(lang);
        return `${ui.apikeyRenewTitle} ${apikeyRenewSummary(addTokens, days, newRpm, ui)}`;
    };

    /** Màn xác nhận gia hạn. `addM` = triệu token, `addDays` = số ngày. */
    const apikeyShowRenewConfirm = async (ctx, keyId, addM, addDays, wantRpm = 0, { edit = true } = {}) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const quote = await apikeyRenewQuote(ctx, keyId, addM, addDays, wantRpm);
        if (!quote) return apikeyShowStore(ctx, { edit });
        if (quote.blocked) return apikeyRenewBlocked(ctx, quote, { edit });
        const { row, addTokens, days, newRpm, bd, priceVnd, rate, flash } = quote;

        balanceCache.invalidate(String(ctx.from.id));
        const balance = await getBalance(ctx.from.id);

        const what = [
            addTokens > 0 ? `${iconOf("APIKEY_QUOTA")} ${uiText.apikeyRenewAddTokens}: <b>+${formatTokens(addTokens)}</b>` : null,
            days > 0 ? `${iconOf("APIKEY_DAYS")} ${uiText.apikeyRenewAddDays}: <b>+${days} ${uiText.apikeyDaysLabel}</b>` : null,
            newRpm > 0 ? `${iconOf("APIKEY_RPM")} ${uiText.apikeyRenewAddRpm}: <b>${bd.rpmFrom || "—"} → ${newRpm}</b>` : null,
        ].filter(Boolean).join("\n");

        const flashLine = flash?.flashPct
            ? `\n${iconOf(flash.isVip ? "VIP_DISCOUNT" : "ORDER_DISCOUNT")} ${flash.isVip ? "🎁" : "⚡"} <b>${flash.isVip ? "Giảm VIP" : "Flash sale"} −${flash.flashPct}%</b>: `
                + `<s>${formatUsdPrimary(Math.round(flash.flashListUsd * rate), "VND", { lang, rate, showEquivalent: false })}</s>`
                + ` → <b>-${formatUsdPrimary(Math.round((flash.flashListUsd - flash.priceUsd) * rate), "VND", { lang, rate, showEquivalent: false })}</b>`
            : "";

        const text = `${iconOf("APIKEY_CONFIRM")} <b>${uiText.apikeyRenewConfirmTitle}</b>
${DIVIDER}
<code>${escapeHtml(row.key)}</code>

${what}
${iconOf("FIELD_PRICE")} ${uiText.apikeyPrice}: <b>${formatUsdPrimary(priceVnd, "VND", { lang, rate })}</b>
${iconOf("WALLET")} ${uiText.apikeyBuyBalance}: <b>${formatUsdPrimary(balance, "VND", { lang, rate })}</b>

${bd.upgradeRpm ? uiText.apikeyRenewRpmFormula(bd) : uiText.apikeyRenewPriceFormula(bd)}${flashLine}`;

        const rows = [];
        const priceLabel = formatUsdPrimary(priceVnd, "VND", { lang, rate, showEquivalent: false });
        // Cùng luật với mua key mới: ví chỉ hiện khi đủ số dư, QR và USDT luôn hiện.
        const suffix = `${row.id}:${addM}:${days}:${newRpm}`;
        if (balance >= priceVnd) {
            rows.push([iconBtn("PAY_WALLET", uiText.apikeyPayWallet(priceLabel), `APIKEY_RNPAY:${suffix}`)]);
        }
        rows.push([iconBtn("PAY_QR", uiText.apikeyPayQr(priceLabel), `APIKEY_RNQR:${suffix}`)]);
        rows.push(...buildCryptoDepositRows({ lang }));
        if (balance < priceVnd) {
            rows.push([iconBtn("WALLET_DEPOSIT", uiText.apikeyTopupNeeded(formatUsdPrimary(priceVnd - balance, "VND", { lang, rate, showEquivalent: false })), "WALLET")]);
        }
        rows.push([iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RN:${row.id}`)]);
        rows.push([navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]);
        const extra = { parse_mode: "HTML", ...Markup.inlineKeyboard(rows) };
        if (edit) await editMenu(ctx, text, extra);
        else await sendMenu(ctx, text, extra);
    };

    bot.action(/^APIKEY_RNT:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        await apikeyShowRenewConfirm(ctx, ctx.match[1], Number(ctx.match[2]), 0);
    });

    bot.action(/^APIKEY_RND:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        await apikeyShowRenewConfirm(ctx, ctx.match[1], 0, Number(ctx.match[2]));
    });

    // Nâng RPM lên mức đã chọn.
    bot.action(/^APIKEY_RNR:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        await apikeyShowRenewConfirm(ctx, ctx.match[1], 0, 0, Number(ctx.match[2]));
    });

    // Gia hạn ngày kèm nâng RPM (key đã hết hạn).
    bot.action(/^APIKEY_RNX:([A-Za-z0-9_-]+):(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        await apikeyShowRenewConfirm(ctx, ctx.match[1], 0, Number(ctx.match[2]), Number(ctx.match[3]));
    });

    // Gói hồi sinh: token + ngày trong một đơn.
    bot.action(/^APIKEY_RNB:([A-Za-z0-9_-]+):(\d+):(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        await apikeyShowRenewConfirm(ctx, ctx.match[1], Number(ctx.match[2]), Number(ctx.match[3]));
    });

    // Nhập số tùy ý: đặt pendingAction rồi chờ khách gõ (xử lý ở handler text).
    const apikeyAskRenewCustom = async (ctx, kind) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const keyId = ctx.match[1];
        const loaded = await loadOwnKey(ctx, keyId);
        if (!loaded?.status?.ok) return apikeyShowStore(ctx);
        const { row, cfg, status } = loaded;
        const curRpm = status.rpm > 0 ? status.rpm : (row.rpm || 0);
        ctx.session.pendingAction = `APIKEY_RENEW_${kind}:${row.id}`;
        const prompt = kind === "T"
            ? uiText.apikeyRenewCustomTokensPrompt(cfg.maxBuyTokens > 0 ? cfg.maxBuyTokens : MAX_BUY_TOKENS)
            : kind === "D"
                ? uiText.apikeyRenewCustomDaysPrompt(MAX_KEY_DAYS)
                : uiText.apikeyRenewCustomRpmPrompt(curRpm, MAX_KEY_RPM);
        await editMenu(ctx, `${iconOf("APIKEY_CUSTOM")} <b>${uiText.apikeyRenewTitle}</b>\n${DIVIDER}\n${prompt}`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RN:${row.id}`)]]),
        });
    };
    bot.action(/^APIKEY_RNTC:([A-Za-z0-9_-]+)$/, (ctx) => apikeyAskRenewCustom(ctx, "T"));
    bot.action(/^APIKEY_RNDC:([A-Za-z0-9_-]+)$/, (ctx) => apikeyAskRenewCustom(ctx, "D"));
    bot.action(/^APIKEY_RNRC:([A-Za-z0-9_-]+)$/, (ctx) => apikeyAskRenewCustom(ctx, "R"));

    bot.action(/^APIKEY_RNPAY:([A-Za-z0-9_-]+):(\d+):(\d+)(?::(\d+))?$/, async (ctx) => {
        // CLAIM ĐỒNG BỘ TRƯỚC MỌI AWAIT — xem giải thích dài ở APIKEY_PAY. Gia hạn
        // còn nhạy hơn mua mới: PATCH quota_limit là TUYỆT ĐỐI, hai lần chạy song
        // song cùng đọc số cũ rồi cùng ghi → khách trả tiền hai lần, nhận một lần.
        if (isApikeyBusy(ctx.session)) {
            return ctx.reply(`${iconOf("STATUS_PENDING")} ${userUi(getLang(ctx)).apikeyBusy}`);
        }
        claimApikeyProcessing(ctx.session);
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);

        let order = null;
        try {
            const keyId = ctx.match[1];
            const addM = Number(ctx.match[2]);
            const days = Number(ctx.match[3]);
            const wantRpm = Number(ctx.match[4] || 0);
            if (Math.max(0, Math.floor(addM || 0)) <= 0 && days <= 0 && wantRpm <= 0) return apikeyShowStore(ctx);

            // Re-quote ngay trước khi trừ ví (tỷ giá và knob có thể đã đổi).
            const quote = await apikeyRenewQuote(ctx, keyId, addM, days, wantRpm);
            if (!quote) return apikeyShowStore(ctx);
            if (quote.blocked) return apikeyRenewBlocked(ctx, quote);
            const { row, status, addTokens, newRpm, priceUsd, priceVnd, rate } = quote;

            // Chặn sớm thứ provider sẽ từ chối, TRƯỚC khi trừ ví.
            const can = renewability(status);
            if ((addTokens > 0 && !can.canAddTokens) || (days > 0 && !can.canAddDays)) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${uiText.apikeyRenewNothing}`);
            }

            balanceCache.invalidate(String(ctx.from.id));
            invalidateWalletCache(ctx.from.id);
            const balance = await getBalance(ctx.from.id);
            if (balance < priceVnd) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${uiText.insufficientBalance}`, Markup.inlineKeyboard([
                    [iconBtn("WALLET_DEPOSIT", uiText.depositWallet, "WALLET")],
                    [iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RN:${row.id}`)],
                ]));
            }

            sendChatAction(ctx, "typing");
            order = await apikeyCreateRenewOrder(ctx, {
                row, addTokens, days, newRpm, priceUsd, priceVnd, rate, paymentMethod: "wallet",
                flash: quote.flash,
            });

            const paid = await walletPurchase(ctx.from.id, priceVnd, order.id, `Gia hạn API key ${apikeyRenewSummary(addTokens, days, newRpm, uiText)}`);
            if (!paid.success) {
                await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED" } }).catch(() => {});
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${paid.error}`, Markup.inlineKeyboard([
                    [iconBtn("WALLET_DEPOSIT", uiText.depositWallet, "WALLET")],
                ]));
            }
            let deliveryEntered = false;
            try {
                const promoted = await promoteSettledWalletOrder(order.id).catch(() => null);
                if (!promoted?.settled) {
                    await prisma.order.update({
                        where: { id: order.id },
                        data: {
                            status: "PAID",
                            paymentRef: paid.transaction?.id || `WALLET:${order.id}`,
                            walletSettledAt: new Date(),
                        },
                    });
                }
                order.status = "PAID";
                balanceCache.invalidate(String(ctx.from.id));

                await deleteCurrentCallbackMessage(ctx).catch(() => {});
                sendChatAction(ctx, "typing");
                // Giao ĐỒNG BỘ: deliverApiKey tự hoàn tiền nếu provider từ chối gia hạn.
                deliveryEntered = true;
                await deliverOrder({ prisma, telegram: ctx.telegram, order });
                invalidateOwnKeyStatusCache(row.externalId, row.profileId ?? null);
                sendLog("ORDER", `🔄 GIA HẠN key user ${ctx.from.id}: ${apikeyRenewSummary(addTokens, days, newRpm, uiText)} — ${formatPrice(priceVnd)}`);
            } catch (postDebitErr) {
                if (!deliveryEntered && priceVnd > 0) {
                    await walletRefund(String(ctx.from.id), priceVnd, order.id, "Hoàn tiền: lỗi hệ thống trước khi giao gia hạn key").catch(() => {});
                    await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED" } }).catch(() => {});
                }
                throw postDebitErr;
            }
        } catch (e) {
            console.error("[apikey renew] unexpected:", e);
            sendLog("ERROR", `Gia hạn key lỗi user ${ctx.from.id}: ${e.message}`);
            await ctx.reply(`${iconOf("STATUS_ERROR")} ${uiText.apikeyCreateFailed}`).catch(() => {});
        } finally {
            releaseApikeyProcessing(ctx.session);
        }
    });

    /**
     * Gia hạn trả bằng QR ngân hàng hoặc USDT. Chỉ tạo đơn PENDING rồi dựng màn
     * thanh toán — poller mới chuyển PAID và gọi deliverOrder.
     *
     * Gia hạn nhạy hơn mua mới vì PATCH quota_limit là TUYỆT ĐỐI (đọc-rồi-cộng),
     * nhưng ba lớp chặn chạy lại nằm hết ở `deliverApiKeyRenewal` (cờ WIP, ghi
     * DELIVERED trước khi gửi, gate deliveryRef) nên đường tiền nào cũng được bảo
     * vệ như nhau — ở đây tuyệt đối KHÔNG gọi provider.
     */
    const apikeyRenewPayLater = async (ctx, { keyId, addM, days, wantRpm = 0, network = null }) => {
        if (isApikeyBusy(ctx.session)) {
            return ctx.reply(`${iconOf("STATUS_PENDING")} ${userUi(getLang(ctx)).apikeyBusy}`);
        }
        claimApikeyProcessing(ctx.session);
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        let order = null;
        try {
            if (Math.max(0, Math.floor(addM || 0)) <= 0 && days <= 0 && wantRpm <= 0) return apikeyShowStore(ctx);
            // Admin có thể đã tắt mạng này sau khi nút được sinh ra.
            if (network && !getEnabledCryptoNetworks().includes(network)) {
                return apikeyShowRenewConfirm(ctx, keyId, addM, days, wantRpm);
            }

            const quote = await apikeyRenewQuote(ctx, keyId, addM, days, wantRpm);
            if (!quote) return apikeyShowStore(ctx);
            if (quote.blocked) return apikeyRenewBlocked(ctx, quote);
            const { row, status, addTokens, newRpm, priceUsd, priceVnd, rate } = quote;

            // Chặn sớm thứ provider sẽ từ chối, TRƯỚC khi khách chuyển tiền — để
            // khách trả rồi mới báo "không gia hạn được" là mất công hoàn tiền.
            const can = renewability(status);
            if ((addTokens > 0 && !can.canAddTokens) || (days > 0 && !can.canAddDays)) {
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${uiText.apikeyRenewNothing}`);
            }

            sendChatAction(ctx, network ? "typing" : "upload_photo");
            order = await apikeyCreateRenewOrder(ctx, {
                row, addTokens, days, newRpm, priceUsd, priceVnd, rate,
                paymentMethod: network ? `crypto_${network}` : "vietqr",
                flash: quote.flash,
            });
            const productName = apikeyRenewOrderName(addTokens, days, lang, newRpm);

            if (network) {
                await sendCryptoCheckout(ctx, { order, orderData: { productName }, network });
            } else {
                const checkout = await createCheckout({
                    orderId: order.id, amount: order.finalAmount, productName, quantity: 1,
                });
                // paymentRef = nội dung chuyển khoản: bank-poller dò đúng chuỗi này.
                await prisma.order.update({ where: { id: order.id }, data: { paymentRef: checkout.transferContent } });

                const paymentKey = `order:${order.id}`;
                clearPaymentMessages(ctx.chat.id).catch(() => {});
                deleteCurrentCallbackMessage(ctx).catch(() => {});
                getState(ctx.chat.id).paymentMessages.set(paymentKey, new Set());

                const payMsg = await ctx.reply(getPaymentMessage(checkout, lang), {
                    parse_mode: "HTML",
                    disable_web_page_preview: true,
                    ...Markup.inlineKeyboard([
                        [navBtn("CHECK_PAID", uiText.paidCheckAgain, `ORDER_BANK_CHECK:${order.id}`)],
                    ]),
                });
                rememberPaymentMessage(ctx, paymentKey, payMsg);
                sendQrPhoto(ctx, paymentKey, checkout.qrUrl, checkout.amount);
            }
            sendLog("ORDER", `⏳ GIA HẠN (${network ? `USDT ${cryptoNetworkLabel(network)}` : "QR"} chờ trả) user ${ctx.from.id}: ${apikeyRenewSummary(addTokens, days, newRpm, uiText)}`);
        } catch (e) {
            console.error("[apikey renew pay-later]", e);
            sendLog("ERROR", `Gia hạn ${network || "QR"} lỗi user ${ctx.from?.id}: ${e.message}`);
            // Đơn đã tạo mà chưa dựng được màn thanh toán thì huỷ — để PENDING là
            // khách có thể chuyển tiền vào một đơn không có nội dung chuyển khoản.
            if (order?.id) {
                await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED" } }).catch(() => {});
            }
            await ctx.reply(`${iconOf("STATUS_ERROR")} ${uiText.apikeyCreateFailed}`).catch(() => {});
        } finally {
            releaseApikeyProcessing(ctx.session);
        }
    };

    bot.action(/^APIKEY_RNQR:([A-Za-z0-9_-]+):(\d+):(\d+)(?::(\d+))?$/, (ctx) =>
        apikeyRenewPayLater(ctx, { keyId: ctx.match[1], addM: Number(ctx.match[2]), days: Number(ctx.match[3]), wantRpm: Number(ctx.match[4] || 0) }));

    bot.action(/^APIKEY_RNCR:(trc20|bep20|binance_pay):([A-Za-z0-9_-]+):(\d+):(\d+)$/i, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const msg = lang === "en"
            ? "💡 Choose a top-up method below, then tap 'Pay with Wallet' to renew your key."
            : lang === "zh"
                ? "💡 请选择下方的充值方式，然后点击“余额支付”续期密钥。"
                : "💡 Chọn phương thức nạp ví bên dưới, sau đó bấm 'Trừ ví' để gia hạn key.";
        return ctx.reply(msg, {
            ...Markup.inlineKeyboard([
                ...buildCryptoDepositRows({ lang }),
                [Markup.button.callback(lang === "en" ? "👛 Open Wallet" : lang === "zh" ? "👛 打开钱包" : "👛 Mở ví", "WALLET")],
                [Markup.button.callback(lang === "en" ? "🏠 Menu" : "🏠 Menu", "BACK_HOME")],
            ]),
        });
    });

    // Đổi bộ lọc danh sách key. Lưu trên User để lần sau vào vẫn nhớ (session
    // chết sau restart, mà đây là lựa chọn hiển thị khách mong được nhớ).
    bot.action(/^APIKEY_FLT:([a-z]+)$/, async (ctx) => {
        await answerCallback(ctx);
        const filter = normalizeKeyFilter(ctx.match[1]);
        await prisma.user.update({
            where: { telegramId: String(ctx.from.id) },
            // Ghi luôn cờ đời cũ cho khớp, phòng khi còn chỗ nào đọc nó.
            data: { keyFilter: filter, hideExpiredKeys: filter !== "all" },
        }).catch(() => {});
        const { text, kb } = await buildMyKeysScreen(ctx);
        await editMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...kb });
    });

    // Callback đời cũ còn nằm trong lịch sử chat của khách. Đưa về bộ lọc tương
    // đương thay vì để bấm vào không có gì xảy ra.
    bot.action(/^APIKEY_HIDEEXP:([01])$/, async (ctx) => {
        await answerCallback(ctx);
        const filter = ctx.match[1] === "1" ? "active" : "all";
        await prisma.user.update({
            where: { telegramId: String(ctx.from.id) },
            data: { keyFilter: filter, hideExpiredKeys: filter !== "all" },
        }).catch(() => {});
        const { text, kb } = await buildMyKeysScreen(ctx);
        await editMenu(ctx, text, { parse_mode: "HTML", disable_web_page_preview: true, ...kb });
    });

    // Product ẩn dùng cho Order API key (deliveryMode=API_KEY). Tạo 1 lần,
    // isActive=false + unlisted để không lọt vào danh mục/catalog/web shop.
    let _apikeyProductIdCache = null;
    const getApiKeyProduct = async () => {
        if (_apikeyProductIdCache) {
            const p = await prisma.product.findUnique({ where: { id: _apikeyProductIdCache } }).catch(() => null);
            if (p) return p;
            _apikeyProductIdCache = null;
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
                    icon: iconOf("APIKEY_BUY"),
                },
            }).catch(async () => {
                // Race: hai request cùng tạo → đọc lại bản của người thắng.
                return prisma.product.findUnique({ where: { code: "__API_KEY__" } });
            });
        }
        _apikeyProductIdCache = p?.id || null;
        return p;
    };

    /**
     * Kiểm tra lại lựa chọn + BÁO GIÁ LẠI ngay trước khi tạo đơn, dùng chung cho
     * cả ba đường thanh toán (ví / QR ngân hàng / USDT).
     *
     * Ba chỗ tự tính giá là ba chỗ có thể lệch nhau: tỷ giá USD/VND và giá/1M của
     * server đều đổi được giữa lúc khách xem màn xác nhận và lúc bấm nút. Trả null
     * khi không hợp lệ — lúc đó hàm đã tự đưa khách về đúng bước cần sửa.
     */
    const apikeyQuoteForPay = async (ctx, pid, tokens, rpm, tpm, validDays) => {
        if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
            await apikeyShowTokens(ctx, pid);
            return null;
        }
        if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
            await apikeyShowRpm(ctx, pid, tokens);
            return null;
        }
        if (!Number.isFinite(tpm) || tpm < MIN_KEY_TPM || tpm > MAX_KEY_TPM) {
            await apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM);
            return null;
        }
        // validDays = 0 hợp lệ (không hết hạn) nên chỉ chặn số âm / quá max.
        if (!Number.isFinite(validDays) || validDays < 0 || validDays > MAX_KEY_DAYS) {
            await apikeyShowDays(ctx, pid, tokens, rpm, tpm);
            return null;
        }
        // Giá lấy từ ĐÚNG server khách chọn — mỗi server một bộ knob riêng.
        const cfg = await getProfileConfig(pid).catch(() => null);
        // Trần token có thể đã bị hạ trong web admin sau khi callback được sinh ra.
        if (!cfg?.enabled || !cfg?.configured || Number(tokens) > cfg.maxBuyTokens) {
            await apikeyShowStore(ctx);
            return null;
        }
        const listPriceUsd = priceUsdForKey({ tokens, rpm, validDays }, cfg.usdPerMtoken, cfg);
        const rate = liveUsdVndRate();
        // Flash sale áp ở ĐÂY, không phải ở màn xác nhận: khách xem màn xác nhận lúc
        // 18:59 (còn ưu đãi) rồi bấm thanh toán lúc 19:07 (đã hết) thì phải trả giá
        // niêm yết — ngược lại thì ai cũng chờ ưu đãi tắt rồi mới bấm để được giảm.
        // Cùng lý do mà hàm này vốn đã re-quote tỷ giá.
        const flash = await apikeyFlashQuote(ctx, listPriceUsd, cfg.profileId);
        return { cfg, flash, priceUsd: flash.priceUsd, rate, priceVnd: Math.round(flash.priceUsd * rate) };
    };

    /**
     * Bốn field flash sale ghi lên đơn API key, tính MỘT lần cho cả ba đường thanh toán.
     *
     * `amount` là số THẬT SỰ THU (đã giảm) — khớp đơn sản phẩm thường, và là số
     * `delivery.js` hoàn vào ví khi provider không cấp được key. Hoàn theo giá niêm
     * yết là giữ tiền của khách; hoàn theo giá đã giảm mới đúng.
     *
     * `flashListAmount` giữ giá niêm yết để §6 cộng được "💸 tổng số tiền đã giảm" từ
     * những đơn ĐÃ GIAO, chứ không phải ước lượng từ số người bấm Nhận.
     */
    const apikeyFlashOrderFields = (flash, priceUsd, priceVnd, rate) => {
        const pct = Number(flash?.flashPct) || 0;
        if (!pct) {
            return {
                displayUnitPrice: priceUsd, displayFinalUsd: priceUsd,
                flashSaleId: null, flashDiscountPct: 0, flashListAmount: 0, flashDiscountAmount: 0,
            };
        }
        const listVnd = Math.round(Number(flash.flashListUsd) * rate);
        return {
            displayUnitPrice: Number(flash.flashListUsd), displayFinalUsd: priceUsd,
            flashSaleId: flash.flashSaleId, flashDiscountPct: pct,
            flashListAmount: listVnd,
            // Chốt ở 0: làm tròn VND hai lần có thể khiến list < final trên đơn quá nhỏ,
            // và một con số ÂM ở field "tiền đã giảm" sẽ làm tổng thống kê sai chiều.
            flashDiscountAmount: Math.max(0, listVnd - priceVnd),
        };
    };

    /**
     * Tạo đơn API key PENDING cho một phương thức thanh toán bất kỳ.
     *
     * Token/RPM/ngày/server ghi THẲNG lên order (không phải Setting JSON) để
     * deliverApiKey đọc lại đúng lựa chọn của khách kể cả sau restart — với đơn
     * QR/USDT điều này còn quan trọng hơn đơn ví, vì khách có thể trả tiền nhiều
     * phút sau, thậm chí sau khi bot đã khởi động lại.
     */
    const apikeyCreateOrder = async (ctx, {
        cfg, tokens, rpm, tpm, validDays, priceUsd, priceVnd, rate, paymentMethod, flash = null,
    }) => {
        const [user, product] = await Promise.all([getOrCreateUser(ctx.from), getApiKeyProduct()]);
        if (!product) throw new Error("Không khởi tạo được sản phẩm API Key");
        const flashFields = apikeyFlashOrderFields(flash, priceUsd, priceVnd, rate);
        const grossAmount = flashFields.flashListAmount || priceVnd;
        const discountAmount = Math.max(0, grossAmount - priceVnd);
        return prisma.order.create({
            data: {
                odelegramId: String(ctx.from.id),
                chatId: String(ctx.chat.id),
                productId: product.id,
                quantity: 1,
                amount: grossAmount,
                discount: discountAmount,
                finalAmount: priceVnd,
                currency: "VND",
                status: "PENDING",
                paymentMethod,
                userId: user.id,
                cryptoUsdVndRate: rate,
                displayCurrency: "USD",
                ...flashFields,
                apikeyTokens: tokens,
                apikeyRpm: rpm,
                apikeyTpm: tpm,
                apikeyValidDays: validDays,
                apikeyProfile: cfg.profileId,
            },
        });
    };

    /** Tên hiện trên tin thanh toán QR/USDT — đơn API key không có tên sản phẩm thật. */
    const apikeyOrderName = (tokens, lang) => `${userUi(lang).apikeyBuyTitle} ${formatTokens(tokens)}`;

    // Thanh toán bằng ví rồi giao key ngay. Số token/RPM ghi THẲNG lên order để
    // deliverApiKey đọc lại được sau restart (xem chú thích ở delivery.js).
    // APIKEY_UP = "nạp ví & trả" — cùng format callback như PAY, đi chung đường trừ
    // ví: thiếu số dư thì handler tự đẩy khách sang nạp thêm. Đăng ký hai regex
    // RIÊNG (không gộp PAY|UP); dùng function declaration (hoist) để đặt đăng ký
    // trước thân hàm.
    bot.action(/^APIKEY_PAY:(\d+):(\d+):(\d+):(\d+)(?::(\d+))?$/, apikeyWalletPayHandler);
    bot.action(/^APIKEY_UP:(\d+):(\d+):(\d+):(\d+)(?::(\d+))?$/, apikeyWalletPayHandler);
    async function apikeyWalletPayHandler(ctx) {
        // CLAIM ĐỒNG BỘ TRƯỚC MỌI AWAIT — kể cả answerCallback. answerCallback không
        // phải hàm async nhưng `await` trên nó vẫn nhường quyền điều khiển cho vòng lặp
        // sự kiện; đặt claim sau nó (như trước đây) mở lại đúng race đã sửa ở PAY_WALLET:
        // bấm 2 lần thật nhanh lọt qua cả 2 lần check, tạo 2 đơn, trừ ví 2 lần, cấp 2 key.
        if (isApikeyBusy(ctx.session)) {
            return ctx.reply(`${iconOf("STATUS_PENDING")} ${userUi(getLang(ctx)).apikeyBusy}`);
        }
        claimApikeyProcessing(ctx.session);
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);

        let order = null;
        let priceVnd = 0;
        // Giữ cờ apikeyProcessing xuyên suốt cả handler (kể cả deliverOrder) bằng finally
        // — thay vì tự tay set false rải rác ở từng nhánh return sớm. Trước đây cờ bị nhả
        // NGAY SAU khi order chuyển PAID, tức là TRƯỚC khi deliverOrder tạo key + gửi tin
        // xong; khoảng hở đó (round-trip xoá tin nhắn cũ) đủ để một cú bấm đúp lọt qua và
        // tạo đơn thứ hai trong lúc đơn đầu còn đang giao.
        try {
            const pid = Number(ctx.match[1]);
            const tokens = Number(ctx.match[2]);
            const rpm = Number(ctx.match[3]);
            // Callback mới: pid:tokens:rpm:tpm:days. Callback cũ (tin nhắn trong
            // lịch sử chat): pid:tokens:rpm:days — vị trí 4 lúc đó là days.
            const hasTpm = ctx.match[5] !== undefined;
            const tpm = hasTpm ? Number(ctx.match[4]) : DEFAULT_KEY_TPM;
            const validDays = Number(hasTpm ? ctx.match[5] : ctx.match[4]);
            if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
                return apikeyShowTokens(ctx, pid);
            }
            if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
                return apikeyShowRpm(ctx, pid, tokens);
            }
            if (!Number.isFinite(tpm) || tpm < MIN_KEY_TPM || tpm > MAX_KEY_TPM) {
                return apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM);
            }
            // validDays = 0 hợp lệ (không hết hạn) nên chỉ chặn số âm / quá max.
            if (!Number.isFinite(validDays) || validDays < 0 || validDays > MAX_KEY_DAYS) {
                return apikeyShowDays(ctx, pid, tokens, rpm, tpm);
            }

            // Giá lấy từ ĐÚNG server khách chọn — mỗi server một bộ knob riêng.
            const cfg = await getProfileConfig(pid).catch(() => null);
            if (!cfg?.enabled || !cfg?.configured) {
                return apikeyShowStore(ctx);
            }
            if (Number(tokens) > cfg.maxBuyTokens) {
                return apikeyShowStore(ctx);
            }

            // Re-quote NGAY TRƯỚC khi trừ ví: tỷ giá USD/VND và giá/1M có thể đã đổi
            // giữa lúc khách xem màn xác nhận và lúc bấm nút. Giá đầy đủ = token ×
            // hệ số RPM × hệ số ngày (khớp màn xác nhận).
            const listPriceUsd = priceUsdForKey({ tokens, rpm, validDays }, cfg.usdPerMtoken, cfg);
            const rate = liveUsdVndRate();
            const flash = await apikeyFlashQuote(ctx, listPriceUsd, cfg.profileId);
            const priceUsd = flash.priceUsd;
            priceVnd = Math.round(priceUsd * rate);

            balanceCache.invalidate(String(ctx.from.id));
            invalidateWalletCache(ctx.from.id);
            const balance = await getBalance(ctx.from.id);
            if (balance < priceVnd) {
                return ctx.reply(
                    `${iconOf("STATUS_ERROR")} ${uiText.insufficientBalance}`,
                    Markup.inlineKeyboard([
                        [iconBtn("WALLET_DEPOSIT", uiText.depositWallet, "WALLET")],
                        [iconBtn("NAV_BACK", uiText.apikeyChooseAgain, "APIKEY_BUY")],
                    ]),
                );
            }

            sendChatAction(ctx, "typing");
            const [user, product] = await Promise.all([
                getOrCreateUser(ctx.from),
                getApiKeyProduct(),
            ]);
            if (!product) throw new Error("Không khởi tạo được sản phẩm API Key");

            // Order PENDING trước, chỉ promote PAID sau khi trừ ví xong — crash giữa
            // hai bước thì đơn nằm PENDING và bị dọn, không kẹt PAID mà ví chưa trừ.
            order = await prisma.order.create({
                data: {
                    odelegramId: String(ctx.from.id),
                    chatId: String(ctx.chat.id),
                    productId: product.id,
                    quantity: 1,
                    amount: priceVnd,
                    discount: 0,
                    finalAmount: priceVnd,
                    currency: "VND",
                    status: "PENDING",
                    paymentMethod: "wallet",
                    userId: user.id,
                    cryptoUsdVndRate: rate,
                    displayCurrency: "USD",
                    ...apikeyFlashOrderFields(flash, priceUsd, priceVnd, rate),
                    // Field riêng của đơn API key — adapter Mongo nhận field lạ.
                    // Ghi RPM/ngày KHÁCH CHỌN (không phải cfg) để deliverApiKey đọc
                    // lại đúng lựa chọn sau restart.
                    apikeyTokens: tokens,
                    apikeyRpm: rpm,
                    apikeyTpm: tpm,
                    apikeyValidDays: validDays,
                    // Server khách chọn — deliverApiKey đọc lại để cấp key đúng nhóm
                    // model, kể cả khi bot restart giữa lúc trừ ví và lúc giao.
                    apikeyProfile: cfg.profileId,
                },
            });

            const paid = await walletPurchase(ctx.from.id, priceVnd, order.id, `Mua API key ${formatTokens(tokens)} token`);
            if (!paid.success) {
                await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED" } }).catch(() => {});
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${paid.error}`, Markup.inlineKeyboard([
                    [iconBtn("WALLET_DEPOSIT", uiText.depositWallet, "WALLET")],
                    [iconBtn("NAV_BACK", uiText.apikeyChooseAgain, "APIKEY_BUY")],
                ]));
            }

            await prisma.order.update({
                where: { id: order.id },
                data: { status: "PAID", paymentRef: paid.transaction?.id || `WALLET:${order.id}` },
            });
            order.status = "PAID";
            delete ctx.session.apikeyBuy;
            balanceCache.invalidate(String(ctx.from.id));

            await deleteCurrentCallbackMessage(ctx).catch(() => {});
            sendChatAction(ctx, "typing");
            // Giao ĐỒNG BỘ: deliverApiKey tự hoàn tiền nếu provider không cấp được key
            // (refund keyed theo order.id nên idempotent với walletPurchase ở trên).
            await deliverOrder({ prisma, telegram: ctx.telegram, order });
            sendLog("ORDER", `✅ APIKEY (ví) user ${ctx.from.id}: ${formatTokens(tokens)} token — ${formatPrice(priceVnd)}`);
        } catch (e) {
            console.error("[apikey buy] unexpected:", e);
            sendLog("ERROR", `APIKEY buy unexpected user ${ctx.from.id}: ${e.message}`);
            // deliverApiKey đã tự hoàn tiền + báo khách khi tạo key lỗi. Thử hoàn theo
            // order.id (idempotent): alreadyProcessed = đã hoàn rồi → KHÔNG gửi tin lỗi
            // lần hai. Chưa hoàn (lỗi trước lúc giao) → hoàn giờ và báo khách.
            let alreadyRefunded = false;
            if (order?.id && priceVnd > 0) {
                const r = await walletRefund(ctx.from.id, priceVnd, order.id, "Hoàn tiền: lỗi hệ thống khi tạo API key").catch(() => null);
                alreadyRefunded = Boolean(r?.alreadyProcessed);
            }
            if (!alreadyRefunded) {
                await ctx.reply(`${iconOf("STATUS_WARNING")} ${uiText.apikeyCreateFailed}`, {
                    ...Markup.inlineKeyboard([[navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]]),
                }).catch(() => {});
            }
        } finally {
            releaseApikeyProcessing(ctx.session);
        }
    }

    // Mua key bằng QR NGÂN HÀNG. Khác đường ví ở một điểm quyết định: đơn dừng ở
    // PENDING, bank-poller mới là chỗ chuyển PAID rồi gọi deliverOrder — nên KHÔNG
    // được giao key ở đây, và cũng không cần cờ apikeyProcessing bao trọn việc
    // giao. Bấm hai lần chỉ tạo hai đơn PENDING, đơn thừa tự huỷ khi hết hạn.
    bot.action(/^APIKEY_PAYQR:(\d+):(\d+):(\d+):(\d+)(?::(\d+))?$/, async (ctx) => {
        if (isApikeyBusy(ctx.session)) {
            return ctx.reply(`${iconOf("STATUS_PENDING")} ${userUi(getLang(ctx)).apikeyBusy}`);
        }
        claimApikeyProcessing(ctx.session);
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        let order = null;
        try {
            const pid = Number(ctx.match[1]);
            const tokens = Number(ctx.match[2]);
            const rpm = Number(ctx.match[3]);
            const hasTpm = ctx.match[5] !== undefined;
            const tpm = hasTpm ? Number(ctx.match[4]) : DEFAULT_KEY_TPM;
            const validDays = Number(hasTpm ? ctx.match[5] : ctx.match[4]);
            const quote = await apikeyQuoteForPay(ctx, pid, tokens, rpm, tpm, validDays);
            if (!quote) return;

            sendChatAction(ctx, "upload_photo");
            order = await apikeyCreateOrder(ctx, { ...quote, tokens, rpm, tpm, validDays, paymentMethod: "vietqr" });

            const checkout = await createCheckout({
                orderId: order.id,
                amount: order.finalAmount,
                productName: apikeyOrderName(tokens, lang),
                quantity: 1,
            });
            // paymentRef = nội dung chuyển khoản: bank-poller dò đúng chuỗi này.
            await prisma.order.update({ where: { id: order.id }, data: { paymentRef: checkout.transferContent } });
            delete ctx.session.apikeyBuy;

            const paymentKey = `order:${order.id}`;
            clearPaymentMessages(ctx.chat.id).catch(() => {});
            deleteCurrentCallbackMessage(ctx).catch(() => {});
            getState(ctx.chat.id).paymentMessages.set(paymentKey, new Set());

            const payMsg = await ctx.reply(getPaymentMessage(checkout, lang), {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                ...Markup.inlineKeyboard([
                    [navBtn("CHECK_PAID", uiText.paidCheckAgain, `ORDER_BANK_CHECK:${order.id}`)],
                ]),
            });
            rememberPaymentMessage(ctx, paymentKey, payMsg);
            sendQrPhoto(ctx, paymentKey, checkout.qrUrl, checkout.amount);
            sendLog("ORDER", `⏳ APIKEY (QR chờ trả) user ${ctx.from.id}: ${formatTokens(tokens)} token — ${formatPrice(order.finalAmount)}`);
        } catch (e) {
            console.error("[apikey buy qr]", e);
            sendLog("ERROR", `APIKEY QR user ${ctx.from?.id}: ${e.message}`);
            // Đơn mới tạo mà chưa dựng được QR thì huỷ luôn — để PENDING là khách
            // có thể chuyển tiền vào một đơn không có nội dung chuyển khoản.
            if (order?.id) {
                await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED" } }).catch(() => {});
            }
            await ctx.reply(`${iconOf("STATUS_WARNING")} ${uiText.apikeyCreateFailed}`, {
                ...Markup.inlineKeyboard([[navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]]),
            }).catch(() => {});
        } finally {
            releaseApikeyProcessing(ctx.session);
        }
    });

    // Callback thanh toán crypto đời cũ -> chọn mạng nạp ví đang được bật.
    bot.action(/^APIKEY_PAYCR:(trc20|bep20|binance_pay):(\d+):(\d+):(\d+):(\d+)$/i, async (ctx) => {
        if (isApikeyBusy(ctx.session)) {
            return ctx.reply(`${iconOf("STATUS_PENDING")} ${userUi(getLang(ctx)).apikeyBusy}`);
        }
        claimApikeyProcessing(ctx.session);
        try {
            await answerCallback(ctx);
            const lang = getLang(ctx);
            const msg = lang === "en"
                ? "💡 Choose a top-up method below, then tap 'Pay with Wallet' to receive your key."
                : lang === "zh"
                    ? "💡 请选择下方的充值方式，然后点击“余额支付”领取密钥。"
                    : "💡 Chọn phương thức nạp ví bên dưới, sau đó bấm 'Trừ ví' để nhận key.";
            return ctx.reply(msg, {
                ...Markup.inlineKeyboard([
                    ...buildCryptoDepositRows({ lang }),
                    [Markup.button.callback(lang === "en" ? "👛 Open Wallet" : lang === "zh" ? "👛 打开钱包" : "👛 Mở ví", "WALLET")],
                    [Markup.button.callback(lang === "en" ? "🏠 Menu" : "🏠 Menu", "BACK_HOME")],
                ]),
            });
        } finally {
            releaseApikeyProcessing(ctx.session);
        }
    });

    // Wallet - Show balance and deposit options
    bot.action("WALLET", async (ctx) => {
        answerCallback(ctx);
        const lang = getLang(ctx);
        // Rời màn nhập giftcode/số tiền → hủy flow, tránh tin nhắn kế tiếp bị nuốt.
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
        const [balance, , presets] = await Promise.all([
            getBalance(ctx.from.id),
            clearPaymentMessages(ctx.chat.id),
            getDepositPresets(),
        ]);
        await editMenu(ctx, walletMessage(balance, { lang }), buildWalletKeyboard(presets, { lang }));
    });

    bot.action("DEPOSIT_BANK", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const presets = await getDepositPresets();
        await editMenu(ctx, `<b>${uiText.bankDepositTitle}</b>
${DIVIDER}
${uiText.chooseBankDepositAmount}

${iconOf("EXCHANGE_RATE")} ${formatRateHint(lang)}`, {
            parse_mode: "HTML",
            ...buildBankDepositKeyboard(presets, { lang }),
        });
    });

    // Deposit - Create QR for deposit
    bot.action(/^DEPOSIT:(\d+)$/, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const amount = parseInt(ctx.match[1], 10);

        sendLog("DEPOSIT", `User ${ctx.from.id} requested DEPOSIT: ${amount} VND`);

        const tx = await createDeposit(ctx.from.id, amount);
        const depositContent = generateDepositContent(ctx.from.id, tx.id);
        const qrUrl = generateQRUrl(amount, depositContent);
        const expireMinutes = getExpireMinutes();
        const paymentKey = `deposit:${tx.id}`;

        // Dùng bank config SYNC (cache đã warm) — bỏ 1 round-trip DB (~200ms Atlas).
        const bank = getBankConfigSync();
        const bankAccount = bank.accountNumber;
        const bankName = bank.bankName;
        const accountName = bank.accountName;

        const msg = buildDepositMsg({ amount, depositContent, bankName, bankAccount, accountName, expireMinutes, lang });

        const depositKeyboard = Markup.inlineKeyboard([
            [iconUrlBtn("OPEN_QR", uiText.openQr, qrUrl)],
            [navBtn("CHECK_PAID", uiText.checkBank, `DEPOSIT_CHECK:${tx.id}`)],
            [navBtn("BACK_WALLET", uiText.backWallet, "WALLET")],
        ]);

        // Dọn tin cũ chạy nền — KHÔNG chờ, để text QR hiện ngay lập tức.
        clearPaymentMessages(ctx.chat.id).catch(() => {});
        deleteCurrentCallbackMessage(ctx).catch(() => {});

        // Send text immediately — no delay for user
        const depositMsg = await ctx.reply(msg, { parse_mode: "HTML", ...depositKeyboard });
        rememberPaymentMessage(ctx, paymentKey, depositMsg);

        // Ảnh QR gửi nền — Telegram tự fetch URL (ổn định hơn), fallback buffer.
        sendQrPhoto(ctx, paymentKey, qrUrl, amount);
    });

    // ... (rest of code) ...
    // ... (rest of code) ...
    bot.action("DEPOSIT:CUSTOM", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);

        sendLog("DEPOSIT", `User ${ctx.from.id} selected CUSTOM DEPOSIT`);

        ctx.session.pendingAction = "DEPOSIT_AMOUNT";

        await editMenu(ctx, `<b>${uiText.customDepositTitle}</b>
${DIVIDER}
${uiText.enterDepositAmount}

${uiText.minDeposit}
${uiText.depositExample}`, {
            ...Markup.inlineKeyboard([
                [Markup.button.callback(uiText.cancel, "WALLET")],
            ]),
        });
    });

    // Giftcode — mở màn nhập mã
    bot.action("REDEEM_GIFTCODE", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);

        ctx.session.pendingAction = "REDEEM_GIFTCODE";

        await editMenu(ctx, giftcodePromptText(lang), {
            parse_mode: "HTML",
            ...giftcodePromptKeyboard(lang),
        });
    });

    // Transaction history
    bot.action("TX_HISTORY", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const transactions = await getTransactionHistory(ctx.from.id, 10);

        if (transactions.length === 0) {
            return editMenu(ctx, `<b>${uiText.txHistoryTitle}</b>
${DIVIDER}
${uiText.noTransactions}`, {
                ...Markup.inlineKeyboard([[Markup.button.callback(uiText.menu, "BACK_HOME")]]),
            });
        }

        const lines = transactions.map((tx) => {
            const sign = tx.amount >= 0 ? "+" : "";
            const status = tx.status === "SUCCESS" ? uiText.success : tx.status === "PENDING" ? uiText.pending : uiText.failed;
            return `${escapeHtml(tx.type)} · ${status}
${sign}${formatUsdPrimary(Math.abs(tx.amount), "VND", { lang, rate: liveUsdVndRate() })} | ${uiText.balance}: ${formatUsdPrimary(tx.balanceAfter, "VND", { lang, rate: liveUsdVndRate() })}
${formatDateTime(tx.createdAt)}`;
        });

        await editMenu(ctx, `<b>${uiText.txHistoryTitle}</b>
${DIVIDER}
${lines.join("\n\n")}`, {
            ...Markup.inlineKeyboard([[Markup.button.callback(uiText.menu, "BACK_HOME")]]),
        });
    });

    // Referral v2 (màn chính Giới thiệu, Copy Referral Key, Đổi điểm /tok, Mã WEL, Đua Top, Lịch sử, Luật, Check Join)
    referralBot.register(bot);

    // Helper: Shared Product List UI
    const renderProductList = async (ctx) => {
        return renderCategoryList(1, { lang: getLang(ctx) });
    };

    async function showProductDetail(ctx, productId, quantity = 1) {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const [product, hiddenIds] = await Promise.all([
            getCachedProduct(productId),
            getHiddenCategoryIds().catch(() => new Set()),
        ]);

        if (!product || !product.isActive || (!product.unlisted && isProductHiddenByCategory(product, hiddenIds))) {
            return editMenu(ctx, uiText.productUnavailableLong, {
                ...Markup.inlineKeyboard([
                    [Markup.button.callback(uiText.products, "LIST_PRODUCTS")],
                    [Markup.button.callback(uiText.menu, "BACK_HOME")],
                ]),
            });
        }

        const adminUsername = process.env.ADMIN_TELEGRAM || "admin";
        if (product.deliveryMode === "CONTACT") {
            return editMenu(ctx, contactProductMessage({ product, adminUsername, lang }), {
                ...buildContactProductKeyboard(adminUsername, product.categoryId, lang),
            });
        }

        const [stockCount, soldCount, iconSetting, flashOffer] = await Promise.all([
            getProductLiveStock(product),
            getCachedSoldCount(product.id),
            getCachedIconOverrides(),
            getActiveFlashOffer(ctx.from?.id, product.id, { isAdmin: false }),
        ]);
        const inStock = isProductInStock(product, stockCount);

        // Inject tg: icon from icon_overrides or inherit parent category icon if product has no iconEmojiId set
        let productDisplay = await withResolvedProductIcon(product, iconSetting);
        // Giá của CHÍNH khách đang xem. Đặt SAU bước icon vì cả hai đều trả bản copy —
        // làm ngược lại thì bước icon sẽ spread từ bản gốc và xoá mất giá ưu đãi.
        // `getCachedProduct` trả object DÙNG CHUNG, nên tuyệt đối không mutate ở đây.
        productDisplay = applyOfferToProduct(productDisplay, flashOffer);

        // promptMode: sản phẩm có giá > 0 và còn hàng → dùng text input thay vì nút qty
        const usePrompt = inStock && productDisplay.price > 0;
        const text = productDetailMessage({
            product: productDisplay,
            stockCount,
            soldCount: soldCount + (product.soldFake || 0),
            lang,
            flash: flashViewOf(productDisplay),
        });
        const keyboard = buildProductDetailKeyboard({
            productId: product.id,
            inStock,
            categoryId: product.categoryId,
            stockCount,
            deliveryMode: product.deliveryMode,
            promptMode: usePrompt,
            lang,
        });

        const imageSource = product.imageFileId || product.imageUrl;
        if (imageSource) {
            const isPhotoMsg = !!(ctx.callbackQuery?.message?.photo?.length);
            if (isPhotoMsg) {
                const caption = truncateHtmlCaption(text, 1000);
                try {
                    const edited = await ctx.editMessageMedia(
                        { type: "photo", media: imageSource, caption, parse_mode: "HTML" },
                        keyboard,
                    );
                    cacheProductImageFileId(product, edited);
                } catch (e) {
                    if (!e.message?.includes("message is not modified")) {
                        try {
                            await ctx.editMessageCaption(caption, { parse_mode: "HTML", ...keyboard });
                        } catch (e2) {
                            if (!e2.message?.includes("message is not modified")) {
                                await editMenu(ctx, text, keyboard);
                            }
                        }
                    }
                }
            } else {
                // GỬI ẢNH TRƯỚC, dọn tin cũ CHẠY NỀN bằng 1 call deleteMessages.
                const state = getState(ctx.chat.id);
                const staleIds = [
                    ctx.callbackQuery?.message?.message_id,
                    state.lastMenuId,
                    ...state.tempMessages.splice(0),
                ];
                state.lastMenuId = null;
                try {
                    const caption = truncateHtmlCaption(text, 1000);
                    const msg = await ctx.replyWithPhoto(imageSource, { caption, parse_mode: "HTML", ...keyboard });
                    state.lastMenuId = msg.message_id;
                    cacheProductImageFileId(product, msg);
                    safeDeleteBatch(ctx.telegram, ctx.chat.id, staleIds).catch(() => {});
                } catch {
                    // Gửi ảnh hỏng → quay về sửa tin cũ, nên KHÔNG xoá nó đi.
                    state.lastMenuId = ctx.callbackQuery?.message?.message_id || null;
                    await editMenu(ctx, text, keyboard);
                }
            }
        } else {
            await editMenu(ctx, text, keyboard);
        }

        // Gửi prompt nhập Gmail / Username Bot (cho SP slot / upgrade_account) hoặc số lượng
        if (usePrompt) {
            const inputReqs = getApiPurchaseRequirements(product);
            if (inputReqs) {
                delete ctx.session?.customQuantityProduct;
                await promptApiCustomerInput(ctx, product, inputReqs, lang);
            } else {
                delete ctx.session?.customInputProduct;
                ctx.session.customQuantityProduct = product.id;
                const maxStock = stockCount !== null && stockCount !== undefined && stockCount > 0 ? stockCount : null;
                const rangeText = maxStock ? ` (1-${maxStock})` : "";
                const promptMsg = await ctx.reply(
                    uiText.quantityPrompt(rangeText)
                );
                getState(ctx.chat.id).tempMessages.push(promptMsg.message_id);
            }
        }
    }

    async function promptApiCustomerInput(ctx, product, reqs, lang = "vi") {
        const mode = reqs?.needsCustomerEmail ? "email" : "accounts";
        ctx.session.customInputProduct = { productId: product.id, mode };
        const msg = mode === "email"
            ? (lang === "en"
                ? "📧 Please enter the Gmail address to receive the invitation (1 email per order):"
                : lang === "zh"
                    ? "📧 请输入接收邀请的 Gmail 邮箱（每单限 1 个邮箱）："
                    : "📧 Vui lòng nhập địa chỉ Gmail nhận lời mời (mỗi đơn 1 Gmail):")
            : (lang === "en"
                ? "🤖 Please enter the Telegram Bot username(s) (1 per line if ordering multiple, e.g. BotFather):"
                : lang === "zh"
                    ? "🤖 请输入 Telegram 机器人用户名（多个请每行一个，例如：BotFather）："
                    : "🤖 Vui lòng nhập Username Bot Telegram cần tăng (mỗi dòng 1 username nếu mua nhiều, ví dụ: BotFather):");
        const promptMsg = await ctx.reply(msg);
        getState(ctx.chat.id).tempMessages.push(promptMsg.message_id);
    }

    // List products (Inline Action)
    // Show categories
    bot.action("LIST_PRODUCTS", async (ctx) => {
        await answerCallback(ctx);
        const ui = await renderCategoryList(1, { lang: getLang(ctx) });

        await editMenu(ctx, ui.text, ui.keyboard);
    });

    bot.action(/^category_page:(\d+)$/i, async (ctx) => {
        await answerCallback(ctx);
        const ui = await renderCategoryList(Number(ctx.match[1]), { lang: getLang(ctx) });
        await editMenu(ctx, ui.text, ui.keyboard);
    });

    bot.hears("🛍️ Sản Phẩm", async (ctx) => {
        const ui = await renderCategoryList(1, { lang: getLang(ctx) });
        await cleanReply(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
    });

    bot.hears("❌ Đóng", async (ctx) => {
        if (ctx.session) ctx.session.replyKbdVer = null;
        try { await ctx.deleteMessage(); } catch {}
        await ctx.reply("Đã đóng menu. Gõ /start hoặc /menu để mở lại.", Markup.removeKeyboard());
    });

    bot.hears(/^.{0,5}\s?Ẩn menu$/u, async (ctx) => {
        if (ctx.session) ctx.session.replyKbdVer = null;
        try { await ctx.deleteMessage(); } catch {}
        await ctx.reply("Đã ẩn menu. Gõ /start hoặc /menu để mở lại.", Markup.removeKeyboard());
    });

    // Show products in category
    bot.action(/^(?:CATEGORY:|category:)(.+)$/i, async (ctx) => {
        await answerCallback(ctx);
        const categoryId = ctx.match[1];
        const ui = await renderProductsInCategory(categoryId, 1, { lang: getLang(ctx), ...flashCtx(ctx) });

        if (ui.imageFileId) {
            if (ctx.callbackQuery?.message?.photo?.length) {
                try {
                    await ctx.editMessageMedia(
                        { type: "photo", media: ui.imageFileId, caption: ui.text, parse_mode: "HTML" },
                        ui.keyboard,
                    );
                    getState(ctx.chat.id).lastMenuId = ctx.callbackQuery.message.message_id;
                    return;
                } catch (e) {
                    if (e.message?.includes("message is not modified")) return;
                }
            }
            // Xoá menu cũ chạy nền rồi gửi ảnh ngay — không bắt user đợi round-trip
            // xoá xong mới thấy nội dung mới.
            const state = getState(ctx.chat.id);
            if (state.lastMenuId) {
                const oldId = state.lastMenuId;
                state.lastMenuId = null;
                safeDelete(ctx, oldId).catch(() => {});
            }
            try {
                const imgMsg = await ctx.telegram.sendPhoto(ctx.chat.id, ui.imageFileId, {
                    caption: ui.text,
                    parse_mode: "HTML",
                    ...ui.keyboard,
                });
                state.lastMenuId = imgMsg.message_id;
                return;
            } catch {
                // fallback to text if photo send fails
            }
        }

        await editMenu(ctx, ui.text, ui.keyboard);
    });

    bot.action(/^products:(.+):(\d+)$/i, async (ctx) => {
        await answerCallback(ctx);
        const categoryId = ctx.match[1];
        const page = Number(ctx.match[2]);
        const ui = await renderProductsInCategory(categoryId, page, { lang: getLang(ctx), ...flashCtx(ctx) });
        await editMenu(ctx, ui.text, ui.keyboard);
    });

    bot.action(/^products_refresh:(.+):(\d+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        const toast = lang === "en" ? "🔄 Stock refreshed" : lang === "zh" ? "🔄 库存已刷新" : "🔄 Đã làm mới tồn kho";
        await answerCallback(ctx, toast);
        const categoryId = ctx.match[1];
        const page = Number(ctx.match[2]);
        const ui = await renderProductsInCategory(categoryId, page, { lang, ...flashCtx(ctx), forceRefresh: true });
        await editMenu(ctx, ui.text, ui.keyboard);
    });

    // Product detail
    bot.action(/^(?:PRODUCT:|product:)(.+)$/i, async (ctx) => {
        await answerCallback(ctx);
        const productId = ctx.match[1];
        delete ctx.session?.customQuantityProduct;
        delete ctx.session?.customInputProduct;
        await showProductDetail(ctx, productId, 1);
    });

    bot.action(/^qty_(inc|dec):(.+):(\d+)$/i, async (ctx) => {
        await answerCallback(ctx, userUi(getLang(ctx)).chooseProductToChangeQuantity);
    });

    bot.action(/^noop:/i, async (ctx) => {
        await answerCallback(ctx, userUi(getLang(ctx)).chooseProductToChangeQuantity);
    });

    // Custom quantity — prompt user to type a number
    bot.action(/^CUSTOM_QTY:(.+)$/i, async (ctx) => {
        answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const productId = ctx.match[1];

        const product = await getCachedProduct(productId);
        if (!product || !product.isActive) {
            return ctx.reply(uiText.productUnavailable);
        }

        const [liveStock, priced] = await Promise.all([
            getProductLiveStock(product),
            flashProduct(product, ctx),
        ]);
        if (liveStock !== null && liveStock <= 0) {
            return ctx.reply(t("productOutOfStock", lang));
        }

        ctx.session.customQuantityProduct = productId;

        const stockInfo = liveStock !== null ? ` (${uiText.stockLeft(liveStock)})` : "";
        await editMenu(ctx,
            `<b>${escapeHtml(priced.name)}</b>\n${DIVIDER}\n` +
            `${uiText.price}: <b>${flashPriceHtml(priced, lang, flashViewOf(priced))}</b>/${uiText.each}${stockInfo}\n\n` +
            `${uiText.enterQuantity}:`,
            { parse_mode: "HTML" }
        );
    });

    // Fallback for old qty_set buttons → buy now
    bot.action(/^qty_set:(.+):(\d+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        answerCallback(ctx, userUi(lang).preparingOrder);
        const productId = ctx.match[1];
        const quantity = Math.max(1, Number(ctx.match[2]));
        const product = await getCachedProduct(productId);
        if (!product || !product.isActive || product.price <= 0) return ctx.reply(userUi(lang).productUnavailable);
        const stockCheck = await validateStockForQuantity(product, quantity, lang);
        if (!stockCheck.ok) return ctx.reply(stockCheck.message);
        const orderData = await createPendingOrder(ctx, product, quantity);
        await processPaymentFlow(ctx, orderData, {
            prefetchedProduct: product,
            prefetchedStockCount: stockCheck.stockCount,
        });
    });

    // "Nhập số khác" → prompt text input
    bot.action(/^QTY_TYPE:(.+)$/i, async (ctx) => {
        answerCallback(ctx);
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const productId = ctx.match[1];

        const product = await getCachedProduct(productId);
        if (!product || !product.isActive) {
            return ctx.reply(uiText.productUnavailable);
        }

        const [liveStock, priced2] = await Promise.all([
            getProductLiveStock(product),
            flashProduct(product, ctx),
        ]);
        if (liveStock !== null && liveStock <= 0) {
            return ctx.reply(t("productOutOfStock", lang));
        }

        ctx.session.customQuantityProduct = productId;

        await editMenu(ctx,
            `<b>${uiText.enterQuantityTitle}</b>\n${DIVIDER}\n` +
            `${uiText.product}: <b>${escapeHtml(priced2.name)}</b>\n` +
            `${uiText.price}: <b>${flashPriceHtml(priced2, lang, flashViewOf(priced2))}</b>\n\n` +
            `${uiText.quantityExample}`,
            { parse_mode: "HTML" }
        );
    });

    // Select quantity -> Ask for coupon
    bot.action(/^QTY:(.+):(\d+)$/i, async (ctx) => {
        answerCallback(ctx);
        const lang = getLang(ctx);
        const productId = ctx.match[1];
        const quantity = Number(ctx.match[2]);

        const product = await getCachedProduct(productId);
        if (!product || !product.isActive) {
            return ctx.reply(t("productOutOfStock", lang));
        }

        const stockCheck = await validateStockForQuantity(product, quantity, lang);
        if (!stockCheck.ok) {
            return ctx.reply(stockCheck.message);
        }

        await createPendingOrder(ctx, product, quantity);

        // Go directly to payment (skip coupon)
        await processPaymentFlow(ctx, ctx.session.pendingOrder, {
            prefetchedProduct: product,
            prefetchedStockCount: stockCheck.stockCount,
        });
    });

    bot.action(/^buy_now:(.+):(\d+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        answerCallback(ctx, userUi(lang).preparingOrder);
        const productId = ctx.match[1];
        const quantity = Math.max(1, Number(ctx.match[2]) || 1);

        const product = await getCachedProduct(productId);
        if (!product || !product.isActive || product.price <= 0) {
            return ctx.reply(userUi(lang).productUnavailable);
        }

        const stockCheck = await validateStockForQuantity(product, quantity, lang);
        if (!stockCheck.ok) {
            return ctx.reply(stockCheck.message);
        }

        const inputReqs = getApiPurchaseRequirements(product);
        if (inputReqs) {
            return promptApiCustomerInput(ctx, product, inputReqs, lang);
        }

        const orderData = await createPendingOrder(ctx, product, quantity);
        await processPaymentFlow(ctx, orderData, {
            prefetchedProduct: product,
            prefetchedStockCount: stockCheck.stockCount,
        });
    });

    // Reply-keyboard menu labels — never treat these as coupon/quantity/giftcode input.
    // Gồm cả nhãn en/zh: bàn phím dưới đổi theo ngôn ngữ, thiếu nhãn nào thì text nút
    // đó bị handler nhập liệu nuốt và khách nhận lỗi "mã không hợp lệ".
    const MENU_KEYWORDS = [
        "Mua hàng", "Buy", "购买",
        "Ví", "Wallet", "钱包",
        "Đơn hàng", "Orders", "订单",
        "Tài khoản", "Account", "账户",
        "Sản phẩm", "Products", "商品",
        "Hỗ trợ", "Help", "帮助",
        "Giới thiệu", "Giới thiệu & Điểm", "Referral", "Referral & Points", "推荐", "推荐与积分",
        "Ngôn ngữ", "Language", "语言",
        "Ẩn menu", "Hide menu", "隐藏菜单",
        "Admin",
    ];

    // Handle coupon input
    bot.on("text", async (ctx, next) => {
        // Yield to admin session handler (registered after createBot via registerAdminCommands)
        if (hasAdminSession(ctx.from?.id)) return next();
        // Đang chờ nhập giftcode/số tiền nạp → nhường cho handler của flow đó, nếu không
        // pendingOrder cũ còn sót sẽ nuốt mã giftcode và báo "mã giảm giá không hợp lệ".
        if (ctx.session?.pendingAction) return next();

        // If user tapped a reply-keyboard button, clear any active input session and pass through
        const rawText = ctx.message.text.trim();
        if (MENU_KEYWORDS.some(kw => rawText === kw || rawText.endsWith(" " + kw))) {
            delete ctx.session?.customQuantityProduct;
            delete ctx.session?.customInputProduct;
            delete ctx.session?.pendingOrder;
            return next();
        }

        // Handle customer email / bot username input for API slot & upgrade_account products
        if (ctx.session?.customInputProduct) {
            if (rawText.startsWith("/")) return next();
            const lang = getLang(ctx);
            const uiText = userUi(lang);
            const { productId, mode } = ctx.session.customInputProduct;
            const product = await getCachedProduct(productId);
            if (!product || !product.isActive) {
                delete ctx.session.customInputProduct;
                return ctx.reply(uiText.productUnavailable);
            }

            let quantity = 1;
            let providerCustomerInput = null;
            if (mode === "email") {
                const email = rawText.trim().toLowerCase();
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
                    const errMsg = lang === "en"
                        ? "❌ Invalid email. Please enter a valid Gmail address (e.g. name@gmail.com):"
                        : lang === "zh"
                            ? "❌ 邮箱格式无效，请输入有效的 Gmail 地址："
                            : "❌ Email chưa hợp lệ. Vui lòng nhập đúng địa chỉ Gmail (vd: ten@gmail.com):";
                    return ctx.reply(errMsg, Markup.inlineKeyboard([[Markup.button.callback(uiText.cancel, "LIST_PRODUCTS")]]));
                }
                quantity = 1;
                providerCustomerInput = { email };
            } else {
                const accounts = [...new Set(
                    rawText
                        .split(/\r?\n|,/)
                        .map((s) => s.trim().replace(/^@+/, "").trim())
                        .filter((s) => s.length >= 2 && s.length <= 200 && !/\s/.test(s)),
                )];
                if (!accounts.length || accounts.length > 50) {
                    const errMsg = lang === "en"
                        ? "❌ Invalid username. Please enter 1 bot username per line (e.g. BotFather):"
                        : lang === "zh"
                            ? "❌ 用户名无效，请每行输入一个机器人用户名："
                            : "❌ Username chưa hợp lệ. Vui lòng nhập username bot (vd: BotFather, mỗi dòng 1 bot):";
                    return ctx.reply(errMsg, Markup.inlineKeyboard([[Markup.button.callback(uiText.cancel, "LIST_PRODUCTS")]]));
                }
                quantity = accounts.length;
                providerCustomerInput = { accounts };
            }

            const stockCount = await getProductLiveStock(product);
            if (stockCount !== null && stockCount < quantity) {
                return ctx.reply(
                    uiText.stockShortageDetail(stockCount, quantity),
                    Markup.inlineKeyboard([[Markup.button.callback(uiText.backProduct, `PRODUCT:${productId}`)]]),
                );
            }

            delete ctx.session.customInputProduct;
            const orderData = await createPendingOrder(ctx, product, quantity);
            orderData.providerCustomerInput = providerCustomerInput;
            ctx.session.pendingOrder = orderData;

            await processPaymentFlow(ctx, ctx.session.pendingOrder, {
                prefetchedProduct: product,
                prefetchedStockCount: stockCount,
            });
            return;
        }

        // Handle custom quantity input first
        if (ctx.session?.customQuantityProduct) {
            const lang = getLang(ctx);
            const uiText = userUi(lang);
            const productId = ctx.session.customQuantityProduct;
            delete ctx.session.customQuantityProduct;
            const quantityText = ctx.message.text.trim();
            const quantity = parseInt(quantityText, 10);

            // Validate quantity
            if (isNaN(quantity) || quantity < 1) {
                return ctx.reply(
                    uiText.invalidQuantity,
                    Markup.inlineKeyboard([[Markup.button.callback(uiText.cancel, "LIST_PRODUCTS")]])
                );
            }

            if (quantity > 999) {
                return ctx.reply(
                    uiText.quantityTooLarge,
                    Markup.inlineKeyboard([[Markup.button.callback(uiText.cancel, "LIST_PRODUCTS")]])
                );
            }

            // Get product and validate stock
            const product = await getCachedProduct(productId);
            if (!product || !product.isActive) {
                return ctx.reply(uiText.productUnavailable);
            }

            const stockCount = await getProductLiveStock(product);
            if (stockCount !== null && stockCount < quantity) {
                return ctx.reply(
                    uiText.stockShortageDetail(stockCount, quantity),
                    Markup.inlineKeyboard([[Markup.button.callback(uiText.backProduct, `PRODUCT:${productId}`)]])
                );
            }

            // Create pending order
            await createPendingOrder(ctx, product, quantity);

            // Go to payment
            await processPaymentFlow(ctx, ctx.session.pendingOrder, {
                prefetchedProduct: product,
                prefetchedStockCount: stockCount,
            });
            return;
        }

        // Handle coupon input
        if (!ctx.session?.pendingOrder) return next();
        if (ctx.message.text.startsWith("/")) return next();

        const lang = getLang(ctx);
        const couponCode = ctx.message.text.trim();
        const order = ctx.session.pendingOrder;

        const result = await validateCoupon(couponCode, order.amount, ctx.from.id);

        if (!result.valid) {
            let errorMsg;
            switch (result.error) {
                case "EXPIRED": errorMsg = t("couponExpired", lang); break;
                case "USED_UP": errorMsg = t("couponUsedUp", lang); break;
                case "MIN_ORDER": errorMsg = t("couponMinOrder", lang, { min: formatUsdPrimary(result.minOrder, "VND", { lang, rate: liveUsdVndRate() }) }); break;
                case "VIP_REQUIRED": errorMsg = `${iconOf("STATUS_ERROR")} Mã này chỉ dành cho thành viên VIP${result.vipLevel > 1 ? ` cấp ${result.vipLevel}` : ""}+`; break;
                default: errorMsg = t("couponInvalid", lang);
            }


            // Delete user's invalid coupon message
            await safeDelete(ctx);

            return ctx.reply(errorMsg + "\n\n" + t("enterCoupon", lang), Markup.inlineKeyboard([
                [navBtn("SKIP_COUPON", t("skipCoupon", lang), "SKIP_COUPON")],
                [Markup.button.callback(t("cancel", lang), "LIST_PRODUCTS")],
            ]));
        }

        const discount = calculateDiscount(result.coupon, order.amount);
        ctx.session.pendingOrder.couponId = result.coupon.id;
        ctx.session.pendingOrder.couponDiscount = discount;

        // processPaymentFlow sẽ stack coupon + quantity discount và tính finalAmount
        await processPaymentFlow(ctx, ctx.session.pendingOrder);
    });

    // Skip coupon -> Go to payment
    bot.action("SKIP_COUPON", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const order = ctx.session.pendingOrder;

        if (!order) return ctx.reply(userUi(lang).sessionExpired);

        // Bỏ coupon nhưng giữ quantity discount — processPaymentFlow tính lại
        order.couponId = null;
        order.couponDiscount = 0;

        // Go directly to payment (VietQR only)
        await processPaymentFlow(ctx, order);
    });

    // Process payment - Check wallet first, then show options
    async function processPaymentFlow(ctx, orderData, { prefetchedProduct = null, prefetchedStockCount = undefined } = {}) {
        const lang = getLang(ctx);
        const [balance, rawProduct, flashOffer, qtyPct, dbUser, coupon] = await Promise.all([
            getBalance(ctx.from.id),
            prefetchedProduct ? Promise.resolve(prefetchedProduct) : prisma.product.findUnique({ where: { id: orderData.productId } }),
            getActiveFlashOffer(ctx.from?.id, orderData.productId, { isAdmin: false }),
            getQuantityDiscountPercent(orderData.productId, orderData.quantity),
            getOrCreateUser(ctx.from).catch(() => null),
            orderData.couponId ? prisma.coupon.findUnique({ where: { id: orderData.couponId } }) : Promise.resolve(null),
        ]);
        if (!rawProduct || !rawProduct.isActive) {
            ctx.session.pendingOrder = null;
            return ctx.reply(userUi(lang).productNotFound || userUi(lang).genericError);
        }
        // ⚠️ ĐÂY LÀ CỔ HẼ TIỀN của đơn hàng thường. Cả ba đường thanh toán (ví / QR
        // ngân hàng / USDT) đều đọc `orderData.finalAmount` do hàm này ghi ra.
        //
        // Giá flash sale phải được áp Ở ĐÂY, không phải chỉ ở màn hiển thị: áp ở màn
        // hình mà quên ở đây thì khách thấy giá giảm rồi bị thu giá gốc — đúng loại
        // lỗi trông như bot lừa tiền. Ngược lại (áp ở đây, quên màn hình) thì khách
        // bị bất ngờ bởi một con số thấp hơn mình đã đọc.
        const product = applyOfferToProduct(rawProduct, flashOffer);
        let stockCheck;
        if (prefetchedStockCount !== undefined) {
            const ui = userUi(lang);
            if (!(await isProductSellable(product))) {
                stockCheck = { ok: false, message: ui.productUnavailable };
            } else if (prefetchedStockCount === null || prefetchedStockCount === undefined) {
                stockCheck = { ok: true };
            } else if (prefetchedStockCount <= 0) {
                stockCheck = { ok: false, message: t("productOutOfStock", lang) };
            } else if (prefetchedStockCount < orderData.quantity) {
                stockCheck = { ok: false, message: ui.notEnoughStock(prefetchedStockCount) };
            } else {
                stockCheck = { ok: true };
            }
        } else {
            stockCheck = await validateStockForQuantity(product, orderData.quantity, lang);
        }
        if (!stockCheck.ok) {
            ctx.session.pendingOrder = null;
            return ctx.reply(stockCheck.message);
        }

        // Recompute giá idempotent — hàm này được gọi từ nhiều luồng (mua ngay, nhập SL,
        // sau coupon, skip coupon). Luôn tính lại từ giá gốc để không cộng dồn sai.
        const usdVndRate = getUsdVndRate();
        const unitPrice = toVndAmount(product.price, product.currency, { rate: usdVndRate });
        const gross = unitPrice * orderData.quantity || orderData.amount || 0;
        const qty = {
            amount: gross,
            discount: Math.floor((gross * qtyPct) / 100),
            finalAmount: gross - Math.floor((gross * qtyPct) / 100),
            discountPercent: qtyPct,
        };
        let couponDiscount = 0;
        if (orderData.couponId) {
            const validation = coupon ? await validateCouponObject(coupon, gross, ctx.from.id) : { valid: false };
            if (validation.valid) {
                couponDiscount = calculateDiscount(validation.coupon, gross);
            } else {
                orderData.couponId = null;
                orderData.couponDiscount = 0;
            }
        }
        orderData.couponDiscount = couponDiscount;

        // VIP discount (áp dụng nếu user có cấp VIP)
        let vipDiscount = 0;
        let vipDiscountPercent = 0;
        if (dbUser && dbUser.vipLevel > 0) {
            vipDiscountPercent = await getVipDiscount(dbUser.id, dbUser);
            if (vipDiscountPercent > 0) {
                vipDiscount = Math.floor((gross * vipDiscountPercent) / 100);
            }
        }
        orderData.vipDiscount = vipDiscount;
        orderData.vipDiscountPercent = vipDiscountPercent;

        orderData.amount = gross;
        orderData.quantityDiscount = qty.discount;
        orderData.quantityDiscountPercent = qty.discountPercent;
        const rawDiscount = qty.discount + couponDiscount + vipDiscount;
        const minPayable = gross > 0 ? Math.min(gross, 1000) : 0;
        orderData.finalAmount = Math.max(minPayable, gross - rawDiscount);
        orderData.discount = Math.max(0, gross - orderData.finalAmount);
        orderData.currency = "VND";
        orderData.unitPrice = unitPrice;
        orderData.displayCurrency = product?.currency || "VND";
        orderData.displayUnitPrice = Number(product?.price || 0);
        orderData.displayFinalUsd = orderData.finalAmount / usdVndRate;
        orderData.usdVndRate = usdVndRate;
        orderData.requiresWalletTopup = isUsdCurrency(orderData.displayCurrency);
        orderData.lang = lang;
        // Dấu vết flash sale trên đơn. `flashListUnitPrice` là GIÁ NIÊM YẾT — cần để
        // tính "💸 tổng tiền đã giảm" (§6) từ số thật lúc mua, không phải ước lượng.
        orderData.flashPct = Number(product.flashPct) || 0;
        orderData.flashSaleId = product.flashOffer?.saleId || null;
        orderData.flashExpiresAt = product.flashOffer?.expiresAt || null;
        orderData.flashListUnitPrice = Number(product.priceBeforeFlash ?? product.price) || 0;
        orderData.flashListAmount = orderData.flashPct
            ? toVndAmount(orderData.flashListUnitPrice, product.currency, { rate: usdVndRate }) * orderData.quantity
            : 0;

        // Store order data in session for later use
        ctx.session.pendingOrder = orderData;

        const missing = Math.max(0, orderData.finalAmount - balance);
        const text = checkoutMessage({ orderData, balance, missing, lang });
        const keyboard = buildCheckoutKeyboard({
            canPayWallet: balance >= orderData.finalAmount,
            requireWalletTopup: orderData.requiresWalletTopup,
            lang,
        });

        if (ctx.callbackQuery) {
            return editMenu(ctx, text, keyboard);
        }

        return sendMenu(ctx, text, { parse_mode: "HTML", ...keyboard });
    }

    async function ensureCheckoutQuoteIsCurrent(ctx, orderData) {
        const [rawProduct, flashOffer, qtyPct, coupon, dbUser] = await Promise.all([
            prisma.product.findUnique({ where: { id: orderData.productId } }),
            getActiveFlashOffer(ctx.from?.id, orderData.productId, { isAdmin: false, fresh: true }),
            getQuantityDiscountPercent(orderData.productId, orderData.quantity),
            orderData.couponId ? prisma.coupon.findUnique({ where: { id: orderData.couponId } }) : Promise.resolve(null),
            prisma.user.findUnique({ where: { telegramId: String(ctx.from.id) } }),
        ]);
        if (!rawProduct || !rawProduct.isActive) {
            await processPaymentFlow(ctx, orderData);
            return false;
        }
        const product = applyOfferToProduct(rawProduct, flashOffer);

        const lockedRate = Number(orderData.usdVndRate || getUsdVndRate());
        const unitPrice = toVndAmount(product.price, product.currency, { rate: lockedRate });
        const gross = unitPrice * orderData.quantity;
        const qtyDiscount = Math.floor((gross * qtyPct) / 100);
        let couponDiscount = 0;
        if (orderData.couponId) {
            const validation = coupon ? await validateCouponObject(coupon, gross, ctx.from.id) : { valid: false };
            if (validation.valid) couponDiscount = calculateDiscount(validation.coupon, gross);
            else {
                await processPaymentFlow(ctx, orderData);
                return false;
            }
        }

        let vipDiscount = 0;
        if (dbUser && dbUser.vipLevel > 0) {
            const vipDiscountPercent = await getVipDiscount(dbUser.id, dbUser);
            if (vipDiscountPercent > 0) {
                vipDiscount = Math.floor((gross * vipDiscountPercent) / 100);
            }
        }

        const minPayable = gross > 0 ? Math.min(gross, 1000) : 0;
        const finalAmount = Math.max(minPayable, gross - qtyDiscount - couponDiscount - vipDiscount);
        const unchanged = Number(product.price) === Number(orderData.displayUnitPrice)
            && String(product.currency || "VND").toUpperCase() === String(orderData.displayCurrency || "VND").toUpperCase()
            // Ưu đãi flash sale XUẤT HIỆN hoặc BIẾN MẤT giữa lúc khách đọc màn checkout
            // và lúc bấm thanh toán cũng là một thay đổi báo giá. Không so nó thì:
            // khách thấy giá giảm, ưu đãi hết hạn, bấm Trả tiền → hàm này thấy "giá sản
            // phẩm không đổi" nên trả về unchanged=true → trừ ví theo con số CŨ trong
            // session. Không thêm dòng này là thu tiền theo một báo giá đã chết.
            && (Number(product.flashPct) || 0) === Number(orderData.flashPct || 0)
            && gross === orderData.amount
            && qtyDiscount === Number(orderData.quantityDiscount || 0)
            && couponDiscount === Number(orderData.couponDiscount || 0)
            && vipDiscount === Number(orderData.vipDiscount || 0)
            && finalAmount === orderData.finalAmount;

        if (!unchanged) await processPaymentFlow(ctx, orderData);
        return unchanged;
    }

    bot.action("CANCEL_CHECKOUT", async (ctx) => {
        await answerCallback(ctx, userUi(getLang(ctx)).checkoutCanceled);
        ctx.session.pendingOrder = null;
        delete ctx.session?.customInputProduct;
        await showMainMenu(ctx, { edit: true });
    });

    // In-memory process mutex cho luồng thanh toán: bảo vệ cả khi MongoSessionStore
    // nạp hai bản sao session độc lập cho hai click đồng thời của cùng một user.
    const activePaymentUsers = new Set();
    function claimUserPaymentLock(ctx) {
        const uidKey = String(ctx.from?.id || "");
        if (ctx.session.processingPayment || (uidKey && activePaymentUsers.has(uidKey))) {
            return null;
        }
        ctx.session.processingPayment = true;
        if (uidKey) activePaymentUsers.add(uidKey);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            ctx.session.processingPayment = false;
            if (uidKey) activePaymentUsers.delete(uidKey);
        };
    }

    // Pay with wallet
    bot.action("PAY_WALLET", async (ctx) => {
        const _clearProcessing = claimUserPaymentLock(ctx);
        if (!_clearProcessing) {
            return ctx.reply(userUi(getLang(ctx)).processingOrder);
        }
        try {
            const lang = getLang(ctx);
            const uiText = userUi(lang);
            await answerCallback(ctx, uiText.processingPayment);
            sendChatAction(ctx, "typing");
            const orderData = ctx.session.pendingOrder;

            if (!orderData) {
                return ctx.reply(uiText.sessionExpired, {
                    ...Markup.inlineKeyboard([[Markup.button.callback(uiText.menu, "BACK_HOME")]]),
                });
            }

            if (!await ensureCheckoutQuoteIsCurrent(ctx, orderData)) return;

            // Invalidate cả balanceCache lẫn wallet cache nội bộ — getBalance dùng
            // getOrCreateWallet có cache TTL 15s, nếu chỉ xóa balanceCache thì có thể
            // đọc lại số dư stale từ wallet cache.
            balanceCache.invalidate(String(ctx.from.id));
            invalidateWalletCache(ctx.from.id);
            const [user, balance] = await Promise.all([
                getOrCreateUser(ctx.from),
                getBalance(ctx.from.id),
            ]);

            // Double check balance
            if (balance < orderData.finalAmount) {
                return ctx.reply(uiText.insufficientBalance, {
                    ...Markup.inlineKeyboard([[Markup.button.callback(uiText.depositWallet, "WALLET"), Markup.button.callback(uiText.menu, "BACK_HOME")]]),
                });
            }

            // Tạo order ở PENDING trước. Chỉ promote lên PAID khi đã trừ ví thành công.
            // Nếu process crash giữa create() và walletPurchase() thì order vẫn ở PENDING
            // và bị cancelExpiredOrders dọn sau 10 phút — không có chuyện order PAID mà ví chưa trừ.
            const order = await prisma.order.create({
                data: {
                    odelegramId: String(ctx.from.id),
                    chatId: String(ctx.chat.id),
                    productId: orderData.productId,
                    quantity: orderData.quantity,
                    amount: orderData.amount,
                    discount: orderData.discount || 0,
                    finalAmount: orderData.finalAmount,
                    currency: orderData.currency,
                    cryptoUsdVndRate: orderData.usdVndRate,
                    displayCurrency: orderData.displayCurrency,
                    displayUnitPrice: orderData.displayUnitPrice,
                    displayFinalUsd: orderData.displayFinalUsd,
                    // Flash sale. Lưu lên ĐƠN chứ không chỉ trong session: session chết
                    // sau restart, còn đơn QR/USDT chỉ được giao khi poller thấy tiền về
                    // — có thể là vài phút sau, ở một lượt xử lý hoàn toàn khác.
                    // `flashDiscountAmount` là phần giảm do flash sale trên TỔNG GROSS
                    // (chưa trừ giảm SL / coupon) — đó mới là "tiền shop đã bớt" (§6).
                    flashSaleId: orderData.flashSaleId || null,
                    flashDiscountPct: Number(orderData.flashPct) || 0,
                    flashListAmount: Number(orderData.flashListAmount) || 0,
                    flashDiscountAmount: Number(orderData.flashListAmount)
                        ? Math.max(0, Number(orderData.flashListAmount) - Number(orderData.amount))
                        : 0,
                    status: "PENDING",
                    paymentMethod: "wallet",
                    couponId: orderData.couponId,
                    userId: user.id,
                    ...(orderData.providerCustomerInput ? { providerCustomerInput: orderData.providerCustomerInput } : {}),
                },
            });

            if (orderData.couponId) {
                const reservation = await reserveCouponForOrder(order.id, orderData.couponId);
                if (!reservation.reserved) {
                    await prisma.order.update({
                        where: { id: order.id },
                        data: { status: "CANCELED", couponId: null, cancelReason: "coupon_used_up" },
                    }).catch(() => {});
                    ctx.session.pendingOrder = null;
                    return ctx.reply("Mã giảm giá vừa hết lượt sử dụng. Vui lòng tạo lại đơn với giá mới.");
                }
            }

            const purchaseResult = await walletPurchase(ctx.from.id, orderData.finalAmount, order.id, `Mua ${orderData.productName} x${orderData.quantity}`);

            if (!purchaseResult.success) {
                await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED" } });
                await releaseOrderCoupon(order.id).catch(() => {});
                return ctx.reply(`Lỗi thanh toán: ${purchaseResult.error}`, {
                    ...Markup.inlineKeyboard([[iconBtn("WALLET_DEPOSIT", "Nạp ví", "WALLET"), iconBtn("BACK_HOME", "Menu", "BACK_HOME")]]),
                });
            }

            // Tiền đã bị trừ: xóa quote ngay để lỗi DB sau đây không khiến khách
            // bấm lại và tạo một order mới bị trừ lần hai. Transaction PURCHASE là
            // nguồn sự thật; recovery sẽ promote order nếu process crash ở đây.
            ctx.session.pendingOrder = null;
            const settlement = await promoteSettledWalletOrder(order.id);
            if (!settlement.settled || !SETTLED_ORDER_STATUSES.includes(settlement.order?.status)) {
                throw new Error(`Wallet charged but order ${order.id} could not be settled`);
            }
            order.status = settlement.order.status;
            order.paymentRef = settlement.order.paymentRef || purchaseResult.transaction?.id || `WALLET:${order.id}`;


            sendLog("ORDER", `✅ Order Success (Wallet): User ${ctx.from.id} bought ${orderData.productName} x${orderData.quantity} - ${formatPrice(orderData.finalAmount)}`);

            // Xoá tin xác nhận CHẠY NỀN — await ở đây bắt khách chờ thêm một
            // round-trip Telegram (~160ms từ VPS Singapore) mới thấy tin "đặt hàng
            // thành công". Cùng thứ tự ưu tiên mà sendMenu() đã dùng: hiện nội dung
            // mới trước, dọn tin cũ sau.
            deleteCurrentCallbackMessage(ctx).catch(() => {});

            scheduleOrderDelivery({ telegram: ctx.telegram, order, source: "wallet" });
            // Chỉ đọc lại status (giao hàng nền có thể đã đổi PAID → DELIVERED).
            // KHÔNG include product: orderSuccessMessage chỉ dùng order.id + order.status,
            // tên/giá lấy từ orderData — include product tốn thêm 1 query Mongo vô ích.
            const updatedOrder = await prisma.order.findUnique({
                where: { id: order.id },
            });

            await ctx.reply(
                orderSuccessMessage({
                    order: updatedOrder || order,
                    orderData,
                    balance: purchaseResult.newBalance,
                    method: "wallet",
                }),
                {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([
                        [Markup.button.callback("Xem đơn hàng", `ORDER:${order.id}`)],
                        [iconBtn("CONTINUE_SHOP", "Mua tiếp", "LIST_PRODUCTS")],
                        [iconBtn("BACK_HOME", "Menu", "BACK_HOME")],
                    ]),
                }
            );
        } catch (err) {
            console.error("PAY_WALLET error:", err);
            sendLog("ERROR", `❌ PAY_WALLET failed: User ${ctx.from?.id} - ${err.message}`);
            await ctx.reply(
                `<b>Lỗi thanh toán</b>\n${DIVIDER}\nCó lỗi xảy ra, vui lòng thử lại hoặc liên hệ hỗ trợ.`,
                { parse_mode: "HTML", ...Markup.inlineKeyboard([[iconBtn("BACK_HOME", "Menu", "BACK_HOME")]]) }
            ).catch(() => { });
        } finally {
            _clearProcessing();
        }
    });

    async function sendCryptoCheckout(ctx, { order, orderData, network, checkout: restored = null }) {
        const lang = getLang(ctx);
        const ui = cryptoUi(lang);
        // restored != null: order đã chốt số tiền từ trước (khách xem lại màn
        // thanh toán). Chỉ hiển thị, KHÔNG tạo lại và KHÔNG ghi đè DB — ghi đè
        // sẽ đổi số USDT phải chuyển và làm giao dịch khách đã gửi không khớp.
        const checkout = restored || createCryptoCheckout({
            orderId: order.id,
            amount: order.finalAmount,
            productName: orderData.productName,
            quantity: order.quantity,
            network,
            // Tránh trùng số tiền với đơn/nạp PENDING khác cùng network (C2).
            takenAmounts: await getTakenCryptoAmounts(network),
        });

        if (!restored) {
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    paymentRef: buildCryptoPaymentRef(checkout),
                    cryptoNetwork: checkout.network,
                    cryptoAmount: checkout.amountToken,
                    cryptoAddress: checkout.address,
                    cryptoToken: checkout.token,
                    cryptoUsdVndRate: checkout.usdVndRate,
                    // Chốt hạn thanh toán vào DB: đây là mốc đã hiện cho khách, đổi
                    // CRYPTO_EXPIRE_MINUTES sau này không được dịch hạn đơn đang chờ (M1).
                    expiresAt: checkout.expiresAt,
                },
            });
        }

        // Binance Pay ID không phải địa chỉ ví: QR chứa nó không app nào quét ra
        // được lệnh chuyển tiền, nên không hiện nút QR cho luồng đó.
        const qrSupported = cryptoNetworkSupportsQr(checkout.network);
        const qrPayload = qrSupported ? buildCryptoQrPayload(checkout) : "";
        const orderKeyboard = Markup.inlineKeyboard([
            [navBtn("CHECK_USDT", ui.check, `ORDER_CRYPTO_CHECK:${order.id}`)],
        ]);
        const paymentKey = `order:${order.id}`;

        clearPaymentMessages(ctx.chat.id).catch(() => {});
        deleteCurrentCallbackMessage(ctx).catch(() => {});
        getState(ctx.chat.id).paymentMessages.set(paymentKey, new Set());

        const payMsg = await ctx.reply(formatCryptoPaymentMessage(checkout, { lang }), {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...orderKeyboard,
        });
        rememberPaymentMessage(ctx, paymentKey, payMsg);

        if (qrSupported) {
            sendGeneratedQrPhoto(
                ctx,
                paymentKey,
                qrPayload,
                ui.qrCaption(checkout.networkLabel, checkout.amountToken.toFixed(6)),
            );
        }
    }

    bot.action(/^PAY_CRYPTO:(trc20|bep20|binance_pay)$/i, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const msg = lang === "en"
            ? "💡 Choose a top-up method below, then tap 'Pay with Wallet' to receive your order."
            : lang === "zh"
                ? "💡 请选择下方的充值方式，然后点击“余额支付”领取商品。"
                : "💡 Chọn phương thức nạp ví bên dưới, sau đó bấm 'Trừ ví' để nhận hàng.";
        return ctx.reply(msg, {
            ...Markup.inlineKeyboard([
                ...buildCryptoDepositRows({ lang }),
                [Markup.button.callback(lang === "en" ? "👛 Open Wallet" : lang === "zh" ? "👛 打开钱包" : "👛 Mở ví", "WALLET")],
                [Markup.button.callback(lang === "en" ? "🏠 Menu" : "🏠 Menu", "BACK_HOME")],
            ]),
        });
    });



    // Pay with QR (direct)
    bot.action("PAY_QR", async (ctx) => {
        const _release = claimUserPaymentLock(ctx);
        if (!_release) {
            return ctx.reply(userUi(getLang(ctx)).processingOrder);
        }
        try {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        await answerCallback(ctx, uiText.creatingPayment);
        sendChatAction(ctx, "upload_photo");
        const orderData = ctx.session.pendingOrder;

        if (!orderData) {
            return ctx.reply(uiText.sessionExpired);
        }
        if (!await ensureCheckoutQuoteIsCurrent(ctx, orderData)) return;
        if (orderData.requiresWalletTopup) {
            return ctx.reply(uiText.walletUsdOnly, {
                ...Markup.inlineKeyboard([[Markup.button.callback(uiText.depositWallet, "WALLET")]]),
            });
        }

        let order = null;
        try {
            const user = await getOrCreateUser(ctx.from);

            order = await prisma.order.create({
                data: {
                    odelegramId: String(ctx.from.id),
                    chatId: String(ctx.chat.id),
                    productId: orderData.productId,
                    quantity: orderData.quantity,
                    amount: orderData.amount,
                    discount: orderData.discount || 0,
                    finalAmount: orderData.finalAmount,
                    currency: orderData.currency,
                    cryptoUsdVndRate: orderData.usdVndRate,
                    displayCurrency: orderData.displayCurrency,
                    displayUnitPrice: orderData.displayUnitPrice,
                    displayFinalUsd: orderData.displayFinalUsd,
                    // Flash sale. Lưu lên ĐƠN chứ không chỉ trong session: session chết
                    // sau restart, còn đơn QR/USDT chỉ được giao khi poller thấy tiền về
                    // — có thể là vài phút sau, ở một lượt xử lý hoàn toàn khác.
                    // `flashDiscountAmount` là phần giảm do flash sale trên TỔNG GROSS
                    // (chưa trừ giảm SL / coupon) — đó mới là "tiền shop đã bớt" (§6).
                    flashSaleId: orderData.flashSaleId || null,
                    flashDiscountPct: Number(orderData.flashPct) || 0,
                    flashListAmount: Number(orderData.flashListAmount) || 0,
                    flashDiscountAmount: Number(orderData.flashListAmount)
                        ? Math.max(0, Number(orderData.flashListAmount) - Number(orderData.amount))
                        : 0,
                    status: "PENDING",
                    paymentMethod: "vietqr",
                    couponId: orderData.couponId,
                    userId: user.id,
                    ...(orderData.providerCustomerInput ? { providerCustomerInput: orderData.providerCustomerInput } : {}),
                },
            });

            sendLog("ORDER", `⏳ Order Created (QR Pending): User ${ctx.from.id} - ${orderData.productName} x${orderData.quantity} - ${formatPrice(orderData.finalAmount)}`);

            ctx.session.pendingOrder = null;

            if (orderData.couponId) {
                const reservation = await reserveCouponForOrder(order.id, orderData.couponId);
                if (!reservation.reserved) {
                    await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED", couponId: null, cancelReason: "coupon_used_up" } }).catch(() => {});
                    return ctx.reply("Mã giảm giá vừa hết lượt sử dụng. Vui lòng tạo lại đơn với giá mới.");
                }
            }
            const checkout = await createCheckout({
                orderId: order.id,
                amount: order.finalAmount,
                productName: orderData.productName,
                quantity: orderData.quantity,
            });

            await prisma.order.update({
                where: { id: order.id },
                data: { paymentRef: checkout.transferContent },
            });

            const orderKeyboard = Markup.inlineKeyboard([
                [navBtn("CHECK_PAID", uiText.paidCheckAgain, `ORDER_BANK_CHECK:${order.id}`)],
            ]);
            const paymentKey = `order:${order.id}`;

            // Dọn tin cũ chạy nền — KHÔNG chờ, để tin thanh toán hiện ngay.
            clearPaymentMessages(ctx.chat.id).catch(() => {});
            deleteCurrentCallbackMessage(ctx).catch(() => {});
            getState(ctx.chat.id).paymentMessages.set(paymentKey, new Set());

            // Gửi tin thanh toán NGAY (kèm nút "Mở QR để quét") — user thao tác được liền,
            // không phải chờ tải ảnh QR.
            const payMsg = await ctx.reply(getPaymentMessage(checkout, lang), {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                ...orderKeyboard,
            });
            rememberPaymentMessage(ctx, paymentKey, payMsg);

            // Ảnh QR gửi nền — Telegram tự fetch URL (ổn định hơn), fallback buffer.
            sendQrPhoto(ctx, paymentKey, checkout.qrUrl, checkout.amount);

            // Remove redundant legacy message
        } catch (error) {
            console.error("PAY_QR error:", error);
            sendLog("ERROR", `❌ PAY_QR failed: User ${ctx.from?.id} - ${error.message}`);
            if (order?.id) {
                await prisma.order.update({
                    where: { id: order.id },
                    data: { status: "CANCELED" },
                }).catch(() => { });
                // Nhả đúng reservation của order nếu checkout không tạo được.
                if (order.couponId) await releaseOrderCoupon(order.id).catch(() => {});
            }
            await ctx.reply(
                `<b>${uiText.paymentCreateErrorTitle}</b>\n${DIVIDER}\n${uiText.genericError}`,
                { parse_mode: "HTML" }
            ).catch(() => { });
        }
        } finally {
            _release();
        }
    });

    // Pay with Crypto Bot (Crypto Pay API)
    bot.action("PAY_CRYPTOPAY", async (ctx) => {
        const _release = claimUserPaymentLock(ctx);
        if (!_release) {
            return ctx.reply(userUi(getLang(ctx)).processingOrder);
        }
        try {
            const lang = getLang(ctx);
            const uiText = userUi(lang);
            await answerCallback(ctx, "Đang tạo hóa đơn Crypto Bot...");
            sendChatAction(ctx, "typing");
            const orderData = ctx.session.pendingOrder;

            if (!orderData) {
                return ctx.reply(uiText.sessionExpired);
            }
            if (!await ensureCheckoutQuoteIsCurrent(ctx, orderData)) return;

            let order = null;
            try {
                const user = await getOrCreateUser(ctx.from);
                const usdVndRate = Number(orderData.usdVndRate || getUsdVndRate());
                const amountUsdt = Math.max(0.1, Number((orderData.finalAmount / usdVndRate).toFixed(2)));
                const cryptoPayCfg = getCryptoPayConfig();
                const cryptoAsset = cryptoPayCfg.asset || "USDT";

                order = await prisma.order.create({
                    data: {
                        odelegramId: String(ctx.from.id),
                        chatId: String(ctx.chat.id),
                        productId: orderData.productId,
                        quantity: orderData.quantity,
                        amount: orderData.amount,
                        discount: orderData.discount || 0,
                        finalAmount: orderData.finalAmount,
                        currency: orderData.currency,
                        cryptoUsdVndRate: usdVndRate,
                        displayCurrency: orderData.displayCurrency,
                        displayUnitPrice: orderData.displayUnitPrice,
                        displayFinalUsd: orderData.displayFinalUsd,
                        flashSaleId: orderData.flashSaleId || null,
                        flashDiscountPct: Number(orderData.flashPct) || 0,
                        flashListAmount: Number(orderData.flashListAmount) || 0,
                        flashDiscountAmount: Number(orderData.flashListAmount)
                            ? Math.max(0, Number(orderData.flashListAmount) - Number(orderData.amount))
                            : 0,
                        status: "PENDING",
                        paymentMethod: "cryptopay",
                        cryptoNetwork: "cryptopay",
                        cryptoToken: cryptoAsset,
                        cryptoAmount: amountUsdt,
                        couponId: orderData.couponId,
                        userId: user.id,
                        ...(orderData.providerCustomerInput ? { providerCustomerInput: orderData.providerCustomerInput } : {}),
                    },
                });

                sendLog("ORDER", `⏳ Order Created (Crypto Bot Pending): User ${ctx.from.id} - ${orderData.productName} x${orderData.quantity} - ${amountUsdt} USDT (~${formatPrice(orderData.finalAmount)})`);

                ctx.session.pendingOrder = null;

                if (orderData.couponId) {
                    const reservation = await reserveCouponForOrder(order.id, orderData.couponId);
                    if (!reservation.reserved) {
                        await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELED", couponId: null, cancelReason: "coupon_used_up" } }).catch(() => {});
                        return ctx.reply("Mã giảm giá vừa hết lượt sử dụng. Vui lòng tạo lại đơn với giá mới.");
                    }
                }

                const me = await ctx.telegram.getMe().catch(() => null);
                const botUrl = me?.username ? `https://t.me/${me.username}` : undefined;

                const expireMinutes = cryptoPayCfg.expireMinutes || getExpireMinutes();
                const invoice = await createCryptoPayInvoice({
                    orderId: order.id,
                    amount: amountUsdt.toFixed(2),
                    asset: cryptoAsset,
                    description: `Order #${order.id.slice(-8).toUpperCase()} - ${orderData.productName}`,
                    paidBtnUrl: botUrl,
                    expiresIn: expireMinutes * 60,
                });

                const payUrl = invoice.bot_invoice_url || invoice.pay_url || invoice.mini_app_invoice_url;
                const eventKey = `CRYPTOPAY:INVOICE:${invoice.invoice_id}`;
                const expiresAt = new Date(Date.now() + expireMinutes * 60 * 1000);

                await prisma.order.update({
                    where: { id: order.id },
                    data: {
                        paymentRef: eventKey,
                        cryptoAddress: payUrl,
                        expiresAt,
                    },
                });
                order.expiresAt = expiresAt;

                const paymentKey = `order:${order.id}`;
                clearPaymentMessages(ctx.chat.id).catch(() => {});
                deleteCurrentCallbackMessage(ctx).catch(() => {});
                getState(ctx.chat.id).paymentMessages.set(paymentKey, new Set());

                const orderKeyboard = Markup.inlineKeyboard([
                    [Markup.button.url(lang === "en" ? "💳 Pay via Crypto Bot" : lang === "zh" ? "💳 前往 Crypto Bot 支付" : "💳 Thanh toán qua Crypto Bot", payUrl)],
                    [navBtn("CHECK_CRYPTOPAY", lang === "en" ? "🔄 Check payment" : lang === "zh" ? "🔄 检查支付状态" : "🔄 Kiểm tra thanh toán", `ORDER_CRYPTOPAY_CHECK:${order.id}`)],
                    [navBtn("BACK_HOME", uiText.menu, "BACK_HOME")],
                ]);

                const msg = formatCryptoPayOrderMessage({
                    order,
                    invoice,
                    usdVndRate,
                    productName: orderData.productName,
                    quantity: orderData.quantity,
                    lang,
                });

                const payMsg = await ctx.reply(msg, {
                    parse_mode: "HTML",
                    disable_web_page_preview: true,
                    ...orderKeyboard,
                });
                rememberPaymentMessage(ctx, paymentKey, payMsg);
            } catch (error) {
                console.error("PAY_CRYPTOPAY error:", error);
                sendLog("ERROR", `❌ PAY_CRYPTOPAY failed: User ${ctx.from?.id} - ${error.message}`);
                if (order?.id) {
                    await prisma.order.update({
                        where: { id: order.id },
                        data: { status: "CANCELED" },
                    }).catch(() => {});
                    if (order.couponId) await releaseOrderCoupon(order.id).catch(() => {});
                }
                await ctx.reply(
                    `<b>${uiText.paymentCreateErrorTitle}</b>\n${DIVIDER}\nCó lỗi khi tạo hóa đơn Crypto Bot: ${escapeHtml(error.message)}. Vui lòng thử lại sau.`,
                    { parse_mode: "HTML" }
                ).catch(() => {});
            }
        } finally {
            _release();
        }
    });

    // Check Crypto Pay order status
    bot.action(/^ORDER_CRYPTOPAY_CHECK:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const orderId = ctx.match[1];
        await answerCallback(ctx, "Đang kiểm tra hóa đơn Crypto Bot...");

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: { product: true },
        });

        if (!order || order.odelegramId !== String(ctx.from.id)) {
            return ctx.reply(lang === "en" ? "Order not found." : "Không tìm thấy đơn hàng.");
        }

        if (SETTLED_ORDER_STATUSES.includes(order.status) || order.status === "PAID" || order.status === "DELIVERING") {
            return ctx.reply(
                lang === "en" ? "✅ Order has already been paid and delivered!" : "✅ Đơn hàng đã được thanh toán và giao hàng thành công!",
                { ...Markup.inlineKeyboard([[navBtn("MY_ORDERS", "Đơn hàng", "MY_ORDERS"), navBtn("BACK_HOME", "Menu", "BACK_HOME")]]) }
            );
        }

        if (order.status === "CANCELED") {
            return ctx.reply(lang === "en" ? "⚠️ Order has been canceled or expired." : "⚠️ Đơn hàng đã bị hủy hoặc hết hạn.");
        }

        const invoiceId = order.paymentRef?.replace("CRYPTOPAY:INVOICE:", "");
        if (!invoiceId) {
            return ctx.reply("Không tìm thấy mã hóa đơn Crypto Bot tương ứng.");
        }

        try {
            const invoicesData = await getCryptoPayInvoices({ invoiceIds: [invoiceId] });
            const inv = Array.isArray(invoicesData?.items) ? invoicesData.items[0] : null;

            if (!inv) {
                return ctx.reply("Chưa tìm thấy thông tin thanh toán từ Crypto Bot. Vui lòng thanh toán rồi thử lại sau ít giây.");
            }

            if (inv.status === "paid") {
                const processResult = await processCryptoPayInvoicePaid({
                    invoice: inv,
                    prisma,
                    telegram: ctx.telegram,
                });
                if (processResult.success) {
                    return ctx.reply(
                        lang === "en" ? "🎉 Payment confirmed! Your order has been delivered." : "🎉 Thanh toán thành công qua Crypto Bot! Đơn hàng của bạn đã được giao.",
                        { ...Markup.inlineKeyboard([[navBtn("MY_ORDERS", "Xem đơn hàng", "MY_ORDERS"), navBtn("BACK_HOME", "Menu", "BACK_HOME")]]) }
                    );
                }
                // Invoice đã paid nhưng xử lý thất bại (asset/amount lệch, đơn lỗi...)
                // — không được rơi ra ngoài im lặng, khách bấm nút mà không thấy gì.
                return ctx.reply(
                    lang === "en"
                        ? `⚠️ Payment detected but processing failed: ${processResult.error || processResult.reason || "unknown"}. Please contact support.`
                        : `⚠️ Đã nhận thanh toán nhưng xử lý thất bại: ${processResult.error || processResult.reason || "không rõ lỗi"}. Vui lòng liên hệ hỗ trợ.`,
                    { ...Markup.inlineKeyboard([[navBtn("BACK_HOME", "Menu", "BACK_HOME")]]) }
                );
            } else if (inv.status === "active") {
                return ctx.reply(
                    lang === "en"
                        ? "⏳ Invoice is pending in Crypto Bot. Please tap 'Pay via Crypto Bot' to complete payment."
                        : "⏳ Hóa đơn vẫn đang chờ thanh toán trên Crypto Bot. Vui lòng bấm vào nút 'Thanh toán qua Crypto Bot' bên dưới để thanh toán.",
                    {
                        ...Markup.inlineKeyboard([
                            [Markup.button.url(lang === "en" ? "💳 Pay via Crypto Bot" : "💳 Thanh toán qua Crypto Bot", order.cryptoAddress || inv.bot_invoice_url || inv.pay_url)],
                            [navBtn("CHECK_CRYPTOPAY", lang === "en" ? "🔄 Check again" : "🔄 Kiểm tra lại", `ORDER_CRYPTOPAY_CHECK:${order.id}`)],
                            [navBtn("BACK_HOME", "Menu", "BACK_HOME")],
                        ]),
                    }
                );
            } else if (inv.status === "expired") {
                await prisma.order.update({
                    where: { id: order.id },
                    data: { status: "CANCELED", cancelReason: "crypto_invoice_expired" },
                }).catch(() => {});
                return ctx.reply(lang === "en" ? "⚠️ Invoice has expired. Please place a new order." : "⚠️ Hóa đơn trên Crypto Bot đã hết hạn. Vui lòng đặt lại đơn mới.");
            }
        } catch (err) {
            console.error("ORDER_CRYPTOPAY_CHECK error:", err);
            return ctx.reply(`Lỗi kiểm tra: ${err.message}. Vui lòng thử lại sau.`);
        }
    });

    // Re-show Crypto Pay payment screen
    bot.action(/^SHOW_CRYPTOPAY:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const orderId = ctx.match[1];
        await answerCallback(ctx, "Đang tải thông tin thanh toán...");

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: { product: true },
        });

        if (!order || order.odelegramId !== String(ctx.from.id)) {
            return ctx.reply("Không tìm thấy đơn hàng.");
        }

        if (order.status !== "PENDING") {
            return editMenu(ctx, orderDetailMessage(order, { lang }), buildOrderDetailKeyboard(order, { lang }));
        }

        const payUrl = order.cryptoAddress;
        const keyboard = Markup.inlineKeyboard([
            ...(payUrl ? [[Markup.button.url("💳 Thanh toán qua Crypto Bot", payUrl)]] : []),
            [navBtn("CHECK_CRYPTOPAY", "🔄 Kiểm tra thanh toán", `ORDER_CRYPTOPAY_CHECK:${order.id}`)],
            [navBtn("ORDER_REFRESH", "Làm mới", `ORDER:${order.id}`)],
            [navBtn("BACK_HOME", "Menu", "BACK_HOME")],
        ]);

        const remainMin = Math.max(1, Math.round((new Date(order.expiresAt) - Date.now()) / 60000));
        const text = `🤖 <b>HÓA ĐƠN CRYPTO BOT (#${escapeHtml(order.id.slice(-8).toUpperCase())})</b>\n`
            + `─────────────────────\n`
            + `🛒 Sản phẩm: <b>${escapeHtml(order.product?.name || "Sản phẩm")}</b> x${order.quantity}\n`
            + `💵 Số tiền: <b>${order.cryptoAmount} ${order.cryptoToken || "USDT"}</b> (~${Number(order.finalAmount).toLocaleString("vi-VN")}đ)\n`
            + `⏳ Còn lại: <b>${remainMin} phút</b>\n\n`
            + `📌 <i>Nhấn vào nút bên dưới để mở bot thanh toán.</i>`;

        return ctx.reply(text, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...keyboard,
        });
    });

    // Cancel order
    bot.action(/^CANCEL:(.+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        await answerCallback(ctx, uiText.orderCanceled);
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order) return ctx.reply(uiText.orderNotFound);
        if (order.odelegramId !== String(ctx.from.id)) return ctx.reply(uiText.noCancelPermissionShort);
        if (order.status !== "PENDING") return ctx.reply(uiText.cannotCancelThisOrder);

        if (typeof prisma.order?.updateMany === "function") {
            const cas = await prisma.order.updateMany({
                where: { id: orderId, status: "PENDING" },
                data: { status: "CANCELED", canceledAt: new Date(), cancelReason: "User canceled" },
            });
            if (!cas?.count) return ctx.reply(uiText.cannotCancelThisOrder);
        } else {
            await prisma.order.update({
                where: { id: orderId },
                data: { status: "CANCELED", canceledAt: new Date(), cancelReason: "User canceled" },
            });
        }
        if (order.couponId) {
            await releaseOrderCoupon(order.id).catch(() => {});
        }

        await editMenu(ctx, `<b>${uiText.canceledTitle}</b>\n${DIVIDER}\n${uiText.orderCode}: <code>${escapeHtml(orderId.slice(-8).toUpperCase())}</code>`, {
            ...Markup.inlineKeyboard([
                [Markup.button.callback(uiText.buy, "LIST_PRODUCTS")],
                [Markup.button.callback(uiText.menu, "BACK_HOME")],
            ]),
        });
    });

    // Command: /order
    bot.command("order", async (ctx) => {
        const lang = getLang(ctx);
        const rawOrderArg = (ctx.message.text.split(/\s+/)[1] || "").trim();
        const orderId = rawOrderArg.replace(/^(?:#|ORD|SHOP)/i, "");

        // If no order ID provided, show all orders
        if (!orderId) {
            const telegramId = String(ctx.from.id);
            const orders = await prisma.order.findMany({
                where: { odelegramId: telegramId },
                include: {
                    product: {
                        include: { category: true }
                    }
                },
                orderBy: { createdAt: "desc" },
                take: 20,
            });

            if (orders.length === 0) {
                return sendMenu(ctx, ordersMessage([], { lang }), {
                    parse_mode: "HTML",
                    ...buildOrderListKeyboard([], { lang }),
                });
            }
            return sendMenu(ctx, ordersMessage(orders, { lang }), {
                parse_mode: "HTML",
                ...buildOrderListKeyboard(orders, { lang }),
            });
        }

        // Show specific order details
        const order = await prisma.order.findFirst({
            where: {
                OR: [{ id: orderId }, { id: { endsWith: orderId } }],
                odelegramId: String(ctx.from.id),
            },
            include: { product: true },
        });

        if (!order) return ctx.reply(userUi(lang).orderNotFound);

        await sendMenu(ctx, orderDetailMessage(order, { lang }), {
            parse_mode: "HTML",
            ...buildOrderDetailKeyboard(order, { lang }),
        });
    });

    // Command: /help
    bot.command("help", async (ctx) => {
        const lang = getLang(ctx);
        const adminUsername = process.env.ADMIN_TELEGRAM || "admin";

        await sendMenu(ctx, supportMessage(adminUsername, { lang }), {
            parse_mode: "HTML",
            ...buildSupportKeyboard(adminUsername, { lang }),
        });
    });

    // === REPLY KEYBOARD HANDLERS ===
    // Single dispatcher - reads icon config from DB, matches dynamically
    bot.on("text", async (ctx, next) => {
        if (hasAdminSession(ctx.from?.id)) return next();
        const text = ctx.message?.text;
        if (!text) return next();

        const icons = await getMenuIcons();
        // Chỉ các nút có trên bàn phím dưới mới được nhận label TRẦN (không emoji),
        // vì nút dùng icon động (icon_custom_emoji_id) gửi text không kèm emoji.
        // Không mở rộng cho mọi key — tránh chiếm những từ thường như "Menu", "Quay lại".
        // Đăng ký VÔ ĐIỀU KIỆN, không phụ thuộc iconIds hiện tại: user vẫn giữ bàn phím
        // icon động cũ trên máy sau khi admin gỡ emoji ID, nếu bỏ đăng ký thì nút của họ
        // sẽ im lặng không phản hồi.
        // Nút CÓ MẶT trên bàn phím reply. Với chúng, textMap phải khớp cả nhãn TRẦN
        // (không icon) vì chế độ custom emoji bỏ emoji tĩnh khỏi text nút.
        // APIKEY_BUY nằm đây từ khi ô đầu bàn phím dưới đổi thành "Tạo API key";
        // WALLET / REDEEM_GIFTCODE / APIKEY_MY_KEYS từ khi bàn phím dưới thêm hàng
        // Ví–key–giftcode (2026-09-13). Thêm nút vào buildReplyKeyboard mà quên thêm
        // vào đây thì nút bấm im lặng — test menu-button-toggles bắt lỗi này.
        const REPLY_ACTIONS = new Set([
            "OPEN_MINI_APP", "LIST_PRODUCTS", "ALL_PRODUCTS", "APIKEY_BUY", "HELP", "LANGUAGE", "ADMIN_PANEL",
            "WALLET", "REDEEM_GIFTCODE", "APIKEY_MY_KEYS",
        ]);
        const textMap = new Map();
        for (const [action, label] of Object.entries(BUTTON_LABELS)) {
            const icon = icons[action] ?? DEFAULT_ICONS[action] ?? "";
            textMap.set(`${icon} ${label}`.trim(), action);
            if (REPLY_ACTIONS.has(action)) textMap.set(label, action);
        }
        const localizedReplyLabels = {
            OPEN_MINI_APP: ["Mở Cửa Hàng Mini App", "Open Shop Mini App", "打开迷你商店"],
            LIST_PRODUCTS: ["Mua hàng", "Buy", "购买"],
            MY_ORDERS: ["Đơn hàng", "Orders", "订单"],
            WALLET: ["Ví", "Wallet", "钱包"],
            ACCOUNT: ["Tài khoản", "Account", "账户"],
            ALL_PRODUCTS: ["Sản phẩm", "Products", "商品"],
            // PHẢI khớp từng chữ với uiLabel(lang, "buyApiKey") trong keyboards.js —
            // lệch một ký tự là khách bấm nút mà bot không hiểu, tin nhắn rơi vào
            // hư không (switch không match và handler đã return, không gọi next()).
            APIKEY_BUY: ["Tạo API key", "Create API key", "创建 API 密钥"],
            // Ba nhãn này là chuỗi uiLabel(lg, "giftcode" / "myApiKeys") in lên nút
            // bàn phím dưới — KHÁC chữ với BUTTON_LABELS ("Nhập giftcode" chữ g
            // thường), nên phải liệt kê đúng dạng uiLabel ở đây.
            REDEEM_GIFTCODE: ["Nhập GIFTCODE", "GIFTCODE", "兑换礼品码"],
            APIKEY_MY_KEYS: ["API key của tôi", "My API keys", "我的 API 密钥"],
            HELP: ["Hỗ trợ", "Help", "帮助"],
            REFERRAL: ["Giới thiệu", "Giới thiệu & Điểm", "Referral", "Referral & Points", "推荐", "推荐与积分"],
            LANGUAGE: ["Ngôn ngữ", "Language", "语言"],
            HIDE_MENU: ["Ẩn menu", "Hide menu", "隐藏菜单"],
        };
        for (const [action, labels] of Object.entries(localizedReplyLabels)) {
            const icon = icons[action] ?? DEFAULT_ICONS[action] ?? "";
            for (const label of labels) {
                textMap.set(`${icon} ${label}`.trim(), action);
                if (REPLY_ACTIONS.has(action)) textMap.set(label, action);
            }
        }
        // Legacy aliases for old keyboards already sent to users
        textMap.set("💳 Nạp tiền", "WALLET");
        textMap.set("💰 Nạp tiền", "WALLET");

        const action = textMap.get(text);
        if (!action) return next();

        // Bấm nút menu = thoát flow nhập liệu đang chờ (giftcode, số tiền nạp).
        // Nếu không clear, pendingAction còn treo và tin nhắn kế tiếp của user bị
        // hiểu là giftcode/số tiền dù họ đã rời màn đó.
        if (ctx.session?.pendingAction) ctx.session.pendingAction = null;

        switch (action) {
            case "OPEN_MINI_APP": {
                await showMiniAppLauncher(ctx);
                break;
            }
            case "WALLET": {
                const lang = getLang(ctx);
                const [balance, presets] = await Promise.all([getBalance(ctx.from.id), getDepositPresets()]);
                await cleanReply(ctx, walletMessage(balance, { lang }), { parse_mode: "HTML", ...buildWalletKeyboard(presets, { lang }) });
                break;
            }
            // REDEEM_GIFTCODE / APIKEY_BUY nằm trong BUTTON_LABELS nên textMap khớp
            // nhãn của chúng. Không có case tương ứng thì tin nhắn bị nuốt im lặng
            // (switch không match, handler đã return, next() không được gọi).
            case "REDEEM_GIFTCODE": {
                const lang = getLang(ctx);
                ctx.session.pendingAction = "REDEEM_GIFTCODE";
                await cleanReply(ctx, giftcodePromptText(lang), {
                    parse_mode: "HTML",
                    ...giftcodePromptKeyboard(lang),
                });
                break;
            }
            case "APIKEY_BUY": {
                await apikeyShowStore(ctx, { edit: false });
                break;
            }
            case "APIKEY_MY_KEYS": {
                if (ctx.session?.pendingAction) ctx.session.pendingAction = null;
                const { text, kb } = await buildMyKeysScreen(ctx);
                await cleanReply(ctx, text, {
                    parse_mode: "HTML",
                    disable_web_page_preview: true,
                    ...kb,
                });
                break;
            }
            case "LIST_PRODUCTS": {
                const ui = await renderProductList(ctx);
                await cleanReply(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
                break;
            }
            case "MY_ORDERS": {
                const lang = getLang(ctx);
                const telegramId = String(ctx.from.id);
                const orders = await loadOrdersWithProduct(telegramId, 5);
                await cleanReply(ctx, ordersMessage(orders, { lang }), { parse_mode: "HTML", ...buildOrderListKeyboard(orders, { lang }) });
                break;
            }
            case "ACCOUNT": {
                const lang = getLang(ctx);
                const { balance, orderCount, totalSpent } = await getAccountStats(ctx);
                await cleanReply(ctx, accountMessage({ ctx, balance, orderCount, totalSpent, lang }), {
                    parse_mode: "HTML",
                    ...buildAccountKeyboard({ lang }),
                });
                break;
            }
            case "HELP": {
                const lang = getLang(ctx);
                const adminUsername = process.env.ADMIN_TELEGRAM || "admin";
                await cleanReply(ctx, supportMessage(adminUsername, { lang }), { parse_mode: "HTML", ...buildSupportKeyboard(adminUsername, { lang }) });
                break;
            }
            case "LANGUAGE": {
                const lang = getLang(ctx);
                const languages = getLanguages();
                await cleanReply(ctx, t("selectLanguage", lang), {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([
                        ...languages.map((l) => [Markup.button.callback(l.name, `SET_LANG:${l.code}`)]),
                        [navBtn("NAV_BACK", t("back", lang), "BACK_HOME")],
                    ]),
                });
                break;
            }
            case "ALL_PRODUCTS": {
                const ui = await renderAllProducts(1, { lang: getLang(ctx), ...flashCtx(ctx) });
                await cleanReply(ctx, ui.text, { parse_mode: "HTML", ...ui.keyboard });
                break;
            }
            case "REFERRAL": {
                await referralBot.showReferralMenu(ctx, { edit: false });
                break;
            }
            case "ADMIN_PANEL": {
                if (!isAdmin(ctx.from.id)) {
                    return cleanReply(ctx, "Bạn không có quyền truy cập.");
                }
                await showAdminPanel(ctx, false);
                break;
            }
        }
    });

    // Handle text messages (for custom deposit amount)
    bot.on("text", async (ctx, next) => {
        if (hasAdminSession(ctx.from?.id)) return next();
        // Bỏ qua command (/admin, /start, /menu...) — không nuốt vào deposit handler.
        // Đồng thời clear pendingAction để session không bị kẹt sau khi user
        // gõ command thoát giữa flow nhập số tiền.
        if (ctx.message?.text?.startsWith("/")) {
            if (ctx.session?.pendingAction) {
                ctx.session.pendingAction = null;
            }
            return next();
        }

        // Xử lý mã chào mừng WEL... và dán sk-... nạp điểm giới thiệu
        if (await referralBot.handleTextInput(ctx)) {
            return;
        }

        if (ctx.session?.pendingAction === "REDEEM_GIFTCODE") {
            const rawCode = ctx.message.text.trim();
            // Bấm nút menu giữa flow = thoát flow, không tính là mã sai.
            if (MENU_KEYWORDS.some((kw) => rawCode === kw || rawCode.endsWith(" " + kw))) {
                ctx.session.pendingAction = null;
                return next();
            }

            // CLAIM ĐỒNG BỘ, TRƯỚC MỌI await — user gửi 2 tin nhắn mã liên tiếp thật
            // nhanh thì lần sau rơi xuống handler khác thay vì redeem song song.
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);

            const result = await redeemGiftCode(ctx.from.id, rawCode);

            if (!result.success) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                // Cho nhập lại ngay: mã sai là chuyện thường, đừng bắt bấm lại từ menu.
                ctx.session.pendingAction = "REDEEM_GIFTCODE";
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${giftcodeErrorText(lang, result)}`, {
                    parse_mode: "HTML",
                    ...giftcodePromptKeyboard(lang),
                });
            }

            logGiftRedeem(ctx, result);

            const state = getState(ctx.chat.id);
            const oldMenuId = state.lastMenuId;
            state.lastMenuId = null;
            if (oldMenuId) safeDelete(ctx, oldMenuId).catch(() => {});
            safeDelete(ctx, ctx.message.message_id).catch(() => {});

            const msg = await sendGiftReward(ctx, result, lang);
            if (msg?.message_id) state.lastMenuId = msg.message_id;
            return;
        }

        // Nhập số token muốn mua (gói tự chọn) — pendingAction: "APIKEY_TOKENS:<pid>"
        if (String(ctx.session?.pendingAction || "").startsWith("APIKEY_TOKENS:")) {
            const rawText = ctx.message.text.trim();
            if (MENU_KEYWORDS.some((kw) => rawText === kw || rawText.endsWith(" " + kw))) {
                ctx.session.pendingAction = null;
                return next();
            }

            // CLAIM ĐỒNG BỘ trước mọi await — hai tin nhắn số liên tiếp không được
            // tạo hai màn xác nhận song song. Đọc pid ra TRƯỚC khi xoá state.
            const pid = Number(String(ctx.session.pendingAction).split(":")[1]);
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const uiText = userUi(lang);

            // Trần token là của RIÊNG server đang mua (mỗi profile một bộ knob).
            // Cache config nguội thì lùi về hằng .env.
            const cfg = await getProfileConfig(pid).catch(() => null);
            const maxTok = cfg?.maxBuyTokens || MAX_BUY_TOKENS;
            const parsed = parseTokenAmount(rawText, { max: maxTok });
            if (!parsed.ok) {
                const errMsg = parsed.error === "MIN" ? uiText.apikeyMinAmount(MIN_BUY_TOKENS)
                    : parsed.error === "MAX" ? uiText.apikeyMaxAmount(maxTok)
                        : uiText.apikeyInvalidAmount;
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                ctx.session.pendingAction = `APIKEY_TOKENS:${pid}`;
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${errMsg}`, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_SRV:${pid}`)]]),
                });
            }

            // Nhập token xong sang bước chọn RPM.
            await apikeyResetMenuForReply(ctx);
            await apikeyShowRpm(ctx, pid, parsed.tokens, { edit: false });
            return;
        }

        // Tự nhập RPM — pendingAction mang server + gói: "APIKEY_RPM:<pid>:<tokens>"
        if (String(ctx.session?.pendingAction || "").startsWith("APIKEY_RPM:")) {
            const rawText = ctx.message.text.trim();
            if (MENU_KEYWORDS.some((kw) => rawText === kw || rawText.endsWith(" " + kw))) {
                ctx.session.pendingAction = null;
                return next();
            }

            // CLAIM ĐỒNG BỘ trước mọi await — đọc state ra trước khi xoá.
            const [, pidRaw, tokensRaw] = String(ctx.session.pendingAction).split(":");
            const pid = Number(pidRaw);
            const tokens = Number(tokensRaw);
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const uiText = userUi(lang);

            if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowStore(ctx, { edit: false });
            }

            const parsed = parseRpmAmount(rawText);
            if (!parsed.ok) {
                const errMsg = parsed.error === "MIN" ? uiText.apikeyMinRpm(MIN_KEY_RPM)
                    : parsed.error === "MAX" ? uiText.apikeyMaxRpm(MAX_KEY_RPM)
                        : uiText.apikeyInvalidRpm;
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                ctx.session.pendingAction = `APIKEY_RPM:${pid}:${tokens}`;
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${errMsg}`, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_BUY_TOK:${pid}:${tokens}`)]]),
                });
            }

            await apikeyResetMenuForReply(ctx);
            await apikeyShowDays(ctx, pid, tokens, parsed.rpm, DEFAULT_KEY_TPM, { edit: false });
            return;
        }

        // Tự nhập số ngày — pendingAction: "APIKEY_DAYS:<tokens>:<rpm>"
        if (String(ctx.session?.pendingAction || "").startsWith("APIKEY_DAYS:")) {
            const rawText = ctx.message.text.trim();
            if (MENU_KEYWORDS.some((kw) => rawText === kw || rawText.endsWith(" " + kw))) {
                ctx.session.pendingAction = null;
                return next();
            }

            const [, pidRaw, tokensRaw, rpmRaw, tpmRaw] = String(ctx.session.pendingAction).split(":");
            const pid = Number(pidRaw);
            const tokens = Number(tokensRaw);
            const rpm = Number(rpmRaw);
            // tpmRaw vắng = pendingAction đời cũ (tạo trước khi có TPM) → mặc định.
            const tpm = tpmRaw !== undefined ? Number(tpmRaw) : DEFAULT_KEY_TPM;
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const uiText = userUi(lang);

            if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowStore(ctx, { edit: false });
            }
            if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowRpm(ctx, pid, tokens, { edit: false });
            }
            if (!Number.isFinite(tpm) || tpm < MIN_KEY_TPM || tpm > MAX_KEY_TPM) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowDays(ctx, pid, tokens, rpm, DEFAULT_KEY_TPM, { edit: false });
            }

            const parsed = parseDaysAmount(rawText);
            if (!parsed.ok) {
                const errMsg = parsed.error === "MIN" ? uiText.apikeyMinDays(MIN_KEY_DAYS)
                    : parsed.error === "MAX" ? uiText.apikeyMaxDays(MAX_KEY_DAYS)
                        : uiText.apikeyInvalidDays;
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                ctx.session.pendingAction = `APIKEY_DAYS:${pid}:${tokens}:${rpm}:${tpm}`;
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${errMsg}`, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RPM:${pid}:${tokens}:${rpm}`)]]),
                });
            }

            await apikeyResetMenuForReply(ctx);
            await apikeyShowConfirmReply(ctx, pid, tokens, rpm, tpm, parsed.days);
            return;
        }

        // Tự nhập số khi GIA HẠN key — pendingAction: "APIKEY_RENEW_T|D|R:<keyId>"
        // (T = token, D = ngày, R = RPM mới). Mọi giá trị đều đi qua apikeyRenewQuote nên
        // luật chặn (key hết hạn, cạn token, trần RPM/token) áp dụng y như bấm nút.
        const renewPending = String(ctx.session?.pendingAction || "").match(/^APIKEY_RENEW_([TDR]):([A-Za-z0-9_-]+)$/);
        if (renewPending) {
            const rawText = ctx.message.text.trim();
            if (MENU_KEYWORDS.some((kw) => rawText === kw || rawText.endsWith(" " + kw))) {
                ctx.session.pendingAction = null;
                return next();
            }
            const kind = renewPending[1];
            const keyId = renewPending[2];
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const uiText = userUi(lang);
            const retry = (msg) => {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                ctx.session.pendingAction = `APIKEY_RENEW_${kind}:${keyId}`;
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${msg}`, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RN:${keyId}`)]]),
                });
            };

            const loaded = await loadOwnKey(ctx, keyId);
            if (!loaded?.status?.ok) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowStore(ctx, { edit: false });
            }
            const { row, cfg, status } = loaded;
            const curRpm = status.rpm > 0 ? status.rpm : (row.rpm || 0);
            let addM = 0;
            let days = 0;
            let wantRpm = 0;

            if (kind === "T") {
                const max = cfg.maxBuyTokens > 0 ? cfg.maxBuyTokens : MAX_BUY_TOKENS;
                const parsed = parseTokenAmount(rawText, { max });
                if (!parsed.ok) {
                    return retry(parsed.error === "MIN" ? uiText.apikeyMinAmount(MIN_BUY_TOKENS)
                        : parsed.error === "MAX" ? uiText.apikeyMaxAmount(max)
                            : uiText.apikeyInvalidAmount);
                }
                // Gói gia hạn tính theo TRIỆU token nguyên (callback mang số nguyên triệu).
                addM = Math.max(1, Math.round(parsed.tokens / 1_000_000));
            } else if (kind === "D") {
                const parsed = parseDaysAmount(rawText);
                if (!parsed.ok) {
                    return retry(parsed.error === "MIN" ? uiText.apikeyRenewDaysMin
                        : parsed.error === "MAX" ? uiText.apikeyMaxDays(MAX_KEY_DAYS)
                            : uiText.apikeyInvalidDays);
                }
                // 0 = "không hết hạn" ở luồng mua mới; gia hạn thì phải thêm ít nhất 1 ngày.
                if (!(parsed.days > 0)) return retry(uiText.apikeyRenewDaysMin);
                days = parsed.days;
            } else {
                const parsed = parseRpmAmount(rawText);
                if (!parsed.ok) {
                    return retry(parsed.error === "MIN" ? uiText.apikeyMinRpm(MIN_KEY_RPM)
                        : parsed.error === "MAX" ? uiText.apikeyMaxRpm(MAX_KEY_RPM)
                            : uiText.apikeyInvalidRpm);
                }
                if (parsed.rpm <= curRpm) return retry(uiText.apikeyRenewRpmNotHigher(curRpm || 0));
                wantRpm = parsed.rpm;
            }

            await apikeyResetMenuForReply(ctx);
            await apikeyShowRenewConfirm(ctx, row.id, addM, days, wantRpm, { edit: false });
            return;
        }

        // Tự nhập TPM — pendingAction: "APIKEY_TPM:<pid>:<tokens>:<rpm>"
        if (String(ctx.session?.pendingAction || "").startsWith("APIKEY_TPM:")) {
            const rawText = ctx.message.text.trim();
            if (MENU_KEYWORDS.some((kw) => rawText === kw || rawText.endsWith(" " + kw))) {
                ctx.session.pendingAction = null;
                return next();
            }

            const [, pidRaw, tokensRaw, rpmRaw] = String(ctx.session.pendingAction).split(":");
            const pid = Number(pidRaw);
            const tokens = Number(tokensRaw);
            const rpm = Number(rpmRaw);
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const uiText = userUi(lang);

            if (!Number.isFinite(tokens) || tokens < MIN_BUY_TOKENS || tokens > MAX_BUY_TOKENS) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowStore(ctx, { edit: false });
            }
            if (!Number.isFinite(rpm) || rpm < MIN_KEY_RPM || rpm > MAX_KEY_RPM) {
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                return apikeyShowRpm(ctx, pid, tokens, { edit: false });
            }

            const parsed = parseTpmAmount(rawText);
            if (!parsed.ok) {
                const errMsg = parsed.error === "MIN" ? uiText.apikeyMinTpm(MIN_KEY_TPM)
                    : parsed.error === "MAX" ? uiText.apikeyMaxTpm(MAX_KEY_TPM)
                        : uiText.apikeyInvalidTpm;
                safeDelete(ctx, ctx.message.message_id).catch(() => {});
                ctx.session.pendingAction = `APIKEY_TPM:${pid}:${tokens}:${rpm}`;
                return ctx.reply(`${iconOf("STATUS_ERROR")} ${errMsg}`, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([[iconBtn("NAV_BACK", uiText.apikeyChooseAgain, `APIKEY_RPM:${pid}:${tokens}:${rpm}`)]]),
                });
            }

            await apikeyResetMenuForReply(ctx);
            await apikeyShowDays(ctx, pid, tokens, rpm, parsed.tpm, { edit: false });
            return;
        }

        if (ctx.session?.pendingAction === "DEPOSIT_CRYPTOPAY_AMOUNT") {
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const rawText = String(ctx.message.text || "").trim().replace(",", ".");
            const amountUsdt = parseFloat(rawText);

            if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) {
                return ctx.reply("❌ Số tiền USDT không hợp lệ. Vui lòng nhập số (ví dụ: 5 hoặc 10.5).", {
                    ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", lang === "en" ? "Back to Wallet" : "Quay lại ví", "WALLET")]]),
                });
            }

            if (amountUsdt < 0.1) {
                return ctx.reply("❌ Số tiền tối thiểu là 0.1 USDT.", {
                    ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", lang === "en" ? "Back to Wallet" : "Quay lại ví", "WALLET")]]),
                });
            }

            const usdVndRate = getUsdVndRate();
            const amountVnd = Math.round(amountUsdt * usdVndRate);

            const maxDeposit = await getMaxDeposit();
            if (maxDeposit > 0 && amountVnd > maxDeposit) {
                return ctx.reply(`❌ Số tiền vượt quá hạn mức nạp tối đa (${(maxDeposit / usdVndRate).toFixed(2)} USDT).`);
            }

            try {
                const tx = await createDeposit(ctx.from.id, amountVnd);

                const me = await ctx.telegram.getMe().catch(() => null);
                const botUrl = me?.username ? `https://t.me/${me.username}` : undefined;
                const cryptoPayCfg = getCryptoPayConfig();
                const cryptoAsset = cryptoPayCfg.asset || "USDT";
                const expireSeconds = Math.max(60, (cryptoPayCfg.expireMinutes || 30) * 60);

                const invoice = await createCryptoPayInvoice({
                    depositId: tx.id,
                    amount: amountUsdt.toFixed(2),
                    asset: cryptoAsset,
                    description: `Nạp ví #${tx.id.slice(-8).toUpperCase()} (~${amountVnd.toLocaleString("vi-VN")}đ)`,
                    paidBtnUrl: botUrl,
                    expiresIn: expireSeconds,
                });

                const payUrl = invoice.bot_invoice_url || invoice.pay_url || invoice.mini_app_invoice_url;
                const eventKey = `CRYPTOPAY:INVOICE:${invoice.invoice_id}`;
                const expiresAt = new Date(Date.now() + expireSeconds * 1000);

                await prisma.walletTransaction.update({
                    where: { id: tx.id },
                    data: {
                        paymentRef: eventKey,
                        cryptoNetwork: "cryptopay",
                        cryptoAmount: amountUsdt,
                        cryptoAddress: payUrl,
                        cryptoToken: cryptoAsset,
                        cryptoUsdVndRate: usdVndRate,
                        expiresAt,
                        description: `Nạp ${amountUsdt.toFixed(2)} ${cryptoAsset} qua Crypto Bot (~${amountVnd.toLocaleString("vi-VN")}đ)`,
                    },
                });
                tx.expiresAt = expiresAt;

                const depositKeyboard = Markup.inlineKeyboard([
                    [Markup.button.url(lang === "en" ? "💳 Pay via Crypto Bot" : "💳 Nạp qua Crypto Bot", payUrl)],
                    [navBtn("CHECK_CRYPTOPAY_DEPOSIT", lang === "en" ? "🔄 Check deposit" : "🔄 Kiểm tra nạp tiền", `DEPOSIT_CRYPTOPAY_CHECK:${tx.id}`)],
                    [navBtn("BACK_WALLET", lang === "en" ? "Wallet" : "Quay lại ví", "WALLET")],
                ]);

                const msg = formatCryptoPayDepositMessage({
                    tx,
                    invoice,
                    usdVndRate,
                    lang,
                });

                return ctx.reply(msg, {
                    parse_mode: "HTML",
                    disable_web_page_preview: true,
                    ...depositKeyboard,
                });
            } catch (err) {
                console.error("DEPOSIT_CRYPTOPAY error:", err);
                return ctx.reply(`❌ Lỗi tạo hóa đơn Crypto Bot: ${err.message}. Vui lòng thử lại sau.`, {
                    ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", "Quay lại ví", "WALLET")]]),
                });
            }
        }

        if (String(ctx.session?.pendingAction || "").startsWith("DEPOSIT_CRYPTO_AMOUNT:")) {
            // CLAIM ĐỒNG BỘ, TRƯỚC MỌI await (xem giải thích ở PAY_WALLET) — tránh
            // double-submit khi user gửi 2 tin nhắn số tiền liên tiếp thật nhanh.
            const network = String(ctx.session.pendingAction).split(":")[1];
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const ui = cryptoUi(lang);
            const amountUsdt = parseUsdtInput(ctx.message.text);
            const usdVndRate = getUsdVndRate();
            const amount = Math.round(amountUsdt * usdVndRate);
            const minUsdt = Number(process.env.CRYPTO_MIN_DEPOSIT_USDT || 1);

            if (!Number.isFinite(amountUsdt)) {
                return next();
            }
            if (amountUsdt < minUsdt) {
                return ctx.reply(ui.invalidAmount(minUsdt));
            }
            const maxDeposit = await getMaxDeposit();
            if (maxDeposit > 0 && amount > maxDeposit) {
                const maxUsdt = maxDeposit / usdVndRate;
                return ctx.reply(ui.maxAmount(maxUsdt));
            }
            if (!getEnabledCryptoNetworks().includes(network)) {
                return ctx.reply(ui.notConfigured(network));
            }

            const tx = await createDeposit(ctx.from.id, amount);
            const checkout = createCryptoDepositCheckout({
                transactionId: tx.id,
                amount,
                amountUsd: amountUsdt,
                network,
                // Tránh trùng số tiền với đơn/nạp PENDING khác cùng network (C2).
                takenAmounts: await getTakenCryptoAmounts(network),
            });

            await prisma.walletTransaction.update({
                where: { id: tx.id },
                data: {
                    paymentRef: buildCryptoDepositRef(checkout),
                    cryptoNetwork: checkout.network,
                    cryptoAmount: checkout.amountToken,
                    cryptoAddress: checkout.address,
                    cryptoToken: checkout.token,
                    cryptoUsdVndRate: checkout.usdVndRate,
                    expiresAt: checkout.expiresAt,
                    description: `Nạp ${amountUsdt.toFixed(6)} USDT ${checkout.networkLabel} (~${amount.toLocaleString("vi-VN")}đ)`,
                },
            });

            const paymentKey = `deposit:${tx.id}`;
            // Xem chú thích ở luồng mua hàng: Pay ID không quét QR được.
            const qrSupported = cryptoNetworkSupportsQr(checkout.network);
            const qrPayload = qrSupported ? buildCryptoQrPayload(checkout) : "";
            const depositKeyboard = Markup.inlineKeyboard([
                ...(qrSupported ? [[iconUrlBtn("OPEN_QR", ui.openQr, buildExternalQrUrl(qrPayload))]] : []),
                [navBtn("CHECK_USDT", ui.check, `DEPOSIT_CRYPTO_CHECK:${tx.id}`)],
                [navBtn("BACK_WALLET", ui.backWallet, "WALLET")],
            ]);

            const state = getState(ctx.chat.id);
            const oldMenuId = state.lastMenuId;
            state.lastMenuId = null;
            clearPaymentMessages(ctx.chat.id).catch(() => {});
            if (oldMenuId) safeDelete(ctx, oldMenuId).catch(() => {});
            safeDelete(ctx, ctx.message.message_id).catch(() => {});

            const depositMsg = await ctx.reply(formatCryptoDepositMessage(checkout, { lang }), {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                ...depositKeyboard,
            });
            rememberPaymentMessage(ctx, paymentKey, depositMsg);

            if (qrSupported) {
                sendGeneratedQrPhoto(
                    ctx,
                    paymentKey,
                    qrPayload,
                    ui.qrCaption(checkout.networkLabel, checkout.amountToken.toFixed(6)),
                );
            }
            return;
        }

        // Check if waiting for custom deposit amount
        if (ctx.session?.pendingAction === "DEPOSIT_AMOUNT") {
            // CLAIM ĐỒNG BỘ, TRƯỚC MỌI await (xem giải thích ở PAY_WALLET) — tránh
            // double-submit khi user gửi 2 tin nhắn số tiền liên tiếp thật nhanh.
            ctx.session.pendingAction = null;
            const lang = getLang(ctx);
            const uiText = userUi(lang);
            const text = ctx.message.text.replace(/[,.\s]/g, "");
            const amount = parseInt(text, 10);

            if (isNaN(amount)) {
                // Không phải số — user bấm nút menu, hủy flow deposit
                return next();
            }
            if (amount < 10000) {
                return ctx.reply(uiText.invalidDepositAmount);
            }
            const maxDeposit = await getMaxDeposit();
            if (maxDeposit > 0 && amount > maxDeposit) {
                return ctx.reply(uiText.maxDepositAmount(maxDeposit));
            }

            const tx = await createDeposit(ctx.from.id, amount);
            const depositContent = generateDepositContent(ctx.from.id, tx.id);
            const qrUrl = generateQRUrl(amount, depositContent);
            const expireMinutes = getExpireMinutes();
            const paymentKey = `deposit:${tx.id}`;

            const bank = getBankConfigSync();
            const bankName = bank.bankName;
            const bankAccount = bank.accountNumber;
            const accountName = bank.accountName;
            const msg = buildDepositMsg({ amount, depositContent, bankName, bankAccount, accountName, expireMinutes, lang });

            const depositKeyboard2 = Markup.inlineKeyboard([
                [iconUrlBtn("OPEN_QR", uiText.openQr, qrUrl)],
                [navBtn("CHECK_PAID", uiText.checkBank, `DEPOSIT_CHECK:${tx.id}`)],
                [navBtn("BACK_WALLET", uiText.backWallet, "WALLET")],
            ]);

            // Dọn tin cũ chạy nền — không chặn hiện text QR.
            const state = getState(ctx.chat.id);
            const oldMenuId = state.lastMenuId;
            state.lastMenuId = null;
            clearPaymentMessages(ctx.chat.id).catch(() => {});
            if (oldMenuId) safeDelete(ctx, oldMenuId).catch(() => {});
            safeDelete(ctx, ctx.message.message_id).catch(() => {});

            const depositMsg = await ctx.reply(msg, { parse_mode: "HTML", ...depositKeyboard2 });
            rememberPaymentMessage(ctx, paymentKey, depositMsg);

            sendQrPhoto(ctx, paymentKey, qrUrl, amount);
            return;
        }

        // Pass to next handler if not handled
        return next();
    });

    bot.action(/^DEPOSIT_CHECK:(.+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        await answerCallback(ctx, uiText.checking);
        const transactionId = ctx.match[1];

        try {
            const result = await Promise.race([
                confirmDepositByBankScan(transactionId, ctx.from.id),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 10000)),
            ]);

            if (result.success && result.alreadyProcessed) {
                await clearPaymentMessages(ctx.chat.id, `deposit:${transactionId}`);
                return ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} <b>${uiText.alreadyProcessed}</b>\n${DIVIDER}\n${iconOf("ORDER_WALLET")} ${uiText.currentBalance}: <b>${formatUsdPrimary(result.newBalance || 0, "VND", { lang, rate: liveUsdVndRate() })}</b>`,
                    { parse_mode: "HTML" },
                );
            }

            if (result.success) {
                sendLog("DEPOSIT", `Manual deposit confirmed: User ${ctx.from.id} - ${formatPrice(result.matched?.amount || 0)} - ${result.paymentRef}`);
                await clearPaymentMessages(ctx.chat.id, `deposit:${transactionId}`);
                return ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} <b>${uiText.depositSuccessTitle}</b>\n${DIVIDER}\n${iconOf("FIELD_PRICE")} ${uiText.depositSuccessAmount}: <b>+${formatUsdPrimary(result.matched?.amount || 0, "VND", { lang, rate: liveUsdVndRate() })}</b>\n💳 ${uiText.newBalance}: <b>${formatUsdPrimary(result.newBalance || 0, "VND", { lang, rate: liveUsdVndRate() })}</b>`,
                    {
                        parse_mode: "HTML",
                        ...Markup.inlineKeyboard([
                            [navBtn("VIEW_WALLET", uiText.viewWallet, "WALLET")],
                            [navBtn("BACK_HOME", uiText.menu, "BACK_HOME")],
                        ]),
                    },
                );
            }

            const state = getState(ctx.chat.id);
            const currentMsgId = ctx.callbackQuery?.message?.message_id;
            const currentText = ctx.callbackQuery?.message?.text || "";
            const isSelfNotice = Boolean(currentMsgId && (
                currentMsgId === state.bankDepositCheckMsg?.messageId ||
                currentText.includes("CHƯA THẤY TIỀN VÀO VÍ")
            ));

            const checkTime = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
            const notFoundCard = `⏳ <b>CHƯA THẤY TIỀN VÀO VÍ</b>\n${DIVIDER}\n`
                + `${uiText.bankWait}\n\n`
                + `💡 <i>Nếu bạn vừa chuyển khoản thành công, vui lòng đợi 15–30 giây để ngân hàng ghi nhận rồi bấm nút kiểm tra lại bên dưới!</i>\n`
                + `<i>(Kiểm tra lúc: ${checkTime})</i>`;
            const checkButtons = [
                [navBtn("CHECK_PAID", "🔄 Kiểm tra lại ngay", `DEPOSIT_CHECK:${transactionId}`)],
                [navBtn("VIEW_WALLET", uiText.viewWallet, "WALLET")],
            ];

            if (isSelfNotice) {
                state.bankDepositCheckMsg = { transactionId, messageId: currentMsgId };
                try {
                    await ctx.editMessageText(notFoundCard, {
                        parse_mode: "HTML",
                        ...Markup.inlineKeyboard(checkButtons),
                    });
                } catch (_) {}
                return answerCallback(ctx, "⏳ Vẫn chưa thấy tiền vào ví, vui lòng đợi thêm một chút.", { show_alert: true });
            }

            if (state.bankDepositCheckMsg?.messageId) {
                await safeDeleteByChat(ctx.chat.id, state.bankDepositCheckMsg.messageId).catch(() => {});
                state.bankDepositCheckMsg = null;
            }

            const noticeMsg = await ctx.reply(notFoundCard, {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard(checkButtons),
            });
            state.bankDepositCheckMsg = { transactionId, messageId: noticeMsg.message_id };
            rememberPaymentMessage(ctx, `deposit:${transactionId}`, noticeMsg);
            return;
        } catch (error) {
            console.error("DEPOSIT_CHECK error:", error);
            sendLog("ERROR", `DEPOSIT_CHECK failed: User ${ctx.from?.id} - ${error.message}`);
            return ctx.reply(
                `${iconOf("STATUS_ERROR")} <b>${uiText.cannotCheckTitle}</b>\n${DIVIDER}\n${uiText.tryLater}`,
                { parse_mode: "HTML" },
            );
        }
    });

    bot.action(/^DEPOSIT_CRYPTO_CHECK:(.+)$/i, async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        const transactionId = ctx.match[1];

        // M2: mỗi lần bấm là một lần gọi TronGrid/BscScan. Bấm liên tục thì dễ bị
        // rate-limit, mà bị chặn thì poller cũng mù theo — chặn ở đây, không ở API.
        if (isSpam(ctx.chat.id, CRYPTO_CHECK_DEBOUNCE_MS, `crypto-check:deposit:${transactionId}`)) {
            return answerCallback(ctx, cryptoUi(lang).checkTooSoon, { show_alert: false });
        }
        await answerCallback(ctx, cryptoUi(lang).checking);

        try {
            const result = await Promise.race([
                confirmDepositByCryptoScan(transactionId, ctx.from.id),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 30000)),
            ]);

            if (result.success && result.alreadyProcessed) {
                await clearPaymentMessages(ctx.chat.id, `deposit:${transactionId}`);
                return ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} <b>${uiText.alreadyProcessed}</b>\n${DIVIDER}\n${iconOf("ORDER_WALLET")} ${uiText.currentBalance}: <b>${formatUsdPrimary(result.newBalance || 0, "VND", { lang, rate: liveUsdVndRate() })}</b>`,
                    { parse_mode: "HTML" },
                );
            }

            if (result.success) {
                sendLog("DEPOSIT", `Manual crypto deposit confirmed: User ${ctx.from.id} - ${formatPrice(result.matched?.amount || 0)} USDT - ${result.paymentRef}`);
                await clearPaymentMessages(ctx.chat.id, `deposit:${transactionId}`);
                return ctx.reply(
                    `${iconOf("STATUS_SUCCESS")} <b>${uiText.depositSuccessTitle}</b>\n${DIVIDER}\n${iconOf("FIELD_PRICE")} USDT: <b>+${formatUsdPrimary(result.depositAmount || 0, "VND", { lang, rate: liveUsdVndRate() })}</b>\n💳 ${uiText.newBalance}: <b>${formatUsdPrimary(result.newBalance || 0, "VND", { lang, rate: liveUsdVndRate() })}</b>`,
                    {
                        parse_mode: "HTML",
                        ...Markup.inlineKeyboard([
                            [navBtn("VIEW_WALLET", uiText.viewWallet, "WALLET")],
                            [navBtn("BACK_HOME", uiText.menu, "BACK_HOME")],
                        ]),
                    },
                );
            }

            const checkButtons = [
                [navBtn("CHECK_USDT", lang === "en" ? "Check again" : lang === "zh" ? "再次检查" : "Thử kiểm tra lại", `DEPOSIT_CRYPTO_CHECK:${transactionId}`)],
                [navBtn("VIEW_WALLET", lang === "en" ? "View wallet" : lang === "zh" ? "查看钱包" : "Xem ví", "WALLET")],
            ];
            const supportUrl = process.env.SUPPORT_CHANNEL_URL || (process.env.ADMIN_TELEGRAM ? `https://t.me/${process.env.ADMIN_TELEGRAM}` : null);
            if (supportUrl) {
                checkButtons.push([iconUrlBtn("CONTACT_ADMIN", lang === "en" ? "Need support?" : lang === "zh" ? "联系客服" : "Cần hỗ trợ?", supportUrl)]);
            }

            sendLog("DEPOSIT", `User ${ctx.from.id} checked crypto deposit ${transactionId} (status: not found yet)`);

            const state = getState(ctx.chat.id);
            const currentMsgId = ctx.callbackQuery?.message?.message_id;
            const currentText = ctx.callbackQuery?.message?.text || "";
            const isSelfNotice = Boolean(currentMsgId && (
                currentMsgId === state.cryptoDepositCheckMsg?.messageId ||
                currentText.includes("Chưa tìm thấy giao dịch USDT") ||
                currentText.includes("USDT transaction not found") ||
                currentText.includes("暂未找到 USDT 交易")
            ));

            const checkTime = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
            const notFoundMsg = (lang === "en"
                ? `⏳ <b>USDT transaction not found yet</b>\n${DIVIDER}\n${escapeHtml(result.error || "")}\n\nIf you just sent it, wait for confirmation and check again.\n<i>(Last checked: ${checkTime})</i>`
                : lang === "zh"
                    ? `⏳ <b>暂未找到 USDT 交易</b>\n${DIVIDER}\n${escapeHtml(result.error || "")}\n\n如果刚刚转账，请等待确认后再次检查。\n<i>(最后检查时间: ${checkTime})</i>`
                    : `⏳ <b>Chưa tìm thấy giao dịch USDT</b>\n${DIVIDER}\n${escapeHtml(result.error || "")}\n\nNếu vừa chuyển, hãy chờ vài phút rồi bấm kiểm tra lại.\n<i>(Kiểm tra lúc: ${checkTime})</i>`);

            if (isSelfNotice) {
                state.cryptoDepositCheckMsg = { transactionId, messageId: currentMsgId };
                try {
                    await ctx.editMessageText(notFoundMsg, {
                        parse_mode: "HTML",
                        ...Markup.inlineKeyboard(checkButtons),
                    });
                } catch (_) {}
                return answerCallback(ctx, lang === "en" ? "⏳ Still not found, please wait a moment." : lang === "zh" ? "⏳ 仍未找到交易，请稍后再试。" : "⏳ Vẫn chưa thấy giao dịch, vui lòng chờ vài phút rồi bấm kiểm tra lại.", { show_alert: true });
            }

            if (state.cryptoDepositCheckMsg?.messageId) {
                await safeDeleteByChat(ctx.chat.id, state.cryptoDepositCheckMsg.messageId).catch(() => {});
                state.cryptoDepositCheckMsg = null;
            }

            const noticeMsg = await ctx.reply(notFoundMsg, {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard(checkButtons),
            });
            state.cryptoDepositCheckMsg = { transactionId, messageId: noticeMsg.message_id };
            rememberPaymentMessage(ctx, `deposit:${transactionId}`, noticeMsg);
            return;
        } catch (error) {
            console.error("DEPOSIT_CRYPTO_CHECK error:", error);
            sendLog("ERROR", `DEPOSIT_CRYPTO_CHECK failed: User ${ctx.from?.id} - ${error.message}`);
            return ctx.reply(
                lang === "en"
                    ? `${iconOf("STATUS_ERROR")} <b>Cannot check right now</b>\n${DIVIDER}\n${error.message === "timeout" ? "Blockchain API is slow. Please try again." : "Please try again in a few minutes."}`
                    : lang === "zh"
                        ? `${iconOf("STATUS_ERROR")} <b>暂时无法检查</b>\n${DIVIDER}\n${error.message === "timeout" ? "区块链 API 响应较慢，请重试。" : "请稍后再试。"}`
                        : `${iconOf("STATUS_ERROR")} <b>Không kiểm tra được lúc này</b>\n${DIVIDER}\n${error.message === "timeout" ? "API blockchain phản hồi chậm. Vui lòng thử lại." : "Vui lòng thử lại sau ít phút."}`,
                { parse_mode: "HTML" },
            );
        }
    });

    bot.action(/^DEPOSIT_CRYPTOPAY_CHECK:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const txId = ctx.match[1];
        await answerCallback(ctx, "Đang kiểm tra giao dịch nạp tiền...");

        const tx = await prisma.walletTransaction.findUnique({
            where: { id: txId },
            include: { wallet: true },
        });

        if (!tx || tx.wallet?.odelegramId !== String(ctx.from.id)) {
            return ctx.reply("Không tìm thấy giao dịch nạp tiền.");
        }

        if (tx.status === "SUCCESS") {
            return ctx.reply("✅ Giao dịch nạp tiền đã thành công! Số dư đã được cộng vào ví của bạn.", {
                ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", "Ví của tôi", "WALLET"), navBtn("BACK_HOME", "Menu", "BACK_HOME")]]),
            });
        }

        const invoiceId = tx.paymentRef?.replace("CRYPTOPAY:INVOICE:", "");
        if (!invoiceId) {
            return ctx.reply("Không tìm thấy mã hóa đơn Crypto Bot của giao dịch này.");
        }

        try {
            const invoicesData = await getCryptoPayInvoices({ invoiceIds: [invoiceId] });
            const inv = Array.isArray(invoicesData?.items) ? invoicesData.items[0] : null;

            if (!inv) {
                return ctx.reply("Chưa tìm thấy thông tin thanh toán từ Crypto Bot. Vui lòng thanh toán rồi thử lại sau ít giây.");
            }

            if (inv.status === "paid") {
                const processResult = await processCryptoPayInvoicePaid({
                    invoice: inv,
                    prisma,
                    telegram: ctx.telegram,
                });
                if (processResult.success) {
                    return ctx.reply(
                        lang === "en"
                            ? `🎉 Deposit successful! New balance: ${processResult.newBalance?.toLocaleString("vi-VN") || ""} VND`
                            : `🎉 Nạp ví thành công! Số dư mới: ${processResult.newBalance?.toLocaleString("vi-VN") || ""}đ`,
                        { ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", "Ví của tôi", "WALLET"), navBtn("BACK_HOME", "Menu", "BACK_HOME")]]) }
                    );
                }
                return ctx.reply(
                    lang === "en"
                        ? `⚠️ Payment detected but processing failed: ${processResult.error || processResult.reason || "unknown"}. Please contact support.`
                        : `⚠️ Đã nhận thanh toán nhưng xử lý thất bại: ${processResult.error || processResult.reason || "không rõ lỗi"}. Vui lòng liên hệ hỗ trợ.`,
                    { ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", "Quay lại ví", "WALLET"), navBtn("BACK_HOME", "Menu", "BACK_HOME")]]) }
                );
            } else if (inv.status === "active") {
                return ctx.reply(
                    lang === "en"
                        ? "⏳ Invoice is pending in Crypto Bot. Please tap 'Pay via Crypto Bot' to complete payment."
                        : "⏳ Giao dịch vẫn đang chờ thanh toán trên Crypto Bot. Vui lòng bấm 'Nạp qua Crypto Bot' để hoàn tất.",
                    {
                        ...Markup.inlineKeyboard([
                            [Markup.button.url(lang === "en" ? "💳 Pay via Crypto Bot" : "💳 Nạp qua Crypto Bot", tx.cryptoAddress || inv.bot_invoice_url || inv.pay_url)],
                            [navBtn("CHECK_CRYPTOPAY_DEPOSIT", lang === "en" ? "🔄 Check again" : "🔄 Kiểm tra lại", `DEPOSIT_CRYPTOPAY_CHECK:${tx.id}`)],
                            [navBtn("BACK_WALLET", "Quay lại ví", "WALLET")],
                        ]),
                    }
                );
            } else if (inv.status === "expired") {
                await prisma.walletTransaction.update({
                    where: { id: tx.id },
                    data: { status: "EXPIRED" },
                }).catch(() => {});
                return ctx.reply("⚠️ Hóa đơn trên Crypto Bot đã hết hạn. Vui lòng tạo lệnh nạp mới.");
            }
        } catch (err) {
            console.error("DEPOSIT_CRYPTOPAY_CHECK error:", err);
            return ctx.reply(`Lỗi kiểm tra: ${err.message}. Vui lòng thử lại sau.`);
        }
    });

    // Manual bank check for VietQR orders
    bot.action(/^ORDER_BANK_CHECK:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        await answerCallback(ctx, uiText.checkingBank);
        const orderId = ctx.match[1];

        try {
            const result = await Promise.race([
                confirmOrderByBankScan(orderId, ctx.from.id),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 30000)),
            ]);

            if (!result.success) {
                const state = getState(ctx.chat.id);
                // Delete previous "not found" notice for this order (if any) to avoid pile-up
                if (state.bankCheckMsg?.orderId === orderId && state.bankCheckMsg?.messageId) {
                    await safeDeleteByChat(ctx.chat.id, state.bankCheckMsg.messageId).catch(() => {});
                    state.bankCheckMsg = null;
                }

                const order = await prisma.order.findUnique({
                    where: { id: orderId },
                    include: { product: true },
                });

                const shortId = orderId.slice(-8).toUpperCase();
                const productName = order?.product?.name || uiText.product || "Sản phẩm";
                const amountStr = order ? formatCurrency(order.finalAmount) : "";
                const memo = order?.paymentRef || `SHOP${shortId}`;

                let msg = "";
                if (lang === "en") {
                    msg = `⏳ <b>CHECKING PAYMENT STATUS</b>\n${DIVIDER}\n`
                        + `🔍 <i>Bank scan complete, but your transfer has not been detected yet:</i>\n\n`
                        + `📦 <b>Product:</b> ${escapeHtml(productName)}\n`
                        + `💰 <b>Amount:</b> <code>${amountStr}</code>\n`
                        + `📝 <b>Transfer memo:</b> <code>${escapeHtml(memo)}</code>\n\n`
                        + `💡 <b>Important notes:</b>\n`
                        + `• Please make sure you transferred the <b>exact amount</b> and <b>memo</b>.\n`
                        + `• Interbank transfers may take <b>30–60 seconds</b> to arrive.\n`
                        + `• The bot keeps scanning every <b>3 seconds</b> and will deliver immediately once received.`;
                } else if (lang === "zh") {
                    msg = `⏳ <b>正在核对支付结果</b>\n${DIVIDER}\n`
                        + `🔍 <i>银行对账已完成，但尚未检测到您的转账：</i>\n\n`
                        + `📦 <b>商品：</b> ${escapeHtml(productName)}\n`
                        + `💰 <b>金额：</b> <code>${amountStr}</code>\n`
                        + `📝 <b>转账备注：</b> <code>${escapeHtml(memo)}</code>\n\n`
                        + `💡 <b>温馨提示：</b>\n`
                        + `• 请核对转账<b>金额</b>与<b>备注</b>是否完全一致。\n`
                        + `• 跨行转账可能需要 <b>30–60 秒</b> 到账。\n`
                        + `• 机器人每 <b>3 秒</b> 持续自动扫描，到账后立即自动发货。`;
                } else {
                    msg = `⏳ <b>CHƯA THẤY GIAO DỊCH CHUYỂN KHOẢN</b>\n${DIVIDER}\n`
                        + `🔍 <i>Hệ thống vừa kiểm tra lịch sử MB Bank nhưng chưa thấy giao dịch khớp:</i>\n\n`
                        + `📦 <b>Sản phẩm:</b> ${escapeHtml(productName)}\n`
                        + `💰 <b>Số tiền cần chuyển:</b> <code>${amountStr}</code>\n`
                        + `📝 <b>Nội dung chuyển khoản:</b> <code>${escapeHtml(memo)}</code>\n\n`
                        + `💡 <b>Lưu ý quan trọng:</b>\n`
                        + `• Hãy kiểm tra chắc chắn bạn đã chuyển <b>đúng số tiền</b> và <b>nội dung</b> ở trên.\n`
                        + `• Giao dịch liên ngân hàng 24/7 có thể trễ <b>30–60 giây</b> để hệ thống cập nhật.\n`
                        + `• Bot vẫn đang tự động quét ngầm mỗi <b>3 giây</b> để kích hoạt đơn ngay khi tiền vào.`;
                }

                const checkButtons = [
                    [navBtn("CHECK_PAID", lang === "en" ? "🔄 Check again now" : lang === "zh" ? "🔄 立即再次检查" : "🔄 Kiểm tra lại ngay", `ORDER_BANK_CHECK:${orderId}`)],
                    [navBtn("SHOW_QR", lang === "en" ? "📷 View QR / Bank info" : lang === "zh" ? "📷 查看二维码/账号" : "📷 Xem lại mã QR & STK", `SHOW_ORDER_QR:${orderId}`)],
                ];
                const supportUrl = process.env.SUPPORT_CHANNEL_URL || (process.env.ADMIN_TELEGRAM ? `https://t.me/${process.env.ADMIN_TELEGRAM}` : null);
                if (supportUrl) {
                    checkButtons.push([iconUrlBtn("CONTACT_ADMIN", lang === "en" ? "💬 Need support?" : lang === "zh" ? "💬 联系客服" : "💬 Cần hỗ trợ?", supportUrl)]);
                }

                const noticeMsg = await ctx.reply(msg, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard(checkButtons),
                });
                state.bankCheckMsg = { orderId, messageId: noticeMsg.message_id };
                return;
            }

            // Payment found — clear the "not found" notice
            const state = getState(ctx.chat.id);
            if (state.bankCheckMsg?.orderId === orderId && state.bankCheckMsg?.messageId) {
                await safeDeleteByChat(ctx.chat.id, state.bankCheckMsg.messageId).catch(() => {});
                state.bankCheckMsg = null;
            }

            if (result.alreadyProcessed) {
                const [order, deletedQr] = await Promise.all([
                    prisma.order.findUnique({
                        where: { id: orderId },
                        include: { product: { include: { category: true } } },
                    }),
                    clearPaymentMessages(ctx.chat.id, `order:${orderId}`),
                ]);
                if (order?.status === "PAID") {
                    scheduleOrderDelivery({ telegram: ctx.telegram, order, source: "bank-check-retry" });
                }

                const shortId = orderId.slice(-8).toUpperCase();
                const productName = order?.product?.name || uiText.product || "Sản phẩm";
                const amountStr = order ? formatCurrency(order.finalAmount) : "";

                const alreadyPaidMsg = `✅ <b>ĐƠN HÀNG ĐÃ ĐƯỢC XÁC NHẬN</b>\n${DIVIDER}\n`
                    + `Đơn hàng <code>${shortId}</code> (<b>${escapeHtml(productName)}</b> — <b>${amountStr}</b>) đã được xác nhận thanh toán thành công trước đó.\n\n`
                    + `<i>Bấm <b>Xem đơn hàng</b> bên dưới để lấy nội dung tài khoản/mã đã giao.</i>`;

                if (deletedQr) {
                    return ctx.reply(alreadyPaidMsg, {
                        parse_mode: "HTML",
                        ...Markup.inlineKeyboard([
                            [navBtn("VIEW_ORDER", uiText.viewOrder, `ORDER:${orderId}`)],
                            [navBtn("BACK_HOME", uiText.menu, "BACK_HOME")],
                        ]),
                    });
                }
                return editMenu(ctx, alreadyPaidMsg, Markup.inlineKeyboard([
                    [navBtn("VIEW_ORDER", uiText.viewOrder, `ORDER:${orderId}`)],
                    [navBtn("BACK_HOME", uiText.menu, "BACK_HOME")],
                ]));
            }

            scheduleOrderDelivery({ telegram: ctx.telegram, order: result.order, source: "bank-check" });
            await clearPaymentMessages(ctx.chat.id, `order:${orderId}`);

            const order = result.order;
            const shortId = orderId.slice(-8).toUpperCase();
            const productName = order?.product?.name || uiText.product || "Sản phẩm";
            const amountStr = order ? formatCurrency(order.finalAmount) : "";

            let paidText = "";
            if (lang === "en") {
                paidText = `🎉 <b>PAYMENT CONFIRMED!</b>\n${DIVIDER}\n`
                    + `✅ <i>Your payment was successfully received.</i>\n\n`
                    + `🆔 <b>Order ID:</b> <code>${shortId}</code>\n`
                    + `📦 <b>Product:</b> <b>${escapeHtml(productName)}</b>\n`
                    + `💰 <b>Amount:</b> <b>${amountStr}</b>\n`
                    + `⚡ <b>Status:</b> <b>Delivering now...</b>\n\n`
                    + `<i>Your account credentials / key will be sent below in a few seconds!</i>`;
            } else if (lang === "zh") {
                paidText = `🎉 <b>付款确认成功！</b>\n${DIVIDER}\n`
                    + `✅ <i>系统已成功收到您的付款。</i>\n\n`
                    + `🆔 <b>订单号：</b> <code>${shortId}</code>\n`
                    + `📦 <b>商品：</b> <b>${escapeHtml(productName)}</b>\n`
                    + `💰 <b>金额：</b> <b>${amountStr}</b>\n`
                    + `⚡ <b>状态：</b> <b>正在发货...</b>\n\n`
                    + `<i>您的卡密/账号将在几秒钟内发送到下方对话！</i>`;
            } else {
                paidText = `🎉 <b>THANH TOÁN THÀNH CÔNG!</b>\n${DIVIDER}\n`
                    + `✅ <i>Hệ thống đã nhận đủ tiền chuyển khoản của bạn.</i>\n\n`
                    + `🆔 <b>Mã đơn hàng:</b> <code>${shortId}</code>\n`
                    + `📦 <b>Sản phẩm:</b> <b>${escapeHtml(productName)}</b>\n`
                    + `💰 <b>Số tiền:</b> <b>${amountStr}</b>\n`
                    + `⚡ <b>Trạng thái:</b> <b>Đang tự động giao hàng...</b>\n\n`
                    + `📦 <i>Bot đang gửi thông tin tài khoản / key trực tiếp vào chat ngay bên dưới trong vài giây!</i>`;
            }

            return ctx.reply(paidText, {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    [navBtn("VIEW_ORDER", uiText.viewOrder, `ORDER:${orderId}`)],
                    [navBtn("BACK_HOME", uiText.menu, "BACK_HOME")],
                ]),
            });
        } catch (error) {
            console.error("ORDER_BANK_CHECK error:", error);
            sendLog("ERROR", `ORDER_BANK_CHECK failed: User ${ctx.from?.id} - ${error.message}`);
            const isTimeout = error.message === "timeout";

            const errCard = `⚠️ <b>HỆ THỐNG ĐANG KIỂM TRA</b>\n${DIVIDER}\n`
                + `${isTimeout ? "Hệ thống ngân hàng phản hồi hơi chậm do giờ cao điểm." : "Đang kiểm tra kết nối với cổng ngân hàng."}\n\n`
                + `💡 <i>Bạn vui lòng yên tâm: Bot vẫn quét tự động liên tục mỗi 3 giây để giao hàng ngay khi nhận được tiền!</i>`;

            const errButtons = [
                [navBtn("CHECK_PAID", "🔄 Thử kiểm tra lại", `ORDER_BANK_CHECK:${orderId}`)],
                [navBtn("SHOW_QR", "📷 Xem lại mã QR & STK", `SHOW_ORDER_QR:${orderId}`)],
            ];
            const supportUrl = process.env.SUPPORT_CHANNEL_URL || (process.env.ADMIN_TELEGRAM ? `https://t.me/${process.env.ADMIN_TELEGRAM}` : null);
            if (supportUrl) {
                errButtons.push([iconUrlBtn("CONTACT_ADMIN", "💬 Cần hỗ trợ?", supportUrl)]);
            }

            return ctx.reply(errCard, {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard(errButtons),
            });
        }
    });

    bot.action(/^ORDER_CRYPTO_CHECK:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const orderId = ctx.match[1];

        // M2: xem ghi chú ở DEPOSIT_CRYPTO_CHECK.
        if (isSpam(ctx.chat.id, CRYPTO_CHECK_DEBOUNCE_MS, `crypto-check:order:${orderId}`)) {
            return answerCallback(ctx, cryptoUi(lang).checkTooSoon, { show_alert: false });
        }
        await answerCallback(ctx, cryptoUi(lang).checking);

        try {
            const result = await Promise.race([
                confirmOrderByCryptoScan(orderId, ctx.from.id),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 30000)),
            ]);

            if (!result.success) {
                const checkButtons = [
                    [navBtn("CHECK_USDT", lang === "en" ? "Check again" : lang === "zh" ? "再次检查" : "Thử kiểm tra lại", `ORDER_CRYPTO_CHECK:${orderId}`)],
                    [navBtn("SHOW_USDT", lang === "en" ? "Show USDT payment again" : lang === "zh" ? "重新显示 USDT 支付" : "Hiện lại thanh toán USDT", `SHOW_CRYPTO_PAY:${orderId}`)],
                ];
                const supportUrl = process.env.SUPPORT_CHANNEL_URL || (process.env.ADMIN_TELEGRAM ? `https://t.me/${process.env.ADMIN_TELEGRAM}` : null);
                if (supportUrl) {
                    checkButtons.push([iconUrlBtn("CONTACT_ADMIN", lang === "en" ? "Need support?" : lang === "zh" ? "联系客服" : "Cần hỗ trợ?", supportUrl)]);
                }

                const state = getState(ctx.chat.id);
                const currentMsgId = ctx.callbackQuery?.message?.message_id;
                const currentText = ctx.callbackQuery?.message?.text || "";
                const isSelfNotice = Boolean(currentMsgId && (
                    currentMsgId === state.cryptoOrderCheckMsg?.messageId ||
                    currentText.includes("Chưa tìm thấy giao dịch USDT") ||
                    currentText.includes("USDT transaction not found") ||
                    currentText.includes("暂未找到 USDT 交易")
                ));

                const checkTime = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
                const notFoundMsg = (lang === "en"
                    ? `⏳ <b>USDT transaction not found yet</b>\n${DIVIDER}\n${escapeHtml(result.error || "")}\n\nIf you just sent it, wait for confirmation and check again.\n<i>(Last checked: ${checkTime})</i>`
                    : lang === "zh"
                        ? `⏳ <b>暂未找到 USDT 交易</b>\n${DIVIDER}\n${escapeHtml(result.error || "")}\n\n如果刚刚转账，请等待确认后再次检查。\n<i>(最后检查时间: ${checkTime})</i>`
                        : `⏳ <b>Chưa tìm thấy giao dịch USDT</b>\n${DIVIDER}\n${escapeHtml(result.error || "")}\n\nNếu vừa chuyển, hãy chờ vài phút rồi bấm kiểm tra lại.\n<i>(Kiểm tra lúc: ${checkTime})</i>`);

                if (isSelfNotice) {
                    state.cryptoOrderCheckMsg = { orderId, messageId: currentMsgId };
                    try {
                        await ctx.editMessageText(notFoundMsg, {
                            parse_mode: "HTML",
                            ...Markup.inlineKeyboard(checkButtons),
                        });
                    } catch (_) {}
                    return answerCallback(ctx, lang === "en" ? "⏳ Still not found, please wait a moment." : lang === "zh" ? "⏳ 仍未找到交易，请稍后再试。" : "⏳ Vẫn chưa thấy giao dịch, vui lòng chờ vài phút rồi bấm kiểm tra lại.", { show_alert: true });
                }

                if (state.cryptoOrderCheckMsg?.messageId) {
                    await safeDeleteByChat(ctx.chat.id, state.cryptoOrderCheckMsg.messageId).catch(() => {});
                    state.cryptoOrderCheckMsg = null;
                }

                const noticeMsg = await ctx.reply(notFoundMsg, {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard(checkButtons),
                });
                state.cryptoOrderCheckMsg = { orderId, messageId: noticeMsg.message_id };
                rememberPaymentMessage(ctx, `order:${orderId}`, noticeMsg);
                return;
            }

            const order = result.order || await prisma.order.findUnique({
                where: { id: orderId },
                include: { product: { include: { category: true } } },
            });
            if (!result.alreadyProcessed || order?.status === "PAID") {
                scheduleOrderDelivery({ telegram: ctx.telegram, order, source: "crypto-check" });
            }

            await clearPaymentMessages(ctx.chat.id, `order:${orderId}`);
            if (order?.status === "DELIVERED") {
                return ctx.reply(orderDetailMessage(order, { lang }), {
                    parse_mode: "HTML",
                    ...buildOrderDetailKeyboard(order, { lang }),
                });
            }
            return ctx.reply(
                (lang === "en"
                    ? `<b>USDT payment received</b>\n${DIVIDER}\nOrder: <code>${escapeHtml(orderId.slice(-8).toUpperCase())}</code>\nThe bot is delivering your order. If Telegram sends files slowly, please wait a few minutes.`
                    : lang === "zh"
                        ? `<b>已收到 USDT 付款</b>\n${DIVIDER}\n订单：<code>${escapeHtml(orderId.slice(-8).toUpperCase())}</code>\n机器人正在发货。如果 Telegram 发送文件较慢，请等待几分钟。`
                        : `<b>Đã nhận thanh toán USDT</b>\n${DIVIDER}\nMã đơn: <code>${escapeHtml(orderId.slice(-8).toUpperCase())}</code>\nBot đang giao hàng. Nếu Telegram gửi file chậm, vui lòng chờ thêm ít phút.`),
                {
                    parse_mode: "HTML",
                    ...Markup.inlineKeyboard([
                        [navBtn("VIEW_ORDER", lang === "en" ? "View order" : lang === "zh" ? "查看订单" : "Xem đơn hàng", `ORDER:${orderId}`)],
                        [navBtn("BACK_HOME", lang === "zh" ? "菜单" : "Menu", "BACK_HOME")],
                    ]),
                },
            );
        } catch (error) {
            console.error("ORDER_CRYPTO_CHECK error:", error);
            sendLog("ERROR", `ORDER_CRYPTO_CHECK failed: User ${ctx.from?.id} - ${error.message}`);
            return ctx.reply(
                lang === "en"
                    ? `${iconOf("STATUS_ERROR")} <b>Cannot check right now</b>\n${DIVIDER}\n${error.message === "timeout" ? "Blockchain API is slow. Please try again." : "Please try again in a few minutes."}`
                    : lang === "zh"
                        ? `${iconOf("STATUS_ERROR")} <b>暂时无法检查</b>\n${DIVIDER}\n${error.message === "timeout" ? "区块链 API 响应较慢，请重试。" : "请稍后再试。"}`
                        : `${iconOf("STATUS_ERROR")} <b>Không kiểm tra được lúc này</b>\n${DIVIDER}\n${error.message === "timeout" ? "API blockchain phản hồi chậm. Vui lòng thử lại." : "Vui lòng thử lại sau ít phút."}`,
                { parse_mode: "HTML" },
            );
        }
    });

    bot.action(/^SHOW_CRYPTO_PAY:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        await answerCallback(ctx, lang === "en" ? "⏳ Loading USDT payment..." : lang === "zh" ? "⏳ 正在加载 USDT 支付..." : "⏳ Đang tải thanh toán USDT...");
        sendChatAction(ctx, "typing");
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: { product: true },
        });

        if (!order || order.odelegramId !== String(ctx.from.id)) {
            return ctx.reply(uiText.orderNotFound);
        }
        if (order.status !== "PENDING") {
            return editMenu(ctx, orderDetailMessage(order, { lang }), buildOrderDetailKeyboard(order, { lang }));
        }
        if (!isCryptoPaymentMethod(order.paymentMethod)) {
            return ctx.reply(lang === "en" ? "This order is not a USDT payment." : lang === "zh" ? "此订单不是 USDT 支付。" : "Đơn hàng này không phải thanh toán USDT.");
        }

        const productName = order.product?.name || uiText.product;
        // Order PENDING đã có số tiền chốt sẵn → chỉ dựng lại, không tạo mới.
        const restored = restoreCryptoCheckout(order, { productName });
        if (!restored) {
            return ctx.reply(
                lang === "en"
                    ? "This USDT payment could not be restored. Please cancel the order and create a new one."
                    : lang === "zh"
                        ? "无法恢复此 USDT 支付。请取消订单后重新下单。"
                        : "Không phục hồi được thanh toán USDT của đơn này. Vui lòng hủy đơn và tạo đơn mới.",
                { ...Markup.inlineKeyboard([[navBtn("BACK_HOME", uiText.menu, "BACK_HOME")]]) },
            );
        }

        await sendCryptoCheckout(ctx, {
            order,
            orderData: { productName },
            network: restored.network,
            checkout: restored,
        });
    });

    bot.action("DEPOSIT_CRYPTOPAY", async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const rate = getUsdVndRate();

        ctx.session.pendingAction = "DEPOSIT_CRYPTOPAY_AMOUNT";

        const title = lang === "en" ? "Top Up via Crypto Bot (USDT)" : lang === "zh" ? "通过 Crypto Bot 充值 (USDT)" : "Nạp Tiền Qua Crypto Bot (USDT)";
        const enterPrompt = lang === "en" ? "Enter the USDT amount you want to deposit (e.g. 5, 10, 50):" : "Nhập số USDT bạn muốn nạp vào ví (Ví dụ: 5, 10, 50):";
        const note = lang === "en" ? "Minimum deposit: 0.1 USDT" : "Số tiền nạp tối thiểu: 0.1 USDT";
        const rateHint = formatRateHint(lang);

        await editMenu(ctx, `<b>${title}</b>
${DIVIDER}
${enterPrompt}

${note}
💱 ${rateHint}

<i>Hóa đơn thanh toán qua @CryptoBot sẽ được tạo tự động và tiền sẽ vào ví ngay khi hoàn tất.</i>`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
                [navBtn("BACK_WALLET", lang === "en" ? "Back to Wallet" : "Quay lại ví", "WALLET")],
            ]),
        });
    });

    bot.action(/^DEPOSIT_CRYPTO:(trc20|bep20|binance_pay)$/i, async (ctx) => {
        await answerCallback(ctx);
        const lang = getLang(ctx);
        const ui = cryptoUi(lang);
        const network = String(ctx.match[1]).toLowerCase();

        if (!getEnabledCryptoNetworks().includes(network)) {
            return ctx.reply(
                ui.notConfigured(network),
                { ...Markup.inlineKeyboard([[navBtn("BACK_WALLET", ui.backWallet, "WALLET")]]) },
            );
        }

        sendLog("DEPOSIT", `User ${ctx.from.id} selected CRYPTO DEPOSIT ${cryptoNetworkLabel(network)}`);
        ctx.session.pendingAction = `DEPOSIT_CRYPTO_AMOUNT:${network}`;

        await editMenu(ctx, `<b>${ui.depositTitle(network)}</b>
${DIVIDER}
${ui.enterAmount}

${ui.minAmount(Number(process.env.CRYPTO_MIN_DEPOSIT_USDT || 1))}
${ui.example}

${iconOf("EXCHANGE_RATE")} ${formatRateHint(lang)}

${ui.note}`, {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
                [navBtn("BACK_WALLET", ui.backWallet, "WALLET")],
            ]),
        });
    });

    // Re-show QR for existing PENDING order
    bot.action(/^SHOW_ORDER_QR:(.+)$/, async (ctx) => {
        const lang = getLang(ctx);
        const uiText = userUi(lang);
        await answerCallback(ctx, uiText.loadingQr);
        sendChatAction(ctx, "upload_photo");
        const orderId = ctx.match[1];

        const order = await prisma.order.findUnique({
            where: { id: orderId },
            include: { product: true },
        });

        if (!order || order.odelegramId !== String(ctx.from.id)) {
            return ctx.reply(uiText.orderNotFound);
        }
        if (order.status !== "PENDING") {
            return editMenu(ctx, orderDetailMessage(order, { lang }), buildOrderDetailKeyboard(order, { lang }));
        }

        const checkout = await createCheckout({
            orderId: order.id,
            amount: order.finalAmount,
            productName: order.product?.name || uiText.product,
            quantity: order.quantity,
        });

        const orderKeyboard = Markup.inlineKeyboard([
            [navBtn("CHECK_PAID", uiText.paidCheckAgain, `ORDER_BANK_CHECK:${order.id}`)],
        ]);
        const paymentKey = `order:${order.id}`;

        // Dọn tin cũ chạy nền — không chặn hiện tin thanh toán.
        clearPaymentMessages(ctx.chat.id, paymentKey).catch(() => {});
        deleteCurrentCallbackMessage(ctx).catch(() => {});
        getState(ctx.chat.id).paymentMessages.set(paymentKey, new Set());

        // Gửi tin thanh toán NGAY (kèm nút mở QR), ảnh QR tải nền.
        const payMsg = await ctx.reply(getPaymentMessage(checkout, lang), {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...orderKeyboard,
        });
        rememberPaymentMessage(ctx, paymentKey, payMsg);

        sendQrPhoto(ctx, paymentKey, checkout.qrUrl, checkout.amount);
    });

    // Admin: forward animated emoji/sticker → bot replies with emoji document_id
    bot.on(["sticker", "message"], async (ctx, next) => {
        if (!isAdmin(ctx.from?.id)) return next();
        // If admin is mid-session (e.g. EDIT_MENU_ICON), let the session handler process first
        if (hasAdminSession(ctx.from.id)) return next();
        const msg = ctx.message;
        if (!msg) return next();

        // Custom emoji entities in a text/caption message
        const entities = msg.entities || msg.caption_entities || [];
        const tgEmojis = entities.filter((e) => e.type === "custom_emoji");
        if (tgEmojis.length > 0) {
            const lines = tgEmojis.map((e) => `<code>tg:${e.custom_emoji_id}</code>`);
            return ctx.reply(
                `${iconOf("ADMIN_ICON_EDIT")} <b>Telegram Emoji ID:</b>\n${lines.join("\n")}\n\n` +
                `Dán vào ô <b>Telegram Emoji ID</b> trong icon manager.`,
                { parse_mode: "HTML" }
            );
        }

        // Animated sticker
        if (msg.sticker && msg.sticker.is_animated) {
            const id = msg.sticker.file_id;
            return ctx.reply(
                `${iconOf("ADMIN_ICON_EDIT")} <b>Animated Sticker ID:</b>\n<code>tg:${id}</code>\n\n` +
                `Dán vào ô <b>Telegram Emoji ID</b> trong icon manager.`,
                { parse_mode: "HTML" }
            );
        }

        // Animated emoji (dice, etc.)
        if (msg.animation) {
            const id = msg.animation.file_unique_id;
            return ctx.reply(
                `${iconOf("ADMIN_IMAGE")} <b>Animation ID:</b>\n<code>tg:${id}</code>`,
                    { parse_mode: "HTML" }
            );
        }

        return next();
    });

    // Pre-warm all caches on startup so first user gets instant response
    Promise.allSettled([
        getMenuIcons(),
        getMenuIconIds(),
        getWelcomeGreeting(),
        getCachedProductCount(),
        getCachedMemberCount(),
    ]).then(() => console.log("✅ Bot caches pre-warmed"));

    return bot;
}
