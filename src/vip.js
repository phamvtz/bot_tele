import { prisma } from "./db.js";
import { iconOf } from "./menu-config.js";
import { getCommissionPercentSync } from "./referral.js";

/**
 * VIP Membership Module
 * Handles VIP levels, benefits, and upgrades
 */

// Default VIP levels
const DEFAULT_VIP_LEVELS = [
    { level: 0, name: "Thường", minSpent: 0, discountPercent: 0, referralBonus: 5 },
    { level: 1, name: "Bạc", minSpent: 500000, discountPercent: 5, referralBonus: 7 },
    { level: 2, name: "Vàng", minSpent: 2000000, discountPercent: 10, referralBonus: 10 },
    { level: 3, name: "Kim Cương", minSpent: 5000000, discountPercent: 15, referralBonus: 15 },
];

/**
 * Initialize VIP levels in database
 */
export async function initVipLevels() {
    let createdAny = false;
    for (const level of DEFAULT_VIP_LEVELS) {
        const existing = await prisma.vipLevel.findUnique({ where: { level: level.level } });
        if (!existing) {
            await prisma.vipLevel.create({ data: level });
            createdAny = true;
        }
    }
    if (createdAny) invalidateVipLevelsCache();
    console.log("✅ VIP levels initialized");
}

let _vipLevelsCache = null;
let _vipLevelsCacheTs = 0;
let _vipLevelsVersion = 0;
const VIP_LEVELS_TTL = 300000; // 5 minutes

export function invalidateVipLevelsCache() {
    _vipLevelsCache = null;
    _vipLevelsCacheTs = 0;
    _vipLevelsVersion += 1;
}

export function getVipLevelsVersion() {
    return _vipLevelsVersion;
}

function parseNonNegativeInt(raw, label, { max = Number.MAX_SAFE_INTEGER } = {}) {
    if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") {
        return { ok: false, error: `${label} không hợp lệ` };
    }
    let normalized = raw;
    if (typeof raw === "string") {
        const trimmed = raw.trim().replace(/[\s,]+/g, "");
        if (!trimmed) return { ok: false, error: `${label} không hợp lệ` };
        // Chấp nhận dạng phân cách hàng nghìn bằng dấu chấm (vd 500.000 hoặc 2.000.000)
        normalized = /^\d{1,3}(\.\d{3})+$/.test(trimmed) ? trimmed.replace(/\./g, "") : trimmed;
    }
    const num = Number(normalized);
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
        return { ok: false, error: `${label} phải là số nguyên hợp lệ` };
    }
    if (num < 0 || num > max) {
        return { ok: false, error: `${label} phải nằm trong khoảng 0 đến ${max}` };
    }
    return { ok: true, value: num };
}

export function parseVipLevelUpdate(body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { ok: false, error: "Dữ liệu cập nhật không hợp lệ" };
    }
    const data = {};

    if (body.name !== undefined) {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) return { ok: false, error: "Tên hạng VIP không được để trống" };
        if (name.length > 80) return { ok: false, error: "Tên hạng VIP tối đa 80 ký tự" };
        data.name = name;
    }

    if (body.minSpent !== undefined) {
        const parsed = parseNonNegativeInt(body.minSpent, "Chi tối thiểu");
        if (!parsed.ok) return parsed;
        data.minSpent = parsed.value;
    }

    if (body.discountPercent !== undefined) {
        const parsed = parseNonNegativeInt(body.discountPercent, "Giảm giá đơn (%)", { max: 100 });
        if (!parsed.ok) return parsed;
        data.discountPercent = parsed.value;
    }

    if (body.referralBonus !== undefined) {
        const parsed = parseNonNegativeInt(body.referralBonus, "Hoa hồng ref (%)", { max: 100 });
        if (!parsed.ok) return parsed;
        data.referralBonus = parsed.value;
    }

    if (body.benefits !== undefined) {
        data.benefits = body.benefits === null ? null : String(body.benefits);
    }

    if (!Object.keys(data).length) {
        return { ok: false, error: "Không có dữ liệu hợp lệ để cập nhật" };
    }

    return { ok: true, data };
}

