import test, { mock } from "node:test";
import assert from "node:assert/strict";

const url = (p) => new URL(p, import.meta.url).href;

process.env.CUSTOM_EMOJI_ICONS = "true";

const settingsMap = new Map([
    ["menu_buttons", JSON.stringify({
        RESTOCK_TITLE: "⏳",
        RESTOCK_PRODUCT: "📅",
        RESTOCK_ADDED: "➕",
        RESTOCK_TOTAL: "🛒",
        STOCK_IMPORT_OK: "📦",
        STOCK_IMPORT_PRODUCT: "🏷️",
        STOCK_IMPORT_ADDED: "➕",
        STOCK_IMPORT_TOTAL: "📈",
        LIST_PRODUCTS: "📱",
    })],
    ["menu_button_ids", JSON.stringify({
        RESTOCK_TITLE: "5001111111111111111",
        RESTOCK_PRODUCT: "5002222222222222222",
        RESTOCK_ADDED: "5003333333333333333",
        RESTOCK_TOTAL: "5004444444444444444",
        STOCK_IMPORT_OK: "6001111111111111111",
        STOCK_IMPORT_PRODUCT: "6002222222222222222",
        STOCK_IMPORT_ADDED: "6003333333333333333",
        STOCK_IMPORT_TOTAL: "6004444444444444444",
        LIST_PRODUCTS: "7001111111111111111",
    })],
]);

const prismaStub = {
    user: {
        async findMany() {
            return [{ telegramId: "12345" }];
        },
        async update() {
            return {};
        },
    },
    setting: {
        async findMany({ where } = {}) {
            const want = where?.key?.in;
            const rows = Array.from(settingsMap.entries()).map(([key, value]) => ({ key, value }));
            return want ? rows.filter((r) => want.includes(r.key)) : rows;
        },
        async findUnique({ where } = {}) {
            if (!where?.key || !settingsMap.has(where.key)) return null;
            return { key: where.key, value: settingsMap.get(where.key) };
        },
    },
};

mock.module(url("../src/db.js"), {
    exports: { prisma: prismaStub },
});

mock.module(url("../src/lib/prisma.js"), {
    exports: { default: prismaStub, prisma: prismaStub },
});

const { broadcastStockNotify } = await import("../src/broadcast.js");
const { notifyAdminsApiRestock } = await import("../src/api-provider-restock.js");

test("broadcastStockNotify renders <tg-emoji> tags and icon_custom_emoji_id button when custom emojis are enabled", async () => {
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

    const res = await broadcastStockNotify(bot, "Gmail New", "prod-1", 55, 515, null, { unitLabel: "", showPlus: true });
    assert.equal(res.sentCount, 1);
    assert.equal(sent.length, 1);

    const { text, extra } = sent[0];
    assert.match(text, /<tg-emoji emoji-id="5001111111111111111">⏳<\/tg-emoji>/);
    assert.match(text, /<tg-emoji emoji-id="5002222222222222222">📅<\/tg-emoji>/);
    assert.match(text, /<tg-emoji emoji-id="5003333333333333333">➕<\/tg-emoji>/);
    assert.match(text, /<tg-emoji emoji-id="5004444444444444444">🛒<\/tg-emoji>/);

    const btn = extra.reply_markup.inline_keyboard[0][0];
    assert.equal(btn.text, "Mua ngay");
    assert.equal(btn.icon_custom_emoji_id, "7001111111111111111");
});

test("notifyAdminsApiRestock renders <tg-emoji> tags and icon_custom_emoji_id button", async () => {
    const sent = [];
    const res = await notifyAdminsApiRestock({
        telegram: {
            async sendMessage(chatId, text, extra) {
                sent.push({ chatId, text, extra });
                return {};
            },
        },
        product: { id: "prod-1", name: "Gmail New", payload: JSON.stringify({ baseUrl: "https://provider.test" }) },
        previousStock: 460,
        currentStock: 515,
        addedCount: 55,
        botUsername: "ShopBot",
        adminIds: ["999"],
    });

    assert.equal(res.sentCount, 1);
    const { text, extra } = sent[0];
    assert.match(text, /<tg-emoji emoji-id="6001111111111111111">📦<\/tg-emoji>/);
    assert.match(text, /<tg-emoji emoji-id="6002222222222222222">🏷️<\/tg-emoji>/);
    assert.match(text, /<tg-emoji emoji-id="6003333333333333333">➕<\/tg-emoji>/);
    assert.match(text, /<tg-emoji emoji-id="6004444444444444444">📈<\/tg-emoji>/);

    const btn = extra.reply_markup.inline_keyboard[0][0];
    assert.equal(btn.text, "Xem sản phẩm");
    assert.equal(btn.icon_custom_emoji_id, "7001111111111111111");
});
