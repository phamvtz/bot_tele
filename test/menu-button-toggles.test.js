import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

/**
 * Ẩn/hiện nút menu chính.
 *
 * Bối cảnh: tab "Menu Buttons" trong web admin đã tồn tại từ lâu và ghi các khoá
 * BTN_* vào Setting, NHƯNG không dòng nào trong src/ đọc chúng — admin gạt công
 * tắc, tưởng đã ẩn, bot vẫn hiện đủ nút. Test ở đây ghim hai chuyện:
 *   1. tắt một khoá thì nút biến mất thật (và hàng rỗng thì bỏ luôn hàng);
 *   2. MỌI khoá trong MENU_BUTTON_TOGGLES ứng với một nút CÓ THẬT trong menu —
 *      đây đúng là lỗi đã làm cả tab thành đồ trang trí.
 */
const url = (path) => new URL(path, import.meta.url).href;

// Setting mà menu-config sẽ đọc. Test đổi biến này rồi gọi lại warm.
const settings = { rows: [] };

mock.module(url("../src/lib/prisma.js"), {
    defaultExport: {
        setting: {
            async findMany({ where } = {}) {
                const want = where?.key?.in;
                if (!want) return settings.rows;
                return settings.rows.filter((r) => want.includes(r.key));
            },
            async findUnique() { return null; },
        },
    },
});

// Menu chỉ dựng đủ nút khi cửa hàng API key đã cấu hình và có link ngoài.
process.env.GPT2API_BASE = "https://provider.test/api/admin-pub";
process.env.GPT2API_ADMIN_TOKEN = "adm_faketoken";
process.env.GPT2API_USER_ID = "user-1";
process.env.SUPPORT_CHANNEL_URL = "https://t.me/kenh";
process.env.ADMIN_TELEGRAM = "@admin";

const { MENU_BUTTON_TOGGLES, warmMenuButtonFlags, invalidateMenuCache, isMenuActionVisibleSync } =
    await import("../src/menu-config.js");
const { warmGpt2apiConfig } = await import("../src/gpt2api.js");
const { buildMainMenuKeyboard, buildReplyKeyboard } = await import("../src/bot-ui/keyboards.js");

await warmGpt2apiConfig();

/** Đặt danh sách khoá bị tắt rồi nạp lại cache. */
async function hide(...keys) {
    settings.rows = keys.map((key) => ({ key, value: "false" }));
    invalidateMenuCache();
    await warmMenuButtonFlags();
    // `invalidateMenuCache` cố tình GIỮ bản cũ và tráo bản mới ở nền (xem menu-config),
    // và lượt tráo đó có thể còn một nhịp nữa sau await (cờ `_hiddenStale` khi có
    // invalidate chen vào lúc đang nạp). Dựng bàn phím ngay lúc đó là đọc phải bản
    // giữa chừng → test fail ngẫu nhiên theo nhịp máy (đo thật: thêm một dòng log
    // vào test là nó pass). Chờ cache khớp hẳn danh sách vừa đặt rồi mới cho test chạy.
    const want = new Set(keys);
    for (let i = 0; i < 100; i++) {
        const settled = MENU_BUTTON_TOGGLES.every((t) => isMenuActionVisibleSync(t.action) === !want.has(t.key));
        if (settled) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`cache cờ ẩn không khớp danh sách vừa đặt sau 500ms: ${keys.join(", ") || "(trống)"}`);
}

const actionsOf = (kb) => kb.reply_markup.inline_keyboard.flat().map((b) => b.callback_data).filter(Boolean);
const textsOf = (kb) => kb.reply_markup.keyboard.flat().map((b) => (typeof b === "string" ? b : b.text));

