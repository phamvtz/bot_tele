import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const url = (p) => new URL(p, import.meta.url).href;

/**
 * `buildMainMenuKeyboard` gọi `isMenuActionVisibleSync`, và bản sync đó — khi cache
 * chưa warm, đúng như trong một process test mới tinh — BẮN MỘT QUERY DB Ở NỀN
 * (`menu-config.js:459` → `prisma.setting.findMany`).
 *
 * Trên máy dev không với tới Atlas thì query fail nhanh, không ai để ý. Trên VPS
 * (Atlas reachable) connection mở ra GIỮ EVENT LOOP và `node --test` không bao giờ
 * thoát: cả suite treo ở file này, mọi test trong đó đã `ok` mà process vẫn sống.
 * Bốn lượt chạy trong 13 ngày đều kẹt đúng chỗ này.
 *
 * Test dựng bàn phím thì không có lý do gì chạm DB thật → mock prisma đi. Vẫn dùng
 * `namedExports`/`defaultExport` (không phải `exports`) vì đó là dạng Node 20 trên
 * VPS hỗ trợ; Node 24 chỉ cảnh báo deprecated chứ vẫn chạy.
 */
const prismaStub = { setting: { findMany: async () => [] } };
mock.module(url("../src/lib/prisma.js"), {
    namedExports: { prisma: prismaStub },
    defaultExport: prismaStub,
});

// Import SAU khi mock đã đăng ký: static import được hoist và chạy trước mọi statement,
// nên để static là mock không có tác dụng gì.
const { BUTTON_LABELS, DEFAULT_ICONS, ICON_GROUPS } = await import("../src/menu-config.js");
const { buildMainMenuKeyboard } = await import("../src/bot-ui/keyboards.js");

test("không có key icon nào bị lặp giữa các nhóm", () => {
    // BUTTON_LABELS/DEFAULT_ICONS derive bằng Object.fromEntries — key lặp thì
    // cái sau ĐÈ cái trước, im lặng: panel hiện hai dòng, sửa dòng này nhảy dòng
    // kia, và nhãn của một trong hai biến mất.
    const keys = ICON_GROUPS.flatMap((g) => g.items.map((i) => i.key));
    const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
    assert.deepEqual([...new Set(dup)], [], "key icon bị lặp giữa các nhóm");
});

test("panel icon trong BOT phải chia nhóm — một bàn phím không chứa nổi 168 icon", async () => {
    // Trước đây ADMIN:MENU_CONFIG dựng CẢ 168 icon thành một inline keyboard.
    // Telegram cắt ở khoảng hàng thứ 50: hơn 100 icon (nhóm tin hype, đơn hàng,
    // API key, toàn bộ icon admin) không bấm tới được, và cả nút "Reset tất cả"
    // lẫn "Quay lại" ở cuối cũng biến mất — admin kẹt luôn trong màn đó.
    const src = await readFile(new URL("../src/admin.js", import.meta.url), "utf8");
    assert.match(src, /ADMIN:ICON_GRP:/, "màn icon của bot không còn chia nhóm");
    assert.doesNotMatch(
        src,
        /Object\.entries\(BUTTON_LABELS\)\.map/,
        "đang lại dựng toàn bộ BUTTON_LABELS thành một bàn phím",
    );

    // Giới hạn thực tế quan sát được là ~50 hàng; giữ ngưỡng 40 cho có biên.
    const MAX_ROWS = 40;
    assert.ok(ICON_GROUPS.length + 2 <= MAX_ROWS, "màn danh sách nhóm quá dài");
    for (const g of ICON_GROUPS) {
        // +1 cho nút quay lại; mỗi icon 1 hàng (nút reset nằm cùng hàng).
        assert.ok(
            g.items.length + 1 <= MAX_ROWS,
            `nhóm "${g.label}" có ${g.items.length} icon — vượt ${MAX_ROWS} hàng, Telegram sẽ cắt`,
        );
    }
});

