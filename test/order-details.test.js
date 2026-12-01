import test from "node:test";
import assert from "node:assert/strict";
import {
    isApiKeyOrder,
    detectServerFamily,
    buildGpt2apiProfileIndex,
    buildApiKeyOrderMeta,
    enrichOrdersWithApiKeyMeta,
} from "../src/order-details.js";

const PROFILES = [
    { profileId: 1, profileName: "Server 1  API Claude Private Server", profileEnabled: true, endpoint: "https://claude.test" },
    { profileId: 2, profileName: "Server 2 API Codex Astra 6", profileEnabled: true, endpoint: "https://codex.test" },
    { profileId: 3, profileName: "Antigravity Gateway", profileEnabled: true, models: ["claude-sonnet-4-6"] },
];

test("detectServerFamily nhận diện đúng Claude, Codex, Antigravity, Gemini", () => {
    assert.equal(detectServerFamily("Server 1  API Claude Private Server"), "Claude");
    assert.equal(detectServerFamily("Server 2 API Codex Astra 6"), "Codex");
    assert.equal(detectServerFamily("Antigravity Gateway"), "Antigravity");
    assert.equal(detectServerFamily("Server 3 Gemini 4 Argon"), "Gemini");
    assert.equal(detectServerFamily("Server Tuỳ Chọn", ["gpt-5-codex"]), "Codex");
    assert.equal(detectServerFamily("Server Không Rõ", []), null);
});

test("buildApiKeyOrderMeta phân giải server cho cả đơn đã giao, gia hạn và đơn CANCELED/PENDING chưa có IssuedApiKey", () => {
    const { byId, defaultProfile } = buildGpt2apiProfileIndex(PROFILES);

    // 1. Đơn mua mới đã giao có deliveryContent JSON
    const deliveredNew = buildApiKeyOrderMeta({
        id: "ord-new-1",
        status: "DELIVERED",
        deliveryRef: "API_KEY",
        apikeyProfile: 2,
        apikeyTokens: 100_000_000,
        apikeyRpm: 100,
        apikeyValidDays: 0,
        product: { code: "__API_KEY__", name: "API Key", deliveryMode: "API_KEY" },
        deliveryContent: JSON.stringify({
            key: "sk-proj-1234567890abcdef",
            quotaTokens: 100_000_000,
            rpm: 100,
            validDays: 0,
            profileName: "Server 2 API Codex Astra 6",
        }),
    }, { profilesById: byId, defaultProfile, includeFullKey: true });

    assert.equal(deliveredNew.kindLabel, "Mua mới");
    assert.equal(deliveredNew.profileId, 2);
    assert.equal(deliveredNew.profileName, "Server 2 API Codex Astra 6");
    assert.equal(deliveredNew.serverFamily, "Codex");
    assert.equal(deliveredNew.validDays, 0);
    assert.equal(deliveredNew.keyMasked, "sk-proj-...cdef");
    assert.equal(deliveredNew.keyFull, "sk-proj-1234567890abcdef");

    // 2. Đơn hủy/chờ thanh toán chưa có IssuedApiKey hay deliveryContent vẫn đọc đúng tên server từ profile config
    const canceledOrder = buildApiKeyOrderMeta({
        id: "ord-cancel-1",
        status: "CANCELED",
        apikeyProfile: 1,
        apikeyTokens: 200_000_000,
        apikeyRpm: 100,
        apikeyValidDays: 7,
        product: { code: "__API_KEY__", name: "API Key", deliveryMode: "API_KEY" },
    }, { profilesById: byId, defaultProfile, includeFullKey: false });

    assert.equal(canceledOrder.profileId, 1);
    assert.equal(canceledOrder.profileName, "Server 1 API Claude Private Server");
    assert.equal(canceledOrder.serverFamily, "Claude");
    assert.equal(canceledOrder.tokenAmount, 200_000_000);
    assert.equal(canceledOrder.validDays, 7);
    assert.equal(canceledOrder.keyFull, undefined);

    // 3. Đơn gia hạn đọc đúng addTokens / newTokens / IssuedApiKey
    const renewOrder = buildApiKeyOrderMeta({
        id: "ord-renew-1",
        status: "DELIVERED",
        deliveryRef: "API_KEY_RENEW",
        apikeyProfile: 3,
        apikeyRenewKeyId: "key-row-3",
        apikeyAddTokens: 50_000_000,
        apikeyAddDays: 15,
        apikeyNewRpm: 300,
        product: { code: "__API_KEY__", name: "API Key", deliveryMode: "API_KEY" },
        deliveryContent: JSON.stringify({
            key: "sk-anti-000011112222",
            addTokens: 50_000_000,
            addDays: 15,
            newTokens: 150_000_000,
            newRpm: 300,
            profileName: "Antigravity Gateway",
        }),
    }, {
        issuedKey: { id: "key-row-3", key: "sk-anti-000011112222", profileId: 3, profileName: "Antigravity Gateway", quotaTokens: 150_000_000 },
        profilesById: byId,
        defaultProfile,
    });

    assert.equal(renewOrder.isRenew, true);
    assert.equal(renewOrder.kindLabel, "Gia hạn");
    assert.equal(renewOrder.serverFamily, "Antigravity");
    assert.equal(renewOrder.tokenAmount, 50_000_000);
    assert.equal(renewOrder.newTokens, 150_000_000);
    assert.equal(renewOrder.rpm, 300);
    assert.equal(renewOrder.validDays, 15);
});

test("enrichOrdersWithApiKeyMeta bỏ qua query thừa khi trang không có đơn API Key và gán đúng cho hỗn hợp đơn", async () => {
    let keyQueryCalls = 0;
    const mockPrisma = {
        issuedApiKey: {
            async findMany(args) {
                keyQueryCalls += 1;
                if (args.where.orderId) {
                    return [{ id: "k1", orderId: "ord-api-1", key: "sk-test-aaaa1111bbbb", profileId: 1, profileName: "Server 1 API Claude Private Server" }];
                }
                return [];
            },
        },
    };
    const getCfg = async () => ({ profiles: PROFILES });

    const onlyRegular = await enrichOrdersWithApiKeyMeta([
        { id: "ord-gmail", product: { code: "GMAIL1", name: "GMAIL NEW LOG PHONE", deliveryMode: "API_CALL" } },
    ], { prisma: mockPrisma, getGpt2apiConfigFn: getCfg });
    assert.equal(keyQueryCalls, 0);
    assert.equal(onlyRegular[0].apiKeyMeta, null);

    const mixed = await enrichOrdersWithApiKeyMeta([
        { id: "ord-gmail", product: { code: "GMAIL1", name: "GMAIL", deliveryMode: "API_CALL" } },
        { id: "ord-api-1", deliveryRef: "API_KEY", apikeyProfile: 1, product: { code: "__API_KEY__", name: "API Key", deliveryMode: "API_KEY" } },
    ], { prisma: mockPrisma, getGpt2apiConfigFn: getCfg, includeFullKey: true });

    assert.equal(isApiKeyOrder(mixed[0]), false);
    assert.equal(mixed[0].apiKeyMeta, null);
    assert.equal(mixed[1].apiKeyMeta?.profileName, "Server 1 API Claude Private Server");
    assert.equal(mixed[1].apiKeyMeta?.serverFamily, "Claude");
    assert.equal(mixed[1].apiKeyMeta?.keyFull, "sk-test-aaaa1111bbbb");
});
