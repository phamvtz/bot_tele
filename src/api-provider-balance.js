import { createHash } from "node:crypto";
import { request as httpsReq } from "node:https";
import { request as httpReq } from "node:http";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import {
    parseApiCallConfig,
    appendProviderQueryAuth,
    buildProviderHeaders,
    extractProviderProductList,
    findMatchingProviderProduct,
    extractProviderBalance,
    extractProviderUnitCost,
    isApiCallInsufficientBalanceError,
} from "./api-provider.js";
import { formatOrderCode } from "./order-code.js";
import { iconOf } from "./menu-config.js";
import { escapeHtml } from "./bot-ui/format.js";
import { sendLog } from "./lib/logger.js";

export const PROVIDER_WAIT_BALANCE_REASON = "PROVIDER_INSUFFICIENT_BALANCE";

const DEFAULT_BALANCE_TIMEOUT_MS = 6_000;
const FALLBACK_RETRY_BASE_MS = 60_000;
const FALLBACK_RETRY_MAX_MS = 180_000;

export function getAdminIds() {
    return (process.env.ADMIN_IDS || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
}

export function formatProviderAmount(amount, unit = "VND", creditPriceVnd = null) {
    const n = Number(amount);
    if (!Number.isFinite(n)) return "Không rõ";
    if (unit === "credits") {
        const creditStr = `${n.toLocaleString("vi-VN")} credit`;
        const price = Number(creditPriceVnd);
        if (Number.isFinite(price) && price > 0) {
            return `${creditStr} (~${Math.round(n * price).toLocaleString("vi-VN")}đ)`;
        }
        return creditStr;
    }
    if (unit === "VND") {
        return `${Math.round(n).toLocaleString("vi-VN")}đ`;
    }
    if (unit === "USDT" || unit === "USD") {
        const formatted = Number.isInteger(n)
            ? n.toLocaleString("en-US")
            : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
        return `${formatted} ${unit}`;
    }
    return n.toLocaleString("vi-VN");
}

export function formatProviderBalanceDisplay(bal) {
    if (!bal) return "Không rõ";
    const primary = formatProviderAmount(bal.balance, bal.unit, bal.creditPriceVnd);
    if (bal.unit !== "USDT" && Number(bal.balanceUsdt) > 0) {
        return `${primary} / ${formatProviderAmount(bal.balanceUsdt, "USDT")}`;
    }
    return primary;
}

export function formatProviderCostDisplay(cost, creditPriceVnd = null) {
    if (!cost) return "Không rõ";
    const primary = formatProviderAmount(cost.totalCost, cost.unit, creditPriceVnd);
    if (cost.unit !== "USDT" && Number(cost.totalCostUsdt) > 0) {
        return `${primary} (hoặc ${formatProviderAmount(cost.totalCostUsdt, "USDT")})`;
    }
    return primary;
}

export function evaluateProviderBalanceCoverage(balInfo, costInfo) {
    if (!balInfo || !costInfo) {
        return { canCover: null, wallet: null, knownCost: false };
    }
    const samePrimaryUnit = !balInfo.unit || !costInfo.unit || balInfo.unit === costInfo.unit;
    const usdtBal = balInfo.unit === "USDT"
        ? Number(balInfo.balance)
        : (Number(balInfo.balanceUsdt) > 0 ? Number(balInfo.balanceUsdt) : 0);
    const hasUsdtPrice = costInfo.unit === "USDT"
        ? Number(costInfo.totalCost) > 0
        : Number(costInfo.totalCostUsdt) > 0;
    const requiredUsdt = costInfo.unit === "USDT"
        ? Number(costInfo.totalCost)
        : Number(costInfo.totalCostUsdt);

    if (samePrimaryUnit && Number.isFinite(balInfo.balance) && balInfo.balance >= costInfo.totalCost) {
        return { canCover: true, wallet: balInfo.unit === "USDT" ? "usdt" : "primary", knownCost: true };
    }
    if (hasUsdtPrice && Number.isFinite(usdtBal) && usdtBal >= requiredUsdt) {
        return { canCover: true, wallet: "usdt", knownCost: true };
    }
    if (samePrimaryUnit || hasUsdtPrice) {
        return { canCover: false, wallet: null, knownCost: true };
    }
    return { canCover: null, wallet: null, knownCost: false };
}

function decodeBalanceStream(res) {
    const enc = String(res.headers?.["content-encoding"] || "").trim().toLowerCase();
    if (enc === "gzip" || enc === "x-gzip") return res.pipe(createGunzip());
    if (enc === "br") return res.pipe(createBrotliDecompress());
    if (enc === "deflate") return res.pipe(createInflate());
    return res;
}

function defaultHttpGetJson(urlStr, headers = {}, timeoutMs = DEFAULT_BALANCE_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const mod = url.protocol === "https:" ? httpsReq : httpReq;
        const req = mod(
            {
                hostname: url.hostname,
                port: url.port || (url.protocol === "https:" ? 443 : 80),
                path: url.pathname + url.search,
                method: "GET",
                family: 4,
                headers: { Accept: "application/json", "Accept-Encoding": "gzip, deflate, br", ...headers },
            },
            (res) => {
                const stream = decodeBalanceStream(res);
                const chunks = [];
                stream.on("data", (c) => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
                stream.on("error", (err) => reject(err));
                stream.on("end", () => {
                    const data = Buffer.concat(chunks).toString("utf8");
                    if (res.statusCode >= 400) {
                        return reject(new Error(`HTTP ${res.statusCode}`));
                    }
                    try {
                        resolve(JSON.parse(data));
                    } catch {
                        reject(new Error("Invalid JSON from provider"));
                    }
                });
            },
        );
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            reject(new Error("Timeout"));
        });
        req.on("error", (err) => reject(err));
        req.end();
    });
}

