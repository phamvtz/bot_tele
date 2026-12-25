import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync } from "node:zlib";
import {
    isDefinitiveApiCallRejection,
    isApiCallInsufficientBalanceError,
} from "../src/api-provider.js";
import {
    getApiCallCatalogSnapshot,
    invalidateApiCallStockCache,
} from "../src/api-provider-stock.js";
import {
    isBalanceBelowWarnThreshold,
    checkProviderLowBalancesOnce,
} from "../src/api-provider-balance.js";
import {
    checkUpstreamPriceDrift,
    sanitizeUpstreamProductName,
    syncUpstreamProductNames,
} from "../src/api-provider-restock.js";

test("isApiCallInsufficientBalanceError nhận diện Canboso 'Wallet balance is not enough' và 'Số dư ví không đủ'", () => {
    const canbosoEn = {
        httpStatus: 400,
        responseJson: { success: false, lang: "en", message: "Wallet balance is not enough" },
    };
    assert.equal(isDefinitiveApiCallRejection(canbosoEn), true);
    assert.equal(isApiCallInsufficientBalanceError(canbosoEn), true);

    const canbosoVi = {
        httpStatus: 400,
        responseJson: { success: false, lang: "vi", message: "Số dư ví không đủ để thanh toán" },
    };
    assert.equal(isDefinitiveApiCallRejection(canbosoVi), true);
    assert.equal(isApiCallInsufficientBalanceError(canbosoVi), true);
});

test("getApiCallCatalogSnapshot giải nén gzip và tôn trọng HTTP 429 Retry-After backoff giữ cache tồn kho", async () => {
    let hits = 0;
    let mode = "ok";
    const server = http.createServer((req, res) => {
        hits += 1;
        if (mode === "429") {
            res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "120" });
            res.end(JSON.stringify({ success: false, message: "Rate limited" }));
            return;
        }
        const payload = JSON.stringify({
            success: true,
            products: [{
                productId: "cb-1",
                name: "CapCut Pro",
                price: { amount: 165000, currency: "VND" },
                availability: { available: 7, sold: 10 },
            }],
        });
        assert.match(String(req.headers["accept-encoding"] || ""), /gzip/);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
        res.end(gzipSync(Buffer.from(payload, "utf8")));
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const product = {
        id: "prod-cb-gzip",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            apiFormat: "canboso",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "tgb_test",
            authMode: "x-api-key",
            listEndpoint: "/api/v2/telegram-buyer/products",
            purchaseEndpoint: "/api/v2/telegram-buyer/purchase",
            providerProductId: "cb-1",
        }),
    };

    try {
        invalidateApiCallStockCache();
        let nowMs = 1_000_000;
        const snap1 = await getApiCallCatalogSnapshot([product], { fresh: true, now: () => nowMs });
        assert.equal(snap1.stockById.get("prod-cb-gzip"), 7);
        assert.equal(snap1.itemById.get("prod-cb-gzip")?.price?.amount, 165000);
        assert.equal(hits, 1);

        // Chuyển server sang 429 -> vẫn trả về cache cũ 7, không tụt về null/hết hàng
        mode = "429";
        nowMs += 30_000;
        const snap2 = await getApiCallCatalogSnapshot([product], { fresh: true, now: () => nowMs });
        assert.equal(snap2.stockById.get("prod-cb-gzip"), 7);
        assert.equal(hits, 2);

        // Trong thời gian backoff 120s -> KHÔNG gọi thêm HTTP request nào
        nowMs += 30_000;
        const snap3 = await getApiCallCatalogSnapshot([product], { fresh: true, now: () => nowMs });
        assert.equal(snap3.stockById.get("prod-cb-gzip"), 7);
        assert.equal(hits, 2);
    } finally {
        invalidateApiCallStockCache();
        await new Promise((resolve) => server.close(resolve));
    }
});

