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
    resolveProviderPurchaseCurrencies,
    buildProviderPurchaseRequest,
    extractApiDeliveryContent,
    isDefinitiveApiCallRejection,
    isApiCallInsufficientBalanceError,
    isApiCallProviderBusyError,
    extractProviderBalance,
    extractProviderUnitCost,
    parseApiCallConfig,
    extractProviderStockCount,
    hasTrackedStockCount,
    isProductInStock,
    getApiPurchaseRequirements,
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
    assert.equal(extractProviderStockCount({ code: "X", quantity: "14" }), 14);
    assert.equal(extractProviderStockCount({ code: "X", available: 9 }, { stockField: "" }), 9);
    assert.equal(extractProviderStockCount({ code: "X", qty: 3 }, { stockField: "missing_field" }), 3);
    assert.equal(extractProviderStockCount({ code: "X", available_quantity: 22 }, { stockField: "stock" }), 22);

    assert.equal(hasTrackedStockCount(prod, 0), true);
    assert.equal(hasTrackedStockCount(prod, null), false);
    assert.equal(isProductInStock(prod, 0), false);
    assert.equal(isProductInStock(prod, 7), true);
    assert.equal(isProductInStock(prod, null), true);
    assert.equal(isProductInStock({ deliveryMode: "STOCK_LINES" }, 0), false);
});

test("mrdev Shop API v1 (gemini.mrdev.cyou): detect format, stock available_quantity/in_stock, buy body { product, quantity } và trích cdks", () => {
    assert.equal(detectProviderApiFormat({ apiFormat: "mrdev", purchaseEndpoint: "/buy" }), "mrdev");
    assert.equal(detectProviderApiFormat({ purchaseEndpoint: "/api/v1/shop/buy" }), "mrdev");
    assert.equal(detectProviderApiFormat({ listEndpoint: "/api/v1/shop/products", purchaseEndpoint: "/buy" }), "mrdev");

    const prod = {
        id: "prod-g3m",
        deliveryMode: "API_CALL",
        payload: JSON.stringify({
            baseUrl: "https://gemini.mrdev.cyou/",
            listEndpoint: "/api/v1/shop/products",
            purchaseEndpoint: "/api/v1/shop/buy",
            providerProductId: "gemini_3m_g3m",
            providerProductCode: "gemini_3m_g3m",
            authMode: "x-api-key",
            apiKey: "ggone_dummy_test",
        }),
    };
    const cfg = parseApiCallConfig(prod);
    assert.equal(cfg?.baseUrl, "https://gemini.mrdev.cyou");
    assert.equal(cfg?.apiFormat, "mrdev");
    assert.equal(cfg?.idField, "product");
    assert.equal(cfg?.stockField, "available_quantity");

    const upstreamCatalog = [
        { product: "gemini_12m", in_stock: false, available_quantity: 0 },
        { product: "gemini_3m_g3m", in_stock: true, available_quantity: 69 },
    ];
    const foundG3m = findMatchingProviderProduct(upstreamCatalog, {
        providerProductId: cfg.providerProductId,
        providerProductCode: cfg.providerProductCode,
        idField: cfg.idField,
    });
    assert.equal(foundG3m?.product, "gemini_3m_g3m");
    assert.equal(extractProviderStockCount(foundG3m, { stockField: cfg.stockField }), 69);
    assert.equal(evaluateProviderStock(foundG3m, { quantity: 2, stockField: cfg.stockField }).outOfStock, false);
    assert.equal(evaluateProviderStock(foundG3m, { quantity: 70, stockField: cfg.stockField }).outOfStock, true);

    const outItem = { product: "gemini_3m_g3m", in_stock: false, available_quantity: 5 };
    assert.equal(extractProviderStockCount(outItem, { stockField: cfg.stockField }), 0);
    assert.equal(evaluateProviderStock(outItem, { quantity: 1, stockField: cfg.stockField }).outOfStock, true);

    const buyReq = buildProviderPurchaseRequest({
        config: cfg,
        order: { id: "ord-g3m-1", quantity: 2 },
        orderCode: "ORDG3M1",
        foundProduct: foundG3m,
    });
    assert.equal(buyReq.format, "mrdev");
    assert.equal(buyReq.url, "https://gemini.mrdev.cyou/api/v1/shop/buy");
    assert.equal(buyReq.headers["X-Api-Key"], "ggone_dummy_test");
    assert.equal(buyReq.headers["Content-Type"], "application/json");
    assert.deepEqual(buyReq.body, { product: "gemini_3m_g3m", quantity: 2 });

    const cdksContent = extractApiDeliveryContent({
        ok: true,
        order_id: "CDK3M-12345-AB12",
        product: "gemini_3m_g3m",
        quantity: 2,
        data: {
            cdks: ["G3M-AAAA-BBBB", "G3M-CCCC-DDDD"],
            redeem_url: "https://gemini.mrdev.cyou/cdk",
        },
    });
    assert.equal(cdksContent, "G3M-AAAA-BBBB\nG3M-CCCC-DDDD");

    assert.throws(
        () => extractApiDeliveryContent({
            ok: true,
            data: { cdks: [], redeem_url: "https://gemini.mrdev.cyou/cdk" },
        }),
        /empty/,
    );
});