export function buildProviderBalanceKey(cfg) {
    return createHash("sha256")
        .update([
            cfg?.baseUrl || "",
            cfg?.apiFormat || "",
            cfg?.balanceEndpoint || "",
            cfg?.authMode || "",
            cfg?.customHeaders || "",
            cfg?.apiKey || "",
        ].join("\0"))
        .digest("hex");
}

export async function fetchProviderBalance(
    productOrConfig,
    { fetchJson = defaultHttpGetJson, timeoutMs = DEFAULT_BALANCE_TIMEOUT_MS } = {},
) {
    const cfg = parseApiCallConfig(productOrConfig);
    if (!cfg?.baseUrl || !cfg?.balanceEndpoint) return null;
    try {
        const url = appendProviderQueryAuth(`${cfg.baseUrl}${cfg.balanceEndpoint}`, cfg);
        const headers = buildProviderHeaders({ ...cfg, includeJsonContentType: false });
        const json = await fetchJson(url, headers, timeoutMs);
        return extractProviderBalance(json, { apiFormat: cfg.apiFormat });
    } catch {
        return null;
    }
}

export async function fetchProviderOrderCost(
    productOrConfig,
    quantity = 1,
    { fetchJson = defaultHttpGetJson, timeoutMs = DEFAULT_BALANCE_TIMEOUT_MS, foundProduct = null } = {},
) {
    const cfg = parseApiCallConfig(productOrConfig);
    if (!cfg) return null;
    const qty = Math.max(1, Math.floor(Number(quantity) || 1));

    try {
        let matched = foundProduct;
        if (!matched) {
            if (!cfg.baseUrl || !cfg.listEndpoint || (!cfg.providerProductId && !cfg.providerProductCode)) {
                return null;
            }
            const url = appendProviderQueryAuth(`${cfg.baseUrl}${cfg.listEndpoint}`, cfg);
            const headers = buildProviderHeaders({ ...cfg, includeJsonContentType: false });
            const json = await fetchJson(url, headers, timeoutMs);
            const list = extractProviderProductList(json);
            matched = findMatchingProviderProduct(list, {
                providerProductId: cfg.providerProductId,
                providerProductCode: cfg.providerProductCode,
                idField: cfg.idField,
            });
        }
        const unitInfo = extractProviderUnitCost(matched, { apiFormat: cfg.apiFormat });
        if (!unitInfo) return null;
        return {
            unitCost: unitInfo.unitCost,
            totalCost: unitInfo.unitCost * qty,
            unit: unitInfo.unit,
            ...(Number(unitInfo.unitCostUsdt) > 0
                ? {
                    unitCostUsdt: unitInfo.unitCostUsdt,
                    totalCostUsdt: Number((unitInfo.unitCostUsdt * qty).toFixed(6)),
                }
                : {}),
            foundProduct: matched,
        };
    } catch {
        return null;
    }
}

