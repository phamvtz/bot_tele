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
    getApiStockRestockStatus,
    invalidateApiStockNotifyConfig,
    notifyAdminsApiRestock,
    notifyImportedApiProducts,
    notifyProductsPutOnSale,
    pollApiStockRestockOnce,
} = await import("../src/api-provider-restock.js");
const { broadcastStockNotify, broadcastLowStockNotify } = await import("../src/broadcast.js");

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
        assert.deepEqual(cfg, {
            enabled: true,
            minIncrease: 1,
            intervalSec: 30,
            cooldownSec: 180,
            lowStockEnabled: true,
            lowStockThreshold: 5,
            priceDriftEnabled: true,
            autoDisableOnLoss: false,
            autoSyncNameEnabled: true,
        });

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

test("pollApiStockRestockOnce: tắt khi cả API_STOCK_NOTIFY_ENABLED=false và LOW_STOCK_USER_NOTIFY_ENABLED=false; chỉ tắt nhập kho thì vẫn báo sắp hết hàng", async () => {
    mockSettings.clear();
    mockSettings.set("API_STOCK_NOTIFY_ENABLED", "false");
    mockSettings.set("LOW_STOCK_USER_NOTIFY_ENABLED", "false");
    invalidateApiStockNotifyConfig();

    let fetched = false;
    const res = await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot: {},
        fetchStockCounts: async () => { fetched = true; return new Map(); },
    });
    assert.equal(res.disabled, true);
    assert.equal(fetched, false);

    // Khi bật lại LOW_STOCK_USER_NOTIFY_ENABLED nhưng API_STOCK_NOTIFY_ENABLED vẫn tắt:
    // chỉ phát cảnh báo sắp hết hàng, không phát thông báo nhập kho
    mockSettings.set("LOW_STOCK_USER_NOTIFY_ENABLED", "true");
    invalidateApiStockNotifyConfig();
    const restockCalls = [];
    const lowAlerts = [];
    const bot = {
        botInfo: { username: "ShopBot" },
        telegram: { async sendMessage() { return {}; } },
    };
    const broadcastMock = async (_b, name) => { restockCalls.push(name); return { sentCount: 1 }; };
    const lowMock = async (_b, name, _id, stock) => { lowAlerts.push({ name, stock }); return { sentCount: 1 }; };

    await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot,
        fetchStockCounts: async () => new Map([["prod-api-1", 6]]),
        getHiddenCategories: async () => new Set(["cat-hidden"]),
        broadcastNotify: broadcastMock,
        broadcastLowStock: lowMock,
    });
    await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot,
        fetchStockCounts: async () => new Map([["prod-api-1", 10]]),
        getHiddenCategories: async () => new Set(["cat-hidden"]),
        broadcastNotify: broadcastMock,
        broadcastLowStock: lowMock,
    });
    await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot,
        fetchStockCounts: async () => new Map([["prod-api-1", 2]]),
        getHiddenCategories: async () => new Set(["cat-hidden"]),
        broadcastNotify: broadcastMock,
        broadcastLowStock: lowMock,
    });
    assert.equal(restockCalls.length, 0);
    assert.deepEqual(lowAlerts, [{ name: "CHAT GPT PLUS API", stock: 2 }]);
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

