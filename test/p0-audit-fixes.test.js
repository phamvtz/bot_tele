import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { confirmDepositByBankScan, TxType, TxStatus } from "../src/wallet.js";
import { processCryptoPayInvoicePaid } from "../src/payment/cryptopay.js";
import { calculateDiscount, validateCouponObject, normalizeCouponRecord } from "../src/coupon.js";
import { isHiddenSettingKey, isSecretSettingKey, maskSettingsForClient } from "../src/settings-mask.js";

test("P0.1: confirmDepositByBankScan claims PaymentEvent and blocks cross-use of an order bank transfer", async () => {
    const events = new Map();
    // Simulate a bank transfer already claimed by BANK_ORDER for order ord-1
    events.set("MB-TX-999888", {
        id: "evt-ord-1",
        eventKey: "MB-TX-999888",
        kind: "BANK_ORDER",
        targetId: "ord-1",
        status: "PROCESSED",
    });

    const wallet = { id: "w-1", odelegramId: "123456789", balance: 0 };
    const depositTx = {
        id: "65f0000000000000abcd1234",
        walletId: "w-1",
        type: TxType.DEPOSIT,
        amount: 50000,
        status: TxStatus.PENDING,
        wallet,
    };

    const mockDb = {
        order: {
            async findMany() {
                return [{ id: "ord-1", paymentRef: "MB-TX-999888", status: "DELIVERED" }];
            },
        },
        wallet: {
            async update({ data }) {
                wallet.balance += data.balance.increment;
                return { ...wallet };
            },
        },
        walletTransaction: {
            async findUnique({ where }) {
                return where.id === depositTx.id ? { ...depositTx, wallet: { ...wallet } } : null;
            },
            async findMany() { return []; },
            async updateMany({ where, data }) {
                if (where.id === depositTx.id && depositTx.status === where.status) {
                    Object.assign(depositTx, data);
                    return { count: 1 };
                }
                return { count: 0 };
            },
            async update({ where, data }) {
                if (where.id === depositTx.id) Object.assign(depositTx, data);
                return { ...depositTx };
            },
        },
        paymentEvent: {
            async create({ data }) {
                if (events.has(data.eventKey)) {
                    const err = new Error("duplicate key");
                    err.code = "P2002";
                    throw err;
                }
                const row = { id: `evt-${events.size + 1}`, ...data };
                events.set(data.eventKey, row);
                return row;
            },
            async findUnique({ where }) {
                return events.get(where.eventKey) || null;
            },
            async update({ where, data }) {
                const row = events.get(where.eventKey);
                if (row) Object.assign(row, data);
                return row;
            },
            async delete({ where }) {
                for (const [k, v] of events) {
                    if (v.id === where.id) events.delete(k);
                }
            },
        },
    };

    const fakeHistory = async () => [{
        transactionId: "MB-TX-999888",
        amount: 50000,
        content: "SHOP12345678 NAP123456789ABCD1234",
    }];

    const blocked = await confirmDepositByBankScan(depositTx.id, "123456789", mockDb, fakeHistory);
    assert.equal(blocked.success, false, "Must reject bank transfer already used for an order");
    assert.equal(wallet.balance, 0, "Must not credit wallet on double-spend attempt");

    // Also reject EXPIRED deposits before even scanning bank history
    depositTx.status = TxStatus.EXPIRED;
    let historyCalled = false;
    const expiredRes = await confirmDepositByBankScan(depositTx.id, "123456789", mockDb, async () => {
        historyCalled = true;
        return [];
    });
    assert.equal(expiredRes.success, false);
    assert.equal(historyCalled, false, "Must not fetch bank history for EXPIRED deposit");
});

test("P0.7: processCryptoPayInvoicePaid recovers from mid-flight CLAIMED PaymentEvent when order is still PENDING", async () => {
    let delivered = 0;
    const orderRow = {
        id: "ord-recover-1",
        odelegramId: "777",
        chatId: "777",
        status: "PENDING",
        paymentRef: "CRYPTOPAY:INVOICE:555001",
        cryptoToken: "USDT",
        cryptoAmount: 2.5,
        product: { name: "Recover Product" },
    };
    const events = new Map([
        ["CRYPTOPAY:INVOICE:555001", {
            id: "evt-claimed-1",
            eventKey: "CRYPTOPAY:INVOICE:555001",
            kind: "CRYPTOPAY_ORDER",
            targetId: "ord-recover-1",
            status: "CLAIMED",
        }],
    ]);

    const mockDb = {
        order: {
            async findUnique() { return { ...orderRow }; },
            async findMany() { return [{ ...orderRow }]; },
            async updateMany({ where, data }) {
                if (orderRow.id === where.id && orderRow.status === where.status) {
                    Object.assign(orderRow, data);
                    return { count: 1 };
                }
                return { count: 0 };
            },
        },
        walletTransaction: { async findMany() { return []; } },
        paymentEvent: {
            async create() {
                const err = new Error("Unique constraint failed");
                err.code = "P2002";
                throw err;
            },
            async findUnique({ where }) { return events.get(where.eventKey) || null; },
            async update({ where, data }) {
                const row = events.get(where.eventKey);
                if (row) Object.assign(row, data);
                return row;
            },
            async delete({ where }) {
                for (const [k, v] of events) {
                    if (v.id === where.id) events.delete(k);
                }
            },
        },
    };

    const res = await processCryptoPayInvoicePaid({
        invoice: {
            invoice_id: 555001,
            status: "paid",
            amount: "2.5",
            asset: "USDT",
            payload: "order:ord-recover-1",
        },
        prisma: mockDb,
        deliverOrderFn: async () => {
            delivered += 1;
            return { success: true };
        },
    });

    assert.equal(res.success, true);
    assert.equal(delivered, 1, "Stranded CLAIMED order must be settled and delivered on retry");
    assert.equal(orderRow.status, "PAID");
    assert.equal(events.get("CRYPTOPAY:INVOICE:555001").status, "PROCESSED");
});

