import test, { mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { loggerExports } from "./helpers/logger-mock.js";

const url = (path) => new URL(path, import.meta.url).href;

process.env.ADMIN_IDS = "";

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

function makeDb({ baseUrl, orderExtra = {} }) {
    const product = {
        id: "prod-api-1",
        name: "GMAIL NEW LOG PHONE",
        deliveryMode: "API_CALL",
        price: 8000,
        payload: JSON.stringify({
            baseUrl,
            purchaseEndpoint: "/api/v1/orders",
            listEndpoint: "/api/v1/products",
            providerProductCode: "LAYMAIL",
            apiFormat: "teleshop",
            apiKey: "sk_test",
            authMode: "bearer",
        }),
    };
    const order = {
        id: "6b0fe309e6122409e18cad05",
        productId: product.id,
        userId: "user-1",
        odelegramId: "6422325178",
        chatId: "6422325178",
        quantity: 2,
        finalAmount: 16000,
        paymentMethod: "wallet",
        status: "PAID",
        deliveryRef: null,
        deliveryContent: null,
        deliveryError: null,
        deliveryRetryBlockedAt: null,
        ...orderExtra,
    };
    const matches = (where, row) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === "object" && Array.isArray(v.in)) return v.in.includes(row[k]);
        return row[k] === v;
    });
    return {
        order,
        prisma: {
            order: {
                async updateMany({ where, data }) {
                    if (!matches(where, order)) return { count: 0 };
                    Object.assign(order, data);
                    return { count: 1 };
                },
                async update({ data }) { Object.assign(order, data); return order; },
                async findUnique() { return { ...order }; },
            },
            product: { async findUnique() { return product; } },
            user: { async findUnique() { return { id: "user-1", language: "vi" }; } },
            setting: { async findFirst() { return null; } },
        },
    };
}

function makeTelegram() {
    const sent = [];
    return {
        sent,
        async sendMessage(chatId, text) { sent.push({ chatId, text }); },
        async sendDocument(chatId, doc) { sent.push({ chatId, doc }); },
    };
}

async function withMockProvider(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
        await fn(baseUrl);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test("deliverApiCall: HTTP 409 INSUFFICIENT_BALANCE nhả khóa API_CALL_WIP để Giao lại chạy ngay sau khi nạp tiền", async () => {
    let attempt = 0;
    await withMockProvider(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "1", code: "LAYMAIL", active: 1, stock: 10 }] }));
                return;
            }
            attempt += 1;
            if (attempt === 1) {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: false, error: "INSUFFICIENT_BALANCE", message: "Số dư không đủ." }));
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, data: ["mail1@gmail.com|p1", "mail2@gmail.com|p2"] }));
        },
        async (baseUrl) => {
            const { order, prisma } = makeDb({ baseUrl });
            const telegram = makeTelegram();

            await assert.rejects(
                () => deliverOrder({ prisma, telegram, order: { ...order } }),
                /INSUFFICIENT_BALANCE/,
            );

            assert.equal(order.status, "PAID");
            assert.equal(order.deliveryRef, null, "Phải nhả API_CALL_WIP khi provider từ chối INSUFFICIENT_BALANCE");
            assert.ok(order.deliveryError?.startsWith("api_call_rejected:"), order.deliveryError);
            assert.ok(order.deliveryRetryBlockedAt instanceof Date, "Giữ deliveryRetryBlockedAt tránh recovery spam khách");

            // Mô phỏng admin bấm GIAO LẠI sau khi đã nạp tiền vào provider
            order.deliveryRetryBlockedAt = null;
            order.deliveryError = null;
            const res = await deliverOrder({ prisma, telegram, order: { ...order } });

            assert.equal(res.deliveryRef, "API_CALL");
            assert.equal(attempt, 2);
            assert.equal(order.status, "DELIVERED");
            assert.equal(order.deliveryRef, "API_CALL");
            assert.equal(order.deliveryContent, "mail1@gmail.com|p1\nmail2@gmail.com|p2");
        },
    );
});

test("deliverApiCall: HTTP 500 mơ hồ giữ nguyên API_CALL_WIP và chặn tự gọi lại lần hai", async () => {
    let calls = 0;
    await withMockProvider(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "1", code: "LAYMAIL", active: 1, stock: 10 }] }));
                return;
            }
            calls += 1;
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("upstream error");
        },
        async (baseUrl) => {
            const { order, prisma } = makeDb({ baseUrl });
            const telegram = makeTelegram();

            await assert.rejects(
                () => deliverOrder({ prisma, telegram, order: { ...order } }),
                /HTTP 500/,
            );

            assert.equal(calls, 1);
            assert.equal(order.status, "PAID");
            assert.equal(order.deliveryRef, "API_CALL_WIP", "Lỗi 500 mơ hồ bắt buộc giữ API_CALL_WIP");
            assert.ok(order.deliveryError?.startsWith("api_call_ambiguous:"), order.deliveryError);

            const retry = await deliverOrder({ prisma, telegram, order: { ...order } });
            assert.equal(calls, 1, "Không được phép POST lần hai khi còn API_CALL_WIP");
            assert.equal(retry.blocked, true);
            assert.equal(retry.skipped, true);
        },
    );
});

