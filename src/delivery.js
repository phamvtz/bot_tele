import fs from "fs/promises";
import path from "path";
import { createHash } from "node:crypto";
import { request as httpsReq, Agent as HttpsAgent } from "node:https";
import { request as httpReq, Agent as HttpAgent } from "node:http";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import { checkStock, invalidateStockCache } from "./inventory.js";
import { broadcastNewOrder, maskBuyerName } from "./broadcast.js";
import { sendLog } from "./lib/logger.js";
import { escapeHtml } from "./bot-ui/format.js";
import { recordFlashSalePurchase } from "./flash-sale.js";
import {
    buildProviderHeaders,
    appendProviderQueryAuth,
    extractProviderProductList,
    findMatchingProviderProduct,
    evaluateProviderStock,
    resolveProviderPurchaseCurrencies,
    buildProviderPurchaseRequest,
    extractApiDeliveryContent,
    extractApiAsyncFulfillmentMeta,
    isDefinitiveApiCallRejection,
    isApiCallInsufficientBalanceError,
    isApiCallProviderBusyError,
    extractProviderUnitCost,
    parseApiCallConfig,
} from "./api-provider.js";
import { invalidateApiCallStockCache } from "./api-provider-stock.js";
import {
    PROVIDER_WAIT_BALANCE_REASON,
    getAdminIds,
    fetchProviderBalance,
    notifyAdminProviderInsufficientBalance,
} from "./api-provider-balance.js";
import { getProductTranslations, localizeProduct } from "./product-i18n.js";
import { isUsdCurrency } from "./money-display.js";

const _deliveryHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
const _deliveryHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });

function decodeHttpStream(res) {
    const enc = String(res.headers?.["content-encoding"] || "").trim().toLowerCase();
    if (enc === "gzip" || enc === "x-gzip") return res.pipe(createGunzip());
    if (enc === "br") return res.pipe(createBrotliDecompress());
    if (enc === "deflate") return res.pipe(createInflate());
    return res;
}

function httpGet(urlStr, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const mod = url.protocol === "https:" ? httpsReq : httpReq;
        const req = mod({
            hostname: url.hostname,
            port: url.port || (url.protocol === "https:" ? 443 : 80),
            path: url.pathname + url.search,
            method: "GET",
            family: 4,
            agent: url.protocol === "https:" ? _deliveryHttpsAgent : _deliveryHttpAgent,
            headers: { Accept: "application/json", "Accept-Encoding": "gzip, deflate, br", ...headers },
            // Xem chú thích ở api-routes.js httpGetJson: request mang apiKey provider,
            // tắt kiểm tra cert là mời kẻ chặn đường mạng lấy key.
        }, (res) => {
            const stream = decodeHttpStream(res);
            const chunks = [];
            stream.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            stream.on("error", (e) => reject(new Error(e.message)));
            stream.on("end", () => {
                const data = Buffer.concat(chunks).toString("utf8");
                if (res.statusCode >= 400) {
                    return reject(new Error(`HTTP ${res.statusCode} — ${data.slice(0, 200)}`));
                }
                try { resolve(JSON.parse(data)); }
                catch { reject(new Error(`Invalid JSON from provider`)); }
            });
        });
        req.setTimeout(15000, () => { req.destroy(); reject(new Error("Timeout")); });
        req.on("error", (e) => reject(new Error(e.message)));
        req.end();
    });
}

function httpPost(urlStr, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const bodyStr = JSON.stringify(body);
        const mod = url.protocol === "https:" ? httpsReq : httpReq;
        const req = mod({
            hostname: url.hostname,
            port: url.port || (url.protocol === "https:" ? 443 : 80),
            path: url.pathname + url.search,
            method: "POST",
            family: 4,
            agent: url.protocol === "https:" ? _deliveryHttpsAgent : _deliveryHttpAgent,
            headers: { "Accept-Encoding": "gzip, deflate, br", ...headers, "Content-Length": Buffer.byteLength(bodyStr) },
            // Xem chú thích ở httpGet phía trên.
        }, (res) => {
            const stream = decodeHttpStream(res);
            const chunks = [];
            stream.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            stream.on("error", (e) => reject(new Error(e.message)));
            stream.on("end", () => {
                const data = Buffer.concat(chunks).toString("utf8");
                if (res.statusCode >= 400) {
                    const err = new Error(`HTTP ${res.statusCode} — ${data.slice(0, 200)}`);
                    err.httpStatus = res.statusCode;
                    err.responseText = data.slice(0, 500);
                    try { err.responseJson = JSON.parse(data); } catch {}
                    return reject(err);
                }
                try { resolve(JSON.parse(data)); }
                catch { reject(new Error(`Invalid JSON from provider`)); }
            });
        });
        req.setTimeout(30000, () => { req.destroy(); reject(new Error("Timeout (30s)")); });
        req.on("error", (e) => reject(new Error(e.message)));
        req.write(bodyStr);
        req.end();
    });
}
import { processReferralCommission } from "./referral.js";
import { addSpending } from "./vip.js";
import { refund } from "./wallet.js";
import { releaseOrderCoupon } from "./coupon.js";
import { getOrderNotifyChannel, getSupportChannelUrlSync, isOrderChannelNotifyEnabled } from "./shop-config.js";
import { getProductDeepLink } from "./telegram-links.js";
import { formatOrderCode } from "./order-code.js";
import { iconOf, getMenuIconIdsSync } from "./menu-config.js";
import { renderTelegramEmoji } from "./bot-ui/format.js";

function notifIcon(key) {
    const icon = iconOf(key);
    const ids = getMenuIconIdsSync() || {};
    return renderTelegramEmoji(icon, ids[key] || null);
}
import { createApiKey, getProfileConfig, renewApiKey, invalidateKeyStatusCache, getSourceProfileId, isSafeApiKeyCreateFailure } from "./gpt2api.js";
import { KEY_SOURCES } from "./apikey-profiles.js";
import { saveIssuedKey, KeySource } from "./apikey-store.js";
import { toDisplayTokens } from "./apikey-renew.js";
import { formatTokens, DEFAULT_KEY_TPM } from "./apikey-pricing.js";
import { apiKeyMessage } from "./bot-ui/apikey-messages.js";
import { buildApiKeyDeliveredKeyboard } from "./bot-ui/keyboards.js";
import { prisma as defaultPrisma } from "./db.js";

/** Cờ tạm đánh dấu "đơn gia hạn này đã bắt đầu gọi provider" (xem deliverApiKeyRenewal). */
/**
 * Phương thức mà khách ĐÃ trả tiền trước khi đơn được giao — giao lỗi thì phải
 * hoàn. Ví trừ ngay lúc bấm; QR ngân hàng và USDT chỉ chuyển PAID sau khi poller
 * thấy tiền về. Cả ba đều không đảo ngược được ở đầu kia, nên "hoàn" luôn có
 * nghĩa là cộng vào VÍ của khách.
 */
const PAID_UPFRONT_METHODS = new Set([
    "wallet",
    "vietqr",
    "crypto_trc20",
    "crypto_bep20",
    "crypto_binance_pay",
    "cryptopay",
]);

/**
 * "Đơn này khách ĐÃ trả tiền thật chưa?" — dùng ở MỌI nơi quyết định có hoàn tiền.
 *
 * Xuất ra ngoài vì nút huỷ đơn của khách (`CONFIRM_CANCEL` trong bot.js) từng tự viết
 * luật riêng bằng đúng chuỗi `"wallet"`. Hậu quả: khách trả bằng QR ngân hàng hoặc
 * USDT, đơn đã PAID, bấm huỷ → đơn sang CANCELED, tiền thì đã nằm trong tài khoản
 * shop (chuyển khoản ngân hàng và on-chain đều KHÔNG đảo ngược được), không một
 * khoản hoàn, và log admin chỉ ghi "ĐƠN HÀNG BỊ HUỶ" không kèm dòng hoàn tiền nào để
 * ai đó chú ý. Khách mất tiền thật, im lặng.
 *
 * Một danh sách duy nhất ở đây: thêm phương thức thanh toán mới là sửa một chỗ, và
 * mọi nhánh hoàn tiền tự nhận ra nó. Gác bằng "khác rỗng" thì sai theo hướng ngược
 * lại — đơn admin cấp tay / khuyến mãi 0đ bị hoàn tiền khống.
 */
export function isPaidUpfrontMethod(paymentMethod) {
    return PAID_UPFRONT_METHODS.has(String(paymentMethod || "").toLowerCase());
}

const RENEW_WIP_REF = "API_KEY_RENEW_WIP";
const API_KEY_CREATE_WIP_REF = "API_KEY_CREATE_WIP";
const API_CALL_WIP_REF = "API_CALL_WIP";

// Quyết định "lỗi tạo key này có hoàn tiền được không" nằm ở
// gpt2api.js:isSafeApiKeyCreateFailure — KHÔNG nhân bản nó ở đây.
//
// Bản địa phương cũ (isSafeRefundCreateCode) chỉ nhìn `code` nên mất tín hiệu
// `providerMutationPossible`. Hậu quả: listModelGroups() lỗi mạng thoáng qua →
// createApiKey trả code "network" KÈM providerMutationPossible:false (chưa hề POST
// /keys nên chắc chắn không có key), nhưng code "network" bị coi là "không chắc
// chắn" → đơn đã trừ ví bị treo PAID + deliveryRetryBlockedAt, không hoàn tiền,
// không giao key, chờ admin soát tay. Một cú trục trặc mạng ở bước preflight biến
// thành một khách hàng mất tiền.
//
// isSafeApiKeyCreateFailure đọc providerMutationPossible:false → hoàn tiền ngay,
// trong khi lỗi mạng SAU khi POST /keys (providerMutationPossible:true) vẫn bị coi
// là mơ hồ và vẫn bị chặn — đúng cả hai chiều.
/**
 * Chỉ những mã lỗi phát sinh TRƯỚC khi PATCH được gửi đi mới hoàn tiền tự động.
 * Các mã còn lại (quota_not_applied, expiry_not_applied, network…) có thể đã cộng
 * một phần quota — hoàn tiền là khách vừa giữ token vừa lấy lại tiền.
 */
const SAFE_REFUND_RENEW_CODES = new Set([
    "key_not_found", "not_configured", "nothing_to_renew", "renew_in_progress", "not_found", "40400",
]);

/**
 * Provider trả `code` lúc là number (40400), lúc là string. Chuẩn hoá ở đúng
 * chốt hoàn tiền để lỗi "key đã bị xoá" không bị giữ tiền chỉ vì lệch kiểu.
 */
function isSafeRefundRenewCode(code) {
    return SAFE_REFUND_RENEW_CODES.has(String(code ?? ""));
}

const DELIVERY_COPY = {
    vi: {
        delivery: "GIAO HÀNG",
        orderHeading: "ĐƠN HÀNG",
        order: "Mã đơn",
        product: "Sản phẩm",
        description: "Mô tả",
        content: "Nội dung sản phẩm",
        time: "Thời gian giao",
        date: "Ngày",
        guideSection: "── Hướng dẫn ──",
        accountsSection: "── Tài khoản ──",
        partialSuccess: "Giao hàng (một phần)",
        fullSuccess: "Giao hàng thành công",
        outOfStock: "Hết hàng",
        canceledLine: "Đơn <code>{orderId}</code> đã bị hủy.",
        refundWalletLine: "Hoàn <b>{amount}đ</b> vào ví.",
        contactRefundLine: "Admin sẽ liên hệ hoàn tiền.",
        partialDeliveredCount: "giao được {delivered}/{requested}",
        partialRefundNote: "Chỉ còn <b>{delivered}/{requested}</b> sản phẩm. Đã hoàn <b>{amount}đ</b> vào ví.",
        partialOnlyNote: "Chỉ giao được <b>{delivered}/{requested}</b> sản phẩm.",
        fileAttachment: "File giao hàng",
        contactSuccess: "Đặt hàng thành công",
        contactBody: "Admin sẽ liên hệ bạn để giao hàng.\nVui lòng liên hệ:",
        thanks: "Cảm ơn bạn đã mua hàng.",
        uploadFallback: "Telegram không nhận file; nội dung đơn được gửi trực tiếp bên dưới",
    },
    en: {
        delivery: "DELIVERY",
        orderHeading: "ORDER",
        order: "Order",
        product: "Product",
        description: "Description",
        content: "Product content",
        time: "Delivered at",
        date: "Date",
        guideSection: "── Guide ──",
        accountsSection: "── Accounts ──",
        partialSuccess: "Partial delivery",
        fullSuccess: "Delivery successful",
        outOfStock: "Out of stock",
        canceledLine: "Order <code>{orderId}</code> has been canceled.",
        refundWalletLine: "Refunded <b>{amount}đ</b> to your wallet.",
        contactRefundLine: "An admin will contact you for a refund.",
        partialDeliveredCount: "delivered {delivered}/{requested}",
        partialRefundNote: "Only <b>{delivered}/{requested}</b> items remained. Refunded <b>{amount}đ</b> to your wallet.",
        partialOnlyNote: "Only <b>{delivered}/{requested}</b> items could be delivered.",
        fileAttachment: "Delivery file",
        contactSuccess: "Order placed successfully",
        contactBody: "An admin will contact you for delivery.\nPlease contact:",
        thanks: "Thank you for your purchase.",
        uploadFallback: "Telegram could not receive the file; your order content is shown below",
    },
    zh: {
        delivery: "发货信息",
        orderHeading: "订单",
        order: "订单",
        product: "商品",
        description: "描述",
        content: "商品内容",
        time: "发货时间",
        date: "日期",
        guideSection: "── 使用说明 ──",
        accountsSection: "── 账号列表 ──",
        partialSuccess: "部分发货",
        fullSuccess: "发货成功",
        outOfStock: "已售罄",
        canceledLine: "订单 <code>{orderId}</code> 已取消。",
        refundWalletLine: "已退款 <b>{amount}đ</b> 至您的钱包。",
        contactRefundLine: "管理员将联系您退款。",
        partialDeliveredCount: "已发 {delivered}/{requested}",
        partialRefundNote: "仅剩 <b>{delivered}/{requested}</b> 件商品，已退款 <b>{amount}đ</b> 至钱包。",
        partialOnlyNote: "仅可发货 <b>{delivered}/{requested}</b> 件商品。",
        fileAttachment: "发货文件",
        contactSuccess: "下单成功",
        contactBody: "管理员将联系您发货。\n请联系：",
        thanks: "感谢您的购买。",
        uploadFallback: "Telegram 无法接收文件，订单内容已直接发送如下",
    },
};

function deliveryCopy(lang = "vi") {
    return DELIVERY_COPY[lang] || DELIVERY_COPY.vi;
}

// ─── Thời gian giao hàng theo múi giờ Hà Nội (UTC+7) ────────────────────────────
// Bắt buộc chỉ định timeZone: VPS chạy Windows và múi giờ hệ thống không đảm bảo là
// Asia/Ho_Chi_Minh — `toLocaleString("vi-VN")` không kèm timeZone sẽ render theo giờ
// máy chủ, khách xem sẽ thấy sai giờ.
const VN_TIME_FMT = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
});