test("P0.8 & P1.8: Coupon normalizes discountValue/discount without NaN and enforces personal REF49 owner", async () => {
    const webAdminCoupon = {
        id: "cp-1",
        code: "WEB10",
        discountType: "PERCENT",
        discountValue: 15,
        isActive: true,
        vipOnly: false,
    };
    assert.equal(calculateDiscount(webAdminCoupon, 100000), 15000);
    const norm = normalizeCouponRecord(webAdminCoupon);
    assert.equal(norm.discount, 15);
    assert.equal(norm.discountValue, 15);

    const brokenCoupon = { id: "cp-2", code: "BROKEN", discountType: "FIXED", isActive: true };
    assert.equal(calculateDiscount(brokenCoupon, 50000), 0);
    assert.equal(Number.isNaN(calculateDiscount(brokenCoupon, 50000)), false);

    // Personal milestone coupon REF49-<telegramId> cannot be used by a different user
    const personalCoupon = {
        id: "cp-ref",
        code: "REF49-888999000",
        discountType: "FIXED",
        discount: 49000,
        isActive: true,
    };
    const thiefCheck = await validateCouponObject(personalCoupon, 100000, "111222333");
    assert.equal(thiefCheck.valid, false);
    const anonCheck = await validateCouponObject(personalCoupon, 100000, null);
    assert.equal(anonCheck.valid, false);
    const ownerCheck = await validateCouponObject(personalCoupon, 100000, "888999000");
    assert.equal(ownerCheck.valid, true);
});

test("P0.9: settings-mask hides seller_api_keys and catches plural _API_KEYS secrets", () => {
    assert.equal(isHiddenSettingKey("seller_api_keys"), true);
    assert.equal(isSecretSettingKey("CUSTOM_PARTNER_API_KEYS"), true);

    const masked = maskSettingsForClient({
        SHOP_NAME: "Demo",
        seller_api_keys: '[{"id":"1","key":"sk_live_secret_123456"}]',
        api_providers: '[{"apiKey":"secret"}]',
    });
    assert.equal("seller_api_keys" in masked, false);
    assert.equal("api_providers" in masked, false);
    assert.equal(masked.SHOP_NAME, "Demo");
});

test("P0.2, P0.3, P0.4, P0.5, P0.7, P0.9: route & UI contracts enforce payment proof, safe refunds, and SellerManagerPanel variable binding", () => {
    const apiRoutesSrc = readFileSync(new URL("../src/api-routes.js", import.meta.url), "utf8");
    assert.ok(apiRoutesSrc.includes("hasPaymentProof"), "Manual refund must verify payment proof on CANCELED orders");
    assert.ok(apiRoutesSrc.includes("RETRY_KEY_DELIVERY_RESEND"), "Key order retry must resend stored deliveryContent without re-minting");
    assert.ok(apiRoutesSrc.includes("if (isHiddenSettingKey(k)) continue;"), "PUT /settings must block hidden setting overwrites");

    const userApiSrc = readFileSync(new URL("../src/user-api.js", import.meta.url), "utf8");
    assert.ok(userApiSrc.includes("MIN_KEY_TPM") && userApiSrc.includes("import {") && userApiSrc.includes("isSafeApiKeyCreateFailure"));
    assert.ok(userApiSrc.includes("walletDebited && !providerTouched"), "user-api outer catch must only refund pre-provider wallet debits");

    const tmaApiSrc = readFileSync(new URL("../src/tma-api.js", import.meta.url), "utf8");
    assert.ok(!tmaApiSrc.includes("processCryptoPayInvoicePaid(inv,"), "tma-api must pass object argument { invoice: inv, prisma, ... }");
    assert.ok(tmaApiSrc.includes("walletDebited && !deliveryEntered"), "tma-api apikey checkout must not refund after deliverOrderFn entered");

    const sellerPanelSrc = readFileSync(new URL("../miniapp/src/components/SellerManagerPanel.jsx", import.meta.url), "utf8");
    assert.ok(!sellerPanelSrc.includes("meInfo"), "SellerManagerPanel must not reference undeclared meInfo");
});
