import test from "node:test";
import assert from "node:assert/strict";

import { DIVIDER } from "../src/bot-ui/format.js";
import {
    buildCategoriesKeyboard,
    buildProductsKeyboard,
    compactProductLabel,
} from "../src/bot-ui/keyboards.js";

test("compactProductLabel và buildProductsKeyboard hiển thị đủ tên dài mà không cắt cụt ở 28 ký tự", () => {
    const products = [
        { id: "p1", name: "GPT OFFER BUSINESS 5S GGMAIL-NW", deliveryMode: "STOCK_LINES", price: 20000, currency: "VND" },
        { id: "p2", name: "GPT 100% GMAIL.COM OFFER OAICS-NW", deliveryMode: "STOCK_LINES", price: 4000, currency: "VND" },
        { id: "p3", name: "GPT OFFER BUSINESS X2 PLUS GMAIL-NW", deliveryMode: "STOCK_LINES", price: 40000, currency: "VND" },
        { id: "p4", name: "GPT PLUS GMAIL NO 5H LIMIT PIX-NW", deliveryMode: "TEXT", price: 49000, currency: "VND" },
    ];
    const stockById = new Map([
        ["p1", 0],
        ["p2", 434],
        ["p3", 0],
    ]);

    const rows = buildProductsKeyboard(products, { stockById, lang: "vi" }).reply_markup.inline_keyboard;
    assert.equal(rows[0][0].text, "[Hết hàng] GPT OFFER BUSINESS 5S GGMAIL-NW | 20k");
    assert.equal(rows[1][0].text, "[434] GPT 100% GMAIL.COM OFFER OAICS-NW | 4k");
    assert.equal(rows[2][0].text, "[Hết hàng] GPT OFFER BUSINESS X2 PLUS GMAIL-NW | 40k");
    assert.equal(rows[3][0].text, "GPT PLUS GMAIL NO 5H LIMIT PIX-NW | 49k");

    // Giá lẻ 500đ (2.5k), dưới 1000đ (220đ), USD ($4.8)
    assert.equal(
        compactProductLabel({ id: "p5", name: "MUSE AI 1B", deliveryMode: "API_CALL", price: 2500, currency: "VND" }, { stockById: new Map([["p5", 10]]) }),
        "[10] MUSE AI 1B | 2.5k",
    );
    assert.equal(
        compactProductLabel({ id: "p6", name: "HOTMAIL", deliveryMode: "API_CALL", price: 220, currency: "VND" }, { stockById: new Map([["p6", 5]]) }),
        "[5] HOTMAIL | 220đ",
    );
    assert.equal(
        compactProductLabel({ id: "p7", name: "GPT PLUS", deliveryMode: "API_CALL", price: 4.8, currency: "USD" }, { stockById: new Map([["p7", 3]]) }),
        "[3] GPT PLUS | $4.8",
    );
});

test("compactProductLabel vẫn giữ tổng độ dài an toàn (~<=64 ký tự) khi tên rất dài hoặc có flash sale", () => {
    const longProduct = {
        id: "p-long",
        name: "CHAT GPT PLUS SUPER LONG ENTERPRISE EDITION UNLIMITED TEAM 90 DAYS ACCOUNT",
        deliveryMode: "STOCK_LINES",
    };
    const labelNormal = compactProductLabel(longProduct, {
        stockById: new Map([["p-long", 0]]),
        lang: "vi",
    });
    const labelFlash = compactProductLabel(longProduct, {
        stockById: new Map([["p-long", 0]]),
        lang: "vi",
        flashPct: 25,
    });

    assert.ok(labelNormal.endsWith("…"));
    assert.ok(labelNormal.length <= 64, `labelNormal quá dài: ${labelNormal.length}`);
    assert.ok(labelFlash.startsWith("⚡ [Hết hàng] "));
    assert.ok(labelFlash.endsWith(" −25%"));
    assert.ok(labelFlash.length <= 64, `labelFlash quá dài: ${labelFlash.length}`);
});

test("buildCategoriesKeyboard giữ tên danh mục tới 36 ký tự và DIVIDER rộng 24 ký tự", () => {
    const kb = buildCategoriesKeyboard([
        { id: "c1", name: "CHATGPT PLUS BUSINESS AUTO", icon: "🤖", _count: { products: 9 } },
    ]).reply_markup.inline_keyboard;
    assert.equal(kb[0][0].text, "🤖 CHATGPT PLUS BUSINESS AUTO · 9");
    assert.equal(DIVIDER.length, 24);
});