/** "04/08/2026 21:35 (GMT+7)" — dùng cho mọi tin nhắn/file giao hàng. */
function vnDeliveryTime(date = new Date()) {
    let d;
    try { d = new Date(date); } catch { d = new Date(); }
    if (Number.isNaN(d.getTime())) d = new Date();
    // formatToParts thay vì format(): locale vi-VN trả "21:35 04/08/2026" (giờ trước),
    // ta muốn "04/08/2026 21:35" cho thống nhất với phần còn lại của bot.
    const p = {};
    for (const part of VN_TIME_FMT.formatToParts(d)) p[part.type] = part.value;
    return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute} (GMT+7)`;
}

function formatDeliveryModeLabel(mode) {
    switch (mode) {
        case "STOCK_LINES": return "Tự động xuất kho tài khoản";
        case "API_KEY": return "Tự động cấp API Key";
        case "API_KEY_RENEW": return "Gia hạn API Key";
        case "TEXT": return "Nội dung Text";
        case "FILE": return "Gửi File đính kèm";
        case "CONTACT": return "Liên hệ Admin thủ công";
        case "API_CALL": return "Gọi API tự động";
        default: return mode || "Tự động";
    }
}

function formatPaymentMethodName(method, order = {}) {
    const m = String(method || "").toLowerCase();
    if (m === "wallet") return "Ví nội bộ (Số dư ví)";
    if (m === "vietqr") return "Chuyển khoản VietQR (Ngân hàng)";
    if (m === "crypto_trc20") return "USDT (Mạng TRC20)";
    if (m === "crypto_bep20") return "USDT (Mạng BEP20)";
    if (m === "crypto_binance_pay") return "Binance Pay";
    if (m === "cryptopay") return "CryptoPay";
    if (m.startsWith("crypto")) {
        const net = order.cryptoNetwork || m.replace(/^crypto_?/, "").toUpperCase();
        return `Crypto (${net})`;
    }
    if (m === "manual") return "Admin duyệt tay";
    if (m === "referral_points") return "Đổi điểm giới thiệu ⭐ (0đ)";
    return method || "Chưa xác định";
}

export async function buildAdminOrderNotification({ order, product, user = null, result = null, prisma: customPrisma = null }) {
    const db = customPrisma || defaultPrisma;
    const orderId = formatOrderCode(order?.id);
    const createdAt = order?.createdAt ? new Date(order.createdAt) : new Date();
    const timeStr = vnDeliveryTime(createdAt);

    // 1. Fetch thêm hoặc refresh thông tin khách hàng nếu có DB
    let buyer = user;
    if (db) {
        try {
            if (order?.userId) {
                const fresh = await db.user.findUnique({ where: { id: order.userId } });
                if (fresh) buyer = fresh;
            } else if (!buyer && order?.odelegramId) {
                buyer = await db.user.findFirst({ where: { telegramId: String(order.odelegramId) } });
            }
        } catch {}
    }

    const fullName = [buyer?.firstName, buyer?.lastName].filter(Boolean).join(" ");
    const displayName = fullName || buyer?.username || "Khách hàng";
    const usernameStr = buyer?.username ? `@${escapeHtml(buyer.username)}` : "<i>(Không có)</i>";
    const tgId = String(order?.odelegramId || buyer?.telegramId || "N/A");

    const vipLvl = Number(buyer?.vipLevel ?? 0);
    const vipNames = { 0: "Thường", 1: "Bạc", 2: "Vàng", 3: "Kim Cương" };
    const vipName = vipNames[vipLvl] || `VIP ${vipLvl}`;
    const vipStr = vipLvl > 0 ? `👑 VIP ${vipLvl} (${vipName})` : "Thường (VIP 0)";

    const balanceStr = `${Number(buyer?.balance ?? 0).toLocaleString("vi-VN")}đ`;
    const totalSpentStr = `${Number(buyer?.totalSpent ?? 0).toLocaleString("vi-VN")}đ`;

    // 2. Danh mục sản phẩm
    let categoryName = product?.category?.name || "";
    if (!categoryName && product?.categoryId && db) {
        try {
            const cat = await db.category.findUnique({ where: { id: product.categoryId } });
            if (cat?.name) categoryName = cat.name;
        } catch {}
    }

    // 3. Đọc deliveryContent mới nhất từ order nếu có
    let currentContent = order?.deliveryContent;
    if (!currentContent && db && order?.id) {
        try {
            const fresh = await db.order.findUnique({ where: { id: order.id } });
            if (fresh?.deliveryContent) currentContent = fresh.deliveryContent;
        } catch {}
    }

    // Header
    let msg = `${notifIcon("ORDER_NEW_ADMIN")} <b>ĐƠN HÀNG MỚI THÀNH CÔNG</b>\n`
        + `━━━━━━━━━━━━━━━━\n`
        + `${notifIcon("ADMIN_NOTIF_ORDER_ID")} <b>Mã đơn:</b> <code>${orderId}</code>\n`
        + `${notifIcon("ADMIN_NOTIF_TIME")} <b>Thời gian:</b> ${timeStr}\n`
        + `${notifIcon("ADMIN_NOTIF_STATUS")} <b>Trạng thái:</b> 🟢 Đã thanh toán & giao hàng\n\n`;

    // Khách hàng
    msg += `${notifIcon("ADMIN_NOTIF_CUSTOMER")} <b>KHÁCH HÀNG</b>\n`
        + `• <b>Tên:</b> <b>${escapeHtml(displayName)}</b>\n`
        + `• <b>Username:</b> ${usernameStr}\n`
        + `• <b>Telegram ID:</b> <code>${tgId}</code>\n`
        + `• <b>Cấp bậc:</b> ${vipStr}\n`
        + `• <b>Số dư ví:</b> ${balanceStr}\n`
        + `• <b>Tổng chi tiêu:</b> ${totalSpentStr}`;

    if (buyer?.referredBy) {
        msg += `\n• <b>Người giới thiệu:</b> <code>${escapeHtml(buyer.referredBy)}</code>`;
    }

    // Sản phẩm
    const deliveryModeLabel = formatDeliveryModeLabel(product?.deliveryMode);
    msg += `\n\n${notifIcon("ADMIN_NOTIF_PRODUCT")} <b>SẢN PHẨM & SỐ LƯỢNG</b>\n`
        + `• <b>Sản phẩm:</b> <b>${escapeHtml(product?.name || "Sản phẩm")}</b>\n`;
    if (categoryName) {
        msg += `• <b>Danh mục:</b> ${escapeHtml(categoryName)}\n`;
    }
    if (product?.code && product.code !== "__API_KEY__") {
        msg += `• <b>Mã SKU:</b> <code>${escapeHtml(product.code)}</code>\n`;
    }
    msg += `• <b>Số lượng:</b> <b>x${order?.quantity || 1}</b>\n`
        + `• <b>Hình thức:</b> ${escapeHtml(deliveryModeLabel)}`;

    // Chi tiết bàn giao
    msg += `\n\n${notifIcon("ADMIN_NOTIF_DELIVERY")} <b>CHI TIẾT BÀN GIAO</b>\n`;
    const mode = product?.deliveryMode;
    const isRenew = order?.deliveryRef === "API_KEY_RENEW" || Boolean(order?.apikeyRenewKeyId);

    if (mode === "API_KEY" || isRenew) {
        let keyData = null;
        if (currentContent) {
            try { keyData = JSON.parse(currentContent); } catch {}
        }

        if (isRenew || keyData?.addTokens) {
            msg += `• <b>Thao tác:</b> ${notifIcon("ADMIN_NOTIF_OP_RENEW")} Gia hạn API Key\n`;
            const serverName = keyData?.profileName || result?.renewed?.server || order?.apikeyProfile || "";
            if (serverName) msg += `• <b>Server:</b> <b>${escapeHtml(serverName)}</b>\n`;

            const addTokens = Number(keyData?.addTokens ?? order?.apikeyAddTokens ?? 0);
            if (addTokens > 0) msg += `• <b>Nạp thêm:</b> <b>+${formatTokens(addTokens)} token</b> (${addTokens.toLocaleString("en-US")})\n`;

            const newTokens = Number(keyData?.newTokens ?? 0);
            if (newTokens > 0) msg += `• <b>Tổng sau nạp:</b> <b>${formatTokens(newTokens)} token</b>\n`;

            const addDays = Number(keyData?.addDays ?? order?.apikeyAddDays ?? 0);
            if (addDays > 0) msg += `• <b>Hạn cộng thêm:</b> +${addDays} ngày\n`;

            if (keyData?.expiresAt) {
                msg += `• <b>Hạn dùng mới:</b> ${vnDeliveryTime(keyData.expiresAt)}\n`;
            }

            const renewKey = keyData?.key || order?.apikeyRenewKeyId || "";
            if (renewKey) msg += `• <b>Key gia hạn:</b> <code>${escapeHtml(renewKey)}</code>`;
        } else {
            msg += `• <b>Thao tác:</b> ${notifIcon("ADMIN_NOTIF_OP_CREATE")} Cấp API Key mới\n`;
            const serverName = keyData?.profileName || result?.apikey?.server || order?.apikeyProfile || "";
            if (serverName) msg += `• <b>Server:</b> <b>${escapeHtml(serverName)}</b>\n`;

            const tokens = Number(keyData?.quotaTokens ?? order?.apikeyTokens ?? 0);
            if (tokens > 0) {
                msg += `• <b>Hạn mức:</b> <b>${formatTokens(tokens)} token</b> (${tokens.toLocaleString("en-US")})\n`;
            }

            const rpm = Number(keyData?.rpm ?? order?.apikeyRpm ?? 0);
            const tpm = Number(keyData?.tpm ?? order?.apikeyTpm ?? DEFAULT_KEY_TPM);
            if (rpm > 0 || tpm > 0) {
                msg += `• <b>Tốc độ:</b> RPM ${rpm} | TPM ${formatTokens(tpm)}\n`;
            }

            const validDays = keyData?.validDays ?? order?.apikeyValidDays;
            if (validDays !== undefined && validDays !== null) {
                const daysNum = Number(validDays);
                msg += `• <b>Thời hạn:</b> ${daysNum > 0 ? `${daysNum} ngày` : "Không giới hạn (Vĩnh viễn)"}\n`;
            }

            if (keyData?.expiresAt) {
                msg += `• <b>Hạn sử dụng:</b> ${vnDeliveryTime(keyData.expiresAt)}\n`;
            }

            if (keyData?.key) {
                msg += `• <b>API Key:</b> <code>${escapeHtml(keyData.key)}</code>`;
            }
        }
    } else if (mode === "STOCK_LINES") {
        if (db && product?.id) {
            let stockRemaining = null;
            try {
                stockRemaining = await db.stockItem.count({
                    where: { productId: product.id, isSold: false },
                });
            } catch {}

            if (stockRemaining !== null) {
                const alertThreshold = product?.stockAlertAt ?? 5;
                let stockStatus = `🟢 <b>${stockRemaining} cái</b>`;
                if (stockRemaining <= 0) {
                    stockStatus = `🔴 <b>0 cái (HẾT HÀNG - Cần nhập thêm!)</b>`;
                } else if (stockRemaining <= alertThreshold) {
                    stockStatus = `⚠️ <b>${stockRemaining} cái</b> <i>(Sắp hết - Cảnh báo: ≤${alertThreshold})</i>`;
                }
                msg += `• <b>Tồn kho hiện tại:</b> ${stockStatus}\n`;
            }
        }

        if (currentContent) {
            const lines = [];
            const afterAcc = currentContent.split("── Tài khoản ──")[1] || currentContent;
            const itemRegex = /#\d+\r?\n([^\r\n]+)/g;
            let match;
            while ((match = itemRegex.exec(afterAcc)) !== null) {
                lines.push(match[1].trim());
            }

            if (lines.length > 0) {
                if (lines.length <= 4) {
                    msg += `• <b>Tài khoản đã giao (${lines.length}):</b>\n`;
                    lines.forEach((l) => {
                        msg += `  <code>${escapeHtml(l)}</code>\n`;
                    });
                    msg = msg.trimEnd();
                } else {
                    msg += `• <b>Tài khoản đã giao (${lines.length}):</b>\n`;
                    lines.slice(0, 3).forEach((l) => {
                        msg += `  <code>${escapeHtml(l)}</code>\n`;
                    });
                    msg += `  <i>... và ${lines.length - 3} tài khoản khác</i>`;
                }
            } else {
                msg += `• <b>Hàng đã giao:</b> Tự động cấp từ kho`;
            }
        } else {
            msg += `• <b>Hàng đã giao:</b> Tự động cấp từ kho`;
        }
    } else if (mode === "FILE") {
        msg += `• <b>File gửi:</b> <code>${escapeHtml(product?.payload || "File đính kèm")}</code>`;
    } else if (mode === "TEXT") {
        const textPayload = (product?.payload || "").trim();
        const short = textPayload.length > 160 ? textPayload.slice(0, 160) + "…" : textPayload;
        msg += `• <b>Nội dung đã gửi:</b> <code>${escapeHtml(short)}</code>`;
    } else if (mode === "CONTACT") {
        msg += `• ⚠️ <b>CẦN XỬ LÝ TAY:</b> Khách đang đợi admin liên hệ bàn giao thủ công!`;
    } else {
        msg += `• <b>Trạng thái:</b> Đã giao hàng thành công`;
    }

    // Thanh toán
    msg += `\n\n${notifIcon("ADMIN_NOTIF_PAYMENT")} <b>CHI TIẾT THANH TOÁN</b>\n`;
    const qty = order?.quantity || 1;
    const isApiKeyOrder = mode === "API_KEY" || isRenew;
    const unitCurrency = String(order?.displayCurrency || product?.currency || "").trim().toUpperCase();
    const isUnitUsd = isUsdCurrency(unitCurrency) || (!unitCurrency && isApiKeyOrder);

    if (order?.displayUnitPrice != null && Number(order.displayUnitPrice) > 0) {
        const unitVal = Number(order.displayUnitPrice);
        if (isUnitUsd) {
            const vndUnit = !isApiKeyOrder && order?.amount && qty > 0 && !isUsdCurrency(order?.currency || "VND")
                ? Math.round(Number(order.amount) / qty)
                : (!isApiKeyOrder && !isUsdCurrency(product?.currency) && product?.price ? Math.round(Number(product.price)) : 0);
            msg += `• <b>Đơn giá:</b> $${unitVal}${vndUnit > 0 ? ` (${vndUnit.toLocaleString("vi-VN")}đ)` : ""}\n`;
        } else {
            msg += `• <b>Đơn giá:</b> ${Math.round(unitVal).toLocaleString("vi-VN")}đ\n`;
        }
    } else if (product?.price) {
        const prodPrice = Number(product.price);
        if (isUsdCurrency(product?.currency)) {
            msg += `• <b>Đơn giá:</b> $${prodPrice}\n`;
        } else {
            msg += `• <b>Đơn giá:</b> ${Math.round(prodPrice).toLocaleString("vi-VN")}đ\n`;
        }
    }

    const originalAmount = order?.amount
        || (!isUsdCurrency(product?.currency) && product?.price ? product.price * qty : order?.finalAmount);
    if (originalAmount && originalAmount !== order?.finalAmount) {
        msg += `• <b>Tổng tiền gốc:</b> ${Number(originalAmount).toLocaleString("vi-VN")}đ\n`;
    }

    const flashDiscount = Number(order?.flashDiscountAmount || 0);
    if (flashDiscount > 0) {
        msg += `• ${notifIcon("ADMIN_NOTIF_FLASH")} <b>Giảm Flash Sale:</b> -${flashDiscount.toLocaleString("vi-VN")}đ\n`;
    }

    const orderDiscount = Number(order?.discount || 0);
    if (orderDiscount > 0) {
        let couponCode = "";
        if (order?.couponId && db) {
            try {
                const cp = await db.coupon.findUnique({ where: { id: order.couponId } });
                if (cp?.code) couponCode = cp.code;
            } catch {}
        }
        const discountLabel = order?.couponId || couponCode
            ? `Mã giảm giá${couponCode ? ` (<code>${escapeHtml(couponCode)}</code>)` : ""}`
            : (vipLvl > 0 ? "Giảm giá VIP / ưu đãi" : "Giảm giá ưu đãi");
        msg += `• ${notifIcon("ADMIN_NOTIF_COUPON")} <b>${discountLabel}:</b> -${orderDiscount.toLocaleString("vi-VN")}đ\n`;
    }

    const finalVnd = `${Number(order?.finalAmount || 0).toLocaleString("vi-VN")}đ`;
    const finalUsd = order?.displayFinalUsd != null ? ` ($${Number(order.displayFinalUsd).toFixed(2)})` : "";
    msg += `• ${notifIcon("ADMIN_NOTIF_PAID")} <b>Thực thanh toán:</b> <b>${finalVnd}</b>${finalUsd}\n`;

    const methodLabel = formatPaymentMethodName(order?.paymentMethod, order);
    msg += `• ${notifIcon("ADMIN_NOTIF_METHOD")} <b>Phương thức:</b> <b>${escapeHtml(methodLabel)}</b>`;

    if (order?.paymentRef) {
        msg += `\n• ${notifIcon("ADMIN_NOTIF_TXREF")} <b>Mã GD / Nội dung CK:</b> <code>${escapeHtml(order.paymentRef)}</code>`;
    }
    if (order?.cryptoAmount && order?.cryptoToken) {
        msg += `\n• ${notifIcon("ADMIN_NOTIF_CRYPTO")} <b>Chi tiết Crypto:</b> ${order.cryptoAmount} ${escapeHtml(order.cryptoToken)} (${escapeHtml(order.cryptoNetwork || "")})`;
    }

    const buttons = [];
    const row1 = [];
    if (order?.odelegramId) {
        row1.push({
            text: "💬 Chat với khách",
            url: `tg://user?id=${order.odelegramId}`,
        });
    }
    if (buyer?.username) {
        row1.push({
            text: `👤 @${buyer.username}`,
            url: `https://t.me/${buyer.username}`,
        });
    }
    if (row1.length) buttons.push(row1);
    const replyMarkup = buttons.length ? { inline_keyboard: buttons } : undefined;

    return { text: msg, replyMarkup };
}

