import test, { mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { loggerExports } from "./helpers/logger-mock.js";

const url = (path) => new URL(path, import.meta.url).href;

process.env.ADMIN_IDS = "999000111";

mock.module(url("../src/gpt2api.js"), {
    namedExports: {
        isSafeApiKeyCreateFailure: () => false,
        async getConfig() { return { enabled: false }; },
        async getProfileConfig() { return { enabled: false }; },
        async createApiKey() { return { ok: false }; },
        async renewApiKey() { return { ok: false }; },
        invalidateKeyStatusCache() {},
        async getSourceProfileId() { return null; },
        isGpt2apiEnabledSync: () => false,
        invalidateGpt2apiConfig: () => {},
        warmGpt2apiConfig: async () => {},
        DEFAULT_MODELS: ["claude-opus-5"],
        async getProfiles() { return []; },
    },
});
mock.module(url("../src/apikey-store.js"), {
    namedExports: {
        KeySource: { GIFTCODE: "GIFTCODE", PURCHASE: "PURCHASE", ADMIN: "ADMIN" },
        async saveIssuedKey(entry) { return entry; },
    },
});
mock.module(url("../src/wallet.js"), {
    namedExports: {
        async refund() { return { success: true }; },
        async confirmDeposit() { return { success: false }; },
    },
});
mock.module(url("../src/referral.js"), { namedExports: { processReferralCommission: async () => ({}) } });
mock.module(url("../src/vip.js"), { namedExports: { addSpending: async () => ({}) } });
mock.module(url("../src/inventory.js"), {
    namedExports: { checkStock: async () => {}, invalidateStockCache: () => {} },
});
mock.module(url("../src/broadcast.js"), {
    namedExports: { broadcastNewOrder: async () => {}, maskBuyerName: (v) => v },
});
mock.module(url("../src/lib/logger.js"), { namedExports: loggerExports() });
mock.module(url("../src/shop-config.js"), {
    namedExports: {
        isOrderChannelNotifyEnabled: async () => false,
        getOrderNotifyChannel: async () => null,
        getSupportChannelUrlSync: () => "",
        invalidateShopConfig: () => {},
        getBankConfig: async () => ({}),
        getBankConfigSync: () => ({}),
        getSupportChannelUrl: async () => "",
        isOrderBotBroadcastEnabled: async () => false,
        getOrderExpireMinutes: async () => 10,
        getOrderExpireMinutesSync: () => 10,
        getCryptoConfigSync: () => ({}),
        getCryptoPayConfigSync: () => ({}),
        getSepayApiKey: async () => "",
        getSepayApiKeySync: () => "",
        getMaxDeposit: async () => 0,
        getDepositPresets: async () => [],
        getMiniAppUrl: async () => "",
        getMiniAppUrlSync: () => "",
        warmShopConfig: async () => {},
    },
});

const { deliverOrder } = await import("../src/delivery.js");
const { recoverWaitingBalanceOrdersOnce, PROVIDER_WAIT_BALANCE_REASON } = await import("../src/api-provider-balance.js");

function matchWhere(where = {}, row = {}) {
    return Object.entries(where).every(([k, v]) => {
        if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
            if ("in" in v) return v.in.includes(row[k]);
            if ("gte" in v) return new Date(row[k]).getTime() >= new Date(v.gte).getTime();
            if ("lte" in v) return new Date(row[k]).getTime() <= new Date(v.lte).getTime();
        }
        return row[k] === v;
    });
}

