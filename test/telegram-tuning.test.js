import test from "node:test";
import assert from "node:assert/strict";
import {
    ALLOWED_UPDATES,
    deriveWebhookSecretToken,
    createConcurrentUpdateDispatcher,
    safeDeleteBatch,
    isChatMemberActiveStatus,
    matchesRequiredGroup,
    createGroupMemberCache,
    computeReplyKeyboardVersion,
} from "../src/lib/telegram-tuning.js";

test("ALLOWED_UPDATES chỉ gồm các loại update cần thiết", () => {
    assert.deepEqual(ALLOWED_UPDATES, ["message", "callback_query", "chat_member"]);
});

test("deriveWebhookSecretToken ưu tiên secret tường minh và sinh token hợp lệ khi để trống", () => {
    assert.equal(deriveWebhookSecretToken("123:ABC", "  custom_secret-1  "), "custom_secret-1");
    const derived1 = deriveWebhookSecretToken("123:ABC", "");
    const derived2 = deriveWebhookSecretToken("123:ABC", "");
    assert.equal(derived1, derived2);
    assert.match(derived1, /^[A-Za-z0-9_-]{16,256}$/);
    assert.notEqual(derived1, deriveWebhookSecretToken("123:XYZ", ""));
    assert.equal(deriveWebhookSecretToken("", ""), "");
});

test("createConcurrentUpdateDispatcher chạy song song giữa các chat khác nhau và tuần tự FIFO trong cùng chat", async () => {
    const events = [];
    const errors = [];
    const dispatcher = createConcurrentUpdateDispatcher(
        async (u) => {
            const id = u.update_id;
            events.push(`start:${id}`);
            if (id === 1) await new Promise((r) => setTimeout(r, 40)); // chat A update 1 chậm
            else if (id === 2) await new Promise((r) => setTimeout(r, 5)); // chat B nhanh
            else if (id === 3) throw new Error("boom"); // chat A update 2 lỗi
            else await new Promise((r) => setTimeout(r, 5)); // chat A update 3 sau lỗi
            events.push(`end:${id}`);
        },
        { maxConcurrent: 8, onError: (err, u) => errors.push(`${u.update_id}:${err.message}`) },
    );

    const chatA1 = { update_id: 1, message: { chat: { id: 100 } } };
    const chatB1 = { update_id: 2, callback_query: { message: { chat: { id: 200 } }, from: { id: 200 } } };
    const chatA2 = { update_id: 3, message: { chat: { id: 100 } } };
    const chatA3 = { update_id: 4, message: { chat: { id: 100 } } };

    // Dispatch trả về ngay, không bị chặn bởi chat A chậm
    await dispatcher.dispatch(chatA1);
    await dispatcher.dispatch(chatB1);
    await dispatcher.dispatch(chatA2);
    await dispatcher.dispatch(chatA3);
    await dispatcher.flush();

    // Chat B (2) phải kết thúc TRƯỚC khi Chat A (1) kết thúc
    assert.ok(events.indexOf("end:2") < events.indexOf("end:1"), `Chat B không bị kẹt sau Chat A: ${events.join(", ")}`);
    // Trong Chat A: 1 kết thúc trước khi 3 bắt đầu, và 3 lỗi không làm rớt 4
    assert.ok(events.indexOf("end:1") < events.indexOf("start:3"));
    assert.ok(events.indexOf("start:3") < events.indexOf("start:4"));
    assert.ok(events.includes("end:4"));
    assert.deepEqual(errors, ["3:boom"]);
    assert.equal(dispatcher.pendingCount(), 0);
});

