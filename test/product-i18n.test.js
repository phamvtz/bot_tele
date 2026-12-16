import test, { mock } from "node:test";
import assert from "node:assert/strict";

const url = (p) => new URL(p, import.meta.url).href;

const settingsState = {
    rows: [],
};

mock.module(url("../src/lib/prisma.js"), {
    exports: {
        default: {
            setting: {
                async findMany({ where } = {}) {
                    const want = where?.key?.in;
                    if (!want) return settingsState.rows;
                    return settingsState.rows.filter((r) => want.includes(r.key));
                },
                async findUnique({ where } = {}) {
                    return settingsState.rows.find((r) => r.key === where?.key) || null;
                },
                async upsert({ where, update, create } = {}) {
                    const idx = settingsState.rows.findIndex((r) => r.key === where?.key);
                    if (idx >= 0) {
                        settingsState.rows[idx] = { ...settingsState.rows[idx], ...update };
                        return settingsState.rows[idx];
                    }
                    const created = { ...(create || {}), key: where?.key || create?.key };
                    settingsState.rows.push(created);
                    return created;
                },
            },
        },
    },
});

const {
    PRODUCT_TRANSLATIONS_SETTING_KEY,
    normalizeLangCode,
    normalizeProductTranslationEntry,
    normalizeProductTranslationsMap,
    getProductTranslations,
    getProductTranslationsSync,
    setProductTranslation,
    setProductTranslationsBatch,
    deleteProductTranslation,
    invalidateProductTranslationsCache,
    resolveProductCopy,
    localizeProduct,
    translateProductCopy,
} = await import("../src/product-i18n.js");

const {
    productDetailMessage,
    contactProductMessage,
    checkoutMessage,
    orderSuccessMessage,
    orderDetailMessage,
} = await import("../src/bot-ui/messages.js");

const { compactProductLabel } = await import("../src/bot-ui/keyboards.js");

function resetState() {
    settingsState.rows = [];
    invalidateProductTranslationsCache();
}

test("normalizeProductTranslationEntry trims fields and drops blank entries", () => {
    const clean = normalizeProductTranslationEntry({
        en: { name: "  ChatGPT Plus ", description: "", note: "  1 month warranty  " },
        zh: { name: "   ", description: "  共享账号  " },
        fr: { description: "ignored" },
    });

    assert.deepEqual(clean, {
        en: { name: "ChatGPT Plus", note: "1 month warranty" },
        zh: { description: "共享账号" },
    });
    assert.deepEqual(normalizeProductTranslationEntry({ en: { name: "  " } }), {});
    assert.equal(normalizeLangCode("zh-CN"), "zh");
    assert.equal(normalizeLangCode("en_US"), "en");
    assert.equal(normalizeLangCode("vi"), "vi");
});

test("setProductTranslation persists to Setting and updates sync cache", async () => {
    resetState();

    await setProductTranslation("prod-1", {
        en: { description: "Fast GPT access", note: "24h support" },
        zh: { name: "GPT 会员", description: "高速稳定", note: "质保30天" },
    });

    const row = settingsState.rows.find((r) => r.key === PRODUCT_TRANSLATIONS_SETTING_KEY);
    assert.ok(row, "should persist product_translations setting row");
    const parsed = JSON.parse(row.value);
    assert.equal(parsed["prod-1"].en.description, "Fast GPT access");
    assert.equal(parsed["prod-1"].zh.name, "GPT 会员");

    assert.equal(getProductTranslationsSync()["prod-1"].zh.note, "质保30天");

    // Reload from DB after clearing RAM cache
    invalidateProductTranslationsCache();
    const reloaded = await getProductTranslations();
    assert.equal(reloaded["prod-1"].en.note, "24h support");

    // Clearing all fields deletes entry
    await setProductTranslation("prod-1", {});
    assert.equal(getProductTranslationsSync()["prod-1"], undefined);

    await setProductTranslation("prod-2", { en: { name: "Keep then delete" } });
    await deleteProductTranslation("prod-2");
    assert.equal(getProductTranslationsSync()["prod-2"], undefined);
});