async function notifyAdmins({ telegram, order, product, user = null, result = null, prisma: customPrisma = null }) {
    const adminIds = getAdminIds();
    if (!adminIds.length) return;
    try {
        const { text, replyMarkup } = await buildAdminOrderNotification({ order, product, user, result, prisma: customPrisma });
        for (const adminId of adminIds) {
            try {
                await telegram.sendMessage(adminId, text, {
                    parse_mode: "HTML",
                    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
                    disable_web_page_preview: true,
                });
            } catch (err) {
                console.error(`[notifyAdmins] fail to ${adminId}:`, err.message);
            }
        }
    } catch (error) {
        console.error(`[notifyAdmins] build message failed for order ${order?.id}:`, error.message);
        const orderId = formatOrderCode(order?.id);
        const fallbackMsg = `${notifIcon("ORDER_NEW_ADMIN")} <b>ĐƠN HÀNG MỚI</b>\n`
            + `${notifIcon("ADMIN_NOTIF_PRODUCT")} ${escapeHtml(product?.name || "Sản phẩm")} x${order?.quantity || 1}\n`
            + `${notifIcon("ADMIN_NOTIF_CUSTOMER")} User: <code>${escapeHtml(String(order?.odelegramId || ""))}</code>\n`
            + `${notifIcon("ADMIN_NOTIF_PAYMENT")} ${(order?.finalAmount ?? 0).toLocaleString()}đ\n`
            + `${notifIcon("ADMIN_NOTIF_ORDER_ID")} <code>${orderId}</code>`;
        for (const adminId of adminIds) {
            try {
                await telegram.sendMessage(adminId, fallbackMsg, { parse_mode: "HTML" });
            } catch {}
        }
    }
}

