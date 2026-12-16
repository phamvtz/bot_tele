import { prisma } from "./db.js";

/**
 * Coupon Module
 * Handles discount code validation and application
 */

/**
 * Validate and get coupon details
 * @param {string} code - Coupon code
 * @param {number} orderAmount - Order amount to check minimum
 * @returns {{ valid: boolean, coupon?: object, error?: string }}
 */
export async function validateCoupon(code, orderAmount, userId = null) {
    const coupon = await prisma.coupon.findUnique({
        where: { code: code.toUpperCase() },
    });
    return validateCouponObject(coupon, orderAmount, userId);
}

export function normalizeCouponRecord(coupon) {
    if (!coupon || typeof coupon !== "object") return coupon;
    const rawVal = coupon.discount ?? coupon.discountValue ?? 0;
    const numVal = Number(rawVal);
    const safeVal = Number.isFinite(numVal) && numVal >= 0 ? numVal : 0;
    return {
        ...coupon,
        discount: safeVal,
        discountValue: safeVal,
    };
}

/**
 * Như validateCoupon nhưng nhận sẵn coupon OBJECT (đã fetch) → tránh query lại theo code.
 * Dùng ở checkout khi order đã có couponId và ta vừa fetch coupon rồi.
 */
export async function validateCouponObject(rawCoupon, orderAmount, userId = null) {
    const coupon = normalizeCouponRecord(rawCoupon);
    if (!coupon) return { valid: false, error: "INVALID" };
    if (!coupon.isActive) return { valid: false, error: "INVALID" };
    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) return { valid: false, error: "EXPIRED" };
    if (coupon.maxUses && coupon.usedCount >= coupon.maxUses) return { valid: false, error: "USED_UP" };
    if (coupon.minOrder && orderAmount < coupon.minOrder) return { valid: false, error: "MIN_ORDER", minOrder: coupon.minOrder };

    // Khoá mã coupon cá nhân theo chủ sở hữu (VD: coupon thưởng mốc Referral REF49-<tgId>).
    const legacyRefOwner = !coupon.ownerTelegramId
        ? /^REF49-(\d{5,})(?:-[A-Z0-9]+)?$/i.exec(String(coupon.code || ""))?.[1] || null
        : null;
    const ownerTgId = coupon.ownerTelegramId ? String(coupon.ownerTelegramId) : legacyRefOwner;
    if (ownerTgId && (!userId || String(userId) !== ownerTgId)) {
        return { valid: false, error: "INVALID" };
    }

    const reqVip = coupon.vipOnly === true ? 1 : (Number(coupon.vipOnly) || 0);
    if (reqVip > 0) {
        if (!userId) {
            return { valid: false, error: "VIP_REQUIRED", vipLevel: reqVip };
        }
        const user = await prisma.user.findUnique({
            where: { telegramId: String(userId) },
            select: { vipLevel: true, vipExpiresAt: true },
        });
        const expired = user?.vipExpiresAt && new Date() > new Date(user.vipExpiresAt);
        const effVip = expired ? 0 : (user?.vipLevel ?? 0);
        if (!user || effVip < reqVip) {
            return { valid: false, error: "VIP_REQUIRED", vipLevel: reqVip };
        }
    }

    return { valid: true, coupon };
}

/**
 * Calculate discount amount
 * @param {object} coupon - Coupon object
 * @param {number} orderAmount - Order amount
 * @returns {number} Discount amount
 */
export function calculateDiscount(coupon, orderAmount) {
    const safeOrderAmount = Math.max(0, Number(orderAmount) || 0);
    const rawValue = Number(coupon?.discount ?? coupon?.discountValue ?? 0);
    const value = Number.isFinite(rawValue) && rawValue > 0 ? rawValue : 0;
    let discount = 0;

    if (coupon?.discountType === "PERCENT") {
        discount = Math.floor((safeOrderAmount * value) / 100);
    } else {
        discount = value;
    }

    // Apply max discount if set
    const maxDisc = Number(coupon?.maxDiscount) || 0;
    if (maxDisc > 0 && discount > maxDisc) {
        discount = maxDisc;
    }

    // Don't discount more than order amount
    if (discount > safeOrderAmount) {
        discount = safeOrderAmount;
    }

    return Math.max(0, discount);
}

/**
 * Apply coupon to order (increment usage)
 */
export async function applyCoupon(couponId) {
    const coupon = await prisma.coupon.findUnique({
        where: { id: couponId },
        select: { maxUses: true, isActive: true, expiresAt: true },
    });
    if (!coupon || !coupon.isActive) return false;
    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) return false;

    const where = coupon.maxUses
        ? { id: couponId, isActive: true, usedCount: { lt: coupon.maxUses } }
        : { id: couponId, isActive: true };
    const result = await prisma.coupon.updateMany({
        where,
        data: { usedCount: { increment: 1 } },
    });
    return result.count > 0;
}

