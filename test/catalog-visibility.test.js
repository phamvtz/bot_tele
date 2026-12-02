import test, { mock } from "node:test";
import assert from "node:assert/strict";
import {
    splitCategoriesByVisibility,
    isProductHiddenByCategory,
    filterProductsByVisibleCategories,
} from "../src/catalog-visibility.js";

const url = (p) => new URL(p, import.meta.url).href;

const CATS = [
    { id: "cat-gmail", name: "GMAIL", isActive: true, order: 1, _count: { products: 1 } },
    { id: "cat-chatgpt", name: "CHATGPT", isActive: false, order: 2, _count: { products: 2 } },
    { id: "cat-claude", name: "API CLAUDE", isActive: false, order: 3, _count: { products: 4 } },
    { id: "cat-gemini", name: "GEMINI AI", isActive: true, order: 4, _count: { products: 1 } },
];

const PRODS = [
    { id: "p-gmail", name: "GMAIL NEW LOG PHONE", categoryId: "cat-gmail", deliveryMode: "TEXT", price: 8000, isActive: true, unlisted: false },
    { id: "p-gpt", name: "ChatGPT Pro20x", categoryId: "cat-chatgpt", deliveryMode: "STOCK_LINES", price: 4499000, isActive: true, unlisted: false },
    { id: "p-claude", name: "KEY CLAUDE 100M", categoryId: "cat-claude", deliveryMode: "STOCK_LINES", price: 80000, isActive: true, unlisted: false },
    { id: "p-gemini", name: "Google Pro Gemini AI Plus 12M", categoryId: "cat-gemini", deliveryMode: "STOCK_LINES", price: 30000, isActive: true, unlisted: false },
    { id: "p-nocat", name: "Uncategorized Item", categoryId: null, deliveryMode: "TEXT", price: 5000, isActive: true, unlisted: false },
];

test("splitCategoriesByVisibility & filterProductsByVisibleCategories ẩn SP thuộc danh mục đã tắt", () => {
    const { activeCategories, hiddenCategoryIds } = splitCategoriesByVisibility(CATS);
    assert.deepEqual(activeCategories.map((c) => c.id), ["cat-gmail", "cat-gemini"]);
    assert.deepEqual([...hiddenCategoryIds].sort(), ["cat-chatgpt", "cat-claude"]);

    const visible = filterProductsByVisibleCategories(PRODS, hiddenCategoryIds);
    assert.deepEqual(visible.map((p) => p.id), ["p-gmail", "p-gemini", "p-nocat"]);

    assert.equal(isProductHiddenByCategory({ id: "x", categoryId: "cat-any", category: { isActive: false } }), true);
    assert.equal(isProductHiddenByCategory({ id: "y", categoryId: "cat-gmail" }, hiddenCategoryIds), false);
    assert.equal(isProductHiddenByCategory({ id: "z", categoryId: null }, hiddenCategoryIds), false);
});

const prismaModels = {
    category: {
        async findMany() { return CATS; },
        async findUnique({ where }) {
            const cat = CATS.find((c) => c.id === where.id);
            if (!cat) return null;
            return { ...cat, products: PRODS.filter((p) => p.categoryId === cat.id) };
        },
    },
    product: {
        async findMany() { return PRODS; },
    },
    stockItem: {
        async count() { return 5; },
    },
};

const prismaMock = new Proxy(prismaModels, {
    get(target, prop) {
        if (prop in target) return target[prop];
        return {
            async findMany() { return []; },
            async findUnique() { return null; },
            async findFirst() { return null; },
            async count() { return 0; },
        };
    },
});

mock.module(url("../src/lib/prisma.js"), { defaultExport: prismaMock });

const {
    getActiveCategories,
    getHiddenCategoryIds,
    getCategoryById,
    renderAllProducts,
    invalidateCategoryCache,
} = await import("../src/category.js");

test("category.js: danh mục ẩn (CHATGPT, API CLAUDE) bị loại khỏi getCategoryById và renderAllProducts", async () => {
    invalidateCategoryCache();

    const activeCats = await getActiveCategories();
    assert.deepEqual(activeCats.map((c) => c.id), ["cat-gmail", "cat-gemini"]);

    const hiddenIds = await getHiddenCategoryIds();
    assert.equal(hiddenIds.has("cat-chatgpt"), true);
    assert.equal(hiddenIds.has("cat-claude"), true);

    assert.equal(await getCategoryById("cat-chatgpt"), null);
    assert.ok(await getCategoryById("cat-gmail"));

    const allUi = await renderAllProducts(1, { lang: "vi" });
    const callbacks = allUi.keyboard.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(callbacks.includes("product:p-gmail"));
    assert.ok(callbacks.includes("product:p-gemini"));
    assert.ok(callbacks.includes("product:p-nocat"));
    assert.equal(callbacks.includes("product:p-gpt"), false);
    assert.equal(callbacks.includes("product:p-claude"), false);
});
