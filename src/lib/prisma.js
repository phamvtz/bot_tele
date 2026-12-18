import "dotenv/config";
import dns from "node:dns";
import { MongoClient, ObjectId } from "mongodb";

dns.setServers((process.env.MONGODB_DNS_SERVERS || "8.8.8.8,1.1.1.1").split(","));

const MODEL_COLLECTIONS = {
    user: "users",
    category: "categories",
    product: "products",
    stockItem: "stockItems",
    order: "orders",
    coupon: "coupons",
    giftCode: "giftCodes",
    giftCodeRedemption: "giftCodeRedemptions",
    issuedApiKey: "issuedApiKeys",
    referral: "referrals",
    referralEvent: "referralEvents",
    redeemRequest: "redeemRequests",
    setting: "settings",
    backupLog: "backupLogs",
    auditLog: "auditLogs",
    vipLevel: "vipLevels",
    broadcast: "broadcasts",
    wallet: "wallets",
    walletTransaction: "walletTransactions",
    paymentEvent: "paymentEvents",
    complaint: "complaints",
    scheduledBroadcast: "scheduledBroadcasts",
    flashSale: "flashSales",
    flashSaleResponse: "flashSaleResponses",
    userLog: "userLogs",
};

const DEFAULTS = {
    // LƯU Ý: bảng này là nguồn default DUY NHẤT cho Mongo — `@default(...)` trong
    // schema.prisma KHÔNG có tác dụng ở đây. Thêm field mới có default vào model
    // mà quên thêm vào đây thì field đó không bao giờ được ghi, và mọi truy vấn
    // dạng `{ lt: n }` / `{ gte: n }` trên nó sẽ im lặng không khớp document nào
    // (MongoDB không khớp field thiếu với $lt/$gte) — tính năng chết mà không báo.
    // ⚠️ `refWelcomeCode` CỐ TÌNH KHÔNG CÓ DEFAULT vì có unique sparse index (giống clientRef).
    user: {
        language: "vi", balance: 0, isBlocked: false, isBanned: false, vipLevel: 0, totalSpent: 0,
        notifyMutedUntil: null, keyFilter: null, hideExpiredKeys: false,
        referralPoints: 0, hasJoinedChannel: false, channelPointAwarded: false,
        referralPurchaseCounted: false, referralLateClaim: false, isTelegramPremium: false,
        refWelcomeRedeemedAt: null, referralBonusKeyId: null, lastRedeemAt: null, lastTokenRedeemAt: null,
        totalSuccessfulReferrals: 0, totalReferredBuyers: 0,
    },
    category: { isActive: true, order: 0, description: null, imageFileId: null },
    product: { currency: "VND", isActive: true, unlisted: false, stockAlertAt: 5, autoDisableAt: 0, soldFake: 0 },
    stockItem: { isSold: false },
    order: { discount: 0, currency: "VND", status: "PENDING", apikeyTpm: 0, flashSaleId: null, flashDiscountPct: 0, flashListAmount: 0, flashDiscountAmount: 0, flashCountedAt: null, deliveryWaitReason: null, providerBalanceAtFailure: null },
    coupon: { discountType: "PERCENT", usedCount: 0, vipOnly: 0, isActive: true },
    giftCode: { rewardType: "WALLET", amount: 0, usedCount: 0, perUserLimit: 1, vipOnly: 0, isActive: true, maxUses: null, expiresAt: null, note: null, quotaMinM: 0, quotaMaxM: 0, quotaAlpha: 0, keyRpm: 0, keyValidDays: 0 },
    giftCodeRedemption: { status: "PENDING", rewardType: "WALLET", amount: 0, quotaTokens: 0 },
    issuedApiKey: {
        rpm: 0, tpm: 0, source: "PURCHASE", models: [], expiresAt: null, priceUsd: null,
        orderId: null, giftCodeId: null, externalId: null,
        // Gia hạn + nhắc hạn. notifyStage BẮT BUỘC phải có mặt: job nhắc lọc bằng
        // `notifyStage: { lt: STAGE_DEAD }`, mà $lt không khớp field thiếu.
        renewCount: 0, lastRenewAt: null, notifyStage: 0, notifyAt: null,
        // Ai cấp qua Seller API. Mặc định null để `{ sellerKeyId: null }` (key của shop)
        // và `{ sellerKeyId: "abc" }` (key của một seller) đều khớp đúng, kể cả với
        // document được tạo trước khi có tính năng này.
        sellerKeyId: null, sellerKeyName: "",
        // Cờ "đang gia hạn qua Seller API". `{ renewWipAt: null }` khớp cả null lẫn
        // thiếu field nên default null là an toàn — nhưng bắt buộc phải có mặt để
        // sau này ai lọc `{ lt: ... }` trên nó không bị im lặng trả rỗng.
        renewWipAt: null, lastRenewRef: null,
        // ⚠️ `clientRef` CỐ TÌNH KHÔNG CÓ DEFAULT — nó là khoá của một unique sparse
        // index. Xem cảnh báo dài ở lib/indexes.js.
    },
    referral: { commission: 0, status: "PENDING", rewardRefereeAt: null, rewardReferrerAt: null },
    referralEvent: { points: 0, status: "completed", note: null, referrerId: null },
    // ⚠️ `lockKey` CỐ TÌNH KHÔNG CÓ DEFAULT vì có unique sparse index (giống clientRef).
    redeemRequest: {
        pointsUsed: 0, tokensGranted: 0, status: "pending",
        referrerTgId: null, referredTgId: null, issuedKeyId: null, externalId: null,
        note: null, retryCount: 0, nextRetryAt: null,
    },
    wallet: { balance: 0 },
    walletTransaction: { status: "PENDING" },
    paymentEvent: { status: "CLAIMED" },
    broadcast: { sentCount: 0, failCount: 0, status: "PENDING" },
    complaint: { status: "OPEN", messages: [] },
    scheduledBroadcast: { status: "SCHEDULED", sentCount: 0, failCount: 0, vipOnly: false },
    // Flash sale. MỌI field bị truy vấn khoảng (`gt`/`lt`/`gte`) hoặc bị `$expr` so
    // sánh đều PHẢI có mặt ở đây — MongoDB không khớp field thiếu với $lt/$gte, nên
    // thiếu một cái là tính năng chết im lặng (xem cảnh báo đầu bảng DEFAULTS).
    //
    // Riêng `progressCursor` cố tình để null chứ không phải "": vòng gửi kiểm
    // `if (cursor)` nên null/""/thiếu field đều nghĩa là "chưa gửi ai", và `$ne: null`
    // thì khớp cả null lẫn field thiếu.
    flashSale: {
        status: "SENDING", discountPct: 0, validityMinutes: 60, maxSlots: 0,
        totalDiscount: false, targetProfileId: null, productPrice: 0, productCurrency: "VND", productName: "",
        recipientTotal: 0, sentCount: 0, blockedCount: 0, errorCount: 0,
        acceptedCount: 0, skippedCount: 0, purchasedCount: 0, discountGivenTotal: 0,
        secsPerUserUsed: 0, progressCursor: null,
        opensAt: null, sendStartedAt: null, sendFinishedAt: null, openedAt: null,
        closedAt: null, closeReason: null, fullAt: null, createdBy: null,
        sendLeaseAt: null, sendLeaseOwner: null, guideText: null,
    },
    flashSaleResponse: {
        kind: "ACCEPT", expiresAt: null, respondedAt: null,
        purchased: false, purchasedAt: null, discountAmount: 0,
        discountCurrency: "VND", lastOrderId: null,
    },
    userLog: {
        category: "BOT", action: "BOT_UPDATE", level: "INFO",
        payload: null, durationMs: 0, meta: null,
    },
};

