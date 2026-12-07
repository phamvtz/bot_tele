import test from "node:test";
import assert from "node:assert/strict";
import { createMongoSessionStore, clearSessionStoreMemoryForTest } from "../src/lib/session-store.js";

function makeFakeCollection() {
    const docs = new Map();
    const calls = { findOne: 0, updateOne: 0, deleteOne: 0 };
    let failNextUpdate = false;

    return {
        calls,
        docs,
        setFailNextUpdate(v) { failNextUpdate = v; },
        collection: {
            async findOne({ _id }) {
                calls.findOne += 1;
                return docs.get(_id) || null;
            },
            async updateOne({ _id }, update) {
                calls.updateOne += 1;
                if (failNextUpdate) {
                    failNextUpdate = false;
                    throw new Error("db write failed");
                }
                docs.set(_id, { _id, data: structuredClone(update.$set.data), updatedAt: update.$set.updatedAt });
                return { acknowledged: true };
            },
            async deleteOne({ _id }) {
                calls.deleteOne += 1;
                docs.delete(_id);
                return { deletedCount: 1 };
            },
        },
    };
}

test("session-store bỏ qua updateOne khi session không đổi, ghi khi đổi và khôi phục sau lỗi DB", async () => {
    clearSessionStoreMemoryForTest();
    const fake = makeFakeCollection();
    const store = createMongoSessionStore({ getCollection: async () => fake.collection });
    const key = "1001:1001";

    // 1. Ghi lần đầu -> 1 lần updateOne
    await store.set(key, { language: "vi", pendingOrder: null });
    assert.equal(fake.calls.updateOne, 1);

    // 2. Ghi lại giá trị y hệt -> bỏ qua updateOne
    await store.set(key, { language: "vi", pendingOrder: null });
    assert.equal(fake.calls.updateOne, 1, "session không đổi không được ghi lại DB");

    // 3. Lỗi DB ở lần ghi có thay đổi -> ném lỗi và KHÔNG cập nhật _lastSavedJson
    fake.setFailNextUpdate(true);
    await assert.rejects(() => store.set(key, { language: "en", pendingOrder: null }), /db write failed/);
    assert.equal(fake.calls.updateOne, 2);

    // 4. Ghi lại đúng giá trị đó sau khi DB hồi -> phải retry updateOne thật
    await store.set(key, { language: "en", pendingOrder: null });
    assert.equal(fake.calls.updateOne, 3, "lỗi DB trước đó không được đánh dấu đã lưu");
    assert.equal(fake.docs.get(key).data.language, "en");

    // 5. Xoá session rồi đọc lại từ DB đã xoá -> trả undefined, không rò bộ nhớ
    await store.delete(key);
    assert.equal(fake.calls.deleteOne, 1);
    assert.equal(await store.get(key), undefined);

    // 6. Seed DB như sau restart: get(key) phải nạp _lastSavedJson để set() y hệt không ghi thừa
    fake.docs.set(key, { _id: key, data: { language: "zh", pendingOrder: { qty: 2 } } });
    const loaded = await store.get(key);
    assert.equal(loaded.language, "zh");
    await store.set(key, { language: "zh", pendingOrder: { qty: 2 } });
    assert.equal(fake.calls.updateOne, 3, "sau get từ DB, set giá trị y hệt không cần updateOne");
});