test("pollApiStockRestockOnce + dispatchState: gom đợt cooldown sản phẩm A không làm đói hàng đợi sản phẩm B và tự xả sau cooldown", async () => {
    mockSettings.clear();
    mockSettings.set("API_STOCK_NOTIFY_COOLDOWN_SEC", "180");
    invalidateApiStockNotifyConfig();

    const prodA = {
        id: "prod-gmail",
        name: "GMAIL API",
        categoryId: "cat-visible",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider-a.example.com",
            listEndpoint: "/api/v1/products",
            providerProductCode: "gmail",
            stockField: "stock",
        }),
        isActive: true,
        unlisted: false,
    };
    const prodB = {
        id: "prod-gpt",
        name: "CHAT GPT API",
        categoryId: "cat-visible",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider-b.example.com",
            listEndpoint: "/api/v1/telehub/products",
            providerProductId: "48",
            stockField: "stock",
        }),
        isActive: true,
        unlisted: false,
    };

    const backupProducts = mockProducts.slice();
    mockProducts.splice(0, mockProducts.length, prodA, prodB);

    const prevAdminIds = process.env.ADMIN_IDS;
    process.env.ADMIN_IDS = "9001";
    try {
        let fakeNow = 1_000_000;
        const adminLog = [];
        const broadcasts = [];
        const bot = {
            botInfo: { username: "ShopBot" },
            telegram: {
                async sendMessage(_id, text) {
                    adminLog.push(text);
                    return { message_id: 1 };
                },
            },
        };
        const broadcastMock = async (_bot, productName, productId, addedCount, currentStock) => {
            broadcasts.push({ productName, productId, addedCount, currentStock });
            return { sentCount: 1, failCount: 0, total: 1 };
        };

        const dispatchState = {
            lastDispatchedAt: new Map(),
            deferred: new Map(),
            activeProductId: null,
            queuedByProductId: new Map(),
        };
        const fifoQueue = [];
        const enqueueBroadcast = (item, makeRunner) => {
            fifoQueue.push({ item, makeRunner });
            dispatchState.queuedByProductId.set(item.product.id, { item, makeRunner });
        };

        // Baseline: A=0, B=0
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-gmail", 0], ["prod-gpt", 0]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            enqueueBroadcast,
            dispatchState,
            now: () => fakeNow,
        });
        assert.equal(fifoQueue.length, 0);

        // t=+30s: A tăng 0 -> 10 (phát ngay + vào cooldown)
        fakeNow += 30_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-gmail", 10], ["prod-gpt", 0]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            enqueueBroadcast,
            dispatchState,
            now: () => fakeNow,
        });
        assert.equal(fifoQueue.length, 1);
        assert.equal(fifoQueue[0].item.product.id, "prod-gmail");
        assert.equal(fifoQueue[0].item.addedCount, 10);

        // Giả lập A đang được broadcast (đã pop khỏi queue -> active)
        const activeJob = fifoQueue.shift();
        dispatchState.queuedByProductId.delete("prod-gmail");
        dispatchState.activeProductId = "prod-gmail";

        // t=+60s: A lại tăng liên tục 10 -> 25 và 25 -> 40 trong cooldown; B tăng 0 -> 5
        fakeNow += 30_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-gmail", 25], ["prod-gpt", 5]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            enqueueBroadcast,
            dispatchState,
            now: () => fakeNow,
        });

        fakeNow += 30_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-gmail", 40], ["prod-gpt", 5]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            enqueueBroadcast,
            dispatchState,
            now: () => fakeNow,
        });

        // B phải lên thẳng hàng đợi không bị 2 đợt gom của A chen trước
        assert.equal(fifoQueue.length, 1);
        assert.equal(fifoQueue[0].item.product.id, "prod-gpt");
        assert.equal(fifoQueue[0].item.addedCount, 5);
        assert.equal(dispatchState.deferred.get("prod-gmail")?.addedCount, 30);

        // Hoàn tất job A và B
        await activeJob.makeRunner(activeJob.item);
        dispatchState.activeProductId = null;
        const jobB = fifoQueue.shift();
        dispatchState.queuedByProductId.delete("prod-gpt");
        await jobB.makeRunner(jobB.item);

        // t > cooldown (180s kể từ lúc A phát ở t=1_030_000 -> tới 1_220_000): tự xả đợt gom của A (+30, tồn 38 sau khi bán 2)
        fakeNow = 1_220_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-gmail", 38], ["prod-gpt", 5]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            enqueueBroadcast,
            dispatchState,
            now: () => fakeNow,
        });

        assert.equal(fifoQueue.length, 1);
        assert.equal(fifoQueue[0].item.product.id, "prod-gmail");
        assert.equal(fifoQueue[0].item.addedCount, 30);
        assert.equal(fifoQueue[0].item.currentStock, 38);
        const flushed = fifoQueue.shift();
        dispatchState.queuedByProductId.delete("prod-gmail");
        await flushed.makeRunner(flushed.item);

        assert.deepEqual(broadcasts.map((b) => [b.productId, b.addedCount, b.currentStock]), [
            ["prod-gmail", 10, 10],
            ["prod-gpt", 5, 5],
            ["prod-gmail", 30, 38],
        ]);
        assert.equal(adminLog.length, 3);
    } finally {
        mockProducts.splice(0, mockProducts.length, ...backupProducts);
        if (prevAdminIds === undefined) delete process.env.ADMIN_IDS;
        else process.env.ADMIN_IDS = prevAdminIds;
    }
});