test("safeDeleteBatch lọc trùng, dùng deleteMessages theo lô 100 tin và fallback khi lỗi", async () => {
    const calls = [];
    const tgBatch = {
        async deleteMessage(chatId, id) {
            calls.push(["single", chatId, id]);
        },
        async callApi(method, payload) {
            calls.push([method, payload.chat_id, payload.message_ids.length]);
            return true;
        },
    };

    // 1 id -> gọi deleteMessage
    assert.equal(await safeDeleteBatch(tgBatch, 777, [10, 10, null, -1, "abc"]), 1);
    assert.deepEqual(calls, [["single", 777, 10]]);

    // 105 id -> gọi 2 lần callApi("deleteMessages") với 100 + 5
    calls.length = 0;
    const many = Array.from({ length: 105 }, (_, i) => i + 1);
    assert.equal(await safeDeleteBatch(tgBatch, 777, many), 105);
    assert.deepEqual(calls, [
        ["deleteMessages", 777, 100],
        ["deleteMessages", 777, 5],
    ]);

    // deleteMessages lỗi -> fallback deleteMessage từng tin
    const fallbackDeleted = [];
    const tgFallback = {
        async callApi() {
            throw new Error("400 Bad Request: deleteMessages unsupported");
        },
        async deleteMessage(chatId, id) {
            if (id === 2) throw new Error("not found");
            fallbackDeleted.push([chatId, id]);
        },
    };
    assert.equal(await safeDeleteBatch(tgFallback, 888, [1, 2, 3]), 2);
    assert.deepEqual(fallbackDeleted, [[888, 1], [888, 3]]);
});

test("matchesRequiredGroup, isChatMemberActiveStatus và createGroupMemberCache hoạt động chính xác", () => {
    assert.equal(matchesRequiredGroup({ id: -100123, username: "VPlusChannelKH" }, "@vpluschannelkh"), true);
    assert.equal(matchesRequiredGroup({ id: -100123, username: "other" }, "@vpluschannelkh"), false);
    assert.equal(matchesRequiredGroup({ id: -100123 }, "-100123"), true);

    assert.equal(isChatMemberActiveStatus({ status: "member" }), true);
    assert.equal(isChatMemberActiveStatus({ status: "administrator" }), true);
    assert.equal(isChatMemberActiveStatus({ status: "creator" }), true);
    assert.equal(isChatMemberActiveStatus({ status: "left" }), false);
    assert.equal(isChatMemberActiveStatus({ status: "kicked" }), false);
    assert.equal(isChatMemberActiveStatus({ status: "restricted", is_member: true }), true);
    assert.equal(isChatMemberActiveStatus({ status: "restricted", is_member: false }), false);

    const cache = createGroupMemberCache({ ttlMs: 1000, maxEntries: 2 });
    cache.set(1, true, { fromPush: true, now: 100 });
    assert.deepEqual(cache.get(1, 500), { isMember: true, fromPush: true, ts: 100 });
    assert.equal(cache.get(1, 1100), undefined);

    cache.set(10, true, { now: 2000 });
    cache.set(20, false, { now: 2000 });
    cache.set(30, true, { now: 2000 });
    assert.equal(cache.size(), 2);
    assert.equal(cache.get(10, 2001), undefined, "entry cũ nhất phải bị đẩy ra khi vượt maxEntries");
    assert.equal(cache.get(30, 2001)?.isMember, true);
});

test("computeReplyKeyboardVersion thay đổi khi bàn phím đổi và ổn định khi giữ nguyên", () => {
    const kbd1 = { reply_markup: { keyboard: [[{ text: "Mua hàng" }, { text: "Ví" }]], resize_keyboard: true } };
    const kbd2 = { reply_markup: { keyboard: [[{ text: "Mua hàng" }, { text: "Ví" }]], resize_keyboard: true } };
    const kbd3 = { reply_markup: { keyboard: [[{ text: "Buy" }, { text: "Wallet" }]], resize_keyboard: true } };
    assert.equal(computeReplyKeyboardVersion(kbd1), computeReplyKeyboardVersion(kbd2));
    assert.notEqual(computeReplyKeyboardVersion(kbd1), computeReplyKeyboardVersion(kbd3));
});
