import test, { mock } from "node:test";
import assert from "node:assert/strict";

const url = (p) => new URL(p, import.meta.url).href;

const mockUsers = [
    { telegramId: "1001" },
    { telegramId: "1002" },
];
const mockSettings = new Map();
const mockProducts = [
    {
        id: "prod-api-1",
        name: "CHAT GPT PLUS API",
        categoryId: "cat-visible",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider.example.com",
            listEndpoint: "/api/v1/products",
            providerProductCode: "gpt-plus",
            stockField: "stock",
        }),
        imageFileId: null,
        imageUrl: null,
        isActive: true,
        unlisted: false,
    },
    {
        id: "prod-api-hidden-cat",
        name: "HIDDEN CAT PRODUCT",
        categoryId: "cat-hidden",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider.example.com",
            listEndpoint: "/api/v1/products",
            providerProductCode: "hidden-1",
            stockField: "stock",
        }),
        imageFileId: null,
        imageUrl: null,
        isActive: true,
        unlisted: false,
    },
];

const prismaStub = {
    user: {
        async findMany() {
            return mockUsers;
        },
        async update() {
            return {};
        },
    },
    product: {
        async findMany() {
            return mockProducts;
        },
    },
    setting: {
        async findMany({ where } = {}) {
            const want = where?.key?.in;
            const rows = Array.from(mockSettings.entries()).map(([key, value]) => ({ key, value }));
            return want ? rows.filter((r) => want.includes(r.key)) : rows;
        },
        async findUnique({ where } = {}) {
            if (!where?.key || !mockSettings.has(where.key)) return null;
            return { key: where.key, value: mockSettings.get(where.key) };
        },
        async upsert({ where, update, create } = {}) {
            const key = where?.key || create?.key;
            const value = mockSettings.has(key) ? update?.value : create?.value;
            mockSettings.set(key, String(value ?? ""));
            return { key, value: mockSettings.get(key) };
        },
    },
};

mock.module(url("../src/db.js"), {
    exports: { prisma: prismaStub },
});

mock.module(url("../src/lib/prisma.js"), {
    exports: { default: prismaStub, prisma: prismaStub },
});

const {
    RESTOCK_SNAPSHOT_SETTING_KEY,
    evaluateApiStockSnapshots,
    getApiStockNotifyConfig,
    invalidateApiStockNotifyConfig,
    notifyAdminsApiRestock,
    pollApiStockRestockOnce,
} = await import("../src/api-provider-restock.js");
const { broadcastStockNotify } = await import("../src/broadcast.js");

test("evaluateApiStockSnapshots: lần đầu chỉ lưu baseline, không báo; chỉ báo khi tồn kho tăng >= minIncrease", () => {
    const products = [{ id: "p1", name: "SP 1" }, { id: "p2", name: "SP 2" }];

    // Lượt 1: chưa có snapshot -> lưu baseline, không phát restock
    const r1 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p1", 10], ["p2", 0]]),
        prevSnapshot: {},
        minIncrease: 5,
        now: 1000,
    });
    assert.equal(r1.changed, true);
    assert.equal(r1.restocked.length, 0);
    assert.equal(r1.nextSnapshot.p1.stock, 10);
    assert.equal(r1.nextSnapshot.p2.stock, 0);

    // Lượt 2: p1 tăng +2 (< 5) -> giữ baseline 10; p2 tăng +5 (0 -> 5 >= 5) -> báo lên hàng
    const r2 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p1", 12], ["p2", 5]]),
        prevSnapshot: r1.nextSnapshot,
        minIncrease: 5,
        now: 2000,
    });
    assert.equal(r2.restocked.length, 1);
    assert.equal(r2.restocked[0].product.id, "p2");
    assert.equal(r2.restocked[0].previousStock, 0);
    assert.equal(r2.restocked[0].currentStock, 5);
    assert.equal(r2.restocked[0].addedCount, 5);
    assert.equal(r2.nextSnapshot.p1.stock, 10);

    // Lượt 3: p1 tăng tiếp lên 15 (tổng +5 so với baseline 10) -> báo lên hàng +5
    const r3 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p1", 15], ["p2", 3]]),
        prevSnapshot: r2.nextSnapshot,
        minIncrease: 5,
        now: 3000,
    });
    assert.equal(r3.restocked.length, 1);
    assert.equal(r3.restocked[0].product.id, "p1");
    assert.equal(r3.restocked[0].addedCount, 5);
    assert.equal(r3.nextSnapshot.p2.stock, 3); // giảm tồn thì cập nhật mốc xuống 3

    // Lượt 4: provider lỗi trả null -> giữ nguyên snapshot, không báo giả khi hồi lại
    const r4 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p1", null], ["p2", null]]),
        prevSnapshot: r3.nextSnapshot,
        minIncrease: 5,
        now: 4000,
    });
    assert.equal(r4.changed, false);
    assert.equal(r4.restocked.length, 0);
    assert.equal(r4.nextSnapshot.p1.stock, 15);
    assert.equal(r4.nextSnapshot.p2.stock, 3);
});

