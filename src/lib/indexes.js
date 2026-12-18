/**
 * MongoDB index setup
 *
 * Tạo các compound index cho các query nóng. Chạy 1 lần lúc khởi động,
 * idempotent (Mongo bỏ qua nếu index đã tồn tại).
 */

import prisma from "./prisma.js";

// Map từ tên collection → model delegate trong adapter prisma
const COLLECTION_TO_MODEL = {
    users: "user",
    categories: "category",
    products: "product",
    stockItems: "stockItem",
    orders: "order",
    coupons: "coupon",
    giftCodes: "giftCode",
    giftCodeRedemptions: "giftCodeRedemption",
    issuedApiKeys: "issuedApiKey",
    referrals: "referral",
    referralEvents: "referralEvent",
    redeemRequests: "redeemRequest",
    settings: "setting",
    auditLogs: "auditLog",
    vipLevels: "vipLevel",
    wallets: "wallet",
    walletTransactions: "walletTransaction",
    paymentEvents: "paymentEvent",
    flashSales: "flashSale",
    flashSaleResponses: "flashSaleResponse",
    userLogs: "userLog",
};

const INDEXES = [
    // users — lookup by telegramId rất nhiều
    { collection: "users", spec: { telegramId: 1 }, options: { unique: true } },
    { collection: "users", spec: { referralCode: 1 }, options: { unique: true, sparse: true } },
    { collection: "users", spec: { refWelcomeCode: 1 }, options: { unique: true, sparse: true } },
    { collection: "users", spec: { vipLevel: 1 } },
    { collection: "users", spec: { referralPoints: -1 } },

    // categories — list active by order
    { collection: "categories", spec: { isActive: 1, order: 1 } },

    // products — filter by category + active
    { collection: "products", spec: { categoryId: 1, isActive: 1 } },
    { collection: "products", spec: { code: 1 }, options: { unique: true } },
    { collection: "products", spec: { isActive: 1, createdAt: -1 } },

    // stockItems — get available stock for product
    { collection: "stockItems", spec: { productId: 1, isSold: 1 } },
    { collection: "stockItems", spec: { orderId: 1 } },

    // orders — frequent listing/filter
    { collection: "orders", spec: { odelegramId: 1, createdAt: -1 } },
    { collection: "orders", spec: { status: 1, createdAt: -1 } },
    { collection: "orders", spec: { status: 1, paymentMethod: 1 } },
    { collection: "orders", spec: { productId: 1, status: 1 } },
    { collection: "orders", spec: { status: 1, deliveryWaitReason: 1, createdAt: 1 } },
    { collection: "orders", spec: { paymentRef: 1 }, options: { sparse: true } },

    // coupons
    { collection: "coupons", spec: { code: 1 }, options: { unique: true } },

    // giftCodes — tra cứu theo code khi khách nhập
    { collection: "giftCodes", spec: { code: 1 }, options: { unique: true } },
    { collection: "giftCodes", spec: { isActive: 1, createdAt: -1 } },

    // giftCodeRedemptions — redeemKey unique là hàng rào chống đổi lại
    { collection: "giftCodeRedemptions", spec: { redeemKey: 1 }, options: { unique: true } },
    { collection: "giftCodeRedemptions", spec: { giftCodeId: 1, telegramId: 1 } },

    // issuedApiKeys — /mykey liệt kê theo khách, mới nhất trước
    { collection: "issuedApiKeys", spec: { telegramId: 1, createdAt: -1 } },
    { collection: "issuedApiKeys", spec: { orderId: 1 }, options: { sparse: true } },
    // Seller API: mỗi seller chỉ liệt kê key do CHÍNH nó cấp.
    { collection: "issuedApiKeys", spec: { sellerKeyId: 1, createdAt: -1 } },
    // Idempotency của POST /api/seller/keys. `clientRef` ĐÃ được namespace theo
    // sellerKeyId trước khi ghi nên một field unique là đủ, và nhờ sparse nên mọi
    // key do bot/admin/giftcode cấp (không có field này) không đụng nhau.
    // ⚠️ ĐỪNG thêm `clientRef` vào DEFAULTS.issuedApiKey trong lib/prisma.js:
    // index sparse VẪN đánh chỉ mục giá trị null, nên một default `clientRef: null`
    // sẽ làm MỌI key không có clientRef xung đột nhau ngay từ key thứ hai.
    { collection: "issuedApiKeys", spec: { clientRef: 1 }, options: { unique: true, sparse: true } },

    // referrals
    { collection: "referrals", spec: { referrerId: 1 } },
    { collection: "referrals", spec: { refereeId: 1 }, options: { unique: true } },

    // referralEvents — đua Top ngày & đối soát sự kiện điểm
    { collection: "referralEvents", spec: { referrerTgId: 1, createdAt: -1 } },
    { collection: "referralEvents", spec: { eventType: 1, createdAt: -1 } },

    // redeemRequests — lockKey unique sparse làm hàng rào chống cấp trùng
    { collection: "redeemRequests", spec: { lockKey: 1 }, options: { unique: true, sparse: true } },
    { collection: "redeemRequests", spec: { telegramId: 1, createdAt: -1 } },
    { collection: "redeemRequests", spec: { referrerTgId: 1, rewardType: 1, status: 1, createdAt: -1 } },
    { collection: "redeemRequests", spec: { rewardType: 1, status: 1, createdAt: -1 } },

    // wallets
    { collection: "wallets", spec: { odelegramId: 1 }, options: { unique: true } },

    // walletTransactions
    { collection: "walletTransactions", spec: { walletId: 1, createdAt: -1 } },
    { collection: "walletTransactions", spec: { type: 1, status: 1 } },
    { collection: "walletTransactions", spec: { paymentRef: 1 }, options: { sparse: true } },
    { collection: "walletTransactions", spec: { reversalOfId: 1 }, options: { unique: true, sparse: true } },
    { collection: "walletTransactions", spec: { refundKey: 1 }, options: { unique: true, sparse: true } },

    // paymentEvents — sổ cái dùng chung để một giao dịch bank/crypto chỉ được
    // gán cho đúng một order/deposit, kể cả nhiều worker chạy song song.
    { collection: "paymentEvents", spec: { eventKey: 1 }, options: { unique: true } },
    { collection: "paymentEvents", spec: { status: 1, createdAt: -1 } },

    // settings
    { collection: "settings", spec: { key: 1 }, options: { unique: true } },

    // auditLogs
    { collection: "auditLogs", spec: { adminId: 1, createdAt: -1 } },
    { collection: "auditLogs", spec: { action: 1, createdAt: -1 } },

    // vipLevels
    { collection: "vipLevels", spec: { level: 1 }, options: { unique: true } },

    // flashSales — admin liệt kê mới nhất trước; worker tìm đợt đang gửi để mở/tiếp tục
    { collection: "flashSales", spec: { status: 1, createdAt: -1 } },
    // Một sản phẩm chỉ nên có một đợt đang sống (createFlashSale kiểm bằng where này)
    { collection: "flashSales", spec: { productId: 1, status: 1 } },

    // flashSaleResponses — (flashSaleId, telegramId) UNIQUE là KHOÁ IDEMPOTENCY của
    // lượt bấm Nhận: hai cú bấm song song thì chỉ một cái insert được, cái kia ăn
    // E11000 và rơi xuống nhánh update có điều kiện. Đó là thứ đảm bảo "số suất bị
    // đốt == số người thật sự có ưu đãi" (xem acceptOffer trong flash-sale.js).
    // KHÔNG sparse — cả hai field luôn có mặt trên mọi dòng.
    { collection: "flashSaleResponses", spec: { flashSaleId: 1, telegramId: 1 }, options: { unique: true } },
    // Đường giá: MỖI lần render màn sản phẩm hỏi "khách này còn ưu đãi sống nào không"
    { collection: "flashSaleResponses", spec: { telegramId: 1, kind: 1, expiresAt: 1 } },

    // userLogs — nhật ký thao tác bot của từng user (tự xoá sau 30 ngày để giữ DB gọn nhẹ)
    { collection: "userLogs", spec: { telegramId: 1, createdAt: -1 } },
    { collection: "userLogs", spec: { action: 1, createdAt: -1 } },
    { collection: "userLogs", spec: { createdAt: 1 }, options: { expireAfterSeconds: 30 * 24 * 3600 } },
];

export async function ensureIndexes() {
    let created = 0;
    let skipped = 0;
    let failed = 0;

    for (const { collection, spec, options = {} } of INDEXES) {
        const modelName = COLLECTION_TO_MODEL[collection];
        if (!modelName || !prisma[modelName]?.collection) {
            console.warn(`[indexes] unknown collection: ${collection}`);
            continue;
        }

        try {
            const coll = await prisma[modelName].collection();
            await coll.createIndex(spec, options);
            created++;
        } catch (err) {
            // Existing conflicting index → safe to skip
            if (err?.code === 85 || err?.code === 86 || /already exists|already exist/i.test(err?.message || "")) {
                skipped++;
            } else {
                failed++;
                console.warn(`[indexes] ${collection} ${JSON.stringify(spec)}: ${err.message}`);
            }
        }
    }

    console.log(`📑 Indexes: ${created} created/ok, ${skipped} skipped, ${failed} failed`);
}

export default { ensureIndexes };