function makeFakeDb({ products = [], orders = [], providersSetting = [] }) {
    const productMap = new Map(products.map((p) => [p.id, p]));
    const orderList = orders.map((o) => ({ ...o }));
    const user = {
        id: "user-1",
        telegramId: "6422325178",
        username: "nguyenlinhtelegram",
        firstName: "Nguyễn",
        language: "vi",
        vipLevel: 3,
        balance: 0,
        totalSpent: 1000000,
    };

    return {
        orders: orderList,
        prisma: {
            order: {
                async findMany({ where = {}, orderBy = null, take = 50 } = {}) {
                    let rows = orderList.filter((o) => matchWhere(where, o));
                    if (orderBy?.createdAt === "asc") {
                        rows = rows.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
                    }
                    return rows.slice(0, take).map((o) => ({ ...o }));
                },
                async findUnique({ where }) {
                    const row = orderList.find((o) => o.id === where.id);
                    return row ? { ...row } : null;
                },
                async update({ where, data }) {
                    const row = orderList.find((o) => o.id === where.id);
                    if (!row) throw new Error("Order not found");
                    Object.assign(row, data, { updatedAt: new Date() });
                    return { ...row };
                },
                async updateMany({ where, data }) {
                    let count = 0;
                    for (const row of orderList) {
                        if (matchWhere(where, row)) {
                            Object.assign(row, data, { updatedAt: new Date() });
                            count += 1;
                        }
                    }
                    return { count };
                },
                async count({ where = {} } = {}) {
                    return orderList.filter((o) => matchWhere(where, o)).length;
                },
            },
            product: {
                async findUnique({ where }) {
                    return productMap.get(where.id) || null;
                },
            },
            user: {
                async findUnique({ where }) {
                    return where.id === user.id ? { ...user } : null;
                },
                async findFirst({ where }) {
                    return where.telegramId === user.telegramId ? { ...user } : null;
                },
            },
            setting: {
                async findUnique({ where }) {
                    if (where.key === "api_providers") {
                        return { key: "api_providers", value: JSON.stringify(providersSetting) };
                    }
                    return null;
                },
                async findFirst() {
                    return null;
                },
            },
        },
    };
}

function makeTelegram() {
    const sent = [];
    return {
        sent,
        async sendMessage(chatId, text, extra = {}) {
            sent.push({ chatId: String(chatId), text, extra });
        },
        async sendDocument(chatId, doc, extra = {}) {
            sent.push({ chatId: String(chatId), doc, extra });
        },
    };
}

