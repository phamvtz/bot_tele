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

test("getApiCallStockCount dùng stale-while-revalidate sau khi hết TTL tươi và vẫn tôn trọng invalidate", async () => {
    invalidateApiCallStockCache();
    let stockValue = 10;
    let fetches = 0;
    let fakeNow = 1_000_000;

    const prod = {
        id: "p-swr",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://provider.swr.test",
            listEndpoint: "/api/v1/products",
            purchaseEndpoint: "/api/v1/orders",
            providerProductCode: "SWR_ITEM",
            idField: "code",
            stockField: "stock",
            apiKey: "sk_test",
        }),
    };

    const fetchJson = async () => {
        fetches += 1;
        return { data: [{ code: "SWR_ITEM", stock: stockValue }] };
    };

    try {
        // 1. Cold miss -> fetch đồng bộ
        const c1 = await getApiCallStockCount(prod, { fetchJson, now: () => fakeNow });
        assert.equal(c1, 10);
        assert.equal(fetches, 1);

        // 2. Hết TTL 15s nhưng vẫn trong cửa sổ stale (5 phút) -> trả ngay 10 và refresh nền
        stockValue = 25;
        fakeNow += 20_000;
        const c2 = await getApiCallStockCount(prod, { fetchJson, now: () => fakeNow });
        assert.equal(c2, 10, "trả giá trị stale ngay lập tức không chặn");
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(fetches, 2, "đã refresh nền 1 lần");

        // 3. Lần đọc tiếp theo lấy giá trị mới đã được refresh nền
        const c3 = await getApiCallStockCount(prod, { fetchJson, now: () => fakeNow });
        assert.equal(c3, 25);
        assert.equal(fetches, 2);

        // 4. Sau invalidate -> buộc fetch đồng bộ lại
        stockValue = 3;
        invalidateApiCallStockCache(prod);
        const c4 = await getApiCallStockCount(prod, { fetchJson, now: () => fakeNow });
        assert.equal(c4, 3);
        assert.equal(fetches, 3);
    } finally {
        invalidateApiCallStockCache();
    }
});

test("getApiCallStockCount hỗ trợ QwanHai Telehub API (/api/v1/telehub/products, X-Api-Key, numeric id & stock)", async () => {
    invalidateApiCallStockCache();
    let sawApiKey = "";
    let currentStock = 38;

    const server = http.createServer((req, res) => {
        if (req.url === "/api/v1/telehub/products") {
            sawApiKey = String(req.headers["x-api-key"] || "");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                success: true,
                data: [
                    { id: 58, name: "CHAT GPT GMAIL PIX W1H", price: 24999, stock: currentStock },
                    { id: 57, name: "GPT PLUS GMAIL FW", price: 135000, stock: 0 },
                ],
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const makeThProd = (id, providerProductId) => ({
        id,
        name: `TH-${providerProductId}`,
        deliveryMode: "API_CALL",
        price: 38000,
        payload: JSON.stringify({
            baseUrl,
            listEndpoint: "/api/v1/telehub/products",
            purchaseEndpoint: "/api/v1/telehub/buy",
            providerProductId: String(providerProductId),
            authMode: "x-api-key",
            apiKey: "QWANHAI_mock_key",
        }),
    });

    try {
        const p58 = makeThProd("p-th-58", 58);
        const p57 = makeThProd("p-th-57", 57);
        const counts = await getApiCallStockCounts([p58, p57]);
        assert.equal(sawApiKey, "QWANHAI_mock_key");
        assert.equal(counts.get("p-th-58"), 38);
        assert.equal(counts.get("p-th-57"), 0);

        currentStock = 12;
        invalidateApiCallStockCache(p58);
        assert.equal(await getApiCallStockCount(p58), 12);
    } finally {
        invalidateApiCallStockCache();
        await new Promise((r) => server.close(r));
    }
});

test("getApiCallStockCounts trả về 0 khi catalog nguồn hợp lệ (không rỗng) nhưng không có sản phẩm, và vẫn trả null khi catalog rỗng", async () => {
    invalidateApiCallStockCache();
    let catalogItems = [
        { product: "gemini_3m_fast", available_quantity: 5, in_stock: true },
    ];

    const prodMissing = {
        id: "p-g3m-missing",
        name: "CDK Gemini Pro + 5TB 3 Months",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://mrdev.example.test",
            listEndpoint: "/api/v1/shop/products",
            purchaseEndpoint: "/api/v1/shop/buy",
            providerProductId: "gemini_3m_g3m",
            providerProductCode: "gemini_3m_g3m",
            idField: "product",
            stockField: "available_quantity",
        }),
    };

    try {
        const countsPresentCatalog = await getApiCallStockCounts([prodMissing], {
            fresh: true,
            fetchJson: async () => ({ products: catalogItems }),
        });
        assert.equal(countsPresentCatalog.get("p-g3m-missing"), 0);

        catalogItems = [];
        const countsEmptyCatalog = await getApiCallStockCounts([prodMissing], {
            fresh: true,
            fetchJson: async () => ({ products: catalogItems }),
        });
        assert.equal(countsEmptyCatalog.get("p-g3m-missing"), null);
    } finally {
        invalidateApiCallStockCache();
    }
});