const UPDATED_AT_MODELS = new Set(["user", "product", "order", "setting", "wallet", "redeemRequest"]);
const REF_ID_FIELDS = new Set(["categoryId", "productId", "orderId", "couponId", "userId", "walletId", "referrerId", "refereeId", "giftCodeId", "flashSaleId"]);
const client = new MongoClient(process.env.MONGODB_URI || "", {
    maxPoolSize: 50,
    minPoolSize: 5,
    maxIdleTimeMS: 30000,
    serverSelectionTimeoutMS: 15000,
    socketTimeoutMS: 15000,
});
let connectionPromise;

function getDatabaseName() {
    if (process.env.MONGODB_DB) return process.env.MONGODB_DB;
    if (!process.env.MONGODB_URI) return "shopbottele";
    return new URL(process.env.MONGODB_URI).pathname.replace("/", "") || "shopbottele";
}

async function connect() {
    if (!process.env.MONGODB_URI) {
        throw new Error("Missing MONGODB_URI in .env");
    }
    if (!connectionPromise) {
        connectionPromise = client.connect().catch((err) => {
            connectionPromise = null; // reset so next call retries
            throw err;
        });
    }
    try {
        await connectionPromise;
    } catch (err) {
        connectionPromise = null;
        throw err;
    }
    return client.db(getDatabaseName());
}

function isObjectIdLike(value) {
    return typeof value === "string" && /^[a-f0-9]{24}$/i.test(value) && ObjectId.isValid(value);
}