test("pollApiStockRestockOnce + dispatchState: bỏ qua xả đợt gom nếu tồn kho live đã về 0 trước khi hết cooldown", async () => {
    mockSettings.clear();
    mockSettings.set("API_STOCK_NOTIFY_COOLDOWN_SEC", "180");
    invalidateApiStockNotifyConfig();

    const prodA = {
        id: "prod-drop-zero",
        name: "DROP ZERO API",
        categoryId: "cat-visible",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider.example.com",
            listEndpoint: "/api/v1/products",
            providerProductCode: "drop0",
            stockField: "stock",
        }),
        isActive: true,
        unlisted: false,
    };

    const backupProducts = mockProducts.slice();
    mockProducts.splice(0, mockProducts.length, prodA);
    const prevAdminIds = process.env.ADMIN_IDS;
    process.env.ADMIN_IDS = "9001";

    try {
        let fakeNow = 2_000_000;
        const broadcasts = [];
        const bot = {
            botInfo: { username: "ShopBot" },
            telegram: { async sendMessage() { return {}; } },
        };
        const broadcastMock = async (_bot, productName, productId, addedCount, currentStock) => {
            broadcasts.push({ productName, productId, addedCount, currentStock });
            return { sentCount: 1, failCount: 0, total: 1 };
        };
        const dispatchState = {
            lastDispatchedAt: new Map(),
            deferred: new Map(),
            activeProductId: null,
            queuedByProductId: new Map(),
        };

        // Baseline 0 -> +5 phát ngay
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-drop-zero", 0]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            dispatchState,
            now: () => fakeNow,
        });
        fakeNow += 30_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-drop-zero", 5]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            dispatchState,
            now: () => fakeNow,
        });
        assert.equal(broadcasts.length, 1);

        // Tăng thêm trong cooldown -> deferred
        fakeNow += 30_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-drop-zero", 12]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            dispatchState,
            now: () => fakeNow,
        });
        assert.equal(dispatchState.deferred.has("prod-drop-zero"), true);

        // Hết cooldown nhưng tồn kho đã bán sạch về 0 -> bỏ qua, không báo tồn 0
        fakeNow += 200_000;
        await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            fetchStockCounts: async () => new Map([["prod-drop-zero", 0]]),
            getHiddenCategories: async () => new Set(),
            broadcastNotify: broadcastMock,
            dispatchState,
            now: () => fakeNow,
        });
        assert.equal(dispatchState.deferred.has("prod-drop-zero"), false);
        assert.equal(broadcasts.length, 1);
    } finally {
        mockProducts.splice(0, mockProducts.length, ...backupProducts);
        if (prevAdminIds === undefined) delete process.env.ADMIN_IDS;
        else process.env.ADMIN_IDS = prevAdminIds;
    }
});

test("getApiStockRestockStatus phân loại đúng tracked và 5 skipReason", async () => {
    mockSettings.clear();
    mockSettings.set(RESTOCK_SNAPSHOT_SETTING_KEY, JSON.stringify({
        "p-tracked": { stock: 12, updatedAt: 1700000000000 },
    }));
    invalidateApiStockNotifyConfig();

    const makeProd = (id, name, { isActive = true, unlisted = false, categoryId = "cat-ok", payload } = {}) => ({
        id,
        name,
        isActive,
        unlisted,
        categoryId,
        deliveryMode: "API_CALL",
        payload: JSON.stringify(payload ?? {
            baseUrl: "https://provider.example.com",
            listEndpoint: "/api/v1/products",
            providerProductCode: id,
            stockField: "stock",
        }),
    });

    const backupProducts = mockProducts.slice();
    mockProducts.splice(
        0,
        mockProducts.length,
        makeProd("p-tracked", "Tracked Product"),
        makeProd("p-inactive", "Inactive Product", { isActive: false }),
        makeProd("p-unlisted", "Unlisted Product", { unlisted: true }),
        makeProd("p-hidden-cat", "Hidden Cat Product", { categoryId: "cat-hidden" }),
        makeProd("p-missing-cfg", "Missing Config Product", { payload: { baseUrl: "https://provider.example.com" } }),
        makeProd("p-no-stock", "No Stock Product"),
    );

    try {
        const res = await getApiStockRestockStatus({
            prisma: prismaStub,
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            fetchStockCounts: async () => new Map([
                ["p-tracked", 15],
                ["p-inactive", 10],
                ["p-unlisted", 5],
                ["p-hidden-cat", 8],
                ["p-no-stock", null],
            ]),
        });

        assert.equal(res.total, 6);
        assert.equal(res.trackedCount, 1);
        const byId = Object.fromEntries(res.products.map((p) => [p.id, p]));
        assert.equal(byId["p-tracked"].tracked, true);
        assert.equal(byId["p-tracked"].skipReason, null);
        assert.equal(byId["p-tracked"].liveStock, 15);
        assert.equal(byId["p-tracked"].snapshotStock, 12);
        assert.equal(byId["p-inactive"].tracked, false);
        assert.equal(byId["p-inactive"].skipReason, "inactive");
        assert.equal(byId["p-unlisted"].skipReason, "unlisted");
        assert.equal(byId["p-hidden-cat"].skipReason, "hidden_category");
        assert.equal(byId["p-missing-cfg"].skipReason, "missing_config");
        assert.equal(byId["p-no-stock"].skipReason, "stock_unavailable");
    } finally {
        mockProducts.splice(0, mockProducts.length, ...backupProducts);
    }
});