test("pollApiStockRestockOnce: lọc danh mục ẩn, gửi cả khách hàng và Admin khi API tăng hàng (mỗi 30s)", async () => {
    mockSettings.clear();
    invalidateApiStockNotifyConfig();

    const adminMessages = [];
    const customerMessages = [];
    const bot = {
        botInfo: { username: "TestShopBot" },
        telegram: {
            async sendMessage(chatId, text, extra) {
                adminMessages.push({ chatId, text, extra });
                return { message_id: 1 };
            },
        },
    };
    const broadcastMock = async (_bot, productName, productId, addedCount, currentStock, imageSource, opts) => {
        customerMessages.push({ productName, productId, addedCount, currentStock, imageSource, opts });
        return { sentCount: 2, failCount: 0, total: 2 };
    };

    const prevAdminIds = process.env.ADMIN_IDS;
    process.env.ADMIN_IDS = "9001,9002";
    try {
        const cfg = await getApiStockNotifyConfig({ prisma: prismaStub });
        assert.deepEqual(cfg, { enabled: true, minIncrease: 1, intervalSec: 30 });

        // Lượt 1: baseline = 0
        const first = await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async (prods) => {
                // Sản phẩm ở danh mục ẩn phải bị loại trước khi fetch
                assert.deepEqual(prods.map((p) => p.id), ["prod-api-1"]);
                return new Map([["prod-api-1", 0]]);
            },
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            broadcastNotify: broadcastMock,
        });
        assert.equal(first.checked, 1);
        assert.equal(first.restocked.length, 0);
        assert.equal(adminMessages.length, 0);
        assert.equal(customerMessages.length, 0);

        // Lượt 2: API lên thêm 12 sản phẩm (0 -> 12)
        const second = await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-api-1", 12]]),
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            broadcastNotify: broadcastMock,
        });
        assert.equal(second.restocked.length, 1);
        assert.equal(adminMessages.length, 2); // 2 admin IDs
        assert.match(adminMessages[0].text, /Nguồn API vừa lên hàng/);
        assert.match(adminMessages[0].text, /\+12/);
        assert.match(adminMessages[0].text, /12/);
        assert.equal(adminMessages[0].extra.reply_markup.inline_keyboard[0][0].url, "https://t.me/TestShopBot?start=product_prod-api-1");

        assert.equal(customerMessages.length, 1);
        assert.equal(customerMessages[0].productId, "prod-api-1");
        assert.equal(customerMessages[0].addedCount, 12);
        assert.equal(customerMessages[0].currentStock, 12);
        assert.deepEqual(customerMessages[0].opts, { unitLabel: "", showPlus: true });

        // Snapshot đã lưu xuống DB -> lần quét kế giữ nguyên 12 sẽ không gửi trùng
        const stored = JSON.parse(mockSettings.get(RESTOCK_SNAPSHOT_SETTING_KEY));
        assert.equal(stored["prod-api-1"].stock, 12);

        const third = await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-api-1", 12]]),
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            broadcastNotify: broadcastMock,
        });
        assert.equal(third.restocked.length, 0);
        assert.equal(adminMessages.length, 2);
        assert.equal(customerMessages.length, 1);
    } finally {
        if (prevAdminIds === undefined) delete process.env.ADMIN_IDS;
        else process.env.ADMIN_IDS = prevAdminIds;
    }
});

test("pollApiStockRestockOnce: tắt khi API_STOCK_NOTIFY_ENABLED=false", async () => {
    mockSettings.clear();
    mockSettings.set("API_STOCK_NOTIFY_ENABLED", "false");
    invalidateApiStockNotifyConfig();

    let fetched = false;
    const res = await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot: {},
        fetchStockCounts: async () => { fetched = true; return new Map(); },
    });
    assert.equal(res.disabled, true);
    assert.equal(fetched, false);
});

test("broadcastStockNotify: hỗ trợ wording +N cho hàng API và fallback sendMessage khi ảnh lỗi", async () => {
    const sentTexts = [];
    let photoCalls = 0;
    const bot = {
        botInfo: { username: "ShopBot" },
        telegram: {
            async sendPhoto() {
                photoCalls++;
                const err = new Error("Bad Request: wrong file identifier");
                err.code = 400;
                throw err;
            },
            async sendMessage(chatId, text, extra) {
                sentTexts.push({ chatId, text, extra });
                return { message_id: 1 };
            },
        },
    };

    const res = await broadcastStockNotify(
        bot,
        "API CHATGPT",
        "p-api",
        8,
        20,
        "https://broken.example.com/missing.png",
        { unitLabel: "", showPlus: true },
    );
    assert.equal(res.sentCount, 2);
    assert.equal(res.failCount, 0);
    assert.equal(photoCalls, 1); // ảnh 400 chỉ thử 1 lần rồi tự chuyển sendMessage cho các user sau
    assert.equal(sentTexts.length, 2);
    assert.match(sentTexts[0].text, /Thêm: <b>\+8<\/b>/);
    assert.doesNotMatch(sentTexts[0].text, /dòng/);
    assert.match(sentTexts[0].text, /Tồn kho hiện tại: <b>20<\/b>/);
});

test("notifyAdminsApiRestock gửi đủ ADMIN_IDS khi tồn kho tăng", async () => {
    const sent = [];
    const res = await notifyAdminsApiRestock({
        telegram: {
            async sendMessage(id, text) {
                sent.push({ id, text });
                return {};
            },
        },
        product: mockProducts[0],
        previousStock: 2,
        currentStock: 10,
        addedCount: 8,
        botUsername: "ShopBot",
        adminIds: ["111", "222"],
    });
    assert.equal(res.sentCount, 2);
    assert.match(sent[0].text, /provider\.example\.com/);
    assert.match(sent[0].text, /từ 2 → <b>10<\/b>/);
});