test("resolveProductCopy and localizeProduct fall back per field to Vietnamese base", async () => {
    resetState();
    await setProductTranslation("p1", {
        en: { description: "English desc only" },
        zh: { name: "中文名称", description: "中文描述", note: "中文质保" },
    });

    const base = {
        id: "p1",
        name: "Tài khoản Pro",
        description: "Mô tả tiếng Việt",
        note: "Bảo hành 7 ngày",
    };

    assert.deepEqual(resolveProductCopy(base, "vi"), {
        name: "Tài khoản Pro",
        description: "Mô tả tiếng Việt",
        note: "Bảo hành 7 ngày",
    });

    // En overrides only description -> keeps Vietnamese name & note
    assert.deepEqual(resolveProductCopy(base, "en"), {
        name: "Tài khoản Pro",
        description: "English desc only",
        note: "Bảo hành 7 ngày",
    });

    const zhProduct = localizeProduct(base, "zh");
    assert.equal(zhProduct.name, "中文名称");
    assert.equal(zhProduct.description, "中文描述");
    assert.equal(zhProduct.note, "中文质保");

    // Inline product.translations also resolves without DB cache
    invalidateProductTranslationsCache();
    const inlineCopy = resolveProductCopy(
        {
            id: "p-inline",
            name: "Gốc",
            description: "Mô tả gốc",
            note: "Lưu ý gốc",
            translations: { en: { name: "Inline EN" } },
        },
        "en"
    );
    assert.equal(inlineCopy.name, "Inline EN");
    assert.equal(inlineCopy.description, "Mô tả gốc");
});

test("translateProductCopy skips empty fields and handles en + zh targets", async () => {
    const requestedUrls = [];
    const fakeFetch = async (targetUrl, init = {}) => {
        requestedUrls.push(targetUrl);
        const parsed = new URL(targetUrl);
        const bodyParams = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const tl = parsed.searchParams.get("tl") || bodyParams.get("tl");
        const q = bodyParams.get("q") ?? parsed.searchParams.get("q");
        return {
            ok: true,
            async json() {
                return [[[`[${tl}] ${q}`, q]]];
            },
        };
    };

    const result = await translateProductCopy({
        name: "Gói VIP",
        description: "Dùng ổn định",
        note: "",
        fetchImpl: fakeFetch,
    });

    assert.equal(requestedUrls.length, 4); // 2 non-empty fields * 2 languages
    assert.deepEqual(result, {
        en: { name: "[en] Gói VIP", description: "[en] Dùng ổn định" },
        zh: { name: "[zh-CN] Gói VIP", description: "[zh-CN] Dùng ổn định" },
    });
});

test("translateProductCopy falls back to secondary providers when primary returns HTTP 429", async () => {
    let calls = 0;
    const fakeFetch = async (targetUrl, init = {}) => {
        calls += 1;
        if (targetUrl.includes("translate.googleapis.com")) {
            return { ok: false, status: 429 };
        }
        const bodyParams = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const tl = bodyParams.get("tl") || new URL(targetUrl).searchParams.get("tl");
        const q = bodyParams.get("q");
        return {
            ok: true,
            async json() {
                return { sentences: [{ trans: `[fallback:${tl}] ${q}` }] };
            },
        };
    };

    const result = await translateProductCopy({
        name: "Hàng live trâu",
        description: "",
        note: "",
        fetchImpl: fakeFetch,
    });

    assert.equal(calls, 4); // 2 langs * (1 failed primary + 1 successful fallback)
    assert.deepEqual(result, {
        en: { name: "[fallback:en] Hàng live trâu" },
        zh: { name: "[fallback:zh-CN] Hàng live trâu" },
    });
});

