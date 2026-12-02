import test from "node:test";
import assert from "node:assert/strict";
import {
    buildProviderHeaders,
    appendProviderQueryAuth,
    extractProviderProductList,
    detectProviderApiFormat,
    buildTeleShopIdempotencyKey,
    findMatchingProviderProduct,
    evaluateProviderStock,
    buildProviderPurchaseRequest,
    extractApiDeliveryContent,
    isDefinitiveApiCallRejection,
    parseApiCallConfig,
    extractProviderStockCount,
    hasTrackedStockCount,
    isProductInStock,
} from "../src/api-provider.js";

test("buildProviderHeaders hỗ trợ các authMode và không chèn Content-Type undefined cho GET", () => {
    const bearerGet = buildProviderHeaders({
        apiKey: "sk_test",
        authMode: "bearer",
        customHeaders: "X-Custom: val1\nUser-Agent: ShopBot/1.0",
    });
    assert.equal(bearerGet.Accept, "application/json");
    assert.equal(bearerGet.Authorization, "Bearer sk_test");
    assert.equal(bearerGet["X-Custom"], "val1");
    assert.equal("Content-Type" in bearerGet, false);

    const xKeyPost = buildProviderHeaders({
        apiKey: "k123",
        authMode: "x-api-key",
        includeJsonContentType: true,
    });
    assert.equal(xKeyPost["X-Api-Key"], "k123");
    assert.equal(xKeyPost["Content-Type"], "application/json");
    assert.equal(xKeyPost.Authorization, undefined);

    assert.equal(
        appendProviderQueryAuth("https://p.test/products?active=1", { apiKey: "a b", authMode: "query" }),
        "https://p.test/products?active=1&api_key=a%20b",
    );
});

test("detectProviderApiFormat nhận diện teleshop qua cấu hình tường minh hoặc /api/v1/orders", () => {
    assert.equal(detectProviderApiFormat({ apiFormat: "teleshop", purchaseEndpoint: "/orders" }), "teleshop");
    assert.equal(detectProviderApiFormat({ purchaseEndpoint: "/api/v1/orders" }), "teleshop");
    assert.equal(detectProviderApiFormat({ listEndpoint: "/api/v1/products", purchaseEndpoint: "/orders" }), "teleshop");
    assert.equal(detectProviderApiFormat({ listEndpoint: "/products", purchaseEndpoint: "/orders" }), "standard");
});

test("buildTeleShopIdempotencyKey luôn hợp lệ 8-128 ký tự [A-Za-z0-9_.:-]", () => {
    const kShort = buildTeleShopIdempotencyKey("12");
    assert.ok(kShort.length >= 8 && kShort.length <= 128);
    assert.match(kShort, /^[A-Za-z0-9_.:-]+$/);

    const kLong = buildTeleShopIdempotencyKey("674a" + "x".repeat(160));
    assert.equal(kLong.length, 128);
    assert.match(kLong, /^[A-Za-z0-9_.:-]+$/);
});

test("findMatchingProviderProduct và evaluateProviderStock xử lý đúng TeleShop catalog", () => {
    const products = [
        { id: "legacy-3bbfe6d674a19e99", code: "LAYMAIL", name: "GMAIL NEW LOG PHONE", price: 4500, active: 1, stock: 2 },
        { id: "legacy-2", code: "HOTMAIL", price: 120, active: 0, stock: 50 },
    ];
    const foundById = findMatchingProviderProduct(products, { providerProductId: "legacy-3bbfe6d674a19e99", idField: "id" });
    assert.equal(foundById?.code, "LAYMAIL");
    assert.equal(evaluateProviderStock(foundById, { quantity: 1, stockField: "stock" }).outOfStock, false);
    assert.equal(evaluateProviderStock(foundById, { quantity: 3, stockField: "stock" }).outOfStock, true);

    const inactive = findMatchingProviderProduct(products, { providerProductId: "HOTMAIL", idField: "code" });
    assert.equal(evaluateProviderStock(inactive, { quantity: 1, stockField: "stock" }).outOfStock, true);

    assert.equal(extractProviderProductList({ data: products }).length, 2);
});

test("buildProviderPurchaseRequest tạo đúng request TeleShop API v1 (product_code + Idempotency-Key)", () => {
    const found = { id: "legacy-3bbfe6d674a19e99", code: "LAYMAIL" };
    const req = buildProviderPurchaseRequest({
        config: {
            baseUrl: "https://tele-shop.shopmail247.workers.dev/",
            purchaseEndpoint: "/api/v1/orders",
            apiKey: "sk_test_123",
            authMode: "bearer",
            apiFormat: "teleshop",
            providerProductId: "legacy-3bbfe6d674a19e99",
        },
        order: { id: "6929b4d01234567890abcdef", quantity: 2 },
        orderCode: "90ABCDEF",
        foundProduct: found,
    });
    assert.equal(req.format, "teleshop");
    assert.equal(req.url, "https://tele-shop.shopmail247.workers.dev/api/v1/orders");
    assert.equal(req.headers.Authorization, "Bearer sk_test_123");
    assert.equal(req.headers["Idempotency-Key"], "viesop:6929b4d01234567890abcdef");
    assert.deepEqual(req.body, { product_code: "LAYMAIL", quantity: 2 });

    const stdReq = buildProviderPurchaseRequest({
        config: {
            baseUrl: "https://other.test",
            purchaseEndpoint: "/orders",
            apiKey: "abc",
            authMode: "bearer",
            providerProductId: "SKU1",
        },
        order: { id: "ord1", quantity: 1 },
        orderCode: "ORD1",
    });
    assert.equal(stdReq.format, "standard");
    assert.equal(stdReq.headers["Idempotency-Key"], undefined);
    assert.deepEqual(stdReq.body, { productId: "SKU1", quantity: 1, orderId: "ORD1" });
});