test("mặc định (chưa tắt gì) hiện đủ mọi nút có công tắc", async () => {
    await hide();
    const kb = buildMainMenuKeyboard({ lang: "vi" });
    const shown = actionsOf(kb);
    // Hai nút link ngoài không mang callback_data → kiểm qua url.
    const urls = kb.reply_markup.inline_keyboard.flat().map((b) => b.url).filter(Boolean);

    for (const t of MENU_BUTTON_TOGGLES) {
        // Một công tắc được coi là SỐNG nếu nó tắt được một nút khách thấy thật —
        // trên menu inline HOẶC trên bàn phím dưới (nút "API key của tôi" chỉ nằm
        // ở bàn phím dưới, không có trên menu inline).
        const replyTexts = textsOf(buildReplyKeyboard({ lang: "vi" }));
        const found = shown.includes(t.action)
            || (t.action === "JOIN_GROUP" && urls.some((u) => u.includes("kenh")))
            || (t.action === "CONTACT_ADMIN" && urls.some((u) => u.includes("admin")))
            || replyTexts.some((x) => x.includes(t.label));
        assert.ok(found, `công tắc "${t.key}" (${t.label}) không ứng với nút nào trong menu — công tắc chết`);
    }
});

test("tắt một khoá thì đúng nút đó biến mất, các nút khác còn nguyên", async () => {
    await hide("BTN_WALLET");
    const shown = actionsOf(buildMainMenuKeyboard({ lang: "vi" }));
    assert.ok(!shown.includes("WALLET"), "Ví phải biến mất");
    assert.ok(shown.includes("MY_ORDERS"), "Đơn hàng không được biến mất theo");
    assert.ok(shown.includes("LIST_PRODUCTS"), "Mua hàng không được biến mất theo");
});

test("tắt cả hàng thì bỏ luôn hàng, không để lại hàng rỗng", async () => {
    // Ví + Sản phẩm cùng một hàng 2 cột.
    await hide("BTN_WALLET", "BTN_ALL_PRODUCTS");
    const rows = buildMainMenuKeyboard({ lang: "vi" }).reply_markup.inline_keyboard;
    assert.ok(rows.every((r) => r.length > 0), "có hàng rỗng lọt vào bàn phím");
    const shown = rows.flat().map((b) => b.callback_data);
    assert.ok(!shown.includes("WALLET") && !shown.includes("ALL_PRODUCTS"));
});

test("tắt nút link ngoài (Channel / Liên hệ Admin) cũng ăn", async () => {
    await hide("BTN_CHANNEL", "BTN_CONTACT_ADMIN");
    const urls = buildMainMenuKeyboard({ lang: "vi" })
        .reply_markup.inline_keyboard.flat().map((b) => b.url).filter(Boolean);
    assert.equal(urls.length, 0, "hai nút link ngoài phải biến mất");
});

test("bàn phím dưới theo cùng cấu hình — ẩn ở menu mà còn ở đây thì coi như chưa ẩn", async () => {
    await hide("BTN_SUPPORT");
    const texts = textsOf(buildReplyKeyboard({ lang: "vi" }));
    assert.ok(!texts.some((t) => /Hỗ trợ/.test(t)), "Hỗ trợ vẫn còn ở bàn phím dưới");
    assert.ok(texts.some((t) => /Ngôn ngữ/.test(t)), "Ngôn ngữ không được biến mất theo");
});

test("ô đầu bàn phím dưới là 'Tạo API key'", async () => {
    await hide();
    const texts = textsOf(buildReplyKeyboard({ lang: "vi" }));
    assert.ok(texts.some((t) => /Tạo API key/.test(t)), "thiếu nút Tạo API key");
    assert.ok(!texts.some((t) => /Sản phẩm/.test(t)), "Sản phẩm đáng lẽ đã nhường chỗ");
});

test("ẩn 'Tạo API key' thì ô đầu rơi về 'Sản phẩm', không bỏ trống", async () => {
    await hide("BTN_APIKEY");
    const texts = textsOf(buildReplyKeyboard({ lang: "vi" }));
    assert.ok(texts.some((t) => /Sản phẩm/.test(t)), "mất luôn lối tắt tới hàng hoá");
    assert.ok(!texts.some((t) => /Tạo API key/.test(t)));
});

