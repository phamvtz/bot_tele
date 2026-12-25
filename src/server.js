import "dotenv/config";

// Prevent MongoDB auth failures from crashing the process
process.on("unhandledRejection", (err) => {
    const msg = err?.message || String(err);
    if (msg.includes("Authentication failed") || msg.includes("MongoServerError") || msg.includes("MONGODB")) {
        console.error("⚠️ MongoDB error (non-fatal):", msg);
        return;
    }
    console.error("Unhandled rejection:", err);
});

import express from "express";
import compression from "compression";
import path from "path";
import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "module";
const _require = createRequire(import.meta.url);
const multer = _require("multer");
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "fs";
import { createServer as createHttpsServer } from "https";
import prisma from "./lib/prisma.js";
import { waitForDB, startKeepAlive } from "./lib/db.js";
import { ensureIndexes } from "./lib/indexes.js";
import { ALLOWED_UPDATES, deriveWebhookSecretToken, createConcurrentUpdateDispatcher } from "./lib/telegram-tuning.js";
import { createBot } from "./bot.js";
import { registerAdminCommands } from "./admin.js";
import { deliverOrder } from "./delivery.js";
import { scheduleBackups } from "./backup.js";
import { checkAllStock } from "./inventory.js";
import { getApiCallStockCounts } from "./api-provider-stock.js";
import { startApiStockRestockWatcher } from "./api-provider-restock.js";
import { startApiFulfillmentWatcher } from "./api-provider-fulfillment.js";
import { startProviderLowBalanceWatcher } from "./api-provider-balance.js";
import { hasTrackedStockCount, isProductInStock, getApiPurchaseRequirements } from "./api-provider.js";
import { splitCategoriesByVisibility, filterProductsByVisibleCategories } from "./catalog-visibility.js";
import { invalidateCategoryCache, getCategoryCacheVersion, getActiveCategories } from "./category.js";
import { initVipLevels } from "./vip.js";
import { getProductDisplaySettings, getMenuIcons, getMenuIconIds, getMenuButtonStyles, warmMenuButtonFlags, iconOf } from "./menu-config.js";
import { getProductTranslations } from "./product-i18n.js";
import { warmShopConfig, getSepayApiKey, getMiniAppUrl } from "./shop-config.js";
import adminApiRouter, { setBotInstance } from "./api-routes.js";
import { cleanOldExports } from "./export.js";
import { verifyIPNWebhook, parseIPNItems, parseIPNData, orderCancelCutoff } from "./payment/vietqr.js";
import { parseDepositContent, findPendingDeposit, confirmDeposit, promoteSettledWalletOrder, isWalletPaymentMethod } from "./wallet.js";
import { validateCoupon, calculateDiscount, releaseOrderCoupon } from "./coupon.js";
import { warmGpt2apiConfig, listKeyStatuses, listAllProfilesKeyStatusesCached, getConfig as getGpt2apiConfig, getProfiles, warmKeyStatuses, startKeyStatusWarmer } from "./gpt2api.js";
import { DEFAULT_BUY_PRESETS_M, DEFAULT_RPM_PRESETS, DEFAULT_DAYS_PRESETS, MAX_BUY_TOKENS } from "./apikey-pricing.js";
import { warmReferralConfig, getReferralConfig } from "./referral.js";
import { sendLog, warnIfScanTruncated } from "./lib/logger.js";
import { startBankPolling, alertUnmatchedBankTransfer } from "./bank-poller.js";
import { startCryptoPolling } from "./crypto-poller.js";
import {
  verifyCryptoPayWebhook,
  processCryptoPayInvoicePaid,
  startCryptoPayPolling,
} from "./payment/cryptopay.js";
import { startPaidDeliveryRecovery } from "./delivery-recovery.js";
import { scheduleApiKeyNotifier } from "./apikey-notifier.js";
import { startFlashSaleWorker, listFlashSales, FLASH_STATUS } from "./flash-sale.js";
import { startReferralScheduler } from "./referral-scheduler.js";
import { getEnabledCryptoNetworks, getUsdVndRate, isCryptoOrderMatchable, isCryptoPaymentMethod, startUsdVndRateUpdater } from "./payment/crypto.js";
import { bankAmountsMatch } from "./payment/amounts.js";
import { secretEquals } from "./lib/secret-compare.js";
import { buildEventKey, filterUnprocessed, markKeysProcessed } from "./lib/event-idempotency.js";
import { claimPaymentEvent, completePaymentEvent, releasePaymentEvent, isOrderSettledBy } from "./lib/payment-events.js";
import { sendBroadcast, sendVipBroadcast } from "./broadcast.js";

function assertProductionSecrets() {
  if (process.env.NODE_ENV !== "production") return;
  const missing = ["ADMIN_SECRET", "USER_API_SECRET"]
    .filter((key) => !String(process.env[key] || "").trim());
  if (missing.length) {
    throw new Error(`Thiếu secret bắt buộc khi chạy production: ${missing.join(", ")}`);
  }
}

assertProductionSecrets();

// Initialize bot
const bot = createBot({});
setBotInstance(bot);
let botProfile = null;
let bankPolling = null;
let cryptoPolling = null;
let cryptopayPolling = null;
let deliveryRecovery = null;
let apiStockRestockWatcher = null;
let apiFulfillmentWatcher = null;
let providerLowBalanceWatcher = null;
let flashSaleWorker = null;
let referralScheduler = null;
let apiKeyNotifierTimer = null;
let expiredOrdersTimer = null;
let scheduledBroadcastsTimer = null;
let httpServer = null;
let httpsServer = null;
let paymentServicesReady = false;
let runtimeReady = false;
let runtimeBooting = false;
let shutdownStarted = false;

const TELEGRAM_STARTUP_RETRIES = Math.max(1, Number(process.env.TELEGRAM_STARTUP_RETRIES || 6));
const TELEGRAM_STARTUP_RETRY_DELAY_MS = Math.max(500, Number(process.env.TELEGRAM_STARTUP_RETRY_DELAY_MS || 2000));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorMessage(err) {
  return err?.description || err?.message || String(err);
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    server.close(done);
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      done();
    }, 2_000);
    timer.unref?.();
  });
}

async function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`Shutting down (${signal})...`);

  bankPolling?.stop?.();
  cryptoPolling?.stop?.();
  cryptopayPolling?.stop?.();
  deliveryRecovery?.stop?.();
  apiStockRestockWatcher?.stop?.();
  apiFulfillmentWatcher?.stop?.();
  providerLowBalanceWatcher?.stop?.();
  // Dừng vòng gửi flash sale ở điểm an toàn kế tiếp. Con trỏ đã được ghi sau mỗi tin
  // nên lần khởi động sau nhặt tiếp đúng chỗ — không gửi lại, không bỏ sót (§3).
  flashSaleWorker?.stop?.();
  referralScheduler?.stop?.();
  if (apiKeyNotifierTimer) clearInterval(apiKeyNotifierTimer);
  if (expiredOrdersTimer) clearInterval(expiredOrdersTimer);
  if (scheduledBroadcastsTimer) clearInterval(scheduledBroadcastsTimer);
  try {
    bot.stop(signal);
  } catch {}

  await Promise.allSettled([
    closeServer(httpServer),
    closeServer(httpsServer),
  ]);
  console.log("Shutdown complete");
  process.exit(0);
}

async function retryTelegramStartup(label, fn, attempts = TELEGRAM_STARTUP_RETRIES) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const message = getErrorMessage(err);
      const retryable = attempt < attempts;
      console.warn(`Telegram ${label} failed (${attempt}/${attempts}): ${message}`);
      if (!retryable) break;
      await sleep(TELEGRAM_STARTUP_RETRY_DELAY_MS * attempt);
    }
  }
  throw lastError;
}

/**
 * Khởi động polling mà KHÔNG await — điểm mấu chốt của cả hàm `startRuntimeServices`.
 *
 * `bot.launch()` của Telegraf 4 trả về một promise chỉ settle khi bot DỪNG (hoặc khi
 * khởi động thất bại). `await` nó ở giữa hàm là treo vĩnh viễn, và đó chính xác là
 * điều đã xảy ra trên production: MỌI thứ phía sau trong `startRuntimeServices` —
 * command menu, `initVipLevels`, các warm-up cache, lưới huỷ đơn quá hạn mỗi 60s,
 * broadcast hẹn giờ, và `runtimeReady = true` — CHƯA TỪNG CHẠY MỘT LẦN NÀO.
 * Bằng chứng: dòng "🤖 Bot launched successfully!" ngay bên dưới chưa bao giờ xuất
 * hiện trong log dù bot vẫn nhận update bình thường.
 *
 * Vẫn đi qua `retryTelegramStartup` để giữ hành vi cũ: polling bị 409 (một instance
 * khác đang giữ token) thì thử lại với delay tăng dần. Khác biệt duy nhất là chuỗi
 * retry đó chạy NỀN thay vì chặn phần khởi động còn lại.
 */
function launchBotPollingInBackground(label = "polling launch") {
  if (!bot._concurrentPollingInstalled) {
    const origHandleUpdate = bot.handleUpdate.bind(bot);
    const dispatcher = createConcurrentUpdateDispatcher((u) => origHandleUpdate(u), {
      maxConcurrent: Number(process.env.BOT_MAX_CONCURRENT_UPDATES) || 64,
      onError: (err) => console.error("[bot] update error:", getErrorMessage(err)),
    });
    bot.handleUpdate = (update, webhookResponse) => {
      if (webhookResponse !== undefined) return origHandleUpdate(update, webhookResponse);
      return dispatcher.dispatch(update);
    };
    const origStartPolling = bot.startPolling.bind(bot);
    bot.startPolling = (allowedUpdates) => origStartPolling(
      Array.isArray(allowedUpdates) && allowedUpdates.length ? allowedUpdates : ALLOWED_UPDATES
    );
    bot._concurrentPollingInstalled = true;
  }
  retryTelegramStartup(label, () => bot.launch()).catch((e) => {
    console.error(`❌ Bot ${label} stopped with error:`, getErrorMessage(e));
    sendLog("ERROR", `❌ Bot polling dừng vì lỗi: ${getErrorMessage(e)}`);
  });
}

// Register admin commands
registerAdminCommands(bot);

function resolveTrustProxy(raw, nodeEnv) {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "false" || val === "0" || val === "off") return false;
  if (/^\d+$/.test(val)) return Number(val);
  if (val === "true" || val === "on") return 1;
  if (val) return raw;
  return nodeEnv === "production" ? 1 : false;
}

// Initialize Express server
const app = express();
app.set("trust proxy", resolveTrustProxy(process.env.TRUST_PROXY, process.env.NODE_ENV));

// Gzip compression — giảm bandwidth ~60-80% cho catalog/admin API.
// Mặc định compression bỏ qua response < 1KB và nén từ 1KB trở lên.
app.use(compression());

// Content Security Policy — chống XSS bằng cách chặn inline script/style.
// Cho phép:
//   - script-src 'self'                           (chỉ load JS từ cùng domain)
//   - style-src 'self' + Google Fonts             (CSS local + fonts.googleapis.com)
//   - font-src 'self' fonts.gstatic.com           (font Google Fonts)
//   - img-src 'self' data: https:                 (cho ảnh, base64, CDN icon)
//   - connect-src 'self'                          (fetch chỉ tới same-origin)
//   - frame-ancestors 'none'                      (chống clickjacking)
//   - 'unsafe-inline' cho style-src vì code có 1 vài style="" động (cosmetic).
//     Có thể siết lại sau khi refactor hết style inline.
app.use((req, res, next) => {
    const isMiniApp = req.path === "/app" || req.path.startsWith("/app/");
    res.setHeader(
        "Content-Security-Policy",
        [
            "default-src 'self'",
            isMiniApp
                ? "script-src 'self' 'unsafe-inline' https://telegram.org https://cdn.jsdelivr.net"
                : "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src 'self' https://fonts.gstatic.com",
            "img-src 'self' data: https:",
            "connect-src 'self'",
            isMiniApp
                ? "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"
                : "frame-ancestors 'none'",
            "base-uri 'self'",
            "object-src 'none'",
        ].join("; "),
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (!isMiniApp) {
        res.setHeader("X-Frame-Options", "DENY");
    }
    next();
});

const publicDir = path.join(process.cwd(), "public");

// Setup multer for image uploads
const uploadsDir = path.join(publicDir, "uploads", "products");
if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });
const SAFE_IMAGE_EXT = Object.freeze({
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
});