test("notifyImportedApiProducts báo nhập kho ngay khi mới import SP có sẵn hàng và đồng bộ snapshot tránh báo trùng", async () => {
    mockSettings.clear();
    invalidateApiStockNotifyConfig();

    const makeProd = (id, name, { isActive = true, unlisted = false, categoryId = "cat-visible" } = {}) => ({
        id,
        name,
        isActive,
        unlisted,
        categoryId,
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider.example.com",
            listEndpoint: "/api/v1/products",
            providerProductCode: id,
            stockField: "stock",
        }),
        imageFileId: null,
        imageUrl: null,
    });

    const pHasStock = makeProd("imp-has-stock", "Imported Available");
    const pZeroStock = makeProd("imp-zero-stock", "Imported Empty");
    const pUnlisted = makeProd("imp-unlisted", "Imported Unlisted", { unlisted: true });
    const pHiddenCat = makeProd("imp-hidden", "Imported Hidden Cat", { categoryId: "cat-hidden" });
    const imported = [pHasStock, pZeroStock, pUnlisted, pHiddenCat];

    const backupProducts = mockProducts.slice();
    mockProducts.splice(0, mockProducts.length, ...imported);
    const prevAdminIds = process.env.ADMIN_IDS;
    process.env.ADMIN_IDS = "9001";

    try {
        const adminLog = [];
        const broadcasts = [];
        const bot = {
            botInfo: { username: "ShopBot" },
            telegram: {
                async sendMessage(chatId, text) {
                    adminLog.push({ chatId, text });
                    return {};
                },
            },
        };
        const broadcastMock = async (_bot, productName, productId, addedCount, currentStock) => {
            broadcasts.push({ productName, productId, addedCount, currentStock });
            return { sentCount: 2, failCount: 0, total: 2 };
        };

        const res = await notifyImportedApiProducts({
            prisma: prismaStub,
            bot,
            products: imported,
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            fetchStockCounts: async (prods) => {
                assert.deepEqual(prods.map((p) => p.id), ["imp-has-stock", "imp-zero-stock"]);
                return new Map([["imp-has-stock", 18], ["imp-zero-stock", 0]]);
            },
            broadcastNotify: broadcastMock,
            awaitBroadcasts: true,
        });

        assert.equal(res.checked, 2);
        assert.equal(res.notified.length, 1);
        assert.equal(res.notified[0].product.id, "imp-has-stock");
        assert.equal(res.notified[0].addedCount, 18);
        assert.equal(adminLog.length, 1);
        assert.match(adminLog[0].text, /\+18/);
        assert.equal(broadcasts.length, 1);
        assert.equal(broadcasts[0].productId, "imp-has-stock");
        assert.equal(broadcasts[0].addedCount, 18);
        assert.equal(broadcasts[0].currentStock, 18);

        // Snapshot phải được lưu sẵn -> lần poll tiếp theo với cùng số tồn không bắn trùng
        const pollRes = await pollApiStockRestockOnce({
            prisma: prismaStub,
            bot,
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            fetchStockCounts: async () => new Map([["imp-has-stock", 18], ["imp-zero-stock", 0]]),
            broadcastNotify: broadcastMock,
        });
        assert.equal(pollRes.restocked.length, 0);
        assert.equal(adminLog.length, 1);
        assert.equal(broadcasts.length, 1);
    } finally {
        mockProducts.splice(0, mockProducts.length, ...backupProducts);
        if (prevAdminIds === undefined) delete process.env.ADMIN_IDS;
        else process.env.ADMIN_IDS = prevAdminIds;
    }
});

