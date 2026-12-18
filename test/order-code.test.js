import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import prisma, { mapWhere } from "../src/lib/prisma.js";
import adminApiRouter from "../src/api-routes.js";
import {
    formatOrderCode,
    normalizeOrderCodeQuery,
    normalizeUsernameQuery,
    buildOrderIdSearchClauses,
} from "../src/order-code.js";

async function withServer(app, fn) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

function evalSimplePrismaWhere(doc, where = {}) {
    if (!where || !Object.keys(where).length) return true;
    for (const [key, value] of Object.entries(where)) {
        if (key === "AND" && Array.isArray(value)) {
            if (!value.every((sub) => evalSimplePrismaWhere(doc, sub))) return false;
            continue;
        }
        if (key === "OR" && Array.isArray(value)) {
            if (!value.some((sub) => evalSimplePrismaWhere(doc, sub))) return false;
            continue;
        }
        const fieldVal = doc[key];
        if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
            if ("in" in value) {
                if (!value.in.includes(fieldVal)) return false;
            }
            if ("not" in value) {
                if (fieldVal === value.not || (value.not === null && fieldVal == null)) return false;
            }
            if ("contains" in value) {
                const hay = String(fieldVal ?? "");
                const needle = String(value.contains ?? "");
                const ok = value.mode === "insensitive"
                    ? hay.toLowerCase().includes(needle.toLowerCase())
                    : hay.includes(needle);
                if (!ok) return false;
            }
        } else if (fieldVal !== value) {
            return false;
        }
    }
    return true;
}

test("formats one canonical eight-character order code", () => {
    assert.equal(formatOrderCode("9d34133d6a5f6"), "33D6A5F6");
    assert.equal(formatOrderCode("66a0189554c29d34133d6a60e"), "33D6A60E");
});

test("keeps short legacy IDs usable", () => {
    assert.equal(formatOrderCode("order-1"), "ORDER-1");
    assert.equal(formatOrderCode(null), "");
});

test("normalizeOrderCodeQuery & buildOrderIdSearchClauses handle #shortCode, SHOP/ORD prefixes, and 24-hex ObjectId", () => {
    assert.equal(normalizeOrderCodeQuery("#6CE63518"), "6CE63518");
    assert.equal(normalizeOrderCodeQuery('"#6CE63518"'), "6CE63518");
    assert.equal(normalizeOrderCodeQuery("SHOP6CE63518"), "6CE63518");
    assert.equal(normalizeOrderCodeQuery("ORD6CE63518"), "6CE63518");
    assert.equal(normalizeOrderCodeQuery("ORD-6CE63518"), "6CE63518");
    assert.equal(normalizeOrderCodeQuery("ORD6CE63518_DELIVERY.txt"), "6CE63518");
    assert.equal(normalizeUsernameQuery("@Winexopta"), "Winexopta");

    assert.deepEqual(buildOrderIdSearchClauses("#6CE63518", "id"), [
        { id: { contains: "6CE63518", mode: "insensitive" } },
    ]);
    assert.deepEqual(buildOrderIdSearchClauses("#6B1B93E33451B00C6CE63518", "id"), [
        { id: "6b1b93e33451b00c6ce63518" },
    ]);
});

test("MongoDB mapWhere translates id/orderId contains and uppercase 24-hex ObjectId cleanly", () => {
    const idContains = mapWhere({ id: { contains: "6CE63518", mode: "insensitive" } });
    assert.deepEqual(idContains, {
        $expr: {
            $regexMatch: {
                input: { $toString: "$_id" },
                regex: "6CE63518",
                options: "i",
            },
        },
    });

    const refContains = mapWhere({ orderId: { contains: "6CE63518", mode: "insensitive" } });
    assert.deepEqual(refContains, {
        $expr: {
            $regexMatch: {
                input: { $toString: { $ifNull: ["$orderId", ""] } },
                regex: "6CE63518",
                options: "i",
            },
        },
    });

    const exactUpper = mapWhere({ id: "6B1B93E33451B00C6CE63518" });
    assert.ok(exactUpper._id instanceof ObjectId);
    assert.equal(String(exactUpper._id), "6b1b93e33451b00c6ce63518");
});