test("bàn phím dưới có nút Mua hàng (LIST_PRODUCTS) và ẩn được qua BTN_CATALOG", async () => {
    await hide();
    const textsVi = textsOf(buildReplyKeyboard({ lang: "vi" }));
    const textsEn = textsOf(buildReplyKeyboard({ lang: "en" }));
    assert.ok(textsVi.some((t) => /Mua hàng/.test(t)), "bàn phím dưới phải có nút Mua hàng (vi)");
    assert.ok(textsEn.some((t) => /Buy/.test(t)), "bàn phím dưới phải có nút Buy (en)");

    await hide("BTN_CATALOG");
    const textsHidden = textsOf(buildReplyKeyboard({ lang: "vi" }));
    assert.ok(!textsHidden.some((t) => /Mua hàng/.test(t)), "tắt BTN_CATALOG thì Mua hàng phải ẩn khỏi bàn phím dưới");
});

test("tắt sạch bàn phím dưới → GỠ bàn phím, không gửi bàn phím rỗng", async () => {
    // Markup.keyboard([]) để Telegram giữ nguyên bàn phím cũ trên máy khách,
    // tức là ẩn không có tác dụng gì.
    await hide("BTN_CATALOG", "BTN_APIKEY", "BTN_ALL_PRODUCTS", "BTN_SUPPORT", "BTN_LANGUAGE", "BTN_WALLET", "BTN_GIFTCODE", "BTN_MYKEYS");
    const kb = buildReplyKeyboard({ lang: "vi" });
    assert.equal(kb.reply_markup.remove_keyboard, true);
});

test("nhãn nút bàn phím dưới PHẢI được bộ điều phối text của bot nhận ra", async () => {
    // Bàn phím reply gửi TEXT chứ không phải callback. bot.js dựng textMap từ
    // localizedReplyLabels; lệch một ký tự là khách bấm nút mà bot im lặng nuốt
    // tin (switch không match, handler đã return nên next() không chạy).
    const botSource = await readFile(new URL("../src/bot.js", import.meta.url), "utf8");
    const block = botSource.match(/const localizedReplyLabels = \{[\s\S]*?\n {8}\};/);
    assert.ok(block, "không tìm thấy localizedReplyLabels trong bot.js");

    await hide();
    for (const lang of ["vi", "en", "zh"]) {
        for (const label of textsOf(buildReplyKeyboard({ lang }))) {
            const bare = label.replace(/^\p{Extended_Pictographic}[️‍\p{Extended_Pictographic}]*\s*/u, "").trim();
            assert.ok(
                block[0].includes(`"${bare}"`),
                `nhãn "${bare}" (lang=${lang}) không có trong localizedReplyLabels — bấm nút sẽ không có gì xảy ra`,
            );
        }
    }
});

test("mọi action trên bàn phím dưới đều nằm trong REPLY_ACTIONS", async () => {
    // REPLY_ACTIONS quyết định textMap có khớp nhãn TRẦN (không icon) hay không —
    // cần cho chế độ custom emoji, lúc đó text nút bị bỏ emoji tĩnh.
    const botSource = await readFile(new URL("../src/bot.js", import.meta.url), "utf8");
    const set = botSource.match(/const REPLY_ACTIONS = new Set\(\[([^\]]*)\]\)/);
    assert.ok(set, "không tìm thấy REPLY_ACTIONS");
    for (const action of ["LIST_PRODUCTS", "APIKEY_BUY", "ALL_PRODUCTS", "HELP", "LANGUAGE", "WALLET", "REDEEM_GIFTCODE", "APIKEY_MY_KEYS"]) {
        assert.ok(set[1].includes(`"${action}"`), `${action} có trên bàn phím dưới nhưng thiếu trong REPLY_ACTIONS`);
    }
});