test("evaluateApiStockSnapshots: lowStock chỉ báo 1 lần khi tụt từ >= 5 xuống < 5, không spam khi giảm tiếp và mở lại sau khi nhập >= 5", () => {
    const products = [{ id: "p-low", name: "LOW TEST" }];

    // Baseline ban đầu đã thấp (3) -> lưu lowStockNotified: true, không báo spam
    const r0 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 3]]),
        prevSnapshot: {},
        lowStockThreshold: 5,
        now: 1000,
    });
    assert.equal(r0.lowStock.length, 0);
    assert.equal(r0.nextSnapshot["p-low"].lowStockNotified, true);

    // Lên lại >= 5 -> mở khóa lowStockNotified; rồi tụt xuống 3 -> báo đúng 1 lần
    const r1 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 10]]),
        prevSnapshot: r0.nextSnapshot,
        minIncrease: 1,
        lowStockThreshold: 5,
        now: 2000,
    });
    assert.equal(r1.restocked.length, 1);
    assert.equal(r1.lowStock.length, 0);
    assert.equal(Boolean(r1.nextSnapshot["p-low"].lowStockNotified), false);

    const r2 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 3]]),
        prevSnapshot: r1.nextSnapshot,
        lowStockThreshold: 5,
        now: 300_000,
    });
    assert.equal(r2.lowStock.length, 1);
    assert.equal(r2.lowStock[0].previousStock, 10);
    assert.equal(r2.lowStock[0].currentStock, 3);
    assert.equal(r2.nextSnapshot["p-low"].lowStockNotified, true);

    // Giảm tiếp 3 -> 2 -> 1 -> 0: không báo lặp
    const r3 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 2]]),
        prevSnapshot: r2.nextSnapshot,
        lowStockThreshold: 5,
        now: 330_000,
    });
    assert.equal(r3.lowStock.length, 0);

    const r4 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 0]]),
        prevSnapshot: r3.nextSnapshot,
        lowStockThreshold: 5,
        now: 360_000,
    });
    assert.equal(r4.lowStock.length, 0);

    // Nhập lại 8 (>= 5) rồi tụt xuống 4 sau hết cooldown -> báo lại
    const r5 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 8]]),
        prevSnapshot: r4.nextSnapshot,
        minIncrease: 1,
        lowStockThreshold: 5,
        now: 400_000,
    });
    assert.equal(Boolean(r5.nextSnapshot["p-low"].lowStockNotified), false);

    const r6 = evaluateApiStockSnapshots({
        products,
        stockById: new Map([["p-low", 4]]),
        prevSnapshot: r5.nextSnapshot,
        lowStockThreshold: 5,
        lowStockCooldownMs: 180_000,
        now: 600_000,
    });
    assert.equal(r6.lowStock.length, 1);
    assert.equal(r6.lowStock[0].currentStock, 4);
});

test("pollApiStockRestockOnce gọi broadcastLowStock khi tồn kho tụt xuống dưới 5", async () => {
    mockSettings.clear();
    invalidateApiStockNotifyConfig();

    const lowAlerts = [];
    const bot = {
        botInfo: { username: "ShopBot" },
        telegram: { async sendMessage() { return {}; } },
    };

    // Lượt 1: baseline = 7
    await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot,
        fetchStockCounts: async () => new Map([["prod-api-1", 7]]),
        getHiddenCategories: async () => new Set(["cat-hidden"]),
        broadcastLowStock: async (_b, name, id, stock) => {
            lowAlerts.push({ name, id, stock });
            return { sentCount: 2, failCount: 0, total: 2 };
        },
    });
    assert.equal(lowAlerts.length, 0);

    // Lượt 2: giảm 7 -> 3 (< 5) -> gọi broadcastLowStock
    const res = await pollApiStockRestockOnce({
        prisma: prismaStub,
        bot,
        fetchStockCounts: async () => new Map([["prod-api-1", 3]]),
        getHiddenCategories: async () => new Set(["cat-hidden"]),
        broadcastLowStock: async (_b, name, id, stock) => {
            lowAlerts.push({ name, id, stock });
            return { sentCount: 2, failCount: 0, total: 2 };
        },
    });
    assert.equal(res.lowStock.length, 1);
    assert.deepEqual(lowAlerts, [{ name: "CHAT GPT PLUS API", id: "prod-api-1", stock: 3 }]);
});

