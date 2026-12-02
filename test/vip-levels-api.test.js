import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import prisma from "../src/lib/prisma.js";
import adminApiRouter from "../src/api-routes.js";
import {
    getVipLevels,
    invalidateVipLevelsCache,
    getVipLevelsVersion,
    parseVipLevelUpdate,
    updateVipLevelByIdOrLevel,
} from "../src/vip.js";

async function withServer(app, fn) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

test("parseVipLevelUpdate: chuẩn hóa hợp lệ, bỏ field thừa và chặn dữ liệu sai", () => {
    const valid = parseVipLevelUpdate({
        id: "should-strip",
        _id: "should-strip",
        level: 99,
        foo: "ignored",
        name: "  Kim Cương Pro  ",
        minSpent: "5.000.000",
        discountPercent: "15",
        referralBonus: 20,
    });
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.data, {
        name: "Kim Cương Pro",
        minSpent: 5000000,
        discountPercent: 15,
        referralBonus: 20,
    });

    assert.equal(parseVipLevelUpdate({ name: "   " }).ok, false);
    assert.equal(parseVipLevelUpdate({ minSpent: -1 }).ok, false);
    assert.equal(parseVipLevelUpdate({ minSpent: null }).ok, false);
    assert.equal(parseVipLevelUpdate({ minSpent: "abc" }).ok, false);
    assert.equal(parseVipLevelUpdate({ discountPercent: 101 }).ok, false);
    assert.equal(parseVipLevelUpdate({ discountPercent: -5 }).ok, false);
    assert.equal(parseVipLevelUpdate({ discountPercent: 12.5 }).ok, false);
    assert.equal(parseVipLevelUpdate({ referralBonus: 150 }).ok, false);
    assert.equal(parseVipLevelUpdate({ unknown: 1 }).ok, false);
    assert.equal(parseVipLevelUpdate({}).ok, false);
});

test("getVipLevels + invalidateVipLevelsCache + getVipLevelsVersion", async () => {
    const origFindMany = prisma.vipLevel.findMany;
    let calls = 0;
    let currentRows = [
        { id: "69eb89481a8f7e4d769a1aa0", level: 0, name: "Thường", minSpent: 0, discountPercent: 0, referralBonus: 5 },
        { id: "69eb89481a8f7e4d769a1aa1", level: 1, name: "Bạc", minSpent: 500000, discountPercent: 5, referralBonus: 7 },
    ];
    prisma.vipLevel.findMany = async () => {
        calls += 1;
        return currentRows;
    };

    try {
        invalidateVipLevelsCache();
        const v0 = getVipLevelsVersion();
        const first = await getVipLevels();
        const second = await getVipLevels();
        assert.equal(calls, 1);
        assert.equal(first.length, 2);
        assert.equal(second[1].name, "Bạc");

        currentRows = [
            { id: "69eb89481a8f7e4d769a1aa0", level: 0, name: "Thường", minSpent: 0, discountPercent: 0, referralBonus: 5 },
            { id: "69eb89481a8f7e4d769a1aa1", level: 1, name: "Bạc Mới", minSpent: 600000, discountPercent: 8, referralBonus: 9 },
        ];
        // Trước khi invalidate vẫn đọc từ cache
        const stillCached = await getVipLevels();
        assert.equal(calls, 1);
        assert.equal(stillCached[1].name, "Bạc");

        invalidateVipLevelsCache();
        assert.equal(getVipLevelsVersion(), v0 + 1);
        const fresh = await getVipLevels();
        assert.equal(calls, 2);
        assert.equal(fresh[1].name, "Bạc Mới");
        assert.equal(fresh[1].minSpent, 600000);
    } finally {
        prisma.vipLevel.findMany = origFindMany;
        invalidateVipLevelsCache();
    }
});

test("updateVipLevelByIdOrLevel: hỗ trợ ObjectId id, string _id fallback, numeric level và không crash khi thiếu", async () => {
    invalidateVipLevelsCache();
    const vStart = getVipLevelsVersion();

    const byId = await updateVipLevelByIdOrLevel(
        {
            vipLevel: {
                update: async ({ where, data }) => (where.id === "69eb89481a8f7e4d769a1aa1" ? { id: where.id, level: 1, ...data } : null),
            },
        },
        "69eb89481a8f7e4d769a1aa1",
        { name: "Bạc Plus", minSpent: 300000 },
    );
    assert.equal(byId?.name, "Bạc Plus");
    assert.equal(getVipLevelsVersion(), vStart + 1);

    const byStringIdFallback = await updateVipLevelByIdOrLevel(
        {
            vipLevel: {
                update: async () => null,
                collection: async () => ({
                    findOneAndUpdate: async (filter, update) =>
                        filter._id === "69eb89481a8f7e4d769a1aa2"
                            ? { _id: filter._id, level: 2, ...update.$set }
                            : null,
                }),
            },
        },
        "69eb89481a8f7e4d769a1aa2",
        { name: "Vàng StringId" },
    );
    assert.equal(byStringIdFallback?.id, "69eb89481a8f7e4d769a1aa2");
    assert.equal(byStringIdFallback?.name, "Vàng StringId");
    assert.equal(getVipLevelsVersion(), vStart + 2);

    const byNumericLevel = await updateVipLevelByIdOrLevel(
        {
            vipLevel: {
                update: async ({ where, data }) => (where.level === 2 ? { id: "id-lvl-2", level: 2, ...data } : null),
            },
        },
        "2",
        { discountPercent: 12 },
    );
    assert.equal(byNumericLevel?.level, 2);
    assert.equal(byNumericLevel?.discountPercent, 12);

    const missing = await updateVipLevelByIdOrLevel(
        {
            vipLevel: {
                update: async () => null,
                collection: async () => ({ findOneAndUpdate: async () => null }),
            },
        },
        "000000000000000000000000",
        { name: "Nope" },
    );
    assert.equal(missing, null);
});

