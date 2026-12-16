/**
 * In-memory cache với TTL.
 * Dùng cho dữ liệu hot path: user info, wallet balance, settings...
 *
 * API:
 *   const cache = createCache(ttlMs)
 *   cache.get(key)               → value | undefined
 *   cache.set(key, value)
 *   cache.invalidate(key | null) → clear 1 key, hoặc clear hết nếu null
 *   cache.getOrLoad(key, loader) → cache-aside pattern (auto load + cache)
 */

export function createCache(ttlMs = 30000, { maxEntries = 5000 } = {}) {
    const store = new Map();
    const inflight = new Map();

    function get(key) {
        const entry = store.get(key);
        if (!entry) return undefined;
        if (Date.now() - entry.ts > ttlMs) {
            store.delete(key);
            return undefined;
        }
        return entry.value;
    }

    function set(key, value) {
        if (store.has(key)) {
            store.delete(key);
        } else if (maxEntries > 0 && store.size >= maxEntries) {
            const oldestKey = store.keys().next().value;
            if (oldestKey !== undefined) store.delete(oldestKey);
        }
        store.set(key, { value, ts: Date.now() });
    }

    function invalidate(key) {
        if (key === null || key === undefined) {
            store.clear();
            inflight.clear();
        } else {
            store.delete(key);
            inflight.delete(key);
        }
    }

    async function getOrLoad(key, loader) {
        const cached = get(key);
        if (cached !== undefined) return cached;
        if (inflight.has(key)) return inflight.get(key);
        const promise = (async () => {
            try {
                const value = await loader();
                if (value !== undefined && value !== null) set(key, value);
                return value;
            } finally {
                if (inflight.get(key) === promise) inflight.delete(key);
            }
        })();
        inflight.set(key, promise);
        return promise;
    }

    function size() {
        return store.size;
    }

    // Periodic cleanup (mỗi 5 phút)
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of store.entries()) {
            if (now - entry.ts > ttlMs) store.delete(key);
        }
    }, 5 * 60 * 1000);
    cleanupTimer.unref?.();

    return { get, set, invalidate, getOrLoad, size };
}

// Caches dùng chung cho bot
export const userCache = createCache(60_000, { maxEntries: 10_000 }); // 60s — user info
export const balanceCache = createCache(60_000, { maxEntries: 10_000 }); // 60s — wallet balance (invalidated explicitly on every tx)

export default { createCache, userCache, balanceCache };