function splitPlainText(text, maxLength = 3500) {
    const source = String(text || "");
    if (!source) return [];
    const chunks = [];
    let remaining = source;
    while (remaining.length > maxLength) {
        let cut = remaining.lastIndexOf("\n", maxLength);
        if (cut < Math.floor(maxLength * 0.5)) cut = maxLength;
        chunks.push(remaining.slice(0, cut));
        remaining = remaining.slice(cut).replace(/^\n/, "");
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

function buildAccountMessages({ productName, quantity, description, items, headerNote = "", lang = "vi", deliveredAt = null }) {
    const copy = deliveryCopy(lang);
    const header = `${copy.delivery}\n${copy.product}: ${productName} x ${quantity}${headerNote}`
        + `\n${copy.time}: ${vnDeliveryTime(deliveredAt || new Date())}`
        + (description ? `\n\n${copy.description}:\n${description}` : "");
    const messages = splitPlainText(header);

    items.forEach((item, index) => {
        const itemChunks = splitPlainText(`#${index + 1}\n${item.content}`);
        for (const chunk of itemChunks) {
            const lastIndex = messages.length - 1;
            if (lastIndex >= 0 && messages[lastIndex].length + chunk.length + 2 <= 3500) {
                messages[lastIndex] += `\n\n${chunk}`;
            } else {
                messages.push(chunk);
            }
        }
    });
    return messages;
}

async function sendAccountMessages(telegram, chatId, details, replyMarkup = null) {
    const messages = buildAccountMessages(details);
    for (let index = 0; index < messages.length; index++) {
        const isLast = index === messages.length - 1;
        await telegram.sendMessage(chatId, messages[index], {
            ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
    }
}

function sendSupplementalDocument(telegram, chatId, document, options, orderId) {
    telegram.sendDocument(chatId, document, options).catch((error) => {
        console.warn(`[deliver] optional attachment skipped for ${orderId}: ${error.message}`);
    });
}

export function buildOrderChannelMessage({ order, product, user }) {
    const buyerName = user?.username || user?.firstName || "customer";
    const maskedName = maskBuyerName(buyerName);
    const amount = (order.finalAmount ?? 0).toLocaleString("vi-VN");
    return `${iconOf("ORDER_NEW_ADMIN")} <b>ĐƠN ${escapeHtml(product.name)} (tự giao)</b>\n`
        + `${iconOf("ACCOUNT")} Khách: <b>${escapeHtml(maskedName)}</b>\n`
        + `${iconOf("ORDER_QTY")} Số lượng: ${order.quantity}\n`
        + `${iconOf("ORDER_TOTAL")} Tổng: ${amount} VND`;
}

async function notifyOrderChannel({ telegram, order, product, user, buyUrlOverride = null }) {
    if (!(await isOrderChannelNotifyEnabled())) return;
    const channelId = await getOrderNotifyChannel();
    if (!channelId) return;
    try {
        // buyUrlOverride (vd deep link Claude Key) ưu tiên hơn deep link sản phẩm —
        // đơn Claude Key dùng Product ẩn nên không có deep link product hợp lệ.
        const productUrl = buyUrlOverride || await getProductDeepLink(telegram, product.id);
        await telegram.sendMessage(
            channelId,
            buildOrderChannelMessage({ order, product, user }),
            {
                parse_mode: "HTML",
                ...(productUrl ? {
                    reply_markup: {
                        inline_keyboard: [[{ text: `${iconOf("LIST_PRODUCTS")} Mua ${product.name}`.slice(0, 40), url: productUrl }]],
                    },
                } : {}),
            }
        );
    } catch (err) {
        console.error(`[notifyOrderChannel] fail to ${channelId}:`, err.message);
    }
}

function channelButton() {
    const url = getSupportChannelUrlSync();
    if (!url) return null;
    return { inline_keyboard: [[{ text: `${iconOf("JOIN_GROUP")} Vào Channel Khách Hàng`, url }]] };
}

// Lỗi mạng TẠM THỜI tới Telegram (VPS chập chờn) — nên retry thay vì fail cả đơn.
function isTransientSendError(err) {
    if (!err) return false;
    if (err.code === 429) return true;
    const m = String(err.message || err.description || "").toLowerCase();
    return /socket hang up|econnreset|etimedout|timed out|timeout|network|eai_again|enotfound|fetch failed|internal server error|bad gateway|gateway time/.test(m);
}

// Bọc lệnh gửi Telegram với retry backoff cho lỗi mạng tạm thời.
async function sendWithRetry(fn, label = "send", attempts = Number(process.env.TELEGRAM_SEND_RETRY_ATTEMPTS || 6)) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
        try { return await fn(); }
        catch (e) {
            lastErr = e;
            if (i === attempts - 1 || !isTransientSendError(e)) throw e;
            const waitMs = e.code === 429
                ? ((e.parameters?.retry_after || 3) * 1000)
                : Math.min(15000, 1000 * Math.pow(2, i));
            console.warn(`[deliver] ${label} lỗi tạm (${e.message}), thử lại sau ${waitMs}ms (${i + 1}/${attempts})`);
            await new Promise((r) => setTimeout(r, waitMs));
        }
    }
    throw lastErr;
}

// Proxy telegram: các lệnh sendMessage/sendDocument/sendPhoto tự retry khi mạng lỗi.
function wrapTelegramWithRetry(baseTg) {
    const wrapped = new Set(["sendMessage", "sendDocument", "sendPhoto"]);
    return new Proxy(baseTg, {
        get(target, prop, receiver) {
            if (wrapped.has(prop) && typeof target[prop] === "function") {
                return (...args) => {
                    const attempts = prop === "sendDocument"
                        ? Number(process.env.TELEGRAM_DOCUMENT_RETRY_ATTEMPTS || 2)
                        : Number(process.env.TELEGRAM_SEND_RETRY_ATTEMPTS || 6);
                    return sendWithRetry(() => target[prop](...args), prop, attempts);
                };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
        },
    });
}

export async function deliverOrder({
    prisma,
    telegram,
    order,
    silentCustomerFailure = false,
    skipAdminLowBalanceAlert = false,
    busyRetryDelaysMs = undefined,
}) {
    // Allow telegram=null (e.g. API purchases) — wrap to silently skip message sends
    if (!telegram) {
        telegram = { sendMessage: () => Promise.resolve(), sendDocument: () => Promise.resolve(), sendPhoto: () => Promise.resolve() };
    }
    // Bọc retry để lỗi mạng tạm thời (socket hang up/ECONNRESET/429) không làm hỏng cả đơn.
    telegram = wrapTelegramWithRetry(telegram);
    // Atomic gate: chỉ deliver order ở status PAID. Nếu đã CANCELED/CANCELING/DELIVERED → skip.
    // Tránh race khi user cancel ngay lúc bot đang deliver.
    const claimed = await prisma.order.updateMany({
        where: { id: order.id, status: "PAID" },
        data: { status: "DELIVERING" },
    });
    if (claimed.count === 0) {
        const fresh = await prisma.order.findUnique({ where: { id: order.id } });
        console.log(`[deliver] skip ${order.id}, status=${fresh?.status}`);
        return { skipped: true, reason: `status=${fresh?.status}` };
    }

    // product và user độc lập → fetch song song (user chỉ dùng cho lang + notify về sau).
    const [product, user, productTranslations] = await Promise.all([
        prisma.product.findUnique({ where: { id: order.productId } }),
        order.userId
            ? prisma.user.findUnique({ where: { id: order.userId } }).catch(() => null)
            : Promise.resolve(null),
        getProductTranslations({ prisma }).catch(() => ({})),
    ]);
    if (!product) {
        // Rollback nếu product biến mất
        await prisma.order.update({
            where: { id: order.id },
            data: { status: "PAID" },
        }).catch(() => {});
        throw new Error("Product not found");
    }

    const chatId = Number(order.chatId);
    const lang = user?.language || "vi";
    const localizedProduct = localizeProduct(product, lang, productTranslations);

    let result;
    try {
        switch (product.deliveryMode) {
            case "STOCK_LINES":
                result = await deliverStockLines({ prisma, telegram, order, product: localizedProduct, chatId, lang });
                break;
            case "TEXT":
                result = await deliverText({ prisma, telegram, order, product: localizedProduct, chatId, lang });
                break;
            case "FILE":
                result = await deliverFile({ prisma, telegram, order, product: localizedProduct, chatId, lang });
                break;
            case "CONTACT":
                result = await deliverContact({ prisma, telegram, order, product: localizedProduct, chatId, lang, rawProduct: product });
                break;
            case "API_CALL":
                result = await deliverApiCall({
                    prisma,
                    telegram,
                    order,
                    product: localizedProduct,
                    chatId,
                    lang,
                    silentCustomerFailure,
                    skipAdminLowBalanceAlert,
                    busyRetryDelaysMs,
                });
                break;
            case "API_KEY":
                result = await deliverApiKey({ prisma, telegram, order, product, chatId, lang });
                break;
            default:
                throw new Error(`Unknown delivery mode: ${product.deliveryMode}`);
        }
    } catch (err) {
        // Revert DELIVERING → PAID so admin can retry
        const reverted = await prisma.order.updateMany({
            where: { id: order.id, status: "DELIVERING" },
            data: { status: "PAID" },
        }).catch(() => ({ count: 0 }));
        console.error(`[deliver] failed order ${order.id}${reverted.count ? ", reverted to PAID" : ""}:`, err.message);
        throw err;
    }

    // Run post-delivery tasks in parallel — neither blocks the other
    // OUT_OF_STOCK means order was canceled — skip referral/VIP for those
    // `skipped` = không thật sự giao gì trong lượt này (đơn gia hạn đã có lượt xử
    // lý trước, đang chờ admin soát). Broadcast nó là khoe một đơn không tồn tại.
    const delivered = result?.deliveryRef !== "OUT_OF_STOCK" && !result?.skipped;
    const effectivePaidAmount = Number.isFinite(result?.chargedAmount) ? result.chargedAmount : order.finalAmount;
    // Các việc hậu giao hàng chạy song song, không cái nào chặn cái nào — nhưng
    // KHÔNG được thất bại âm thầm: hoa hồng/VIP/thông báo hỏng mà không ai biết thì
    // khách mất hoa hồng, admin không biết có đơn (M4). Log từng cái rớt kèm orderId.
    const postTasks = [
        order.userId && delivered && effectivePaidAmount > 0
            ? ["processReferralCommission", processReferralCommission(order.userId, order.id, effectivePaidAmount, { telegram })]
            : null,
        order.userId && delivered && effectivePaidAmount > 0
            ? ["addSpending", addSpending(order.userId, effectivePaidAmount)]
            : null,
        product.deliveryMode === "STOCK_LINES"
            ? ["checkStock", checkStock({ telegram }, product.id, { notifyUsers: true })]
            : null,
        !result?.skipped
            ? ["notifyOrderChannel", notifyOrderChannel({ telegram, order, product, user })]
            : null,
        !result?.skipped
            ? ["notifyAdmins", notifyAdmins({ telegram, order, product, user, result, prisma })]
            : null,
    ].filter(Boolean);

    const postResults = await Promise.allSettled(postTasks.map(([, promise]) => promise));
    postResults.forEach((outcome, index) => {
        if (outcome.status !== "rejected") return;
        const name = postTasks[index][0];
        const reason = outcome.reason?.message || String(outcome.reason);
        console.error(`[deliver] post-task ${name} failed for order ${order.id}:`, reason);
        sendLog("ERROR", `Hậu giao hàng lỗi: ${name}\nĐơn: ${order.id}\nLỗi: ${reason}`);
    });

    // Thông báo "ĐƠN HÀNG MỚI" tới tất cả user — chạy nền, KHÔNG await để
    // không làm chậm luồng giao hàng cho người mua.
    if (delivered) {
        // product.price là giá NIÊM YẾT của sản phẩm. Với hàng giá cố định thì đúng,
        // nhưng sản phẩm ẩn "API Key" (giá tính theo token, lưu trên đơn) có
        // product.price = 0 → broadcast hiện "$0.00" dù khách trả tiền thật. Khi
        // product.price không dương thì lấy số tiền THẬT của đơn.
        //
        // Đơn mua bằng GIÁ FLASH SALE cũng phải lấy số tiền thật: khoe giá niêm yết
        // cho một đơn khách trả ít hơn là phóng đại giao dịch trước mặt mọi người xem.
        // Chiều ngược lại thì an toàn sẵn — tin này chạy không có ngữ cảnh người dùng
        // nên không bao giờ đọc ra giá ưu đãi của ai, không rò ưu đãi ra người ngoài.
        const isPointRedeem = String(order.paymentMethod || "").toLowerCase() === "referral_points";
        const hasFlash = Number(order.flashDiscountAmount) > 0;
        const hasListPrice = Number(product.price) > 0 && !hasFlash && !isPointRedeem;
        const isOrderUsd = isUsdCurrency(order.displayCurrency || product.currency)
            || (!Number(product.price) && order.displayFinalUsd != null);
        const usesOrderUsd = !hasListPrice && isOrderUsd && order.displayFinalUsd != null;

        // §6 — "🛒 đã mua bằng giá giảm" và "💸 tổng tiền đã giảm", ghi từ SỐ THẬT trên
        // đơn chứ không ước lượng. Chạy nền: một lỗi thống kê không được chặn giao hàng.
        if (hasFlash) {
            recordFlashSalePurchase({ prisma, order })
                .catch((e) => console.error("[flash-sale] recordFlashSalePurchase:", e?.message));
        }

        broadcastNewOrder({ telegram }, {
            productName: product.name,
            productId: product.id,
            quantity: order.quantity,
            price: hasListPrice
                ? product.price
                : (usesOrderUsd ? order.displayFinalUsd : (order.finalAmount ?? order.displayFinalUsd ?? 0)),
            currency: hasListPrice
                ? (product.currency || order.currency || "VND")
                : (usesOrderUsd ? "USD" : (order.currency || "VND")),
            buyerName: user?.username || user?.firstName || "",
            buyerTelegramId: order.odelegramId || order.telegramId || order.chatId,
            buyUrl: null,
            // Đơn API key: token / RPM / số ngày để tin broadcast hiện chi tiết.
            apikey: result?.apikey || null,
            // Đơn gia hạn: tin có tiêu đề + nút riêng, không phải "vừa mua đơn".
            renew: result?.renewed || null,
        }).catch((e) => console.error("[broadcastNewOrder]", e.message));
    }

    return result;
}

async function deliverContact({ prisma, telegram, order, product, chatId, lang = "vi" }) {
    const adminUsername = process.env.ADMIN_TELEGRAM || "admin";
    const orderId = formatOrderCode(order.id);
    const deliveryContent = `Liên hệ admin @${adminUsername} để nhận hàng. Mã đơn: ${orderId}`;

    // Persist nội dung để retry/manual resend dùng lại, nhưng giữ DELIVERING cho
    // tới khi ít nhất khách hoặc một admin thật sự nhận được thông báo.
    await prisma.order.update({
        where: { id: order.id },
        data: { deliveryRef: "CONTACT", deliveryContent },
    });

    const adminIds = getAdminIds();
    const deliveries = [
        ...adminIds.map((adminId) => telegram.sendMessage(
            adminId,
            `${iconOf("ORDER_DELIVERY")} <b>Đơn CONTACT cần xử lý</b>\n\n`
            + `Mã đơn: <code>${escapeHtml(orderId)}</code>\n`
            + `Sản phẩm: ${escapeHtml((arguments[0]?.rawProduct || product).name)}\n`
            + `User: <code>${escapeHtml(String(order.odelegramId))}</code>\n`
            + `Số tiền: ${order.finalAmount.toLocaleString()}đ`,
            { parse_mode: "HTML" }
        )),
        telegram.sendMessage(
            chatId,
            (() => {
                const c = deliveryCopy(lang);
                return `<b>${c.contactSuccess}</b>\n━━━━━━━━━━━━━━━━\n${c.order}: <code>${escapeHtml(orderId)}</code>\n${c.product}: <b>${escapeHtml(product.name)}</b>\n${iconOf("ORDER_TIME")} ${c.time}: <b>${escapeHtml(vnDeliveryTime())}</b>\n\n${c.contactBody} @${escapeHtml(adminUsername)}`;
            })(),
            { parse_mode: "HTML" }
        ),
    ];
    const outcomes = await Promise.allSettled(deliveries);
    outcomes.forEach((outcome, index) => {
        if (outcome.status === "rejected") {
            console.error(`[deliverContact] notify target ${index} fail:`, outcome.reason?.message || outcome.reason);
        }
    });
    if (!outcomes.some((outcome) => outcome.status === "fulfilled")) {
        throw new Error("Không gửi được thông báo CONTACT cho khách hoặc admin");
    }

    await prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
    return { deliveryRef: "CONTACT" };
}

async function deliverStockLines({ prisma, telegram, order, product, chatId, lang = "vi" }) {
    const isPaidUpfront = isPaidUpfrontMethod(order.paymentMethod);
    const orderId = formatOrderCode(order.id);
    const copy = deliveryCopy(lang);

    // Partial or full out-of-stock: deliver what's available, refund the rest
    async function handlePartialOrOutOfStock(claimedItems, requested) {
        const delivered = claimedItems.length;
        const missing = requested - delivered;
        // Phân bổ theo tổng tiền sau giảm giá và dồn phần lẻ vào khoản hoàn để
        // không giữ thừa dù finalAmount không chia hết cho quantity.
        const deliveredCharge = Math.floor(order.finalAmount * delivered / requested);
        const refundAmount = Math.max(0, order.finalAmount - deliveredCharge);

        if (delivered === 0) {
            // Nothing to deliver — full refund + cancel
            if (isPaidUpfront && order.finalAmount > 0) {
                const refundResult = await refund(String(order.odelegramId || order.chatId), order.finalAmount, order.id, `Hoàn tiền hết hàng — đơn #${orderId}`);
                if (!refundResult?.success) throw new Error(refundResult?.error || "Refund failed");
            }
            const canceled = await prisma.order.updateMany({
                where: { id: order.id, status: "DELIVERING" },
                data: { status: "CANCELED", deliveryRef: "OUT_OF_STOCK" },
            });
            if (canceled?.count && order.couponId) {
                await releaseOrderCoupon(order.id).catch(() => {});
            }
            await telegram.sendMessage(chatId,
                isPaidUpfront
                    ? `${iconOf("STATUS_ERROR")} <b>${copy.outOfStock}</b>\n${copy.canceledLine.replace("{orderId}", orderId)}\n${iconOf("STATUS_SUCCESS")} ${copy.refundWalletLine.replace("{amount}", order.finalAmount.toLocaleString())}`
                    : `${iconOf("STATUS_ERROR")} <b>${copy.outOfStock}</b>\n${copy.canceledLine.replace("{orderId}", orderId)}\n${copy.contactRefundLine}`,
                { parse_mode: "HTML" }
            ).catch((error) => console.warn(`[deliver] order ${order.id} canceled/refunded but customer notification failed: ${error.message}`));
            return { deliveryRef: "OUT_OF_STOCK" };
        }

        // Partial delivery — lưu DELIVERED + deliveryContent trước khi hoàn phần thiếu / gửi tin nhắn
        // để tránh đảo ngược đơn về PAID làm cấp thêm kho hoặc mất dữ liệu đã gạch isSold.
        const deliveredAt = new Date();
        const dateStr = vnDeliveryTime(deliveredAt);
        let fileContent = `${copy.orderHeading}: ${orderId}\n`;
        fileContent += `${copy.product}: ${product.name} × ${delivered} (${copy.partialDeliveredCount.replace("{delivered}", delivered).replace("{requested}", requested)})\n`;
        fileContent += `${copy.date}: ${dateStr}\n`;
        if (product.description) fileContent += `\n${copy.guideSection}\n${product.description}\n`;
        fileContent += `\n${copy.accountsSection}\n`;
        claimedItems.forEach((item, i) => { fileContent += `#${i + 1}\n${item.content}\n\n`; });

        const deliveryContent = fileContent;
        await prisma.order.update({
            where: { id: order.id },
            data: { status: "DELIVERED", deliveryRef: `PARTIAL:${claimedItems.map(i => i.id).join(",")}`, deliveryContent },
        });
        invalidateStockCache(product.id);

        if (isPaidUpfront && refundAmount > 0) {
            const refundResult = await refund(String(order.odelegramId || order.chatId), refundAmount, order.id, `Hoàn tiền thiếu hàng ${missing}/${requested} — đơn #${orderId}`);
            if (!refundResult?.success) {
                console.error(`[deliver] partial refund failed for order ${order.id}:`, refundResult?.error);
                sendLog("ERROR", `Hoàn tiền thiếu hàng (${missing}/${requested}) thất bại cho đơn #${orderId} (${order.id}): ${refundResult?.error || "unknown"}`);
            }
        }

        const partialNote = isPaidUpfront && refundAmount > 0
            ? `\n${iconOf("STATUS_WARNING")} ${copy.partialRefundNote.replace("{delivered}", delivered).replace("{requested}", requested).replace("{amount}", refundAmount.toLocaleString())}`
            : `\n${iconOf("STATUS_WARNING")} ${copy.partialOnlyNote.replace("{delivered}", delivered).replace("{requested}", requested)}`;

        let caption = `${iconOf("STATUS_SUCCESS")} <b>${copy.partialSuccess}</b>\n━━━━━━━━━━━━━━━━\n${copy.order}: <code>${orderId}</code>\n${copy.product}: <b>${escapeHtml(product.name)}</b> × ${delivered}\n${iconOf("ORDER_TIME")} ${copy.time}: <b>${escapeHtml(dateStr)}</b>${partialNote}`;
        if (product.description) {
            const rawDesc = String(product.description).slice(0, 180);
            caption += `\n\n${iconOf("DELIVERY_DESC")} ${escapeHtml(rawDesc)}`;
        }

        const kb = channelButton();
        const filename = `ORD${orderId}_PARTIAL.txt`;
        await sendAccountMessages(telegram, chatId, {
            productName: product.name,
            quantity: delivered,
            description: product.description,
            items: claimedItems,
            headerNote: ` (${delivered}/${requested})`,
            lang,
            deliveredAt,
        }, kb).catch((err) => {
            console.warn(`[deliver] partial sendAccountMessages failed for ${order.id}:`, err.message);
        });

        sendSupplementalDocument(
            telegram,
            chatId,
            { source: Buffer.from(fileContent, "utf-8"), filename },
            { caption, parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) },
            order.id
        );
        return { deliveryRef: `PARTIAL:${delivered}/${requested}`, chargedAmount: deliveredCharge };
    }

    // Step 1 & 2: Retry loop chống đụng độ FIFO khi nhiều khách mua cùng lúc.
    // Trước đây chỉ lấy `oldest N` đúng 1 lần: 2 khách mua cùng lúc tranh nhau 1 dòng đầu
    // khiến người thua bị hủy đơn OUT_OF_STOCK dù kho vẫn còn hàng phía sau.
    let items = [];
    const MAX_STOCK_CLAIM_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_STOCK_CLAIM_ATTEMPTS; attempt++) {
        items = await prisma.stockItem.findMany({
            where: { productId: product.id, orderId: order.id },
            orderBy: { createdAt: "asc" },
        });
        const missingQuantity = Math.max(0, order.quantity - items.length);
        if (missingQuantity === 0) break;

        const candidates = await prisma.stockItem.findMany({
            where: { productId: product.id, isSold: false },
            take: missingQuantity,
            orderBy: { createdAt: "asc" },
        });
        if (!candidates.length) break;

        const candidateIds = candidates.map((c) => c.id);
        const claimed = await prisma.stockItem.updateMany({
            where: { id: { in: candidateIds }, isSold: false },
            data: { isSold: true, soldAt: new Date(), orderId: order.id },
        });
        invalidateStockCache(product.id);

        if ((claimed?.count || 0) >= missingQuantity) {
            items = await prisma.stockItem.findMany({
                where: { productId: product.id, orderId: order.id },
                take: order.quantity,
                orderBy: { createdAt: "asc" },
            });
            break;
        }
    }

    if (items.length < order.quantity) {
        return handlePartialOrOutOfStock(items, order.quantity);
    }
    items = items.slice(0, order.quantity);
    const deliveredAt = new Date();
    const dateStr = vnDeliveryTime(deliveredAt);
    let fileContent = "";
    fileContent += `${copy.orderHeading}: ${orderId}\n`;
    fileContent += `${copy.product}: ${product.name} × ${order.quantity}\n`;
    fileContent += `${copy.date}: ${dateStr}\n`;

    if (product.description) {
        fileContent += `\n${copy.guideSection}\n${product.description}\n`;
    }

    fileContent += `\n${copy.accountsSection}\n`;
    items.forEach((item, index) => {
        fileContent += `#${index + 1}\n${item.content}\n\n`;
    });

    const filename = `ORD${orderId}_DELIVERY.txt`;
    const kb = channelButton();

    let caption = `${iconOf("STATUS_SUCCESS")} <b>${copy.fullSuccess}</b>\n━━━━━━━━━━━━━━━━\n` +
        `${copy.order}: <code>${orderId}</code>\n` +
        `${copy.product}: <b>${escapeHtml(product.name)}</b> × ${order.quantity}\n` +
        `${iconOf("ORDER_TIME")} ${copy.time}: <b>${escapeHtml(dateStr)}</b>`;
    if (product.description) {
        const shortDesc = escapeHtml(product.description.slice(0, 300));
        caption += `\n\n${iconOf("DELIVERY_DESC")} ${shortDesc}`;
    }
    // Telegram caption limit is 1024 chars
    if (caption.length > 1020) caption = caption.slice(0, 1020) + "…";

    // Build inline account text for direct display in chat (an toàn, không cắt giữa thẻ HTML)
    await sendAccountMessages(telegram, chatId, {
        productName: product.name,
        quantity: order.quantity,
        description: product.description,
        items,
        lang,
        deliveredAt,
    }, kb);

    await prisma.order.update({
        where: { id: order.id },
        data: {
            status: "DELIVERED",
            deliveryRef: `STOCK:${items.map((item) => item.id).join(",")}`,
            deliveryContent: fileContent,
        },
    });
    invalidateStockCache(product.id);

    sendSupplementalDocument(
        telegram,
        chatId,
        { source: Buffer.from(fileContent, "utf-8"), filename },
        { caption, parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) },
        order.id
    );

    return { deliveryRef: `STOCK:${items.map((item) => item.id).join(",")}` };
}