test("nhãn 3 nút mới (Ví / GIFTCODE / key của tôi) đủ 3 ngôn ngữ trong bộ điều phối", async () => {
    // Bàn phím dưới render bằng uiLabel(lg, …) còn bộ điều phối khớp bằng chuỗi trong
    // localizedReplyLabels. Hai bên lệch nhau là nút chết im lặng — và trong môi
    // trường test gpt2api tắt nên ba nút này không render, test trên không với tới.
    const botSource = await readFile(new URL("../src/bot.js", import.meta.url), "utf8");
    const block = botSource.match(/const localizedReplyLabels = \{[\s\S]*?\n {8}\};/);
    assert.ok(block, "không tìm thấy localizedReplyLabels trong bot.js");
    const expected = [
        "Ví", "Wallet", "钱包",
        "Nhập GIFTCODE", "GIFTCODE", "兑换礼品码",
        "API key của tôi", "My API keys", "我的 API 密钥",
    ];
    for (const label of expected) {
        assert.ok(block[0].includes(`"${label}"`), `thiếu nhãn "${label}" — bấm nút sẽ không có gì xảy ra`);
    }
});

test("nút Admin Panel không tắt được — admin không tự khoá cửa", async () => {
    await hide(...MENU_BUTTON_TOGGLES.map((t) => t.key));
    const shown = actionsOf(buildMainMenuKeyboard({ lang: "vi", isAdmin: true }));
    assert.ok(shown.includes("ADMIN_PANEL"));
    assert.ok(textsOf(buildReplyKeyboard({ lang: "vi", isAdmin: true })).some((t) => /Admin Panel/.test(t)));
});

test("cache nguội thì HIỆN, không phải ẩn sạch", async () => {
    // Lỗi DB thoáng qua lúc khởi động không được biến menu thành trống trơn.
    // Cache nguội THẬT = một instance module chưa từng nạp gì (invalidateMenuCache
    // KHÔNG còn xoá trắng — xem test dưới), nên import bản riêng để thử.
    const cold = await import("../src/menu-config.js?cold-cache");
    assert.equal(cold.isMenuActionVisibleSync("WALLET"), true);
    assert.equal(cold.isMenuActionVisibleSync("APIKEY_BUY"), true);
});

test("invalidateMenuCache KHÔNG được làm bung nút đã ẩn", async () => {
    // Đây là lỗi đã đưa cả tính năng về 0: invalidateMenuCache xoá trắng cache ẩn,
    // getHiddenMenuActions chỉ được gọi MỘT lần lúc boot, mà cache nguội thì
    // isMenuActionVisibleSync trả "hiện". Nên chỉ cần admin gạt một công tắc bất
    // kỳ (hay đổi một cái icon — admin.js cũng gọi invalidate) là mọi nút đã ẩn
    // hiện lại vĩnh viễn tới lần restart.
    await hide("BTN_WALLET");
    assert.equal(isMenuActionVisibleSync("WALLET"), false, "tiền đề: Ví đang ẩn");

    invalidateMenuCache(); // KHÔNG warm — production cũng không có ai warm
    assert.equal(isMenuActionVisibleSync("WALLET"), false, "Ví bung ra ngay sau invalidate");
    assert.ok(!actionsOf(buildMainMenuKeyboard({ lang: "vi" })).includes("WALLET"));
});

test("invalidateMenuCache tự nạp lại state mới, không cần ai gọi warm", async () => {
    await hide("BTN_WALLET");

    // Admin bật lại Ví rồi lưu → route chỉ gọi invalidateMenuCache().
    settings.rows = [];
    invalidateMenuCache();

    for (let i = 0; i < 20 && !isMenuActionVisibleSync("WALLET"); i++) {
        await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(isMenuActionVisibleSync("WALLET"), true, "cache không tự nạp lại sau khi admin lưu");
});

test("khoá công tắc không trùng nhau và action cũng không trùng nhau", () => {
    const keys = MENU_BUTTON_TOGGLES.map((t) => t.key);
    const actions = MENU_BUTTON_TOGGLES.map((t) => t.action);
    assert.equal(new Set(keys).size, keys.length, "có khoá BTN_* bị trùng");
    assert.equal(new Set(actions).size, actions.length, "có action bị trùng — một công tắc sẽ ẩn nhầm nút khác");
});