test("setProductTranslationsBatch atomically merges and removes multiple product entries", async () => {
    resetState();
    await setProductTranslation("p1", { en: { name: "One" } });
    await setProductTranslationsBatch({
        p1: null,
        p2: { en: { name: "Two" }, zh: { name: "二" } },
        p3: { en: { description: "Three desc" } },
    });
    const all = await getProductTranslations({ force: true });
    assert.equal(all.p1, undefined);
    assert.deepEqual(all.p2, { en: { name: "Two" }, zh: { name: "二" } });
    assert.deepEqual(all.p3, { en: { description: "Three desc" } });
});

test("bot UI messages and keyboard labels render localized product copy in vi/en/zh", async () => {
    resetState();
    await setProductTranslation("p-bot", {
        en: { name: "GPT Team Account", description: "Instant auto delivery", note: "No password change" },
        zh: { name: "GPT 团队账号", description: "自动发货 秒到账", note: "请勿修改密码" },
    });

    const product = {
        id: "p-bot",
        name: "Tài khoản GPT Team",
        description: "Giao tự động ngay",
        note: "Không đổi mật khẩu",
        price: 50000,
        currency: "VND",
        deliveryMode: "STOCK_LINES",
    };

    const enDetail = productDetailMessage({ product, stockCount: 5, soldCount: 12, lang: "en" });
    assert.match(enDetail, /GPT Team Account/);
    assert.match(enDetail, /Instant auto delivery/);
    assert.match(enDetail, /No password change/);

    const zhDetail = productDetailMessage({ product, stockCount: 5, soldCount: 12, lang: "zh" });
    assert.match(zhDetail, /GPT 团队账号/);
    assert.match(zhDetail, /自动发货 秒到账/);
    assert.match(zhDetail, /请勿修改密码/);

    const zhContact = contactProductMessage({ product, adminUsername: "shopadmin", lang: "zh" });
    assert.match(zhContact, /GPT 团队账号/);
    assert.match(zhContact, /自动发货 秒到账/);

    const enLabel = compactProductLabel(product, { stockById: new Map([["p-bot", 3]]), lang: "en" });
    assert.match(enLabel, /\[3\] GPT TEAM ACCOUNT/);

    const zhCheckout = checkoutMessage({
        orderData: {
            productId: "p-bot",
            productName: product.name,
            quantity: 5,
            amount: 250000,
            finalAmount: 225000,
            quantityDiscount: 25000,
            quantityDiscountPercent: 10,
            currency: "VND",
        },
        balance: 300000,
        lang: "zh",
    });
    assert.match(zhCheckout, /GPT 团队账号/);
    assert.match(zhCheckout, /批量折扣/);

    const enSuccess = orderSuccessMessage({
        order: { id: "ord12345678", status: "PAID" },
        orderData: {
            productId: "p-bot",
            productName: product.name,
            finalAmount: 50000,
            currency: "VND",
            lang: "en",
        },
        balance: 10000,
        method: "wallet",
    });
    assert.match(enSuccess, /ORDER PLACED SUCCESSFULLY/);
    assert.match(enSuccess, /GPT Team Account/);

    const zhOrderDetail = orderDetailMessage({
        id: "ord12345678",
        status: "DELIVERED",
        product,
        quantity: 1,
        finalAmount: 50000,
        currency: "VND",
        paymentMethod: "wallet",
        createdAt: new Date("2026-12-11T00:00:00Z"),
        deliveryContent: "订单: 12345678\n\n── 账号列表 ──\nuser|pass",
    }, { lang: "zh" });
    assert.match(zhOrderDetail, /GPT 团队账号/);
    assert.match(zhOrderDetail, /<code>#?user\|pass|user\|pass/);

    const normalizedMap = normalizeProductTranslationsMap(JSON.stringify({ "p1": { en: { name: "Test" } } }));
    assert.equal(normalizedMap.p1.en.name, "Test");
});