// ─── Giao API key (GPT2API) ─────────────────────────────────────────────────────
// Order dùng Product ẩn code=__API_KEY__, deliveryMode=API_KEY. Lượng token nằm
// TRÊN CHÍNH order (`order.apikeyTokens`) chứ không phải Setting JSON: bản aiplus cũ
// dùng map trong một Setting document, hai đơn đồng thời ghi đè nhau và đơn mất cấu
// hình sẽ kẹt PAID mãi. Adapter Mongo nhận field lạ nên ghi thẳng vào order được.
//
// Tạo key lỗi: thanh toán bằng ví → hoàn tiền + huỷ đơn (khách không mất gì).
// Nguồn khác (QR/crypto — hiện không mở cho key) → giữ PAID để admin xử lý tay.
async function deliverApiKey({ prisma, telegram, order, chatId, lang = "vi" }) {
    const orderId = formatOrderCode(order.id);

    // Đã giao rồi (retry/poller gọi lại) → gửi lại key đã lưu, KHÔNG tạo key mới.
    const persisted = await prisma.order.findUnique({ where: { id: order.id } }).catch(() => null);
    if (persisted?.deliveryRef === "API_KEY" && persisted.deliveryContent) {
        await sendApiKeyDelivery(telegram, chatId, persisted.deliveryContent, lang);
        await prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } }).catch(() => {});
        let reusedSpec = null;
        try {
            const d = JSON.parse(persisted.deliveryContent);
            reusedSpec = {
                tokens: Number(d.quotaTokens) || 0, rpm: Number(d.rpm) || 0, validDays: Number(d.validDays) || 0,
                // Payload đơn cũ (trước khi tách nhiều server) không có field này →
                // broadcast tự bỏ dòng server, không hiện tên rỗng.
                server: d.profileName || "",
            };
        } catch { /* payload cũ/lỗi → bỏ qua phần spec cho broadcast */ }
        return { deliveryRef: "API_KEY", reused: true, apikey: reusedSpec };
    }

    // Đơn GIA HẠN: sửa key CŨ chứ không cấp key mới. Nhánh này phải nằm SAU cái
    // gate "đã giao rồi" ở trên — PATCH quota_limit là tuyệt đối (đọc-rồi-cộng)
    // nên chạy lại lần hai là cộng thêm lần nữa mà khách chỉ trả tiền một lần.
    const renewKeyId = order.apikeyRenewKeyId ?? persisted?.apikeyRenewKeyId ?? null;
    // Đơn gia hạn ĐÃ giao rồi → gửi lại biên nhận, tuyệt đối không PATCH lần nữa.
    if (renewKeyId && persisted?.deliveryRef === "API_KEY_RENEW") {
        let renewedSpec = null;
        if (persisted.deliveryContent) {
            try {
                const d = JSON.parse(persisted.deliveryContent);
                await telegram.sendMessage(chatId, renewReceiptText(d), { parse_mode: "HTML" }).catch(() => {});
                renewedSpec = {
                    addTokens: Number(d.addTokens) || 0, addDays: Number(d.addDays) || 0,
                    newTokens: Number(d.newTokens) || 0, server: d.profileName || "",
                };
            } catch { /* payload lỗi → thôi, đơn vẫn đã giao */ }
        }
        await prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } }).catch(() => {});
        return { deliveryRef: "API_KEY_RENEW", reused: true, renewed: renewedSpec };
    }
    if (renewKeyId) {
        return deliverApiKeyRenewal({ prisma, telegram, order, chatId, lang, renewKeyId, persisted, orderId });
    }

    const quotaTokens = Number(order.apikeyTokens ?? persisted?.apikeyTokens ?? 0);
    if (!(quotaTokens > 0)) {
        await prisma.order.update({ where: { id: order.id }, data: { status: "PAID" } }).catch(() => {});
        await notifyApiKeyFailure(telegram, chatId, order, orderId, "Đơn thiếu số token (apikeyTokens)");
        throw new Error(`API_KEY order ${order.id} missing apikeyTokens`);
    }

    // "Server" khách chọn ở bước 0. bot.js ghi apikeyProfile cho MỌI đơn mua (kể
    // cả shop một server), nên nhánh cuối chỉ chạm tới đơn tạo TRƯỚC khi có tính
    // năng nhiều server mà vẫn còn trong hạn giao lại 7 ngày — đó cũng là toàn bộ
    // phạm vi của GPT2API_PROFILE_PURCHASE. Lựa chọn của khách luôn thắng: đơn đã
    // trừ tiền theo giá server nào thì phải giao bằng server đó.
    const profileId = order.apikeyProfile
        ?? persisted?.apikeyProfile
        ?? await getSourceProfileId(KEY_SOURCES.PURCHASE).catch(() => null);
    // cfg phải là cấu hình của ĐÚNG profile đó: giá, RPM mặc định, models và cả
    // endpoint đi kèm tin giao key đều có thể khác nhau giữa các server.
    const cfg = await getProfileConfig(profileId).catch(() => ({}));
    const rpm = Number(order.apikeyRpm ?? persisted?.apikeyRpm ?? cfg.rpm ?? 0);
    const tpm = Number(order.apikeyTpm ?? persisted?.apikeyTpm ?? cfg.tpm ?? DEFAULT_KEY_TPM) || DEFAULT_KEY_TPM;
    // Khách chọn số ngày ở bước 3. 0 = KHÔNG hết hạn theo thời gian → buildCreateKeyBody
    // bỏ hẳn expires_in_days. Chỉ lùi về cfg.validDays khi đơn không mang field
    // (đơn cũ tạo trước khi có bước chọn ngày).
    const orderValidDays = order.apikeyValidDays ?? persisted?.apikeyValidDays;
    const validDays = orderValidDays === undefined || orderValidDays === null
        ? Number(cfg.validDays ?? 0)
        : Number(orderValidDays);

    const createClaim = await prisma.order.updateMany({
        where: { id: order.id, status: "DELIVERING", deliveryRef: { in: [null, ""] } },
        data: { deliveryRef: API_KEY_CREATE_WIP_REF },
    });
    if (!createClaim.count) {
        const reason = `apikey_create_ambiguous:${persisted?.deliveryRef || "wip_exists"}`;
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "PAID",
                deliveryRetryBlockedAt: new Date(),
                deliveryError: reason.slice(0, 500),
            },
        }).catch(() => {});
        await notifyApiKeyFailure(
            telegram,
            chatId,
            order,
            orderId,
            "Đơn tạo key đã có cờ WIP; cần kiểm tra provider trước khi chạy lại để tránh cấp hai key",
        ).catch(() => {});
        return { deliveryRef: API_KEY_CREATE_WIP_REF, skipped: true, blocked: true };
    }

    const created = await createApiKey({
        quotaTokens,
        name: `order-${orderId}`,
        rpm: rpm > 0 ? rpm : undefined,
        tpm: tpm > 0 ? tpm : DEFAULT_KEY_TPM,
        validDays: validDays > 0 ? validDays : 0,
        profileId,
        // Đơn NÀY đã trừ tiền rồi. Admin tắt server sau đó chỉ có nghĩa "ngừng
        // bán", không phải "huỷ đơn đã bán" — không có cờ này thì nhánh lỗi bên
        // dưới hoàn tiền + huỷ đơn của khách đã trả tiền (kể cả lượt retry của
        // delivery-recovery, chạy tới 7 ngày sau).
        allowDisabledProfile: true,
    });

    if (!created.ok || !created.key) {
        const code = created.code || "unknown";
        // Truyền CẢ result, không chỉ code: providerMutationPossible:false nghĩa là
        // request tạo key chưa rời process nên hoàn tiền là an toàn tuyệt đối.
        const safeToRefund = isSafeApiKeyCreateFailure(created);
        const paid = isPaidUpfrontMethod(order.paymentMethod);

        if (!safeToRefund) {
            // Timeout/5xx/no-key-response có thể xảy ra sau khi provider đã tạo key.
            // Giữ WIP + chặn recovery để không cấp key thứ hai hoặc hoàn tiền nhầm.
            const reason = `apikey_create_ambiguous:${code}`;
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "PAID",
                    deliveryRetryBlockedAt: new Date(),
                    deliveryError: reason.slice(0, 500),
                },
            }).catch(() => {});
            await notifyApiKeyFailure(
                telegram,
                chatId,
                order,
                orderId,
                `Provider trả kết quả không chắc chắn (${code}); cần soát tay trước khi cấp lại/hoàn tiền`,
            ).catch(() => {});
            return { deliveryRef: API_KEY_CREATE_WIP_REF, skipped: true, blocked: true };
        }

        if (paid && order.finalAmount > 0) {
            const refundResult = await refund(
                String(order.odelegramId || order.chatId),
                order.finalAmount,
                order.id,
                `Hoàn tiền: tạo API key thất bại — đơn #${orderId}`,
            );
            if (!refundResult?.success) {
                await prisma.order.update({
                    where: { id: order.id },
                    data: {
                        status: "PAID",
                        deliveryRetryBlockedAt: new Date(),
                        deliveryError: `apikey_create_refund_failed:${refundResult?.error || code}`.slice(0, 500),
                    },
                }).catch(() => {});
                throw new Error(`API_KEY refund failed order ${order.id}: ${refundResult?.error || code}`);
            }
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "CANCELED",
                    deliveryRef: null,
                    cancelReason: `apikey_fail:${code}`,
                },
            });
            if (order.couponId) {
                await releaseOrderCoupon(order.id).catch(() => {});
            }
            await telegram.sendMessage(
                chatId,
                `${iconOf("STATUS_WARNING")} <b>Không tạo được API key</b>\n━━━━━━━━━━━━━━━━\n`
                + `Mã đơn: <code>${escapeHtml(orderId)}</code>\n`
                + `Nhà cung cấp không cấp được key.\n\n`
                + `${iconOf("STATUS_SUCCESS")} Đã hoàn <b>${(order.finalAmount || 0).toLocaleString("vi-VN")}đ</b> vào ví của bạn.`,
                { parse_mode: "HTML" },
            ).catch(() => {});
        } else {
            await prisma.order.update({
                where: { id: order.id },
                data: { status: "PAID", deliveryRef: null, deliveryError: `apikey_create_fail:${code}`.slice(0, 500) },
            }).catch(() => {});
            await notifyApiKeyFailure(telegram, chatId, order, orderId, created.message || code);
        }
        throw new Error(`API_KEY create fail order ${order.id}: ${code} ${created.message || ""}`);
    }

    // Key đã tồn tại bên provider — chốt payload/order trước, rồi đồng bộ kho key local.
    // expiresAt: provider trả về thì tin nó; không thì suy ra từ số ngày khách chọn
    // (validDays = 0 → null = không hết hạn), để /mykey hiện đúng ngày hết hạn.
    const expiresRaw = created.expiresAt
        || (validDays > 0 ? new Date(Date.now() + validDays * 86_400_000) : null);
    const expiresAt = expiresRaw ? new Date(expiresRaw) : null;
    const expiresIso = expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt.toISOString() : null;

    const payload = JSON.stringify({
        key: created.key,
        quotaTokens,
        rpm,
        tpm: tpm > 0 ? tpm : DEFAULT_KEY_TPM,
        validDays,
        expiresAt: expiresIso,
        models: cfg.models || [],
        profileName: created.profileName || cfg.profileName || "",
        endpoint: cfg.endpoint || "",
        usageUrl: cfg.usageUrl || "",
        docUrl: cfg.docUrl || "",
        priceUsd: order.displayFinalUsd ?? null,
    });

    // Provider đã tạo key: đóng order trước để mọi retry chỉ gửi lại payload,
    // tuyệt đối không gọi create lần hai dù bước đồng bộ IssuedApiKey bị lỗi.
    await prisma.order.update({
        where: { id: order.id },
        data: {
            status: "DELIVERED",
            deliveryRef: "API_KEY",
            deliveryContent: payload,
            deliveryRetryBlockedAt: null,
            deliveryError: null,
        },
    });

    let storeSyncError = null;
    try {
        await saveIssuedKey({
            telegramId: String(order.odelegramId || order.chatId),
            key: created.key,
            quotaTokens,
            rpm,
            tpm: tpm > 0 ? tpm : DEFAULT_KEY_TPM,
            source: KeySource.PURCHASE,
            orderId: order.id,
            priceUsd: order.displayFinalUsd ?? null,
            externalId: created.id,
            expiresAt: expiresIso,
            models: cfg.models || [],
            profileId: created.profileId ?? cfg.profileId ?? null,
            profileName: created.profileName || cfg.profileName || "",
        });
    } catch (error) {
        storeSyncError = error;
        console.error(`[deliverApiKey] provider đã tạo key nhưng saveIssuedKey lỗi order ${order.id}:`, error.message);
        sendLog(
            "ERROR",
            `Tạo key thành công bên provider nhưng chưa lưu IssuedApiKey\nĐơn: ${order.id}\nLỗi: ${error.message}`,
        );
        await prisma.order.update({
            where: { id: order.id },
            data: {
                deliveryRetryBlockedAt: new Date(),
                deliveryError: `apikey_store_sync_failed:${error.message}`.slice(0, 500),
            },
        }).catch(() => {});
    }

    // Key đã tạo ở provider và payload đã chốt trên Order — quyền sở hữu key đã sang tay
    // khách bất kể tin xác nhận có gửi được hay không. KHÔNG rethrow ở đây: nếu để lỗi
    // gửi tin bay lên, caller (bot.js APIKEY_PAY) coi đây là giao hàng thất bại và TỰ
    // ĐỘNG HOÀN TIỀN — khách vừa được hoàn vừa giữ key dùng được, shop mất trắng giá trị
    // key. Gửi tin lỗi thì chỉ báo admin liên hệ gửi lại thủ công.
    try {
        await sendApiKeyDelivery(telegram, chatId, payload, lang);
    } catch (sendErr) {
        console.error(`[deliverApiKey] gửi tin xác nhận thất bại (key đã cấp) — order ${order.id}:`, sendErr.message);
        await notifyApiKeyFailure(telegram, chatId, order, orderId, `Key đã tạo nhưng gửi tin thất bại: ${sendErr.message}`).catch(() => {});
    }
    // Trả spec để broadcast "ĐƠN HÀNG MỚI" hiện token / RPM / số ngày / server.
    return {
        deliveryRef: "API_KEY",
        apikey: {
            tokens: quotaTokens, rpm, tpm: tpm > 0 ? tpm : DEFAULT_KEY_TPM, validDays,
            server: created.profileName || cfg.profileName || "",
        },
    };
}

/** Biên nhận gia hạn. Tách ra để lần gửi đầu và lượt gửi lại dùng chung một text. */
function renewReceiptText({ key, addTokens, addDays, newTokens, expiresAt, newRpm = 0, oldRpm = 0 }) {
    const expText = expiresAt ? new Date(expiresAt).toLocaleDateString("vi-VN") : "không hết hạn";
    return `${iconOf("STATUS_SUCCESS")} <b>Đã gia hạn key</b>\n${"━".repeat(16)}\n`
        + `<code>${escapeHtml(key)}</code>\n\n`
        + (addTokens > 0 ? `${iconOf("APIKEY_QUOTA")} Nạp thêm: <b>+${formatTokens(addTokens)} token</b>\n` : "")
        + (addDays > 0 ? `${iconOf("APIKEY_DAYS")} Gia hạn thêm: <b>+${addDays} ngày</b>\n` : "")
        + (newRpm > 0 ? `${iconOf("APIKEY_RPM")} Nâng RPM: <b>${oldRpm > 0 ? `${oldRpm} → ` : ""}${newRpm}</b>\n` : "")
        + `${iconOf("APIKEY_QUOTA")} Quota hiện tại: <b>${formatTokens(newTokens)} token</b>\n`
        + `${iconOf("APIKEY_EXPIRES")} Hết hạn: <b>${expText}</b>\n\n`
        + `<i>Key giữ nguyên — bạn không phải sửa gì trong ứng dụng.</i>`;
}

/**
 * Giao đơn GIA HẠN: PATCH key cũ thay vì tạo key mới.
 *
 * Thất bại → hoàn tiền + huỷ đơn y như đơn mua mới (refund keyed theo order.id
 * nên idempotent). Thành công → cập nhật lại IssuedApiKey để /mykey hiện số mới
 * và job nhắc hạn thôi coi key này là sắp hết.
 *
 * CHỈ ĐƯỢC CHẠY MỘT LẦN MỖI ĐƠN VÀ MỘT KEY. `quota_limit` bên xpiki là số TUYỆT ĐỐI,
 * ta đọc-rồi-cộng, nên chạy lại lần hai là cộng thêm một lần token nữa mà khách chỉ
 * trả tiền một lần. Ba lớp chặn:
 *   1. `deliveryRef = "API_KEY_RENEW"` + status DELIVERED ghi NGAY sau khi gia hạn
 *      xong → recovery không quét lại (nó chỉ lấy đơn PAID), và gate đầu
 *      `deliverApiKey` gửi lại biên nhận thay vì gọi provider.
 *   2. Cờ WIP claim atomic TRƯỚC khi gọi provider. Nếu process chết trước hoặc
 *      sau PATCH mà chưa kịp chốt kết quả, lượt sau chặn retry + đánh dấu cần
 *      admin đối chiếu; không được tự suy diễn WIP là DELIVERED.
 *   3. `IssuedApiKey.renewWipAt` claim atomic theo key, chặn hai order khác nhau
 *      cùng đọc một quota cũ rồi ghi đè lẫn nhau.
 */
