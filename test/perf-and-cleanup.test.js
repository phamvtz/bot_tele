import test from "node:test";
import assert from "node:assert/strict";
import { createCache } from "../src/lib/cache.js";
import prisma from "../src/lib/prisma.js";

test("createCache: getOrLoad deduplicates concurrent in-flight loads and enforces maxEntries", async () => {
    let loaderCalls = 0;
    const cache = createCache(5_000, { maxEntries: 2 });

    const [a, b, c] = await Promise.all([
        cache.getOrLoad("k1", async () => {
            loaderCalls += 1;
            await new Promise((r) => setTimeout(r, 20));
            return { ok: 1 };
        }),
        cache.getOrLoad("k1", async () => {
            loaderCalls += 1;
            return { ok: 2 };
        }),
        cache.getOrLoad("k1", async () => {
            loaderCalls += 1;
            return { ok: 3 };
        }),
    ]);

    assert.equal(loaderCalls, 1, "concurrent cache misses must share one in-flight loader promise");
    assert.deepEqual(a, { ok: 1 });
    assert.deepEqual(b, { ok: 1 });
    assert.deepEqual(c, { ok: 1 });

    cache.set("k2", 2);
    cache.set("k3", 3);
    assert.equal(cache.size(), 2, "maxEntries must evict oldest entry");
    assert.equal(cache.get("k1"), undefined);
    assert.equal(cache.get("k2"), 2);
    assert.equal(cache.get("k3"), 3);
});

test("prisma.order.aggregate & groupBy build native MongoDB aggregation pipelines without calling findMany", async () => {
    const origCollection = prisma.order.collection;
    const origFindMany = prisma.order.findMany;
    const capturedPipelines = [];

    prisma.order.findMany = async () => {
        throw new Error("aggregate/groupBy must NOT dump collection via findMany");
    };
    prisma.order.collection = async () => ({
        aggregate(pipeline) {
            capturedPipelines.push(pipeline);
            if (pipeline.some((s) => s.$group && s.$group._id === null)) {
                return {
                    async toArray() {
                        return [{ _id: null, __count: 4, __sum_finalAmount: 320000, __sum_avg_finalAmount: 320000 }];
                    },
                };
            }
            return {
                async toArray() {
                    return [
                        { _id: { productId: "prod-1" }, __count: 3, __sum_quantity: 7 },
                        { _id: { productId: "prod-2" }, __count: 1, __sum_quantity: 2 },
                    ];
                },
            };
        },
    });

    try {
        const agg = await prisma.order.aggregate({
            where: { status: { in: ["PAID", "DELIVERED"] } },
            _count: true,
            _sum: { finalAmount: true },
            _avg: { finalAmount: true },
        });
        assert.deepEqual(agg, {
            _count: 4,
            _sum: { finalAmount: 320000 },
            _avg: { finalAmount: 80000 },
        });

        const grouped = await prisma.order.groupBy({
            by: ["productId"],
            where: { status: "DELIVERED" },
            _count: { _all: true },
            _sum: { quantity: true },
            orderBy: { _sum: { quantity: "desc" } },
            take: 5,
        });
        assert.deepEqual(grouped, [
            { productId: "prod-1", _count: { _all: 3 }, _sum: { quantity: 7 } },
            { productId: "prod-2", _count: { _all: 1 }, _sum: { quantity: 2 } },
        ]);

        assert.equal(capturedPipelines.length, 2);
        const groupByStages = capturedPipelines[1];
        assert.ok(groupByStages.some((s) => s.$sort?.__sum_quantity === -1), "groupBy must push $sort into Mongo pipeline");
        assert.ok(groupByStages.some((s) => s.$limit === 5), "groupBy must push $limit into Mongo pipeline");
    } finally {
        prisma.order.collection = origCollection;
        prisma.order.findMany = origFindMany;
    }
});

test("prisma.order.aggregate returns zeroed _sum and null _avg when collection match is empty", async () => {
    const origCollection = prisma.order.collection;
    prisma.order.collection = async () => ({
        aggregate: () => ({ toArray: async () => [] }),
    });

    try {
        const emptyAgg = await prisma.order.aggregate({
            where: { status: "DELIVERED" },
            _count: true,
            _sum: { quantity: true, finalAmount: true },
            _avg: { finalAmount: true },
        });
        assert.deepEqual(emptyAgg, {
            _count: 0,
            _sum: { quantity: 0, finalAmount: 0 },
            _avg: { finalAmount: null },
        });
    } finally {
        prisma.order.collection = origCollection;
    }
});