async function withMockServer(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test("TeleShop: hết số dư báo admin + giữ đơn chờ, bỏ qua khi chưa đủ tiền, auto giao FIFO sau khi nạp", async () => {
    process.env.ADMIN_IDS = "999000111";
    let providerBalance = 10_000;
    let postCalls = 0;
    let balanceCalls = 0;
    const deliveredQuantities = [];

    await withMockServer(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/balance") {
                balanceCalls += 1;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    user: { nap_name: "HOTROVPLUS", balance: providerBalance },
                    balance: providerBalance,
                }));
                return;
            }
            if (req.method === "GET" && req.url === "/api/v1/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    data: [{ id: "1", code: "LAYMAIL", name: "GMAIL NEW LOG PHONE", price: 4500, active: 1, stock: 899 }],
                }));
                return;
            }
            if (req.method === "POST" && req.url === "/api/v1/orders") {
                let raw = "";
                req.on("data", (c) => { raw += c; });
                req.on("end", () => {
                    postCalls += 1;
                    const body = JSON.parse(raw || "{}");
                    const qty = Number(body.quantity || 1);
                    const cost = qty * 4500;
                    if (providerBalance < cost) {
                        res.writeHead(409, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: false, error: "INSUFFICIENT_BALANCE", message: "Số dư không đủ." }));
                        return;
                    }
                    providerBalance -= cost;
                    deliveredQuantities.push(qty);
                    const items = Array.from({ length: qty }, (_, i) => `mail${qty}_${i}@gmail.com|pass`);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ success: true, data: items }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        },
        async (baseUrl) => {
            const product = {
                id: "prod-teleshop-1",
                name: "GMAIL NEW LOG PHONE",
                deliveryMode: "API_CALL",
                price: 8000,
                payload: JSON.stringify({
                    providerId: "prov-1",
                    baseUrl,
                    listEndpoint: "/api/v1/products",
                    purchaseEndpoint: "/api/v1/orders",
                    providerProductCode: "LAYMAIL",
                    apiFormat: "teleshop",
                    apiKey: "sk_secret",
                    authMode: "bearer",
                }),
            };
            const baseOrder = {
                productId: product.id,
                userId: "user-1",
                odelegramId: "6422325178",
                chatId: "6422325178",
                paymentMethod: "wallet",
                status: "PAID",
                deliveryRef: null,
                deliveryContent: null,
                deliveryError: null,
                deliveryRetryBlockedAt: null,
                deliveryWaitReason: null,
                providerBalanceAtFailure: null,
            };
            const baseNow = Date.now();
            const db = makeFakeDb({
                products: [product],
                orders: [
                    { ...baseOrder, id: "6b127a72aed8c30f362d0a6e", quantity: 16, finalAmount: 115200, createdAt: new Date(baseNow - 3600_000) },
                    { ...baseOrder, id: "6b127aeeaed8c30f362d0a70", quantity: 10, finalAmount: 72000, createdAt: new Date(baseNow - 3400_000) },
                    { ...baseOrder, id: "6b1282bbaed8c30f362d0a7d", quantity: 9, finalAmount: 64800, createdAt: new Date(baseNow - 1800_000) },
                ],
                providersSetting: [{ id: "prov-1", name: "TeleShop (ShopMail247)", baseUrl }],
            });
            const telegram = makeTelegram();

            // 1. Cả 3 đơn mua thất bại do số dư nguồn chỉ có 10.000đ
            for (const o of db.orders) {
                await assert.rejects(() => deliverOrder({ prisma: db.prisma, telegram, order: { ...o } }), /INSUFFICIENT_BALANCE/);
            }
            assert.equal(postCalls, 3);
            for (const o of db.orders) {
                assert.equal(o.status, "PAID");
                assert.equal(o.deliveryRef, null);
                assert.equal(o.deliveryWaitReason, PROVIDER_WAIT_BALANCE_REASON);
                assert.equal(o.providerBalanceAtFailure, 10_000);
            }

            const adminAlerts = telegram.sent.filter((m) => m.chatId === "999000111");
            assert.equal(adminAlerts.length, 3);
            assert.match(adminAlerts[0].text, /HẾT SỐ DƯ NGUỒN API/);
            assert.match(adminAlerts[0].text, /TeleShop \(ShopMail247\)/);
            assert.match(adminAlerts[0].text, /10\.000đ/);
            assert.match(adminAlerts[0].text, /72\.000đ/);
            assert.match(adminAlerts[0].text, /62\.000đ/);
            assert.equal(adminAlerts[0].extra.reply_markup.inline_keyboard[0][0].callback_data, "ADMIN:API_RETRY_BAL:6b127a72aed8c30f362d0a6e");

            const customerWaits = telegram.sent.filter((m) => m.chatId === "6422325178");
            assert.equal(customerWaits.length, 3);
            assert.match(customerWaits[0].text, /đang chờ xử lý tự động/);

            // 2. Watcher chạy khi nguồn mới chỉ có 10.000đ -> KHÔNG gọi POST mua và KHÔNG spam thêm tin nhắn
            telegram.sent.length = 0;
            const retryState = new Map();
            const resLow = await recoverWaitingBalanceOrdersOnce({
                prisma: db.prisma,
                telegram,
                deliver: deliverOrder,
                retryState,
                now: Date.now(),
            });
            assert.equal(resLow.found, 3);
            assert.equal(resLow.waiting, 3);
            assert.equal(resLow.delivered, 0);
            assert.equal(postCalls, 3, "Chưa đủ tiền thì tuyệt đối không spam POST purchase");
            assert.equal(telegram.sent.length, 0, "Chưa đủ tiền thì không spam tin khách hay admin");

            // 3. Admin nạp tiền vào nguồn (tổng 310.000đ) -> watcher tự giao cả 3 đơn theo FIFO
            providerBalance = 310_000;
            const resTopup = await recoverWaitingBalanceOrdersOnce({
                prisma: db.prisma,
                telegram,
                deliver: deliverOrder,
                retryState,
                now: Date.now() + 20_000,
            });
            assert.equal(resTopup.delivered, 3);
            assert.equal(resTopup.waiting, 0);
            assert.deepEqual(deliveredQuantities, [16, 10, 9]);
            assert.equal(providerBalance, 152_500);

            for (const o of db.orders) {
                assert.equal(o.status, "DELIVERED");
                assert.equal(o.deliveryRef, "API_CALL");
                assert.equal(o.deliveryWaitReason, null);
                assert.equal(o.providerBalanceAtFailure, null);
                assert.equal(o.deliveryRetryBlockedAt, null);
                assert.equal(o.deliveryError, null);
                assert.ok(String(o.deliveryContent).includes("@gmail.com"));
            }

            // Admin nhận 1 tin tổng hợp xác nhận tự động giao + số dư còn lại 152.500đ
            const adminAutoSummary = telegram.sent.filter(
                (m) => m.chatId === "999000111" && String(m.text).includes("ĐÃ TỰ ĐỘNG GIAO ĐƠN SAU KHI NẠP NGUỒN"),
            );
            assert.equal(adminAutoSummary.length, 1);
            assert.match(adminAutoSummary[0].text, /362D0A6E/);
            assert.match(adminAutoSummary[0].text, /362D0A70/);
            assert.match(adminAutoSummary[0].text, /362D0A7D/);
            assert.match(adminAutoSummary[0].text, /152\.500đ/);
            assert.ok(balanceCalls >= 2);
        },
    );
});

