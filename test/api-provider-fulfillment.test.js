import test from "node:test";
import assert from "node:assert/strict";
import { extractApiAsyncFulfillmentMeta } from "../src/api-provider.js";
import {
    PROVIDER_ASYNC_STATUS,
    classifyCanbosoOrderStatus,
    pollCanbosoAsyncOrdersOnce,
} from "../src/api-provider-fulfillment.js";

function makeCanbosoOrder(overrides = {}) {
    return {
        id: "6b2e99000000000000000001",
        odelegramId: "700111222",
        chatId: "700111222",
        productId: "prod-yt-3m",
        quantity: 1,
        amount: 135000,
        discount: 0,
        finalAmount: 135000,
        currency: "VND",
        status: "DELIVERED",
        paymentMethod: "wallet",
        deliveryRef: "API_CALL",
        deliveryContent: "✅ Đơn hàng đã được tiếp nhận và đang xử lý!\nMã đơn nguồn: ORDERYT001",
        providerOrderCode: "ORDERYT001",
        providerOrderStatus: PROVIDER_ASYNC_STATUS.WAITING_SELLER,
        providerProductType: "slot",
        providerCustomerTarget: "buyer@gmail.com",
        providerCustomerInput: { email: "buyer@gmail.com" },
        couponId: null,
        createdAt: new Date("2026-12-25T06:00:00.000Z"),
        product: {
            id: "prod-yt-3m",
            name: "Slot Youtube Premium 3 Tháng BHF",
            deliveryMode: "API_CALL",
            payload: JSON.stringify({
                apiFormat: "canboso",
                baseUrl: "https://canboso.com",
                apiKey: "tgb_test_secret",
                authMode: "x-api-key",
                listEndpoint: "/api/v2/telegram-buyer/products",
                purchaseEndpoint: "/api/v2/telegram-buyer/purchase",
                balanceEndpoint: "/api/v2/telegram-buyer/balance",
                providerProductId: "6b07c88a3eee0b05f307a982",
                productType: "slot",
            }),
        },
        ...overrides,
    };
}

function makeFakePrisma(initialOrders = [], users = []) {
    const store = new Map(initialOrders.map((o) => [o.id, { ...o }]));
    return {
        store,
        order: {
            async findMany({ where }) {
                return [...store.values()].filter((o) => {
                    if (where?.providerOrderStatus && o.providerOrderStatus !== where.providerOrderStatus) return false;
                    if (where?.deliveryRef && o.deliveryRef !== where.deliveryRef) return false;
                    return true;
                });
            },
            async updateMany({ where, data }) {
                let count = 0;
                for (const o of store.values()) {
                    if (where?.id && o.id !== where.id) continue;
                    if (where?.providerOrderStatus && o.providerOrderStatus !== where.providerOrderStatus) continue;
                    Object.assign(o, data);
                    count += 1;
                }
                return { count };
            },
            async update({ where, data }) {
                const o = store.get(where.id);
                if (!o) throw new Error("Not found");
                Object.assign(o, data);
                return o;
            },
        },
        user: {
            async findMany() {
                return users;
            },
        },
    };
}

test("extractApiAsyncFulfillmentMeta nhận diện đơn waiting_seller và bỏ qua đơn đã hoàn tất", () => {
    const cfg = { apiFormat: "canboso", baseUrl: "https://canboso.com", productType: "slot" };
    assert.deepEqual(
        extractApiAsyncFulfillmentMeta({
            success: true,
            order: {
                orderCode: "ORD_WAIT_1",
                status: "paid",
                productType: "slot",
                customerEmail: "user@gmail.com",
                fulfillmentStatus: "waiting_seller",
            },
        }, cfg),
        {
            providerFormat: "canboso",
            providerOrderCode: "ORD_WAIT_1",
            providerOrderStatus: "WAITING_SELLER",
            providerProductType: "slot",
            providerCustomerTarget: "user@gmail.com",
        },
    );

    // Đã completed ngay -> null (không cần poll)
    assert.equal(
        extractApiAsyncFulfillmentMeta({
            success: true,
            order: { orderCode: "ORD_DONE_1", status: "completed", productType: "account" },
        }, cfg),
        null,
    );

    // Đã invited ngay -> null
    assert.equal(
        extractApiAsyncFulfillmentMeta({
            success: true,
            order: { orderCode: "ORD_INV_1", status: "completed", fulfillmentStatus: "invited", productType: "slot" },
        }, cfg),
        null,
    );

    // Không phải canboso -> null
    assert.equal(
        extractApiAsyncFulfillmentMeta({
            success: true,
            order: { orderCode: "ORD_OTHER", status: "paid", fulfillmentStatus: "waiting_seller" },
        }, { apiFormat: "telehub" }),
        null,
    );
});