test("PUT /api/admin-react/vip-levels/:id trả 200, 400, 404 và làm mới cache VIP", async () => {
    const prevSecret = process.env.ADMIN_SECRET;
    process.env.ADMIN_SECRET = "test-admin-secret-vip-plans";

    const rows = [
        { id: "69eb89481a8f7e4d769a1aa0", level: 0, name: "Thường", minSpent: 0, discountPercent: 0, referralBonus: 5 },
        { id: "69eb89481a8f7e4d769a1aa1", level: 1, name: "Bạc", minSpent: 500000, discountPercent: 5, referralBonus: 7 },
    ];

    const orig = {
        findMany: prisma.vipLevel.findMany,
        update: prisma.vipLevel.update,
        collection: prisma.vipLevel.collection,
        auditCreate: prisma.auditLog.create,
    };

    let findManyCalls = 0;
    prisma.vipLevel.findMany = async () => {
        findManyCalls += 1;
        return rows.map((r) => ({ ...r }));
    };
    prisma.vipLevel.update = async ({ where, data }) => {
        const idx = rows.findIndex((r) => (where.id ? r.id === where.id : r.level === where.level));
        if (idx === -1) return null;
        rows[idx] = { ...rows[idx], ...data };
        return { ...rows[idx] };
    };
    prisma.vipLevel.collection = async () => ({
        findOneAndUpdate: async () => null,
    });
    prisma.auditLog.create = async ({ data }) => ({ id: "audit-1", ...data });

    const app = express();
    app.use("/api/admin-react", adminApiRouter);

    try {
        invalidateVipLevelsCache();
        // Warm cache trước khi sửa
        const before = await getVipLevels();
        assert.equal(before[1].name, "Bạc");
        assert.equal(findManyCalls, 1);

        await withServer(app, async (baseUrl) => {
            const headers = {
                "x-admin-token": process.env.ADMIN_SECRET,
                "Content-Type": "application/json",
            };

            const okRes = await fetch(`${baseUrl}/api/admin-react/vip-levels/69eb89481a8f7e4d769a1aa1`, {
                method: "PUT",
                headers,
                body: JSON.stringify({
                    name: "Bạc VIP",
                    minSpent: 400000,
                    discountPercent: 8,
                    referralBonus: 10,
                    _id: "ignored",
                }),
            });
            assert.equal(okRes.status, 200);
            const okBody = await okRes.json();
            assert.equal(okBody.name, "Bạc VIP");
            assert.equal(okBody.minSpent, 400000);
            assert.equal(okBody.discountPercent, 8);
            assert.equal(okBody.referralBonus, 10);

            // Cache phải đã bị invalidate ngay sau PUT
            const after = await getVipLevels();
            assert.equal(findManyCalls, 2);
            assert.equal(after[1].name, "Bạc VIP");

            const badRes = await fetch(`${baseUrl}/api/admin-react/vip-levels/69eb89481a8f7e4d769a1aa1`, {
                method: "PUT",
                headers,
                body: JSON.stringify({ discountPercent: 150 }),
            });
            assert.equal(badRes.status, 400);

            const notFoundRes = await fetch(`${baseUrl}/api/admin-react/vip-levels/000000000000000000000000`, {
                method: "PUT",
                headers,
                body: JSON.stringify({ name: "Test" }),
            });
            assert.equal(notFoundRes.status, 404);
            const notFoundBody = await notFoundRes.json();
            assert.match(notFoundBody.error, /Không tìm thấy/);
        });
    } finally {
        prisma.vipLevel.findMany = orig.findMany;
        prisma.vipLevel.update = orig.update;
        prisma.vipLevel.collection = orig.collection;
        prisma.auditLog.create = orig.auditCreate;
        invalidateVipLevelsCache();
        if (prevSecret === undefined) delete process.env.ADMIN_SECRET;
        else process.env.ADMIN_SECRET = prevSecret;
    }
});
