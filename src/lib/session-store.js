/**
 * Telegraf session store backed by MongoDB.
 * Giữ session qua restart (pendingOrder, language, processingPayment...).
 *
 * Session document schema (collection `botSessions`):
 *   { _id: "<chatId:userId>", data: <session object>, updatedAt: Date }
 */

import prisma from "./prisma.js";

const COLLECTION = "botSessions";

let _coll = null;
async function getCollection() {
    if (_coll) return _coll;
    // Reuse adapter's connect logic — settings collection is always loaded
    const settingDelegate = prisma.setting;
    const settingsCol = await settingDelegate.collection();
    _coll = settingsCol.s.db.collection(COLLECTION);
    // Index để cleanup session cũ (TTL)
    try {
        await _coll.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
    } catch {
        // Already exists or conflicting — ignore
    }
    return _coll;
}

/**
 * Telegraf-compatible session store.
 * Telegraf docs: https://telegraf.js.org/#/?id=session
 */
// In-memory cache — eliminates MongoDB read on every callback (~150ms saved per request)
const _memCache = new Map();
const _memCacheTs = new Map(); // key → timestamp for TTL cleanup
const _lastSavedJson = new Map(); // key → last persisted JSON string (skip redundant writes)
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 min
setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [k, ts] of _memCacheTs.entries()) {
        if (ts < cutoff) {
            _memCache.delete(k);
            _memCacheTs.delete(k);
            _lastSavedJson.delete(k);
        }
    }
}, 10 * 60 * 1000).unref?.();

function safeSerialize(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return null;
    }
}

export function clearSessionStoreMemoryForTest() {
    _memCache.clear();
    _memCacheTs.clear();
    _lastSavedJson.clear();
}

export function createMongoSessionStore({ getCollection: customGetCollection } = {}) {
    const resolveCollection = customGetCollection || getCollection;
    return {
        async get(key) {
            // Return from memory instantly if available
            if (_memCache.has(key)) return _memCache.get(key);
            try {
                const coll = await resolveCollection();
                const doc = await coll.findOne({ _id: key });
                const data = doc?.data;
                if (data !== undefined) {
                    _memCache.set(key, data);
                    _memCacheTs.set(key, Date.now());
                    const serialized = safeSerialize(data);
                    if (serialized !== null) _lastSavedJson.set(key, serialized);
                }
                return data;
            } catch (err) {
                console.warn("[session.get] failed:", err.message);
                return undefined;
            }
        },

        async set(key, value) {
            _memCache.set(key, value);
            _memCacheTs.set(key, Date.now());
            const serialized = safeSerialize(value);
            if (serialized !== null && _lastSavedJson.get(key) === serialized) {
                return;
            }
            try {
                const coll = await resolveCollection();
                await coll.updateOne(
                    { _id: key },
                    { $set: { data: value, updatedAt: new Date() } },
                    { upsert: true },
                );
                if (serialized !== null) _lastSavedJson.set(key, serialized);
            } catch (err) {
                // Báo lỗi cho middleware thay vì trả thành công giả; memory vẫn giữ
                // session của process hiện tại nhưng caller biết persistence chưa xong.
                console.warn("[session.set] failed:", err.message);
                throw err;
            }
        },

        async delete(key) {
            _memCache.delete(key);
            _memCacheTs.delete(key);
            _lastSavedJson.delete(key);
            try {
                const coll = await resolveCollection();
                await coll.deleteOne({ _id: key });
            } catch (err) {
                console.warn("[session.delete] failed:", err.message);
                throw err;
            }
        },
    };
}

export default { createMongoSessionStore };