export async function updateVipLevelByIdOrLevel(dbPrisma, idOrLevel, data) {
    const raw = String(idOrLevel ?? "").trim();
    if (!raw || !dbPrisma?.vipLevel) return null;

    let updated = null;
    const isShortNumericLevel = !/^[a-f0-9]{24}$/i.test(raw) && /^\d{1,4}$/.test(raw);
    if (isShortNumericLevel) {
        updated = await dbPrisma.vipLevel.update({ where: { level: Number(raw) }, data });
        if (!updated) {
            updated = await dbPrisma.vipLevel.update({ where: { id: raw }, data });
        }
    } else {
        updated = await dbPrisma.vipLevel.update({ where: { id: raw }, data });
        if (!updated && /^[a-f0-9]{24}$/i.test(raw) && typeof dbPrisma.vipLevel.collection === "function") {
            const col = await dbPrisma.vipLevel.collection();
            const rawDoc = await col.findOneAndUpdate(
                { _id: raw },
                { $set: data },
                { returnDocument: "after" },
            );
            if (rawDoc) {
                const out = { ...rawDoc, id: String(rawDoc._id) };
                delete out._id;
                updated = out;
            }
        }
    }

    if (updated) {
        invalidateVipLevelsCache();
    }
    return updated;
}

export async function getVipLevels() {
    if (_vipLevelsCache && Date.now() - _vipLevelsCacheTs < VIP_LEVELS_TTL) return _vipLevelsCache;
    _vipLevelsCache = await prisma.vipLevel.findMany({ orderBy: { level: "asc" } });
    _vipLevelsCacheTs = Date.now();
    return _vipLevelsCache;
}

/**
 * Get user's VIP info
 */
export async function getUserVipInfo(userId) {
    const [user, levels] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId } }),
        getVipLevels(),
    ]);
    if (!user) return null;

    const currentLevel = levels.find((l) => l.level === user.vipLevel) || null;
    const nextLevel = levels.find((l) => l.level === (user.vipLevel ?? 0) + 1) || null;

    return {
        user,
        currentLevel,
        nextLevel,
        progress: nextLevel
            ? Math.min(100, Math.round((user.totalSpent / nextLevel.minSpent) * 100))
            : 100,
        remaining: nextLevel ? Math.max(0, nextLevel.minSpent - user.totalSpent) : 0,
    };
}

/**
 * Check and upgrade user VIP level based on total spent
 */
export async function checkAndUpgradeVip(userId) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return null;

    const levels = await getVipLevels();

    // Enforce VIP expiration: if vipExpiresAt is set and has passed, reset to level 0
    if (user.vipLevel > 0 && user.vipExpiresAt && new Date() > new Date(user.vipExpiresAt)) {
        await prisma.user.update({
            where: { id: userId },
            data: { vipLevel: 0, vipExpiresAt: null },
        });
        user.vipLevel = 0;
    }

    let newLevel = 0;
    for (const level of levels) {
        if (user.totalSpent >= level.minSpent) {
            newLevel = level.level;
        }
    }

    if (newLevel > user.vipLevel) {
        const { count } = await prisma.user.updateMany({
            where: { id: userId, vipLevel: { lt: newLevel } },
            data: { vipLevel: newLevel },
        });
        if (!count) return { upgraded: false };

        return {
            upgraded: true,
            oldLevel: user.vipLevel,
            newLevel,
            levelInfo: levels.find(l => l.level === newLevel),
        };
    }

    return { upgraded: false };
}

/**
 * Get VIP discount for user
 */