test("deliverApiCall: provider hết hàng khi giao -> hủy đơn, hoàn ví và báo hết hàng", async () => {
    let postCalls = 0;
    await withMockProvider(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "1", code: "LAYMAIL", active: 1, stock: 0 }] }));
                return;
            }
            postCalls += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, data: ["should-not-happen"] }));
        },
        async (baseUrl) => {
            const { order, prisma } = makeDb({ baseUrl });
            const telegram = makeTelegram();

            const out = await deliverOrder({ prisma, telegram, order: { ...order } });
            assert.equal(postCalls, 0, "Không gọi POST mua khi catalog báo hết hàng");
            assert.equal(out.deliveryRef, "OUT_OF_STOCK");
            assert.equal(order.status, "CANCELED");
            assert.equal(order.deliveryRef, "OUT_OF_STOCK");
            assert.ok(telegram.sent.some((m) => String(m.text || "").includes("Hết hàng")));
        },
    );
});

test("deliverApiCall (mrdev): HTTP 402 insufficient_donate_credits nhả khóa WIP, retry thành công và giao mã G3M CDK", async () => {
    let attempt = 0;
    let sawBuyBody = null;
    let sawApiKey = "";

    await withMockProvider(
        (req, res) => {
            if (req.method === "GET" && req.url === "/api/v1/shop/products") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    ok: true,
                    products: [{ product: "gemini_3m_g3m", in_stock: true, available_quantity: 69 }],
                }));
                return;
            }
            sawApiKey = String(req.headers["x-api-key"] || "");
            let raw = "";
            req.on("data", (c) => { raw += c; });
            req.on("end", () => {
                sawBuyBody = JSON.parse(raw || "{}");
                attempt += 1;
                if (attempt === 1) {
                    res.writeHead(402, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({
                        ok: false,
                        error: "insufficient_donate_credits",
                        message: "Không đủ Credit Donate",
                    }));
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    ok: true,
                    order_id: "CDK3M-1",
                    data: {
                        cdks: ["G3M-1111-2222"],
                        redeem_url: "https://gemini.mrdev.cyou/cdk",
                    },
                }));
            });
        },
        async (baseUrl) => {
            const { order, prisma } = makeDb({ baseUrl });
            const origFindProduct = prisma.product.findUnique;
            const mrdevProduct = {
                ...(await origFindProduct()),
                id: "prod-mrdev-1",
                name: "CDK Gemini Pro 3 Tháng (Site Riêng)",
                price: 45000,
                payload: JSON.stringify({
                    baseUrl,
                    listEndpoint: "/api/v1/shop/products",
                    purchaseEndpoint: "/api/v1/shop/buy",
                    providerProductId: "gemini_3m_g3m",
                    providerProductCode: "gemini_3m_g3m",
                    apiFormat: "mrdev",
                    authMode: "x-api-key",
                    apiKey: "ggone_mock_secret",
                }),
            };
            prisma.product.findUnique = async () => mrdevProduct;
            order.productId = mrdevProduct.id;
            order.quantity = 1;
            order.finalAmount = 45000;
            const telegram = makeTelegram();

            await assert.rejects(
                () => deliverOrder({ prisma, telegram, order: { ...order } }),
                /HTTP 402/,
            );

            assert.equal(sawApiKey, "ggone_mock_secret");
            assert.deepEqual(sawBuyBody, { product: "gemini_3m_g3m", quantity: 1 });
            assert.equal(order.status, "PAID");
            assert.equal(order.deliveryRef, null, "402 insufficient_donate_credits phải nhả API_CALL_WIP");
            assert.ok(order.deliveryError?.startsWith("api_call_rejected:"), order.deliveryError);
            assert.ok(order.deliveryRetryBlockedAt instanceof Date);

            order.deliveryRetryBlockedAt = null;
            order.deliveryError = null;
            const res = await deliverOrder({ prisma, telegram, order: { ...order } });

            assert.equal(res.deliveryRef, "API_CALL");
            assert.equal(attempt, 2);
            assert.equal(order.status, "DELIVERED");
            assert.equal(order.deliveryContent, "G3M-1111-2222");
        },
    );
});