test("checkProviderLowBalancesOnce cảnh báo cạn ví sớm, tôn trọng cooldown 6h và reset sau khi nạp", async () => {
    assert.equal(isBalanceBelowWarnThreshold({ balance: 150000, unit: "VND" }, { warnVnd: 200000 }), true);
    assert.equal(isBalanceBelowWarnThreshold({ balance: 50000, balanceUsdt: 10, unit: "VND" }, { warnVnd: 200000, warnUsdt: 5 }), false);
    assert.equal(isBalanceBelowWarnThreshold({ balance: 250000, unit: "VND" }, { warnVnd: 200000 }), false);

    const providers = [
        { id: "prov-1", name: "Canboso", baseUrl: "https://canboso.com", apiKey: "k1", authMode: "x-api-key", apiFormat: "canboso", listEndpoint: "/api/v2/telegram-buyer/products", purchaseEndpoint: "/api/v2/telegram-buyer/purchase", balanceEndpoint: "/api/v2/telegram-buyer/balance" },
        { id: "prov-idle", name: "IdleProvider", baseUrl: "https://idle.test", apiKey: "k2", authMode: "x-api-key", apiFormat: "telehub", listEndpoint: "/api/products", purchaseEndpoint: "/api/buy", balanceEndpoint: "/api/balance" },
    ];
    const prisma = {
        setting: {
            async findUnique({ where }) {
                if (where.key === "api_providers") return { key: "api_providers", value: JSON.stringify(providers) };
                return null;
            },
            async findMany() {
                return [
                    { key: "API_LOW_BALANCE_WARN_ENABLED", value: "true" },
                    { key: "API_LOW_BALANCE_WARN_VND", value: "200000" },
                ];
            },
        },
        product: {
            async findMany() {
                return [{ id: "p1", payload: JSON.stringify({ providerId: "prov-1" }) }];
            },
        },
    };

    let currentBal = 50_000;
    const dms = [];
    const bot = { telegram: { async sendMessage(id, text) { dms.push({ id, text }); } } };
    const alertState = new Map();
    let nowMs = 5_000_000;

    const r1 = await checkProviderLowBalancesOnce({
        prisma,
        bot,
        fetchBalance: async () => ({ balance: currentBal, unit: "VND", acceptingOrders: true }),
        now: () => nowMs,
        alertState,
        adminIds: ["888"],
    });
    assert.equal(r1.checked, 1); // bỏ qua IdleProvider không có SP đang bán
    assert.equal(r1.alerted, 1);
    assert.equal(dms.length, 1);
    assert.match(dms[0].text, /Canboso/);

    // Trong cooldown -> không báo lặp
    nowMs += 60_000;
    const r2 = await checkProviderLowBalancesOnce({
        prisma,
        bot,
        fetchBalance: async () => ({ balance: currentBal, unit: "VND", acceptingOrders: true }),
        now: () => nowMs,
        alertState,
        adminIds: ["888"],
    });
    assert.equal(r2.alerted, 0);
    assert.equal(dms.length, 1);

    // Admin nạp đủ tiền -> xóa cooldown; sau đó lại tụt dưới ngưỡng -> báo lại ngay
    currentBal = 500_000;
    nowMs += 60_000;
    await checkProviderLowBalancesOnce({
        prisma,
        bot,
        fetchBalance: async () => ({ balance: currentBal, unit: "VND", acceptingOrders: true }),
        now: () => nowMs,
        alertState,
        adminIds: ["888"],
    });
    assert.equal(alertState.size, 0);

    currentBal = 80_000;
    nowMs += 60_000;
    const r4 = await checkProviderLowBalancesOnce({
        prisma,
        bot,
        fetchBalance: async () => ({ balance: currentBal, unit: "VND", acceptingOrders: true }),
        now: () => nowMs,
        alertState,
        adminIds: ["888"],
    });
    assert.equal(r4.alerted, 1);
    assert.equal(dms.length, 2);
});