async function deliverApiKeyRenewal({ prisma, telegram, order, chatId, lang, renewKeyId, persisted, orderId }) {
    const addTokens = Math.max(0, Math.floor(Number(order.apikeyAddTokens ?? persisted?.apikeyAddTokens ?? 0)));
    const addDays = Math.max(0, Math.floor(Number(order.apikeyAddDays ?? persisted?.apikeyAddDays ?? 0)));
    const newRpm = Math.max(0, Math.floor(Number(order.apikeyNewRpm ?? persisted?.apikeyNewRpm ?? 0)));

    // Giữ chỗ trước khi đụng tới provider. updateMany có điều kiện = atomic trong
    // Mongo: chỉ lượt đầu tiên thấy deliveryRef rỗng mới đi tiếp.
    // Lỗi DB lúc claim phải nổi lên để outer gate trả DELIVERING về PAID. Nuốt lỗi
    // thành count=0 sẽ biến sự cố DB thành một ca "đã gọi provider" giả.
    const claim = await prisma.order.updateMany({
        where: { id: order.id, deliveryRef: { in: [null, ""] } },
        data: { deliveryRef: RENEW_WIP_REF },
    });
    if (!claim?.count) {
        // WIP chỉ chứng minh lượt trước ĐÃ BẮT ĐẦU xử lý, không chứng minh PATCH đã
        // tới provider. Có thể process chết ngay sau lúc ghi WIP nhưng TRƯỚC request.
        // Vì vậy tuyệt đối không được đóng DELIVERED giả. Cũng không tự retry/hoàn
        // tiền vì trường hợp ngược lại (PATCH đã tới nhưng chưa kịp lưu DB) sẽ cộng
        // quota lần hai hoặc khiến khách vừa giữ quota vừa nhận lại tiền.
        const reason = "apikey_renew_ambiguous:wip_exists";
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "PAID",
                deliveryRetryBlockedAt: new Date(),
                deliveryError: reason,
            },
        }).catch(() => {});
        await notifyApiKeyFailure(
            telegram, chatId, order, orderId,
            "Đơn gia hạn có cờ WIP — chưa thể biết PATCH đã tới provider hay chưa; cần soát tay, KHÔNG tự chạy lại",
        ).catch(() => {});
        return { deliveryRef: RENEW_WIP_REF, skipped: true, blocked: true };
    }

    const row = await prisma.issuedApiKey.findUnique({ where: { id: String(renewKeyId) } }).catch(() => null);
    // Khoá theo CHÍNH key, không chỉ theo order. Hai order khác nhau cùng gia hạn
    // một key đều đọc quota_limit tuyệt đối rồi PATCH lại; nếu không serialize ở đây,
    // lượt sau có thể ghi đè lượt trước và khách đã trả tiền nhưng mất quota.
    // `renewWipAt` cũng được Seller API dùng cho cùng mục đích — dùng chung cờ để
    // seller và bot không thể cùng sửa một key. Giữ mốc Date để chỉ owner hiện tại
    // mới được nhả cờ, tránh xoá khoá của lượt khác sau một race.
    let keyRenewWipAt = null;
    const claimKeyRenew = async () => {
        if (!row?.id) return false;
        const at = new Date();
        const claimed = await prisma.issuedApiKey.updateMany({
            where: { id: row.id, renewWipAt: null },
            data: { renewWipAt: at },
        });
        if (!claimed?.count) return false;
        keyRenewWipAt = at;
        return true;
    };
    const releaseKeyRenew = async () => {
        if (!keyRenewWipAt || !row?.id) return true;
        const at = keyRenewWipAt;
        try {
            const released = await prisma.issuedApiKey.updateMany({
                where: { id: row.id, renewWipAt: at },
                data: { renewWipAt: null },
            });
            if (released?.count) keyRenewWipAt = null;
            return Boolean(released?.count);
        } catch (error) {
            console.error(`[renewApiKey] không nhả được khoá key ${row.id}:`, error.message);
            sendLog("ERROR", `Không nhả được khoá gia hạn key ${row.id}\nLỗi: ${error.message}`);
            return false;
        }
    };

    const fail = async (reason, { providerMutationPossible = true } = {}) => {
        // Chỉ hoàn tiền khi CHẮC CHẮN chưa đụng gì tới key bên provider VÀ lỗi
        // không phải lỗi tạm thời (vd: 42900 / network khi preflight GET chưa PATCH).
        const refundable = isSafeRefundRenewCode(reason);
        // Nếu chắc chắn CHƯA gửi PATCH (providerMutationPossible === false) và là
        // lỗi tạm (như 42900 rate limit khi GET key trước PATCH), nhả cả khoá key lẫn
        // cờ WIP của đơn để recovery hoặc admin giao lại chạy tiếp mà KHÔNG hoàn tiền
        // oan và KHÔNG treo WIP giả.
        const retryablePrePatch = providerMutationPossible === false && !refundable;
        // Các lỗi chắc chắn xảy ra trước PATCH (key không tồn tại, key vô hạn,
        // lượt khác đang giữ khoá) phải nhả khoá trước khi hoàn tiền. Lỗi network /
        // provider sau khi request đã bay đi giữ khoá để admin đối soát.
        if (refundable || retryablePrePatch) await releaseKeyRenew();
        // Cùng danh sách với đường mua key: gia hạn hiện chỉ trừ ví, nhưng gác bằng
        // đúng một chuỗi "wallet" thì ngày thêm QR/USDT cho gia hạn sẽ âm thầm bỏ
        // qua bước hoàn tiền — lỗi kiểu đó không ai phát hiện cho tới khi khách kêu.
        if (refundable && isPaidUpfrontMethod(order.paymentMethod) && order.finalAmount > 0) {
            const refundResult = await refund(
                String(order.odelegramId || order.chatId), order.finalAmount, order.id,
                `Hoàn tiền: gia hạn API key thất bại — đơn #${orderId}`,
            );
            if (!refundResult?.success) {
                const refundError = refundResult?.error || "unknown";
                await prisma.order.update({
                    where: { id: order.id },
                    data: {
                        status: "PAID",
                        deliveryRetryBlockedAt: new Date(),
                        deliveryError: `apikey_renew_refund_failed:${refundError}`.slice(0, 500),
                    },
                }).catch(() => {});
                await notifyApiKeyFailure(
                    telegram,
                    chatId,
                    order,
                    orderId,
                    `Lỗi đã xác định trước khi PATCH nhưng hoàn ví thất bại: ${refundError}`,
                ).catch(() => {});
                throw new Error(`API_KEY renew refund failed order ${order.id}: ${refundError}`);
            }
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "CANCELED",
                    deliveryRef: null,
                    deliveryRetryBlockedAt: null,
                    deliveryError: null,
                    cancelReason: `apikey_renew_fail:${reason}`,
                },
            });
            if (order.couponId) {
                await releaseOrderCoupon(order.id).catch(() => {});
            }
            await telegram.sendMessage(
                chatId,
                `${iconOf("STATUS_WARNING")} <b>Không gia hạn được key</b>\n${"━".repeat(16)}\n`
                + `Mã đơn: <code>${escapeHtml(orderId)}</code>\n`
                + `Nhà cung cấp tạm thời không nhận lệnh gia hạn.\n\n`
                + `${iconOf("STATUS_SUCCESS")} Đã hoàn <b>${(order.finalAmount || 0).toLocaleString("vi-VN")}đ</b> vào ví của bạn.`,
                { parse_mode: "HTML" },
            ).catch(() => {});
        } else if (retryablePrePatch) {
            await prisma.order.updateMany({
                where: { id: order.id, deliveryRef: RENEW_WIP_REF },
                data: {
                    status: "PAID",
                    deliveryRef: null,
                    deliveryRetryBlockedAt: null,
                    deliveryError: `apikey_renew_retryable:${reason}`.slice(0, 500),
                },
            }).catch(() => {});
            await notifyApiKeyFailure(
                telegram,
                chatId,
                order,
                orderId,
                `Gia hạn tạm lỗi trước khi gửi PATCH (${reason}) — đã nhả khoá để tự thử lại`,
            ).catch(() => {});
        } else {
            // Không hoàn tự động → cũng đừng để recovery quay lại PATCH lần nữa.
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "PAID",
                    deliveryRetryBlockedAt: new Date(),
                    deliveryError: `apikey_renew_fail:${reason}`.slice(0, 500),
                },
            }).catch(() => {});
            await notifyApiKeyFailure(telegram, chatId, order, orderId, `Gia hạn lỗi: ${reason}`).catch(() => {});
        }
        throw new Error(`API_KEY renew fail order ${order.id}: ${reason}`);
    };

    if (!row || !row.externalId) return fail("key_not_found");
    if (!(await claimKeyRenew())) return fail("renew_in_progress");

    const res = await renewApiKey({
        externalId: row.externalId, addTokens, addDays, newRpm, profileId: row.profileId ?? null,
    });
    if (!res.ok) return fail(res.code || "unknown", { providerMutationPossible: res.providerMutationPossible });

    const cfg = await getProfileConfig(row.profileId ?? null).catch(() => ({}));
    const newTokens = toDisplayTokens(res.after.quotaLimit, cfg.quotaRefPrice ?? 0);
    let storeSyncError = null;
    try {
        await prisma.issuedApiKey.update({
            where: { id: row.id },
            data: {
                quotaTokens: newTokens > 0 ? newTokens : row.quotaTokens,
                // RPM provider đang giữ SAU gia hạn (đã đọc lại để xác nhận) — không phải số xin.
                rpm: res.after.rpm > 0 ? res.after.rpm : row.rpm,
                expiresAt: res.after.expiresAt ? new Date(res.after.expiresAt) : row.expiresAt,
                renewCount: (Number(row.renewCount) || 0) + 1,
                lastRenewAt: new Date(),
                // Key vừa khoẻ lại → mở lại chuỗi nhắc, để lần sau sắp hết vẫn được báo.
                notifyStage: 0,
                notifyAt: null,
            },
        });
    } catch (e) {
        // Provider đã đổi key nên KHÔNG được ném lỗi để recovery PATCH lần nữa.
        // Vẫn đóng đơn với biên nhận thật, nhưng lưu cờ reconciliation rõ ràng để
        // admin biết dữ liệu IssuedApiKey (quota/expiry/notifyStage) đang có thể cũ.
        storeSyncError = e;
        console.error(`[renewApiKey] provider đã gia hạn nhưng đồng bộ IssuedApiKey lỗi order ${order.id}:`, e.message);
        sendLog(
            "ERROR",
            `Gia hạn key đã thành công bên provider nhưng DB chưa đồng bộ\nĐơn: ${order.id}\nKey: ${row.id}\nLỗi: ${e.message}`,
        );
    }

    // Số liệu provider vừa đổi → ném bản cache đi. Không có dòng này thì khách
    // bấm "API key của tôi" ngay sau khi trả tiền vẫn thấy key gạch ngang, "đã
    // dùng 100%", nhãn "đã hết" (cache sống 60s) — đọc y như gia hạn thất bại,
    // và nếu họ đang lọc "Còn dùng" thì key biến mất hẳn khỏi danh sách.
    invalidateKeyStatusCache();

    // ĐÓNG ĐƠN NGAY sau khi provider đã nhận, TRƯỚC khi gửi tin. Gửi tin lỗi thì
    // chỉ mất cái biên nhận; để đơn còn PAID/DELIVERING thì recovery sẽ gia hạn lại.
    const payload = JSON.stringify({
        key: row.key, addTokens, addDays, newTokens,
        newRpm: res.after.rpm > 0 && newRpm > 0 ? res.after.rpm : 0,
        expiresAt: res.after.expiresAt || null,
        profileName: res.profileName || cfg.profileName || "",
        priceUsd: order.displayFinalUsd ?? null,
    });
    await prisma.order.update({
        where: { id: order.id },
        data: {
            status: "DELIVERED",
            deliveryRef: "API_KEY_RENEW",
            deliveryContent: payload,
            // DELIVERED là đúng vì provider đã áp dụng. Hai field này chỉ đánh dấu
            // phần dữ liệu local cần reconcile, không cho recovery gọi provider lại.
            deliveryRetryBlockedAt: storeSyncError ? new Date() : null,
            deliveryError: storeSyncError
                ? `apikey_renew_store_sync_failed:${storeSyncError.message}`.slice(0, 500)
                : null,
        },
    });

    // Chỉ nhả khoá sau khi cả provider và Order đã được chốt. Nếu local sync
    // thất bại thì giữ khoá để admin đối soát quota/expiry trước khi cho lượt mới;
    // nhả sớm sẽ cho phép một order khác đọc số local cũ và PATCH ghi đè provider.
    if (!storeSyncError) await releaseKeyRenew();

    await telegram.sendMessage(
        chatId,
        renewReceiptText({
            key: row.key, addTokens, addDays, newTokens, expiresAt: res.after.expiresAt,
            newRpm: newRpm > 0 ? res.after.rpm : 0, oldRpm: res.before?.rpm,
        }),
        { parse_mode: "HTML" },
    ).catch((e) => console.error(`[renewApiKey] báo khách lỗi (đã gia hạn xong) order ${order.id}:`, e.message));

    return {
        deliveryRef: "API_KEY_RENEW",
        // Cho broadcast "VỪA GIA HẠN KEY" — khách cũ quay lại nạp thêm là bằng
        // chứng xã hội mạnh hơn hẳn một đơn mua mới.
        renewed: {
            addTokens, addDays, newTokens, newRpm,
            server: res.profileName || cfg.profileName || "",
        },
    };
}

async function sendApiKeyDelivery(telegram, chatId, payload, lang = "vi") {
    let d = {};
    try { d = JSON.parse(payload); } catch { /* payload cũ/lỗi → vẫn gửi phần đọc được */ }

    const text = apiKeyMessage({
        key: d.key || "",
        quotaTokens: d.quotaTokens || 0,
        rpm: d.rpm || 0,
        tpm: d.tpm || 0,
        expiresAt: d.expiresAt || null,
        models: d.models || [],
        endpoint: d.endpoint || "",
        usageUrl: d.usageUrl || "",
        kind: "buy",
        priceUsd: d.priceUsd ?? null,
        lang,
        icon: iconOf,
    });

    await telegram.sendMessage(chatId, text, {
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...buildApiKeyDeliveredKeyboard({ lang, docUrl: d.docUrl || "" }),
    }).catch((e) => {
        console.error("[sendApiKeyDelivery] gửi tin thất bại:", e.message);
        throw e;
    });
}

async function notifyApiKeyFailure(telegram, chatId, order, orderId, reason) {
    await telegram.sendMessage(
        chatId,
        `${iconOf("STATUS_WARNING")} <b>Đơn API key cần admin xử lý</b>\n━━━━━━━━━━━━━━━━\n`
        + `Mã đơn: <code>${escapeHtml(orderId)}</code>\n`
        + `Chúng tôi đã nhận thanh toán nhưng chưa cấp được key. Admin sẽ xử lý sớm.`,
        { parse_mode: "HTML" },
    ).catch(() => {});

    for (const adminId of getAdminIds()) {
        await telegram.sendMessage(
            adminId,
            `${iconOf("STATUS_ERROR")} <b>API_KEY giao lỗi — cần xử lý tay</b>\n\n`
            + `Đơn: <code>${escapeHtml(orderId)}</code>\n`
            + `Khách: <code>${escapeHtml(String(order.odelegramId || ""))}</code>\n`
            + `Số tiền: ${(order.finalAmount || 0).toLocaleString("vi-VN")}đ\n`
            + `Token: ${Number(order.apikeyTokens || 0).toLocaleString("en-US")}\n`
            + `Lý do: ${escapeHtml(String(reason))}`,
            { parse_mode: "HTML" },
        ).catch(() => {});
    }
}

