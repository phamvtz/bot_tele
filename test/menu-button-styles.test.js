import test, { mock } from "node:test";
import assert from "node:assert/strict";

const url = (p) => new URL(p, import.meta.url).href;

const settingsState = {
    rows: [],
};

mock.module(url("../src/lib/prisma.js"), {
    exports: {
        default: {
            setting: {
                async findMany({ where } = {}) {
                    const want = where?.key?.in;
                    if (!want) return settingsState.rows;
                    return settingsState.rows.filter((r) => want.includes(r.key));
                },
                async findUnique({ where } = {}) {
                    return settingsState.rows.find((r) => r.key === where?.key) || null;
                },
            },
        },
    },
});

process.env.GPT2API_BASE = "https://provider.test/api/admin-pub";
process.env.GPT2API_ADMIN_TOKEN = "adm_faketoken";
process.env.GPT2API_USER_ID = "user-1";
process.env.MINI_APP_URL = "https://shop.example.com/app";
process.env.SUPPORT_CHANNEL_URL = "https://t.me/kenh";
process.env.ADMIN_TELEGRAM = "@admin";

const {
    DEFAULT_ICONS,
    ICON_GROUPS,
    DEFAULT_MENU_BUTTON_STYLES,
    getMenuButtonStyles,
    invalidateMenuCache,
    normalizeMenuButtonStyles,
    warmMenuButtonFlags,
} = await import("../src/menu-config.js");
const { warmGpt2apiConfig } = await import("../src/gpt2api.js");
const { warmShopConfig } = await import("../src/shop-config.js");
const {
    buildMainMenuKeyboard,
    buildReplyKeyboard,
    buildCategoriesKeyboard,
    buildProductsKeyboard,
    buildProductDetailKeyboard,
    iconUrlBtn,
    iconWebAppBtn,
} = await import("../src/bot-ui/keyboards.js");

await Promise.all([warmGpt2apiConfig(), warmShopConfig(), warmMenuButtonFlags()]);

test("DEFAULT_MENU_BUTTON_STYLES khớp đủ toàn bộ nút menu chính và nằm trong ICON_GROUPS", () => {
    const iconKeys = new Set(ICON_GROUPS.flatMap((g) => g.items.map((i) => i.key)));
    for (const key of Object.keys(DEFAULT_MENU_BUTTON_STYLES)) {
        assert.ok(iconKeys.has(key), `Key "${key}" trong DEFAULT_MENU_BUTTON_STYLES chưa có trong ICON_GROUPS nên Web Admin sẽ không hiện`);
    }
    assert.equal(DEFAULT_MENU_BUTTON_STYLES.WALLET, "success");
    assert.equal(DEFAULT_MENU_BUTTON_STYLES.HELP, "danger");
    assert.equal(DEFAULT_MENU_BUTTON_STYLES.LIST_PRODUCTS, "primary");
    assert.equal(DEFAULT_MENU_BUTTON_STYLES.OPEN_MINI_APP, "primary");
});

test("buildReplyKeyboard gắn màu mặc định: chủ đạo xanh dương, Ví xanh lá, Hỗ trợ đỏ (giữ nguyên cấu trúc menu)", () => {
    const kb = buildReplyKeyboard({ isAdmin: true, icons: DEFAULT_ICONS, lang: "vi" });
    const rows = kb.reply_markup.keyboard;
    const flat = rows.flat();

    const findByText = (re) => flat.find((b) => re.test(typeof b === "string" ? b : b.text));

    assert.equal(findByText(/Mở Cửa Hàng Mini App/)?.style, "primary");
    assert.equal(findByText(/Mua hàng/)?.style, "primary");
    assert.equal(findByText(/Tạo API key/)?.style, "primary");
    assert.equal(findByText(/Hỗ trợ/)?.style, "danger");
    assert.equal(findByText(/Ví/)?.style, "success");
    assert.equal(findByText(/API key của tôi/)?.style, "primary");
    assert.equal(findByText(/Nhập GIFTCODE/)?.style, "primary");
    assert.equal(findByText(/Ngôn ngữ/)?.style, "primary");
    assert.equal(findByText(/Admin Panel/)?.style, "primary");
});