function toDocId(value) {
    return isObjectIdLike(value) ? new ObjectId(value.toLowerCase()) : value;
}

function maybeIdQuery(field, value) {
    if (field === "id") return { _id: toDocId(value) };
    if (REF_ID_FIELDS.has(field) && isObjectIdLike(value)) {
        const lower = value.toLowerCase();
        return { [field]: { $in: [lower, value, new ObjectId(lower)] } };
    }
    return { [field]: value };
}

function mapWhere(where = {}) {
    if (!where || !Object.keys(where).length) return {};

    const query = {};
    for (const [key, value] of Object.entries(where)) {
        if (key === "OR" && Array.isArray(value)) {
            query.$or = value.map(mapWhere);
            continue;
        }
        if (key === "AND" && Array.isArray(value)) {
            query.$and = value.map(mapWhere);
            continue;
        }
        if (key === "NOT") {
            query.$nor = [mapWhere(value)];
            continue;
        }

        const field = key === "id" ? "_id" : key;
        if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof ObjectId)) {
            const condition = {};
            const exprClauses = [];
            const addStringMatch = (patternStr, defaultInsensitive = false) => {
                const flags = (value.mode === "insensitive" || defaultInsensitive) ? "i" : "";
                if (field === "_id" || REF_ID_FIELDS.has(field)) {
                    const inputExpr = field === "_id"
                        ? { $toString: "$_id" }
                        : { $toString: { $ifNull: [`$${field}`, ""] } };
                    exprClauses.push({
                        $regexMatch: {
                            input: inputExpr,
                            regex: patternStr,
                            ...(flags ? { options: flags } : {}),
                        },
                    });
                } else {
                    condition.$regex = new RegExp(patternStr, flags);
                }
            };

            if ("in" in value) {
                condition.$in = value.in.flatMap((item) => REF_ID_FIELDS.has(field) && isObjectIdLike(item)
                    ? [item, new ObjectId(item)]
                    : [field === "_id" ? toDocId(item) : item]);
            }
            if ("gt" in value) condition.$gt = value.gt;
            if ("gte" in value) condition.$gte = value.gte;
            if ("lt" in value) condition.$lt = value.lt;
            if ("lte" in value) condition.$lte = value.lte;
            if ("not" in value) condition.$ne = value.not;
            if ("endsWith" in value) addStringMatch(`${escapeRegExp(value.endsWith)}$`, field === "_id");
            if ("equals" in value) {
                if (value.mode === "insensitive") {
                    addStringMatch(`^${escapeRegExp(value.equals)}$`, true);
                } else {
                    condition.$eq = field === "_id" ? toDocId(value.equals) : value.equals;
                }
            }
            if ("contains" in value) {
                addStringMatch(escapeRegExp(value.contains), field === "_id");
            }
            if ("startsWith" in value) addStringMatch(`^${escapeRegExp(value.startsWith)}`, field === "_id");
            if ("isNot" in value) condition.$ne = value.isNot;

            if (Object.keys(condition).length) {
                query[field] = condition;
            }
            for (const clause of exprClauses) {
                query.$expr = query.$expr ? { $and: [query.$expr, clause] } : clause;
            }
        } else {
            Object.assign(query, maybeIdQuery(key, value));
        }
    }

    return query;
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mapOrderBy(orderBy) {
    if (!orderBy) return undefined;
    const entries = Array.isArray(orderBy) ? orderBy : [orderBy];
    return Object.fromEntries(entries.flatMap((item) => Object.entries(item).map(([key, direction]) => {
        if (typeof direction === "object" && direction) {
            const [[nestedKey, nestedDirection]] = Object.entries(direction);
            return [`${key}.${nestedKey}`, nestedDirection === "desc" ? -1 : 1];
        }
        return [key === "id" ? "_id" : key, direction === "desc" ? -1 : 1];
    })));
}

function stripUndefined(obj = {}) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
    }
    return out;
}

function applyDefaults(model, data) {
    const clean = stripUndefined(data);
    const now = new Date();
    return {
        ...(DEFAULTS[model] || {}),
        ...clean,
        createdAt: clean.createdAt || now,
        ...(UPDATED_AT_MODELS.has(model) ? { updatedAt: clean.updatedAt || now } : {}),
    };
}