test("extractApiDeliveryContent nối mảng TeleShop bằng xuống dòng và từ chối response lỗi", () => {
    const multi = extractApiDeliveryContent({
        success: true,
        id: "111",
        product_code: "LAYMAIL",
        data: ["acc1@gmail.com|pass1|rec1", "acc2@gmail.com|pass2|rec2"],
    });
    assert.equal(multi, "acc1@gmail.com|pass1|rec1\nacc2@gmail.com|pass2|rec2");

    assert.throws(
        () => extractApiDeliveryContent({ success: false, message: "Số dư không đủ" }),
        /Số dư không đủ/,
    );
    assert.throws(
        () => extractApiDeliveryContent({ error: "BAD_REQUEST", code: 400 }),
        /BAD_REQUEST/,
    );
    assert.throws(
        () => extractApiDeliveryContent({ success: true, data: [] }),
        /empty/,
    );
});

test("isDefinitiveApiCallRejection phân biệt từ chối đồng bộ (nhả WIP) với lỗi mơ hồ (giữ WIP)", () => {
    // 409 INSUFFICIENT_BALANCE từ TeleShop -> chắc chắn chưa tạo đơn
    assert.equal(isDefinitiveApiCallRejection({
        httpStatus: 409,
        responseJson: { success: false, error: "INSUFFICIENT_BALANCE", message: "Số dư không đủ." },
    }), true);

    // 409 conflict / không rõ body -> giữ WIP tránh mua trùng
    assert.equal(isDefinitiveApiCallRejection({
        httpStatus: 409,
        responseJson: { success: false, error: "DUPLICATE_IDEMPOTENCY_KEY" },
    }), false);
    assert.equal(isDefinitiveApiCallRejection({ httpStatus: 409 }), false);

    // 4xx chuẩn trừ 409 -> chắc chắn từ chối trước khi tạo đơn
    for (const status of [400, 401, 402, 403, 404, 422, 429]) {
        assert.equal(isDefinitiveApiCallRejection({ httpStatus: status }), true);
    }

    // 5xx / timeout / lỗi mạng -> mơ hồ, giữ WIP
    assert.equal(isDefinitiveApiCallRejection({ httpStatus: 500 }), false);
    assert.equal(isDefinitiveApiCallRejection({ httpStatus: 502 }), false);
    assert.equal(isDefinitiveApiCallRejection(new Error("Timeout (30s)")), false);

    // extractApiDeliveryContent ném lỗi khi provider trả success:false (HTTP 200) -> providerRejected
    let captured = null;
    try {
        extractApiDeliveryContent({ success: false, error: "INSUFFICIENT_BALANCE", message: "Số dư không đủ" });
    } catch (e) {
        captured = e;
    }
    assert.equal(isDefinitiveApiCallRejection(captured), true);

    // Provider trả success:true nhưng mảng rỗng -> vẫn mơ hồ, giữ WIP
    let emptySuccess = null;
    try {
        extractApiDeliveryContent({ success: true, data: [] });
    } catch (e) {
        emptySuccess = e;
    }
    assert.equal(isDefinitiveApiCallRejection(emptySuccess), false);
});

test("parseApiCallConfig, extractProviderStockCount và isProductInStock đồng bộ tồn kho API_CALL", () => {
    const prod = {
        id: "p-api",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://tele-shop.shopmail247.workers.dev/",
            listEndpoint: "/api/v1/products",
            purchaseEndpoint: "/api/v1/orders",
            providerProductCode: "LAYMAIL",
            apiKey: "sk_test",
        }),
    };
    const cfg = parseApiCallConfig(prod);
    assert.equal(cfg?.baseUrl, "https://tele-shop.shopmail247.workers.dev");
    assert.equal(cfg?.apiFormat, "teleshop");
    assert.equal(cfg?.stockField, "stock");

    assert.equal(extractProviderStockCount({ code: "LAYMAIL", active: 1, stock: 0 }, { stockField: "stock" }), 0);
    assert.equal(extractProviderStockCount({ code: "LAYMAIL", active: 0, stock: 50 }, { stockField: "stock" }), 0);
    assert.equal(extractProviderStockCount({ code: "LAYMAIL", active: 1, stock: 7 }, { stockField: "stock" }), 7);
    assert.equal(extractProviderStockCount({ code: "X", active: 1, stock: true }, { stockField: "stock" }), null);

    assert.equal(hasTrackedStockCount(prod, 0), true);
    assert.equal(hasTrackedStockCount(prod, null), false);
    assert.equal(isProductInStock(prod, 0), false);
    assert.equal(isProductInStock(prod, 7), true);
    assert.equal(isProductInStock(prod, null), true);
    assert.equal(isProductInStock({ deliveryMode: "STOCK_LINES" }, 0), false);
});