test("mrdev: HTTP 402 thiếu credit báo admin kèm topup_url, chờ hết bảo trì & đủ credit rồi tự giao CDK", async () => {
    process.env.ADMIN_IDS = "999000111";
    let credits = 2;
    let acceptingOrders = true;
    let postCalls = 0;

    await withMockServer(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/me") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    ok: true,
                    username: "@mortal_vic",
                    usable_credits: credits,
                    donate_credits: credits,
                    credit_price_vnd: 5000,
                    topup_url: "https://gemini.mrdev.cyou/?uid=8548644671",
                    accepting_orders: acceptingOrders,
                    maintenance: false,
                }));
                return;
            }
            if (req.method === "GET" && req.url === "/api/v1/shop/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    ok: true,
                    products: [{ product: "gemini_3m_g3m", price_credits: 9, in_stock: true, available_quantity: 50 }],
                }));
                return;
            }
            if (req.method === "POST" && req.url === "/api/v1/shop/buy") {
                postCalls += 1;
                if (credits < 9) {
                    res.writeHead(402, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: "insufficient_donate_credits", message: "Không đủ Credit Donate" }));
                    return;
                }
                credits -= 9;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: true, data: { cdks: ["G3M-AUTO-9999"] } }));
                return;
            }
            res.writeHead(404);
            res.end();
        },
        async (baseUrl) => {
            const product = {
                id: "prod-mrdev-1",
                name: "CDK Gemini Pro 3 Tháng",
                deliveryMode: "API_CALL",
                price: 45000,
                payload: JSON.stringify({
                    providerId: "prov-mr",
                    baseUrl,
                    listEndpoint: "/api/v1/shop/products",
                    purchaseEndpoint: "/api/v1/shop/buy",
                    providerProductId: "gemini_3m_g3m",
                    providerProductCode: "gemini_3m_g3m",
                    apiFormat: "mrdev",
                    authMode: "x-api-key",
                    apiKey: "ggone_secret",
                }),
            };
            const db = makeFakeDb({
                products: [product],
                orders: [{
                    id: "6b1282bbaed8c30f362d0abc",
                    productId: product.id,
                    userId: "user-1",
                    odelegramId: "6422325178",
                    chatId: "6422325178",
                    quantity: 1,
                    finalAmount: 45000,
                    paymentMethod: "wallet",
                    status: "PAID",
                    deliveryRef: null,
                    deliveryContent: null,
                    deliveryError: null,
                    deliveryRetryBlockedAt: null,
                    deliveryWaitReason: null,
                    providerBalanceAtFailure: null,
                    createdAt: new Date(),
                }],
                providersSetting: [{ id: "prov-mr", name: "Gemini Shop (mrdev.cyou)", baseUrl }],
            });
            const telegram = makeTelegram();

            await assert.rejects(() => deliverOrder({ prisma: db.prisma, telegram, order: { ...db.orders[0] } }), /HTTP 402/);
            assert.equal(db.orders[0].deliveryWaitReason, PROVIDER_WAIT_BALANCE_REASON);
            assert.equal(db.orders[0].providerBalanceAtFailure, 2);

            const adminMsg = telegram.sent.find((m) => m.chatId === "999000111");
            assert.ok(adminMsg);
            assert.match(adminMsg.text, /2 credit/);
            assert.match(adminMsg.text, /9 credit/);
            assert.match(adminMsg.text, /7 credit/);
            assert.equal(adminMsg.extra.reply_markup.inline_keyboard[1][0].url, "https://gemini.mrdev.cyou/?uid=8548644671");

            // Chưa nạp đủ credit -> bỏ qua
            const retryState = new Map();
            let res = await recoverWaitingBalanceOrdersOnce({ prisma: db.prisma, telegram, deliver: deliverOrder, retryState });
            assert.equal(res.waiting, 1);
            assert.equal(postCalls, 1);

            // Đã nạp đủ credit nhưng provider tạm ngưng nhận đơn -> vẫn chờ, không POST
            credits = 20;
            acceptingOrders = false;
            res = await recoverWaitingBalanceOrdersOnce({ prisma: db.prisma, telegram, deliver: deliverOrder, retryState });
            assert.equal(res.waiting, 1);
            assert.equal(postCalls, 1);

            // Mở lại nhận đơn -> tự động giao
            acceptingOrders = true;
            res = await recoverWaitingBalanceOrdersOnce({ prisma: db.prisma, telegram, deliver: deliverOrder, retryState });
            assert.equal(res.delivered, 1);
            assert.equal(postCalls, 2);
            assert.equal(db.orders[0].status, "DELIVERED");
            assert.equal(db.orders[0].deliveryContent, "G3M-AUTO-9999");
            assert.equal(db.orders[0].deliveryWaitReason, null);
        },
    );
});