function hasValidImageSignature(filePath, mimetype) {
  const bytes = readFileSync(filePath).subarray(0, 16);
  if (mimetype === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mimetype === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (mimetype === "image/gif") return bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a";
  if (mimetype === "image/webp") return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

const _upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = SAFE_IMAGE_EXT[file.mimetype];
      cb(null, `${Date.now()}-${randomUUID()}${ext || ".bin"}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, Boolean(SAFE_IMAGE_EXT[file.mimetype])),
});

// Serve uploaded files (immutable timestamp+UUID filenames)
const enableStaticAssetCache = process.env.NODE_ENV !== "development";
app.use("/uploads", express.static(path.join(publicDir, "uploads"), {
  maxAge: enableStaticAssetCache ? "7d" : 0,
  immutable: enableStaticAssetCache,
}));

app.get(["/shop", "/shop/"], (_req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.sendFile(path.join(publicDir, "shop", "index.html"));
});

app.use("/shop", express.static(path.join(publicDir, "shop"), {
  index: false,
  redirect: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html")) {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    } else {
      res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    }
  },
}));

// Admin icons management page
app.get("/admin-icons", (_req, res) => {
  res.sendFile(path.join(publicDir, "admin-icons", "index.html"));
});

app.use("/admin-icons", express.static(path.join(publicDir, "admin-icons")));

// React admin dashboard API (separate path to avoid conflicting with old admin at /api/admin/*)
app.use("/api/admin-react", adminApiRouter);

// Seller external API — authenticated by Bearer API key
import sellerApiRouter, { setSellerBotInstance, getApiKeys as getSellerApiKeys } from "./seller-api.js";
// POST /api/seller/keys có `notify: true` để gửi key thẳng cho khách qua Telegram.
setSellerBotInstance(bot);
app.use("/api/seller", express.json(), sellerApiRouter);

// User/Buyer API — authenticated by personal user key
import userApiRouter, { setUserBotInstance } from "./user-api.js";
setUserBotInstance(bot);
app.use("/api/user", express.json(), userApiRouter);

// Telegram Mini App API — authenticated by Telegram WebApp initData HMAC
import tmaApiRouter, { setTmaBotInstance } from "./tma-api.js";
setTmaBotInstance(bot);
app.use("/api/tma", express.json(), tmaApiRouter);

// Web Storefront Login (/shop) — hỗ trợ xác thực 1 chạm qua Telegram Bot & API Key cá nhân
import { webLoginStore, createWebAuthRouter } from "./web-login.js";
app.use(
    "/api/shop/auth",
    express.json(),
    createWebAuthRouter({
        store: webLoginStore,
        prisma,
        getBotUsername: async () => {
            if (process.env.TELEGRAM_BOT_USERNAME) return process.env.TELEGRAM_BOT_USERNAME;
            if (botProfile?.username) return botProfile.username;
            const me = await bot?.telegram?.getMe?.().catch(() => null);
            if (me?.username) botProfile = me;
            return me?.username || "";
        },
        getSellerKeys: getSellerApiKeys,
    }),
);

const miniAppDist = path.join(process.cwd(), "miniapp", "dist");
app.use("/app/assets", express.static(path.join(miniAppDist, "assets"), {
    maxAge: enableStaticAssetCache ? "1y" : 0,
    immutable: enableStaticAssetCache,
    index: false,
    redirect: false,
}));
app.use("/app", express.static(miniAppDist, {
    maxAge: enableStaticAssetCache ? "1h" : 0,
    index: false,
    redirect: false,
}));
const serveMiniAppIndex = (_req, res) => {
    const indexPath = path.join(miniAppDist, "index.html");
    if (existsSync(indexPath)) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.sendFile(indexPath);
    } else {
        res.status(404).send("Mini App not built. Run: cd miniapp && npm run build");
    }
};
app.get("/app", serveMiniAppIndex);
app.get("/app/*", serveMiniAppIndex);

const reactAdminDist = path.join(process.cwd(), "admin-react", "dist");
app.use("/admin-new/assets", express.static(path.join(reactAdminDist, "assets"), {
    maxAge: enableStaticAssetCache ? "1y" : 0,
    immutable: enableStaticAssetCache,
    index: false,
    redirect: false,
}));
app.use("/admin-new", express.static(reactAdminDist, {
    maxAge: enableStaticAssetCache ? "1h" : 0,
    index: false,
    redirect: false,
}));
const serveReactAdminIndex = (_req, res) => {
    const indexPath = path.join(reactAdminDist, "index.html");
    if (existsSync(indexPath)) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.sendFile(indexPath);
    } else {
        res.status(404).send("Admin dashboard not built. Run: cd admin-react && npm run build");
    }
};
app.get("/admin-new", serveReactAdminIndex);
app.get("/admin-new/*", serveReactAdminIndex);

function configuredAdminSecret() {
  return String(process.env.ADMIN_SECRET || "").trim();
}

function adminTokenFromRequest(req) {
  const header = req.headers["x-admin-token"] || req.headers.authorization?.replace(/^Bearer\s+/i, "");
  return header ? String(header) : "";
}

function checkAdminSecret(req, res) {
  const adminSecret = configuredAdminSecret();
  if (!adminSecret) {
    res.status(503).json({ error: "ADMIN_SECRET chưa được cấu hình" });
    return false;
  }
  if (!secretEquals(adminTokenFromRequest(req), adminSecret)) {
    res.status(403).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

// OTP & login rate-limit stores (bounded + periodic TTL cleanup)
const AUTH_LIMIT_MAX_ENTRIES = 5000;
const otpStore = new Map();
const otpRequestLimits = new Map();
const otpFailureLimits = new Map();
const loginFailureLimits = new Map();

function setBoundedAuthEntry(store, key, value) {
  if (store.has(key)) {
    store.delete(key);
  } else if (store.size >= AUTH_LIMIT_MAX_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey !== undefined) store.delete(oldestKey);
  }
  store.set(key, value);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, rec] of otpStore.entries()) {
    if (!rec || now > rec.expiresAt) otpStore.delete(k);
  }
  for (const [k, row] of otpRequestLimits.entries()) {
    if (!row || now - row.startedAt >= 10 * 60_000) otpRequestLimits.delete(k);
  }
  for (const [k, row] of otpFailureLimits.entries()) {
    if (!row || now - row.startedAt >= 15 * 60_000) otpFailureLimits.delete(k);
  }
  for (const [k, row] of loginFailureLimits.entries()) {
    if (!row || now - row.startedAt >= 15 * 60_000) loginFailureLimits.delete(k);
  }
}, 5 * 60_000).unref?.();

function consumeWindowLimit(store, key, { windowMs, max, cooldownMs = 0 }) {
  const now = Date.now();
  let row = store.get(key);
  if (!row || now - row.startedAt >= windowMs) row = { startedAt: now, count: 0, lastAt: 0 };
  if (cooldownMs && row.lastAt && now - row.lastAt < cooldownMs) {
    return { allowed: false, retryAfterMs: cooldownMs - (now - row.lastAt) };
  }
  if (row.count >= max) return { allowed: false, retryAfterMs: windowMs - (now - row.startedAt) };
  row.count += 1;
  row.lastAt = now;
  setBoundedAuthEntry(store, key, row);
  return { allowed: true };
}

app.post("/admin/login", express.json(), (req, res) => {
  const { username, password } = req.body || {};
  const adminUsername = process.env.ADMIN_USERNAME;
  const adminPassword = process.env.ADMIN_PASSWORD;
  const adminSecret = configuredAdminSecret();
  if (!adminSecret) return res.status(503).json({ error: "Chưa cấu hình ADMIN_SECRET" });
  if (!adminUsername || !adminPassword) return res.status(403).json({ error: "Chưa cấu hình tài khoản admin" });

  const failureKey = `${req.ip || "unknown"}:${String(username || "")}`;
  const failureWindow = loginFailureLimits.get(failureKey);
  if (failureWindow && Date.now() - failureWindow.startedAt < 15 * 60_000 && failureWindow.count >= 5) {
    return res.status(429).json({ error: "Quá nhiều lần đăng nhập sai. Vui lòng chờ 15 phút." });
  }

  const userOk = secretEquals(String(username || ""), adminUsername);
  const passOk = secretEquals(String(password || ""), adminPassword);
  if (!userOk || !passOk) {
    const now = Date.now();
    let failures = loginFailureLimits.get(failureKey);
    if (!failures || now - failures.startedAt >= 15 * 60_000) failures = { startedAt: now, count: 0 };
    failures.count += 1;
    setBoundedAuthEntry(loginFailureLimits, failureKey, failures);
    return res.status(failures.count >= 5 ? 429 : 403).json({ error: "Tên đăng nhập hoặc mật khẩu không đúng" });
  }
  loginFailureLimits.delete(failureKey);
  res.json({ ok: true, secret: adminSecret });
});

app.post("/admin/otp/request", express.json(), async (req, res) => {
  const { telegramId } = req.body || {};
  if (!configuredAdminSecret()) return res.status(503).json({ error: "Chưa cấu hình ADMIN_SECRET" });
  if (!telegramId) return res.status(400).json({ error: "Thiếu telegramId" });
  const adminIds = (process.env.ADMIN_IDS || "").split(",").map(id => id.trim());
  if (!adminIds.includes(String(telegramId))) {
    return res.status(403).json({ error: "Telegram ID không có quyền admin" });
  }

  const limitKey = `${req.ip || "unknown"}:${telegramId}`;
  const rate = consumeWindowLimit(otpRequestLimits, limitKey, {
    windowMs: 10 * 60_000,
    max: 5,
    cooldownMs: 30_000,
  });
  if (!rate.allowed) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))));
    return res.status(429).json({ error: "Yêu cầu OTP quá nhanh, vui lòng thử lại sau" });
  }

  const otp = String(randomInt(100000, 1000000));
  setBoundedAuthEntry(otpStore, String(telegramId), { otp, expiresAt: Date.now() + 5 * 60_000, attempts: 0 });
  try {
    await bot.telegram.sendMessage(
      telegramId,
      `🔐 *Mã đăng nhập Admin Web*\n\nMã OTP của bạn: \`${otp}\`\n\nMã có hiệu lực trong *5 phút*. Không chia sẻ mã này cho ai.`,
      { parse_mode: "Markdown" }
    );
    res.json({ ok: true });
  } catch (e) {
    otpStore.delete(String(telegramId));
    res.status(500).json({ error: "Không thể gửi OTP qua Telegram" });
  }
});

app.post("/admin/otp/verify", express.json(), async (req, res) => {
  const { telegramId, otp } = req.body || {};
  const adminSecret = configuredAdminSecret();
  if (!adminSecret) return res.status(503).json({ error: "Chưa cấu hình ADMIN_SECRET" });
  if (!telegramId || !otp) return res.status(400).json({ error: "Thiếu thông tin" });

  const failureKey = `${req.ip || "unknown"}:${telegramId}`;
  const failureWindow = otpFailureLimits.get(failureKey);
  if (failureWindow && Date.now() - failureWindow.startedAt < 15 * 60_000 && failureWindow.count >= 10) {
    return res.status(429).json({ error: "Quá nhiều lần thử OTP. Vui lòng chờ 15 phút." });
  }

  const record = otpStore.get(String(telegramId));
  if (!record) return res.status(400).json({ error: "Chưa yêu cầu OTP hoặc đã hết hạn" });
  if (Date.now() > record.expiresAt) {
    otpStore.delete(String(telegramId));
    return res.status(400).json({ error: "Mã OTP đã hết hạn" });
  }
  record.attempts += 1;
  if (!secretEquals(String(otp || ""), record.otp)) {
    const now = Date.now();
    let failures = otpFailureLimits.get(failureKey);
    if (!failures || now - failures.startedAt >= 15 * 60_000) failures = { startedAt: now, count: 0 };
    failures.count += 1;
    setBoundedAuthEntry(otpFailureLimits, failureKey, failures);
    if (record.attempts >= 5) otpStore.delete(String(telegramId));
    return res.status(record.attempts >= 5 ? 429 : 400).json({ error: "Mã OTP không đúng" });
  }
  otpStore.delete(String(telegramId));
  otpFailureLimits.delete(failureKey);
  res.json({ ok: true, secret: adminSecret });
});