export async function getVipDiscount(userId, prefetchedUser = null) {
    const user = prefetchedUser || await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return 0;
    if (user.vipLevel > 0 && user.vipExpiresAt && new Date() > new Date(user.vipExpiresAt)) {
        return 0;
    }

    const levels = await getVipLevels().catch(() => null);
    const cachedLevel = Array.isArray(levels)
        ? levels.find((l) => l.level === user.vipLevel)
        : null;
    if (cachedLevel) return cachedLevel.discountPercent || 0;

    const level = await prisma.vipLevel.findUnique({
        where: { level: user.vipLevel },
    });

    return level?.discountPercent || 0;
}

/**
 * Get VIP referral bonus for user
 */
export async function getVipReferralBonus(userId, prefetchedUser = null) {
    const user = prefetchedUser || await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return 5; // Default 5%
    const expired = user.vipLevel > 0 && user.vipExpiresAt && new Date() > new Date(user.vipExpiresAt);
    const effectiveVipLevel = expired ? 0 : (user.vipLevel || 0);

    const levels = await getVipLevels().catch(() => null);
    const cachedLevel = Array.isArray(levels)
        ? levels.find((l) => l.level === effectiveVipLevel)
        : null;
    if (cachedLevel) return cachedLevel.referralBonus || 5;

    const level = await prisma.vipLevel.findUnique({
        where: { level: effectiveVipLevel },
    });

    return level?.referralBonus || 5;
}

/**
 * Add to user's total spent and check upgrade
 */
export async function addSpending(userId, amount) {
    await prisma.user.update({
        where: { id: userId },
        data: { totalSpent: { increment: amount } },
    });

    return await checkAndUpgradeVip(userId);
}

/**
 * Set user VIP level manually (admin)
 */
export async function setVipLevel(userId, level) {
    return await prisma.user.update({
        where: { id: userId },
        data: { vipLevel: level },
    });
}

/**
 * Get VIP level emoji
 */
export function getVipEmoji(level) {
    return iconOf(`VIP_TIER_${Math.min(Math.max(Number(level) || 0, 0), 3)}`) || iconOf("VIP_TIER_0");
}

/**
 * Format VIP info for display
 */
export function formatVipInfo(vipInfo, lang = "vi") {
    const emoji = getVipEmoji(vipInfo.currentLevel?.level || 0);
    const name = vipInfo.currentLevel?.name || "Thường";

    let msg = `${emoji} *Cấp độ VIP: ${name}*\n\n`;
    msg += `${iconOf("VIP_SPEND")} Tổng chi tiêu: ${vipInfo.user.totalSpent.toLocaleString()}đ\n`;
    msg += `${iconOf("VIP_DISCOUNT")} Giảm giá: ${vipInfo.currentLevel?.discountPercent || 0}%\n`;
    // Hoa hồng chỉ hiện khi shop còn bật (REFERRAL_COMMISSION > 0) — tắt rồi mà vẫn
    // quảng cáo "%" là hứa suông: chương trình giới thiệu giờ trả bằng API key.
    // Bản sync vì formatVipInfo không async được; cache đã warm lúc boot.
    if (getCommissionPercentSync() > 0) {
        msg += `${iconOf("VIP_REFERRAL")} Hoa hồng giới thiệu: ${vipInfo.currentLevel?.referralBonus || 5}%\n`;
    }

    if (vipInfo.nextLevel) {
        msg += `\n${iconOf("VIP_NEXT")} *Lên ${vipInfo.nextLevel.name}:*\n`;
        msg += `├─ Tiến độ: ${vipInfo.progress}%\n`;
        msg += `└─ Còn thiếu: ${vipInfo.remaining.toLocaleString()}đ`;
    } else {
        msg += `\n${iconOf("VIP_MAX")} *Bạn đã đạt cấp cao nhất!*`;
    }

    return msg;
}

export default {
    initVipLevels,
    getVipLevels,
    invalidateVipLevelsCache,
    getVipLevelsVersion,
    parseVipLevelUpdate,
    updateVipLevelByIdOrLevel,
    getUserVipInfo,
    checkAndUpgradeVip,
    getVipDiscount,
    getVipReferralBonus,
    addSpending,
    setVipLevel,
    getVipEmoji,
    formatVipInfo,
};
