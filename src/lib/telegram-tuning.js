import { createHash } from "node:crypto";

/**
 * Only subscribe to the update types this bot actually handles so Telegram does
 * not push noisy channel_post / edited_channel_post / etc. traffic.
 */
export const ALLOWED_UPDATES = ["message", "callback_query", "chat_member"];

/**
 * Derive a deterministic Telegram webhook secret_token ([A-Za-z0-9_-], 1..256 chars).
 */
export function deriveWebhookSecretToken(botToken = "", explicitSecret = "") {
    const trimmed = String(explicitSecret || "").trim();
    if (trimmed) return trimmed.slice(0, 256);
    const token = String(botToken || "").trim();
    if (!token) return "";
    return createHash("sha256")
        .update(`tg-webhook:${token}`)
        .digest("hex")
        .slice(0, 48);
}

function extractChatKey(update) {
    const id = update?.message?.chat?.id
        ?? update?.callback_query?.message?.chat?.id
        ?? update?.callback_query?.from?.id
        ?? update?.chat_member?.chat?.id;
    return id !== undefined && id !== null ? String(id) : "global";
}

/**
 * Dispatch updates concurrently across different chats while preserving strict
 * FIFO ordering per chat so Telegraf's polling loop never blocks all users behind
 * one slow handler.
 */
export function createConcurrentUpdateDispatcher(
    handleUpdate,
    { maxConcurrent = 64, onError = null } = {},
) {
    const cap = Math.max(1, Math.floor(Number(maxConcurrent) || 64));
    const reportError = typeof onError === "function"
        ? onError
        : (err) => console.error("[bot] update error:", err?.message || err);

    const chatQueues = new Map();
    const activeTasks = new Set();
    const slotWaiters = [];
    const capacityWaiters = [];
    let inFlight = 0;

    const notifyCapacity = () => {
        while (inFlight < cap && capacityWaiters.length) {
            const resolve = capacityWaiters.shift();
            resolve();
        }
    };

    const acquireSlot = () => {
        if (inFlight < cap) {
            inFlight += 1;
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            slotWaiters.push(() => {
                inFlight += 1;
                resolve();
            });
        });
    };

    const releaseSlot = () => {
        inFlight -= 1;
        const next = slotWaiters.shift();
        if (next) next();
        notifyCapacity();
    };

    function dispatch(update) {
        const key = extractChatKey(update);
        const prev = chatQueues.get(key) || Promise.resolve();

        const run = prev.then(async () => {
            await acquireSlot();
            try {
                await handleUpdate(update);
            } catch (err) {
                reportError(err, update);
            } finally {
                releaseSlot();
            }
        });

        const tail = run.catch(() => {});
        chatQueues.set(key, tail);
        activeTasks.add(tail);
        tail.finally(() => {
            if (chatQueues.get(key) === tail) chatQueues.delete(key);
            activeTasks.delete(tail);
        });

        // Return immediately unless saturated at maxConcurrent so polling.loop
        // can issue the next getUpdates call right away.
        if (inFlight < cap) return Promise.resolve();
        return new Promise((resolve) => capacityWaiters.push(resolve));
    }

    async function flush() {
        while (activeTasks.size > 0) {
            await Promise.all([...activeTasks]);
        }
    }

    return {
        dispatch,
        pendingCount: () => inFlight,
        flush,
    };
}

/**
 * Delete multiple messages using Telegram Bot API `deleteMessages` (up to 100
 * per request), falling back to single `deleteMessage` calls if unavailable.
 */
export async function safeDeleteBatch(telegram, chatId, messageIds) {
    if (!telegram || !chatId || !Array.isArray(messageIds) || !messageIds.length) return 0;

    const unique = [];
    const seen = new Set();
    for (const raw of messageIds) {
        const id = Number(raw);
        if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
        seen.add(id);
        unique.push(id);
    }
    if (!unique.length) return 0;

    if (unique.length === 1) {
        try {
            await telegram.deleteMessage(chatId, unique[0]);
            return 1;
        } catch {
            return 0;
        }
    }

    let deleted = 0;
    for (let i = 0; i < unique.length; i += 100) {
        const chunk = unique.slice(i, i + 100);
        let batchOk = false;
        if (typeof telegram.callApi === "function") {
            try {
                await telegram.callApi("deleteMessages", { chat_id: chatId, message_ids: chunk });
                deleted += chunk.length;
                batchOk = true;
            } catch {
                batchOk = false;
            }
        }
        if (!batchOk) {
            const results = await Promise.all(
                chunk.map(async (id) => {
                    try {
                        await telegram.deleteMessage(chatId, id);
                        return true;
                    } catch {
                        return false;
                    }
                }),
            );
            deleted += results.filter(Boolean).length;
        }
    }
    return deleted;
}

export function isChatMemberActiveStatus(member) {
    const status = member?.status;
    if (status === "restricted") return member?.is_member !== false;
    return status === "creator" || status === "administrator" || status === "member";
}

export function matchesRequiredGroup(chat, requiredGroup) {
    const target = String(requiredGroup || "").trim();
    if (!target || !chat) return false;
    if (target.startsWith("@")) {
        const expected = target.slice(1).toLowerCase();
        return Boolean(expected) && String(chat.username || "").toLowerCase() === expected;
    }
    return String(chat.id ?? "") === target;
}

export function createGroupMemberCache({ ttlMs = 6 * 60 * 60 * 1000, maxEntries = 20_000 } = {}) {
    const store = new Map();

    return {
        get(userId, now = Date.now()) {
            const key = String(userId ?? "");
            if (!key) return undefined;
            const entry = store.get(key);
            if (!entry) return undefined;
            if (now < entry.ts || now - entry.ts >= ttlMs) {
                store.delete(key);
                return undefined;
            }
            return entry;
        },
        set(userId, isMember, { fromPush = false, now = Date.now() } = {}) {
            const key = String(userId ?? "");
            if (!key) return;
            if (store.has(key)) store.delete(key);
            else if (store.size >= maxEntries) {
                const oldestKey = store.keys().next().value;
                if (oldestKey !== undefined) store.delete(oldestKey);
            }
            store.set(key, { isMember: Boolean(isMember), fromPush: Boolean(fromPush), ts: now });
        },
        delete(userId) {
            store.delete(String(userId ?? ""));
        },
        clear() {
            store.clear();
        },
        size() {
            return store.size;
        },
    };
}

export function computeReplyKeyboardVersion(replyKbd) {
    return createHash("sha256")
        .update(JSON.stringify(replyKbd?.reply_markup || null))
        .digest("hex")
        .slice(0, 12);
}
