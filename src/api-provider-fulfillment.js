import { request as httpsReq } from "node:https";
import { request as httpReq } from "node:http";
import { parseApiCallConfig, buildProviderHeaders } from "./api-provider.js";
import { getAdminIds } from "./api-provider-balance.js";
import { isPaidUpfrontMethod } from "./delivery.js";
import { refund } from "./wallet.js";
import { releaseOrderCoupon } from "./coupon.js";
import { formatOrderCode } from "./order-code.js";
import { escapeHtml } from "./bot-ui/format.js";
import { iconOf } from "./menu-config.js";
import { sendLog } from "./lib/logger.js";

export const PROVIDER_ASYNC_STATUS = {
    WAITING_SELLER: "WAITING_SELLER",
    REFUNDING: "REFUNDING",
    COMPLETED: "COMPLETED",
    CANCELED_REFUNDED: "CANCELED_REFUNDED",
    CANCELED_NO_REFUND: "CANCELED_NO_REFUND",
    TIMEOUT: "TIMEOUT",
};

const DEFAULT_POLL_INTERVAL_MS = 90_000;
const DEFAULT_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 giờ
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_DIRECT_LOOKUPS = 5;
const COMPLETED_STATUSES = new Set(["completed", "delivered", "done", "success", "fulfilled"]);
const CANCELED_STATUSES = new Set(["canceled", "cancelled", "refunded", "failed", "rejected", "expired"]);

function defaultHttpGetOrders(urlStr, headers = {}, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(urlStr);
        const mod = parsed.protocol === "https:" ? httpsReq : httpReq;
        const req = mod(
            {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method: "GET",
                family: 4,
                headers: { Accept: "application/json", ...headers },
            },
            (res) => {
                let raw = "";
                res.on("data", (chunk) => { raw += chunk; });
                res.on("end", () => {
                    let json = null;
                    try { json = JSON.parse(raw); } catch {}
                    const retryAfterHeader = res.headers?.["retry-after"];
                    const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : null;
                    resolve({
                        statusCode: res.statusCode || 0,
                        json,
                        raw,
                        retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : null,
                    });
                });
            },
        );
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error("Timeout"));
        });
        req.on("error", (err) => reject(err));
        req.end();
    });
}

/**
 * Phân loại trạng thái đơn trả về từ `GET /api/v2/telegram-buyer/orders`.
 * @returns {"COMPLETED" | "CANCELED" | "WAITING"}
 */
export function classifyCanbosoOrderStatus(item) {
    if (!item || typeof item !== "object") return "WAITING";
    const status = String(item.status || "").trim().toLowerCase();
    if (CANCELED_STATUSES.has(status)) return "CANCELED";
    if (COMPLETED_STATUSES.has(status)) return "COMPLETED";
    if (item.deliveredAt && status !== "paid" && status !== "pending") return "COMPLETED";
    return "WAITING";
}

function resolveCustomerTarget(order) {
    if (order?.providerCustomerTarget) return String(order.providerCustomerTarget).trim();
    const ci = order?.providerCustomerInput;
    if (!ci) return "";
    if (typeof ci === "string") return ci.trim();
    if (ci.email) return String(ci.email).trim();
    if (Array.isArray(ci.accounts) && ci.accounts.length) return ci.accounts.join(", ");
    return "";
}