function mapUpdateData(data = {}, model) {
    const $set = {};
    const $inc = {};

    for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof ObjectId)) {
            if ("increment" in value) {
                $inc[key] = value.increment;
                continue;
            }
            if ("decrement" in value) {
                $inc[key] = -Number(value.decrement);
                continue;
            }
        }
        $set[key] = value;
    }

    if (UPDATED_AT_MODELS.has(model)) {
        $set.updatedAt = new Date();
    }

    return {
        ...(Object.keys($set).length ? { $set } : {}),
        ...(Object.keys($inc).length ? { $inc } : {}),
    };
}

function normalize(doc) {
    if (!doc) return doc;
    const out = { ...doc, id: String(doc._id) };
    delete out._id;
    for (const [key, value] of Object.entries(out)) {
        if (value instanceof ObjectId) out[key] = String(value);
    }
    return out;
}

function applySelect(doc, select) {
    if (!doc || !select) return doc;
    const selected = {};
    for (const [key, enabled] of Object.entries(select)) {
        if (enabled === true && key in doc) selected[key] = doc[key];
    }
    if (doc.id && !("id" in selected)) selected.id = doc.id;
    return selected;
}

function buildMongoProjection(select) {
    if (!select || typeof select !== "object") return undefined;
    const projection = { _id: 1 };
    let hasEnabled = false;
    for (const [key, enabled] of Object.entries(select)) {
        if (enabled === true) {
            hasEnabled = true;
            if (key !== "id" && key !== "_id") projection[key] = 1;
        }
    }
    return hasEnabled ? projection : undefined;
}

function mongoGroupFieldExpr(field) {
    const mongoField = field === "id" ? "_id" : field;
    if (mongoField === "_id" || REF_ID_FIELDS.has(field)) {
        return {
            $cond: [
                { $eq: [{ $type: `$${mongoField}` }, "objectId"] },
                { $toString: `$${mongoField}` },
                `$${mongoField}`,
            ],
        };
    }
    return `$${mongoField}`;
}

function mongoNumericExpr(field) {
    return {
        $convert: {
            input: `$${field}`,
            to: "double",
            onError: 0,
            onNull: 0,
        },
    };
}

function getPathValue(value, path) {
    return path.split(".").reduce((current, part) => current?.[part], value);
}

async function countProductsForCategory(db, categoryId, select) {
    const where = select?.products?.where || {};
    return db.collection("products").countDocuments({ ...mapWhere(where), ...mapWhere({ categoryId }) });
}

async function countStockForProduct(db, productId, select) {
    const where = select?.stockItems?.where || {};
    return db.collection("stockItems").countDocuments({ ...mapWhere(where), productId });
}

async function includeRelations(db, model, doc, include) {
    if (!doc || !include) return doc;
    const result = { ...doc };

    if (model === "category" && include.products) {
        const options = typeof include.products === "object" ? include.products : {};
        const products = await findRaw(db, "product", { ...options, where: { ...(options.where || {}), categoryId: doc.id } });
        result.products = products;
    }

    if (model === "category" && include._count?.select?.products) {
        result._count = {
            ...(result._count || {}),
            products: await countProductsForCategory(db, doc.id, include._count.select),
        };
    }

    if (model === "product" && include.category) {
        result.category = doc.categoryId
            ? await prisma.category.findUnique({ where: { id: doc.categoryId }, select: include.category?.select })
            : null;
    }

    if (model === "product" && include._count?.select?.stockItems) {
        result._count = {
            ...(result._count || {}),
            stockItems: await countStockForProduct(db, doc.id, include._count.select),
        };
    }

    if (model === "order") {
        // Parallel fetches — was serial (3 × ~80ms = 240ms), now ~80ms total
        const fetches = [];
        if (include.product) fetches.push(
            (doc.productId ? prisma.product.findUnique({ where: { id: doc.productId }, include: include.product?.include, select: include.product?.select }) : Promise.resolve(null))
                .then(v => { result.product = v; })
        );
        if (include.user) fetches.push(
            (doc.userId ? prisma.user.findUnique({ where: { id: doc.userId }, select: include.user?.select }) : Promise.resolve(null))
                .then(v => { result.user = v; })
        );
        if (include.coupon) fetches.push(
            (doc.couponId ? prisma.coupon.findUnique({ where: { id: doc.couponId }, select: include.coupon?.select }) : Promise.resolve(null))
                .then(v => { result.coupon = v; })
        );
        if (fetches.length) await Promise.all(fetches);
    }

    if (model === "walletTransaction" && include.wallet) {
        result.wallet = doc.walletId
            ? await prisma.wallet.findUnique({ where: { id: doc.walletId }, select: include.wallet?.select })
            : null;
    }

    if (model === "user" && doc.telegramId) {
        if (include.wallet) {
            try {
                const w = await prisma.wallet.findUnique({ where: { odelegramId: String(doc.telegramId) }, select: include.wallet?.select });
                result.wallet = w || null;
            } catch (err) { console.error("includeRelations wallet lookup failed:", err); result.wallet = null; }
        }
        if (include._count?.select?.orders) {
            try {
                const db2 = await connect();
                const count = await db2.collection(MODEL_COLLECTIONS.order).countDocuments({ odelegramId: String(doc.telegramId) });
                result._count = { ...(result._count || {}), orders: count };
            } catch (err) { console.error("includeRelations order count failed:", err); result._count = { ...(result._count || {}), orders: 0 }; }
        }
    }

    return result;
}