async function deliverText({ prisma, telegram, order, product, chatId, lang = "vi" }) {
    const copy = deliveryCopy(lang);
    let text;
    try {
        const parsed = JSON.parse(product.payload || "{}");
        text = parsed.text || product.payload;
    } catch {
        text = product.payload || "Đã thanh toán thành công.";
    }

    await prisma.order.update({
        where: { id: order.id },
        data: {
            deliveryRef: "TEXT",
            deliveryContent: text,
        },
    });

    const orderId = formatOrderCode(order.id);
    const kb = channelButton();

    const header = `<b>${copy.delivery}</b>\n━━━━━━━━━━━━━━━━\n` +
        `${copy.order}: <code>${orderId}</code>\n` +
        `${copy.product}: <b>${escapeHtml(product.name)}</b>\n` +
        `${iconOf("ORDER_TIME")} ${copy.time}: <b>${escapeHtml(vnDeliveryTime())}</b>\n\n` +
        (product.description ? `${escapeHtml(product.description)}\n\n` : "");

    const fullMsg = header +
        `<b>${copy.content}</b>\n<code>${escapeHtml(text)}</code>\n\n` +
        copy.thanks;

    // Telegram giới hạn 4096 ký tự. Nếu nội dung quá lớn → gửi kèm file để tránh
    // lỗi "can't parse entities" do cắt giữa thẻ <code>.
    if (fullMsg.length > 4000) {
        const chunks = splitPlainText(text);
        await telegram.sendMessage(chatId, header, { parse_mode: "HTML" });
        for (let index = 0; index < chunks.length; index++) {
            await telegram.sendMessage(chatId, chunks[index], {
                ...(index === chunks.length - 1 && kb ? { reply_markup: kb } : {}),
            });
        }
        sendSupplementalDocument(
            telegram,
            chatId,
            { source: Buffer.from(text, "utf-8"), filename: `ORD${orderId}.txt` },
            { caption: `Order ${orderId}` },
            order.id
        );
        await prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
        return { deliveryRef: "TEXT" };
    }

    await telegram.sendMessage(chatId, fullMsg, { parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) });
    await prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });

    return { deliveryRef: "TEXT" };
}

export function resolveSafeDeliveryFilePath(rawPath) {
    const allowedRoots = [
        path.resolve(process.cwd(), "files"),
        path.resolve(process.cwd(), "public", "uploads"),
    ];
    const resolved = path.resolve(process.cwd(), String(rawPath || ""));
    const isInside = allowedRoots.some(
        (root) => resolved === root || resolved.startsWith(root + path.sep),
    );
    if (!isInside) {
        throw new Error("FILE delivery path must reside inside files/ or public/uploads/");
    }
    return resolved;
}

async function deliverFile({ prisma, telegram, order, product, chatId, lang = "vi" }) {
    const copy = deliveryCopy(lang);
    const filePath = product.payload;
    if (!filePath) throw new Error("FILE mode requires payload");

    const absolutePath = resolveSafeDeliveryFilePath(filePath);
    await fs.access(absolutePath);

    const buffer = await fs.readFile(absolutePath);
    const filename = path.basename(absolutePath);

    const orderId = formatOrderCode(order.id);
    const kb = channelButton();
    const timeLine = `${iconOf("ORDER_TIME")} ${copy.time}: <b>${escapeHtml(vnDeliveryTime())}</b>`;

    if (product.description) {
        await telegram.sendMessage(
            chatId,
            `<b>${copy.fullSuccess}</b>\n━━━━━━━━━━━━━━━━\n` +
            `${copy.order}: <code>${orderId}</code>\n` +
            `${copy.product}: <b>${escapeHtml(product.name)}</b> x${order.quantity}\n` +
            `${timeLine}\n\n` +
            `${iconOf("DELIVERY_DESC")} <b>${copy.description}:</b>\n${escapeHtml(product.description)}`,
            { parse_mode: "HTML" }
        );
    }

    let deliveryRef = `FILE:${filePath}`;
    try {
        await telegram.sendDocument(
            chatId,
            { source: buffer, filename },
            {
                caption: product.description
                    ? `${iconOf("DELIVERY_FILE")} ${copy.fileAttachment} — ${copy.order}: <code>${orderId}</code>`
                    : `<b>${copy.fullSuccess}</b>\n━━━━━━━━━━━━━━━━\n` +
                      `${copy.order}: <code>${orderId}</code>\n` +
                      `${copy.product}: <b>${escapeHtml(product.name)}</b> x${order.quantity}\n` +
                      `${timeLine}`,
                parse_mode: "HTML",
                ...(kb ? { reply_markup: kb } : {}),
            }
        );
    } catch (error) {
        const textExtensions = new Set([".txt", ".csv", ".json", ".log", ".md", ".xml", ".html", ".ini", ".env"]);
        const extension = path.extname(filename).toLowerCase();
        if (!textExtensions.has(extension) || buffer.length > 200_000) throw error;

        const chunks = splitPlainText(buffer.toString("utf-8"));
        await telegram.sendMessage(chatId, `${copy.uploadFallback}. ${copy.order} ${orderId}:`);
        for (let index = 0; index < chunks.length; index++) {
            await telegram.sendMessage(chatId, chunks[index], {
                ...(index === chunks.length - 1 && kb ? { reply_markup: kb } : {}),
            });
        }
        deliveryRef = `FILE_TEXT_FALLBACK:${filePath}`;
    }

    await prisma.order.update({
        where: { id: order.id },
        data: { status: "DELIVERED", deliveryRef },
    });

    return { deliveryRef };
}

const DEFAULT_API_CALL_BUSY_RETRY_DELAYS_MS = [2500, 5000, 10000];
const providerPurchaseQueues = new Map();

function buildProviderPurchaseQueueKey(cfg) {
    if (!cfg?.baseUrl) return "";
    return createHash("sha256")
        .update([
            cfg.baseUrl || "",
            cfg.apiFormat || "",
            cfg.authMode || "",
            cfg.apiKey || "",
        ].join("\0"))
        .digest("hex");
}

function resolveBusyRetryDelaysMs(override) {
    if (Array.isArray(override)) {
        return override
            .map((ms) => Number(ms))
            .filter((ms) => Number.isFinite(ms) && ms >= 0);
    }
    if (process.env.API_CALL_BUSY_RETRY_DELAYS_MS !== undefined) {
        return String(process.env.API_CALL_BUSY_RETRY_DELAYS_MS)
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
            .map((part) => Number(part))
            .filter((ms) => Number.isFinite(ms) && ms >= 0);
    }
    return DEFAULT_API_CALL_BUSY_RETRY_DELAYS_MS;
}

async function withProviderPurchaseLock(providerKey, fn) {
    if (!providerKey) return fn();
    const previous = providerPurchaseQueues.get(providerKey) || Promise.resolve();
    const tail = previous.catch(() => {}).then(fn);
    providerPurchaseQueues.set(providerKey, tail);
    try {
        return await tail;
    } finally {
        if (providerPurchaseQueues.get(providerKey) === tail) {
            providerPurchaseQueues.delete(providerKey);
        }
    }
}

