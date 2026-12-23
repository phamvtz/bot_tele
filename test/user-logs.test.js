import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    maskSensitiveTokens,
    classifyTelegramInteraction,
    classifyRawInteractionLabel,
    recordUserLog,
    readPm2UserBotLogs,
    buildUserDetailedLogs,
} from "../src/user-log.js";

test("maskSensitiveTokens masks sk-* and adm_* secrets without touching normal text", () => {
    const raw = "Dán key sk-proj1234567890abcdefXYZ9 và token adm_live9988776655443322 vào đây";
    const masked = maskSensitiveTokens(raw);
    assert.ok(!masked.includes("1234567890abcdef"), "sk-* middle should be masked");
    assert.ok(!masked.includes("998877665544"), "adm_* middle should be masked");
    assert.match(masked, /sk-proj\*\*\*\*XYZ9/);
    assert.match(masked, /adm_live\*\*\*\*3322/);
});

test("classifyTelegramInteraction classifies commands, deep links, menu buttons, and callbacks", () => {
    const deepProd = classifyTelegramInteraction({ message: { text: "/start product_6b2289948d6af0f7b93f4dbc" } });
    assert.equal(deepProd.action, "DEEPLINK_PRODUCT");
    assert.match(deepProd.summary, /Deep Link/);

    const payQr = classifyTelegramInteraction({ callbackQuery: { data: "PAY_QR" } });
    assert.equal(payQr.action, "PAY_QR");
    assert.match(payQr.summary, /VietQR/);

    const menuBtn = classifyTelegramInteraction({ message: { text: "🛒 Sản phẩm" } });
    assert.equal(menuBtn.action, "MENU_BUTTON");

    const rawCb = classifyRawInteractionLabel("cb:products:cat1:1");
    assert.equal(rawCb.action, "VIEW_CATEGORY");
});