test("buildReplyKeyboard giữ cả custom emoji ID lẫn style khi iconIds được truyền vào", () => {
    const kb = buildReplyKeyboard({
        icons: DEFAULT_ICONS,
        iconIds: { WALLET: "5001", HELP: "5002", LIST_PRODUCTS: "5003" },
        lang: "vi",
    });
    const flat = kb.reply_markup.keyboard.flat();
    const wallet = flat.find((b) => b.text === "Ví");
    const help = flat.find((b) => b.text === "Hỗ trợ");
    const buy = flat.find((b) => b.text === "Mua hàng");

    assert.deepEqual(wallet, { text: "Ví", icon_custom_emoji_id: "5001", style: "success" });
    assert.deepEqual(help, { text: "Hỗ trợ", icon_custom_emoji_id: "5002", style: "danger" });
    assert.deepEqual(buy, { text: "Mua hàng", icon_custom_emoji_id: "5003", style: "primary" });
});

test("buildMainMenuKeyboard (menu inline /start) gắn màu giống bàn phím dưới cho callback, web_app và url buttons", () => {
    const kb = buildMainMenuKeyboard({ isAdmin: true, icons: DEFAULT_ICONS, lang: "vi" });
    const flat = kb.reply_markup.inline_keyboard.flat();

    const byAction = (action) => flat.find((b) => b.callback_data === action);
    const miniApp = flat.find((b) => b.web_app);
    const channel = flat.find((b) => b.url === "https://t.me/kenh");
    const contact = flat.find((b) => b.url === "https://t.me/admin");

    assert.equal(miniApp?.style, "primary");
    assert.equal(byAction("LIST_PRODUCTS")?.style, "primary");
    assert.equal(byAction("APIKEY_BUY")?.style, "primary");
    assert.equal(byAction("REDEEM_GIFTCODE")?.style, "primary");
    assert.equal(byAction("ALL_PRODUCTS")?.style, "primary");
    assert.equal(byAction("WALLET")?.style, "success");
    assert.equal(byAction("MY_ORDERS")?.style, "primary");
    assert.equal(byAction("ACCOUNT")?.style, "primary");
    assert.equal(byAction("REFERRAL")?.style, "primary");
    assert.equal(byAction("HELP")?.style, "danger");
    assert.equal(channel?.style, "primary");
    assert.equal(contact?.style, "primary");
    assert.equal(byAction("LANGUAGE")?.style, "primary");
    assert.equal(byAction("ADMIN_PANEL")?.style, "primary");
});

test("tuỳ chỉnh màu từ buttonStyles hoặc 'none' (không màu) hoạt động đúng ở cả reply và inline menu", () => {
    const custom = { LIST_PRODUCTS: "success", HELP: "none", WALLET: "primary" };

    const replyFlat = buildReplyKeyboard({ icons: DEFAULT_ICONS, buttonStyles: custom, lang: "vi" }).reply_markup.keyboard.flat();
    const replyBuy = replyFlat.find((b) => /Mua hàng/.test(typeof b === "string" ? b : b.text));
    const replyHelp = replyFlat.find((b) => /Hỗ trợ/.test(typeof b === "string" ? b : b.text));
    const replyWallet = replyFlat.find((b) => /Ví/.test(typeof b === "string" ? b : b.text));

    assert.equal(replyBuy.style, "success");
    assert.equal(typeof replyHelp, "string");
    assert.equal(replyWallet.style, "primary");

    const inlineFlat = buildMainMenuKeyboard({ icons: DEFAULT_ICONS, buttonStyles: custom, lang: "vi" }).reply_markup.inline_keyboard.flat();
    assert.equal(inlineFlat.find((b) => b.callback_data === "LIST_PRODUCTS").style, "success");
    assert.equal("style" in inlineFlat.find((b) => b.callback_data === "HELP"), false);
    assert.equal(inlineFlat.find((b) => b.callback_data === "WALLET").style, "primary");
});

test("iconUrlBtn và iconWebAppBtn ngoài menu chính không tự gắn style nếu caller không truyền", () => {
    const u = iconUrlBtn("CONTACT_ADMIN", "Liên hệ Admin", "https://t.me/admin");
    const w = iconWebAppBtn("OPEN_MINI_APP", "Mở Mini App", "https://shop.example.com/app");
    assert.equal("style" in u, false);
    assert.equal("style" in w, false);
});