test("broadcastLowStockNotify gửi đúng nội dung Sắp hết hàng, nút Mua ngay xanh / Sản phẩm khác primary và tôn trọng mute", async () => {
    const sent = [];
    const backupUsers = mockUsers.slice();
    mockUsers.splice(
        0,
        mockUsers.length,
        { telegramId: "1001", notifyMutedUntil: null, language: "vi" },
        { telegramId: "1002", notifyMutedUntil: new Date(Date.now() + 60_000), language: "vi" },
    );

    const bot = {
        botInfo: { username: "ShopBot" },
        telegram: {
            async sendMessage(chatId, text, extra) {
                sent.push({ chatId, text, extra });
                return { message_id: 1 };
            },
        },
    };

    try {
        const res = await broadcastLowStockNotify(bot, "CHAT GPT PLUS GMAIL PIX W1H", "prod-pix-1", 3);
        assert.equal(res.sentCount, 1);
        assert.equal(res.skippedMuted, 1);
        assert.equal(sent.length, 1);
        assert.match(sent[0].text, /<b>Sắp hết hàng!<\/b>/);
        assert.match(sent[0].text, /CHAT GPT PLUS GMAIL PIX W1H/);
        assert.match(sent[0].text, /Chỉ còn <b>3<\/b> sản phẩm\./);
        assert.match(sent[0].text, /Nhanh tay đặt trước khi hết nhé!/);

        const kb = sent[0].extra.reply_markup.inline_keyboard;
        assert.equal(kb[0][0].style, "success");
        assert.equal(kb[0][0].callback_data, "product:prod-pix-1");
        assert.match(kb[0][0].text, /Mua ngay/);
        assert.equal(kb[1][0].style, "primary");
        assert.equal(kb[1][0].callback_data, "LIST_PRODUCTS");
        assert.match(kb[1][0].text, /Sản phẩm khác/);
    } finally {
        mockUsers.splice(0, mockUsers.length, ...backupUsers);
    }
});

test("broadcastStockNotify hiển thị dòng giá đa ngôn ngữ khi price > 0 và bỏ qua khi không có giá", async () => {
    const backupUsers = mockUsers.slice();
    mockUsers.splice(
        0,
        mockUsers.length,
        { telegramId: "2001", notifyMutedUntil: null, language: "vi" },
        { telegramId: "2002", notifyMutedUntil: null, language: "en" },
        { telegramId: "2003", notifyMutedUntil: null, language: "zh" },
    );

    const sent = [];
    const bot = {
        botInfo: { username: "ShopBot" },
        telegram: {
            async sendMessage(chatId, text, extra) {
                sent.push({ chatId, text, extra });
                return { message_id: 1 };
            },
        },
    };

    try {
        await broadcastStockNotify(bot, "Gemini AI Plus 12M", "prod-price-1", 3, 3, null, {
            price: 45000,
            currency: "VND",
        });
        assert.equal(sent.length, 3);
        assert.match(sent[0].text, /Giá: <b>.*45\.000đ.*<\/b>/);
        assert.match(sent[1].text, /Price: <b>.*<\/b>/);
        assert.match(sent[2].text, /价格：\s*<b>.*<\/b>/);

        sent.length = 0;
        await broadcastStockNotify(bot, "Gemini AI Plus 12M", "prod-no-price", 3, 3, null, {
            price: 0,
            currency: "VND",
        });
        assert.equal(sent.length, 3);
        assert.doesNotMatch(sent[0].text, /Giá:/);
    } finally {
        mockUsers.splice(0, mockUsers.length, ...backupUsers);
    }
});