test("GET /orders, /key-orders, and /transactions find orders by #shortCode, SHOP prefix, and @username", async () => {
    const prevSecret = process.env.ADMIN_SECRET;
    process.env.ADMIN_SECRET = "test-admin-order-search-secret";

    const sampleOrders = [
        {
            id: "6b1b93e33451b00c6ce63518",
            odelegramId: "8066328217",
            productId: "prod-1",
            status: "DELIVERED",
            quantity: 1,
            finalAmount: 25000,
            currency: "VND",
            paymentMethod: "vietqr",
            paymentRef: "SHOP6CE63518",
            deliveryRef: "STOCK:1",
            apikeyTokens: null,
            apikeyRenewKeyId: null,
            apikeyProfile: null,
            createdAt: new Date("2026-12-18T04:00:00Z"),
        },
        {
            id: "6b1b93e33451b00c12345678",
            odelegramId: "7969444282",
            productId: "prod-apikey",
            status: "DELIVERED",
            quantity: 1,
            finalAmount: 50000,
            currency: "VND",
            paymentMethod: "wallet",
            paymentRef: "WALLET:6b1b93e33451b00c12345678",
            deliveryRef: "API_KEY",
            apikeyTokens: 100_000_000,
            apikeyRenewKeyId: null,
            apikeyProfile: 1,
            createdAt: new Date("2026-12-18T05:00:00Z"),
        },
    ];
    const sampleUsers = [
        { id: "u1", telegramId: "8066328217", firstName: "Khach A", lastName: "", username: "khacha" },
        { id: "u2", telegramId: "7969444282", firstName: "Tim", lastName: "", username: "Winexopta" },
    ];
    const sampleProducts = [
        { id: "prod-1", name: "Gmail Reg New", code: "GMAIL_NEW", deliveryMode: "STOCK_LINES" },
        { id: "prod-apikey", name: "API Key", code: "__API_KEY__", deliveryMode: "API_KEY" },
    ];
    const sampleTransactions = [
        {
            id: "tx-1",
            walletId: "w-1",
            type: "PURCHASE",
            amount: -25000,
            status: "SUCCESS",
            orderId: "6b1b93e33451b00c6ce63518",
            paymentRef: null,
            description: "Mua hàng",
            createdAt: new Date("2026-12-18T04:00:00Z"),
            wallet: { id: "w-1", odelegramId: "8066328217", balance: 10000 },
        },
    ];

    const orig = {
        orderFindMany: prisma.order.findMany,
        orderCount: prisma.order.count,
        userFindMany: prisma.user.findMany,
        productFindMany: prisma.product.findMany,
        keyFindMany: prisma.issuedApiKey.findMany,
        walletFindMany: prisma.wallet.findMany,
        txFindMany: prisma.walletTransaction.findMany,
        txCount: prisma.walletTransaction.count,
        settingFindMany: prisma.setting.findMany,
        settingFindUnique: prisma.setting.findUnique,
    };

    prisma.user.findMany = async ({ where } = {}) => sampleUsers.filter((u) => evalSimplePrismaWhere(u, where));
    prisma.product.findMany = async ({ where } = {}) => sampleProducts.filter((p) => evalSimplePrismaWhere(p, where));
    prisma.issuedApiKey.findMany = async () => [];
    prisma.wallet.findMany = async ({ where } = {}) =>
        [{ id: "w-1", odelegramId: "8066328217" }, { id: "w-2", odelegramId: "7969444282" }]
            .filter((w) => evalSimplePrismaWhere(w, where));
    prisma.order.findMany = async ({ where } = {}) =>
        sampleOrders
            .filter((o) => evalSimplePrismaWhere(o, where))
            .map((o) => ({
                ...o,
                product: sampleProducts.find((p) => p.id === o.productId) || null,
                user: sampleUsers.find((u) => u.telegramId === o.odelegramId) || null,
            }));
    prisma.order.count = async ({ where } = {}) =>
        sampleOrders.filter((o) => evalSimplePrismaWhere(o, where)).length;
    prisma.walletTransaction.findMany = async ({ where } = {}) =>
        sampleTransactions.filter((tx) => evalSimplePrismaWhere(tx, where));
    prisma.walletTransaction.count = async ({ where } = {}) =>
        sampleTransactions.filter((tx) => evalSimplePrismaWhere(tx, where)).length;
    prisma.setting.findMany = async () => [];
    prisma.setting.findUnique = async () => null;

    const app = express();
    app.use("/api/admin-react", adminApiRouter);

    try {
        await withServer(app, async (baseUrl) => {
            const headers = { "x-admin-token": process.env.ADMIN_SECRET };

            // 1. Search by "#6CE63518" (exact case from user screenshot)
            const resHash = await fetch(`${baseUrl}/api/admin-react/orders?search=${encodeURIComponent("#6CE63518")}`, { headers });
            assert.equal(resHash.status, 200);
            const bodyHash = await resHash.json();
            assert.equal(bodyHash.total, 1);
            assert.equal(bodyHash.orders[0].id, "6b1b93e33451b00c6ce63518");

            // 2. Search by bare 8-char code "6ce63518"
            const resBare = await fetch(`${baseUrl}/api/admin-react/orders?search=6ce63518`, { headers });
            const bodyBare = await resBare.json();
            assert.equal(bodyBare.total, 1);
            assert.equal(bodyBare.orders[0].id, "6b1b93e33451b00c6ce63518");

            // 3. Search by "ORD6CE63518"
            const resOrd = await fetch(`${baseUrl}/api/admin-react/orders?search=ORD6CE63518`, { headers });
            const bodyOrd = await resOrd.json();
            assert.equal(bodyOrd.total, 1);
            assert.equal(bodyOrd.orders[0].id, "6b1b93e33451b00c6ce63518");

            // 4. Search by "@Winexopta"
            const resUser = await fetch(`${baseUrl}/api/admin-react/orders?search=${encodeURIComponent("@Winexopta")}`, { headers });
            const bodyUser = await resUser.json();
            assert.equal(bodyUser.total, 1);
            assert.equal(bodyUser.orders[0].id, "6b1b93e33451b00c12345678");

            // 5. Key orders search by all-digit 8-char hex tail "#12345678" and "12345678"
            const resKeyDigit = await fetch(`${baseUrl}/api/admin-react/key-orders?q=12345678`, { headers });
            const bodyKeyDigit = await resKeyDigit.json();
            assert.equal(bodyKeyDigit.total, 1);
            assert.equal(bodyKeyDigit.orders[0].id, "6b1b93e33451b00c12345678");

            // 6. Transactions search by "#6CE63518"
            const resTx = await fetch(`${baseUrl}/api/admin-react/transactions?search=${encodeURIComponent("#6CE63518")}`, { headers });
            const bodyTx = await resTx.json();
            assert.equal(bodyTx.total, 1);
            assert.equal(bodyTx.transactions[0].orderId, "6b1b93e33451b00c6ce63518");
        });
    } finally {
        prisma.order.findMany = orig.orderFindMany;
        prisma.order.count = orig.orderCount;
        prisma.user.findMany = orig.userFindMany;
        prisma.product.findMany = orig.productFindMany;
        prisma.issuedApiKey.findMany = orig.keyFindMany;
        prisma.wallet.findMany = orig.walletFindMany;
        prisma.walletTransaction.findMany = orig.txFindMany;
        prisma.walletTransaction.count = orig.txCount;
        prisma.setting.findMany = orig.settingFindMany;
        prisma.setting.findUnique = orig.settingFindUnique;
        if (prevSecret === undefined) delete process.env.ADMIN_SECRET;
        else process.env.ADMIN_SECRET = prevSecret;
    }
});