test("readPm2UserBotLogs parses PERF and runtime error lines for target uid only", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-logs-pm2-"));
    try {
        const logFile = path.join(tmpDir, "telegram-shop-bot-error.log");
        fs.writeFileSync(logFile, [
            "2026-12-17T15:36:30: [PERF] 626ms  tg=340ms/2call  other=286ms  msg:/menu  (uid=8238580044)",
            "2026-12-17T16:00:16: [PERF] 518ms  tg=649ms/4call  other=0ms  cb:PAY_QR  (uid=8238580044)",
            "2026-12-17T16:01:00: [PERF] 510ms  tg=200ms/2call  other=310ms  msg:/menu  (uid=9999999999)",
        ].join("\n"), "utf8");

        const logs = readPm2UserBotLogs("8238580044", { logDir: tmpDir });
        assert.equal(logs.length, 2);
        assert.equal(logs[0].action, "PAY_QR");
        assert.equal(logs[0].durationMs, 518);
        assert.equal(logs[1].action, "CMD_MENU");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("buildUserDetailedLogs aggregates 360° timeline across all 9 sources, filters, and masks keys", async () => {
    const createdLogs = [];
    const mockUser = {
        id: "u_muhammad_1",
        telegramId: "8238580044",
        username: "Tahmoonch200",
        firstName: "Muhammad",
        language: "en",
        vipLevel: 1,
        totalSpent: 47200,
        referralPoints: 5,
        referralCode: "REFMUH01",
        referredBy: "u_referrer_9",
        createdAt: new Date("2026-12-10T08:00:00Z"),
        updatedAt: new Date("2026-12-18T04:00:00Z"),
    };

    recordUserLog({
        telegramId: "8238580044",
        action: "VIEW_PRODUCT",
        summary: "Xem chi tiết sản phẩm (product:p1)",
        payload: "product:p1",
        durationMs: 180,
        createdAt: new Date("2026-12-18T03:50:00Z"),
    }, {
        prismaClient: {
            userLog: { create: async ({ data }) => { createdLogs.push({ id: "ul1", ...data }); } },
        },
    });

    const mockPrisma = {
        user: {
            findUnique: async ({ where }) => {
                if (where.id === "u_muhammad_1" || where.telegramId === "8238580044") return mockUser;
                if (where.id === "u_referrer_9") {
                    return { id: "u_referrer_9", telegramId: "111222333", firstName: "Alex", username: "alex_ref", referralCode: "ALEX88" };
                }
                return null;
            },
        },
        wallet: {
            findUnique: async () => ({ id: "w1", odelegramId: "8238580044", balance: 23901 }),
        },
        walletTransaction: {
            findMany: async () => ([
                {
                    id: "tx1",
                    walletId: "w1",
                    type: "DEPOSIT",
                    amount: 50000,
                    balanceBefore: 0,
                    balanceAfter: 50000,
                    status: "SUCCESS",
                    paymentRef: "FT263520099",
                    description: "Nạp ví VietQR",
                    createdAt: new Date("2026-12-18T03:40:00Z"),
                },
            ]),
        },
        order: {
            findMany: async () => ([
                {
                    id: "6b24070f1bed7e566ce5348f",
                    userId: "u_muhammad_1",
                    odelegramId: "8238580044",
                    productId: "p1",
                    quantity: 1,
                    amount: 45000,
                    discount: 0,
                    finalAmount: 45000,
                    status: "DELIVERED",
                    paymentMethod: "wallet",
                    paymentRef: "WALLET_TX_1",
                    deliveryRef: "API_CALL",
                    deliveryContent: "sk-live1234567890abcdefgh9999",
                    deliveryError: null,
                    createdAt: new Date("2026-12-18T03:55:00Z"),
                    updatedAt: new Date("2026-12-18T03:55:04Z"),
                },
                {
                    id: "6b24070f1bed7e566ce534ca",
                    userId: "u_muhammad_1",
                    odelegramId: "8238580044",
                    productId: "p1",
                    quantity: 1,
                    amount: 45000,
                    discount: 0,
                    finalAmount: 45000,
                    status: "PAID",
                    paymentMethod: "vietqr",
                    deliveryRef: "API_CALL_WIP",
                    deliveryError: "api_call_ambiguous:HTTP 502",
                    createdAt: new Date("2026-12-18T04:00:00Z"),
                    updatedAt: new Date("2026-12-18T04:00:05Z"),
                },
            ]),
        },
        product: {
            findMany: async () => ([{ id: "p1", name: "ChatGPT Plus Full Warranty", code: "GPTFW", deliveryMode: "API_CALL" }]),
        },
        userLog: {
            findMany: async () => createdLogs,
        },
        giftCodeRedemption: {
            findMany: async () => ([
                { id: "gr1", giftCodeId: "gc1", telegramId: "8238580044", rewardType: "WALLET", amount: 10000, status: "SUCCESS", createdAt: new Date("2026-12-17T10:00:00Z") },
            ]),
        },
        giftCode: {
            findMany: async () => ([{ id: "gc1", code: "WELCOME10K", rewardType: "WALLET", note: "Quà tân thủ" }]),
        },
        issuedApiKey: {
            findMany: async () => ([
                { id: "ik1", telegramId: "8238580044", key: "sk-apikey1234567890abcdef7777", quotaTokens: 10_000_000, rpm: 60, source: "PURCHASE", profileName: "Server 1", createdAt: new Date("2026-12-17T12:00:00Z") },
            ]),
        },
        referralEvent: {
            findMany: async () => ([
                { id: "re1", referrerId: "u_muhammad_1", referrerTgId: "8238580044", referredUserId: "777888999", eventType: "start_bot", points: 1, createdAt: new Date("2026-12-16T09:00:00Z") },
            ]),
        },
        redeemRequest: {
            findMany: async () => ([]),
        },
        referral: {
            findMany: async () => ([{ id: "r1", referrerId: "u_muhammad_1", refereeId: "u_other" }]),
        },
        flashSaleResponse: {
            findMany: async () => ([
                { id: "fsr1", flashSaleId: "fs1", telegramId: "8238580044", kind: "ACCEPT", purchased: true, discountAmount: 9000, createdAt: new Date("2026-12-15T14:00:00Z") },
            ]),
        },
        flashSale: {
            findMany: async () => ([{ id: "fs1", productName: "ChatGPT Plus", discountPct: 20, status: "CLOSED" }]),
        },
        complaint: {
            findMany: async () => ([
                { id: "cmp1", odelegramId: "8238580044", status: "OPEN", messages: [{ from: "user", text: "Cần hỗ trợ kích hoạt", at: "2026-12-18T02:00:00Z" }], createdAt: new Date("2026-12-18T02:00:00Z") },
            ]),
        },
        auditLog: {
            findMany: async () => ([
                { id: "al1", adminId: "web-admin", action: "ADJUST_WALLET", target: "u_muhammad_1", details: JSON.stringify({ amount: 20000, note: "Thưởng top" }), createdAt: new Date("2026-12-18T01:00:00Z") },
            ]),
        },
    };

    // Resolve by telegramId directly as well as user.id
    const res = await buildUserDetailedLogs(mockPrisma, "8238580044", { includePm2: false });
    assert.ok(res);
    assert.equal(res.user.id, "u_muhammad_1");
    assert.equal(res.user.referrer.username, "alex_ref");
    assert.equal(res.user.invitedCount, 1);
    assert.equal(res.countsByCategory.order, 2);
    assert.equal(res.countsByCategory.wallet, 1);
    assert.equal(res.countsByCategory.apikey, 1);
    assert.equal(res.countsByCategory.giftcode, 1);
    assert.equal(res.countsByCategory.referral, 1);
    assert.equal(res.countsByCategory.flashsale, 1);
    assert.equal(res.countsByCategory.complaint, 1);
    assert.equal(res.countsByCategory.audit, 1);
    assert.equal(res.countsByCategory.bot, 2); // 1 recorded bot log + 1 USER_REGISTERED milestone

    // Secrets in order deliveryContent and issuedApiKey must be masked
    const serialized = JSON.stringify(res.events);
    assert.ok(!serialized.includes("1234567890abcdef"), "Secrets must not leak raw in logs response");

    // Level filter ERROR,WARN
    const onlyErrors = await buildUserDetailedLogs(mockPrisma, "u_muhammad_1", { level: "ERROR,WARN", includePm2: false });
    assert.equal(onlyErrors.total, 2); // 1 order HTTP 502 (ERROR) + 1 OPEN complaint (WARN)

    // Search filter
    const searchRes = await buildUserDetailedLogs(mockPrisma, "u_muhammad_1", { search: "WELCOME10K", includePm2: false });
    assert.equal(searchRes.total, 1);
    assert.equal(searchRes.events[0].category, "giftcode");
});

test("buildUserDetailedLogs clearly marks EXPIRED deposits as unapplied instead of showing credited balance transition", async () => {
    const mockPrisma = {
        user: {
            findUnique: async () => ({
                id: "u1",
                telegramId: "8995505965",
                username: "ndidikenneth",
                firstName: "Ndidi",
                createdAt: new Date("2026-09-27T01:41:24Z"),
            }),
        },
        wallet: {
            findUnique: async () => ({ id: "w1", odelegramId: "8995505965", balance: 6823 }),
        },
        walletTransaction: {
            findMany: async () => ([
                {
                    id: "tx_exp_1",
                    walletId: "w1",
                    type: "DEPOSIT",
                    status: "EXPIRED",
                    amount: 312492,
                    balanceBefore: 6823,
                    balanceAfter: 319315,
                    description: "Nạp 12.000000 USDT BEP20 (~312.492đ)",
                    createdAt: new Date("2026-12-23T09:23:47Z"),
                },
            ]),
        },
    };

    const res = await buildUserDetailedLogs(mockPrisma, "8995505965", { category: "wallet", includePm2: false });
    assert.equal(res.total, 1);
    assert.equal(res.events[0].details.balanceApplied, false);
    assert.match(res.events[0].title, /chưa cộng/);
    assert.match(res.events[0].summary, /Số dư giữ nguyên: 6\.823đ/);
    assert.doesNotMatch(res.events[0].summary, /6\.823đ → 319\.315đ/);
});