test("checkUpstreamPriceDrift cảnh báo bán lỗ (+ tự ẩn nếu bật) và cảnh báo giá gốc tăng >= 10%", async () => {
    const disabledIds = [];
    const prisma = {
        product: {
            async update({ where, data }) {
                if (data.isActive === false) disabledIds.push(where.id);
                return { id: where.id, ...data };
            },
        },
    };
    const dms = [];
    const bot = { telegram: { async sendMessage(id, text) { dms.push({ id, text }); } } };
    const priceAlertState = new Map();
    const products = [
        {
            id: "p-loss",
            name: "CapCut Pro 1M",
            price: 42000,
            costPrice: 27900,
            currency: "VND",
            deliveryMode: "API_CALL",
            payload: JSON.stringify({ apiFormat: "telehub" }),
        },
        {
            id: "p-spike",
            name: "Veo3 45K",
            price: 119000,
            costPrice: 79000,
            currency: "VND",
            deliveryMode: "API_CALL",
            payload: JSON.stringify({ apiFormat: "telehub" }),
        },
    ];
    const itemById = new Map([
        ["p-loss", { id: 87, price_vnd: 45000 }], // vượt giá bán 42.000đ -> LỖ
        ["p-spike", { id: 125, price_vnd: 92000 }], // tăng 16.5% so với 79.000đ -> SPIKE
    ]);

    const res = await checkUpstreamPriceDrift({
        prisma,
        bot,
        products,
        itemById,
        cfg: { priceDriftEnabled: true, autoDisableOnLoss: true },
        priceAlertState,
        now: () => 9_000_000,
        env: { ADMIN_IDS: "888" },
    });

    assert.equal(res.lossAlerts, 1);
    assert.equal(res.spikeAlerts, 1);
    assert.equal(res.autoDisabled, 1);
    assert.deepEqual(disabledIds, ["p-loss"]);
    assert.equal(dms.length, 2);
    assert.match(dms[0].text, /CẢNH BÁO BÁN LỖ/);
    assert.match(dms[1].text, /GIÁ GỐC NGUỒN API VỪA TĂNG/);
});

test("sanitizeUpstreamProductName & syncUpstreamProductNames tự đổi tên khi nguồn đổi, gỡ giá gốc, giữ tên cũ lần đầu", async () => {
    assert.equal(
        sanitizeUpstreamProductName("CHATGPT PLUS UPI 120K/4.8$ 25D Warranty GMAIL/CUSTOM DOMAIN"),
        "CHATGPT PLUS UPI 25D Warranty GMAIL/CUSTOM DOMAIN",
    );
    assert.equal(
        sanitizeUpstreamProductName("Gemini Pro 18 MONTHS No Warranty 13000/0.5"),
        "Gemini Pro 18 MONTHS No Warranty",
    );
    assert.equal(
        sanitizeUpstreamProductName("Veo3 45K Credits (W25D)"),
        "Veo3 45K Credits (W25D)",
    );

    const updated = [];
    const prisma = {
        product: {
            async update({ where, data }) {
                updated.push({ id: where.id, data });
                return { id: where.id, ...data };
            },
        },
    };
    const dms = [];
    const bot = { telegram: { async sendMessage(id, text) { dms.push({ id, text }); } } };
    const product = {
        id: "p-bunnies-2",
        name: "CHATGPT PLUS UPI 7D Warranty (GMAIL/CUSTOM DOMAIN)",
        price: 150000,
        deliveryMode: "API_CALL",
        payload: JSON.stringify({ apiFormat: "bunnies" }),
    };
    const nextSnapshot = { "p-bunnies-2": { stock: 24, updatedAt: 1000 } };

    // Lượt 1 (chưa có baseline upstreamName) -> chỉ lưu baseline, không đổi tên
    const r1 = await syncUpstreamProductNames({
        prisma,
        bot,
        products: [product],
        itemById: new Map([["p-bunnies-2", { id: 2, name: "CHATGPT PLUS UPI 90K/3.5$ 7D Warranty GMAIL/CUSTOM DOMAIN", price_vnd: 90000 }]]),
        nextSnapshot,
        cfg: { autoSyncNameEnabled: true },
        env: { ADMIN_IDS: "888" },
    });
    assert.equal(r1.snapshotChanged, true);
    assert.equal(r1.renamed.length, 0);
    assert.equal(updated.length, 0);

    // Lượt 2 (nguồn đổi 7D -> 25D Warranty) -> tự đổi tên, gỡ 120K/4.8$, báo admin
    const r2 = await syncUpstreamProductNames({
        prisma,
        bot,
        products: [product],
        itemById: new Map([["p-bunnies-2", { id: 2, name: "CHATGPT PLUS UPI 120K/4.8$ 25D Warranty GMAIL/CUSTOM DOMAIN", price_vnd: 120000 }]]),
        nextSnapshot,
        cfg: { autoSyncNameEnabled: true },
        env: { ADMIN_IDS: "888" },
    });
    assert.equal(r2.renamed.length, 1);
    assert.equal(updated.length, 1);
    assert.equal(updated[0].data.name, "CHATGPT PLUS UPI 25D Warranty GMAIL/CUSTOM DOMAIN");
    assert.equal(product.name, "CHATGPT PLUS UPI 25D Warranty GMAIL/CUSTOM DOMAIN");
    assert.equal(dms.length, 1);
    assert.match(dms[0].text, /25D Warranty/);
});