test("mọi icon đều nằm trong đúng một nhóm — không icon nào bấm không tới", () => {
    const inGroups = ICON_GROUPS.flatMap((g) => g.items.map((i) => i.key));
    assert.deepEqual(
        Object.keys(BUTTON_LABELS).filter((k) => !inGroups.includes(k)),
        [],
        "có icon sửa được qua API nhưng không nhóm nào chứa → panel bot không hiện",
    );
});

test("mọi icon dùng trong tin hype đều sửa được ở panel icon", async () => {
    // Tin "ĐƠN HÀNG MỚI" / "CÓ NGƯỜI NHẬN QUÀ" gửi cho TẤT CẢ user — admin phải
    // đổi được icon của chúng. iconOf() một key không có trong ICON_GROUPS thì
    // trả chuỗi rỗng và panel không hiện dòng nào để sửa.
    const src = await readFile(new URL("../src/broadcast.js", import.meta.url), "utf8");
    const used = [...src.matchAll(/(?:iconOf|broadcastIcon|configuredActionButton)\("([A-Z0-9_]+)"/g)].map((m) => m[1]);
    assert.ok(used.length >= 8, "không rút được key icon nào từ broadcast.js");
    for (const key of new Set(used)) {
        assert.ok(DEFAULT_ICONS[key], `broadcast dùng icon "${key}" nhưng panel admin không có dòng nào để sửa`);
    }
});

test("every configurable bot icon has a label and a static fallback", () => {
    assert.deepEqual(Object.keys(DEFAULT_ICONS).sort(), Object.keys(BUTTON_LABELS).sort());
    for (const [key, icon] of Object.entries(DEFAULT_ICONS)) {
        assert.ok(icon.trim(), `${key} is missing its fallback icon`);
        assert.ok(BUTTON_LABELS[key].trim(), `${key} is missing its admin label`);
    }
});

test("language button accepts a Telegram custom emoji ID", () => {
    const keyboard = buildMainMenuKeyboard({
        icons: DEFAULT_ICONS,
        iconIds: { LANGUAGE: "5368324170671202286" },
        lang: "vi",
    }).reply_markup.inline_keyboard;
    const languageButton = keyboard.flat().find((button) => button.callback_data === "LANGUAGE");

    assert.equal(languageButton.text, "Ngôn ngữ");
    assert.equal(languageButton.icon_custom_emoji_id, "5368324170671202286");
});

test("mọi nhóm ICON_GROUPS đều khớp regex callback ADMIN:ICON_GRP và mọi icon Referral đều có trong panel admin", async () => {
    const adminSrc = await readFile(new URL("../src/admin.js", import.meta.url), "utf8");
    for (const g of ICON_GROUPS) {
        assert.match(g.id, /^[a-z_]+$/, `group id "${g.id}" chứa ký tự ngoài [a-z_] sẽ không bấm mở được trong /admin`);
        assert.match(adminSrc, new RegExp(`\\b${g.id}\\s*:`), `GROUP_ICONS trong admin.js thiếu icon đại diện cho nhóm "${g.id}"`);
    }

    const filesToAudit = [
        "../src/bot-referral.js",
        "../src/referral-scheduler.js",
        "../src/bot-ui/messages.js",
    ];
    for (const relPath of filesToAudit) {
        const src = await readFile(new URL(relPath, import.meta.url), "utf8");
        const keys = [
            ...[...src.matchAll(/\bic\("([A-Z0-9_]+)"/g)].map((m) => m[1]),
            ...[...src.matchAll(/\bnavBtn\("([A-Z0-9_]+)"/g)].map((m) => m[1]),
            ...[...src.matchAll(/\biconUrlBtn\("([A-Z0-9_]+)"/g)].map((m) => m[1]),
        ];
        for (const k of new Set(keys)) {
            assert.ok(DEFAULT_ICONS[k], `${relPath} dùng icon key "${k}" nhưng chưa khai báo trong ICON_GROUPS`);
        }
    }
});