app.get("/api/admin/icon-overrides", async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  try {
    const setting = await prisma.setting.findUnique({ where: { key: "icon_overrides" } });
    const overrides = setting ? JSON.parse(setting.value) : {};
    res.json({ overrides });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/admin/icon-overrides", express.json(), async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  try {
    const { productId, iconSlug } = req.body;
    if (!productId) return res.status(400).json({ error: "productId required" });

    const setting = await prisma.setting.findUnique({ where: { key: "icon_overrides" } });
    const overrides = setting ? JSON.parse(setting.value) : {};

    if (!iconSlug) {
      delete overrides[productId];
    } else {
      overrides[productId] = iconSlug;
    }

    await prisma.setting.upsert({
      where: { key: "icon_overrides" },
      update: { value: JSON.stringify(overrides) },
      create: { key: "icon_overrides", value: JSON.stringify(overrides) },
    });

    res.json({ success: true, overrides });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/admin/icon-overrides/bulk", express.json(), async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  try {
    const { overrides: incoming } = req.body || {};
    if (!Array.isArray(incoming)) return res.status(400).json({ error: "overrides array required" });
    const setting = await prisma.setting.findUnique({ where: { key: "icon_overrides" } });
    const overrides = setting ? JSON.parse(setting.value) : {};
    for (const { productId, iconSlug } of incoming) {
      if (!productId) continue;
      if (iconSlug) overrides[productId] = iconSlug;
      else delete overrides[productId];
    }
    await prisma.setting.upsert({
      where: { key: "icon_overrides" },
      update: { value: JSON.stringify(overrides) },
      create: { key: "icon_overrides", value: JSON.stringify(overrides) },
    });
    invalidateCategoryCache();
    res.json({ success: true, overrides, saved: incoming.length });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Root route - redirect to shop
app.get("/", (req, res) => {
  res.redirect(301, "/shop");
});

// Health check
app.get("/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Public catalog for the lightweight web shop.
// Do not expose product payload or stock line contents here.
// Cache 30s in memory (kèm version tự động invalidate khi sửa danh mục/sản phẩm/kho).
let _catalogCache = { data: null, ts: 0, ver: -1 };
const CATALOG_TTL_MS = 30_000;

app.get("/api/shop/catalog", async (req, res) => {
  const currentVer = getCategoryCacheVersion();
  if (_catalogCache.data && _catalogCache.ver === currentVer && Date.now() - _catalogCache.ts < CATALOG_TTL_MS) {
    return res.json(_catalogCache.data);
  }

  try {
    const [
      allCategories,
      allActiveProducts,
      iconOverridesSetting,
      qtyDiscountSetting,
      shopSettings,
      rawProfiles,
      openFlashSales,
      refCfg,
      miniAppUrl,
      productTranslations,
    ] = await Promise.all([
      prisma.category.findMany({
        orderBy: [{ order: "asc" }, { name: "asc" }],
      }),
      prisma.product.findMany({
        where: { isActive: true, unlisted: { not: true } },
        orderBy: { createdAt: "desc" },
      }),
      prisma.setting.findUnique({ where: { key: "icon_overrides" } }),
      prisma.setting.findUnique({ where: { key: "quantity_discounts" } }).catch(() => null),
      prisma.setting.findMany({ where: { key: { in: ["SHOP_NAME", "SHOP_BANNER_TEXT", "SHOP_SUPPORT_USERNAME"] } } }),
      getProfiles().catch(() => []),
      listFlashSales({ take: 12, status: FLASH_STATUS.OPEN }).catch(() => []),
      getReferralConfig().catch(() => null),
      getMiniAppUrl().catch(() => null),
      getProductTranslations().catch(() => ({})),
    ]);

    const categoryById = new Map(allCategories.map((c) => [String(c.id), c]));
    const rawProducts = allActiveProducts.map((p) => ({
      ...p,
      category: p.categoryId ? (categoryById.get(String(p.categoryId)) || null) : null,
    }));
    const { activeCategories: categories, hiddenCategoryIds } = splitCategoriesByVisibility(allCategories);
    const products = filterProductsByVisibleCategories(rawProducts, hiddenCategoryIds);

    const iconOverrides = iconOverridesSetting ? JSON.parse(iconOverridesSetting.value) : {};
    let qtyMap = {};
    try {
      qtyMap = qtyDiscountSetting?.value ? JSON.parse(qtyDiscountSetting.value) : {};
    } catch {}
    const settings = Object.fromEntries(shopSettings.map(s => [s.key, s.value]));

    const stockProductIds = products
      .filter((product) => product.deliveryMode === "STOCK_LINES")
      .map((product) => product.id);

    // Run catalog stock & sold count queries in parallel
    const [stockCounts, apiStockByProductId, soldCountRows] = await Promise.all([
      stockProductIds.length
        ? prisma.stockItem.groupBy({
            by: ["productId"],
            where: { productId: { in: stockProductIds }, isSold: false },
            _count: { _all: true },
          })
        : Promise.resolve([]),
      getApiCallStockCounts(products).catch(() => new Map()),
      products.length
        ? prisma.order.groupBy({
            by: ["productId"],
            where: { productId: { in: products.map(p => p.id) }, status: { in: ["PAID", "DELIVERED"] } },
            _sum: { quantity: true },
          })
        : Promise.resolve([]),
    ]);

    const stockByProductId = new Map(stockCounts.map(r => [r.productId, r._count._all]));
    const soldByProductId = new Map(soldCountRows.map(r => [r.productId, Number(r._sum?.quantity ?? r._count?._all) || 0]));
    const usdVndRate = getUsdVndRate();

    const visibleProducts = products
      .filter((product) => {
        const count = product.deliveryMode === "STOCK_LINES"
          ? (stockByProductId.get(product.id) || 0)
          : (apiStockByProductId.get(product.id) ?? null);
        if (product.autoHideWhenEmpty && hasTrackedStockCount(product, count)) {
          return (count || 0) > 0;
        }
        return true;
      })
      .map((product) => {
        const stockCount = product.deliveryMode === "STOCK_LINES"
          ? stockByProductId.get(product.id) || 0
          : (apiStockByProductId.get(product.id) ?? null);
        const isUsd = ["USD", "USDT"].includes(String(product.currency || "VND").toUpperCase());
        const priceVnd = isUsd ? Math.round(Number(product.price || 0) * usdVndRate) : Math.round(Number(product.price || 0));
        const priceUsd = isUsd ? Number(product.price || 0) : Number((priceVnd / usdVndRate).toFixed(2));

        return {
          id: product.id,
          code: product.code,
          name: product.name,
          description: product.description || "",
          note: product.note || "",
          translations: productTranslations?.[product.id] || {},
          price: product.price,
          priceVnd,
          priceUsd,
          vipPrice: product.vipPrice,
          currency: product.currency || "VND",
          deliveryMode: product.deliveryMode,
          imageUrl: product.imageUrl || null,
          categoryId: product.categoryId,
          categoryName: product.category?.name || "Khác",
          categoryIcon: product.category?.icon || "",
          iconSlug: iconOverrides[product.id] || null,
          stockCount,
          soldCount: (soldByProductId.get(product.id) || 0) + (Number(product.soldFake) || 0),
          inStock: isProductInStock(product, stockCount),
          purchaseRequirements: getApiPurchaseRequirements(product),
          quantityTiers: Array.isArray(qtyMap[product.id]) ? qtyMap[product.id] : [],
          createdAt: product.createdAt,
        };
      });

    const countByCat = new Map();
    for (const p of visibleProducts) {
      if (p.categoryId) countByCat.set(p.categoryId, (countByCat.get(p.categoryId) || 0) + 1);
    }

    const apiKeyProfiles = (rawProfiles || [])
      .filter((p) => p.enabled !== false && p.shopEnabled !== false && p.configured)
      .map((p) => ({
        profileId: p.profileId,
        name: p.profileName,
        usdPerMtoken: Number(p.usdPerMtoken) || 0,
        maxBuyTokens: Number(p.maxBuyTokens) || MAX_BUY_TOKENS,
        defaultRpm: Number(p.rpm) || 100,
        defaultValidDays: Number(p.validDays) || 0,
        buyPresetsM: Array.isArray(p.buyPresetsM) && p.buyPresetsM.length ? p.buyPresetsM : DEFAULT_BUY_PRESETS_M,
        rpmPresets: Array.isArray(p.rpmPresets) && p.rpmPresets.length ? p.rpmPresets : DEFAULT_RPM_PRESETS,
        daysPresets: Array.isArray(p.daysPresets) && p.daysPresets.length ? p.daysPresets : DEFAULT_DAYS_PRESETS,
        rpmIncluded: Number(p.rpmIncluded) || 100,
        rpmSurchargePct: Number(p.rpmSurchargePct) || 0,
        daySurchargePct: Number(p.daySurchargePct) || 0,
        noExpiryMult: Number(p.noExpiryMult) || 1,
        models: Array.isArray(p.models) ? p.models : [],
      }));

    const flashSales = (openFlashSales || []).map((s) => ({
      id: s.id,
      productId: s.productId,
      productName: s.productName,
      discountPct: s.discountPct,
      maxSlots: s.maxSlots,
      slotsLeft: s.maxSlots > 0 ? Math.max(0, s.maxSlots - (s.acceptedCount || 0)) : null,
      guideText: s.guideText || null,
      totalDiscount: Boolean(s.totalDiscount),
      status: s.status,
    }));

    const referral = refCfg?.referralEnabled
      ? {
          enabled: true,
          inviteTokenEnabled: Boolean(refCfg.inviteTokenEnabled),
          inviteReferrerMinTokens: refCfg.inviteReferrerMinTokens,
          inviteReferrerMaxTokens: refCfg.inviteReferrerMaxTokens,
          inviteReferrerKeyDays: refCfg.inviteReferrerKeyDays,
          inviteTokenAmount: refCfg.inviteTokenAmount,
          inviteTokenDays: refCfg.inviteTokenDays,
          milestoneEnabled: Boolean(refCfg.milestoneEnabled),
          milestone5Tokens: refCfg.milestone5Tokens,
          milestone10Tokens: refCfg.milestone10Tokens,
          milestone20Tokens: refCfg.milestone20Tokens,
          dailyTopEnabled: Boolean(refCfg.dailyTopEnabled),
          dailyTop1Tokens: refCfg.dailyTop1Tokens,
          dailyTop2Tokens: refCfg.dailyTop2Tokens,
          dailyTop3Tokens: refCfg.dailyTop3Tokens,
          pointJoinChannel: refCfg.pointJoinChannel,
          pointPurchase: refCfg.pointPurchase,
          tokenPerPoint: refCfg.tokenPerPoint,
        }
      : { enabled: false };

    const responseData = {
      shop: {
        name: settings.SHOP_NAME || process.env.SHOP_NAME || "VIESOP",
        currency: "USD",
        usdVndRate,
        bannerText: settings.SHOP_BANNER_TEXT || null,
        supportUsername: settings.SHOP_SUPPORT_USERNAME || process.env.ADMIN_TELEGRAM || null,
        botUsername: process.env.TELEGRAM_BOT_USERNAME || botProfile?.username || null,
        miniAppUrl: miniAppUrl || null,
        payments: {
          vietqr: true,
          wallet: true,
          cryptoNetworks: getEnabledCryptoNetworks(),
        },
      },
      categories: categories.map((category) => ({
        id: category.id,
        name: category.name,
        icon: category.icon,
        iconEmojiId: category.iconEmojiId || null,
        productCount: countByCat.get(category.id) ?? 0,
      })),
      products: visibleProducts,
      flashSales,
      apiKeyProfiles,
      referral,
    };

    _catalogCache = { data: responseData, ts: Date.now(), ver: currentVer };
    res.json(responseData);
  } catch (error) {
    console.error("Catalog API error:", error);
    const body = { message: "Không thể tải dữ liệu sản phẩm. Vui lòng thử lại sau." };
    // Lộ chi tiết lỗi chỉ khi token admin nằm trong header, không đưa secret vào URL/log.
    const secret = configuredAdminSecret();
    if (secret && secretEquals(adminTokenFromRequest(req), secret)) {
      body.error = error?.message || String(error);
      body.stack = String(error?.stack || "").split("\n").slice(0, 6);
    }
    res.status(500).json(body);
  }
});

// Seed endpoint (protected by admin secret)
app.post("/admin/seed", async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  if (String(process.env.ALLOW_ADMIN_SEED || "false").toLowerCase() !== "true") {
    return res.status(403).json({ error: "Seed endpoint đang bị khóa. Chỉ mở tạm bằng ALLOW_ADMIN_SEED=true." });
  }

  try {
    res.write("🌱 Starting seed...\n\n");

    // Seed data — categories matching shop layout
    const categories = [
      { name: 'ADOBE',         icon: '🎨', order: 1  },
      { name: 'CANVA',         icon: '🎨', order: 2  },
      { name: 'CAPCUT PRO',    icon: '✂️', order: 3  },
      { name: 'CHATGPT',       icon: '🤖', order: 4  },
      { name: 'CLAUDE AI',     icon: '🧠', order: 5  },
      { name: 'Cursor AI',     icon: '💻', order: 6  },
      { name: 'Elenven',       icon: '🎵', order: 7  },
      { name: 'GAMMA AI',      icon: '✨', order: 8  },
      { name: 'GEMINI AI',     icon: '✨', order: 9  },
      { name: 'GROK SUPER',    icon: '🔮', order: 10 },
      { name: 'HEYGEN AI',     icon: '👤', order: 11 },
      { name: 'HIGGFIELD PLAN',icon: '🏔️', order: 12 },
      { name: 'KLING',         icon: '🎬', order: 13 },
      { name: 'OpenArt AI',    icon: '🖼️', order: 14 },
      { name: 'SUNO AI',       icon: '🎵', order: 15 },
      { name: 'VEO3 ULTRA',    icon: '🎬', order: 16 },
      { name: 'viewmax',       icon: '📺', order: 17 },
    ];

    const products = [
      { category: 'ADOBE',         code: 'ADOBE001',   name: 'Adobe Creative Cloud 1 Tháng',   price: 0 },
      { category: 'CANVA',         code: 'CANVA001',   name: 'Canva Pro 1 Tháng',               price: 0 },
      { category: 'CAPCUT PRO',    code: 'CAP001',     name: 'CapCut Pro 1 Tháng',              price: 0 },
      { category: 'CHATGPT',       code: 'GPT001',     name: 'ChatGPT Plus 1 Tháng',            price: 0 },
      { category: 'CHATGPT',       code: 'GPT002',     name: 'ChatGPT Team 3 Tháng',            price: 0 },
      { category: 'CLAUDE AI',     code: 'CLAUDE001',  name: 'Claude Pro 1 Tháng',              price: 0 },
      { category: 'Cursor AI',     code: 'CURSOR001',  name: 'Cursor Pro 1 Tháng',              price: 0 },
      { category: 'Elenven',       code: 'ELEV001',    name: 'ElevenLabs Starter 1 Tháng',      price: 0 },
      { category: 'GAMMA AI',      code: 'GAMMA001',   name: 'Gamma AI Plus 1 Tháng',           price: 0 },
      { category: 'GEMINI AI',     code: 'GEMINI001',  name: 'Gemini Advanced 1 Tháng',         price: 0 },
      { category: 'GROK SUPER',    code: 'GROK001',    name: 'Grok Super 1 Tháng',              price: 0 },
      { category: 'HEYGEN AI',     code: 'HEYGEN001',  name: 'HeyGen Basic 1 Tháng',            price: 0 },
      { category: 'HIGGFIELD PLAN',code: 'HIGG001',    name: 'Higgfield Plan 1 Tháng',          price: 0 },
      { category: 'KLING',         code: 'KLING001',   name: 'Kling AI Pro 1 Tháng',            price: 0 },
      { category: 'OpenArt AI',    code: 'OPENART001', name: 'OpenArt AI Pro 1 Tháng',          price: 0 },
      { category: 'SUNO AI',       code: 'SUNO001',    name: 'Suno AI Pro 1 Tháng',             price: 0 },
      { category: 'VEO3 ULTRA',    code: 'VEO001',     name: 'Veo3 Ultra 1 Tháng',              price: 0 },
      { category: 'viewmax',       code: 'VIEW001',    name: 'Viewmax Premium 1 Tháng',         price: 0 },
    ];

    res.write("🗑️  Deleting old data (orders, stock, products, categories)...\n");
    await prisma.order.deleteMany();
    await prisma.stockItem.deleteMany();
    await prisma.product.deleteMany();
    await prisma.category.deleteMany();
    res.write("✅ Old data deleted\n\n");

    res.write("📁 Creating categories...\n");
    for (const cat of categories) {
      await prisma.category.create({ data: cat });
      res.write(`   ✅ ${cat.icon} ${cat.name}\n`);
    }
    res.write("\n");

    res.write("📦 Creating products...\n");
    for (const prod of products) {
      const category = await prisma.category.findUnique({ where: { name: prod.category } });
      const adminUsername = process.env.ADMIN_TELEGRAM || "admin";
      await prisma.product.create({
        data: {
          code: prod.code,
          name: prod.name,
          price: prod.price,
          deliveryMode: 'TEXT',
          payload: `Liên hệ Admin @${adminUsername}`,
          categoryId: category.id,
          currency: 'VND',
          isActive: true,
        }
      });
      res.write(`   ✅ ${prod.name} (${prod.price.toLocaleString()}đ)\n`);
    }

    invalidateCategoryCache();
    res.write(`\n🎉 Seed completed!\n`);
    res.write(`📊 Created ${categories.length} categories and ${products.length} products\n`);
    res.end();
  } catch (e) {
    console.error("Seed error:", e);
    res.write(`\n❌ Seed failed: ${e.message}\n`);
    res.status(500).end();
  }
});

// Seed fake orders for testing
app.post("/admin/seed-orders", async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  if (String(process.env.ALLOW_ADMIN_SEED || "false").toLowerCase() !== "true") {
    return res.status(403).json({ error: "Seed endpoint đang bị khóa. Chỉ mở tạm bằng ALLOW_ADMIN_SEED=true." });
  }
  try {
    const products = await prisma.product.findMany({ where: { isActive: true }, take: 10 });
    if (!products.length) return res.json({ error: "No products found. Run /admin/seed first." });

    const statuses = ["PENDING", "PAID", "DELIVERED", "DELIVERED", "DELIVERED", "CANCELED"];
    const methods = ["vietqr", "wallet"];
    const fakeUsers = [
      { telegramId: "111111111", chatId: "111111111", name: "Nguyễn Văn A" },
      { telegramId: "222222222", chatId: "222222222", name: "Trần Thị B" },
      { telegramId: "333333333", chatId: "333333333", name: "Lê Minh C" },
      { telegramId: "444444444", chatId: "444444444", name: "Phạm Thị D" },
      { telegramId: "555555555", chatId: "555555555", name: "Hoàng Văn E" },
    ];

    const prices = [49000, 99000, 149000, 199000, 299000, 399000, 499000];
    let created = 0;

    for (let i = 0; i < 30; i++) {
      const product = products[i % products.length];
      const user = fakeUsers[i % fakeUsers.length];
      const status = statuses[i % statuses.length];
      const method = methods[i % methods.length];
      const price = prices[i % prices.length];
      const daysAgo = Math.floor(i / 3);
      const createdAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);

      await prisma.order.create({
        data: {
          odelegramId: user.telegramId,
          chatId: user.chatId,
          productId: product.id,
          quantity: 1,
          amount: price,
          discount: 0,
          finalAmount: price,
          currency: "VND",
          status,
          paymentMethod: method,
          paymentRef: status !== "PENDING" ? `TEST${Date.now()}${i}` : null,
          createdAt,
        },
      });
      created++;
    }

    res.json({ success: true, created, message: `Đã tạo ${created} đơn hàng test` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * TRẦN QUÉT của webhook IPN và của lưới huỷ 60 giây — đặt TÊN riêng chứ không dùng
 * lại hằng của bank-poller.
 *
 * Vì sao phải là trần theo THỜI GIAN (xem `orderCancelCutoff` bên dưới) chứ không phải
 * một con số: cửa sổ đếm-số-dòng là thứ đã làm hỏng cả poller lẫn webhook. Nhưng trần
 * vẫn phải có — một shop tồn đọng hàng chục nghìn đơn PENDING thì mỗi cú webhook kéo
 * hết về là tự làm sập chính mình. Chạm trần thì `warnIfScanTruncated` kêu to.
 *
 * Lấy ĐÚNG hai con số của bank-poller (`ACTIVE_ORDER_SCAN_MAX` / `EXPIRE_SWEEP_MAX`):
 * các đường này khớp và huỷ CÙNG một tập đơn, nên nhìn thấy hai tập KHÁC NHAU là một
 * đơn được webhook xác nhận rồi bị poller huỷ ở tick kế tiếp (hoặc ngược lại). Nếu
 * muốn đổi, đổi cả hai nơi cùng lúc.
 */
const IPN_MATCH_SCAN_MAX = 1000;
const EXPIRE_SWEEP_MAX = 200;

/**
 * Crypto Pay (Crypto Bot) Webhook
 * Official doc: https://help.send.tg/en/articles/10279948-crypto-pay-api
 * URL: https://your-domain.com/webhook/cryptopay
 * Header: crypto-pay-api-signature
 */
const cryptopayWebhookPaths = Array.from(new Set([
  "/webhook/cryptopay",
  ...(process.env.WEBHOOK_SECRET_PATH ? [`/${process.env.WEBHOOK_SECRET_PATH.replace(/^\//, "")}`] : []),
]));

app.post(cryptopayWebhookPaths, express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}), async (req, res) => {
  try {
    const signature = req.headers["crypto-pay-api-signature"];
    if (!verifyCryptoPayWebhook(req.rawBody, signature)) {
      console.warn("⚠️ Crypto Pay webhook: Chữ ký không hợp lệ (Invalid signature)");
      return res.status(401).json({ ok: false, error: "Invalid signature" });
    }

    const update = req.body;
    if (!update || update.update_type !== "invoice_paid") {
      return res.json({ ok: true, message: "Ignored non-paid update" });
    }

    const invoice = update.payload;
    if (!invoice || !invoice.invoice_id) {
      return res.status(400).json({ ok: false, error: "Missing invoice payload" });
    }

    console.log(`📥 Crypto Pay Webhook: invoice_paid #${invoice.invoice_id} - ${invoice.amount} ${invoice.asset || "USDT"}`);

    const result = await processCryptoPayInvoicePaid({
      invoice,
      prisma,
      telegram: bot?.telegram,
    });

    return res.json({ ok: true, result });
  } catch (err) {
    console.error("Crypto Pay webhook error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * IPN Webhook - Tự động xác nhận chuyển khoản
 * Hỗ trợ: Casso, SePay, hoặc custom webhook
 *
 * Cấu hình trong ngân hàng hoặc service:
 * URL: https://your-domain.com/webhook/ipn
 * Method: POST
 * Header: secure-token: YOUR_IPN_SECRET_TOKEN
 */
app.post("/webhook/ipn", express.json(), async (req, res) => {
  try {
    console.log("📥 IPN Webhook received:", JSON.stringify(req.body).slice(0, 200));

    // Verify webhook signature. SePay key ưu tiên đọc từ Setting DB (web admin) → ENV.
    const provider = req.query.provider || "casso";
    const sepayKey = provider === "sepay" ? await getSepayApiKey().catch(() => "") : "";
    try {
      verifyIPNWebhook(req, provider, { sepayKey });
    } catch (verifyErr) {
      console.error("IPN webhook verification failed:", verifyErr.message);
      return res.status(401).json({ success: false, message: verifyErr.message });
    }

    if ((Array.isArray(req.body?.TranList) && req.body.TranList.length) || (Array.isArray(req.body?.transactions) && req.body.transactions.length)) {
      const items = parseIPNItems(req.body, provider).filter((item) => item.amount && item.content);

      if (!items.length) {
        console.log("MBBank IPN missing usable transactions");
        return res.json({ success: false, message: "Missing data" });
      }

      // H3: chống xử lý lại. Nhà cung cấp IPN gửi lại webhook khi timeout, và
      // bank-poller có thể đã xử lý cùng giao dịch 15s trước — xử lý hai lần là
      // cộng ví hai lần / giao hàng hai lần.
      const freshItems = await filterUnprocessed(items);
      if (!freshItems.length) {
        console.log("IPN: moi giao dich trong batch da duoc xu ly truoc do");
        return res.json({ success: true, message: "Already processed" });
      }

      const batchResults = [];
      itemLoop:
      for (const item of freshItems) {
        const { amount, content } = item;
        // Dùng eventKey (không phải transactionId thô) làm paymentRef để lần sau
        // tra `batchAlreadyProcessed` khớp được — giống bank-poller.
        const eventKey = buildEventKey(item);
        const upperContent = (content || "").toUpperCase().replace(/\s+/g, "");
        console.log(`MBBank IPN: ${amount} | ${upperContent} | ${eventKey}`);

        const depositInfo = parseDepositContent(content);
        if (depositInfo) {
          const pendingDeposit = await findPendingDeposit(depositInfo.telegramId, depositInfo.transactionIdSuffix);
          if (pendingDeposit && bankAmountsMatch(amount, pendingDeposit.amount)) {
            const eventClaim = await claimPaymentEvent(eventKey, {
              kind: "BANK_DEPOSIT",
              targetId: pendingDeposit.id,
              metadata: { amount, content, source: "ipn_batch" },
            });
            if (eventClaim.conflict) continue itemLoop;
            const result = await confirmDeposit(pendingDeposit.id, eventKey);
            if (result.success) {
              await completePaymentEvent(eventKey, { status: "PROCESSED" }).catch(() => {});
              markKeysProcessed([eventKey]);
              await bot.clearPaymentMessages?.(depositInfo.telegramId, `deposit:${pendingDeposit.id}`);
              try {
                await bot.telegram.sendMessage(
                  depositInfo.telegramId,
                  `✅ *NẠP TIỀN THÀNH CÔNG*\n\n` +
                  `💰 Số tiền: +${amount.toLocaleString()}đ\n` +
                  `💵 Số dư mới: ${result.newBalance.toLocaleString()}đ\n\n` +
                  `Cảm ơn bạn đã nạp tiền!`,
                  { parse_mode: "Markdown" }
                );
              } catch (e) {
                console.log("Could not notify user:", e.message);
              }

              sendLog("DEPOSIT", `✅ *TIỀN VÀO VÍ*\n👤 User: \`${depositInfo.telegramId}\`\n💰 Số tiền: +${amount.toLocaleString()}đ\n💵 Số dư mới: ${result.newBalance.toLocaleString()}đ`);
              batchResults.push({ success: true, type: "deposit", walletBalance: result.newBalance });
              continue itemLoop;
            }
            const freshTx = await prisma.walletTransaction.findUnique({ where: { id: pendingDeposit.id } }).catch(() => null);
            if (freshTx?.status !== "SUCCESS") {
              await releasePaymentEvent(eventKey, { kind: "BANK_DEPOSIT", targetId: pendingDeposit.id }).catch(() => {});
            }
          }
        }

        // CÙNG một luật cửa sổ với bank-poller — xem `orderCancelCutoff` trong
        // payment/vietqr.js. Chỗ này từng là `take: 50` xếp mới-nhất-trước, tức bản
        // sao đúng cái lỗi đã sửa trong poller: tồn đọng vượt 50 đơn thì (a) giao dịch
        // IPN cho một đơn cũ hơn không bao giờ khớp được — tiền đã vào tài khoản shop
        // mà đơn cứ hết hạn, và (b) vòng huỷ bên dưới cũng không với tới đơn cũ nên
        // tồn đọng chỉ tăng, càng đẩy đơn thật ra xa cửa sổ. Hai lỗi tự khuếch đại.
        const cancelCutoff = orderCancelCutoff();
        const [matchableOrders, expiredOrders] = await Promise.all([
          prisma.order.findMany({
            where: { status: "PENDING", paymentMethod: "vietqr", createdAt: { gte: cancelCutoff } },
            orderBy: { createdAt: "desc" },
            take: IPN_MATCH_SCAN_MAX,
          }),
          prisma.order.findMany({
            where: { status: "PENDING", paymentMethod: "vietqr", createdAt: { lt: cancelCutoff } },
            orderBy: { createdAt: "asc" },
            take: EXPIRE_SWEEP_MAX,
          }),
        ]);
        warnIfScanTruncated("đơn VietQR IPN cần khớp", matchableOrders.length, IPN_MATCH_SCAN_MAX, "webhook/ipn");
        warnIfScanTruncated("đơn VietQR IPN quá hạn cần huỷ", expiredOrders.length, EXPIRE_SWEEP_MAX, "webhook/ipn");

        // KHỚP TRƯỚC. Đơn vừa quá hạn nhưng còn trong dải ân hạn vẫn nằm ở đây, nên
        // một lệnh chuyển tới muộn vẫn được ghi nhận thay vì bị huỷ trước.
        for (const order of matchableOrders) {
          const shortId = order.id.slice(-8).toUpperCase();
          if (upperContent.includes(`SHOP${shortId}`)) {
            if (bankAmountsMatch(amount, order.finalAmount)) {
              const eventClaim = await claimPaymentEvent(eventKey, {
                kind: "BANK_ORDER",
                targetId: order.id,
                metadata: { amount, content, source: "ipn_batch" },
              });
              if (eventClaim.conflict) continue itemLoop;
              // Atomic gate: chỉ claim PAID nếu vẫn PENDING. Nếu poller đã claim trước
              // thì skip — nó sẽ tự deliver, ta không cần làm gì.
              const claimed = await prisma.order.updateMany({
                where: { id: order.id, status: "PENDING" },
                data: {
                  status: "PAID",
                  paymentRef: eventKey || order.paymentRef,
                },
              });
              if (claimed.count === 0) {
                const freshOrder = await prisma.order.findUnique({ where: { id: order.id } }).catch(() => null);
                if (isOrderSettledBy(freshOrder, eventKey)) {
                  await completePaymentEvent(eventKey, { status: "PROCESSED" }).catch(() => {});
                  batchResults.push({ success: true, orderId: order.id, alreadyProcessed: true });
                  continue itemLoop;
                }
                await releasePaymentEvent(eventKey, { kind: "BANK_ORDER", targetId: order.id }).catch(() => {});
                continue;
              }
              await completePaymentEvent(eventKey, { status: "PROCESSED" }).catch(() => {});
              markKeysProcessed([eventKey]);

              sendLog("ORDER", `✅ *ĐƠN HÀNG ĐÃ THANH TOÁN*\n📦 Order ID: \`${order.id}\`\n💰 Số tiền: ${order.finalAmount.toLocaleString()}đ`);
              await bot.clearPaymentMessages?.(order.chatId || order.odelegramId, `order:${order.id}`);
              const updatedOrder = await prisma.order.findUnique({ where: { id: order.id } });
              await deliverOrder({ prisma, telegram: bot.telegram, order: updatedOrder });
              batchResults.push({ success: true, orderId: order.id });
              continue itemLoop;
            }
          }
        }

        // HUỶ SAU — chỉ tới được đây khi giao dịch này không khớp đơn nào (mọi
        // nhánh khớp đều `continue itemLoop`). Đơn trong dải ân hạn KHÔNG nằm ở đây
        // vì chúng vẫn thuộc matchableOrders, nên không bị huỷ trước khi kịp khớp.
        for (const order of expiredOrders) {
          // Atomic gate: chỉ cancel khi vẫn ở PENDING — tránh ghi đè trạng thái
          // PAID/DELIVERED đã được bank-poller xử lý song song.
          const cx = await prisma.order.updateMany({
            where: { id: order.id, status: "PENDING" },
            data: { status: "CANCELED" },
          });
          if (cx.count > 0 && order.couponId) {
            await releaseOrderCoupon(order.id).catch(() => {});
          }
        }

        // Tới được đây nghĩa là giao dịch này không khớp đơn nào VÀ không khớp lượt
        // nạp ví nào. Nếu nội dung có mã đơn thì đây là tiền thật đang treo.
        await alertUnmatchedBankTransfer({ eventKey, upperContent, amount });
      }

      if (batchResults.length) {
        return res.json({ success: true, results: batchResults });
      }

      console.log("No matching MBBank transaction found");
      return res.json({ success: true, message: "No matching transaction" });
    }

    // Parse IPN data
    const single = parseIPNData(req.body, provider);
    const { amount, content } = single;

    if (!amount || !content) {
      console.log("❌ Missing amount or content in IPN");
      return res.json({ success: false, message: "Missing data" });
    }

    // H3: cùng lý do như nhánh batch — webhook gửi lại hoặc poller đã xử lý.
    const eventKey = buildEventKey(single);
    const [fresh] = await filterUnprocessed([single]);
    if (!fresh) {
      console.log(`IPN: giao dich ${eventKey} da duoc xu ly truoc do`);
      return res.json({ success: true, alreadyProcessed: true });
    }

    console.log(`💰 IPN: ${amount}đ | Content: ${content} | TID: ${eventKey}`);

    const upperContent = (content || "").toUpperCase().replace(/\s+/g, "");

    // === CHECK FOR WALLET DEPOSIT (NAP format) ===
    const depositInfo = parseDepositContent(content);
    if (depositInfo) {
      console.log(`💳 Deposit detected: User ${depositInfo.telegramId}, TX suffix ${depositInfo.transactionIdSuffix}`);

      const pendingDeposit = await findPendingDeposit(depositInfo.telegramId, depositInfo.transactionIdSuffix);

      if (pendingDeposit) {
        // Verify amount using the configured VND tolerance (exact by default).
        if (bankAmountsMatch(amount, pendingDeposit.amount)) {
          const eventClaim = await claimPaymentEvent(eventKey, {
            kind: "BANK_DEPOSIT",
            targetId: pendingDeposit.id,
            metadata: { amount, content, source: "ipn_single" },
          });
          if (eventClaim.conflict) return res.json({ success: true, alreadyProcessed: true });
          const result = await confirmDeposit(pendingDeposit.id, eventKey);

          if (result.success) {
            await completePaymentEvent(eventKey, { status: "PROCESSED" }).catch(() => {});
            markKeysProcessed([eventKey]);
            console.log(`✅ Wallet deposit confirmed: User ${depositInfo.telegramId}, Amount ${amount}, New balance ${result.newBalance}`);
            await bot.clearPaymentMessages?.(depositInfo.telegramId, `deposit:${pendingDeposit.id}`);

            // Notify user
            try {
              await bot.telegram.sendMessage(
                depositInfo.telegramId,
                `✅ *NẠP TIỀN THÀNH CÔNG*\n\n` +
                `💰 Số tiền: +${amount.toLocaleString()}đ\n` +
                `💵 Số dư mới: ${result.newBalance.toLocaleString()}đ\n\n` +
                `Cảm ơn bạn đã nạp tiền!`,
                { parse_mode: "Markdown" }
              );
            } catch (e) {
              console.log("Could not notify user:", e.message);
            }

            sendLog("DEPOSIT", `✅ *TIỀN VÀO VÍ*\n👤 User: \`${depositInfo.telegramId}\`\n💰 Số tiền: +${amount.toLocaleString()}đ\n💵 Số dư mới: ${result.newBalance.toLocaleString()}đ`);

            return res.json({ success: true, type: "deposit", walletBalance: result.newBalance });
          }
          const freshTx = await prisma.walletTransaction.findUnique({ where: { id: pendingDeposit.id } }).catch(() => null);
          if (freshTx?.status !== "SUCCESS") {
            await releasePaymentEvent(eventKey, { kind: "BANK_DEPOSIT", targetId: pendingDeposit.id }).catch(() => {});
          }
        } else {
          console.log(`⚠️ Deposit amount mismatch: Expected ${pendingDeposit.amount}, got ${amount}`);
        }
      }
    }

    // === CHECK FOR ORDER PAYMENT (SHOP format) ===
    // Find matching pending order
    // Cùng MỘT luật cửa sổ với bank-poller và nhánh batch ở trên — xem
    // `orderCancelCutoff` trong payment/vietqr.js. Chỗ này từng là `take: 50` xếp
    // mới-nhất-trước: tồn đọng vượt 50 đơn thì giao dịch IPN cho một đơn cũ hơn
    // không bao giờ khớp, và vòng huỷ cũng không với tới đơn cũ nên tồn đọng chỉ tăng.
    const singleCancelCutoff = orderCancelCutoff();
    const [matchableOrders, expiredOrders] = await Promise.all([
      prisma.order.findMany({
        where: { status: "PENDING", paymentMethod: "vietqr", createdAt: { gte: singleCancelCutoff } },
        orderBy: { createdAt: "desc" },
        take: IPN_MATCH_SCAN_MAX,
      }),
      prisma.order.findMany({
        where: { status: "PENDING", paymentMethod: "vietqr", createdAt: { lt: singleCancelCutoff } },
        orderBy: { createdAt: "asc" },
        take: EXPIRE_SWEEP_MAX,
      }),
    ]);
    warnIfScanTruncated("đơn VietQR IPN cần khớp", matchableOrders.length, IPN_MATCH_SCAN_MAX, "webhook/ipn single");
    warnIfScanTruncated("đơn VietQR IPN quá hạn cần huỷ", expiredOrders.length, EXPIRE_SWEEP_MAX, "webhook/ipn single");

    let matchedOrder = null;

    // KHỚP TRƯỚC. Đơn đã quá hạn trả nhưng còn trong dải ân hạn vẫn nằm ở đây, nên
    // một lệnh chuyển tới trễ vài phút vẫn cứu được đơn thay vì để nó bị huỷ.
    for (const order of matchableOrders) {
      // Match by content — yêu cầu prefix SHOP để tránh false-match với content khác.
      const shortId = order.id.slice(-8).toUpperCase();
      // Also verify amount using the configured VND tolerance.
      if (upperContent.includes(`SHOP${shortId}`) && bankAmountsMatch(amount, order.finalAmount)) {
        matchedOrder = order;
        break;
      }
    }

    // HUỶ SAU, và chỉ khi giao dịch này không khớp đơn nào. Huỷ trước khi khớp thì
    // một lệnh chuyển tới sau mốc hết hạn vài chục giây sẽ gặp đơn đã CANCELED: tiền
    // đã vào tài khoản shop mà không đường tự động nào cứu được.
    if (!matchedOrder) {
      for (const order of expiredOrders) {
        // Atomic gate + release coupon nếu được claim cancel
        const cx = await prisma.order.updateMany({
          where: { id: order.id, status: "PENDING" },
          data: { status: "CANCELED" },
        });
        if (cx.count > 0 && order.couponId) {
          await releaseOrderCoupon(order.id).catch(() => {});
        }
      }
    }

    if (!matchedOrder) {
      console.log("⚠️ No matching order or deposit found for IPN");
      // Nếu nội dung CÓ mã đơn thì đây là tiền thật không gán được vào đâu — báo
      // admin hoàn tiền thay vì trả "No matching transaction" rồi quên.
      await alertUnmatchedBankTransfer({ eventKey, upperContent, amount });
      return res.json({ success: true, message: "No matching transaction" });
    }

    console.log(`✅ Matched order: ${matchedOrder.id}`);

    const eventClaim = await claimPaymentEvent(eventKey, {
      kind: "BANK_ORDER",
      targetId: matchedOrder.id,
      metadata: { amount, content, source: "ipn_single" },
    });
    if (eventClaim.conflict) {
      return res.json({ success: true, orderId: matchedOrder.id, alreadyProcessed: true });
    }

    // Atomic claim — chỉ deliver nếu vẫn PENDING. Nếu đã được poller/manual scan
    // xử lý thì skip để tránh ghi đè status DELIVERED → PAID.
    const claimed = await prisma.order.updateMany({
      where: { id: matchedOrder.id, status: "PENDING" },
      data: {
        status: "PAID",
        paymentRef: eventKey || matchedOrder.paymentRef,
      },
    });

    if (claimed.count === 0) {
      const freshOrder = await prisma.order.findUnique({ where: { id: matchedOrder.id } }).catch(() => null);
      if (isOrderSettledBy(freshOrder, eventKey)) {
        await completePaymentEvent(eventKey, { status: "PROCESSED" }).catch(() => {});
        return res.json({ success: true, orderId: matchedOrder.id, alreadyProcessed: true });
      }
      await releasePaymentEvent(eventKey, { kind: "BANK_ORDER", targetId: matchedOrder.id }).catch(() => {});
      return res.status(409).json({ success: false, message: "Order state changed before payment claim" });
    }
    await completePaymentEvent(eventKey, { status: "PROCESSED" }).catch(() => {});
    markKeysProcessed([eventKey]);

    sendLog("ORDER", `✅ *ĐƠN HÀNG ĐÃ THANH TOÁN*\n📦 Order ID: \`${matchedOrder.id}\`\n💰 Số tiền: ${matchedOrder.finalAmount.toLocaleString()}đ`);
    await bot.clearPaymentMessages?.(matchedOrder.chatId || matchedOrder.odelegramId, `order:${matchedOrder.id}`);

    // Deliver order
    const updatedOrder = await prisma.order.findUnique({ where: { id: matchedOrder.id } });
    await deliverOrder({ prisma, telegram: bot.telegram, order: updatedOrder });

    console.log(`📦 Order ${matchedOrder.id} delivered automatically`);

    res.json({ success: true, orderId: matchedOrder.id });
  } catch (err) {
    console.error("IPN webhook error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * Vòng huỷ đơn quá hạn chạy mỗi 60 giây — LƯỚI CUỐI, độc lập với bank-poller,
 * crypto-poller và webhook IPN.
 *
 * ⚠️ Đây là chỗ dễ phá hỏng dải ân hạn nhất trong cả repo, và nó đã từng phá: hàm
 * này từng tự tính `tenMinutesAgo` và lọc crypto bằng `isCryptoOrderExpired`. Cả hai
 * đều là mốc "đã quá hạn TRẢ", không phải mốc "đáng huỷ". Ba đường kia có ân hạn
 * 15/10 phút mà lưới cuối chạy mỗi phút thì đơn bị huỷ ở phút 11 — trước khi giao
 * dịch tới trễ kịp khớp. Tiền đã vào tài khoản shop, đơn CANCELED, không giao key,
 * và chuyển khoản ngân hàng thì không đảo ngược được. Ân hạn ở ba nơi kia thành
 * trang trí.
 *
 * Luật vì thế phải GIỐNG HỆT: `orderCancelCutoff()` cho đơn ngân hàng/ví và
 * `!isCryptoOrderMatchable()` cho đơn crypto — hai hàm mà poller và IPN đang dùng.
 * Một mốc huỷ thứ tư tự viết ở đây là một đơn vừa được khớp vừa bị huỷ.
 */
let _cancelExpiredOrdersRunning = false;
async function cancelExpiredOrders() {
  if (_cancelExpiredOrdersRunning) return;
  _cancelExpiredOrdersRunning = true;
  try {
    const now = Date.now();
    // Cùng mốc với bank-poller/IPN: chỉ đơn tạo TRƯỚC mốc này mới đáng huỷ.
    const cancelCutoff = orderCancelCutoff(now);

    // Lấy danh sách trước để biết đơn nào có coupon cần release
    const pendingList = await prisma.order.findMany({
      where: {
        status: "PENDING",
      },
      select: { id: true, couponId: true, paymentMethod: true, createdAt: true, expiresAt: true },
      orderBy: { createdAt: "asc" },
      take: EXPIRE_SWEEP_MAX,
    });
    warnIfScanTruncated("đơn PENDING chờ lưới huỷ 60s", pendingList.length, EXPIRE_SWEEP_MAX, "cancelExpiredOrders");
    const expiredList = pendingList.filter((order) => {
      if (order.paymentMethod === "cryptopay") {
        return order.expiresAt ? new Date(order.expiresAt) < new Date(now) : false;
      }
      // Crypto có `expiresAt` riêng theo tỷ giá/mạng nên hỏi đúng hàm của nó; phủ định
      // `isCryptoOrderMatchable` chính là "đã trôi qua dải ân hạn".
      if (isCryptoPaymentMethod(order.paymentMethod)) return !isCryptoOrderMatchable(order, now);
      return new Date(order.createdAt) < cancelCutoff;
    });
    if (!expiredList.length) return;

    // Cancel + release coupon THEO TỪNG ĐƠN
    const results = await Promise.allSettled(
      expiredList.map(async (o) => {
        if (isWalletPaymentMethod(o.paymentMethod)) {
          const settlement = await promoteSettledWalletOrder(o.id, prisma).catch((error) => {
            console.error(`[expiration] recover wallet order ${o.id} failed:`, error.message);
            return null;
          });
          if (settlement?.settled) return 0;
        }
        const cx = await prisma.order.updateMany({
          where: { id: o.id, status: "PENDING" },
          data: { status: "CANCELED" },
        });
        if (cx.count > 0 && o.couponId) {
          await releaseOrderCoupon(o.id).catch(() => {});
        }
        return cx.count;
      })
    );
    const cancelledCount = results.reduce((n, r) => n + (r.status === "fulfilled" ? r.value : 0), 0);

    if (cancelledCount > 0) {
      console.log(`⏰ Cancelled ${cancelledCount} expired orders`);
    }
  } finally {
    _cancelExpiredOrdersRunning = false;
  }
}

// Process due scheduled broadcasts (chạy mỗi phút)
let _processingScheduled = false;
async function processScheduledBroadcasts() {
  if (_processingScheduled) return;
  _processingScheduled = true;
  try {
    const due = await prisma.scheduledBroadcast.findMany({
      where: { status: "SCHEDULED", scheduledAt: { lte: new Date() } },
      orderBy: { scheduledAt: "asc" },
      take: 5,
    });
    for (const job of due) {
      // Atomic claim — tránh gửi 2 lần nếu có nhiều instance
      const claimed = await prisma.scheduledBroadcast.updateMany({
        where: { id: job.id, status: "SCHEDULED" },
        data: { status: "SENDING" },
      });
      if (claimed.count === 0) continue;

      try {
        const admin = (process.env.ADMIN_IDS || "").split(",")[0]?.trim();
        const result = job.vipOnly
          ? await sendVipBroadcast(bot, job.message, Number(job.minVip) || 1, admin)
          : await sendBroadcast(bot, job.message, admin);
        await prisma.scheduledBroadcast.update({
          where: { id: job.id },
          data: { status: "SENT", sentCount: result.sentCount || 0, failCount: result.failCount || 0, sentAt: new Date() },
        });
        console.log(`📨 Scheduled broadcast ${job.id} sent: ${result.sentCount} ok, ${result.failCount} fail`);
      } catch (err) {
        await prisma.scheduledBroadcast.update({
          where: { id: job.id },
          data: { status: "FAILED", error: err.message },
        }).catch(() => {});
        console.error(`[scheduled broadcast] ${job.id} failed:`, err.message);
      }
    }
  } catch (e) {
    console.error("[processScheduledBroadcasts]", e.message);
  } finally {
    _processingScheduled = false;
  }
}

// Success page
app.get("/paid", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html><head>
      <title>Thanh toán thành công</title>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); }
        .card { background: white; padding: 40px; border-radius: 20px; text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,0.3); max-width: 400px; }
        .icon { font-size: 64px; margin-bottom: 20px; }
        h1 { color: #10b981; margin: 0 0 15px; }
        p { color: #6b7280; margin: 10px 0; }
      </style>
    </head><body>
      <div class="card">
        <div class="icon">✅</div>
        <h1>Thanh toán thành công!</h1>
        <p>Đơn hàng đang được xử lý.</p>
        <p>Vui lòng quay lại Telegram để nhận hàng.</p>
      </div>
    </body></html>
  `);
});

// Start server with proper DB flow
const PORT = process.env.PORT || 3000;
const HOST = String(process.env.HOST || "").trim() || undefined;
const buildListenArgs = (port, onListening) => (HOST ? [port, HOST, onListening] : [port, onListening]);

function isWebhookMode() {
  return Boolean(process.env.WEBHOOK_URL)
    && process.env.WEBHOOK_ENABLED !== "false"
    && String(process.env.BOT_MODE || "").toLowerCase() !== "polling";
}

function startPaymentServices() {
  if (paymentServicesReady) return;

  if (!bankPolling) {
    try {
      bankPolling = startBankPolling({
        telegram: bot.telegram,
        clearPaymentMessages: bot.clearPaymentMessages,
      });
    } catch (error) {
      console.error("Bank polling startup failed:", error.message);
    }
  }

  if (!cryptoPolling) {
    try {
      cryptoPolling = startCryptoPolling({
        telegram: bot.telegram,
        clearPaymentMessages: bot.clearPaymentMessages,
      });
    } catch (error) {
      console.error("Crypto polling startup failed:", error.message);
    }
  }

  if (!cryptopayPolling) {
    try {
      cryptopayPolling = startCryptoPayPolling({
        prisma,
        telegram: bot.telegram,
      });
    } catch (error) {
      console.error("Crypto Pay polling startup failed:", error.message);
    }
  }

  if (!deliveryRecovery) {
    try {
      deliveryRecovery = startPaidDeliveryRecovery({
        prisma,
        telegram: bot.telegram,
      });
    } catch (error) {
      console.error("Delivery recovery startup failed:", error.message);
    }

    // Nhắc khách gia hạn khi key sắp hết / đã hết. Dùng chung điều kiện với
    // delivery recovery: chỉ chạy khi đã có bot.telegram để gửi tin.
    try {
      apiKeyNotifierTimer = scheduleApiKeyNotifier({
        prisma,
        telegram: bot.telegram,
        listKeyStatuses: () => listAllProfilesKeyStatusesCached(60_000),
        getConfig: getGpt2apiConfig,
        icon: iconOf,
      });
    } catch (error) {
      console.error("API key notifier startup failed:", error.message);
    }
  }

  /**
   * Worker Flash Sale (§3). Ba việc, và việc thứ ba là lý do nó phải chạy ở đây chứ
   * không phải trong handler tạo đợt:
   *   1. Mở đợt đã gửi XONG và đã tới giờ in trên tin (📤 SENDING → 🟢 OPEN).
   *   2. Quét đợt OPEN đã hết suất → 🟠 FULL.
   *   3. NHẶT LẠI vòng gửi bị bỏ dở sau deploy/restart, từ con trỏ đã lưu.
   *
   * Không có worker thì một đợt tạo ra ngay trước lúc `pm2 restart` sẽ nằm 📤 SENDING
   * vĩnh viễn: khách đã nhận tin "Mở nhận lúc 18:06" mà bot không bao giờ mở. Vì vậy
   * tick chạy NGAY lần đầu lúc boot, không đợi hết interval.
   *
   * Trả về `{stop()}` thay vì để một `setInterval` trần: hai interval sẵn có ở file này
   * không bao giờ được clear, và shutdown không dừng được chúng. Vòng gửi flash sale
   * kéo dài hàng phút nên `stop()` còn phải cắt nó ở điểm an toàn kế tiếp.
   */
  if (!flashSaleWorker) {
    try {
      flashSaleWorker = startFlashSaleWorker(bot);
      console.log("⚡ Flash sale worker started (5s/lượt)");
    } catch (error) {
      console.error("Flash sale worker startup failed:", error.message);
    }
  }

  if (!referralScheduler) {
    try {
      referralScheduler = startReferralScheduler({ telegram: bot.telegram, icon: iconOf });
      console.log("🎁 Referral scheduler started (daily top, expiry warn, grant recovery)");
    } catch (error) {
      console.error("Referral scheduler startup failed:", error.message);
    }
  }

  paymentServicesReady = Boolean(bankPolling && cryptoPolling && deliveryRecovery);
  if (!paymentServicesReady) {
    setTimeout(startPaymentServices, 10_000);
  }
}

/**
 * Chạy một bước khởi động KHÔNG thiết yếu với trần thời gian, và không bao giờ ném.
 *
 * `startRuntimeServices` là một chuỗi `await` dài. Một await treo VĨNH VIỄN (không
 * reject, không resolve — vd lời gọi Telegram không có timeout) thì mọi thứ SAU nó
 * không bao giờ chạy, mà khối `catch` cũng không thấy gì nên không có retry và
 * không có log lỗi. Đã xảy ra thật (2026-09-13): hai `setInterval` ở CUỐI chuỗi —
 * huỷ đơn quá hạn và broadcast hẹn giờ — không bao giờ được đăng ký, nên 10 đơn
 * VietQR PENDING tồn 5 tiếng trong khi mốc huỷ là 25 phút. Dấu hiệu duy nhất là
 * dòng "⏰ Order expiration check started" vắng mặt trong log.
 *
 * Vì vậy: bước nào không ảnh hưởng an toàn tài chính thì cho chạy có trần, và lưới
 * an toàn phải được đăng ký TRƯỚC chúng (xem thứ tự trong startRuntimeServices).
 */
const STARTUP_STEP_TIMEOUT_MS = 60_000;
async function runStartupStep(label, fn, timeoutMs = STARTUP_STEP_TIMEOUT_MS) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} vượt quá ${timeoutMs}ms`)), timeoutMs);
        // Không giữ process sống chỉ để chờ một bước khởi động đã bỏ.
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    console.error(`⚠️ Startup step "${label}" bỏ qua:`, getErrorMessage(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function startRuntimeServices(WEBHOOK_PATH) {
  if (runtimeReady || runtimeBooting) return;
  runtimeBooting = true;

  try {
    // ĐĂNG KÝ HAI LƯỚI AN TOÀN TRƯỚC TIÊN — trước cả `getMe`.
    //
    // Mọi thứ bên dưới là một chuỗi await dài gọi ra Telegram và DB. Bất kỳ mắt xích
    // nào TREO (chứ không ném) là phần còn lại không bao giờ chạy, mà khối catch
    // cũng không thấy lỗi nên không retry. Đã xảy ra thật: `await bot.launch()` treo
    // vĩnh viễn (promise của Telegraf chỉ settle khi bot DỪNG), nên lưới huỷ đơn quá
    // hạn và broadcast hẹn giờ CHƯA TỪNG được đăng ký trên production — đơn PENDING
    // tồn hàng giờ mà không bị huỷ.
    //
    // Hai interval này không phụ thuộc bước warm-up nào: `cancelExpiredOrders` đọc mốc
    // hết hạn qua `getOrderExpireMinutesSync()`, cache nguội thì trả hằng 10 phút.
    expiredOrdersTimer = setInterval(cancelExpiredOrders, 60 * 1000);
    scheduledBroadcastsTimer = setInterval(processScheduledBroadcasts, 60 * 1000);
    console.log("⏰ Order expiration check started");

    const me = await retryTelegramStartup("getMe", () => bot.telegram.getMe());
    botProfile = me;

    if (isWebhookMode()) {
      const webhookUrl = `${process.env.WEBHOOK_URL.replace(/\/$/, "")}${WEBHOOK_PATH}`;
      const webhookSecretToken = deriveWebhookSecretToken(
        process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "",
        process.env.WEBHOOK_SECRET_TOKEN || "",
      );
      const maxConnections = Math.min(100000, Math.max(1, Number(process.env.WEBHOOK_MAX_CONNECTIONS) || 100));
      const webhookOptions = {
        drop_pending_updates: true,
        allowed_updates: ALLOWED_UPDATES,
        max_connections: maxConnections,
        ...(webhookSecretToken ? { secret_token: webhookSecretToken } : {}),
      };
      if (process.env.WEBHOOK_CERT_PATH) {
        try {
          webhookOptions.certificate = { source: readFileSync(process.env.WEBHOOK_CERT_PATH) };
        } catch {}
      }
      try {
        await retryTelegramStartup("setWebhook", () => bot.telegram.setWebhook(webhookUrl, webhookOptions));
        console.log(`🤖 Bot webhook mode: ${webhookUrl} (max_connections=${maxConnections})`);
      } catch (e) {
        if (process.env.WEBHOOK_FALLBACK_POLLING === "false") throw e;
        console.warn(`⚠️ Webhook setup failed, falling back to polling: ${getErrorMessage(e)}`);
        await retryTelegramStartup("deleteWebhook", () => bot.telegram.deleteWebhook({ drop_pending_updates: false }));
        launchBotPollingInBackground("polling launch (fallback)");
        console.log(`🤖 Bot polling fallback mode: @${me.username || me.id}`);
      }
    } else {
      await retryTelegramStartup("deleteWebhook", () => bot.telegram.deleteWebhook({ drop_pending_updates: false }));
      launchBotPollingInBackground();
      console.log(`🤖 Bot polling mode: @${me.username || me.id}`);
    }
    console.log(`🤖 Bot launched successfully! @${me.username || me.first_name || me.id}`);
    sendLog("SYSTEM", `🤖 Bot launched successfully! @${me.username || me.first_name || me.id}`);

    // Set up command menu for all users (setMyCommands replaces default commands directly)
    try {
      await retryTelegramStartup("set user commands", () => bot.telegram.setMyCommands([
        { command: "start", description: "Bắt đầu / Mở menu chính" },
        { command: "menu", description: "Mở menu shop" },
        { command: "app", description: "Mở Cửa Hàng Mini App" },
        { command: "wallet", description: "Nạp tiền vào ví" },
        { command: "giftcode", description: "Nhập mã giftcode" },
        { command: "apikey", description: "Tạo API key/token" },
        { command: "mykey", description: "API key của tôi" },
        { command: "ref", description: "Mời bạn nhận API Key & điểm" },
        { command: "tok", description: "Đổi điểm giới thiệu lấy Token" },
        { command: "me", description: "Tài khoản của tôi" },
        { command: "order", description: "Đơn hàng của tôi" },
        { command: "help", description: "Hỗ trợ khách hàng" },
        { command: "api", description: "API Seller — kết nối nạp hàng" },
      ]), 3);
    } catch (e) {
      console.warn("Could not refresh user command menu:", getErrorMessage(e));
    }

    // Nút góc trái khung chat Telegram: mặc định là nút "Menu" (danh sách lệnh).
    // Đặt MINI_APP_MENU_BUTTON=true nếu muốn đổi lại thành nút "🛍 Mở Shop" (web_app).
    // Telegraf setChatMenuButton nhận `menuButton` (camelCase), KHÔNG phải `menu_button`.
    try {
      const useMiniAppMenuButton = String(process.env.MINI_APP_MENU_BUTTON || "").toLowerCase() === "true";
      const miniAppUrl = useMiniAppMenuButton ? await getMiniAppUrl() : null;
      const targetMenuButton = miniAppUrl
        ? { type: "web_app", text: "🛍 Mở Shop", web_app: { url: miniAppUrl } }
        : { type: "commands" };
      await retryTelegramStartup(
        miniAppUrl ? "set chat menu button (Mini App)" : "set chat menu button (Menu commands)",
        () => bot.telegram.setChatMenuButton({ menuButton: targetMenuButton }),
        3,
      );
      console.log(miniAppUrl
        ? `🛍 Mini App menu button configured: ${miniAppUrl}`
        : "📋 Chat menu button configured: Menu (commands)");
    } catch (e) {
      console.warn("Could not configure chat menu button:", getErrorMessage(e));
    }

    // Admin commands (includes admin panel)
    const adminIds = (process.env.ADMIN_IDS || "").split(",").filter(Boolean);
    console.log(`📋 Setting admin commands for: [${adminIds.join(", ")}]`);
    for (const adminId of adminIds) {
      try {
        // Delete old admin commands first
        await retryTelegramStartup(
          `delete admin commands ${adminId}`,
          () => bot.telegram.deleteMyCommands({ scope: { type: "chat", chat_id: Number(adminId) } }),
          3
        );

        await retryTelegramStartup(
          `set admin commands ${adminId}`,
          () => bot.telegram.setMyCommands(
            [
              { command: "start", description: "Bắt đầu / Mở menu chính" },
              { command: "menu", description: "Mở menu shop" },
              { command: "app", description: "Mở Cửa Hàng Mini App" },
              { command: "admin", description: "Admin Panel" },
              { command: "wallet", description: "Nạp tiền vào ví" },
              { command: "giftcode", description: "Nhập mã giftcode" },
              { command: "apikey", description: "Tạo API key/token" },
              { command: "mykey", description: "API key của tôi" },
              { command: "me", description: "Tài khoản của tôi" },
              { command: "order", description: "Đơn hàng của tôi" },
              { command: "help", description: "Hỗ trợ khách hàng" },
            ],
            { scope: { type: "chat", chat_id: Number(adminId) } }
          ),
          3
        );
        console.log(`✅ Admin commands set for ${adminId}`);
      } catch (e) {
        console.log(`Could not set admin commands for ${adminId}: ${getErrorMessage(e)}`);
      }
    }
    console.log("📋 Command menu registered");

    // Initialize VIP levels
    await initVipLevels();

    // Warm up product display settings & product translations cache
    await Promise.all([getProductDisplaySettings(), getProductTranslations()]);
    // Nạp icon menu TRƯỚC khi nhận update: bàn phím reply đọc iconIds, nếu cache
    // còn nguội thì user đầu tiên nhận bàn phím thiếu icon động và Telegram cache lại.
    // Cờ ẩn/hiện nút menu cũng phải nóng trước: buildMainMenuKeyboard đọc ĐỒNG BỘ
    // và mặc định "hiện" khi cache nguội, nên người bấm /start đầu tiên sẽ thấy cả
    // những nút admin đã ẩn nếu không nạp ở đây.
    await Promise.all([getMenuIcons(), getMenuIconIds(), getMenuButtonStyles(), warmMenuButtonFlags()]);

    // Warm up shop runtime config cache (bank, channels, expire, presets)
    await warmShopConfig();
    // Nạp cấu hình GPT2API trước khi nhận update: buildMainMenuKeyboard đọc
    // isGpt2apiEnabledSync() ĐỒNG BỘ, cache nguội thì hai nút GIFTCODE/API key
    // biến mất ở menu của người bấm /start đầu tiên.
    await warmGpt2apiConfig();
    // Làm ấm cache số liệu key ở nền (không chờ) và giữ nó ấm khi có người dùng — để màn
    // "API key của tôi" không bao giờ phải đợi một lượt quét 12–15s.
    warmKeyStatuses(null);
    startKeyStatusWarmer();
    // Cấu hình mời bạn: formatVipInfo đọc hoa hồng ĐỒNG BỘ, cache nguội thì màn VIP
    // đầu tiên hiện sai (theo ENV) so với thứ admin vừa đặt trong panel.
    await warmReferralConfig();
    startUsdVndRateUpdater();
    getActiveCategories().catch(() => {});
    if (!apiStockRestockWatcher) {
      apiStockRestockWatcher = startApiStockRestockWatcher({ prisma, bot });
    }
    if (!apiFulfillmentWatcher) {
      apiFulfillmentWatcher = startApiFulfillmentWatcher({ prisma, bot });
    }
    if (!providerLowBalanceWatcher) {
      providerLowBalanceWatcher = startProviderLowBalanceWatcher({ prisma, bot });
    }

    // Schedule auto backup (mặc định tắt; chỉ chạy khi AUTO_BACKUP_ENABLED=true)
    if (process.env.AUTO_BACKUP_ENABLED === "true") {
      scheduleBackups(bot, parseInt(process.env.AUTO_BACKUP_HOURS || "24", 10));
    }

    // Check stock on startup — gửi tin Telegram cho ADMIN_IDS, bản thân không có
    // timeout. Treo ở đây KHÔNG ĐƯỢC chặn `runtimeReady`, nên chạy có trần.
    await runStartupStep("checkAllStock", () => checkAllStock(bot));

    // Clean old exports — dọn file cũ, không thiết yếu cho vận hành.
    await runStartupStep("cleanOldExports", () => cleanOldExports(24));

    runtimeReady = true;
  } catch (e) {
    console.error("❌ Telegram startup error:", getErrorMessage(e));
    console.log("🔄 Retrying Telegram startup in 10 seconds...");
    runtimeBooting = false;
    setTimeout(() => startRuntimeServices(WEBHOOK_PATH), 10_000);
  }
}

async function start() {
  try {
    // Wait for DB to be ready (with retry)
    const dbReady = await waitForDB(10);
    if (!dbReady) {
      console.log("⚠️ Starting without DB confirmation, will retry on queries");
    }

    // Start keep-alive ping to prevent DB sleep
    startKeepAlive();
    console.log("💓 DB keep-alive started");

    // Ensure MongoDB indexes (idempotent — safe to run every boot)
    if (dbReady) {
      ensureIndexes().catch((err) => console.warn("⚠️ Index setup failed:", err.message));

      // Pre-warm catalog cache lúc startup — request đầu tiên không phải đợi DB
      (async () => {
        try {
          const t0 = Date.now();
          const [categories, products] = await Promise.all([
            prisma.category.findMany({ where: { isActive: true } }),
            prisma.product.findMany({ where: { isActive: true, unlisted: { not: true } } }),
          ]);
          console.log(`🔥 Pre-warmed: ${categories.length} categories, ${products.length} products in ${Date.now() - t0}ms`);
        } catch (e) {
          console.log("Pre-warm skipped:", e.message);
        }
      })();
    }

    // Webhook mode: đăng ký handler trước khi listen
    const WEBHOOK_PATH = `/bot${process.env.BOT_TOKEN?.slice(-10).replace(/[^a-z0-9]/gi, "")}`;
    if (isWebhookMode()) {
      const webhookSecretToken = deriveWebhookSecretToken(
        process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || "",
        process.env.WEBHOOK_SECRET_TOKEN || "",
      );
      app.use(WEBHOOK_PATH, bot.webhookCallback('/', webhookSecretToken ? { secretToken: webhookSecretToken } : {}));
      console.log(`🔗 Webhook path registered: ${WEBHOOK_PATH}`);
    }

    // Start HTTP server
    httpServer = app.listen(...buildListenArgs(PORT, async () => {
      console.log(`🚀 Server running on port ${PORT}${HOST ? ` (host ${HOST})` : ""}`);
      console.log(`📡 IPN Webhook: /webhook/ipn`);

      // Payment confirmation and delivery recovery must keep running while
      // Telegram startup is retrying after a temporary network failure.
      try {
        await warmShopConfig();
      } catch (error) {
        console.warn("Payment config warm-up skipped:", error.message);
      }
      startPaymentServices();

      // HTTPS server for Telegram webhook (self-signed cert support)
      if (process.env.WEBHOOK_CERT_PATH && process.env.WEBHOOK_KEY_PATH) {
        try {
          const httpsPort = parseInt(process.env.HTTPS_PORT || "8443");
          const httpsOptions = {
            cert: readFileSync(process.env.WEBHOOK_CERT_PATH),
            key: readFileSync(process.env.WEBHOOK_KEY_PATH),
          };
          httpsServer = createHttpsServer(httpsOptions, app);
          httpsServer.listen(...buildListenArgs(httpsPort, () => {
            console.log(`🔒 HTTPS server running on port ${httpsPort}${HOST ? ` (host ${HOST})` : ""}`);
          }));
        } catch (e) {
          console.error("❌ Failed to start HTTPS server:", e.message);
        }
      }

      return startRuntimeServices(WEBHOOK_PATH);
    }));

    // Graceful shutdown
    process.once("SIGINT", () => shutdown("SIGINT").catch((error) => {
      console.error("Shutdown failed:", error.message);
      process.exit(1);
    }));

    process.once("SIGTERM", () => shutdown("SIGTERM").catch((error) => {
      console.error("Shutdown failed:", error.message);
      process.exit(1);
    }));

  } catch (e) {
    console.error("❌ Start error:", e.message);
    console.log("🔄 Retrying in 5 seconds...");
    setTimeout(start, 5000);
  }
}

// === ADMIN UTILITIES (Icon Manager & Image Upload) ===

app.get("/api/admin/products", async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  try {
    const products = await prisma.product.findMany({
      orderBy: [{ isActive: "desc" }, { createdAt: "desc" }],
      include: {
        category: { select: { name: true, icon: true } },
        _count: { select: { stockItems: { where: { isSold: false } } } },
      },
    });
    // Cộng tổng số lượng đã bán cho TẤT CẢ product trong 1 groupBy (thay vì đếm số đơn).
    const ids = products.map(p => p.id);
    const soldRows = ids.length ? await prisma.order.groupBy({
      by: ["productId"],
      where: { productId: { in: ids }, status: { in: ["PAID", "DELIVERED"] } },
      _sum: { quantity: true },
    }) : [];
    const soldById = new Map(soldRows.map(r => [r.productId, Number(r._sum?.quantity ?? r._count?._all) || 0]));
    const result = products.map(p => ({ ...p, soldCount: soldById.get(p.id) || 0 }));
    res.json({ products: result });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/categories", async (req, res) => {
  if (!checkAdminSecret(req, res)) return;
  try {
    const categories = await prisma.category.findMany({ orderBy: { order: "asc" } });
    res.json({ categories });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Image upload endpoint
app.post("/api/admin/upload/image", (req, res, next) => {
  if (!checkAdminSecret(req, res)) return;
  next();
}, _upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No valid image file" });
  if (!hasValidImageSignature(req.file.path, req.file.mimetype)) {
    try { unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: "Nội dung file không đúng định dạng ảnh" });
  }
  res.json({ success: true, url: `/uploads/products/${req.file.filename}` });
});

// Public coupon validate (for web shop — dùng chung validateCoupon chuẩn của coupon.js)
app.get("/api/shop/coupon/:code", async (req, res) => {
  try {
    const code = String(req.params.code || "").trim().toUpperCase();
    const amount = Number(req.query.amount) || 0;
    const telegramId = req.query.telegramId ? String(req.query.telegramId) : null;
    if (!code) return res.status(400).json({ error: "code required" });
    const result = await validateCoupon(code, amount, telegramId);
    if (!result.valid) {
      if (result.error === "EXPIRED") return res.status(400).json({ error: "Mã đã hết hạn" });
      if (result.error === "USED_UP") return res.status(400).json({ error: "Mã đã dùng hết lượt" });
      if (result.error === "MIN_ORDER") {
        return res.status(400).json({ error: `Đơn tối thiểu ${(Number(result.minOrder) || 0).toLocaleString("vi-VN")}đ` });
      }
      if (result.error === "VIP_REQUIRED") {
        const lvl = Number(result.vipLevel) > 1 ? ` cấp ${result.vipLevel}+` : "";
        return res.status(403).json({ error: `Mã này chỉ dành cho thành viên VIP${lvl}` });
      }
      return res.status(404).json({ error: "Mã không tồn tại hoặc đã hết hạn" });
    }
    const coupon = result.coupon;
    const discountAmount = calculateDiscount(coupon, amount);
    res.json({
      valid: true,
      code: coupon.code || code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue ?? coupon.discount,
      discountAmount,
      maxDiscount: coupon.maxDiscount || 0,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Redirect legacy /admin UI to React Admin v4 (/admin-new)
app.get(["/admin", "/admin/", "/admin/*"], (_req, res) => {
  res.redirect(302, "/admin-new");
});

// Start the server
start();
