import prisma from "./lib/prisma.js";
import { creditWallet, TxType } from "./wallet.js";
import { createApiKey, getProfileConfig, getSourceProfileId } from "./gpt2api.js";
import { KEY_SOURCES } from "./apikey-profiles.js";
import { saveIssuedKey, KeySource } from "./apikey-store.js";
import { buildFreeQuotaTable, rollFreeQuota, FREE_MIN_M, FREE_MAX_M } from "./apikey-pricing.js";
// Bản DÙNG CHUNG, không phải hàm cục bộ: bản inline cũ ở đây thiếu `P2002` và
// `unique constraint failed`, nên trên PostgreSQL một lần đổi giftcode trùng sẽ không
// bị phát hiện — hai redemption cùng insert được là khách nhận quà hai lần.
import { isDuplicateKeyError } from "./lib/duplicate-key.js";

/**
 * Giftcode Module — mã quà tặng, hai loại phần thưởng:
 *
 *   rewardType = "WALLET"  → cộng tiền vào ví (mặc định)
 *   rewardType = "APIKEY"  → cấp một API key sk-* miễn phí; quota random có
 *                            trọng số (số càng lớn càng hiếm — xem apikey-pricing.js)
 *
 * Khác Coupon: coupon giảm giá cho MỘT đơn hàng, giftcode cho tiền/hàng thật.
 *
 * Chống dùng lại / double-submit (áp dụng cho CẢ HAI loại):
 *   - Mỗi lần đổi tạo 1 doc `giftCodeRedemption` với `redeemKey` UNIQUE
 *     (`{giftCodeId}:{telegramId}:{lần thứ n}`) → 2 request song song thì chỉ 1 doc
 *     insert được, doc kia lỗi E11000 và bị từ chối.
 *   - Suất dùng toàn cục claim bằng updateMany có điều kiện `usedCount < maxUses`
 *     (atomic trong Mongo) — giống applyCoupon, không lost-update.
 *   - Phát thưởng XONG mới đánh redemption SUCCESS; phát thưởng fail thì rollback
 *     cả usedCount và redemption để mã không bị "cháy" oan.
 */

const CODE_RE = /^[A-Z0-9_-]{3,32}$/;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // bỏ I,O,0,1 cho dễ đọc

export const GiftRewardType = {
    WALLET: "WALLET",
    APIKEY: "APIKEY",
};

export const GiftCodeError = {
    INVALID: "INVALID",
    INACTIVE: "INACTIVE",
    EXPIRED: "EXPIRED",
    USED_UP: "USED_UP",
    ALREADY_USED: "ALREADY_USED",
    VIP_REQUIRED: "VIP_REQUIRED",
    CREDIT_FAILED: "CREDIT_FAILED",
    KEY_FAILED: "KEY_FAILED",
};

export function normalizeGiftCode(input) {
    return String(input || "").trim().toUpperCase().replace(/\s+/g, "");
}

