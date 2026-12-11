import { deliverOrder } from "./delivery.js";
import { promoteSettledWalletOrder } from "./wallet.js";
import { recoverWaitingBalanceOrdersOnce } from "./api-provider-balance.js";

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BALANCE_WATCH_INTERVAL_MS = 20_000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_MAX_AGE_HOURS = 7 * 24;
const MAX_RETRY_DELAY_MS = 30 * 60_000;
const STALE_DELIVERING_MS = 10 * 60_000;

export { recoverWaitingBalanceOrdersOnce };

function retryDelayMs(attempt) {
    return Math.min(MAX_RETRY_DELAY_MS, DEFAULT_INTERVAL_MS * (2 ** Math.max(0, attempt - 1)));
}

export function isPermanentDeliveryError(error) {
    const message = String(error?.description || error?.message || error || "").toLowerCase();
    return /chat not found|bot was blocked by the user|user is deactivated|bot can't initiate conversation|peer_id_invalid|chat_id is empty/.test(message);
}

export async function recoverSettledWalletOrdersOnce({
    prisma,
    now = Date.now(),
    batchSize = DEFAULT_BATCH_SIZE,
    maxAgeHours = DEFAULT_MAX_AGE_HOURS,
} = {}) {
    const recoveryCutoff = new Date(
        now - Math.max(1, Number(maxAgeHours) || DEFAULT_MAX_AGE_HOURS) * 60 * 60_000,
    );
    const unsettledWalletOrders = await prisma.order.findMany({
        where: { status: "PENDING", paymentMethod: "wallet", createdAt: { gte: recoveryCutoff } },
        orderBy: { createdAt: "asc" },
        take: Math.max(1, Number(batchSize) || DEFAULT_BATCH_SIZE) * 2,
    });
    let promoted = 0;
    let failed = 0;
    for (const pendingOrder of unsettledWalletOrders) {
        try {
            const settlement = await promoteSettledWalletOrder(pendingOrder.id, prisma);
            if (settlement?.promoted) promoted += 1;
        } catch (error) {
            failed += 1;
            console.error(`[delivery:recovery] wallet settlement ${pendingOrder.id} failed:`, error.message);
        }
    }
    return { found: unsettledWalletOrders.length, promoted, failed };
}

export async function recoverPaidOrdersOnce({
    prisma,
    telegram,
    deliver = deliverOrder,
    retryState = new Map(),
    now = Date.now(),
    batchSize = DEFAULT_BATCH_SIZE,
    maxAgeHours = DEFAULT_MAX_AGE_HOURS,
} = {}) {
    const recoveryCutoff = new Date(
        now - Math.max(1, Number(maxAgeHours) || DEFAULT_MAX_AGE_HOURS) * 60 * 60_000,
    );

    // Đơn kẹt ở DELIVERING (ví dụ process crash giữa lúc giao hàng) sẽ không bao giờ
    // được deliverOrder claim lại vì atomic gate chỉ nhận status=PAID. Sweep về PAID
    // sau ngưỡng để lần quét kế tiếp có thể retry.
    await prisma.order.updateMany({
        where: {
            status: "DELIVERING",
            updatedAt: { lte: new Date(now - STALE_DELIVERING_MS) },
        },
        data: { status: "PAID" },
    });
    const orders = await prisma.order.findMany({
        where: {
            status: "PAID",
            deliveryRetryBlockedAt: null,
            createdAt: { gte: recoveryCutoff },
        },
        orderBy: { createdAt: "asc" },
        take: Math.max(1, Number(batchSize) || DEFAULT_BATCH_SIZE),
    });
    const result = { found: orders.length, delivered: 0, skipped: 0, failed: 0, blocked: 0 };

    for (const order of orders) {
        const previous = retryState.get(order.id);
        if (previous?.nextAttemptAt > now) {
            result.skipped += 1;
            continue;
        }

        try {
            const delivery = await deliver({ prisma, telegram, order, silentCustomerFailure: true });
            retryState.delete(order.id);
            if (delivery?.skipped) result.skipped += 1;
            else result.delivered += 1;
        } catch (error) {
            if (isPermanentDeliveryError(error)) {
                retryState.delete(order.id);
                await prisma.order.update({
                    where: { id: order.id },
                    data: {
                        deliveryRetryBlockedAt: new Date(now),
                        deliveryError: String(error?.description || error?.message || error).slice(0, 500),
                    },
                });
                result.blocked += 1;
                console.error(
                    `[delivery:recovery] order ${order.id} blocked from automatic retry: ${error.message}`,
                );
                continue;
            }

            const attempt = (previous?.attempt || 0) + 1;
            const delayMs = retryDelayMs(attempt);
            retryState.set(order.id, { attempt, nextAttemptAt: now + delayMs });
            result.failed += 1;
            console.warn(
                `[delivery:recovery] order ${order.id} failed (${attempt}), retry in ${Math.round(delayMs / 1000)}s: ${error.message}`,
            );
        }
    }

    return result;
}

export function startPaidDeliveryRecovery({ prisma, telegram } = {}) {
    if (String(process.env.DELIVERY_RECOVERY_ENABLED || "true").toLowerCase() === "false") {
        console.log("Delivery recovery disabled");
        return { stop() {} };
    }

    const intervalMs = Math.max(15_000, Number(process.env.DELIVERY_RECOVERY_INTERVAL_MS || DEFAULT_INTERVAL_MS));
    const batchSize = Math.max(1, Number(process.env.DELIVERY_RECOVERY_BATCH_SIZE || DEFAULT_BATCH_SIZE));
    const maxAgeHours = Math.max(1, Number(process.env.DELIVERY_RECOVERY_MAX_AGE_HOURS || DEFAULT_MAX_AGE_HOURS));
    const retryState = new Map();
    let running = false;

    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await recoverSettledWalletOrdersOnce({ prisma, batchSize, maxAgeHours });
            await recoverPaidOrdersOnce({ prisma, telegram, retryState, batchSize, maxAgeHours });
        } catch (error) {
            console.error("[delivery:recovery] scan failed:", error.message);
        } finally {
            running = false;
        }
    };

    const timer = setInterval(tick, intervalMs);
    tick().catch(() => {});
    console.log(`Delivery recovery started (${intervalMs}ms, batch ${batchSize}, max age ${maxAgeHours}h)`);

    let balanceWatchTimer = null;
    if (String(process.env.PROVIDER_BALANCE_WATCH_ENABLED || "true").toLowerCase() !== "false") {
        const balanceIntervalMs = Math.max(
            10_000,
            Number(process.env.PROVIDER_BALANCE_POLL_INTERVAL_MS || DEFAULT_BALANCE_WATCH_INTERVAL_MS),
        );
        const balanceRetryState = new Map();
        let balanceRunning = false;

        const balanceTick = async () => {
            if (balanceRunning) return;
            balanceRunning = true;
            try {
                await recoverWaitingBalanceOrdersOnce({
                    prisma,
                    telegram,
                    deliver: deliverOrder,
                    retryState: balanceRetryState,
                    batchSize: Math.max(batchSize, 20),
                    maxAgeHours,
                });
            } catch (error) {
                console.error("[provider-balance:watch] scan failed:", error.message);
            } finally {
                balanceRunning = false;
            }
        };

        balanceWatchTimer = setInterval(balanceTick, balanceIntervalMs);
        balanceTick().catch(() => {});
        console.log(`Provider balance auto-delivery watcher started (${balanceIntervalMs}ms)`);
    }

    return {
        stop() {
            clearInterval(timer);
            if (balanceWatchTimer) clearInterval(balanceWatchTimer);
        },
    };
}
