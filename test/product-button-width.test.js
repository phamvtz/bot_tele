import test from "node:test";
import assert from "node:assert/strict";

import { DIVIDER } from "../src/bot-ui/format.js";
import {
    buildCategoriesKeyboard,
    buildProductButton,
    buildProductsKeyboard,
    compactProductLabel,
} from "../src/bot-ui/keyboards.js";
import {
    applyCategoryIconToProduct,
    resolveCategoryIcon,
} from "../src/emoji-map.js";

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

test("buildProductsKeyboard tự kế thừa custom emoji ID của danh mục mà không cần điền vào từng sản phẩm", () => {
    const gmailCategory = {
        id: "cat-gmail",
        name: "GMAIL",
        icon: "📧",
        iconEmojiId: "5368324170671202286",
    };
    const products = [
        { id: "p1", name: "GMAIL CỔ TRÂU RANDOM IP 2010-2025 CÓ 2FA", deliveryMode: "API_CALL", price: 37000, currency: "VND", icon: "📦", iconEmojiId: null, categoryId: "cat-gmail" },
        { id: "p2", name: "GMAIL REG NEW LOG ALL THIẾT BỊ", deliveryMode: "API_CALL", price: 8500, currency: "VND", icon: "📦", iconEmojiId: "5999999999999999999", categoryId: "cat-gmail" },
    ];
    const stockById = new Map([
        ["p1", 46],
        ["p2", 168],
    ]);

    const rows = buildProductsKeyboard(products, {
        categoryId: "cat-gmail",
        category: gmailCategory,
        stockById,
        lang: "vi",
    }).reply_markup.inline_keyboard;

    // SP không có iconEmojiId tự thừa hưởng iconEmojiId của danh mục GMAIL, không chèn trùng emoji chữ
    assert.equal(rows[0][0].icon_custom_emoji_id, "5368324170671202286");
    assert.equal(rows[0][0].text, "[46] GMAIL CỔ TRÂU RANDOM IP 2010-2025 CÓ 2FA | 37k");
    // SP tự khai báo iconEmojiId riêng vẫn giữ ưu tiên của riêng nó
    assert.equal(rows[1][0].icon_custom_emoji_id, "5999999999999999999");
    assert.equal(rows[1][0].text, "[168] GMAIL REG NEW LOG ALL THIẾT BỊ | 8.5k");
});

test("buildProductsKeyboard và buildProductButton kế thừa emoji thường của danh mục (vd 🎨 XINGTU, ✨ WINK) vẫn giữ gọn giá", () => {
    const xingtuCategory = {
        id: "cat-xingtu",
        name: "XINGTU",
        icon: "🎨",
        iconEmojiId: null,
    };
    const winkCategory = {
        id: "cat-wink",
        name: "WINK",
        icon: "✨",
        iconEmojiId: null,
    };
    const products = [
        { id: "x1", name: "Xingtu SVIP 7D BHF", deliveryMode: "API_CALL", price: 75000, currency: "VND", categoryId: "cat-xingtu" },
    ];
    const stockById = new Map([["x1", 50], ["w1", 20]]);

    const rows = buildProductsKeyboard(products, {
        categoryId: "cat-xingtu",
        category: xingtuCategory,
        stockById,
        lang: "vi",
    }).reply_markup.inline_keyboard;

    assert.equal(rows[0][0].icon_custom_emoji_id, undefined);
    assert.equal(rows[0][0].text, "🎨 [50] XINGTU SVIP 7D BHF | 75k");
    assert.ok(rows[0][0].text.length <= 64);

    // Kiểm tra chế độ "Tất cả sản phẩm" (buildProductButton theo từng category riêng)
    const winkBtn = buildProductButton(
        { id: "w1", name: "Wink VIP+ 14 Ngày - BHF", deliveryMode: "API_CALL", price: 53000, currency: "VND", categoryId: "cat-wink" },
        { stockById, category: winkCategory, lang: "vi" },
    );
    assert.equal(winkBtn.icon_custom_emoji_id, undefined);
    assert.equal(winkBtn.text, "✨ [20] WINK VIP+ 14 NGÀY - BHF | 53k");
});

test("applyCategoryIconToProduct và resolveCategoryIcon kế thừa icon danh mục đúng ưu tiên cho trang chi tiết", () => {
    const gmailCat = { id: "c1", name: "GMAIL", icon: "📧", iconEmojiId: "5368324170671202286" };
    const xingtuCat = { id: "c2", name: "XINGTU", icon: "🎨", iconEmojiId: null };

    assert.deepEqual(resolveCategoryIcon(gmailCat), { char: "📧", id: "5368324170671202286", fromCategory: true });
    assert.deepEqual(resolveCategoryIcon(xingtuCat), { char: "🎨", id: null, fromCategory: true });

    // SP mặc định icon "📦" không có iconEmojiId → lấy custom emoji danh mục
    const p1 = { id: "p1", name: "Gmail cổ", icon: "📦", iconEmojiId: null };
    const r1 = applyCategoryIconToProduct(p1, gmailCat);
    assert.equal(r1.iconEmojiId, "5368324170671202286");
    assert.equal(r1.icon, "📧");
    assert.equal(p1.iconEmojiId, null, "không được mutate object gốc");

    // SP mặc định icon "📦" trong danh mục emoji thường → kế thừa 🎨
    const p2 = { id: "p2", name: "Xingtu", icon: "📦", iconEmojiId: null };
    const r2 = applyCategoryIconToProduct(p2, xingtuCat);
    assert.equal(r2.icon, "🎨");
    assert.equal(r2.iconEmojiId, null);

    // SP có iconEmojiId riêng → giữ nguyên
    const p3 = { id: "p3", name: "Gmail VIP", icon: "⭐", iconEmojiId: "5111111111111111111" };
    assert.equal(applyCategoryIconToProduct(p3, gmailCat), p3);
});