test("isApiCallInsufficientBalanceError nhận diện đúng lỗi hết số dư nguồn và bỏ qua lỗi khác", () => {
    assert.equal(isApiCallInsufficientBalanceError({
        httpStatus: 409,
        responseJson: { success: false, error: "INSUFFICIENT_BALANCE", message: "Số dư không đủ." },
    }), true);

    assert.equal(isApiCallInsufficientBalanceError({
        httpStatus: 402,
        responseJson: { ok: false, error: "insufficient_donate_credits", message: "Không đủ Credit Donate" },
    }), true);

    let http200Rejected = null;
    try {
        extractApiDeliveryContent({ success: false, message: "Số dư không đủ" });
    } catch (e) {
        http200Rejected = e;
    }
    assert.equal(isApiCallInsufficientBalanceError(http200Rejected), true);

    // 409 hết hàng (OUT_OF_STOCK) KHÔNG phải hết số dư
    assert.equal(isApiCallInsufficientBalanceError({
        httpStatus: 409,
        responseJson: { success: false, error: "OUT_OF_STOCK", message: "Hết hàng" },
    }), false);

    // 409 trùng idempotency hoặc 500/timeout KHÔNG phải từ chối thiếu số dư
    assert.equal(isApiCallInsufficientBalanceError({
        httpStatus: 409,
        responseJson: { success: false, error: "DUPLICATE_IDEMPOTENCY_KEY" },
    }), false);
    assert.equal(isApiCallInsufficientBalanceError({
        httpStatus: 500,
        message: "INSUFFICIENT_BALANCE",
    }), false);
    assert.equal(isApiCallInsufficientBalanceError(new Error("Timeout (30s)")), false);
});

