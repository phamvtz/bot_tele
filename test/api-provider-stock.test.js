import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
    getApiCallStockCount,
    getApiCallStockCounts,
    invalidateApiCallStockCache,
} from "../src/api-provider-stock.js";
import { productDetailMessage } from "../src/bot-ui/messages.js";
import { buildProductsKeyboard, buildProductDetailKeyboard } from "../src/bot-ui/keyboards.js";

test("getApiCallStockCounts gộp 1 request cho nhiều SP cùng provider, trả 0 khi hết hàng và cập nhật sau invalidate", async () => {
    invalidateApiCallStockCache();
    let hits = 0;
    let laymailStock = 0;
    let hotmailStock = 12;

    const server = http.createServer((req, res) => {
        if (req.url === "/api/v1/products") {
            hits += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                data: [
                    { id: "1", code: "LAYMAIL", active: 1, stock: laymailStock },
                    { id: "2", code: "HOTMAIL", active: 1, stock: hotmailStock },
                ],
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const makeProduct = (id, code) => ({
        id,
        name: code,
        deliveryMode: "API_CALL",
        price: 8000,
        payload: JSON.stringify({
            baseUrl,
            listEndpoint: "/api/v1/products",
            purchaseEndpoint: "/api/v1/orders",
            providerProductId: code,
            providerProductCode: code,
            idField: "code",
            stockField: "stock",
            apiKey: "sk_live_test",
        }),
    });

    try {
        const pLay = makeProduct("p-lay", "LAYMAIL");
        const pHot = makeProduct("p-hot", "HOTMAIL");

        const map1 = await getApiCallStockCounts([pLay, pHot]);
        assert.equal(hits, 1, "Cùng provider endpoint chỉ gọi 1 GET");
        assert.equal(map1.get("p-lay"), 0);
        assert.equal(map1.get("p-hot"), 12);

        // Lần gọi ngay sau đó dùng cache (hits không tăng)
        const cachedCount = await getApiCallStockCount(pLay);
        assert.equal(cachedCount, 0);
        assert.equal(hits, 1);

        // Provider restock -> trước khi invalidate vẫn đọc cache, sau invalidate đọc số mới
        laymailStock = 5;
        hotmailStock = 0;
        invalidateApiCallStockCache(pLay);

        const map2 = await getApiCallStockCounts([pLay, pHot]);
        assert.equal(hits, 2);
        assert.equal(map2.get("p-lay"), 5);
        assert.equal(map2.get("p-hot"), 0);
    } finally {
        invalidateApiCallStockCache();
        await new Promise((r) => server.close(r));
    }
});

test("getApiCallStockCount fail-open về null khi provider lỗi mạng hoặc không cấu hình listEndpoint", async () => {
    invalidateApiCallStockCache();
    const broken = {
        id: "p-err",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "http://127.0.0.1:9",
            listEndpoint: "/api/v1/products",
            providerProductCode: "LAYMAIL",
            stockField: "stock",
        }),
    };
    const count = await getApiCallStockCount(broken, {
        fetchJson: async () => { throw new Error("ECONNREFUSED"); },
    });
    assert.equal(count, null);

    const noList = {
        id: "p-nolist",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider.test",
            purchaseEndpoint: "/orders",
            providerProductId: "SKU1",
        }),
    };
    assert.equal(await getApiCallStockCount(noList), null);
    invalidateApiCallStockCache();
});

test("UI bot (danh sách, chi tiết, bàn phím) báo hết hàng cho API_CALL khi stockCount = 0", () => {
    const product = {
        id: "api-1",
        name: "GMAIL NEW LOG PHONE",
        deliveryMode: "API_CALL",
        price: 8000,
        currency: "VND",
    };

    const stockById = new Map([["api-1", 0]]);
    const listKbd = buildProductsKeyboard([product], { stockById, lang: "vi" });
    const firstBtnText = listKbd.reply_markup.inline_keyboard[0][0].text;
    assert.match(firstBtnText, /^\[Hết hàng\] GMAIL NEW LOG PHONE/);

    const detailOut = productDetailMessage({ product, stockCount: 0, lang: "vi" });
    assert.match(detailOut, /Hết hàng/);

    const detailIn = productDetailMessage({ product, stockCount: 4, lang: "vi" });
    assert.match(detailIn, /4 tài khoản/);

    const outKbd = buildProductDetailKeyboard({
        productId: product.id,
        inStock: false,
        stockCount: 0,
        deliveryMode: "API_CALL",
        lang: "vi",
    });
    assert.equal(outKbd.reply_markup.inline_keyboard[0][0].callback_data, "NO_PRODUCTS");

    const cappedKbd = buildProductDetailKeyboard({
        productId: product.id,
        inStock: true,
        stockCount: 2,
        deliveryMode: "API_CALL",
        promptMode: false,
        lang: "vi",
    });
    const qtyBtns = cappedKbd.reply_markup.inline_keyboard[0];
    assert.deepEqual(qtyBtns.map((b) => b.callback_data), [
        `buy_now:${product.id}:1`,
        `buy_now:${product.id}:2`,
    ]);
});

test("getApiCallStockCount hỗ trợ mrdev Shop API (/api/v1/shop/products, X-Api-Key, available_quantity & in_stock)", async () => {
    invalidateApiCallStockCache();
    let sawApiKey = "";
    let inStockFlag = true;
    let availQty = 69;

    const server = http.createServer((req, res) => {
        if (req.url === "/api/v1/shop/products") {
            sawApiKey = String(req.headers["x-api-key"] || "");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                ok: true,
                products: [
                    { product: "gemini_12m", in_stock: false, available_quantity: 0 },
                    { product: "gemini_3m_g3m", in_stock: inStockFlag, available_quantity: availQty },
                ],
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const prod = {
        id: "p-mrdev-g3m",
        name: "CDK Gemini Pro 3 Tháng (Site Riêng)",
        deliveryMode: "API_CALL",
        price: 45000,
        payload: JSON.stringify({
            baseUrl,
            listEndpoint: "/api/v1/shop/products",
            purchaseEndpoint: "/api/v1/shop/buy",
            providerProductId: "gemini_3m_g3m",
            providerProductCode: "gemini_3m_g3m",
            apiFormat: "mrdev",
            authMode: "x-api-key",
            apiKey: "ggone_mock_key",
        }),
    };

    try {
        const count = await getApiCallStockCount(prod);
        assert.equal(sawApiKey, "ggone_mock_key");
        assert.equal(count, 69);

        inStockFlag = false;
        availQty = 5;
        invalidateApiCallStockCache(prod);
        const outCount = await getApiCallStockCount(prod);
        assert.equal(outCount, 0);
    } finally {
        invalidateApiCallStockCache();
        await new Promise((r) => server.close(r));
    }
});