async function deliverApiCall({
    prisma,
    telegram,
    order,
    product,
    chatId,
    lang = "vi",
    silentCustomerFailure = false,
    skipAdminLowBalanceAlert = false,
    busyRetryDelaysMs = undefined,
}) {
    const copy = deliveryCopy(lang);
    const orderId = formatOrderCode(order.id);
    let config = {};
    try { config = JSON.parse(product.payload || "{}"); } catch {}
    const { baseUrl = "", purchaseEndpoint = "", apiKey = "", authMode = "bearer", customHeaders = "", providerProductId, listEndpoint = "", idField = "", stockField = "" } = config;

    const kb = channelButton();
    const apiHeader = `<b>${copy.delivery}</b>\n━━━━━━━━━━━━━━━━\n` +
        `${copy.order}: <code>${orderId}</code>\n` +
        `${copy.product}: <b>${escapeHtml(product.name)}</b>\n` +
        `${iconOf("ORDER_TIME")} ${copy.time}: <b>${escapeHtml(vnDeliveryTime())}</b>\n\n` +
        (product.description ? `${iconOf("DELIVERY_DESC")} ${copy.description}: ${escapeHtml(product.description)}\n\n` : "");
    const sendApiContent = async (content) => {
        const value = String(content);
        const fullMessage = apiHeader +
            `<b>${copy.content}:</b>\n<code>${escapeHtml(value)}</code>\n\n` +
            copy.thanks;

        if (fullMessage.length <= 4000) {
            await telegram.sendMessage(chatId, fullMessage, { parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) });
            return;
        }

        await telegram.sendMessage(chatId, apiHeader, { parse_mode: "HTML" });
        const chunks = splitPlainText(value);
        for (let index = 0; index < chunks.length; index++) {
            await telegram.sendMessage(chatId, chunks[index], {
                ...(index === chunks.length - 1 && kb ? { reply_markup: kb } : {}),
            });
        }
        sendSupplementalDocument(
            telegram,
            chatId,
            { source: Buffer.from(value, "utf-8"), filename: `ORD${orderId}.txt` },
            { caption: `Order ${orderId}` },
            order.id
        );
    };

    const persistedOrder = await prisma.order.findUnique({ where: { id: order.id } }).catch(() => null);
    if (persistedOrder?.deliveryRef === "API_CALL" && persistedOrder.deliveryContent) {
        await sendApiContent(persistedOrder.deliveryContent);
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "DELIVERED",
                deliveryRetryBlockedAt: null,
                deliveryError: null,
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
            },
        });
        return { deliveryRef: "API_CALL", reused: true };
    }
    if (persistedOrder?.deliveryRef === API_CALL_WIP_REF) {
        await prisma.order.update({
            where: { id: order.id },
            data: {
                status: "PAID",
                deliveryRetryBlockedAt: persistedOrder.deliveryRetryBlockedAt || new Date(),
                deliveryError: persistedOrder.deliveryError || "api_call_ambiguous:wip_exists",
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
            },
        }).catch(() => {});
        return { deliveryRef: API_CALL_WIP_REF, skipped: true, blocked: true };
    }

    const normalizedCfg = parseApiCallConfig(config) || {};
    const providerQueueKey = buildProviderPurchaseQueueKey(normalizedCfg);
    const retryDelays = resolveBusyRetryDelaysMs(busyRetryDelaysMs);
    const baseApiCallAttempt = Math.max(
        0,
        Math.floor(Number(persistedOrder?.apiCallAttempt ?? order?.apiCallAttempt) || 0),
    );
    let attemptsExecuted = 0;
    let foundProduct = null;

    try {
        const {
            baseUrl = "",
            purchaseEndpoint = "",
            listEndpoint = "",
            idField = "",
            stockField = "",
            providerProductId,
            providerProductCode = "",
        } = config;
        const effectiveStockField = stockField || normalizedCfg.stockField || "";
        const needsListLookup = Boolean(listEndpoint && (effectiveStockField || (purchaseEndpoint.includes("/api/v1/orders") && !providerProductCode)));

        const lockOutcome = await withProviderPurchaseLock(providerQueueKey, async () => {
            // Kiểm tra tồn kho thực tế từ API provider (hoặc lấy product_code TeleShop) trước khi mua
            if (needsListLookup && (providerProductId || providerProductCode)) {
                const listUrl = appendProviderQueryAuth(`${String(baseUrl).replace(/\/$/, "")}${listEndpoint}`, config);
                const listHeaders = buildProviderHeaders({ ...config, includeJsonContentType: false });
                const listData = await httpGet(listUrl, listHeaders).catch(() => null);
                if (listData) {
                    const arr = extractProviderProductList(listData);
                    foundProduct = findMatchingProviderProduct(arr, { providerProductId, providerProductCode, idField });
                    const stockCheck = evaluateProviderStock(foundProduct, { quantity: order.quantity, stockField: effectiveStockField });
                    if (stockCheck.outOfStock) {
                        invalidateApiCallStockCache(config);
                        const refundable = isPaidUpfrontMethod(order.paymentMethod) && order.finalAmount > 0;
                        if (refundable) {
                            const refundResult = await refund(
                                String(order.odelegramId || order.chatId),
                                order.finalAmount,
                                order.id,
                                `Hoàn tiền hết hàng — đơn #${orderId}`,
                            );
                            if (!refundResult?.success) throw new Error(refundResult?.error || "Refund failed");
                        }
                        await prisma.order.update({
                            where: { id: order.id },
                            data: {
                                status: "CANCELED",
                                deliveryRef: "OUT_OF_STOCK",
                                deliveryRetryBlockedAt: null,
                                deliveryError: null,
                                deliveryWaitReason: null,
                                providerBalanceAtFailure: null,
                            },
                        });
                        if (order.couponId) {
                            await releaseOrderCoupon(order.id).catch(() => {});
                        }
                        await telegram.sendMessage(chatId,
                            `${iconOf("OUT_OF_STOCK_SAD")} <b>Hết hàng</b>\n\nSản phẩm <b>${escapeHtml(product.name)}</b> hiện đã hết hàng tại nhà cung cấp.\n\n` +
                            (refundable
                                ? `${iconOf("STATUS_SUCCESS")} Đã hoàn <b>${order.finalAmount.toLocaleString()}đ</b> vào ví của bạn.`
                                : `Vui lòng liên hệ admin để được hoàn tiền.`),
                            { parse_mode: "HTML" }
                        ).catch(() => {});
                        sendLog("ERROR", `API_CALL hết hàng tại nhà cung cấp\nSản phẩm: ${product.name}\nĐơn #${orderId} đã hoàn tiền cho khách`);
                        return { deliveryRef: "OUT_OF_STOCK" };
                    }
                }
            }

            const currencyCandidates = resolveProviderPurchaseCurrencies({
                config: normalizedCfg,
                foundProduct,
            });
            let currencyIdx = 0;
            let busyAttemptsForCurrency = 0;
            let content = null;
            let asyncMeta = null;
            const effectiveOrder = persistedOrder || order;
            for (let attempt = 0; ; attempt += 1) {
                attemptsExecuted = attempt + 1;
                const activeCurrency = currencyCandidates[currencyIdx];
                const purchaseReq = buildProviderPurchaseRequest({
                    config,
                    order: effectiveOrder,
                    orderCode: orderId,
                    foundProduct,
                    attempt: baseApiCallAttempt + attempt,
                    ...(activeCurrency ? { currencyOverride: activeCurrency } : {}),
                });
                const providerClaim = await prisma.order.updateMany({
                    where: { id: order.id, status: "DELIVERING", deliveryRef: { in: [null, ""] } },
                    data: { deliveryRef: API_CALL_WIP_REF },
                });
                if (!providerClaim.count) {
                    await prisma.order.update({
                        where: { id: order.id },
                        data: {
                            status: "PAID",
                            deliveryRetryBlockedAt: new Date(),
                            deliveryError: "api_call_ambiguous:wip_claim_failed",
                            deliveryWaitReason: null,
                            providerBalanceAtFailure: null,
                        },
                    }).catch(() => {});
                    return { deliveryRef: API_CALL_WIP_REF, skipped: true, blocked: true };
                }

                try {
                    const data = await httpPost(purchaseReq.url, purchaseReq.body, purchaseReq.headers);
                    content = extractApiDeliveryContent(data);
                    asyncMeta = extractApiAsyncFulfillmentMeta(data, config);
                    if (asyncMeta && !asyncMeta.providerCustomerTarget) {
                        const ci = effectiveOrder?.providerCustomerInput;
                        const fallbackTarget = typeof ci === "string"
                            ? ci.trim()
                            : (ci?.email || (Array.isArray(ci?.accounts) ? ci.accounts.join(", ") : ""));
                        if (fallbackTarget) asyncMeta.providerCustomerTarget = String(fallbackTarget).trim();
                    }
                    break;
                } catch (postErr) {
                    if (isApiCallProviderBusyError(postErr) && busyAttemptsForCurrency < retryDelays.length) {
                        await prisma.order.updateMany({
                            where: { id: order.id, deliveryRef: API_CALL_WIP_REF },
                            data: { deliveryRef: null },
                        }).catch(() => {});
                        const delayMs = retryDelays[busyAttemptsForCurrency];
                        busyAttemptsForCurrency += 1;
                        console.warn(
                            `[deliverApiCall] provider busy for order ${order.id} (attempt ${busyAttemptsForCurrency}/${retryDelays.length + 1}), retrying in ${delayMs}ms: ${postErr.message}`,
                        );
                        await new Promise((r) => setTimeout(r, delayMs));
                        continue;
                    }
                    if (isApiCallInsufficientBalanceError(postErr) && currencyIdx + 1 < currencyCandidates.length) {
                        await prisma.order.updateMany({
                            where: { id: order.id, deliveryRef: API_CALL_WIP_REF },
                            data: { deliveryRef: null },
                        }).catch(() => {});
                        const nextCurrency = currencyCandidates[currencyIdx + 1];
                        currencyIdx += 1;
                        busyAttemptsForCurrency = 0;
                        console.info(
                            `[deliverApiCall] insufficient ${activeCurrency} balance for order ${order.id}, falling back to ${nextCurrency}`,
                        );
                        continue;
                    }
                    throw postErr;
                }
            }

            invalidateApiCallStockCache(config);
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "DELIVERED",
                    deliveryRef: "API_CALL",
                    deliveryContent: String(content),
                    deliveryRetryBlockedAt: null,
                    deliveryError: null,
                    deliveryWaitReason: null,
                    providerBalanceAtFailure: null,
                    ...(asyncMeta ? {
                        providerOrderCode: asyncMeta.providerOrderCode,
                        providerOrderStatus: asyncMeta.providerOrderStatus,
                        providerProductType: asyncMeta.providerProductType,
                        providerCustomerTarget: asyncMeta.providerCustomerTarget || null,
                        providerOrderCheckedAt: new Date(),
                    } : {}),
                },
            });

            return { deliveryRef: "API_CALL", content };
        });

        if (lockOutcome?.deliveryRef === "OUT_OF_STOCK") {
            return { deliveryRef: "OUT_OF_STOCK" };
        }
        if (lockOutcome?.skipped) {
            return lockOutcome;
        }

        await sendApiContent(lockOutcome.content);
        return { deliveryRef: "API_CALL" };
    } catch (e) {
        let insufficientBalance = false;
        let providerBusy = false;
        const fresh = await prisma.order.findUnique({ where: { id: order.id } }).catch(() => null);
        if (fresh?.deliveryRef === "API_CALL" && fresh.deliveryContent) {
            // Provider + local payload đã chốt; chỉ còn gửi Telegram lỗi. Mở retry
            // bình thường vì nhánh persisted ở đầu sẽ không POST provider lần nữa.
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "PAID",
                    deliveryRetryBlockedAt: null,
                    deliveryError: `api_call_send_failed:${e.message}`.slice(0, 500),
                    deliveryWaitReason: null,
                    providerBalanceAtFailure: null,
                },
            }).catch(() => {});
        } else if (fresh?.deliveryRef === API_CALL_WIP_REF) {
            if (isDefinitiveApiCallRejection(e)) {
                invalidateApiCallStockCache(config);
                insufficientBalance = isApiCallInsufficientBalanceError(e);
                providerBusy = !insufficientBalance && isApiCallProviderBusyError(e);
                if (insufficientBalance) {
                    const unitInfo = foundProduct
                        ? extractProviderUnitCost(foundProduct, { apiFormat: normalizedCfg.apiFormat })
                        : null;
                    const qty = Math.max(1, Math.floor(Number(order.quantity) || 1));
                    const costInfo = unitInfo
                        ? {
                            unitCost: unitInfo.unitCost,
                            totalCost: unitInfo.unitCost * qty,
                            unit: unitInfo.unit,
                            ...(Number(unitInfo.unitCostUsdt) > 0
                                ? {
                                    unitCostUsdt: unitInfo.unitCostUsdt,
                                    totalCostUsdt: Number((unitInfo.unitCostUsdt * qty).toFixed(6)),
                                }
                                : {}),
                            foundProduct,
                        }
                        : null;
                    const shouldAlertAdmins = !skipAdminLowBalanceAlert && getAdminIds().length > 0;
                    const balanceInfo = shouldAlertAdmins
                        ? await fetchProviderBalance(config).catch(() => null)
                        : null;

                    await prisma.order.updateMany({
                        where: { id: order.id, deliveryRef: API_CALL_WIP_REF },
                        data: {
                            status: "PAID",
                            deliveryRef: null,
                            apiCallAttempt: baseApiCallAttempt + Math.max(1, attemptsExecuted),
                            deliveryRetryBlockedAt: new Date(),
                            deliveryError: `api_call_rejected:${e.message}`.slice(0, 500),
                            deliveryWaitReason: PROVIDER_WAIT_BALANCE_REASON,
                            providerBalanceAtFailure: balanceInfo ? balanceInfo.balance : null,
                        },
                    }).catch(() => {});

                    if (shouldAlertAdmins) {
                        await notifyAdminProviderInsufficientBalance({
                            prisma,
                            telegram,
                            order,
                            product,
                            config,
                            errorMessage: e.message,
                            balanceInfo,
                            costInfo,
                        }).catch((alertErr) => {
                            console.error("[deliverApiCall] notifyAdminProviderInsufficientBalance failed:", alertErr.message);
                        });
                    }
                    sendLog("ERROR", `API_CALL hết số dư nguồn (chờ nạp để tự giao)\nĐơn: ${order.id}\nLỗi: ${e.message}`);
                } else if (providerBusy) {
                    // Provider đang xử lý đơn trước đó (vd. 409 SUPPLIER_ORDER_PENDING):
                    // chưa tạo đơn mới nên nhả khóa WIP và mở recovery tự giao ở chu kỳ kế tiếp.
                    await prisma.order.updateMany({
                        where: { id: order.id, deliveryRef: API_CALL_WIP_REF },
                        data: {
                            status: "PAID",
                            deliveryRef: null,
                            apiCallAttempt: baseApiCallAttempt + Math.max(1, attemptsExecuted),
                            deliveryRetryBlockedAt: null,
                            deliveryError: `api_call_busy:${e.message}`.slice(0, 500),
                            deliveryWaitReason: null,
                            providerBalanceAtFailure: null,
                        },
                    }).catch(() => {});
                    sendLog("ERROR", `API_CALL nhà cung cấp đang bận xử lý đơn trước (đã nhả WIP, tự giao lại ở chu kỳ kế tiếp)\nĐơn: ${order.id}\nLỗi: ${e.message}`);
                } else {
                    // Provider từ chối đồng bộ trước khi tạo đơn (vd. 4xx khác):
                    // nhả khóa WIP để admin bấm Giao lại được ngay sau khi xử lý,
                    // giữ deliveryRetryBlockedAt để recovery không spam khách hàng.
                    await prisma.order.updateMany({
                        where: { id: order.id, deliveryRef: API_CALL_WIP_REF },
                        data: {
                            status: "PAID",
                            deliveryRef: null,
                            apiCallAttempt: baseApiCallAttempt + Math.max(1, attemptsExecuted),
                            deliveryRetryBlockedAt: new Date(),
                            deliveryError: `api_call_rejected:${e.message}`.slice(0, 500),
                            deliveryWaitReason: null,
                            providerBalanceAtFailure: null,
                        },
                    }).catch(() => {});
                    sendLog("ERROR", `API_CALL bị nhà cung cấp từ chối (chưa tạo đơn — bấm Giao lại sau khi xử lý)\nĐơn: ${order.id}\nLỗi: ${e.message}`);
                }
            } else {
                // Request có thể đã tới provider nhưng chưa lưu response. Không tự POST
                // lần hai; chặn recovery và yêu cầu admin đối soát.
                await prisma.order.update({
                    where: { id: order.id },
                    data: {
                        status: "PAID",
                        deliveryRetryBlockedAt: new Date(),
                        deliveryError: `api_call_ambiguous:${e.message}`.slice(0, 500),
                        deliveryWaitReason: null,
                        providerBalanceAtFailure: null,
                    },
                }).catch(() => {});
                sendLog("ERROR", `API_CALL chưa rõ kết quả provider\nĐơn: ${order.id}\nLỗi: ${e.message}`);
            }
        } else {
            await prisma.order.update({
                where: { id: order.id },
                data: {
                    status: "PAID",
                    deliveryWaitReason: null,
                    providerBalanceAtFailure: null,
                },
            }).catch(() => {});
        }
        if (!silentCustomerFailure) {
            try {
                const supportSetting = await prisma.setting.findFirst({ where: { key: "SHOP_SUPPORT_USERNAME" } }).catch(() => null);
                const supportUsername = supportSetting?.value || process.env.ADMIN_TELEGRAM || null;
                const kb = supportUsername
                    ? { inline_keyboard: [[{ text: `${iconOf("CONTACT_ADMIN")} Liên hệ Admin`, url: `https://t.me/${supportUsername.replace("@", "")}` }]] }
                    : null;
                if (insufficientBalance) {
                    const contactLine = supportUsername
                        ? `\n\n${iconOf("CONTACT_ADMIN")} Nếu cần hỗ trợ gấp, liên hệ: <a href="https://t.me/${supportUsername.replace("@", "")}">@${supportUsername.replace("@", "")}</a>`
                        : "";
                    await telegram.sendMessage(
                        chatId,
                        `${iconOf("STATUS_PENDING")} <b>Đơn hàng #${orderId} đang chờ xử lý tự động</b>\n\n`
                        + `Mã đơn: <code>${orderId}</code>\n`
                        + `Sản phẩm: <b>${escapeHtml(product.name)}</b> × ${Number(order.quantity || 1)}\n\n`
                        + `Hệ thống đã báo admin xử lý nguồn hàng. Ngay khi hoàn tất, bot sẽ <b>tự động giao đơn</b> cho bạn mà không cần đặt lại.${contactLine}`,
                        { parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) }
                    );
                } else if (providerBusy) {
                    const contactLine = supportUsername
                        ? `\n\n${iconOf("CONTACT_ADMIN")} Nếu cần hỗ trợ gấp, liên hệ: <a href="https://t.me/${supportUsername.replace("@", "")}">@${supportUsername.replace("@", "")}</a>`
                        : "";
                    await telegram.sendMessage(
                        chatId,
                        `${iconOf("STATUS_PENDING")} <b>Đơn hàng #${orderId} đang trong hàng chờ xử lý tự động</b>\n\n`
                        + `Mã đơn: <code>${orderId}</code>\n`
                        + `Sản phẩm: <b>${escapeHtml(product.name)}</b> × ${Number(order.quantity || 1)}\n\n`
                        + `Nhà cung cấp đang hoàn tất đơn trước đó. Bot sẽ <b>tự động giao đơn</b> cho bạn ngay sau ít phút mà không cần đặt lại.${contactLine}`,
                        { parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) }
                    );
                } else {
                    const contactLine = supportUsername
                        ? `\n\n${iconOf("CONTACT_ADMIN")} Liên hệ admin để nhận hàng hoặc được hỗ trợ: <a href="https://t.me/${supportUsername.replace("@", "")}">@${supportUsername.replace("@", "")}</a>`
                        : "\n\nVui lòng liên hệ admin để nhận hàng hoặc được hoàn tiền.";
                    await telegram.sendMessage(
                        chatId,
                        `${iconOf("STATUS_WARNING")} <b>Đơn hàng #${orderId} chưa được giao tự động</b>\n\nMã đơn: <code>${orderId}</code>\nSản phẩm: <b>${escapeHtml(product.name)}</b>${contactLine}`,
                        { parse_mode: "HTML", ...(kb ? { reply_markup: kb } : {}) }
                    );
                }
            } catch {}
        }
        throw e;
    }
}

/**
 * Gửi lại nội dung đã lưu mà không claim kho/gọi provider lần nữa.
 * Throw khi không có kênh gửi nào thành công để API admin không báo thành công giả.
 */
export async function resendStoredOrderDelivery({ telegram, order, product = null, lang = "vi" } = {}) {
    if (!telegram) throw new Error("Telegram client chưa sẵn sàng");
    if (!order) throw new Error("Thiếu order");
    const chatId = Number(order.chatId || order.odelegramId);
    if (!Number.isFinite(chatId) || !chatId) throw new Error("Chat ID không hợp lệ");
    const ref = String(order.deliveryRef || "");
    const payload = String(order.deliveryContent || "");
    const tg = wrapTelegramWithRetry(telegram);

    if (ref === "API_KEY") {
        if (!payload) throw new Error("Đơn API key không có deliveryContent");
        await sendApiKeyDelivery(tg, chatId, payload, lang);
        return { sent: true, mode: "API_KEY" };
    }

    if (ref === "API_KEY_RENEW") {
        if (!payload) throw new Error("Đơn gia hạn không có deliveryContent");
        const parsed = JSON.parse(payload);
        await tg.sendMessage(chatId, renewReceiptText(parsed), { parse_mode: "HTML" });
        return { sent: true, mode: "API_KEY_RENEW" };
    }

    if (ref.startsWith("FILE:") || ref.startsWith("FILE_TEXT_FALLBACK:")) {
        const filePath = product?.payload || ref.slice(ref.indexOf(":") + 1);
        if (!filePath) throw new Error("Đơn FILE thiếu đường dẫn");
        const absolutePath = resolveSafeDeliveryFilePath(filePath);
        const buffer = await fs.readFile(absolutePath);
        await tg.sendDocument(chatId, { source: buffer, filename: path.basename(absolutePath) }, {
            caption: `Gửi lại đơn ${formatOrderCode(order.id)}`,
        });
        return { sent: true, mode: "FILE" };
    }

    if (ref === "CONTACT") {
        if (!payload) throw new Error("Đơn CONTACT thiếu nội dung");
        await tg.sendMessage(chatId, payload);
        return { sent: true, mode: "CONTACT" };
    }

    if (!payload) throw new Error("Đơn chưa có nội dung giao để gửi lại");
    const filename = `ORD${formatOrderCode(order.id)}_RESEND.txt`;
    try {
        await tg.sendDocument(
            chatId,
            { source: Buffer.from(payload, "utf-8"), filename },
            { caption: `Gửi lại đơn ${formatOrderCode(order.id)}` },
        );
        return { sent: true, mode: ref || "STORED", channel: "document" };
    } catch (documentError) {
        const chunks = splitPlainText(payload);
        try {
            for (const chunk of chunks) await tg.sendMessage(chatId, chunk);
            return { sent: true, mode: ref || "STORED", channel: "message" };
        } catch (messageError) {
            throw new AggregateError([documentError, messageError], "Không gửi lại được nội dung đơn hàng");
        }
    }
}
// getStockCount đã được export từ ./inventory.js — import từ đó để tránh duplicate.