test("classifyCanbosoOrderStatus phân loại chuẩn các trạng thái đơn Canboso", () => {
    assert.equal(classifyCanbosoOrderStatus({ status: "completed" }), "COMPLETED");
    assert.equal(classifyCanbosoOrderStatus({ status: "delivered" }), "COMPLETED");
    assert.equal(classifyCanbosoOrderStatus({ status: "paid" }), "WAITING");
    assert.equal(classifyCanbosoOrderStatus({ status: "pending" }), "WAITING");
    assert.equal(classifyCanbosoOrderStatus({ status: "canceled" }), "CANCELED");
    assert.equal(classifyCanbosoOrderStatus({ status: "cancelled" }), "CANCELED");
    assert.equal(classifyCanbosoOrderStatus({ status: "refunded" }), "CANCELED");
    assert.equal(classifyCanbosoOrderStatus({ status: "failed" }), "CANCELED");
});

test("pollCanbosoAsyncOrdersOnce: 0 đơn chờ -> 0 HTTP call", async () => {
    let calls = 0;
    const prisma = makeFakePrisma([]);
    const res = await pollCanbosoAsyncOrdersOnce({
        prisma,
        fetchOrdersJson: async () => { calls += 1; return { statusCode: 200, json: { success: true, orders: [] } }; },
        sendLogFn: () => {},
    });
    assert.equal(calls, 0);
    assert.equal(res.checked, 0);
});

test("pollCanbosoAsyncOrdersOnce: đơn hoàn tất -> báo khách kèm link YouTube Family và idempotent ở lượt sau", async () => {
    const order = makeCanbosoOrder();
    const prisma = makeFakePrisma([order], [{ telegramId: "700111222", language: "vi" }]);
    const sentMessages = [];
    const bot = {
        telegram: {
            async sendMessage(chatId, text) {
                sentMessages.push({ chatId, text });
            },
        },
    };
    const seenHeaders = [];
    const fetchOrdersJson = async (url, headers) => {
        seenHeaders.push({ url, headers });
        return {
            statusCode: 200,
            json: {
                success: true,
                orders: [{
                    orderCode: "ORDERYT001",
                    productName: "Slot Youtube Premium 3 Tháng BHF",
                    status: "completed",
                    quantity: 1,
                    deliveredAt: "2026-12-25T06:10:00.000Z",
                }],
            },
        };
    };

    const nowMs = new Date("2026-12-25T06:12:00.000Z").getTime();
    const res1 = await pollCanbosoAsyncOrdersOnce({
        prisma,
        bot,
        fetchOrdersJson,
        sendLogFn: () => {},
        now: () => nowMs,
        adminIds: ["999000"],
    });
    assert.equal(res1.completed, 1);
    assert.equal(seenHeaders.length, 1);
    assert.equal(seenHeaders[0].headers["x-buyer-key"], "tgb_test_secret");
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].chatId, "700111222");
    assert.match(sentMessages[0].text, /g\.co\/yourfamily/);
    assert.match(sentMessages[0].text, /buyer@gmail\.com/);
    assert.equal(prisma.store.get(order.id).providerOrderStatus, PROVIDER_ASYNC_STATUS.COMPLETED);
    assert.match(prisma.store.get(order.id).deliveryContent, /Đã hoàn tất bởi nhà cung cấp/);

    // Chạy lại lần 2 -> 0 đơn chờ, không gửi trùng DM
    const res2 = await pollCanbosoAsyncOrdersOnce({
        prisma,
        bot,
        fetchOrdersJson,
        sendLogFn: () => {},
        now: () => nowMs + 90_000,
        adminIds: ["999000"],
    });
    assert.equal(res2.checked, 0);
    assert.equal(sentMessages.length, 1);
});