test("normalizeMenuButtonStyles lọc key/value hợp lệ và getMenuButtonStyles nạp lại sau invalidateMenuCache", async () => {
    const cleaned = normalizeMenuButtonStyles({
        WALLET: "PRIMARY",
        HELP: "none",
        INVALID_ACTION: "success",
        LIST_PRODUCTS: "purple",
    });
    assert.deepEqual(cleaned, { WALLET: "primary", HELP: "none" });

    settingsState.rows = [
        { key: "menu_button_styles", value: JSON.stringify({ WALLET: "primary", HELP: "none" }) },
    ];
    invalidateMenuCache();
    const styles = await getMenuButtonStyles();
    assert.equal(styles.WALLET, "primary");
    assert.equal("HELP" in styles, false);
    assert.equal(styles.LIST_PRODUCTS, "primary");
});

test("buildProductsKeyboard gắn màu xanh lá (còn hàng) / đỏ (hết hàng), Làm mới xanh lá và nav xanh dương", () => {
    const products = [
        { id: "p-in", name: "CHAT GPT PIX", deliveryMode: "STOCK_LINES", price: 38000, currency: "VND" },
        { id: "p-api-in", name: "GPT API OK", deliveryMode: "API_CALL", price: 72000, currency: "VND" },
        { id: "p-out", name: "GPT PLUS FW", deliveryMode: "STOCK_LINES", price: 203000, currency: "VND" },
        { id: "p-api-out", name: "GPT API OUT", deliveryMode: "API_CALL", price: 60000, currency: "VND" },
        { id: "p-text", name: "TEXT ITEM", deliveryMode: "TEXT", price: 10000, currency: "VND" },
    ];
    const stockById = new Map([
        ["p-in", 37],
        ["p-api-in", 43],
        ["p-out", 0],
        ["p-api-out", 0],
    ]);

    const rows = buildProductsKeyboard(products, {
        categoryId: "cat-1",
        page: 1,
        totalPages: 2,
        stockById,
        lang: "vi",
    }).reply_markup.inline_keyboard;

    assert.equal(rows[0][0].style, "success");
    assert.equal(rows[1][0].style, "success");
    assert.equal(rows[2][0].style, "danger");
    assert.equal(rows[3][0].style, "danger");
    assert.equal(rows[4][0].style, "success");

    // Pagination row -> primary
    assert.equal(rows[5][0].callback_data, "products:cat-1:2");
    assert.equal(rows[5][0].style, "primary");

    // Refresh row -> success
    assert.equal(rows[6][0].callback_data, "products_refresh:cat-1:1");
    assert.equal(rows[6][0].style, "success");

    // Bottom nav row -> primary
    assert.equal(rows[7][0].callback_data, "LIST_PRODUCTS");
    assert.equal(rows[7][0].style, "primary");
    assert.equal(rows[7][1].callback_data, "BACK_HOME");
    assert.equal(rows[7][1].style, "primary");
});

test("buildCategoriesKeyboard và buildProductDetailKeyboard gắn đúng màu theo trạng thái", () => {
    const catRows = buildCategoriesKeyboard([
        { id: "c1", name: "CHATGPT", _count: { products: 9 } },
    ], { page: 2, totalPages: 2, lang: "vi" }).reply_markup.inline_keyboard;
    assert.equal(catRows[0][0].style, "primary");
    assert.equal(catRows[1][0].style, "primary");
    assert.equal(catRows[2][0].style, "primary");

    const outRows = buildProductDetailKeyboard({
        productId: "p1",
        inStock: false,
        categoryId: "c1",
        lang: "vi",
    }).reply_markup.inline_keyboard;
    assert.equal(outRows[0][0].style, "danger");
    assert.equal(outRows[1][0].style, "primary");
    assert.equal(outRows[1][1].style, "primary");

    const inRows = buildProductDetailKeyboard({
        productId: "p1",
        inStock: true,
        categoryId: "c1",
        stockCount: 10,
        deliveryMode: "API_CALL",
        lang: "vi",
    }).reply_markup.inline_keyboard;
    assert.equal(inRows[0].every((b) => b.style === "success"), true);
    assert.equal(inRows[1][0].style, "success");
    assert.equal(inRows[2][0].style, "primary");
    assert.equal(inRows[2][1].style, "primary");
});