test("Standard provider không có balanceEndpoint dùng backoff im lặng và tự giao sau khi nạp", async () => {
    process.env.ADMIN_IDS = "999000111";
    let funded = false;
    let postCalls = 0;

    await withMockServer(
        (req, res) => {
            if (req.method === "POST" && req.url === "/orders") {
                postCalls += 1;
                if (!funded) {
                    res.writeHead(402, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "LOW_BALANCE", message: "Low balance" }));
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ content: "STD-KEY-1234" }));
                return;
            }
            res.writeHead(404);
            res.end();
        },
        async (baseUrl) => {
            const product = {
                id: "prod-std-1",
                name: "Standard API Item",
                deliveryMode: "API_CALL",
                price: 10000,
                payload: JSON.stringify({
                    baseUrl,
                    purchaseEndpoint: "/orders",
                    providerProductId: "SKU1",
                    apiFormat: "standard",
                    apiKey: "tok",
                }),
            };
            const db = makeFakeDb({
                products: [product],
                orders: [{
                    id: "6b1282bbaed8c30f362d0abd",
                    productId: product.id,
                    userId: "user-1",
                    odelegramId: "6422325178",
                    chatId: "6422325178",
                    quantity: 1,
                    finalAmount: 10000,
                    paymentMethod: "wallet",
                    status: "PAID",
                    deliveryRef: null,
                    deliveryContent: null,
                    deliveryError: null,
                    deliveryRetryBlockedAt: null,
                    deliveryWaitReason: null,
                    providerBalanceAtFailure: null,
                    createdAt: new Date(),
                }],
            });
            const telegram = makeTelegram();

            await assert.rejects(() => deliverOrder({ prisma: db.prisma, telegram, order: { ...db.orders[0] } }), /HTTP 402/);
            assert.equal(db.orders[0].deliveryWaitReason, PROVIDER_WAIT_BALANCE_REASON);
            telegram.sent.length = 0;

            const retryState = new Map();
            const r1 = await recoverWaitingBalanceOrdersOnce({ prisma: db.prisma, telegram, deliver: deliverOrder, retryState, now: 1_000 });
            assert.equal(r1.waiting, 1);
            assert.equal(postCalls, 2);
            assert.equal(telegram.sent.length, 0, "Retry ngầm không spam khách/admin");

            // Trong thời gian backoff 60s -> bỏ qua
            const r2 = await recoverWaitingBalanceOrdersOnce({ prisma: db.prisma, telegram, deliver: deliverOrder, retryState, now: 30_000 });
            assert.equal(r2.waiting, 1);
            assert.equal(postCalls, 2);

            // Nạp tiền xong & hết backoff -> giao tự động
            funded = true;
            const r3 = await recoverWaitingBalanceOrdersOnce({ prisma: db.prisma, telegram, deliver: deliverOrder, retryState, now: 65_000 });
            assert.equal(r3.delivered, 1);
            assert.equal(postCalls, 3);
            assert.equal(db.orders[0].status, "DELIVERED");
            assert.equal(db.orders[0].deliveryContent, "STD-KEY-1234");
        },
    );
});