test("parseApiCallConfig, extractProviderBalance và extractProviderUnitCost hỗ trợ teleshop, mrdev và standard", () => {
    const teleCfg = parseApiCallConfig({
        baseUrl: "https://tele-shop.shopmail247.workers.dev/",
        listEndpoint: "/api/v1/products",
        purchaseEndpoint: "/api/v1/orders",
    });
    assert.equal(teleCfg?.balanceEndpoint, "/api/v1/balance");

    const mrCfg = parseApiCallConfig({
        baseUrl: "https://gemini.mrdev.cyou/",
        listEndpoint: "/api/v1/shop/products",
        purchaseEndpoint: "/api/v1/shop/buy",
    });
    assert.equal(mrCfg?.balanceEndpoint, "/api/v1/me");

    const customCfg = parseApiCallConfig({
        baseUrl: "https://custom.example",
        listEndpoint: "/items",
        purchaseEndpoint: "/buy",
        balanceEndpoint: "/my-wallet",
    });
    assert.equal(customCfg?.apiFormat, "standard");
    assert.equal(customCfg?.balanceEndpoint, "/my-wallet");

    const teleBal = extractProviderBalance({
        user: { nap_name: "HOTROVPLUS", balance: 152500 },
        balance: 152500,
    }, { apiFormat: "teleshop" });
    assert.deepEqual(teleBal, {
        balance: 152500,
        unit: "VND",
        acceptingOrders: true,
        accountLabel: "HOTROVPLUS",
        topupUrl: "",
        creditPriceVnd: null,
    });

    const mrBal = extractProviderBalance({
        ok: true,
        username: "@mortal_vic",
        usable_credits: 1829,
        donate_credits: 882,
        credit_price_vnd: 5000,
        topup_url: "https://gemini.mrdev.cyou/?uid=1",
        accepting_orders: true,
        maintenance: false,
    }, { apiFormat: "mrdev" });
    assert.deepEqual(mrBal, {
        balance: 1829,
        unit: "credits",
        acceptingOrders: true,
        accountLabel: "@mortal_vic",
        topupUrl: "https://gemini.mrdev.cyou/?uid=1",
        creditPriceVnd: 5000,
    });

    const mrPaused = extractProviderBalance({
        ok: true,
        usable_credits: 500,
        accepting_orders: false,
    }, { apiFormat: "mrdev" });
    assert.equal(mrPaused?.acceptingOrders, false);

    assert.equal(extractProviderBalance({ ok: false, error: "unauthorized" }, { apiFormat: "mrdev" }), null);

    const stdBal = extractProviderBalance({ data: { balance: 42000 } }, { apiFormat: "standard" });
    assert.equal(stdBal?.balance, 42000);
    assert.equal(stdBal?.unit, "");

    assert.deepEqual(extractProviderUnitCost({ price: 4500, custom_price: 4000 }, { apiFormat: "teleshop" }), { unitCost: 4000, unit: "VND" });
    assert.deepEqual(extractProviderUnitCost({ price: 4500, custom_price: null }, { apiFormat: "teleshop" }), { unitCost: 4500, unit: "VND" });
    assert.deepEqual(extractProviderUnitCost({ price_credits: 9, price_vnd: 45000 }, { apiFormat: "mrdev" }), { unitCost: 9, unit: "credits" });
    assert.deepEqual(extractProviderUnitCost({ cost: 120 }, { apiFormat: "standard" }), { unitCost: 120, unit: "" });
});

test("isDefinitiveApiCallRejection và isApiCallProviderBusyError nhận diện TeleShop 409 SUPPLIER_ORDER_PENDING", () => {
    const teleshopBusy = {
        httpStatus: 409,
        responseJson: {
            success: false,
            error: "SUPPLIER_ORDER_PENDING",
            message: "Đơn f73699b1-7c64-4822-8a51-c78f836525cb đang được xử lý. Không tạo đơn mới.",
        },
    };
    assert.equal(isDefinitiveApiCallRejection(teleshopBusy), true);
    assert.equal(isApiCallProviderBusyError(teleshopBusy), true);
    assert.equal(isApiCallInsufficientBalanceError(teleshopBusy), false);

    assert.equal(isApiCallProviderBusyError({ httpStatus: 429, responseJson: { error: "RATE_LIMITED" } }), true);
    assert.equal(isApiCallProviderBusyError({ httpStatus: 409, responseJson: { success: false, error: "SUPPLIER_BUSY" } }), true);

    assert.equal(isApiCallProviderBusyError({
        httpStatus: 409,
        responseJson: { success: false, error: "INSUFFICIENT_BALANCE" },
    }), false);
    assert.equal(isApiCallProviderBusyError({
        httpStatus: 409,
        responseJson: { success: false, error: "OUT_OF_STOCK" },
    }), false);
    assert.equal(isApiCallProviderBusyError({
        httpStatus: 409,
        responseJson: { success: false, error: "DUPLICATE_IDEMPOTENCY_KEY" },
    }), false);
    assert.equal(isApiCallProviderBusyError({ httpStatus: 500 }), false);
    assert.equal(isApiCallProviderBusyError(new Error("Timeout (30s)")), false);
});