test("pollCanbosoAsyncOrdersOnce: đơn bị Canboso hủy/hoàn -> tự hoàn ví, nhả coupon, báo khách & admin", async () => {
    const order = makeCanbosoOrder({
        id: "6b2e99000000000000000002",
        providerOrderCode: "ORDERCAN02",
        couponId: "cp-1",
        paymentMethod: "vietqr",
        finalAmount: 233000,
    });
    const prisma = makeFakePrisma([order], [{ telegramId: "700111222", language: "vi" }]);
    const sentMessages = [];
    const bot = {
        telegram: {
            async sendMessage(chatId, text) {
                sentMessages.push({ chatId, text });
            },
        },
    };
    const refunds = [];
    const releasedCoupons = [];

    const res = await pollCanbosoAsyncOrdersOnce({
        prisma,
        bot,
        fetchOrdersJson: async (url) => {
            if (url.includes("orderCode=")) {
                return {
                    statusCode: 200,
                    json: { success: true, orders: [{ orderCode: "ORDERCAN02", status: "refunded" }] },
                };
            }
            // Không nằm trong 10 đơn gần nhất -> buộc fallback ?orderCode=...
            return { statusCode: 200, json: { success: true, orders: [] } };
        },
        refundFn: async (tgId, amount, orderId, desc) => {
            refunds.push({ tgId, amount, orderId, desc });
            return { success: true };
        },
        releaseCouponFn: async (orderId) => {
            releasedCoupons.push(orderId);
        },
        sendLogFn: () => {},
        now: () => new Date("2026-12-25T06:20:00.000Z").getTime(),
        adminIds: ["999000"],
    });

    assert.equal(res.refunded, 1);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount, 233000);
    assert.deepEqual(releasedCoupons, [order.id]);
    const saved = prisma.store.get(order.id);
    assert.equal(saved.status, "CANCELED");
    assert.equal(saved.deliveryRef, "PROVIDER_CANCELED");
    assert.equal(saved.providerOrderStatus, PROVIDER_ASYNC_STATUS.CANCELED_REFUNDED);
    assert.equal(sentMessages.length, 2); // 1 customer + 1 admin
    assert.match(sentMessages[0].text, /233\.000đ/);
    assert.equal(sentMessages[1].chatId, "999000");
});

test("pollCanbosoAsyncOrdersOnce: lỗi hoàn ví trả cờ về WAITING_SELLER; HTTP 429 backoff; quá 48h -> TIMEOUT báo admin", async () => {
    const orderErr = makeCanbosoOrder({ id: "6b2e99000000000000000003", providerOrderCode: "ORD_ERR_REFUND" });
    const prismaErr = makeFakePrisma([orderErr]);
    const resErr = await pollCanbosoAsyncOrdersOnce({
        prisma: prismaErr,
        fetchOrdersJson: async () => ({
            statusCode: 200,
            json: { success: true, orders: [{ orderCode: "ORD_ERR_REFUND", status: "canceled" }] },
        }),
        refundFn: async () => ({ success: false, error: "db_busy" }),
        sendLogFn: () => {},
        now: () => new Date("2026-12-25T06:30:00.000Z").getTime(),
        adminIds: [],
    });
    assert.equal(resErr.refunded, 0);
    assert.equal(prismaErr.store.get(orderErr.id).providerOrderStatus, PROVIDER_ASYNC_STATUS.WAITING_SELLER);

    // Rate-limit 429 backoff
    const backoffMap = new Map();
    let httpCalls = 0;
    const t0 = new Date("2026-12-25T06:30:00.000Z").getTime();
    const res429 = await pollCanbosoAsyncOrdersOnce({
        prisma: prismaErr,
        fetchOrdersJson: async () => {
            httpCalls += 1;
            return { statusCode: 429, retryAfterSec: 120, json: null };
        },
        backoffMap,
        sendLogFn: () => {},
        now: () => t0,
    });
    assert.equal(res429.rateLimited, 1);
    assert.equal(httpCalls, 1);
    const resSkipped = await pollCanbosoAsyncOrdersOnce({
        prisma: prismaErr,
        fetchOrdersJson: async () => {
            httpCalls += 1;
            return { statusCode: 200, json: { success: true, orders: [] } };
        },
        backoffMap,
        sendLogFn: () => {},
        now: () => t0 + 30_000,
    });
    assert.equal(resSkipped.rateLimited, 1);
    assert.equal(httpCalls, 1); // không gọi thêm trong thời gian backoff

    // Quá 48h -> TIMEOUT, không tự hoàn tiền, báo admin
    const staleOrder = makeCanbosoOrder({
        id: "6b2e99000000000000000004",
        providerOrderCode: "ORD_STALE_48H",
        createdAt: new Date("2026-12-20T00:00:00.000Z"),
    });
    const prismaStale = makeFakePrisma([staleOrder]);
    const adminDms = [];
    const resTimeout = await pollCanbosoAsyncOrdersOnce({
        prisma: prismaStale,
        bot: { telegram: { async sendMessage(id, text) { adminDms.push({ id, text }); } } },
        fetchOrdersJson: async () => { throw new Error("should not call HTTP on timeout"); },
        sendLogFn: () => {},
        now: () => new Date("2026-12-25T06:30:00.000Z").getTime(),
        adminIds: ["999000"],
    });
    assert.equal(resTimeout.timedOut, 1);
    assert.equal(prismaStale.store.get(staleOrder.id).providerOrderStatus, PROVIDER_ASYNC_STATUS.TIMEOUT);
    assert.equal(adminDms.length, 1);
    assert.match(adminDms[0].text, /ORD_STALE_48H/);
});