test("An toàn: bỏ qua đơn đang có API_CALL_WIP, gỡ cờ chờ nếu lỗi 500 mơ hồ, và zero-call khi không có đơn chờ", async () => {
    process.env.ADMIN_IDS = "999000111";

    // Zero-order fast path
    const emptyDb = makeFakeDb({ products: [], orders: [] });
    let fetchBalCalls = 0;
    const emptyRes = await recoverWaitingBalanceOrdersOnce({
        prisma: emptyDb.prisma,
        telegram: makeTelegram(),
        fetchBalance: async () => { fetchBalCalls += 1; return { balance: 999999 }; },
    });
    assert.equal(emptyRes.found, 0);
    assert.equal(fetchBalCalls, 0);

    // WIP order is never retried; 500 error clears deliveryWaitReason and holds API_CALL_WIP
    let postCalls = 0;
    await withMockServer(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/balance") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ balance: 500000 }));
                return;
            }
            if (req.method === "GET" && req.url === "/api/v1/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "1", code: "LAYMAIL", price: 4500, active: 1, stock: 50 }] }));
                return;
            }
            postCalls += 1;
            res.writeHead(500);
            res.end("server error");
        },
        async (baseUrl) => {
            const product = {
                id: "prod-safe-1",
                name: "Safe Test",
                deliveryMode: "API_CALL",
                price: 8000,
                payload: JSON.stringify({
                    baseUrl,
                    listEndpoint: "/api/v1/products",
                    purchaseEndpoint: "/api/v1/orders",
                    providerProductCode: "LAYMAIL",
                    apiFormat: "teleshop",
                    apiKey: "sk_test",
                }),
            };
            const db = makeFakeDb({
                products: [product],
                orders: [
                    {
                        id: "6b1282bbaed8c30f362d0abe",
                        productId: product.id,
                        userId: "user-1",
                        odelegramId: "6422325178",
                        chatId: "6422325178",
                        quantity: 1,
                        finalAmount: 8000,
                        paymentMethod: "wallet",
                        status: "PAID",
                        deliveryRef: "API_CALL_WIP",
                        deliveryWaitReason: PROVIDER_WAIT_BALANCE_REASON,
                        createdAt: new Date(),
                    },
                    {
                        id: "6b1282bbaed8c30f362d0abf",
                        productId: product.id,
                        userId: "user-1",
                        odelegramId: "6422325178",
                        chatId: "6422325178",
                        quantity: 1,
                        finalAmount: 8000,
                        paymentMethod: "wallet",
                        status: "PAID",
                        deliveryRef: null,
                        deliveryWaitReason: PROVIDER_WAIT_BALANCE_REASON,
                        providerBalanceAtFailure: 0,
                        createdAt: new Date(),
                    },
                ],
            });
            const telegram = makeTelegram();

            const out = await recoverWaitingBalanceOrdersOnce({
                prisma: db.prisma,
                telegram,
                deliver: deliverOrder,
                retryState: new Map(),
            });
            assert.equal(out.found, 1, "Đơn có API_CALL_WIP phải bị loại ngay từ query");
            assert.equal(out.failed, 1);
            assert.equal(postCalls, 1);
            assert.equal(db.orders[1].deliveryRef, "API_CALL_WIP");
            assert.equal(db.orders[1].deliveryWaitReason, null);

            // Lần quét tiếp theo không còn đơn nào ở trạng thái chờ nạp nguồn
            const out2 = await recoverWaitingBalanceOrdersOnce({
                prisma: db.prisma,
                telegram,
                deliver: deliverOrder,
                retryState: new Map(),
            });
            assert.equal(out2.found, 0);
            assert.equal(postCalls, 1);
        },
    );
});