test("QwanHaiShop Telehub API v1 (telehub): detect format, config defaults, buy body, balance, unitCost & errors", () => {
    assert.equal(detectProviderApiFormat({ apiFormat: "telehub" }), "telehub");
    assert.equal(detectProviderApiFormat({ purchaseEndpoint: "/api/v1/telehub/buy" }), "telehub");
    assert.equal(
        detectProviderApiFormat({ apiFormat: "standard", purchaseEndpoint: "/api/v1/telehub/buy", listEndpoint: "/api/v1/telehub/products" }),
        "telehub",
    );

    const cfg = parseApiCallConfig({
        baseUrl: "https://shop.qwanhailuna.io.vn/",
        listEndpoint: "/api/v1/telehub/products",
        purchaseEndpoint: "/api/v1/telehub/buy",
        providerProductId: "58",
        authMode: "x-api-key",
        apiKey: "QWANHAI_test_key",
    });
    assert.equal(cfg?.apiFormat, "telehub");
    assert.equal(cfg?.idField, "id");
    assert.equal(cfg?.stockField, "stock");
    assert.equal(cfg?.balanceEndpoint, "/api/v1/telehub/user");

    const buyReq = buildProviderPurchaseRequest({
        config: cfg,
        order: { id: "ord-qh-1", quantity: 2 },
        orderCode: "ORDQH1",
    });
    assert.equal(buyReq.format, "telehub");
    assert.equal(buyReq.url, "https://shop.qwanhailuna.io.vn/api/v1/telehub/buy");
    assert.equal(buyReq.headers["X-Api-Key"], "QWANHAI_test_key");
    assert.deepEqual(buyReq.body, { product_id: 58, quantity: 2, currency: "vnd" });

    const content = extractApiDeliveryContent({
        success: true,
        message: "Mua hang thanh cong!",
        data: {
            order_id: 109,
            accounts: ["mail1@gmail.com|p1|2fa1", "mail2@gmail.com|p2|2fa2"],
            items: [{ sku: "QH1-1", account: "mail1@gmail.com|p1|2fa1" }],
        },
    });
    assert.equal(content, "mail1@gmail.com|p1|2fa1\nmail2@gmail.com|p2|2fa2");

    const bal = extractProviderBalance({
        success: true,
        data: {
            full_name: "Blueky",
            username: "mortal_vic",
            telegram_id: 8548644671,
            balance: 250000,
            balance_usdt: 0,
        },
    }, { apiFormat: "telehub" });
    assert.deepEqual(bal, {
        balance: 250000,
        unit: "VND",
        acceptingOrders: true,
        accountLabel: "mortal_vic",
        topupUrl: "",
        creditPriceVnd: null,
    });

    assert.deepEqual(
        extractProviderUnitCost({ id: 58, price: 24999, price_vnd: 24999 }, { apiFormat: "telehub" }),
        { unitCost: 24999, unit: "VND" },
    );

    // HTTP 400 không dấu từ QwanHai -> nhận diện hết số dư
    assert.equal(isApiCallInsufficientBalanceError({
        httpStatus: 400,
        responseJson: { success: false, message: "So du khong du de thanh toan." },
    }), true);

    // HTTP 409 tranh chấp tồn kho từ QwanHai -> nhả WIP & retry
    const race409 = {
        httpStatus: 409,
        responseJson: { success: false, message: "Hang vua duoc mua boi giao dich khac." },
    };
    assert.equal(isDefinitiveApiCallRejection(race409), true);
    assert.equal(isApiCallProviderBusyError(race409), true);

    // TunvnMMO variant: /api/balance trả balance_vnd ở top-level & HTTP 409 tiếng Anh
    const tunvnBal = extractProviderBalance({
        success: true,
        user_id: 8548644671,
        username: null,
        balance_vnd: 125000,
        balance_usdt: 2.5,
        usdt_vnd: 25979,
    }, { apiFormat: "telehub" });
    assert.deepEqual(tunvnBal, {
        balance: 125000,
        unit: "VND",
        balanceUsdt: 2.5,
        acceptingOrders: true,
        accountLabel: "",
        topupUrl: "",
        creditPriceVnd: null,
    });
    const tunvnCfg = parseApiCallConfig({
        baseUrl: "https://tunvnmmo.duckdns.org/",
        apiFormat: "telehub",
        authMode: "x-api-key",
        apiKey: "tunvn_test_key",
        listEndpoint: "/api/products",
        purchaseEndpoint: "/api/buy",
        balanceEndpoint: "/api/balance",
        providerProductId: "87",
    });
    assert.equal(tunvnCfg?.balanceEndpoint, "/api/balance");
    assert.equal(tunvnCfg?.idField, "id");
    assert.equal(tunvnCfg?.stockField, "stock");
    const tunvnBuy = buildProviderPurchaseRequest({
        config: tunvnCfg,
        order: { id: "ord-tunvn-1", quantity: 1 },
        orderCode: "ORDTV1",
    });
    assert.equal(tunvnBuy.url, "https://tunvnmmo.duckdns.org/api/buy");
    assert.deepEqual(tunvnBuy.body, { product_id: 87, quantity: 1, currency: "vnd" });
    assert.equal(
        extractApiDeliveryContent({
            success: true,
            order: { order_group: "ORD1", product: "Capcut Pro 1M(FW)", quantity: 1, total_price: 27900, currency: "VND" },
            items: ["mail@example.com | pass123"],
            new_balance: 97100,
        }),
        "mail@example.com | pass123",
    );
    const tunvn409 = {
        httpStatus: 409,
        responseJson: { success: false, error: "Stock was just purchased by another buyer; safe to retry" },
    };
    assert.equal(isDefinitiveApiCallRejection(tunvn409), true);
    assert.equal(isApiCallProviderBusyError(tunvn409), true);
});