function buildCompletedCustomerMessage({ order, productName, upstreamCode, target, lang = "vi" }) {
    const orderCode = formatOrderCode(order.id);
    const isYoutube = /youtube/i.test(productName || "");
    const isSlot = Boolean(order?.providerCustomerInput?.email) || String(order?.providerProductType || "").toLowerCase() === "slot";

    if (lang === "en") {
        const hint = isSlot
            ? (isYoutube
                ? "👉 Please check your Gmail or open http://g.co/yourfamily to accept the YouTube Family invitation."
                : "👉 Please check your Gmail inbox to accept the invitation.")
            : "🚀 Your service order has been completed. Please check your Telegram bot / account.";
        return (
            `${iconOf("STATUS_SUCCESS")} <b>Order completed!</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `Order: <code>#${orderCode}</code>\n` +
            `Product: <b>${escapeHtml(productName)}</b>\n` +
            (target ? `Target: <code>${escapeHtml(target)}</code>\n` : "") +
            (upstreamCode ? `Provider ref: <code>${escapeHtml(upstreamCode)}</code>\n` : "") +
            `\n${hint}`
        );
    }
    if (lang === "zh") {
        const hint = isSlot
            ? (isYoutube
                ? "👉 请查收 Gmail 或打开 http://g.co/yourfamily 接受 YouTube Family 邀请。"
                : "👉 请查收 Gmail 邮件并接受邀请。")
            : "🚀 您的服务订单已完成，请检查您的账号/机器人。";
        return (
            `${iconOf("STATUS_SUCCESS")} <b>订单已完成！</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `订单号：<code>#${orderCode}</code>\n` +
            `商品：<b>${escapeHtml(productName)}</b>\n` +
            (target ? `提交信息：<code>${escapeHtml(target)}</code>\n` : "") +
            (upstreamCode ? `供应商单号：<code>${escapeHtml(upstreamCode)}</code>\n` : "") +
            `\n${hint}`
        );
    }
    const hint = isSlot
        ? (isYoutube
            ? "👉 Vui lòng kiểm tra hộp thư Gmail hoặc truy cập http://g.co/yourfamily để bấm chấp nhận lời mời tham gia nhóm YouTube Family nhé!"
            : "👉 Vui lòng kiểm tra hộp thư Gmail để bấm chấp nhận lời mời nhé!")
        : "🚀 Dịch vụ đã được nhà cung cấp xử lý hoàn tất. Vui lòng kiểm tra lại trên Telegram bot / tài khoản của bạn!";
    return (
        `${iconOf("STATUS_SUCCESS")} <b>Đơn hàng đã hoàn tất!</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `Đơn hàng: <code>#${orderCode}</code>\n` +
        `Sản phẩm: <b>${escapeHtml(productName)}</b>\n` +
        (target ? `Thông tin đã gửi: <code>${escapeHtml(target)}</code>\n` : "") +
        (upstreamCode ? `Mã đơn nguồn: <code>${escapeHtml(upstreamCode)}</code>\n` : "") +
        `\n${hint}`
    );
}

function buildCanceledCustomerMessage({ order, productName, upstreamCode, refunded, lang = "vi" }) {
    const orderCode = formatOrderCode(order.id);
    const amountText = `${Number(order.finalAmount || 0).toLocaleString("vi-VN")}đ`;
    if (lang === "en") {
        const refundLine = refunded
            ? `${iconOf("STATUS_SUCCESS")} <b>${amountText}</b> has been refunded automatically to your wallet.`
            : "Please contact admin for refund support.";
        return (
            `${iconOf("STATUS_WARNING")} <b>Order canceled by provider</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `Order: <code>#${orderCode}</code>\n` +
            `Product: <b>${escapeHtml(productName)}</b>\n` +
            (upstreamCode ? `Provider ref: <code>${escapeHtml(upstreamCode)}</code>\n` : "") +
            `\n${refundLine}`
        );
    }
    if (lang === "zh") {
        const refundLine = refunded
            ? `${iconOf("STATUS_SUCCESS")} 已自动退款 <b>${amountText}</b> 至您的钱包余额。`
            : "请联系管理员协助退款。";
        return (
            `${iconOf("STATUS_WARNING")} <b>订单已被供应商取消</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `订单号：<code>#${orderCode}</code>\n` +
            `商品：<b>${escapeHtml(productName)}</b>\n` +
            (upstreamCode ? `供应商单号：<code>${escapeHtml(upstreamCode)}</code>\n` : "") +
            `\n${refundLine}`
        );
    }
    const refundLine = refunded
        ? `${iconOf("STATUS_SUCCESS")} Đã tự động hoàn <b>${amountText}</b> vào ví của bạn.`
        : "Vui lòng liên hệ admin để được hỗ trợ hoàn tiền.";
    return (
        `${iconOf("STATUS_WARNING")} <b>Đơn hàng bị hủy từ nhà cung cấp</b>\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `Đơn hàng: <code>#${orderCode}</code>\n` +
        `Sản phẩm: <b>${escapeHtml(productName)}</b>\n` +
        (upstreamCode ? `Mã đơn nguồn: <code>${escapeHtml(upstreamCode)}</code>\n` : "") +
        `\n${refundLine}`
    );
}