async function includeRelationsMany(db, model, docs, include) {
    if (!docs.length || !include) return docs;
    if (docs.length === 1) {
        return [await includeRelations(db, model, docs[0], include)];
    }

    if (model === "user" && (include.wallet || include._count?.select?.orders)) {
        const tgIds = [...new Set(docs.map((d) => (d.telegramId ? String(d.telegramId) : null)).filter(Boolean))];
        const [wallets, orderCounts] = await Promise.all([
            include.wallet && tgIds.length
                ? prisma.wallet.findMany({ where: { odelegramId: { in: tgIds } }, select: include.wallet?.select }).catch(() => [])
                : [],
            include._count?.select?.orders && tgIds.length
                ? db.collection(MODEL_COLLECTIONS.order)
                    .aggregate([
                        { $match: { odelegramId: { $in: tgIds } } },
                        { $group: { _id: "$odelegramId", count: { $sum: 1 } } },
                    ])
                    .toArray()
                    .catch(() => [])
                : [],
        ]);
        const walletByTg = new Map(wallets.map((w) => [String(w.odelegramId), w]));
        const countByTg = new Map(orderCounts.map((r) => [String(r._id), r.count]));
        return docs.map((doc) => {
            const out = { ...doc };
            const tg = doc.telegramId ? String(doc.telegramId) : "";
            if (include.wallet) out.wallet = (tg && walletByTg.get(tg)) || null;
            if (include._count?.select?.orders) {
                out._count = { ...(out._count || {}), orders: (tg && countByTg.get(tg)) || 0 };
            }
            return out;
        });
    }

    if (model === "order" && (include.product || include.user || include.coupon)) {
        const productIds = include.product ? [...new Set(docs.map((d) => d.productId).filter(Boolean))] : [];
        const userIds = include.user ? [...new Set(docs.map((d) => d.userId).filter(Boolean))] : [];
        const couponIds = include.coupon ? [...new Set(docs.map((d) => d.couponId).filter(Boolean))] : [];
        const [products, users, coupons] = await Promise.all([
            productIds.length ? prisma.product.findMany({ where: { id: { in: productIds } }, include: include.product?.include, select: include.product?.select }).catch(() => []) : [],
            userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: include.user?.select }).catch(() => []) : [],
            couponIds.length ? prisma.coupon.findMany({ where: { id: { in: couponIds } }, select: include.coupon?.select }).catch(() => []) : [],
        ]);
        const prodMap = new Map(products.map((p) => [String(p.id), p]));
        const userMap = new Map(users.map((u) => [String(u.id), u]));
        const couponMap = new Map(coupons.map((c) => [String(c.id), c]));
        return docs.map((doc) => {
            const out = { ...doc };
            if (include.product) out.product = (doc.productId && prodMap.get(String(doc.productId))) || null;
            if (include.user) out.user = (doc.userId && userMap.get(String(doc.userId))) || null;
            if (include.coupon) out.coupon = (doc.couponId && couponMap.get(String(doc.couponId))) || null;
            return out;
        });
    }

    if (model === "walletTransaction" && include.wallet) {
        const walletIds = [...new Set(docs.map((d) => d.walletId).filter(Boolean))];
        const wallets = walletIds.length
            ? await prisma.wallet.findMany({ where: { id: { in: walletIds } }, select: include.wallet?.select }).catch(() => [])
            : [];
        const walletMap = new Map(wallets.map((w) => [String(w.id), w]));
        return docs.map((doc) => ({
            ...doc,
            wallet: (doc.walletId && walletMap.get(String(doc.walletId))) || null,
        }));
    }

    if (model === "category" && include._count?.select?.products && !include.products) {
        const catIds = [...new Set(docs.map((d) => d.id).filter(Boolean))];
        const catMatchIds = catIds.flatMap((id) => (isObjectIdLike(id) ? [id, new ObjectId(id)] : [id]));
        const prodWhere = include._count.select?.products?.where || {};
        const counts = catMatchIds.length
            ? await db.collection(MODEL_COLLECTIONS.product)
                .aggregate([
                    { $match: { ...mapWhere(prodWhere), categoryId: { $in: catMatchIds } } },
                    { $group: { _id: { $toString: "$categoryId" }, count: { $sum: 1 } } },
                ])
                .toArray()
                .catch(() => [])
            : [];
        const countByCat = new Map(counts.map((r) => [String(r._id), r.count]));
        return docs.map((doc) => ({
            ...doc,
            _count: {
                ...(doc._count || {}),
                products: countByCat.get(String(doc.id)) || 0,
            },
        }));
    }

    if (model === "product" && (include.category || include._count?.select?.stockItems)) {
        const catIds = include.category ? [...new Set(docs.map((d) => d.categoryId).filter(Boolean))] : [];
        const prodIds = include._count?.select?.stockItems ? [...new Set(docs.map((d) => d.id).filter(Boolean))] : [];
        const prodMatchIds = prodIds.flatMap((id) => (isObjectIdLike(id) ? [id, new ObjectId(id)] : [id]));
        const stockWhere = include._count?.select?.stockItems?.where || {};
        const [categories, stockCounts] = await Promise.all([
            catIds.length
                ? prisma.category.findMany({ where: { id: { in: catIds } }, select: include.category?.select }).catch(() => [])
                : [],
            prodMatchIds.length
                ? db.collection(MODEL_COLLECTIONS.stockItem)
                    .aggregate([
                        { $match: { ...mapWhere(stockWhere), productId: { $in: prodMatchIds } } },
                        { $group: { _id: { $toString: "$productId" }, count: { $sum: 1 } } },
                    ])
                    .toArray()
                    .catch(() => [])
                : [],
        ]);
        const catMap = new Map(categories.map((c) => [String(c.id), c]));
        const stockMap = new Map(stockCounts.map((r) => [String(r._id), r.count]));
        return docs.map((doc) => {
            const out = { ...doc };
            if (include.category) {
                out.category = (doc.categoryId && catMap.get(String(doc.categoryId))) || null;
            }
            if (include._count?.select?.stockItems) {
                out._count = {
                    ...(out._count || {}),
                    stockItems: stockMap.get(String(doc.id)) || 0,
                };
            }
            return out;
        });
    }

    return Promise.all(docs.map((doc) => includeRelations(db, model, doc, include)));
}