test("Canboso Buyer API v2 (canboso): detect, nested stock/price, account + slot + upgrade_account requests & responses", () => {
    assert.equal(detectProviderApiFormat({ baseUrl: "https://canboso.com" }), "canboso");
    assert.equal(detectProviderApiFormat({ purchaseEndpoint: "/api/v2/telegram-buyer/purchase" }), "canboso");

    const acctItem = {
        productId: "6b2d2880a3097384b5865f5c",
        name: "CapCut Pro VIP 6-7 Tháng - BHF",
        productType: "account",
        price: { amount: 223000, currency: "VND" },
        availability: { available: 5, sold: 485 },
        purchaseRequirements: {},
    };
    const cfgAcct = parseApiCallConfig({
        baseUrl: "https://canboso.com/",
        apiFormat: "canboso",
        authMode: "x-api-key",
        apiKey: "tgb_test_key",
        listEndpoint: "/api/v2/telegram-buyer/products",
        purchaseEndpoint: "/api/v2/telegram-buyer/purchase",
        providerProductId: acctItem.productId,
        productType: "account",
    });
    assert.equal(cfgAcct?.idField, "productId");
    assert.equal(cfgAcct?.stockField, "availability.available");
    assert.equal(cfgAcct?.balanceEndpoint, "/api/v2/telegram-buyer/balance");
    assert.equal(extractProviderStockCount(acctItem, { stockField: cfgAcct.stockField }), 5);
    assert.equal(evaluateProviderStock(acctItem, { quantity: 6, stockField: cfgAcct.stockField }).outOfStock, true);
    assert.equal(evaluateProviderStock(acctItem, { quantity: 2, stockField: cfgAcct.stockField }).outOfStock, false);
    assert.deepEqual(extractProviderUnitCost(acctItem, { apiFormat: "canboso" }), { unitCost: 223000, unit: "VND" });
    assert.equal(getApiPurchaseRequirements(cfgAcct), null);

    const buyAcct = buildProviderPurchaseRequest({
        config: cfgAcct,
        order: { id: "ord-cb-1", quantity: 2 },
        orderCode: "ORDCB1",
        foundProduct: acctItem,
    });
    assert.equal(buyAcct.url, "https://canboso.com/api/v2/telegram-buyer/purchase");
    assert.equal(buyAcct.headers["X-Api-Key"], "tgb_test_key");
    assert.ok(buyAcct.headers["Idempotency-Key"]);
    assert.deepEqual(buyAcct.body, { product_id: acctItem.productId, quantity: 2 });

    assert.equal(
        extractApiDeliveryContent({
            success: true,
            lang: "vi",
            order: { orderCode: "ORD1", status: "completed", productType: "account" },
            payment: { amount: 446000, currency: "VND", balance: 100000 },
            delivery: {
                accounts: [{ user: "u1@mail.com", password: "pw1", verifyEmail: "rec@mail.com" }],
            },
        }),
        "u1@mail.com | pw1 | rec@mail.com",
    );

    const cfgSlot = parseApiCallConfig({
        ...cfgAcct,
        providerProductId: "6b07c88a3eee0b05f307a982",
        productType: "slot",
        purchaseRequirements: { customerEmail: true, quantityFixed: 1 },
    });
    assert.deepEqual(getApiPurchaseRequirements(cfgSlot), {
        needsCustomerEmail: true,
        needsCustomerAccounts: false,
        quantityFixed: 1,
        productType: "slot",
    });
    assert.throws(() => buildProviderPurchaseRequest({ config: cfgSlot, order: { id: "ord-cb-2", quantity: 1 } }));
    const buySlot = buildProviderPurchaseRequest({
        config: cfgSlot,
        order: { id: "ord-cb-2", quantity: 1, providerCustomerInput: { email: "buyer@gmail.com" } },
    });
    assert.deepEqual(buySlot.body, {
        product_id: "6b07c88a3eee0b05f307a982",
        quantity: 1,
        customer_email: "buyer@gmail.com",
    });
    const slotMsg = extractApiDeliveryContent({
        success: true,
        lang: "vi",
        order: {
            orderCode: "ORD_SLOT_1",
            status: "paid",
            productType: "slot",
            customerEmail: "buyer@gmail.com",
            fulfillmentStatus: "waiting_seller",
            autoCompleted: false,
        },
        payment: { amount: 90000, currency: "VND", balance: 250000 },
    });
    assert.match(slotMsg, /ORD_SLOT_1/);
    assert.match(slotMsg, /buyer@gmail.com/);

    const cfgUp = parseApiCallConfig({
        ...cfgAcct,
        providerProductId: "6b04aa12751552cecb436e06",
        productType: "upgrade_account",
        purchaseRequirements: { customerAccounts: true },
    });
    assert.equal(getApiPurchaseRequirements(cfgUp)?.needsCustomerAccounts, true);
    const buyUp = buildProviderPurchaseRequest({
        config: cfgUp,
        order: { id: "ord-cb-3", quantity: 1, providerCustomerInput: { accounts: ["MyShopBot", "MyShopBot", "OtherBot"] } },
    });
    assert.deepEqual(buyUp.body, {
        product_id: "6b04aa12751552cecb436e06",
        quantity: 2,
        customer_accounts: ["MyShopBot", "OtherBot"],
    });

    assert.deepEqual(
        extractProviderBalance({ success: true, lang: "vi", currency: "VND", balance: 500000, updatedAt: null }, { apiFormat: "canboso" }),
        {
            balance: 500000,
            unit: "VND",
            acceptingOrders: true,
            accountLabel: "",
            topupUrl: "",
            creditPriceVnd: null,
        },
    );
});