async function notifyAdmins(bot, text, adminIds = getAdminIds()) {
    if (!bot?.telegram || !adminIds.length) return;
    await Promise.allSettled(
        adminIds.map((adminId) =>
            bot.telegram.sendMessage(adminId, text, { parse_mode: "HTML", disable_web_page_preview: true }),
        ),
    );
}

/**
 * Quét một lượt toàn bộ đơn bất đồng bộ Canboso (`providerOrderStatus = "WAITING_SELLER"`).
 * - Không có đơn chờ → trả ngay, 0 HTTP request.
 * - Gộp truy vấn theo provider: 1 request `GET /api/v2/telegram-buyer/orders` lấy 10 đơn gần nhất,
 *   chỉ fallback `?orderCode=...` cho đơn nằm ngoài top 10 (tối đa `maxDirectLookups`/lượt).
 */
export async function pollCanbosoAsyncOrdersOnce({
    prisma,
    bot = null,
    fetchOrdersJson = defaultHttpGetOrders,
    refundFn = refund,
    releaseCouponFn = releaseOrderCoupon,
    sendLogFn = sendLog,
    now = () => Date.now(),
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    maxDirectLookups = DEFAULT_MAX_DIRECT_LOOKUPS,
    backoffMap = new Map(),
    adminIds = undefined,
} = {}) {
    const summary = { checked: 0, completed: 0, refunded: 0, timedOut: 0, rateLimited: 0, stillWaiting: 0 };
    if (!prisma?.order?.findMany) return summary;

    const pendingOrders = await prisma.order.findMany({
        where: {
            providerOrderStatus: PROVIDER_ASYNC_STATUS.WAITING_SELLER,
            deliveryRef: "API_CALL",
        },
        include: { product: true },
        orderBy: { createdAt: "asc" },
        take: 30,
    });
    if (!pendingOrders?.length) return summary;

    const nowMs = now();
    const resolvedAdminIds = adminIds ?? getAdminIds();

    // Load user language in 1 batch query (Mongo adapter does not auto-include user reliably)
    const telegramIds = [...new Set(pendingOrders.map((o) => String(o.odelegramId || "")).filter(Boolean))];
    const userLangByTg = new Map();
    if (telegramIds.length && prisma?.user?.findMany) {
        try {
            const users = await prisma.user.findMany({
                where: { telegramId: { in: telegramIds } },
                select: { telegramId: true, language: true },
            });
            for (const u of users || []) {
                if (u?.telegramId) userLangByTg.set(String(u.telegramId), u.language || "vi");
            }
        } catch {}
    }

    // Group orders by provider credentials
    const groups = new Map();
    for (const order of pendingOrders) {
        const upstreamCode = String(order.providerOrderCode || "").trim();
        if (!upstreamCode) continue;
        const cfg = parseApiCallConfig(order.product);
        if (!cfg || cfg.apiFormat !== "canboso" || !cfg.baseUrl || !cfg.apiKey) continue;

        const createdMs = order.createdAt ? new Date(order.createdAt).getTime() : nowMs;
        if (Number.isFinite(createdMs) && nowMs - createdMs > maxAgeMs) {
            const claimed = await prisma.order.updateMany({
                where: { id: order.id, providerOrderStatus: PROVIDER_ASYNC_STATUS.WAITING_SELLER },
                data: {
                    providerOrderStatus: PROVIDER_ASYNC_STATUS.TIMEOUT,
                    providerOrderCheckedAt: new Date(nowMs),
                },
            });
            if (claimed?.count > 0) {
                summary.timedOut += 1;
                const orderCode = formatOrderCode(order.id);
                const msg = (
                    `⏰ <b>Đơn Canboso chờ xử lý quá ${Math.round(maxAgeMs / 3600000)}h</b>\n` +
                    `Đơn shop: <code>#${orderCode}</code>\n` +
                    `Mã đơn Canboso: <code>${escapeHtml(upstreamCode)}</code>\n` +
                    `Sản phẩm: <b>${escapeHtml(order.product?.name || "")}</b>\n` +
                    `Vui lòng kiểm tra thủ công trên Canboso (bot không tự hoàn tiền khi timeout để tránh hoàn nhầm).`
                );
                await notifyAdmins(bot, msg, resolvedAdminIds);
                sendLogFn("WARN", `Canboso async timeout #${orderCode} (${upstreamCode})`);
            }
            continue;
        }

        const groupKey = `${cfg.baseUrl}\0${cfg.apiKey}`;
        if (!groups.has(groupKey)) groups.set(groupKey, { cfg, orders: [] });
        groups.get(groupKey).orders.push(order);
    }

    for (const [groupKey, { cfg, orders }] of groups.entries()) {
        const blockedUntil = backoffMap.get(groupKey) || 0;
        if (blockedUntil > nowMs) {
            summary.rateLimited += orders.length;
            continue;
        }

        const headers = {
            ...buildProviderHeaders({ ...cfg, includeJsonContentType: false }),
            "x-buyer-key": cfg.apiKey,
        };
        const ordersBaseUrl = `${cfg.baseUrl}/api/v2/telegram-buyer/orders`;

        // 1 request gets up to 10 recent orders
        let recentByCode = new Map();
        try {
            const listRes = await fetchOrdersJson(ordersBaseUrl, headers);
            if (listRes.statusCode === 429) {
                const waitMs = Math.max(Number(listRes.retryAfterSec) || 60, 60) * 1000;
                backoffMap.set(groupKey, nowMs + waitMs);
                summary.rateLimited += orders.length;
                console.warn(`[canboso-fulfillment] HTTP 429 rate-limited, backing off ${Math.round(waitMs / 1000)}s`);
                continue;
            }
            if (listRes.statusCode === 200 && Array.isArray(listRes.json?.orders)) {
                for (const item of listRes.json.orders) {
                    const c = String(item?.orderCode || "").trim().toUpperCase();
                    if (c) recentByCode.set(c, item);
                }
            }
        } catch (err) {
            console.warn(`[canboso-fulfillment] list orders failed: ${err?.message || err}`);
            continue;
        }

        let directLookups = 0;
        for (const order of orders) {
            summary.checked += 1;
            const upstreamCode = String(order.providerOrderCode || "").trim();
            const upperCode = upstreamCode.toUpperCase();
            let upstreamItem = recentByCode.get(upperCode) || null;

            if (!upstreamItem && directLookups < maxDirectLookups) {
                directLookups += 1;
                try {
                    const oneRes = await fetchOrdersJson(
                        `${ordersBaseUrl}?orderCode=${encodeURIComponent(upstreamCode)}`,
                        headers,
                    );
                    if (oneRes.statusCode === 429) {
                        const waitMs = Math.max(Number(oneRes.retryAfterSec) || 60, 60) * 1000;
                        backoffMap.set(groupKey, nowMs + waitMs);
                        summary.rateLimited += 1;
                        break;
                    }
                    if (oneRes.statusCode === 200 && Array.isArray(oneRes.json?.orders) && oneRes.json.orders.length > 0) {
                        upstreamItem = oneRes.json.orders[0];
                    }
                } catch (err) {
                    console.warn(`[canboso-fulfillment] lookup ${upstreamCode} failed: ${err?.message || err}`);
                }
            }

            if (!upstreamItem) {
                summary.stillWaiting += 1;
                await prisma.order.update({
                    where: { id: order.id },
                    data: { providerOrderCheckedAt: new Date(nowMs) },
                }).catch(() => {});
                continue;
            }

            const state = classifyCanbosoOrderStatus(upstreamItem);
            const productName = order.product?.name || upstreamItem.productName || "Sản phẩm";
            const lang = userLangByTg.get(String(order.odelegramId || "")) || "vi";
            const chatId = order.chatId || order.odelegramId;
            const target = resolveCustomerTarget(order);

            if (state === "WAITING") {
                summary.stillWaiting += 1;
                await prisma.order.update({
                    where: { id: order.id },
                    data: { providerOrderCheckedAt: new Date(nowMs) },
                }).catch(() => {});
                continue;
            }

            if (state === "COMPLETED") {
                const completedAt = upstreamItem.deliveredAt ? new Date(upstreamItem.deliveredAt) : new Date(nowMs);
                const claimed = await prisma.order.updateMany({
                    where: { id: order.id, providerOrderStatus: PROVIDER_ASYNC_STATUS.WAITING_SELLER },
                    data: {
                        providerOrderStatus: PROVIDER_ASYNC_STATUS.COMPLETED,
                        providerOrderCompletedAt: completedAt,
                        providerOrderCheckedAt: new Date(nowMs),
                    },
                });
                if (!claimed?.count) continue;

                const prevContent = String(order.deliveryContent || "").trim();
                const completionNote = `✅ Đã hoàn tất bởi nhà cung cấp (${completedAt.toISOString()})`;
                const nextContent = prevContent ? `${prevContent}\n${completionNote}` : completionNote;
                await prisma.order.update({
                    where: { id: order.id },
                    data: { deliveryContent: nextContent },
                }).catch(() => {});

                summary.completed += 1;
                const customerMsg = buildCompletedCustomerMessage({
                    order,
                    productName,
                    upstreamCode,
                    target,
                    lang,
                });
                if (bot?.telegram && chatId) {
                    await bot.telegram.sendMessage(chatId, customerMsg, {
                        parse_mode: "HTML",
                        disable_web_page_preview: true,
                    }).catch((e) => console.error(`[canboso-fulfillment] DM customer ${chatId} failed:`, e.message));
                }
                sendLogFn("ORDER", `✅ Canboso hoàn tất đơn #${formatOrderCode(order.id)} (${upstreamCode}) — ${productName}${target ? ` [${target}]` : ""}`);
                continue;
            }

            if (state === "CANCELED") {
                const claimed = await prisma.order.updateMany({
                    where: { id: order.id, providerOrderStatus: PROVIDER_ASYNC_STATUS.WAITING_SELLER },
                    data: {
                        providerOrderStatus: PROVIDER_ASYNC_STATUS.REFUNDING,
                        providerOrderCheckedAt: new Date(nowMs),
                    },
                });
                if (!claimed?.count) continue;

                const orderCode = formatOrderCode(order.id);
                const refundable = isPaidUpfrontMethod(order.paymentMethod) && Number(order.finalAmount) > 0;
                let refundedOk = false;
                if (refundable) {
                    try {
                        const res = await refundFn(
                            String(order.odelegramId || order.chatId),
                            Number(order.finalAmount),
                            order.id,
                            `Hoàn tiền đơn Canboso bị hủy — #${orderCode} (${upstreamCode})`,
                        );
                        if (!res?.success) throw new Error(res?.error || "Refund failed");
                        refundedOk = true;
                    } catch (refundErr) {
                        console.error(`[canboso-fulfillment] refund failed for #${orderCode}:`, refundErr?.message || refundErr);
                        // Nhả cờ REFUNDING về WAITING_SELLER để lượt sau thử hoàn lại
                        await prisma.order.updateMany({
                            where: { id: order.id, providerOrderStatus: PROVIDER_ASYNC_STATUS.REFUNDING },
                            data: { providerOrderStatus: PROVIDER_ASYNC_STATUS.WAITING_SELLER },
                        }).catch(() => {});
                        continue;
                    }
                }

                await prisma.order.update({
                    where: { id: order.id },
                    data: {
                        status: "CANCELED",
                        deliveryRef: "PROVIDER_CANCELED",
                        providerOrderStatus: refundedOk
                            ? PROVIDER_ASYNC_STATUS.CANCELED_REFUNDED
                            : PROVIDER_ASYNC_STATUS.CANCELED_NO_REFUND,
                        cancelReason: `provider_canceled:${String(upstreamItem.status || "").toLowerCase()}`,
                        canceledAt: new Date(nowMs),
                        providerOrderCheckedAt: new Date(nowMs),
                    },
                }).catch(() => {});

                if (order.couponId) {
                    await releaseCouponFn(order.id).catch(() => {});
                }

                summary.refunded += 1;
                const customerMsg = buildCanceledCustomerMessage({
                    order,
                    productName,
                    upstreamCode,
                    refunded: refundedOk,
                    lang,
                });
                if (bot?.telegram && chatId) {
                    await bot.telegram.sendMessage(chatId, customerMsg, {
                        parse_mode: "HTML",
                        disable_web_page_preview: true,
                    }).catch((e) => console.error(`[canboso-fulfillment] refund DM ${chatId} failed:`, e.message));
                }

                const adminMsg = (
                    `${iconOf("STATUS_WARNING")} <b>Canboso đã hủy đơn bất đồng bộ</b>\n` +
                    `Đơn shop: <code>#${orderCode}</code>\n` +
                    `Mã Canboso: <code>${escapeHtml(upstreamCode)}</code> (<code>${escapeHtml(String(upstreamItem.status || ""))}</code>)\n` +
                    `Sản phẩm: <b>${escapeHtml(productName)}</b>\n` +
                    (target ? `Thông tin khách: <code>${escapeHtml(target)}</code>\n` : "") +
                    `Kết quả: ${refundedOk ? `Đã tự hoàn ${Number(order.finalAmount).toLocaleString("vi-VN")}đ vào ví khách` : "Không hoàn tự động (kiểm tra thủ công)"}`
                );
                await notifyAdmins(bot, adminMsg, resolvedAdminIds);
                sendLogFn("WARN", `⚠️ Canboso hủy đơn #${orderCode} (${upstreamCode}) — ${refundedOk ? `đã hoàn ${order.finalAmount}đ` : "chưa hoàn"}`);
            }
        }
    }

    return summary;
}