test("notifyProductsPutOnSale tự động báo nhập kho cho cả API_CALL, STOCK_LINES và TEXT khi đưa lên bot bán", async () => {
    mockSettings.clear();
    invalidateApiStockNotifyConfig();

    const adminSent = [];
    const customerSent = [];
    const bot = {
        botInfo: { username: "ShopBot" },
        telegram: {
            async sendMessage(chatId, text) {
                adminSent.push({ chatId, text });
                return {};
            },
        },
    };
    const broadcastMock = async (_bot, productName, productId, addedCount, currentStock, _img, opts) => {
        customerSent.push({ productName, productId, addedCount, currentStock, opts });
        return { sentCount: 2, failCount: 0, total: 2 };
    };

    const customPrisma = {
        ...prismaStub,
        stockItem: {
            async count({ where }) {
                return where?.productId === "p-stock-ready" ? 7 : 0;
            },
        },
    };

    const productsToList = [
        {
            id: "p-api-ready",
            name: "Bunnies ChatGPT Plus",
            price: 150000,
            currency: "VND",
            deliveryMode: "API_CALL",
            categoryId: "cat-visible",
            isActive: true,
            unlisted: false,
            payload: JSON.stringify({
                baseUrl: "https://telegram-shop-bot.bunnies-shop-bot.workers.dev",
                listEndpoint: "/api/v1/products",
                providerProductId: "2",
                stockField: "available_stock",
            }),
        },
        {
            id: "p-api-zero",
            name: "Bunnies Empty Now",
            price: 45000,
            currency: "VND",
            deliveryMode: "API_CALL",
            categoryId: "cat-visible",
            isActive: true,
            unlisted: false,
            payload: JSON.stringify({
                baseUrl: "https://telegram-shop-bot.bunnies-shop-bot.workers.dev",
                listEndpoint: "/api/v1/products",
                providerProductId: "3",
                stockField: "available_stock",
            }),
        },
        {
            id: "p-stock-ready",
            name: "Gemini Ultra Slot",
            price: 550000,
            currency: "VND",
            deliveryMode: "STOCK_LINES",
            categoryId: "cat-visible",
            isActive: true,
            unlisted: false,
        },
        {
            id: "p-stock-empty",
            name: "Empty Stock Product",
            price: 100000,
            currency: "VND",
            deliveryMode: "STOCK_LINES",
            categoryId: "cat-visible",
            isActive: true,
            unlisted: false,
        },
        {
            id: "p-text-ready",
            name: "Hướng dẫn TUT VIP",
            price: 99000,
            currency: "VND",
            deliveryMode: "TEXT",
            payload: "Link tài liệu VIP: https://example.com/tut",
            categoryId: "cat-visible",
            isActive: true,
            unlisted: false,
        },
    ];

    const prevAdminIds = process.env.ADMIN_IDS;
    process.env.ADMIN_IDS = "9001";
    try {
        const res = await notifyProductsPutOnSale({
            prisma: customPrisma,
            bot,
            products: productsToList,
            getHiddenCategories: async () => new Set(["cat-hidden"]),
            fetchStockCounts: async () => new Map([["p-api-ready", 5], ["p-api-zero", 0]]),
            broadcastNotify: broadcastMock,
            awaitBroadcasts: true,
        });

        assert.equal(res.checked, 5);
        assert.equal(res.notified.length, 3);
        assert.deepEqual(
            customerSent.map((c) => c.productId),
            ["p-api-ready", "p-stock-ready", "p-text-ready"],
        );
        assert.equal(customerSent[0].addedCount, 5);
        assert.equal(customerSent[0].opts.price, 150000);
        assert.equal(customerSent[1].addedCount, 7);
        assert.equal(customerSent[1].opts.price, 550000);
        assert.equal(customerSent[2].currentStock, "Còn hàng");

        // p-api-zero cũng phải được ghi sẵn baseline = 0 vào snapshot để khi nguồn lên hàng (0 -> 4) là báo ngay!
        const snap = JSON.parse(mockSettings.get(RESTOCK_SNAPSHOT_SETTING_KEY));
        assert.equal(snap["p-api-ready"].stock, 5);
        assert.equal(snap["p-api-zero"].stock, 0);
    } finally {
        if (prevAdminIds === undefined) delete process.env.ADMIN_IDS;
        else process.env.ADMIN_IDS = prevAdminIds;
    }
});