test("Bunnies Shop Worker API v1 (bunnies): detect format, available_stock, category_id order body & profile balance", () => {
    const cfg = parseApiCallConfig({
        baseUrl: "https://telegram-shop-bot.bunnies-shop-bot.workers.dev/",
        apiFormat: "bunnies",
        authMode: "bearer",
        apiKey: "sk_live_bunnies_test",
        listEndpoint: "/api/v1/products",
        purchaseEndpoint: "/api/v1/orders",
        providerProductId: "2",
    });
    assert.equal(cfg?.apiFormat, "bunnies");
    assert.equal(cfg?.idField, "id");
    assert.equal(cfg?.stockField, "available_stock");
    assert.equal(cfg?.balanceEndpoint, "/api/v1/profile");

    const foundItem = { id: 2, name: "CHATGPT PLUS UPI", price: 120000, price_vnd: 120000, available_stock: 4 };
    assert.equal(extractProviderStockCount(foundItem, { stockField: cfg.stockField }), 4);

    const buyReq = buildProviderPurchaseRequest({
        config: cfg,
        order: { id: "ord_bunnies_01", quantity: 2 },
        foundProduct: foundItem,
    });
    assert.equal(buyReq.format, "bunnies");
    assert.equal(buyReq.url, "https://telegram-shop-bot.bunnies-shop-bot.workers.dev/api/v1/orders");
    assert.equal(buyReq.headers.Authorization, "Bearer sk_live_bunnies_test");
    assert.equal(buyReq.headers["Idempotency-Key"], "viesop:ord_bunnies_01");
    assert.deepEqual(buyReq.body, { category_id: 2, quantity: 2, currency: "VND" });

    const retryReq = buildProviderPurchaseRequest({
        config: cfg,
        order: { id: "ord_bunnies_01", quantity: 2, apiCallAttempt: 1 },
        foundProduct: foundItem,
    });
    assert.equal(retryReq.headers["Idempotency-Key"], "viesop:ord_bunnies_01:r1");

    const bal = extractProviderBalance({
        success: true,
        data: { id: 39, username: "mortal_vic", balance: 360000, balance_usdt: 0 },
    }, { apiFormat: "bunnies" });
    assert.equal(bal?.balance, 360000);
    assert.equal(bal?.unit, "VND");
    assert.equal(bal?.accountLabel, "mortal_vic");

    const dualBal = extractProviderBalance({
        success: true,
        data: { id: 39, username: "mortal_vic", balance: 80000, balance_usdt: 36363636363663 },
    }, { apiFormat: "bunnies" });
    assert.equal(dualBal?.balance, 80000);
    assert.equal(dualBal?.balanceUsdt, 36363636363663);
    assert.equal(dualBal?.unit, "VND");

    const dualItem = {
        id: 2,
        name: "CHATGPT PLUS UPI",
        price: 120000,
        price_vnd: 120000,
        price_usdt: 4.8,
        available_currencies: ["VND", "USDT"],
        available_stock: 47,
    };
    assert.deepEqual(
        extractProviderUnitCost(dualItem, { apiFormat: "bunnies" }),
        { unitCost: 120000, unit: "VND", unitCostUsdt: 4.8 },
    );
    assert.deepEqual(
        resolveProviderPurchaseCurrencies({ config: cfg, foundProduct: dualItem }),
        ["VND", "USDT"],
    );
    assert.deepEqual(
        resolveProviderPurchaseCurrencies({
            config: { ...cfg, currency: "USDT" },
            foundProduct: dualItem,
        }),
        ["USDT", "VND"],
    );
    assert.deepEqual(
        resolveProviderPurchaseCurrencies({
            config: cfg,
            foundProduct: { id: 9, price: 0, price_usdt: 5, available_currencies: ["USDT"] },
        }),
        ["USDT"],
    );

    const usdtReq = buildProviderPurchaseRequest({
        config: cfg,
        order: { id: "ord_bunnies_01", quantity: 1 },
        foundProduct: dualItem,
        attempt: 1,
        currencyOverride: "USDT",
    });
    assert.equal(usdtReq.headers["Idempotency-Key"], "viesop:ord_bunnies_01:r1");
    assert.deepEqual(usdtReq.body, { category_id: 2, quantity: 1, currency: "USDT" });
});