/**
 * Khởi động background watcher kiểm tra đơn bất đồng bộ Canboso mỗi 90 giây.
 */
export function startApiFulfillmentWatcher({
    prisma,
    bot,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
    const backoffMap = new Map();
    let inFlight = false;
    let stopped = false;

    const pollOnce = async () => {
        if (stopped || inFlight) return null;
        inFlight = true;
        try {
            return await pollCanbosoAsyncOrdersOnce({ prisma, bot, backoffMap });
        } catch (err) {
            console.error("[canboso-fulfillment] poll error:", err?.message || err);
            return null;
        } finally {
            inFlight = false;
        }
    };

    const safeInterval = Math.max(30_000, Number(intervalMs) || DEFAULT_POLL_INTERVAL_MS);
    const timer = setInterval(pollOnce, safeInterval);
    timer.unref?.();

    // Chạy kiểm tra lần đầu sau 15s (khi boot xong)
    const initialTimer = setTimeout(pollOnce, 15_000);
    initialTimer.unref?.();

    console.log(`[canboso-fulfillment] Watcher started (interval=${Math.round(safeInterval / 1000)}s)`);

    return {
        pollOnce,
        stop() {
            stopped = true;
            clearInterval(timer);
            clearTimeout(initialTimer);
        },
    };
}