test("Bunnies Shop ví kép (VND + USDT): thiếu VND nhưng đủ USDT -> tự fallback sang USDT ngay & tự cứu đơn đang chờ", async () => {
    process.env.ADMIN_IDS = "999000111";
    let balanceVnd = 80_000;
    let balanceUsdt = 36_363_636_363_663;
    const postRequests = [];

    await withMockServer(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/profile") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    success: true,
                    data: {
                        id: 39,
                        username: "mortal_vic",
                        balance: balanceVnd,
                        balance_usdt: balanceUsdt,
                    },
                }));
                return;
            }
            if (req.method === "GET" && req.url === "/api/v1/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    success: true,
                    data: [
                        {
                            id: 2,
                            name: "CHATGPT PLUS UPI 120K/4.8$",
                            price: 120_000,
                            price_vnd: 120_000,
                            price_usdt: 4.8,
                            available_stock: 47,
                            available_currencies: ["VND", "USDT"],
                        },
                    ],
                }));
                return;
            }
            if (req.method === "POST" && req.url === "/api/v1/orders") {
                let raw = "";
                req.on("data", (c) => { raw += c; });
                req.on("end", () => {
                    const body = JSON.parse(raw || "{}");
                    postRequests.push({
                        idempotencyKey: req.headers["idempotency-key"],
                        body,
                    });
                    if (body.currency === "VND") {
                        res.writeHead(400, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: false, error: "Insufficient balance" }));
                        return;
                    }
                    if (body.currency === "USDT" && balanceUsdt >= 4.8 * (body.quantity || 1)) {
                        balanceUsdt -= 4.8 * (body.quantity || 1);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({
                            success: true,
                            data: {
                                order_id: 9001 + postRequests.length,
                                items: ["gptplus@example.com|pass123"],
                            },
                        }));
                        return;
                    }
                    res.writeHead(400, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ success: false, error: "Insufficient balance" }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        },
        async (baseUrl) => {
            const product = {
                id: "prod-bunnies-gpt",
                name: "CHATGPT PLUS UPI Full Warranty",
                deliveryMode: "API_CALL",
                price: 150_000,
                payload: JSON.stringify({
                    baseUrl,
                    apiFormat: "bunnies",
                    authMode: "bearer",
                    apiKey: "sk_live_bunnies",
                    listEndpoint: "/api/v1/products",
                    purchaseEndpoint: "/api/v1/orders",
                    providerProductId: "2",
                }),
            };

            // 1) Đơn mới: VND thiếu (80k < 120k), tự động fallback sang USDT trong cùng lần giao, không báo lỗi admin
            const dbNew = makeFakeDb({
                products: [product],
                orders: [
                    {
                        id: "6b24c9813e2489c57ac15d01",
                        productId: product.id,
                        userId: "user-1",
                        odelegramId: "6422325178",
                        chatId: "6422325178",
                        quantity: 1,
                        finalAmount: 150_000,
                        paymentMethod: "vietqr",
                        status: "PAID",
                        deliveryRef: null,
                        deliveryContent: null,
                        createdAt: new Date(),
                    },
                ],
            });
            const tgNew = makeTelegram();
            await deliverOrder({ prisma: dbNew.prisma, telegram: tgNew, order: dbNew.orders[0] });

            assert.equal(dbNew.orders[0].status, "DELIVERED");
            assert.equal(dbNew.orders[0].deliveryContent, "gptplus@example.com|pass123");
            assert.equal(postRequests.length, 2);
            assert.equal(postRequests[0].body.currency, "VND");
            assert.equal(postRequests[0].idempotencyKey, "viesop:6b24c9813e2489c57ac15d01");
            assert.equal(postRequests[1].body.currency, "USDT");
            assert.equal(postRequests[1].idempotencyKey, "viesop:6b24c9813e2489c57ac15d01:r1");
            assert.equal(
                tgNew.sent.some((m) => m.chatId === "999000111" && m.text.includes("HẾT SỐ DƯ NGUỒN API")),
                false,
                "Không được báo hết số dư cho admin khi ví USDT đủ",
            );

            // 2) Đơn cũ đang bị treo PROVIDER_INSUFFICIENT_BALANCE (như đơn 7AC15D8E): poller nhận biết ví USDT đủ -> tự giao ngay
            postRequests.length = 0;
            const dbWaiting = makeFakeDb({
                products: [product],
                orders: [
                    {
                        id: "6b24c9813e2489c57ac15d8e",
                        productId: product.id,
                        userId: "user-1",
                        odelegramId: "6422325178",
                        chatId: "6422325178",
                        quantity: 1,
                        finalAmount: 150_000,
                        paymentMethod: "vietqr",
                        status: "PAID",
                        deliveryRef: null,
                        deliveryContent: null,
                        apiCallAttempt: 1,
                        deliveryWaitReason: PROVIDER_WAIT_BALANCE_REASON,
                        providerBalanceAtFailure: 80_000,
                        createdAt: new Date(),
                    },
                ],
            });
            const tgWaiting = makeTelegram();
            const recovered = await recoverWaitingBalanceOrdersOnce({
                prisma: dbWaiting.prisma,
                telegram: tgWaiting,
                deliver: deliverOrder,
                retryState: new Map(),
            });

            assert.equal(recovered.delivered, 1);
            assert.equal(dbWaiting.orders[0].status, "DELIVERED");
            assert.equal(dbWaiting.orders[0].deliveryWaitReason, null);
            assert.equal(postRequests.length, 2);
            assert.equal(postRequests[0].idempotencyKey, "viesop:6b24c9813e2489c57ac15d8e:r1");
            assert.equal(postRequests[0].body.currency, "VND");
            assert.equal(postRequests[1].idempotencyKey, "viesop:6b24c9813e2489c57ac15d8e:r2");
            assert.equal(postRequests[1].body.currency, "USDT");
            const adminDoneMsg = tgWaiting.sent.find((m) => m.chatId === "999000111" && m.text.includes("ĐÃ TỰ ĐỘNG GIAO ĐƠN"));
            assert.ok(adminDoneMsg?.text.includes("USDT"), "Thông báo admin phải kèm số dư ví USDT");

            // 3) Khi cả 2 ví VND và USDT đều thiếu -> treo chờ nạp nguồn & hiển thị đủ cả 2 số dư
            balanceVnd = 80_000;
            balanceUsdt = 2;
            postRequests.length = 0;
            const dbBothLow = makeFakeDb({
                products: [product],
                orders: [
                    {
                        id: "6b24c9813e2489c57ac15d99",
                        productId: product.id,
                        userId: "user-1",
                        odelegramId: "6422325178",
                        chatId: "6422325178",
                        quantity: 1,
                        finalAmount: 150_000,
                        paymentMethod: "vietqr",
                        status: "PAID",
                        deliveryRef: null,
                        deliveryContent: null,
                        createdAt: new Date(),
                    },
                ],
            });
            const tgLow = makeTelegram();
            await assert.rejects(
                () => deliverOrder({ prisma: dbBothLow.prisma, telegram: tgLow, order: dbBothLow.orders[0] }),
                /Insufficient balance/,
            );
            assert.equal(postRequests.length, 2);
            assert.equal(dbBothLow.orders[0].status, "PAID");
            assert.equal(dbBothLow.orders[0].deliveryWaitReason, PROVIDER_WAIT_BALANCE_REASON);
            assert.equal(dbBothLow.orders[0].apiCallAttempt, 2);
            const lowAlert = tgLow.sent.find((m) => m.chatId === "999000111" && m.text.includes("HẾT SỐ DƯ NGUỒN API"));
            assert.ok(lowAlert?.text.includes("80.000đ / 2 USDT"));
            assert.ok(lowAlert?.text.includes("4.80 USDT"));
            assert.ok(lowAlert?.text.includes("2.80 USDT"));
        },
    );
});