test("tfymmo Buyer API v1: parse config, stock, wallet, purchase request, delivery key, and nested 409 error codes", () => {
    const cfg = parseApiCallConfig({
        baseUrl: "https://api.tfymmo.com",
        listEndpoint: "/v1/buyer/products",
        purchaseEndpoint: "/v1/buyer/orders",
        apiKey: "mktv_test_key_123",
        authMode: "x-api-key",
        providerProductId: "hke-18",
        currency: "VND",
    });
    assert.equal(cfg.apiFormat, "tfymmo");
    assert.equal(cfg.idField, "id");
    assert.equal(cfg.stockField, "stock");
    assert.equal(cfg.balanceEndpoint, "/v1/buyer/wallet");

    const item = {
        id: "hke-18",
        name: "Gmail Việt có 2FA ngâm 2-6 tháng",
        priceBotVnd: "25000",
        priceCtvVnd: "",
        priceUsdtCents: "92",
        stock: 26,
        visible: true,
    };
    assert.equal(extractProviderStockCount(item, { stockField: cfg.stockField }), 26);
    assert.equal(extractProviderStockCount({ ...item, visible: false }, { stockField: cfg.stockField }), 0);
    assert.deepEqual(
        extractProviderUnitCost(item, { apiFormat: "tfymmo" }),
        { unitCost: 25000, unit: "VND", unitCostUsdt: 0.92 },
    );
    assert.deepEqual(
        extractProviderUnitCost({ ...item, priceCtvVnd: "22000" }, { apiFormat: "tfymmo" }),
        { unitCost: 22000, unit: "VND", unitCostUsdt: 0.92 },
    );

    const bal = extractProviderBalance({ shop: "hoangke07", vndMinor: "150000", usdtMicro: "2500000" }, { apiFormat: "tfymmo" });
    assert.equal(bal?.balance, 150000);
    assert.equal(bal?.balanceUsdt, 2.5);
    assert.equal(bal?.unit, "VND");
    assert.equal(bal?.accountLabel, "hoangke07");

    assert.deepEqual(resolveProviderPurchaseCurrencies({ config: cfg, foundProduct: item }), ["VND", "USDT"]);

    const buyReq = buildProviderPurchaseRequest({
        config: cfg,
        order: { id: "6b2bc0001bed7e566ce59999", quantity: 2 },
        foundProduct: item,
        attempt: 0,
        currencyOverride: "VND",
    });
    assert.equal(buyReq.url, "https://api.tfymmo.com/v1/buyer/orders");
    assert.equal(buyReq.headers["X-Api-Key"], "mktv_test_key_123");
    assert.deepEqual(buyReq.body, {
        productId: "hke-18",
        qty: 2,
        requestId: "viesop:6b2bc0001bed7e566ce59999",
        currency: "VND",
        allowPreorder: false,
    });

    const delivered = extractApiDeliveryContent({
        order: { maDon: "ORD86PXHTY2", fulfillStatus: "delivered", deliveredKey: "acc1@gmail.com|pw|2fa" },
        wallet: { vndMinor: "100000", usdtMicro: "0" },
    });
    assert.equal(delivered, "acc1@gmail.com|pw|2fa");

    assert.throws(
        () => extractApiDeliveryContent({ order: { maDon: "ORD1", fulfillStatus: "awaiting_info", deliveredKey: "" } }),
        /not delivered yet/,
    );

    const shortErr = new Error("HTTP 409");
    shortErr.httpStatus = 409;
    shortErr.responseJson = { error: { code: "insufficient_vnd", message: "Not enough in the wallet you named." } };
    assert.equal(isDefinitiveApiCallRejection(shortErr), true);
    assert.equal(isApiCallInsufficientBalanceError(shortErr), true);

    const oosErr = new Error("HTTP 409");
    oosErr.httpStatus = 409;
    oosErr.responseJson = { error: { code: "out_of_stock", message: "That product is out of stock." } };
    assert.equal(isDefinitiveApiCallRejection(oosErr), true);
    assert.equal(isApiCallInsufficientBalanceError(oosErr), false);

    const dupErr = new Error("HTTP 409");
    dupErr.httpStatus = 409;
    dupErr.responseJson = { error: { code: "idempotency_conflict", message: "Different body" } };
    assert.equal(isDefinitiveApiCallRejection(dupErr), false);
});