export function generateGiftCode(prefix = "GIFT", length = 8) {
    let body = "";
    for (let i = 0; i < length; i++) {
        body += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
    return normalizeGiftCode(`${prefix}${body}`).slice(0, 32);
}

/**
 * Đổi giftcode → cộng ví hoặc cấp API key tuỳ `rewardType` của mã.
 * @param {string} telegramId ID Telegram hoặc định danh nhận quà
 * @param {string} rawCode Mã quà tặng
 * @param {object} [options] Tuỳ chọn nâng cao (cấp qua Seller API...)
 * @returns { success, rewardType, amount?, newBalance?, key?, quotaTokens?, rpm?, error? }
 */
export async function redeemGiftCode(telegramId, rawCode, options = {}) {
    const code = normalizeGiftCode(rawCode);
    if (!CODE_RE.test(code)) return { success: false, error: GiftCodeError.INVALID };

    const tgId = String(telegramId);
    const gift = await prisma.giftCode.findUnique({ where: { code } });

    if (!gift) return { success: false, error: GiftCodeError.INVALID };
    if (!gift.isActive) return { success: false, error: GiftCodeError.INACTIVE };
    if (gift.expiresAt && new Date(gift.expiresAt) < new Date()) {
        return { success: false, error: GiftCodeError.EXPIRED };
    }
    if (gift.maxUses && gift.usedCount >= gift.maxUses) {
        return { success: false, error: GiftCodeError.USED_UP };
    }

    const rewardType = gift.rewardType === GiftRewardType.APIKEY
        ? GiftRewardType.APIKEY
        : GiftRewardType.WALLET;
    // Mã ví phải có số tiền; mã API key thì amount không dùng (quota random).
    if (rewardType === GiftRewardType.WALLET && !(gift.amount > 0)) {
        return { success: false, error: GiftCodeError.INVALID };
    }

    if (gift.vipOnly > 0) {
        const user = await prisma.user.findUnique({
            where: { telegramId: tgId },
            select: { vipLevel: true },
        });
        if (!user || (user.vipLevel ?? 0) < gift.vipOnly) {
            return { success: false, error: GiftCodeError.VIP_REQUIRED, vipLevel: gift.vipOnly };
        }
    }

    const perUserLimit = Math.max(1, gift.perUserLimit || 1);
    const usedByUser = await prisma.giftCodeRedemption.count({
        where: { giftCodeId: gift.id, telegramId: tgId },
    });
    if (usedByUser >= perUserLimit) {
        return { success: false, error: GiftCodeError.ALREADY_USED, perUserLimit };
    }

    // 1. Claim suất của user — thử lần lượt các slot 1..perUserLimit trên unique index redeemKey.
    //    Vừa đảm bảo trần perUserLimit tuyệt đối khi bấm đúp song song, vừa không bị kẹt lỗ hổng
    //    slot nếu lượt 1 từng rollback sau khi lượt 2 đã thành công.
    let redemption = null;
    const startSlot = Math.min(Math.max(1, usedByUser + 1), perUserLimit);
    const slotOrder = [];
    const seenSlots = new Set();
    const pushSlot = (s) => {
        if (s >= 1 && s <= perUserLimit && !seenSlots.has(s) && slotOrder.length < 60) {
            seenSlots.add(s);
            slotOrder.push(s);
        }
    };
    pushSlot(startSlot);
    for (let s = startSlot + 1; s <= Math.min(perUserLimit, startSlot + 30); s++) pushSlot(s);
    for (let s = 1; s <= Math.min(perUserLimit, 30); s++) pushSlot(s);
    for (const slot of slotOrder) {
        try {
            redemption = await prisma.giftCodeRedemption.create({
                data: {
                    giftCodeId: gift.id,
                    telegramId: tgId,
                    redeemKey: `${gift.id}:${tgId}:${slot}`,
                    amount: rewardType === GiftRewardType.WALLET ? gift.amount : 0,
                    rewardType,
                    status: "PENDING",
                },
            });
            break;
        } catch (err) {
            if (isDuplicateKeyError(err)) continue;
            throw err;
        }
    }
    if (!redemption) {
        return { success: false, error: GiftCodeError.ALREADY_USED, perUserLimit };
    }

    // 2. Claim suất toàn cục (atomic). maxUses null = không giới hạn.
    const claim = await prisma.giftCode.updateMany({
        where: gift.maxUses ? { id: gift.id, usedCount: { lt: gift.maxUses } } : { id: gift.id },
        data: { usedCount: { increment: 1 } },
    });
    if (!claim.count) {
        await rollbackRedemption(redemption.id, null, code);
        return { success: false, error: GiftCodeError.USED_UP };
    }

    // 3. Phát thưởng
    if (rewardType === GiftRewardType.APIKEY) {
        return grantApiKeyReward({ gift, code, telegramId, redemption, options });
    }

    const credit = await creditWallet(telegramId, gift.amount, {
        type: TxType.GIFTCODE,
        description: `Giftcode ${code}`,
    });

    if (!credit.success) {
        await rollbackRedemption(redemption.id, gift.id, code);
        return { success: false, error: GiftCodeError.CREDIT_FAILED, detail: credit.error };
    }

    await prisma.giftCodeRedemption.update({
        where: { id: redemption.id },
        data: { status: "SUCCESS", transactionId: credit.transaction?.id || null },
    }).catch(() => {});

    return {
        success: true,
        rewardType: GiftRewardType.WALLET,
        code,
        amount: gift.amount,
        newBalance: credit.newBalance,
        note: gift.note || null,
    };
}

/**
 * Rollback khi phát thưởng thất bại.
 *
 * Thứ tự: xoá redemption TRƯỚC (mở lại suất cho user retry), rồi mới nhả suất
 * toàn cục. Nếu bước sau fail thì mã chỉ bị tính thừa 1 lượt — đỡ hơn là user bị
 * chặn vĩnh viễn vì redemption còn treo. giftId = null nghĩa là chưa claim suất
 * toàn cục nên không cần nhả.
 */
async function rollbackRedemption(redemptionId, giftId, code) {
    await prisma.giftCodeRedemption.delete({ where: { id: redemptionId } })
        .catch((e) => console.error(`[giftcode] rollback redemption ${redemptionId} thất bại:`, e.message));
    if (!giftId) return;
    await prisma.giftCode.updateMany({
        where: { id: giftId },
        data: { usedCount: { increment: -1 } },
    }).catch((e) => console.error(`[giftcode] rollback usedCount ${code} thất bại:`, e.message));
}

/**
 * Cấp API key miễn phí. Quota random có trọng số trong miền của mã
 * (mặc định 3M–20M, số càng lớn càng hiếm).
 */
async function grantApiKeyReward({ gift, code, telegramId, redemption, options = {} }) {
    // Server riêng cho key giftcode (admin chọn ở tab Kết nối). null = server đầu
    // tiên đang bật, đúng như trước khi có tuỳ chọn này.
    const profileId = await getSourceProfileId(KEY_SOURCES.GIFTCODE).catch(() => null);
    // cfg phải là cấu hình của ĐÚNG server đó, không phải cấu hình phẳng của shop:
    // cả mục đích của việc tách nguồn là để server "Miễn phí" đặt được miền quota
    // hẹp + RPM thấp riêng cho key tặng. Đọc cfg của shop thì trỏ server chỉ đổi
    // được nhóm model, còn quota vẫn random theo miền của hàng bán.
    const cfg = await getProfileConfig(profileId).catch(() => null);
    // Mã không tự đặt miền → theo mặc định cấu hình trong web admin (GPT2API_FREE_*),
    // cuối cùng mới về hằng số. Áp dụng cho cả mã cũ chưa "đóng băng" miền.
    const minM = gift.quotaMinM > 0 ? gift.quotaMinM : (cfg?.freeMinM ?? FREE_MIN_M);
    const maxM = gift.quotaMaxM > 0 ? gift.quotaMaxM : (cfg?.freeMaxM ?? FREE_MAX_M);
    const alpha = gift.quotaAlpha > 0 ? gift.quotaAlpha : (cfg?.freeAlpha || undefined);
    const table = buildFreeQuotaTable({ minM, maxM, alpha });
    const quotaTokens = rollFreeQuota(Math.random(), table);
    const rpm = gift.keyRpm > 0 ? gift.keyRpm : (cfg?.rpm ?? 100);
    // Mã không đặt số ngày → theo cấu hình server. 0 = không hết hạn theo thời gian.
    const validDays = gift.keyValidDays > 0 ? gift.keyValidDays : Number(cfg?.validDays ?? 0);

    const nameSuffix = options.sellerKeyId ? `seller-${String(options.sellerKeyId).slice(-6)}` : String(telegramId).slice(-6);
    const created = await createApiKey({
        quotaTokens,
        name: `gift-${code}-${nameSuffix}`,
        rpm,
        validDays: validDays > 0 ? validDays : 0,
        // Models của ĐÚNG server đó (chỉ có tác dụng khi allowedModelsMode=restrict).
        // Không truyền thì createApiKey tự lấy cfg của profile — cùng giá trị —
        // nhưng truyền thẳng để danh sách gửi provider khớp danh sách báo cho khách.
        models: cfg?.models,
        profileId,
        // Server dành riêng cho key tặng thường bị TẮT BÁN để khách không thấy nó
        // trong menu mua. Không có cờ này thì chính nó lại bị từ chối khi cấp key.
        //
        // CHỈ bật khi admin CỐ Ý trỏ giftcode vào một server. Bật vô điều kiện là
        // xoá luôn tác dụng của công tắc "ngừng bán" với key tặng: admin tắt hết
        // server vì upstream hỏng mà quên tắt công tắc shop thì mã vẫn bị đốt để
        // cấp key trên một server đang tắt, thay vì rollback cho khách đổi lại sau.
        allowDisabledProfile: profileId !== null,
    });

    if (!created.ok) {
        // Chưa cấp được key → nhả cả suất user và suất toàn cục để khách đổi lại
        // được khi provider hồi phục. Mã KHÔNG bị cháy.
        await rollbackRedemption(redemption.id, gift.id, code);
        return {
            success: false,
            error: GiftCodeError.KEY_FAILED,
            detail: created.message,
            code: created.code,
        };
    }

    // Key đã tạo bên GPT2API — từ đây trở đi KHÔNG rollback nữa: nhả suất mà key
    // vẫn tồn tại là cho khách đổi thêm lần nữa và lấy thêm key miễn phí.
    // expiresAt: provider trả về thì tin nó, không thì suy ra từ số ngày, để /mykey
    // hiện đúng ngày hết hạn (null = chỉ hết khi cạn quota).
    const expiresRaw = created.expiresAt
        || (validDays > 0 ? new Date(Date.now() + validDays * 86_400_000) : null);
    const expiresIso = (() => {
        if (!expiresRaw) return null;
        const d = new Date(expiresRaw);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
    })();

    let issuedKeySyncError = null;
    const saved = await saveIssuedKey({
        telegramId,
        key: created.key,
        quotaTokens,
        rpm,
        source: options.source || KeySource.GIFTCODE,
        giftCodeId: gift.id,
        externalId: created.id,
        expiresAt: expiresIso,
        models: cfg?.models || [],
        // Khách không chọn server — server là cái admin trỏ cho nguồn giftcode
        // (bỏ trống thì createApiKey lấy server đầu tiên đang bật). Ghi lại cái nó
        // ĐÃ dùng để /mykey và tab "Key đã cấp" không bỏ trống cột Server.
        profileId: created.profileId ?? null,
        profileName: created.profileName || "",
        sellerKeyId: options.sellerKeyId || null,
        sellerKeyName: options.sellerKeyName || null,
    }).catch((e) => {
        issuedKeySyncError = e;
        console.error(`[giftcode] lưu key đã cấp thất bại (key vẫn hợp lệ):`, e.message);
        return null;
    });

    await prisma.giftCodeRedemption.update({
        where: { id: redemption.id },
        data: {
            status: "SUCCESS",
            issuedKeyId: saved?.id || null,
            quotaTokens,
            issuedKeySyncError: issuedKeySyncError ? String(issuedKeySyncError.message || issuedKeySyncError).slice(0, 500) : null,
            issuedKeyPayload: issuedKeySyncError ? JSON.stringify({
                telegramId, key: created.key, quotaTokens, rpm, externalId: created.id,
                expiresAt: expiresIso, models: cfg?.models || [],
                profileId: created.profileId ?? null, profileName: created.profileName || "",
            }) : null,
        },
    }).catch(() => {});

    return {
        success: true,
        rewardType: GiftRewardType.APIKEY,
        id: saved?.id || null,
        code,
        key: created.key,
        quotaTokens,
        rpm,
        expiresAt: expiresIso,
        profileId: created.profileId ?? cfg?.profileId ?? null,
        profileName: created.profileName || cfg?.profileName || "",
        models: cfg?.models || [],
        endpoint: cfg?.endpoint || "",
        docUrl: cfg?.docUrl || "",
        note: gift.note || null,
    };
}

export async function createGiftCode(data) {
    const code = data.code ? normalizeGiftCode(data.code) : generateGiftCode(data.prefix || "GIFT");
    if (!CODE_RE.test(code)) {
        throw new Error("Mã không hợp lệ (3-32 ký tự A-Z, 0-9, gạch ngang/gạch dưới)");
    }

    const rewardType = String(data.rewardType || GiftRewardType.WALLET).toUpperCase() === GiftRewardType.APIKEY
        ? GiftRewardType.APIKEY
        : GiftRewardType.WALLET;

    let amount = 0;
    if (rewardType === GiftRewardType.WALLET) {
        amount = Number(data.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
            throw new Error("Số tiền phải là số dương");
        }
        amount = Math.floor(amount);
    }

    // Miền quota cho mã API key. Kiểm ngay lúc tạo — sai ở đây thì mọi lần đổi
    // sau đều rơi vào bảng trọng số rỗng. Bỏ trống → mặc định cấu hình trong web
    // admin (GPT2API_FREE_MIN_M/MAX_M), "đóng băng" vào mã ngay lúc tạo.
    let defMinM = FREE_MIN_M;
    let defMaxM = FREE_MAX_M;
    if (rewardType === GiftRewardType.APIKEY) {
        // Miền của ĐÚNG server sẽ cấp key giftcode — cùng nguồn với grantApiKeyReward,
        // nếu không thì mã tạo lúc để trống bị đóng băng theo miền của hàng bán.
        const pid = await getSourceProfileId(KEY_SOURCES.GIFTCODE).catch(() => null);
        const cfg = await getProfileConfig(pid).catch(() => null);
        if (cfg?.freeMinM > 0) defMinM = cfg.freeMinM;
        if (cfg?.freeMaxM > 0) defMaxM = cfg.freeMaxM;
    }
    const quotaMinM = rewardType === GiftRewardType.APIKEY
        ? toBoundedInt(data.quotaMinM, defMinM, 1, 100_000)
        : 0;
    const quotaMaxM = rewardType === GiftRewardType.APIKEY
        ? toBoundedInt(data.quotaMaxM, defMaxM, 1, 100_000)
        : 0;
    if (rewardType === GiftRewardType.APIKEY && quotaMaxM < quotaMinM) {
        throw new Error(`Quota tối đa (${quotaMaxM}M) phải >= quota tối thiểu (${quotaMinM}M)`);
    }

    const existing = await prisma.giftCode.findUnique({ where: { code } });
    if (existing) throw new Error(`Mã ${code} đã tồn tại`);

    return prisma.giftCode.create({
        data: {
            code,
            rewardType,
            amount,
            quotaMinM,
            quotaMaxM,
            quotaAlpha: rewardType === GiftRewardType.APIKEY ? toPositiveFloat(data.quotaAlpha, 0) : 0,
            keyRpm: rewardType === GiftRewardType.APIKEY ? toBoundedInt(data.keyRpm, 0, 0, 100_000) : 0,
            keyValidDays: rewardType === GiftRewardType.APIKEY ? toBoundedInt(data.keyValidDays, 0, 0, 3650) : 0,
            maxUses: data.maxUses ? Number(data.maxUses) : null,
            perUserLimit: data.perUserLimit ? Number(data.perUserLimit) : 1,
            vipOnly: data.vipOnly ? Number(data.vipOnly) : 0,
            expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
            note: data.note || null,
            createdBy: data.createdBy ? String(data.createdBy) : null,
            isActive: true,
        },
    });
}

/**
 * Sửa mã đã tạo — CHỈ các trường cấu hình. KHÔNG đụng `code`, `rewardType`,
 * `usedCount`, cũng không thu hồi key đã cấp. Thay đổi chỉ áp dụng cho các lần
 * ĐỔI MÃ SAU này (đúng nhu cầu: nâng miền quota cho mã đang phát mà không phải
 * xoá tạo lại).
 *
 * Trường không truyền (`undefined`) → giữ nguyên. Với `maxUses` / `vipOnly` /
 * `expiresAt` / `note`, truyền giá trị rỗng (null/""/0) = xoá về mặc định.
 * Field quota/rpm/ngày chỉ nhận khi mã là APIKEY; `amount` chỉ khi là WALLET.
 */
export async function updateGiftCode(rawCode, data = {}) {
    const code = normalizeGiftCode(rawCode);
    if (!CODE_RE.test(code)) throw new Error("Mã không hợp lệ");

    const gift = await prisma.giftCode.findUnique({ where: { code } });
    if (!gift) throw new Error(`Không tìm thấy mã ${code}`);

    const isApiKey = gift.rewardType === GiftRewardType.APIKEY;
    const given = (k) => Object.prototype.hasOwnProperty.call(data, k) && data[k] !== undefined;
    const patch = {};

    if (!isApiKey && given("amount")) {
        const amount = Math.floor(Number(data.amount));
        if (!Number.isFinite(amount) || amount <= 0) throw new Error("Số tiền phải là số dương");
        patch.amount = amount;
    }

    if (isApiKey && (given("quotaMinM") || given("quotaMaxM"))) {
        // Kiểm chéo trên cặp KẾT QUẢ: trường không sửa thì lấy giá trị đang lưu.
        const nextMinM = given("quotaMinM") ? toBoundedInt(data.quotaMinM, gift.quotaMinM || FREE_MIN_M, 1, 100_000) : (gift.quotaMinM || FREE_MIN_M);
        const nextMaxM = given("quotaMaxM") ? toBoundedInt(data.quotaMaxM, gift.quotaMaxM || FREE_MAX_M, 1, 100_000) : (gift.quotaMaxM || FREE_MAX_M);
        if (nextMaxM < nextMinM) {
            throw new Error(`Quota tối đa (${nextMaxM}M) phải >= quota tối thiểu (${nextMinM}M)`);
        }
        if (given("quotaMinM")) patch.quotaMinM = nextMinM;
        if (given("quotaMaxM")) patch.quotaMaxM = nextMaxM;
    }
    if (isApiKey && given("quotaAlpha")) patch.quotaAlpha = toPositiveFloat(data.quotaAlpha, 0);
    if (isApiKey && given("keyRpm")) patch.keyRpm = toBoundedInt(data.keyRpm, 0, 0, 100_000);
    if (isApiKey && given("keyValidDays")) patch.keyValidDays = toBoundedInt(data.keyValidDays, 0, 0, 3650);

    if (given("maxUses")) patch.maxUses = data.maxUses ? Number(data.maxUses) : null;
    if (given("perUserLimit")) patch.perUserLimit = data.perUserLimit ? Number(data.perUserLimit) : 1;
    if (given("vipOnly")) patch.vipOnly = data.vipOnly ? Number(data.vipOnly) : 0;
    if (given("expiresAt")) {
        if (!data.expiresAt) {
            patch.expiresAt = null;
        } else {
            const d = new Date(data.expiresAt);
            if (Number.isNaN(d.getTime())) throw new Error("Ngày hết hạn không hợp lệ");
            patch.expiresAt = d;
        }
    }
    if (given("note")) patch.note = data.note ? String(data.note) : null;
    if (given("isActive")) patch.isActive = Boolean(data.isActive);

    if (!Object.keys(patch).length) return gift;
    return prisma.giftCode.update({ where: { id: gift.id }, data: patch });
}

function toBoundedInt(value, fallback, min, max) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < min || n > max) return fallback;
    return n;
}

