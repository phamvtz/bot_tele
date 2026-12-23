import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import defaultPrisma from "./lib/prisma.js";

const SECRET_TOKEN_RE = /\b((?:sk|adm)[-_][A-Za-z0-9_-]{4})[A-Za-z0-9_-]{6,}([A-Za-z0-9_-]{4})\b/g;

export function maskSensitiveTokens(input) {
    if (input == null) return "";
    return String(input).replace(SECRET_TOKEN_RE, "$1****$2");
}

function truncateClean(str, maxLen = 220) {
    const clean = maskSensitiveTokens(String(str || "").replace(/\s+/g, " ").trim());
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1)}…`;
}

const KNOWN_MENU_KEYWORDS = [
    "sản phẩm", "products", "商品",
    "nạp tiền", "top up", "deposit", "充值",
    "ví", "wallet", "钱包",
    "lịch sử", "orders", "history", "订单",
    "giới thiệu", "referral", "invite", "推荐",
    "api key", "apikey",
    "hỗ trợ", "support", "客服",
    "ngôn ngữ", "language", "语言",
    "bảo hành", "warranty", "khiếu nại", "售后",
    "trang chủ", "home", "menu", "首页",
];

export function classifyRawInteractionLabel(rawLabel) {
    const label = String(rawLabel || "").trim();
    if (!label) {
        return { action: "BOT_UPDATE", summary: "Tương tác với Bot", payload: "" };
    }

    if (label.startsWith("cb:")) {
        const cb = truncateClean(label.slice(3), 180);
        const low = cb.toLowerCase();
        if (low.startsWith("products:") || low.startsWith("cat:") || low === "categories" || low.startsWith("category:")) {
            return { action: "VIEW_CATEGORY", summary: `Xem danh mục sản phẩm (${cb})`, payload: cb };
        }
        if (low.startsWith("product:") || low.startsWith("buy:") || low.startsWith("prod:")) {
            return { action: "VIEW_PRODUCT", summary: `Xem chi tiết sản phẩm (${cb})`, payload: cb };
        }
        if (low.startsWith("qty:") || low.startsWith("quantity:")) {
            return { action: "SELECT_QTY", summary: `Chọn số lượng mua (${cb})`, payload: cb };
        }
        if (low.startsWith("pay_qr") || low.includes("vietqr")) {
            return { action: "PAY_QR", summary: "Chọn thanh toán VietQR", payload: cb };
        }
        if (low.startsWith("pay_wallet")) {
            return { action: "PAY_WALLET", summary: "Chọn thanh toán bằng Ví nội bộ", payload: cb };
        }
        if (low.startsWith("pay_crypto") || low.startsWith("crypto") || low.startsWith("cryptopay")) {
            return { action: "PAY_CRYPTO", summary: `Chọn thanh toán Crypto (${cb})`, payload: cb };
        }
        if (low.startsWith("check_bank") || low.startsWith("check_crypto") || low.startsWith("verify_pay")) {
            return { action: "CHECK_PAYMENT", summary: "Bấm kiểm tra giao dịch thanh toán", payload: cb };
        }
        if (low.includes("cancel")) {
            return { action: "CANCEL_ACTION", summary: `Hủy thao tác / đơn hàng (${cb})`, payload: cb };
        }
        if (low.startsWith("wallet") || low.startsWith("deposit")) {
            return { action: "WALLET_ACTION", summary: `Thao tác Ví / Nạp tiền (${cb})`, payload: cb };
        }
        if (low.startsWith("order")) {
            return { action: "VIEW_ORDER", summary: `Xem đơn hàng (${cb})`, payload: cb };
        }
        if (low.startsWith("ak_") || low.startsWith("apikey") || low.startsWith("mykey") || low.startsWith("key")) {
            return { action: "APIKEY_ACTION", summary: `Thao tác API Key (${cb})`, payload: cb };
        }
        if (low.startsWith("ref")) {
            return { action: "REFERRAL_ACTION", summary: `Thao tác Giới thiệu ⭐ (${cb})`, payload: cb };
        }
        if (low.startsWith("fs_") || low.startsWith("flash")) {
            return { action: "FLASHSALE_ACTION", summary: `Tương tác Flash Sale (${cb})`, payload: cb };
        }
        if (low.startsWith("lang")) {
            return { action: "CHANGE_LANG", summary: `Đổi ngôn ngữ (${cb})`, payload: cb };
        }
        if (low.startsWith("gift")) {
            return { action: "GIFTCODE_ACTION", summary: `Thao tác Giftcode (${cb})`, payload: cb };
        }
        if (low.startsWith("complaint") || low.startsWith("support") || low.startsWith("warranty")) {
            return { action: "SUPPORT_ACTION", summary: `Thao tác Hỗ trợ / Bảo hành (${cb})`, payload: cb };
        }
        if (low === "main_menu" || low === "home" || low === "back_menu") {
            return { action: "OPEN_MENU", summary: "Quay về Menu chính", payload: cb };
        }
        return { action: "CALLBACK_CLICK", summary: `Bấm nút inline: ${cb}`, payload: cb };
    }

    if (label.startsWith("msg:")) {
        const text = truncateClean(label.slice(4), 180);
        const low = text.toLowerCase();
        if (low.startsWith("/start")) {
            const arg = text.slice(6).trim();
            if (arg.startsWith("product_")) {
                return { action: "DEEPLINK_PRODUCT", summary: `Mở sản phẩm qua Deep Link (${arg})`, payload: text };
            }
            if (arg.startsWith("flash_") || arg.startsWith("fs_")) {
                return { action: "DEEPLINK_FLASHSALE", summary: `Mở Flash Sale qua Deep Link (${arg})`, payload: text };
            }
            if (arg) {
                return { action: "DEEPLINK_REF", summary: `Khởi động Bot kèm tham số (${arg})`, payload: text };
            }
            return { action: "CMD_START", summary: "Gõ lệnh /start", payload: text };
        }
        if (low.startsWith("/menu")) {
            return { action: "CMD_MENU", summary: "Gõ lệnh /menu", payload: text };
        }
        if (low.startsWith("/mykey")) {
            return { action: "CMD_MYKEY", summary: "Gõ lệnh /mykey (Quản lý API Key)", payload: text };
        }
        if (low.startsWith("/gift")) {
            return { action: "CMD_GIFTCODE", summary: `Gõ lệnh đổi Giftcode (${text})`, payload: text };
        }
        if (low.startsWith("/ref") || low.startsWith("/tok")) {
            return { action: "CMD_REFERRAL", summary: `Gõ lệnh Giới thiệu / Đổi điểm (${text})`, payload: text };
        }
        if (text.startsWith("/")) {
            const cmd = text.split(/\s+/)[0];
            return { action: "BOT_COMMAND", summary: `Gõ lệnh ${cmd}`, payload: text };
        }
        const stripped = low.replace(/^[^\p{L}\p{N}]+/u, "").trim();
        if (KNOWN_MENU_KEYWORDS.some((kw) => stripped === kw || stripped.startsWith(`${kw} `))) {
            return { action: "MENU_BUTTON", summary: `Bấm phím Menu: ${text}`, payload: text };
        }
        return { action: "TEXT_INPUT", summary: `Gửi tin nhắn: "${text}"`, payload: text };
    }

    return { action: "BOT_UPDATE", summary: `Sự kiện Bot (${truncateClean(label, 80)})`, payload: truncateClean(label, 120) };
}

export function classifyTelegramInteraction(ctx) {
    if (ctx?.callbackQuery?.data) {
        return classifyRawInteractionLabel(`cb:${ctx.callbackQuery.data}`);
    }
    if (ctx?.message?.text) {
        return classifyRawInteractionLabel(`msg:${ctx.message.text}`);
    }
    if (ctx?.message?.web_app_data?.data) {
        return {
            action: "MINIAPP_DATA",
            summary: "Gửi dữ liệu từ Telegram Mini App",
            payload: truncateClean(ctx.message.web_app_data.data, 180),
        };
    }
    if (ctx?.message?.photo) {
        return {
            action: "MEDIA_PHOTO",
            summary: "Gửi hình ảnh vào Bot",
            payload: truncateClean(ctx.message.caption || "[photo]", 120),
        };
    }
    if (ctx?.message?.document) {
        return {
            action: "MEDIA_DOCUMENT",
            summary: `Gửi tệp đính kèm (${truncateClean(ctx.message.document.file_name || "document", 60)})`,
            payload: truncateClean(ctx.message.document.file_name || "[document]", 120),
        };
    }
    return classifyRawInteractionLabel(ctx?.updateType || "update");
}

// ─── Non-blocking buffered writer ─────────────────────────────────────────────
const MAX_BUFFER_SIZE = 500;
const FLUSH_BATCH_SIZE = 25;
const FLUSH_INTERVAL_MS = 1500;
const _buffer = [];
let _flushTimer = null;
let _flushing = false;

export async function flushUserLogs(prismaOverride = null) {
    if (_flushing || _buffer.length === 0) return 0;
    const client = prismaOverride || defaultPrisma;
    if (!client?.userLog) {
        _buffer.length = 0;
        return 0;
    }
    _flushing = true;
    const batch = _buffer.splice(0, 100);
    try {
        if (!prismaOverride && typeof client.userLog.collection === "function" && process.env.MONGODB_URI) {
            const coll = await client.userLog.collection();
            await coll.insertMany(batch, { ordered: false });
        } else if (typeof client.userLog.create === "function") {
            for (const doc of batch) {
                await client.userLog.create({ data: doc });
            }
        }
        return batch.length;
    } catch (err) {
        console.warn("[user-log] flush failed:", err.message);
        return 0;
    } finally {
        _flushing = false;
        if (_buffer.length >= FLUSH_BATCH_SIZE) {
            setImmediate(() => { flushUserLogs(prismaOverride).catch(() => {}); });
        }
    }
}

function ensureFlushTimer() {
    if (_flushTimer) return;
    _flushTimer = setInterval(() => {
        if (_buffer.length > 0) {
            flushUserLogs().catch(() => {});
        }
    }, FLUSH_INTERVAL_MS);
    _flushTimer.unref?.();
}

export function recordUserLog(entry, { prismaClient = null } = {}) {
    try {
        const telegramId = String(entry?.telegramId || "").trim();
        if (!telegramId) return false;
        const hasTargetStore = Boolean(
            prismaClient?.userLog || (process.env.MONGODB_URI && defaultPrisma?.userLog)
        );
        if (!hasTargetStore) return false;

        const doc = {
            telegramId,
            category: String(entry.category || "BOT"),
            action: String(entry.action || "BOT_UPDATE"),
            level: String(entry.level || "INFO"),
            summary: truncateClean(entry.summary || entry.action || "Thao tác Bot", 240),
            payload: entry.payload ? truncateClean(entry.payload, 240) : null,
            durationMs: Number.isFinite(Number(entry.durationMs)) ? Math.max(0, Math.round(Number(entry.durationMs))) : 0,
            meta: entry.meta && typeof entry.meta === "object" ? entry.meta : null,
            createdAt: entry.createdAt instanceof Date ? entry.createdAt : new Date(entry.createdAt || Date.now()),
        };

        if (prismaClient?.userLog) {
            Promise.resolve(prismaClient.userLog.create({ data: doc })).catch(() => {});
            return true;
        }

        if (_buffer.length >= MAX_BUFFER_SIZE) {
            _buffer.shift();
        }
        _buffer.push(doc);
        ensureFlushTimer();
        if (_buffer.length >= FLUSH_BATCH_SIZE) {
            setImmediate(() => { flushUserLogs().catch(() => {}); });
        }
        return true;
    } catch {
        return false;
    }
}

// ─── Historical PM2 Bot Log Reader ────────────────────────────────────────────
const PERF_LINE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?):\s*\[PERF\]\s*(\d+)ms\s+tg=(\d+)ms\/(\d+)call\s+other=(\d+)ms\s+(.+?)\s+\(uid=(\d+)\)/;
const ISO_PREFIX_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?):\s*(.+)$/;

function parsePm2Timestamp(tsRaw) {
    if (!tsRaw) return null;
    // PM2 timestamps without Z on UTC VPS are local server time (UTC on our VPS)
    const normalized = /Z$|[+-]\d{2}:?\d{2}$/.test(tsRaw) ? tsRaw : `${tsRaw}Z`;
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? null : d;
}

export function readPm2UserBotLogs(telegramId, { limit = 150, logDir = null } = {}) {
    const tgId = String(telegramId || "").trim();
    if (!tgId) return [];
    const dir = logDir || path.join(os.homedir(), ".pm2", "logs");
    try {
        if (!fs.existsSync(dir)) return [];
        const files = fs.readdirSync(dir)
            .filter((f) => f.startsWith("telegram-shop-bot-") && f.endsWith(".log"))
            .map((f) => {
                const fullPath = path.join(dir, f);
                const st = fs.statSync(fullPath);
                return { f, fullPath, size: st.size, mtimeMs: st.mtimeMs };
            })
            .filter((x) => x.size > 0)
            .sort((a, b) => b.mtimeMs - a.mtimeMs)
            .slice(0, 8);

        const needleUid = `(uid=${tgId})`;
        const needleUser = `User: ${tgId}`;
        const items = [];

        for (const file of files) {
            const readSize = Math.min(file.size, 512 * 1024);
            const fd = fs.openSync(file.fullPath, "r");
            const buf = Buffer.alloc(readSize);
            fs.readSync(fd, buf, 0, readSize, file.size - readSize);
            fs.closeSync(fd);

            const lines = buf.toString("utf8").split(/\r?\n/);
            for (const line of lines) {
                if (!line.includes(tgId)) continue;
                const perfMatch = line.match(PERF_LINE_RE);
                if (perfMatch && perfMatch[7] === tgId) {
                    const [, tsRaw, totalMs, tgMs, tgCalls, otherMs, rawLabel] = perfMatch;
                    const createdAt = parsePm2Timestamp(tsRaw);
                    if (!createdAt) continue;
                    const classified = classifyRawInteractionLabel(rawLabel);
                    items.push({
                        id: `pm2:${createdAt.getTime()}:${classified.action}:${items.length}`,
                        telegramId: tgId,
                        category: "BOT",
                        action: classified.action,
                        level: Number(totalMs) >= 3000 ? "WARN" : "INFO",
                        summary: classified.summary,
                        payload: classified.payload || rawLabel,
                        durationMs: Number(totalMs) || 0,
                        meta: {
                            source: "pm2_runtime_log",
                            tgMs: Number(tgMs) || 0,
                            tgCalls: Number(tgCalls) || 0,
                            dbCodeMs: Number(otherMs) || 0,
                            file: file.f,
                        },
                        createdAt,
                    });
                    continue;
                }

                if (line.includes(needleUid) || line.includes(needleUser)) {
                    const isoMatch = line.match(ISO_PREFIX_RE);
                    const createdAt = isoMatch ? parsePm2Timestamp(isoMatch[1]) : new Date(file.mtimeMs);
                    const msg = truncateClean(isoMatch ? isoMatch[2] : line, 240);
                    const isErr = /error|exception|failed|lỗi/i.test(msg);
                    items.push({
                        id: `pm2raw:${(createdAt || new Date()).getTime()}:${items.length}`,
                        telegramId: tgId,
                        category: "BOT",
                        action: isErr ? "BOT_ERROR" : "BOT_RUNTIME_LOG",
                        level: isErr ? "ERROR" : "INFO",
                        summary: isErr ? `Lỗi runtime Bot: ${msg}` : msg,
                        payload: msg,
                        durationMs: 0,
                        meta: { source: "pm2_runtime_log", file: file.f },
                        createdAt: createdAt || new Date(file.mtimeMs),
                    });
                }
            }
        }

        items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        return items.slice(0, limit);
    } catch {
        return [];
    }
}

// ─── Unified 360° User Logs Aggregator ────────────────────────────────────────
const ORDER_STATUS_LABELS = {
    PENDING: "Chờ thanh toán",
    PAID: "Đã thanh toán (chờ giao)",
    DELIVERED: "Đã giao hàng",
    CANCELED: "Đã hủy",
};

const WALLET_TX_LABELS = {
    DEPOSIT: "Nạp tiền vào ví",
    PURCHASE: "Thanh toán đơn hàng bằng ví",
    REFUND: "Hoàn tiền vào ví",
    REFUND_REVERSAL: "Thu hồi khoản hoàn tiền",
    ADMIN_ADD: "Admin cộng tiền ví",
    ADMIN_DEDUCT: "Admin trừ tiền ví",
    GIFTCODE: "Nhận tiền từ Giftcode",
};

const AUDIT_ACTION_LABELS = {
    ADJUST_WALLET: "Admin điều chỉnh số dư ví",
    BLOCK_USER: "Admin khóa tài khoản",
    UNBLOCK_USER: "Admin mở khóa tài khoản",
    UPDATE_ORDER_NOTIFICATIONS: "Admin đổi chế độ thông báo đơn",
    UPDATE_ORDER_STATUS: "Admin cập nhật trạng thái đơn hàng",
    REFUND_ORDER: "Admin hoàn tiền đơn hàng",
    REDELIVER_ORDER: "Admin giao lại đơn hàng",
    CLEAR_ORDER_WIP: "Admin gỡ khóa WIP đơn hàng",
    COMPLAINT_REPLY: "Admin phản hồi khiếu nại",
    COMPLAINT_STATUS: "Admin đổi trạng thái khiếu nại",
};

const REF_EVENT_LABELS = {
    start_bot: "Mời bạn khởi động Bot",
    join_channel: "Bạn được mời tham gia kênh",
    join_channel_self: "Tự tham gia kênh nhận điểm",
    purchase: "Bạn được mời phát sinh đơn mua",
    admin_bonus: "Admin điều chỉnh điểm giới thiệu ⭐",
};

function formatVnd(amount) {
    const n = Number(amount || 0);
    if (!Number.isFinite(n)) return "0đ";
    return `${n.toLocaleString("vi-VN")}đ`;
}

function formatTokensCompact(tokens) {
    const num = Number(tokens || 0);
    if (!Number.isFinite(num) || num <= 0) return "0";
    const m = num / 1e6;
    if (m >= 1000) return `${Number((m / 1000).toFixed(2))}B token`;
    if (Number.isInteger(m)) return `${m}M token`;
    return `${Number(m.toFixed(2))}M token`;
}

function parseVnBound(dateStr, isEnd = false) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) return null;
    const suffix = isEnd ? "T23:59:59.999+07:00" : "T00:00:00.000+07:00";
    const d = new Date(`${String(dateStr).trim()}${suffix}`);
    return Number.isNaN(d.getTime()) ? null : d;
}

export async function buildUserDetailedLogs(prismaClient, userIdentifier, options = {}) {
    const db = prismaClient || defaultPrisma;
    const rawId = String(userIdentifier || "").trim();
    if (!rawId) return null;

    let user = await db.user.findUnique({ where: { id: rawId } }).catch(() => null);
    if (!user) {
        user = await db.user.findUnique({ where: { telegramId: rawId } }).catch(() => null);
    }
    if (!user) return null;

    const tgId = String(user.telegramId || "");
    const includePm2 = options.includePm2 !== false;

    const [
        wallet,
        orders,
        botLogsDb,
        giftRedemptions,
        issuedKeys,
        referralEvents,
        redeemRequests,
        flashResponses,
        complaints,
        referrer,
        invitedReferrals,
    ] = await Promise.all([
        tgId && db.wallet?.findUnique
            ? db.wallet.findUnique({ where: { odelegramId: tgId } }).catch(() => null)
            : null,
        db.order?.findMany
            ? db.order.findMany({
                where: tgId ? { OR: [{ userId: user.id }, { odelegramId: tgId }] } : { userId: user.id },
                orderBy: { createdAt: "desc" },
                take: 300,
            }).catch(() => [])
            : [],
        tgId && db.userLog?.findMany
            ? db.userLog.findMany({
                where: { telegramId: tgId },
                orderBy: { createdAt: "desc" },
                take: 400,
            }).catch(() => [])
            : [],
        tgId && db.giftCodeRedemption?.findMany
            ? db.giftCodeRedemption.findMany({
                where: { telegramId: tgId },
                orderBy: { createdAt: "desc" },
                take: 200,
            }).catch(() => [])
            : [],
        tgId && db.issuedApiKey?.findMany
            ? db.issuedApiKey.findMany({
                where: { telegramId: tgId },
                orderBy: { createdAt: "desc" },
                take: 200,
            }).catch(() => [])
            : [],
        tgId && db.referralEvent?.findMany
            ? db.referralEvent.findMany({
                where: { OR: [{ referrerTgId: tgId }, { referredUserId: tgId }, { referrerId: user.id }] },
                orderBy: { createdAt: "desc" },
                take: 200,
            }).catch(() => [])
            : [],
        tgId && db.redeemRequest?.findMany
            ? db.redeemRequest.findMany({
                where: { OR: [{ telegramId: tgId }, { referrerTgId: tgId }, { referredTgId: tgId }] },
                orderBy: { createdAt: "desc" },
                take: 200,
            }).catch(() => [])
            : [],
        tgId && db.flashSaleResponse?.findMany
            ? db.flashSaleResponse.findMany({
                where: { telegramId: tgId },
                orderBy: { createdAt: "desc" },
                take: 150,
            }).catch(() => [])
            : [],
        tgId && db.complaint?.findMany
            ? db.complaint.findMany({
                where: { odelegramId: tgId },
                orderBy: { createdAt: "desc" },
                take: 100,
            }).catch(() => [])
            : [],
        user.referredBy && db.user?.findUnique
            ? db.user.findUnique({
                where: { id: user.referredBy },
                select: { id: true, telegramId: true, firstName: true, username: true, referralCode: true },
            }).catch(() => null)
            : null,
        db.referral?.findMany
            ? db.referral.findMany({
                where: { referrerId: user.id },
                orderBy: { createdAt: "desc" },
                take: 100,
            }).catch(() => [])
            : [],
    ]);

    // Batch secondary lookups without N+1 queries
    const productIds = [...new Set(orders.map((o) => o.productId).filter(Boolean))];
    const giftCodeIds = [...new Set(giftRedemptions.map((g) => g.giftCodeId).filter(Boolean))];
    const flashSaleIds = [...new Set(flashResponses.map((f) => f.flashSaleId).filter(Boolean))];
    const orderIds = orders.map((o) => o.id).filter(Boolean);
    const complaintIds = complaints.map((c) => c.id).filter(Boolean);
    const auditTargets = [...new Set([user.id, tgId, ...orderIds.slice(0, 80), ...complaintIds.slice(0, 30)].filter(Boolean))];

    const [walletTxs, products, giftCodes, flashSales, auditLogs] = await Promise.all([
        wallet?.id && db.walletTransaction?.findMany
            ? db.walletTransaction.findMany({
                where: { walletId: wallet.id },
                orderBy: { createdAt: "desc" },
                take: 300,
            }).catch(() => [])
            : [],
        productIds.length && db.product?.findMany
            ? db.product.findMany({
                where: { id: { in: productIds } },
                select: { id: true, name: true, code: true, deliveryMode: true },
            }).catch(() => [])
            : [],
        giftCodeIds.length && db.giftCode?.findMany
            ? db.giftCode.findMany({
                where: { id: { in: giftCodeIds } },
                select: { id: true, code: true, rewardType: true, note: true },
            }).catch(() => [])
            : [],
        flashSaleIds.length && db.flashSale?.findMany
            ? db.flashSale.findMany({
                where: { id: { in: flashSaleIds } },
                select: { id: true, productName: true, discountPct: true, status: true },
            }).catch(() => [])
            : [],
        auditTargets.length && db.auditLog?.findMany
            ? db.auditLog.findMany({
                where: { target: { in: auditTargets } },
                orderBy: { createdAt: "desc" },
                take: 200,
            }).catch(() => [])
            : [],
    ]);

    const productMap = Object.fromEntries(products.map((p) => [p.id, p]));
    const giftCodeMap = Object.fromEntries(giftCodes.map((g) => [g.id, g]));
    const flashSaleMap = Object.fromEntries(flashSales.map((f) => [f.id, f]));

    // Merge DB bot logs + historical PM2 logs (deduped within ±5s on same action/payload)
    const pm2Logs = includePm2 && tgId ? readPm2UserBotLogs(tgId, { limit: 150, logDir: options.pm2LogDir }) : [];
    const mergedBotLogs = [...botLogsDb];
    for (const pm of pm2Logs) {
        const pmTs = new Date(pm.createdAt).getTime();
        const isDup = botLogsDb.some((dbLog) => {
            const dbTs = new Date(dbLog.createdAt).getTime();
            return Math.abs(dbTs - pmTs) <= 5000 && (
                dbLog.action === pm.action ||
                (dbLog.payload && pm.payload && String(dbLog.payload) === String(pm.payload))
            );
        });
        if (!isDup) mergedBotLogs.push(pm);
    }

    const allEvents = [];

    // 1. Bot Interaction Logs
    for (const b of mergedBotLogs) {
        const level = b.level === "ERROR" ? "ERROR" : b.level === "WARN" ? "WARN" : "INFO";
        allEvents.push({
            id: `bot:${b.id}`,
            category: "bot",
            eventType: b.action || "BOT_UPDATE",
            level,
            title: b.summary || b.action || "Tương tác Bot",
            summary: [
                b.payload ? `Payload: ${b.payload}` : null,
                b.durationMs > 0 ? `Phản hồi: ${b.durationMs}ms` : null,
                b.meta?.source === "pm2_runtime_log" ? "Nguồn: PM2 Runtime" : null,
            ].filter(Boolean).join(" · ") || "Thao tác trên Telegram Bot",
            badge: b.action || "BOT",
            amount: null,
            durationMs: b.durationMs || 0,
            createdAt: b.createdAt,
            details: {
                action: b.action,
                level: b.level,
                payload: b.payload,
                durationMs: b.durationMs || 0,
                ...(b.meta ? { meta: b.meta } : {}),
            },
        });
    }

    // 2. Orders
    for (const o of orders) {
        const prod = productMap[o.productId];
        const shortCode = String(o.id || "").slice(-8).toUpperCase();
        const productName = prod?.name || (String(o.productId || "").startsWith("__apikey") ? "Cửa hàng API Key" : o.productId || "Sản phẩm");
        const hasErr = Boolean(o.deliveryError);
        const level = hasErr
            ? "ERROR"
            : o.status === "DELIVERED"
                ? "SUCCESS"
                : o.status === "CANCELED"
                    ? "WARN"
                    : "INFO";

        allEvents.push({
            id: `order:${o.id}`,
            category: "order",
            eventType: `ORDER_${o.status}`,
            level,
            title: `Đơn hàng #${shortCode} — ${ORDER_STATUS_LABELS[o.status] || o.status}`,
            summary: [
                `${productName} ×${o.quantity || 1}`,
                o.paymentMethod ? `TT: ${o.paymentMethod.toUpperCase()}` : null,
                o.paymentRef ? `Ref: ${o.paymentRef}` : null,
                o.deliveryError ? `Lỗi: ${truncateClean(o.deliveryError, 90)}` : null,
                o.cancelReason ? `Lý do hủy: ${o.cancelReason}` : null,
            ].filter(Boolean).join(" · "),
            badge: o.status,
            amount: o.finalAmount ?? o.amount ?? 0,
            createdAt: o.createdAt,
            updatedAt: o.updatedAt,
            details: {
                orderId: o.id,
                orderCode: shortCode,
                status: o.status,
                productId: o.productId,
                productName,
                productCode: prod?.code || null,
                quantity: o.quantity,
                amount: o.amount,
                discount: o.discount || 0,
                finalAmount: o.finalAmount,
                currency: o.currency || "VND",
                paymentMethod: o.paymentMethod,
                paymentRef: o.paymentRef,
                cryptoNetwork: o.cryptoNetwork || null,
                cryptoAmount: o.cryptoAmount || null,
                deliveryRef: o.deliveryRef || null,
                deliveryError: o.deliveryError || null,
                deliveryContent: o.deliveryContent ? maskSensitiveTokens(o.deliveryContent) : null,
                flashSaleId: o.flashSaleId || null,
                flashDiscountPct: o.flashDiscountPct || 0,
                cancelReason: o.cancelReason || null,
                createdAt: o.createdAt,
                updatedAt: o.updatedAt,
            },
        });
    }

    // 3. Wallet Transactions
    for (const tx of walletTxs) {
        const isNegative = tx.type === "PURCHASE" || tx.type === "ADMIN_DEDUCT" || tx.type === "REFUND_REVERSAL" || Number(tx.amount) < 0;
        const signedAmt = isNegative ? -Math.abs(Number(tx.amount || 0)) : Math.abs(Number(tx.amount || 0));
        const level = tx.status === "FAILED"
            ? "ERROR"
            : tx.status === "EXPIRED"
                ? "WARN"
                : tx.status === "SUCCESS"
                    ? "SUCCESS"
                    : "INFO";
        const isApplied = tx.status === "SUCCESS";
        const amountLabel = isApplied
            ? `${signedAmt >= 0 ? "+" : ""}${formatVnd(signedAmt)}`
            : `${formatVnd(Math.abs(signedAmt))} — chưa cộng`;
        const balanceSummary = (tx.balanceBefore != null && tx.balanceAfter != null)
            ? (isApplied
                ? `Số dư: ${formatVnd(tx.balanceBefore)} → ${formatVnd(tx.balanceAfter)}`
                : `Số dư giữ nguyên: ${formatVnd(tx.balanceBefore)} (dự kiến: ${formatVnd(tx.balanceAfter)} — chưa cộng)`)
            : null;
        allEvents.push({
            id: `wallet:${tx.id}`,
            category: "wallet",
            eventType: `WALLET_${tx.type}`,
            level,
            title: `${WALLET_TX_LABELS[tx.type] || `Giao dịch ví (${tx.type})`} (${amountLabel})`,
            summary: [
                balanceSummary,
                tx.status ? `Trạng thái: ${tx.status}` : null,
                tx.paymentRef ? `Ref: ${tx.paymentRef}` : null,
                tx.description ? truncateClean(tx.description, 100) : null,
            ].filter(Boolean).join(" · "),
            badge: `${tx.type} · ${tx.status}`,
            amount: signedAmt,
            createdAt: tx.createdAt,
            details: {
                transactionId: tx.id,
                type: tx.type,
                status: tx.status,
                amount: signedAmt,
                balanceApplied: isApplied,
                balanceBefore: tx.balanceBefore,
                balanceAfter: tx.balanceAfter,
                description: tx.description,
                orderId: tx.orderId || null,
                paymentRef: tx.paymentRef || null,
                cryptoNetwork: tx.cryptoNetwork || null,
                cryptoAmount: tx.cryptoAmount || null,
                reversedAt: tx.reversedAt || null,
                createdAt: tx.createdAt,
            },
        });
    }

    // 4. Issued API Keys
    for (const k of issuedKeys) {
        const maskedKey = maskSensitiveTokens(k.key);
        allEvents.push({
            id: `apikey:${k.id}`,
            category: "apikey",
            eventType: `APIKEY_${k.source || "ISSUED"}`,
            level: "SUCCESS",
            title: `Cấp API Key (${k.source || "PURCHASE"}) — ${formatTokensCompact(k.quotaTokens)}`,
            summary: [
                `Key: ${maskedKey}`,
                k.profileName ? `Server: ${k.profileName}` : (k.profileId ? `Profile #${k.profileId}` : null),
                k.rpm ? `RPM: ${k.rpm}` : null,
                k.renewCount > 0 ? `Đã gia hạn ${k.renewCount} lần` : null,
                k.expiresAt ? `HSD: ${new Date(k.expiresAt).toLocaleDateString("vi-VN")}` : "Không giới hạn ngày",
            ].filter(Boolean).join(" · "),
            badge: k.source || "APIKEY",
            amount: null,
            createdAt: k.createdAt,
            details: {
                issuedKeyId: k.id,
                maskedKey,
                source: k.source,
                quotaTokens: k.quotaTokens,
                rpm: k.rpm,
                profileId: k.profileId,
                profileName: k.profileName,
                orderId: k.orderId || null,
                giftCodeId: k.giftCodeId || null,
                priceUsd: k.priceUsd ?? null,
                renewCount: k.renewCount || 0,
                lastRenewAt: k.lastRenewAt || null,
                expiresAt: k.expiresAt || null,
                hiddenAt: k.hiddenAt || null,
                createdAt: k.createdAt,
            },
        });
    }

    // 5. Giftcode Redemptions
    for (const g of giftRedemptions) {
        const gc = giftCodeMap[g.giftCodeId];
        const codeName = gc?.code || g.giftCodeId;
        const rewardDesc = g.rewardType === "APIKEY"
            ? `API Key ${formatTokensCompact(g.quotaTokens)}`
            : `+${formatVnd(g.amount)}`;
        const hasErr = Boolean(g.issuedKeySyncError);
        allEvents.push({
            id: `gift:${g.id}`,
            category: "giftcode",
            eventType: `GIFTCODE_${g.rewardType}`,
            level: hasErr ? "ERROR" : g.status === "SUCCESS" ? "SUCCESS" : "INFO",
            title: `Đổi Giftcode ${codeName} (${rewardDesc})`,
            summary: [
                `Trạng thái: ${g.status}`,
                gc?.note ? `Ghi chú: ${truncateClean(gc.note, 80)}` : null,
                hasErr ? `Lỗi đồng bộ key: ${truncateClean(g.issuedKeySyncError, 90)}` : null,
            ].filter(Boolean).join(" · "),
            badge: `GIFT · ${g.status}`,
            amount: g.rewardType === "WALLET" ? g.amount : null,
            createdAt: g.createdAt,
            details: {
                redemptionId: g.id,
                giftCodeId: g.giftCodeId,
                code: codeName,
                rewardType: g.rewardType,
                amount: g.amount,
                quotaTokens: g.quotaTokens,
                status: g.status,
                transactionId: g.transactionId || null,
                issuedKeyId: g.issuedKeyId || null,
                issuedKeySyncError: g.issuedKeySyncError || null,
                createdAt: g.createdAt,
            },
        });
    }

    // 6. Referral Events & Redeem Requests
    for (const re of referralEvents) {
        const isReferrer = String(re.referrerTgId) === tgId || String(re.referrerId) === String(user.id);
        const pts = Number(re.points || 0);
        const ptsLabel = pts !== 0 ? ` (${pts > 0 ? `+${pts}` : pts} ⭐)` : "";
        allEvents.push({
            id: `refev:${re.id}`,
            category: "referral",
            eventType: `REF_${String(re.eventType || "EVENT").toUpperCase()}`,
            level: pts > 0 ? "SUCCESS" : pts < 0 ? "WARN" : "INFO",
            title: `${REF_EVENT_LABELS[re.eventType] || `Sự kiện giới thiệu: ${re.eventType}`}${ptsLabel}`,
            summary: [
                isReferrer ? `Người được mời: ${re.referredUserId}` : `Người mời: ${re.referrerTgId}`,
                re.note ? `Ghi chú: ${truncateClean(re.note, 100)}` : null,
            ].filter(Boolean).join(" · "),
            badge: `${pts >= 0 ? `+${pts}` : pts} ⭐`,
            amount: null,
            createdAt: re.createdAt,
            details: re,
        });
    }

    for (const rr of redeemRequests) {
        const level = rr.status === "failed" ? "ERROR" : rr.status === "completed" ? "SUCCESS" : "INFO";
        allEvents.push({
            id: `redeem:${rr.id}`,
            category: "referral",
            eventType: `REDEEM_${String(rr.rewardType || "REWARD").toUpperCase()}`,
            level,
            title: `Đổi thưởng / Nhận quà giới thiệu (${rr.rewardType})`,
            summary: [
                rr.pointsUsed > 0 ? `Dùng: ${rr.pointsUsed} ⭐` : null,
                rr.tokensGranted > 0 ? `Nhận: ${formatTokensCompact(rr.tokensGranted)}` : null,
                `Trạng thái: ${rr.status}`,
                rr.note ? truncateClean(rr.note, 90) : null,
            ].filter(Boolean).join(" · "),
            badge: rr.status.toUpperCase(),
            amount: null,
            createdAt: rr.createdAt,
            details: rr,
        });
    }

    // 7. Flash Sale Responses
    for (const fsr of flashResponses) {
        const sale = flashSaleMap[fsr.flashSaleId];
        const saleTitle = sale
            ? `${sale.productName || "Sản phẩm"} (-${sale.discountPct}%)`
            : `Flash Sale #${String(fsr.flashSaleId).slice(-6).toUpperCase()}`;
        allEvents.push({
            id: `flash:${fsr.id}`,
            category: "flashsale",
            eventType: `FLASHSALE_${fsr.kind}`,
            level: fsr.purchased ? "SUCCESS" : "INFO",
            title: `${fsr.kind === "ACCEPT" ? "Nhận ưu đãi" : "Bỏ qua"} Flash Sale: ${saleTitle}`,
            summary: [
                fsr.purchased ? `Đã mua (giảm ${formatVnd(fsr.discountAmount)})` : (fsr.kind === "ACCEPT" ? "Chưa phát sinh đơn mua" : "Khách bấm bỏ qua"),
                fsr.expiresAt ? `Hết hạn ưu đãi: ${new Date(fsr.expiresAt).toLocaleString("vi-VN")}` : null,
            ].filter(Boolean).join(" · "),
            badge: fsr.purchased ? "PURCHASED" : fsr.kind,
            amount: fsr.purchased ? fsr.discountAmount : null,
            createdAt: fsr.respondedAt || fsr.createdAt,
            details: {
                ...fsr,
                saleProductName: sale?.productName || null,
                saleDiscountPct: sale?.discountPct || null,
            },
        });
    }

    // 8. Complaints / Support Tickets
    for (const c of complaints) {
        const msgs = Array.isArray(c.messages) ? c.messages : [];
        const firstMsg = msgs[0]?.text || c.reason || c.content || "";
        allEvents.push({
            id: `complaint:${c.id}`,
            category: "complaint",
            eventType: `COMPLAINT_${c.status}`,
            level: c.status === "OPEN" ? "WARN" : c.status === "RESOLVED" ? "SUCCESS" : "INFO",
            title: `Khiếu nại / Hỗ trợ #${String(c.id).slice(-6).toUpperCase()} (${c.status})`,
            summary: [
                `${msgs.length} tin nhắn trao đổi`,
                firstMsg ? `"${truncateClean(firstMsg, 100)}"` : null,
            ].filter(Boolean).join(" · "),
            badge: c.status,
            amount: null,
            createdAt: c.createdAt,
            details: c,
        });
    }

    // 9. Admin Audit Logs targeting this user or their orders
    for (const al of auditLogs) {
        let parsedDetails = null;
        if (al.details) {
            try { parsedDetails = JSON.parse(al.details); } catch { parsedDetails = al.details; }
        }
        allEvents.push({
            id: `audit:${al.id}`,
            category: "audit",
            eventType: al.action,
            level: al.action === "BLOCK_USER" ? "WARN" : "INFO",
            title: AUDIT_ACTION_LABELS[al.action] || `Admin thao tác: ${al.action}`,
            summary: [
                `Admin: ${al.adminId || "web-admin"}`,
                al.target ? `Target: ${al.target}` : null,
                parsedDetails && typeof parsedDetails === "object"
                    ? truncateClean(JSON.stringify(parsedDetails), 100)
                    : (parsedDetails ? truncateClean(parsedDetails, 100) : null),
            ].filter(Boolean).join(" · "),
            badge: al.action,
            amount: parsedDetails?.amount ?? null,
            createdAt: al.createdAt,
            details: {
                auditId: al.id,
                adminId: al.adminId,
                action: al.action,
                target: al.target,
                details: parsedDetails,
                createdAt: al.createdAt,
            },
        });
    }

    // Account creation milestone
    if (user.createdAt) {
        allEvents.push({
            id: `account:created:${user.id}`,
            category: "bot",
            eventType: "USER_REGISTERED",
            level: "SUCCESS",
            title: "Khởi tạo tài khoản trên hệ thống",
            summary: [
                `Telegram ID: ${tgId}`,
                user.username ? `@${user.username}` : null,
                referrer ? `Được mời bởi: ${referrer.firstName || referrer.username || referrer.telegramId}` : null,
            ].filter(Boolean).join(" · "),
            badge: "REGISTERED",
            amount: null,
            createdAt: user.createdAt,
            details: {
                userId: user.id,
                telegramId: tgId,
                username: user.username,
                firstName: user.firstName,
                language: user.language,
                referralCode: user.referralCode,
                referredBy: user.referredBy,
                referrer,
                createdAt: user.createdAt,
            },
        });
    }

    // Sort newest first
    allEvents.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    // Apply date & search filters first so category tab badges reflect the active search/date window
    const gte = parseVnBound(options.startDate, false);
    const lte = parseVnBound(options.endDate, true);
    const searchLow = String(options.search || "").trim().toLowerCase();
    const levelFilter = String(options.level || "").trim().toUpperCase();
    const allowedLevels = levelFilter && levelFilter !== "ALL"
        ? new Set(levelFilter.split(",").map((s) => s.trim()).filter(Boolean))
        : null;

    const windowEvents = allEvents.filter((ev) => {
        const ts = new Date(ev.createdAt).getTime();
        if (gte && ts < gte.getTime()) return false;
        if (lte && ts > lte.getTime()) return false;
        if (allowedLevels && !allowedLevels.has(ev.level)) return false;
        if (searchLow) {
            const hay = `${ev.title} ${ev.summary} ${ev.badge} ${ev.eventType} ${JSON.stringify(ev.details || {})}`.toLowerCase();
            if (!hay.includes(searchLow)) return false;
        }
        return true;
    });

    const countsByCategory = {
        all: windowEvents.length,
        bot: 0,
        order: 0,
        wallet: 0,
        apikey: 0,
        giftcode: 0,
        referral: 0,
        flashsale: 0,
        complaint: 0,
        audit: 0,
    };
    let errorCount = 0;
    for (const ev of windowEvents) {
        if (ev.category in countsByCategory) countsByCategory[ev.category] += 1;
        if (ev.level === "ERROR" || ev.level === "WARN") errorCount += 1;
    }

    const catFilter = String(options.category || "all").trim().toLowerCase();
    const filteredEvents = (!catFilter || catFilter === "all")
        ? windowEvents
        : windowEvents.filter((ev) => catFilter.split(",").includes(ev.category));

    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(options.limit) || 50));
    const total = filteredEvents.length;
    const pagedEvents = filteredEvents.slice((page - 1) * limit, page * limit);

    const deliveredOrders = orders.filter((o) => o.status === "DELIVERED");
    const failedOrders = orders.filter((o) => Boolean(o.deliveryError));

    return {
        user: {
            ...user,
            wallet: wallet ? { id: wallet.id, balance: wallet.balance } : { balance: 0 },
            referrer: referrer || null,
            invitedCount: invitedReferrals.length,
            stats: {
                totalOrders: orders.length,
                deliveredOrders: deliveredOrders.length,
                failedOrders: failedOrders.length,
                walletTransactions: walletTxs.length,
                issuedApiKeys: issuedKeys.length,
                giftcodesRedeemed: giftRedemptions.length,
                complaintsCount: complaints.length,
                botInteractions: mergedBotLogs.length,
                errorEventsCount: errorCount,
            },
        },
        countsByCategory,
        errorCount,
        total,
        page,
        limit,
        events: pagedEvents,
    };
}