function getProviderHost(baseUrl = "") {
    try {
        return new URL(String(baseUrl || "")).hostname;
    } catch {
        return String(baseUrl || "").replace(/^https?:\/\//i, "").split("/")[0];
    }
}

function matchProviderEntry(providers = [], cfg = null) {
    if (!Array.isArray(providers) || !providers.length || !cfg) return null;
    if (cfg.providerId) {
        const byId = providers.find((p) => String(p?.id || "") === String(cfg.providerId));
        if (byId) return byId;
    }
    const base = String(cfg.baseUrl || "").trim().replace(/\/$/, "");
    if (!base) return null;
    return providers.find((p) => String(p?.baseUrl || "").trim().replace(/\/$/, "") === base) || null;
}

async function loadProviderSettingsList(prisma) {
    if (!prisma?.setting?.findUnique) return [];
    try {
        const s = await prisma.setting.findUnique({ where: { key: "api_providers" } });
        const parsed = s?.value ? JSON.parse(s.value) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function resolveProviderMetadata(prisma, cfg, providersList = null) {
    const providers = providersList ?? await loadProviderSettingsList(prisma);
    const matched = matchProviderEntry(providers, cfg);
    const host = getProviderHost(cfg?.baseUrl);
    return {
        providerName: String(matched?.name || host || "API Provider").trim(),
        balanceEndpoint: String(cfg?.balanceEndpoint || matched?.balanceEndpoint || "").trim(),
    };
}

function withEffectiveBalanceEndpoint(cfg, meta) {
    if (!cfg) return null;
    const balanceEndpoint = String(cfg.balanceEndpoint || meta?.balanceEndpoint || "").trim();
    return balanceEndpoint === cfg.balanceEndpoint ? cfg : { ...cfg, balanceEndpoint };
}

export async function notifyAdminProviderInsufficientBalance({
    prisma,
    telegram,
    order,
    product,
    config,
    errorMessage = "",
    balanceInfo = null,
    costInfo = null,
    fetchBalance = fetchProviderBalance,
    fetchCost = fetchProviderOrderCost,
} = {}) {
    const adminIds = getAdminIds();
    if (!telegram?.sendMessage || !adminIds.length || !order) {
        return { notified: false, sentCount: 0, balanceInfo: balanceInfo ?? null, costInfo: costInfo ?? null };
    }

    const cfg = parseApiCallConfig(config || product);
    const meta = await resolveProviderMetadata(prisma, cfg).catch(() => ({
        providerName: getProviderHost(cfg?.baseUrl) || "API Provider",
        balanceEndpoint: cfg?.balanceEndpoint || "",
    }));
    const effectiveCfg = withEffectiveBalanceEndpoint(cfg, meta);

    const [bal, cost, buyer, waitingCount] = await Promise.all([
        balanceInfo !== undefined && balanceInfo !== null
            ? Promise.resolve(balanceInfo)
            : (effectiveCfg ? fetchBalance(effectiveCfg).catch(() => null) : Promise.resolve(null)),
        costInfo !== undefined && costInfo !== null
            ? Promise.resolve(costInfo)
            : (effectiveCfg ? fetchCost(effectiveCfg, order?.quantity).catch(() => null) : Promise.resolve(null)),
        (prisma?.user?.findUnique && order?.userId)
            ? prisma.user.findUnique({ where: { id: order.userId } }).catch(() => null)
            : (prisma?.user?.findFirst && order?.odelegramId
                ? prisma.user.findFirst({ where: { telegramId: String(order.odelegramId) } }).catch(() => null)
                : Promise.resolve(null)),
        prisma?.order?.count
            ? prisma.order.count({
                where: { status: "PAID", deliveryWaitReason: PROVIDER_WAIT_BALANCE_REASON },
            }).catch(() => 0)
            : Promise.resolve(0),
    ]);

    const orderCode = formatOrderCode(order.id);
    const host = getProviderHost(effectiveCfg?.baseUrl);
    const providerLabel = meta.providerName && host && !meta.providerName.includes(host)
        ? `${meta.providerName} (${host})`
        : (meta.providerName || host || "API Provider");

    const buyerName = [buyer?.firstName, buyer?.lastName].filter(Boolean).join(" ").trim()
        || buyer?.username
        || "Khách hàng";
    const buyerUsername = buyer?.username ? ` (@${escapeHtml(buyer.username)})` : "";
    const tgId = String(order?.odelegramId || buyer?.telegramId || order?.chatId || "N/A");

    let text = `🚨 <b>HẾT SỐ DƯ NGUỒN API — CHỜ NẠP ĐỂ TỰ GIAO</b>\n`
        + `━━━━━━━━━━━━━━━━\n`
        + `🧾 <b>Mã đơn:</b> <code>${escapeHtml(orderCode)}</code>\n`
        + `📦 <b>Sản phẩm:</b> <b>${escapeHtml(product?.name || "Sản phẩm")}</b> × ${Number(order?.quantity || 1)}\n`
        + `💵 <b>Khách đã trả:</b> <b>${Number(order?.finalAmount || 0).toLocaleString("vi-VN")}đ</b> (${escapeHtml(order?.paymentMethod || "wallet")})\n`
        + `👤 <b>Khách hàng:</b> ${escapeHtml(buyerName)}${buyerUsername} — <code>${escapeHtml(tgId)}</code>\n\n`
        + `🌐 <b>Nguồn:</b> <b>${escapeHtml(providerLabel)}</b>\n`;

    if (bal?.accountLabel) {
        text += `🪪 <b>Tài khoản nguồn:</b> <code>${escapeHtml(bal.accountLabel)}</code>\n`;
    }
    if (bal) {
        text += `💰 <b>Số dư nguồn hiện tại:</b> <b>${escapeHtml(formatProviderBalanceDisplay(bal))}</b>\n`;
    } else {
        text += `💰 <b>Số dư nguồn hiện tại:</b> <i>Không đọc được (nguồn không hỗ trợ API số dư)</i>\n`;
    }
    if (cost) {
        text += `🧮 <b>Chi phí nguồn ước tính:</b> <b>${escapeHtml(formatProviderCostDisplay(cost, bal?.creditPriceVnd))}</b>\n`;
        const sameUnit = !bal?.unit || !cost.unit || bal.unit === cost.unit;
        if (bal && sameUnit && cost.totalCost > bal.balance) {
            const shortfall = cost.totalCost - bal.balance;
            const unit = cost.unit || bal.unit;
            let shortfallText = formatProviderAmount(shortfall, unit, bal.creditPriceVnd);
            if (Number(cost.totalCostUsdt) > 0) {
                const usdtBal = Number(bal.balanceUsdt) > 0 ? Number(bal.balanceUsdt) : 0;
                if (cost.totalCostUsdt > usdtBal) {
                    const shortfallUsdt = Number((cost.totalCostUsdt - usdtBal).toFixed(4));
                    shortfallText += ` (hoặc ${formatProviderAmount(shortfallUsdt, "USDT")})`;
                }
            }
            text += `📉 <b>Cần nạp thêm tối thiểu:</b> <b>${escapeHtml(shortfallText)}</b>\n`;
        }
    }
    if (waitingCount > 1) {
        text += `⏳ <b>Tổng đơn đang chờ nạp nguồn:</b> <b>${waitingCount} đơn</b>\n`;
    }
    if (errorMessage) {
        text += `⚠️ <b>Chi tiết lỗi:</b> <code>${escapeHtml(String(errorMessage).slice(0, 180))}</code>\n`;
    }
    text += `\n🤖 <i>Bot đang tự kiểm tra số dư nguồn định kỳ. Ngay khi bạn nạp đủ tiền, bot sẽ <b>TỰ ĐỘNG giao đơn</b> cho khách.</i>`;

    const buttons = [
        [{ text: "🔄 Kiểm tra & Giao ngay", callback_data: `ADMIN:API_RETRY_BAL:${order.id}` }],
    ];
    if (bal?.topupUrl && /^https?:\/\//i.test(bal.topupUrl)) {
        buttons.push([{ text: "💳 Mở trang nạp nguồn", url: bal.topupUrl }]);
    }
    if (order?.odelegramId) {
        buttons.push([{ text: "💬 Chat với khách", url: `tg://user?id=${order.odelegramId}` }]);
    }

    let sentCount = 0;
    for (const adminId of adminIds) {
        try {
            await telegram.sendMessage(adminId, text, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
                reply_markup: { inline_keyboard: buttons },
            });
            sentCount += 1;
        } catch (err) {
            console.error(`[api-balance] notify admin ${adminId} failed:`, err.message);
        }
    }

    return { notified: sentCount > 0, sentCount, balanceInfo: bal, costInfo: cost };
}

export async function notifyAdminAutoDeliveredAfterTopup({
    telegram,
    providerLabel,
    deliveredItems = [],
    remainingBalanceInfo = null,
    stillWaitingCount = 0,
} = {}) {
    const adminIds = getAdminIds();
    if (!telegram?.sendMessage || !adminIds.length || !deliveredItems.length) {
        return { sentCount: 0 };
    }

    const lines = deliveredItems.map(({ order, product }) => {
        const code = formatOrderCode(order.id);
        return `• <code>${escapeHtml(code)}</code> — <b>${escapeHtml(product?.name || "Sản phẩm")}</b> × ${Number(order?.quantity || 1)}`;
    });

    let text = `${iconOf("STATUS_SUCCESS")} <b>ĐÃ TỰ ĐỘNG GIAO ĐƠN SAU KHI NẠP NGUỒN</b>\n`
        + `━━━━━━━━━━━━━━━━\n`
        + `🌐 <b>Nguồn:</b> <b>${escapeHtml(providerLabel || "API Provider")}</b>\n`
        + `📦 <b>Số đơn đã giao:</b> <b>${deliveredItems.length}</b>\n\n`
        + `${lines.join("\n")}\n`;

    if (remainingBalanceInfo) {
        text += `\n💰 <b>Số dư nguồn còn lại:</b> <b>${escapeHtml(formatProviderBalanceDisplay(remainingBalanceInfo))}</b>`;
    }
    if (stillWaitingCount > 0) {
        text += `\n⏳ <b>Còn lại đang chờ nạp thêm:</b> <b>${stillWaitingCount} đơn</b>`;
    }

    let sentCount = 0;
    for (const adminId of adminIds) {
        try {
            await telegram.sendMessage(adminId, text, {
                parse_mode: "HTML",
                disable_web_page_preview: true,
            });
            sentCount += 1;
        } catch (err) {
            console.error(`[api-balance] notify auto-delivered to ${adminId} failed:`, err.message);
        }
    }
    return { sentCount };
}

export async function recoverWaitingBalanceOrdersOnce({
    prisma,
    telegram,
    deliver = null,
    fetchBalance = fetchProviderBalance,
    fetchCost = fetchProviderOrderCost,
    retryState = new Map(),
    now = Date.now(),
    batchSize = 20,
    maxAgeHours = 7 * 24,
} = {}) {
    const result = {
        found: 0,
        checkedProviders: 0,
        delivered: 0,
        outOfStock: 0,
        waiting: 0,
        skipped: 0,
        failed: 0,
    };
    if (!prisma?.order?.findMany) return result;

    const cutoff = new Date(now - Math.max(1, Number(maxAgeHours) || 7 * 24) * 60 * 60_000);
    const waitingOrders = await prisma.order.findMany({
        where: {
            status: "PAID",
            deliveryWaitReason: PROVIDER_WAIT_BALANCE_REASON,
            deliveryRef: { in: [null, ""] },
            createdAt: { gte: cutoff },
        },
        orderBy: { createdAt: "asc" },
        take: Math.max(1, Number(batchSize) || 20),
    });

    result.found = waitingOrders.length;
    if (!waitingOrders.length) return result;

    const deliverFn = deliver || (await import("./delivery.js")).deliverOrder;
    const providersList = await loadProviderSettingsList(prisma);

    const uniqueProductIds = [...new Set(waitingOrders.map((o) => o.productId).filter(Boolean))];
    const productMap = new Map();
    await Promise.all(
        uniqueProductIds.map(async (pid) => {
            const p = await prisma.product.findUnique({ where: { id: pid } }).catch(() => null);
            if (p) productMap.set(pid, p);
        }),
    );

    const groups = new Map();
    for (const order of waitingOrders) {
        if ((order.deliveryRef && String(order.deliveryRef).trim())
            || (order.deliveryContent && String(order.deliveryContent).trim())) {
            result.skipped += 1;
            continue;
        }
        const product = productMap.get(order.productId);
        const cfg = parseApiCallConfig(product);
        if (!product || product.deliveryMode !== "API_CALL" || !cfg || !cfg.baseUrl) {
            result.skipped += 1;
            continue;
        }
        const meta = await resolveProviderMetadata(prisma, cfg, providersList);
        const effectiveCfg = withEffectiveBalanceEndpoint(cfg, meta);
        const groupKey = buildProviderBalanceKey(effectiveCfg);
        if (!groups.has(groupKey)) {
            groups.set(groupKey, {
                effectiveCfg,
                providerLabel: meta.providerName || getProviderHost(effectiveCfg.baseUrl) || "API Provider",
                items: [],
            });
        }
        groups.get(groupKey).items.push({ order, product });
    }

    for (const group of groups.values()) {
        const { effectiveCfg, providerLabel, items } = group;
        const deliveredItems = [];
        let stillWaitingCount = 0;
        const productUnitCostCache = new Map();

        const getOrderCost = async (product, quantity) => {
            const qty = Math.max(1, Math.floor(Number(quantity) || 1));
            if (productUnitCostCache.has(product.id)) {
                const cached = productUnitCostCache.get(product.id);
                return cached
                    ? {
                        unitCost: cached.unitCost,
                        totalCost: cached.unitCost * qty,
                        unit: cached.unit,
                        ...(Number(cached.unitCostUsdt) > 0
                            ? {
                                unitCostUsdt: cached.unitCostUsdt,
                                totalCostUsdt: Number((cached.unitCostUsdt * qty).toFixed(6)),
                            }
                            : {}),
                    }
                    : null;
            }
            const prodCfg = withEffectiveBalanceEndpoint(parseApiCallConfig(product), { balanceEndpoint: effectiveCfg.balanceEndpoint });
            const fetched = await fetchCost(prodCfg, qty).catch(() => null);
            productUnitCostCache.set(
                product.id,
                fetched
                    ? {
                        unitCost: fetched.unitCost,
                        unit: fetched.unit,
                        ...(Number(fetched.unitCostUsdt) > 0 ? { unitCostUsdt: fetched.unitCostUsdt } : {}),
                    }
                    : null,
            );
            return fetched;
        };

        if (effectiveCfg.balanceEndpoint) {
            result.checkedProviders += 1;
            const balInfo = await fetchBalance(effectiveCfg).catch(() => null);
            if (!balInfo || balInfo.acceptingOrders === false) {
                result.waiting += items.length;
                continue;
            }

            let remainingBalance = balInfo.balance;
            let remainingBalanceUsdt = Number(balInfo.balanceUsdt) > 0 ? Number(balInfo.balanceUsdt) : 0;
            for (const { order, product } of items) {
                const prev = retryState.get(order.id);
                const usdtUnchanged = prev?.lastFailedBalanceUsdt == null
                    ? remainingBalanceUsdt <= 0
                    : remainingBalanceUsdt <= prev.lastFailedBalanceUsdt;
                if (prev?.nextAttemptAt > now
                    && (prev.lastFailedBalance == null || remainingBalance <= prev.lastFailedBalance)
                    && usdtUnchanged) {
                    result.waiting += 1;
                    stillWaitingCount += 1;
                    continue;
                }

                const costInfo = await getOrderCost(product, order.quantity);
                const simulatedBal = {
                    ...balInfo,
                    balance: remainingBalance,
                    ...(remainingBalanceUsdt > 0 ? { balanceUsdt: remainingBalanceUsdt } : { balanceUsdt: 0 }),
                };
                const coverage = evaluateProviderBalanceCoverage(simulatedBal, costInfo);
                if (coverage.knownCost) {
                    if (!coverage.canCover) {
                        result.waiting += 1;
                        stillWaitingCount += 1;
                        continue;
                    }
                } else {
                    const prevBal = order.providerBalanceAtFailure ?? prev?.lastFailedBalance ?? null;
                    const primaryUnchanged = remainingBalance <= 0 || (prevBal !== null && remainingBalance <= prevBal);
                    const hasUsdtTopup = remainingBalanceUsdt > (prev?.lastFailedBalanceUsdt ?? 0);
                    if (primaryUnchanged && !hasUsdtTopup) {
                        result.waiting += 1;
                        stillWaitingCount += 1;
                        continue;
                    }
                }

                try {
                    const delivery = await deliverFn({
                        prisma,
                        telegram,
                        order,
                        silentCustomerFailure: true,
                        skipAdminLowBalanceAlert: true,
                    });
                    retryState.delete(order.id);
                    if (delivery?.deliveryRef === "OUT_OF_STOCK") {
                        result.outOfStock += 1;
                    } else if (delivery?.skipped) {
                        result.skipped += 1;
                    } else {
                        result.delivered += 1;
                        deliveredItems.push({ order, product });
                        if (coverage.knownCost && costInfo) {
                            if (coverage.wallet === "usdt") {
                                const spentUsdt = costInfo.unit === "USDT" ? costInfo.totalCost : (costInfo.totalCostUsdt || 0);
                                remainingBalanceUsdt = Math.max(0, Number((remainingBalanceUsdt - spentUsdt).toFixed(6)));
                                if (balInfo.unit === "USDT") {
                                    remainingBalance = remainingBalanceUsdt;
                                }
                            } else {
                                remainingBalance = Math.max(0, remainingBalance - costInfo.totalCost);
                            }
                        }
                    }
                } catch (err) {
                    if (isApiCallInsufficientBalanceError(err)) {
                        const attempt = (prev?.attempt || 0) + 1;
                        retryState.set(order.id, {
                            attempt,
                            nextAttemptAt: now + FALLBACK_RETRY_BASE_MS,
                            lastFailedBalance: remainingBalance,
                            lastFailedBalanceUsdt: remainingBalanceUsdt,
                        });
                        result.waiting += 1;
                        stillWaitingCount += 1;
                    } else {
                        retryState.delete(order.id);
                        result.failed += 1;
                        console.warn(`[api-balance] auto-deliver failed for order ${order.id}: ${err.message}`);
                        sendLog("ERROR", `Auto-deliver chờ nạp nguồn thất bại\nĐơn: ${order.id}\nLỗi: ${err.message}`);
                    }
                }
            }

            if (deliveredItems.length > 0) {
                const latestBal = await fetchBalance(effectiveCfg).catch(() => null)
                    || {
                        ...balInfo,
                        balance: remainingBalance,
                        ...(remainingBalanceUsdt > 0 ? { balanceUsdt: remainingBalanceUsdt } : {}),
                    };
                await notifyAdminAutoDeliveredAfterTopup({
                    telegram,
                    providerLabel,
                    deliveredItems,
                    remainingBalanceInfo: latestBal,
                    stillWaitingCount,
                }).catch(() => {});
            }
        } else {
            for (const { order, product } of items) {
                const prev = retryState.get(order.id);
                if (prev?.nextAttemptAt > now) {
                    result.waiting += 1;
                    stillWaitingCount += 1;
                    continue;
                }
                try {
                    const delivery = await deliverFn({
                        prisma,
                        telegram,
                        order,
                        silentCustomerFailure: true,
                        skipAdminLowBalanceAlert: true,
                    });
                    retryState.delete(order.id);
                    if (delivery?.deliveryRef === "OUT_OF_STOCK") {
                        result.outOfStock += 1;
                    } else if (delivery?.skipped) {
                        result.skipped += 1;
                    } else {
                        result.delivered += 1;
                        deliveredItems.push({ order, product });
                    }
                } catch (err) {
                    if (isApiCallInsufficientBalanceError(err)) {
                        const attempt = (prev?.attempt || 0) + 1;
                        const delayMs = Math.min(FALLBACK_RETRY_MAX_MS, FALLBACK_RETRY_BASE_MS * attempt);
                        retryState.set(order.id, {
                            attempt,
                            nextAttemptAt: now + delayMs,
                            lastFailedBalance: null,
                        });
                        result.waiting += 1;
                        stillWaitingCount += 1;
                    } else {
                        retryState.delete(order.id);
                        result.failed += 1;
                        console.warn(`[api-balance] auto-deliver failed for order ${order.id}: ${err.message}`);
                        sendLog("ERROR", `Auto-deliver chờ nạp nguồn thất bại\nĐơn: ${order.id}\nLỗi: ${err.message}`);
                    }
                }
            }

            if (deliveredItems.length > 0) {
                await notifyAdminAutoDeliveredAfterTopup({
                    telegram,
                    providerLabel,
                    deliveredItems,
                    remainingBalanceInfo: null,
                    stillWaitingCount,
                }).catch(() => {});
            }
        }
    }

    return result;
}

export const DEFAULT_API_LOW_BALANCE_WARN_VND = 200_000;
export const DEFAULT_API_LOW_BALANCE_WARN_USDT = 5;
export const DEFAULT_API_LOW_BALANCE_WARN_CREDITS = 20;
const LOW_BALANCE_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 giờ

export async function getLowBalanceWarnConfig({ prisma, env = process.env } = {}) {
    const keys = [
        "API_LOW_BALANCE_WARN_ENABLED",
        "API_LOW_BALANCE_WARN_VND",
        "API_LOW_BALANCE_WARN_USDT",
        "API_LOW_BALANCE_WARN_CREDITS",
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
    const rawEnabled = dbMap.API_LOW_BALANCE_WARN_ENABLED ?? env.API_LOW_BALANCE_WARN_ENABLED ?? "true";
    const enabled = String(rawEnabled).trim().toLowerCase() !== "false";
    const toPos = (raw, fb) => {
        const n = Number(raw);
        return Number.isFinite(n) && n >= 0 ? n : fb;
    };
    return {
        enabled,
        warnVnd: toPos(dbMap.API_LOW_BALANCE_WARN_VND ?? env.API_LOW_BALANCE_WARN_VND, DEFAULT_API_LOW_BALANCE_WARN_VND),
        warnUsdt: toPos(dbMap.API_LOW_BALANCE_WARN_USDT ?? env.API_LOW_BALANCE_WARN_USDT, DEFAULT_API_LOW_BALANCE_WARN_USDT),
        warnCredits: toPos(dbMap.API_LOW_BALANCE_WARN_CREDITS ?? env.API_LOW_BALANCE_WARN_CREDITS, DEFAULT_API_LOW_BALANCE_WARN_CREDITS),
    };
}

export function isBalanceBelowWarnThreshold(bal, warnCfg = {}) {
    if (!bal || !Number.isFinite(Number(bal.balance))) return false;
    const warnVnd = Number(warnCfg.warnVnd ?? DEFAULT_API_LOW_BALANCE_WARN_VND);
    const warnUsdt = Number(warnCfg.warnUsdt ?? DEFAULT_API_LOW_BALANCE_WARN_USDT);
    const warnCredits = Number(warnCfg.warnCredits ?? DEFAULT_API_LOW_BALANCE_WARN_CREDITS);
    const unit = String(bal.unit || "").toUpperCase();
    const hasUsdtBackup = Number(bal.balanceUsdt) >= warnUsdt && warnUsdt > 0;

    if (unit === "CREDITS") {
        return warnCredits > 0 && Number(bal.balance) < warnCredits;
    }
    if (unit === "USDT" || unit === "USD") {
        return warnUsdt > 0 && Number(bal.balance) < warnUsdt;
    }
    if (unit === "VND" || unit === "") {
        if (hasUsdtBackup) return false;
        return warnVnd > 0 && Number(bal.balance) < warnVnd;
    }
    return false;
}

/**
 * Đọc số dư live cho toàn bộ API provider đang lưu (chạy song song, có cờ `lowBalance` & số SP đang bán).
 */
export async function fetchAllProviderBalances({
    prisma,
    fetchBalance = fetchProviderBalance,
    timeoutMs = DEFAULT_BALANCE_TIMEOUT_MS,
} = {}) {
    const [providers, warnCfg, apiProducts] = await Promise.all([
        loadProviderSettingsList(prisma),
        getLowBalanceWarnConfig({ prisma }),
        prisma?.product?.findMany
            ? prisma.product.findMany({
                where: { deliveryMode: "API_CALL", isActive: true },
                select: { id: true, payload: true },
            }).catch(() => [])
            : Promise.resolve([]),
    ]);

    const activeCountByProvider = new Map();
    for (const p of apiProducts || []) {
        try {
            const pid = String(JSON.parse(p.payload || "{}").providerId || "");
            if (pid) activeCountByProvider.set(pid, (activeCountByProvider.get(pid) || 0) + 1);
        } catch {}
    }

    const balances = await Promise.all(
        (providers || []).map(async (prov) => {
            const cfg = parseApiCallConfig(prov);
            const activeProducts = activeCountByProvider.get(String(prov.id)) || 0;
            if (!cfg?.balanceEndpoint) {
                return {
                    providerId: prov.id,
                    name: prov.name,
                    activeProducts,
                    supported: false,
                    balance: null,
                    display: "",
                    lowBalance: false,
                };
            }
            const bal = await fetchBalance(cfg, { timeoutMs }).catch(() => null);
            const lowBalance = bal ? isBalanceBelowWarnThreshold(bal, warnCfg) : false;
            return {
                providerId: prov.id,
                name: prov.name,
                activeProducts,
                supported: true,
                balance: bal,
                display: bal ? formatProviderBalanceDisplay(bal) : "",
                lowBalance,
                acceptingOrders: bal ? bal.acceptingOrders !== false : null,
            };
        }),
    );

    return { warnCfg, balances };
}

/**
 * Quét cảnh báo cạn ví sớm cho các nguồn API đang có sản phẩm mở bán.
 * Cooldown 6 giờ / provider và tự reset ngay khi admin nạp ví vượt ngưỡng.
 */
export async function checkProviderLowBalancesOnce({
    prisma,
    bot = null,
    fetchBalance = fetchProviderBalance,
    now = () => Date.now(),
    alertState = new Map(),
    cooldownMs = LOW_BALANCE_ALERT_COOLDOWN_MS,
    adminIds = undefined,
} = {}) {
    const summary = { checked: 0, low: 0, alerted: 0 };
    if (!prisma) return summary;

    const { warnCfg, balances } = await fetchAllProviderBalances({ prisma, fetchBalance });
    if (!warnCfg.enabled) return summary;

    const ts = now();
    const resolvedAdmins = adminIds ?? getAdminIds();

    for (const item of balances) {
        if (!item.supported || item.activeProducts <= 0 || !item.balance) continue;
        summary.checked += 1;
        const key = String(item.providerId);

        if (!item.lowBalance) {
            alertState.delete(key);
            continue;
        }
        summary.low += 1;
        const lastAlertAt = alertState.get(key) || 0;
        if (lastAlertAt > 0 && ts - lastAlertAt < cooldownMs) continue;

        alertState.set(key, ts);
        summary.alerted += 1;

        const unit = String(item.balance.unit || "VND").toUpperCase();
        const thresholdText = unit === "CREDITS"
            ? formatProviderAmount(warnCfg.warnCredits, "credits", item.balance.creditPriceVnd)
            : (unit === "USDT" || unit === "USD")
                ? formatProviderAmount(warnCfg.warnUsdt, "USDT")
                : formatProviderAmount(warnCfg.warnVnd, "VND");

        const text = (
            `⚠️ <b>CẢNH BÁO VÍ NGUỒN API SẮP CẠN</b>\n` +
            `━━━━━━━━━━━━━━━━\n` +
            `🌐 <b>Nguồn:</b> <b>${escapeHtml(item.name)}</b>\n` +
            `📦 <b>Sản phẩm đang mở bán:</b> <b>${item.activeProducts}</b> mã\n` +
            `💰 <b>Số dư hiện tại:</b> <b>${escapeHtml(item.display)}</b>\n` +
            `📉 <b>Ngưỡng cảnh báo:</b> dưới <b>${escapeHtml(thresholdText)}</b>\n\n` +
            `💡 <i>Hãy nạp thêm ví nguồn sớm để khách mua không bị gián đoạn. Nếu khách lỡ đặt khi ví nguồn cạn, bot sẽ giữ đơn ở trạng thái PAID (không hủy) và báo bạn nạp xong bấm Giao lại.</i>`
        );

        if (bot?.telegram && resolvedAdmins.length) {
            const buttons = item.balance?.topupUrl && /^https?:\/\//i.test(item.balance.topupUrl)
                ? { inline_keyboard: [[{ text: "💳 Mở trang nạp nguồn", url: item.balance.topupUrl }]] }
                : undefined;
            await Promise.allSettled(
                resolvedAdmins.map((id) =>
                    bot.telegram.sendMessage(id, text, {
                        parse_mode: "HTML",
                        disable_web_page_preview: true,
                        ...(buttons ? { reply_markup: buttons } : {}),
                    }),
                ),
            );
        }
        sendLog("WARN", `⚠️ Ví nguồn API sắp cạn: ${item.name} (${item.display} < ${thresholdText}, ${item.activeProducts} SP đang bán)`);
    }

    return summary;
}

export function startProviderLowBalanceWatcher({
    prisma,
    bot,
    intervalMs = 10 * 60 * 1000,
} = {}) {
    const alertState = new Map();
    let inFlight = false;
    let stopped = false;

    const run = async () => {
        if (stopped || inFlight) return null;
        inFlight = true;
        try {
            return await checkProviderLowBalancesOnce({ prisma, bot, alertState });
        } catch (err) {
            console.error("[api-low-balance] check failed:", err?.message || err);
            return null;
        } finally {
            inFlight = false;
        }
    };

    const safeInterval = Math.max(60_000, Number(intervalMs) || 10 * 60 * 1000);
    const timer = setInterval(run, safeInterval);
    timer.unref?.();

    const initialTimer = setTimeout(run, 45_000);
    initialTimer.unref?.();

    console.log(`[api-low-balance] Watcher started (interval=${Math.round(safeInterval / 60000)}m)`);
    return {
        runOnce: run,
        stop() {
            stopped = true;
            clearInterval(timer);
            clearTimeout(initialTimer);
        },
    };
}