function toPositiveFloat(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Tạo nhiều mã ngẫu nhiên cùng cấu hình (dùng cho event, tặng lẻ từng người).
 */
export async function createGiftCodeBatch(count, data) {
    const total = Math.min(200, Math.max(1, Number(count) || 1));
    const created = [];
    for (let i = 0; i < total; i++) {
        try {
            created.push(await createGiftCode({ ...data, code: null }));
        } catch (err) {
            // Trùng mã ngẫu nhiên → thử lại 1 lần, vẫn lỗi thì bỏ qua mã đó.
            try {
                created.push(await createGiftCode({ ...data, code: null }));
            } catch {
                console.warn("[giftcode] bỏ qua 1 mã do lỗi:", err.message);
            }
        }
    }
    return created;
}

export async function listGiftCodes(limit = 30) {
    return prisma.giftCode.findMany({ orderBy: { createdAt: "desc" }, take: limit });
}

export async function getGiftCode(code) {
    return prisma.giftCode.findUnique({ where: { code: normalizeGiftCode(code) } });
}

export async function toggleGiftCode(code) {
    const gift = await getGiftCode(code);
    if (!gift) return null;
    return prisma.giftCode.update({
        where: { id: gift.id },
        data: { isActive: !gift.isActive },
    });
}

export async function deleteGiftCode(code) {
    const gift = await getGiftCode(code);
    if (!gift) return null;
    // Giữ lại lịch sử redeem: là chứng từ đối soát tiền đã cộng vào ví, xoá đi
    // thì không tra được vì sao số dư khách tăng.
    return prisma.giftCode.delete({ where: { id: gift.id } });
}

export async function getGiftCodeRedemptions(code, limit = 20) {
    const gift = await getGiftCode(code);
    if (!gift) return { giftCode: null, redemptions: [] };
    const redemptions = await prisma.giftCodeRedemption.findMany({
        where: { giftCodeId: gift.id },
        orderBy: { createdAt: "desc" },
        take: limit,
    });
    return { giftCode: gift, redemptions };
}

export default {
    GiftCodeError,
    GiftRewardType,
    normalizeGiftCode,
    generateGiftCode,
    redeemGiftCode,
    createGiftCode,
    updateGiftCode,
    createGiftCodeBatch,
    listGiftCodes,
    getGiftCode,
    toggleGiftCode,
    deleteGiftCode,
    getGiftCodeRedemptions,
};