/**
 * Release coupon on order cancel (decrement usage, min 0)
 */
export async function releaseCoupon(couponId) {
    const result = await prisma.coupon.updateMany({
        where: { id: couponId, usedCount: { gt: 0 } },
        data: { usedCount: { increment: -1 } },
    });
    return result.count > 0;
}

/** Reserve một lượt coupon cho đúng order và lưu marker để release idempotent. */
export async function reserveCouponForOrder(orderId, couponId) {
    if (!couponId) return { reserved: true, skipped: true };
    const existing = await prisma.order.findUnique({ where: { id: String(orderId) } }).catch(() => null);
    if (existing?.couponReservedAt && !existing?.couponReleasedAt) {
        return { reserved: true, alreadyReserved: true, order: existing };
    }

    const applied = await applyCoupon(couponId);
    if (!applied) return { reserved: false, reason: "USED_UP_OR_INACTIVE" };

    const reservedAt = new Date();
    let marked;
    try {
        // Claim marker có điều kiện. Hai callback thanh toán cùng order có thể cùng
        // tăng usedCount; chỉ callback thắng marker được giữ lượt, callback thua
        // phải hoàn lại increment của chính nó.
        marked = await prisma.order.updateMany({
            where: {
                id: String(orderId),
                couponId: String(couponId),
                couponReservedAt: null,
                couponReleasedAt: null,
            },
            data: { couponReservedAt: reservedAt },
        });
    } catch (error) {
        // Order chưa ghi được marker thì không được giữ lượt coupon mồ côi.
        await releaseCoupon(couponId).catch((releaseError) => {
            console.error(`[coupon] rollback reservation ${orderId} failed:`, releaseError.message);
        });
        throw error;
    }

    if (!marked.count) {
        // Increment này thuộc callback thua marker nên hoàn đúng một lần tại đây.
        await releaseCoupon(couponId);
        const current = await prisma.order.findUnique({ where: { id: String(orderId) } }).catch(() => null);
        if (current?.couponId === couponId && current.couponReservedAt && !current.couponReleasedAt) {
            return { reserved: true, alreadyReserved: true, order: current };
        }
        return { reserved: false, reason: "ORDER_NOT_RESERVABLE", order: current };
    }
    return { reserved: true, reservedAt };
}

/** Release đúng một lần dựa trên marker của order, chống double-decrement. */
export async function releaseOrderCoupon(orderOrId) {
    const order = typeof orderOrId === "string"
        ? await prisma.order.findUnique({ where: { id: orderOrId } })
        : orderOrId;
    if (!order?.couponId || !order.couponReservedAt || order.couponReleasedAt) return false;

    const releasedAt = new Date();
    const claimed = await prisma.order.updateMany({
        where: {
            id: order.id,
            couponId: order.couponId,
            couponReservedAt: { not: null },
            couponReleasedAt: null,
        },
        data: { couponReleasedAt: releasedAt },
    });
    if (!claimed.count) return false;

    try {
        await releaseCoupon(order.couponId);
        return true;
    } catch (error) {
        await prisma.order.updateMany({
            where: { id: order.id, couponReleasedAt: releasedAt },
            data: { couponReleasedAt: null },
        }).catch(() => {});
        throw error;
    }
}
/**
 * Create a new coupon
 */
export async function createCoupon(data) {
    return await prisma.coupon.create({
        data: {
            code: data.code.toUpperCase(),
            discount: data.discount,
            discountType: data.discountType || "PERCENT",
            maxUses: data.maxUses,
            minOrder: data.minOrder,
            maxDiscount: data.maxDiscount,
            vipOnly: data.vipOnly === true ? 1 : (Number(data.vipOnly) || 0),
            expiresAt: data.expiresAt,
            isActive: true,
        },
    });
}

/**
 * List all coupons
 */
export async function listCoupons() {
    return await prisma.coupon.findMany({
        orderBy: { createdAt: "desc" },
    });
}

/**
 * Toggle coupon active status
 */
export async function toggleCoupon(code) {
    const coupon = await prisma.coupon.findUnique({ where: { code } });
    if (!coupon) return null;

    return await prisma.coupon.update({
        where: { code },
        data: { isActive: !coupon.isActive },
    });
}

/**
 * Delete coupon
 */
export async function deleteCoupon(code) {
    return await prisma.coupon.delete({ where: { code } });
}

export default {
    validateCoupon,
    validateCouponObject,
    calculateDiscount,
    applyCoupon,
    createCoupon,
    listCoupons,
    toggleCoupon,
    deleteCoupon,
};