async function findRaw(db, model, args = {}) {
    const collection = db.collection(MODEL_COLLECTIONS[model]);
    const hasDistinct = args.distinct?.length;
    const projection = (!hasDistinct && !args.include && args.select)
        ? buildMongoProjection(args.select)
        : undefined;
    let cursor = collection.find(mapWhere(args.where), projection ? { projection } : undefined);
    const sort = mapOrderBy(args.orderBy);
    if (sort) cursor = cursor.sort(sort);
    if (!hasDistinct && args.skip) cursor = cursor.skip(args.skip);
    if (!hasDistinct && args.take) cursor = cursor.limit(args.take);
    let docs = (await cursor.toArray()).map(normalize);
    if (hasDistinct) {
        const seen = new Set();
        docs = docs.filter((doc) => {
            const key = JSON.stringify(args.distinct.map((field) => doc[field]));
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        if (args.skip) docs = docs.slice(args.skip);
        if (args.take) docs = docs.slice(0, args.take);
    }
    const withIncludes = await includeRelationsMany(db, model, docs, args.include);
    return args.select ? withIncludes.map((doc) => applySelect(doc, args.select)) : withIncludes;
}

class ModelDelegate {
    constructor(model) {
        this.model = model;
        this.collectionName = MODEL_COLLECTIONS[model];
    }

    async collection() {
        const db = await connect();
        return db.collection(this.collectionName);
    }

    async findMany(args = {}) {
        const db = await connect();
        return findRaw(db, this.model, args);
    }

    async findUnique(args = {}) {
        const db = await connect();
        const projection = (!args.include && args.select) ? buildMongoProjection(args.select) : undefined;
        const doc = normalize(
            await db.collection(this.collectionName).findOne(
                mapWhere(args.where),
                projection ? { projection } : undefined,
            ),
        );
        const withIncludes = await includeRelations(db, this.model, doc, args.include);
        return applySelect(withIncludes, args.select);
    }

    async findFirst(args = {}) {
        const docs = await this.findMany({ ...args, take: 1 });
        return docs[0] || null;
    }

    async count(args = {}) {
        const collection = await this.collection();
        return collection.countDocuments(mapWhere(args.where));
    }

    async create(args = {}) {
        const collection = await this.collection();
        const data = applyDefaults(this.model, args.data || {});
        const result = await collection.insertOne(data);
        return normalize({ ...data, _id: result.insertedId });
    }

    async createMany(args = {}) {
        const collection = await this.collection();
        const data = (args.data || []).map((item) => applyDefaults(this.model, item));
        if (!data.length) return { count: 0 };
        const result = await collection.insertMany(data, { ordered: false });
        return { count: result.insertedCount };
    }

    async update(args = {}) {
        const collection = await this.collection();
        const result = await collection.findOneAndUpdate(
            mapWhere(args.where),
            mapUpdateData(args.data, this.model),
            { returnDocument: "after" },
        );
        return normalize(result);
    }

    async updateMany(args = {}) {
        const collection = await this.collection();
        const result = await collection.updateMany(mapWhere(args.where), mapUpdateData(args.data, this.model));
        return { count: result.modifiedCount };
    }

    async delete(args = {}) {
        const collection = await this.collection();
        const doc = await collection.findOneAndDelete(mapWhere(args.where));
        return normalize(doc);
    }

    async deleteMany(args = {}) {
        const collection = await this.collection();
        const result = await collection.deleteMany(mapWhere(args.where));
        return { count: result.deletedCount };
    }

    async upsert(args = {}) {
        const collection = await this.collection();
        const mappedUpdate = mapUpdateData(args.update || {}, this.model);
        const insertData = applyDefaults(this.model, args.create || {});
        for (const key of Object.keys(mappedUpdate.$set || {})) {
            delete insertData[key];
        }
        for (const key of Object.keys(mappedUpdate.$inc || {})) {
            delete insertData[key];
        }
        const updateDoc = {
            ...mappedUpdate,
            ...(Object.keys(insertData).length ? { $setOnInsert: insertData } : {}),
        };
        const result = await collection.findOneAndUpdate(
            mapWhere(args.where),
            updateDoc,
            { upsert: true, returnDocument: "after" },
        );
        return normalize(result);
    }

    async aggregate(args = {}) {
        const collection = await this.collection();
        const sumKeys = args._sum ? Object.keys(args._sum).filter((k) => args._sum[k]) : [];
        const avgKeys = args._avg ? Object.keys(args._avg).filter((k) => args._avg[k]) : [];
        const groupStage = { _id: null, __count: { $sum: 1 } };
        for (const key of sumKeys) {
            groupStage[`__sum_${key}`] = { $sum: mongoNumericExpr(key) };
        }
        for (const key of avgKeys) {
            groupStage[`__sum_avg_${key}`] = { $sum: mongoNumericExpr(key) };
        }

        const pipeline = [];
        const match = mapWhere(args.where);
        if (Object.keys(match).length) pipeline.push({ $match: match });
        pipeline.push({ $group: groupStage });

        const [row] = await collection.aggregate(pipeline).toArray();
        const count = row ? (Number(row.__count) || 0) : 0;
        const response = {};
        if (args._count === true) {
            response._count = count;
        } else if (args._count && typeof args._count === "object") {
            response._count = { _all: count };
        }
        if (args._sum) {
            response._sum = {};
            for (const key of Object.keys(args._sum)) {
                response._sum[key] = row ? (Number(row[`__sum_${key}`]) || 0) : 0;
            }
        }
        if (args._avg) {
            response._avg = {};
            for (const key of Object.keys(args._avg)) {
                response._avg[key] = count > 0 ? ((Number(row?.[`__sum_avg_${key}`]) || 0) / count) : null;
            }
        }
        return response;
    }

    async groupBy(args = {}) {
        const by = Array.isArray(args.by) ? args.by : (args.by ? [args.by] : []);
        const collection = await this.collection();
        const sumKeys = args._sum ? Object.keys(args._sum).filter((k) => args._sum[k]) : [];
        const idExpr = Object.fromEntries(by.map((field) => [field, mongoGroupFieldExpr(field)]));
        const groupStage = { _id: idExpr };
        if (args._count) {
            groupStage.__count = { $sum: 1 };
        }
        for (const field of sumKeys) {
            groupStage[`__sum_${field}`] = { $sum: mongoNumericExpr(field) };
        }

        const pipeline = [];
        const match = mapWhere(args.where);
        if (Object.keys(match).length) pipeline.push({ $match: match });
        pipeline.push({ $group: groupStage });

        const sort = mapOrderBy(args.orderBy);
        if (sort && Object.keys(sort).length) {
            const mongoSort = {};
            for (const [field, dir] of Object.entries(sort)) {
                if (field === "_count" || field === "_count._all") {
                    mongoSort.__count = dir;
                } else if (field.startsWith("_sum.")) {
                    mongoSort[`__sum_${field.slice(5)}`] = dir;
                } else if (by.includes(field)) {
                    mongoSort[`_id.${field}`] = dir;
                } else if (field === "_id" && by.includes("id")) {
                    mongoSort["_id.id"] = dir;
                } else {
                    mongoSort[field] = dir;
                }
            }
            pipeline.push({ $sort: mongoSort });
        }
        if (args.take) {
            pipeline.push({ $limit: Number(args.take) });
        }

        const rows = await collection.aggregate(pipeline).toArray();
        return rows.map((row) => {
            const values = {};
            for (const field of by) {
                const rawVal = row._id ? row._id[field] : undefined;
                values[field] = rawVal instanceof ObjectId ? String(rawVal) : rawVal;
            }
            const countVal = Number(row.__count) || 0;
            return {
                ...values,
                ...(args._count === true ? { _count: countVal } : {}),
                ...(args._count && args._count !== true ? { _count: { _all: countVal } } : {}),
                ...(args._sum ? {
                    _sum: Object.fromEntries(Object.keys(args._sum).map((field) => [
                        field,
                        Number(row[`__sum_${field}`]) || 0,
                    ])),
                } : {}),
            };
        });
    }
}

const prisma = Object.fromEntries(
    Object.keys(MODEL_COLLECTIONS).map((model) => [model, new ModelDelegate(model)]),
);

prisma.$connect = async () => {
    await connect();
};

prisma.$disconnect = async () => {
    if (connectionPromise) {
        await client.close();
        connectionPromise = null;
    }
};

prisma.$queryRaw = async () => [{ ok: 1 }];

function transactionCollection(db, name, session) {
    const collection = db.collection(name);
    const optionsWithSession = (options = {}) => ({ ...options, session });
    return {
        find(filter, options = {}) {
            return collection.find(filter, optionsWithSession(options));
        },
        findOne(filter, options = {}) {
            return collection.findOne(filter, optionsWithSession(options));
        },
        findOneAndUpdate(filter, update, options = {}) {
            return collection.findOneAndUpdate(filter, update, optionsWithSession(options));
        },
        findOneAndDelete(filter, options = {}) {
            return collection.findOneAndDelete(filter, optionsWithSession(options));
        },
        updateOne(filter, update, options = {}) {
            return collection.updateOne(filter, update, optionsWithSession(options));
        },
        updateMany(filter, update, options = {}) {
            return collection.updateMany(filter, update, optionsWithSession(options));
        },
        insertOne(document, options = {}) {
            return collection.insertOne(document, optionsWithSession(options));
        },
        insertMany(documents, options = {}) {
            return collection.insertMany(documents, optionsWithSession(options));
        },
        deleteOne(filter, options = {}) {
            return collection.deleteOne(filter, optionsWithSession(options));
        },
        deleteMany(filter, options = {}) {
            return collection.deleteMany(filter, optionsWithSession(options));
        },
        countDocuments(filter = {}, options = {}) {
            return collection.countDocuments(filter, optionsWithSession(options));
        },
    };
}

// Chạy một callback trong transaction MongoDB thật. Không dùng helper này cho các đường
// chỉ cần best-effort; đây là primitive hẹp dành cho những invariant phải commit cùng
// nhau (ví dụ chiếm suất flash sale + ghi quyền lợi). Callback nhận raw DB/session để
// mọi thao tác đi qua CÙNG session. Nếu transaction lỗi, lỗi được propagate và Mongo
// tự abort — tuyệt đối không fallback sang thao tác ngoài transaction.
async function withMongoTransaction(callback, options = {}) {
    if (typeof callback !== "function") throw new TypeError("withMongoTransaction cần callback");
    const db = await connect();
    const session = client.startSession();
    const scopedDb = {
        collection: (name) => transactionCollection(db, name, session),
    };
    try {
        return await session.withTransaction(
            () => callback({
                db: scopedDb,
                session,
                collection: (name) => transactionCollection(db, name, session),
            }),
            options,
        );
    } finally {
        await session.endSession();
    }
}

// Giữ nguyên contract cũ của adapter: đây KHÔNG phải transaction Mongo thật và chỉ
// tồn tại cho các caller legacy. Code cần rollback nguyên tử phải gọi rõ
// `withMongoTransaction`, không được dùng nhầm helper này.
prisma.$transaction = async (operations) => {
    if (typeof operations === "function") return operations(prisma);
    return Promise.all(operations);
};
prisma.$withMongoTransaction = withMongoTransaction;

export { prisma, withMongoTransaction, mapWhere };
export default prisma;
