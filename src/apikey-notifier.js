/**
 * Nhắc khách gia hạn khi key sắp hết / đã hết.
 *
 * Ba mốc, mỗi mốc ĐÚNG MỘT TIN (xem nextNotifyStage trong apikey-renew.js):
 *   1. sắp hết   — dùng ~80% quota, hoặc còn ≤3 ngày
 *   2. sắp cạn   — dùng ~95% quota, hoặc còn ≤1 ngày
 *   3. đã hết    — cạn quota, quá hạn, hoặc provider đã tắt key
 * Mốc đã nhắc lưu ở IssuedApiKey.notifyStage; gia hạn xong reset về 0 nên chu kỳ
 * chạy lại từ đầu cho lần sau.
 *
 * Hiệu năng: MỘT request `GET /keys` lấy quota_used của toàn bộ key, không phải
 * mỗi key một request. Shop có hàng nghìn key vẫn chỉ tốn một lượt gọi mỗi vòng.
 *
 * Vòng quét được viết thành hàm THUẦN THAM SỐ (`runApiKeyNotifierOnce`) để test
 * được: prisma/telegram/nguồn số liệu đều tiêm từ ngoài, giống delivery-recovery.
 */

import { keyLifecycle, nextNotifyStage, toDisplayTokens, STAGE_LOW, STAGE_CRITICAL, STAGE_DEAD } from "./apikey-renew.js";

const DEFAULT_INTERVAL_MS = 30 * 60_000;
const DEFAULT_BATCH = 200;
const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_MAX_SCAN = 5000;
/** Key hết hạn quá lâu thì thôi, đừng đào mộ nhắc khách nữa. */
const MAX_DEAD_AGE_MS = 30 * 86_400_000;
/**
 * MỖI NGƯỜI MỘT TIN MỖI NGÀY, dù họ có bao nhiêu key tới mốc cùng lúc.
 * Khách mua/đổi nhiều key thường hết cùng đợt: không có chốt này thì một người
 * nhận 8 tin "key đã hết" trong 10 giây — cách nhanh nhất để bị chặn bot. Key
 * còn lại KHÔNG bị đánh dấu đã nhắc, chúng chờ lượt sau nên không mất tín hiệu.
 */
const USER_COOLDOWN_MS = 24 * 3_600_000;

const COPY = {
    vi: {
        title: { [STAGE_LOW]: "API key của bạn sắp hết", [STAGE_CRITICAL]: "API key sắp cạn", [STAGE_DEAD]: "API key đã hết" },
        quotaLeft: (pct) => `Đã dùng <b>${pct}%</b> quota.`,
        daysLeft: (d) => `Còn <b>${d}</b> ngày sử dụng.`,
        deadQuota: "Key đã dùng hết quota.",
        deadTime: "Key đã quá hạn sử dụng.",
        deadOff: "Key đã bị ngừng hoạt động.",
        cta: "Gia hạn ngay — key giữ nguyên, không phải sửa gì trong ứng dụng.",
        btn: "Gia hạn key",
        btnMine: "API key của tôi",
    },
    en: {
        title: { [STAGE_LOW]: "Your API key is running low", [STAGE_CRITICAL]: "API key almost exhausted", [STAGE_DEAD]: "API key exhausted" },
        quotaLeft: (pct) => `<b>${pct}%</b> of the quota used.`,
        daysLeft: (d) => `<b>${d}</b> day(s) left.`,
        deadQuota: "The key has used up its quota.",
        deadTime: "The key has expired.",
        deadOff: "The key has been disabled.",
        cta: "Renew now — the key stays the same, nothing to change in your app.",
        btn: "Renew key",
        btnMine: "My API keys",
    },
    zh: {
        title: { [STAGE_LOW]: "您的 API 密钥即将用完", [STAGE_CRITICAL]: "API 密钥即将耗尽", [STAGE_DEAD]: "API 密钥已用完" },
        quotaLeft: (pct) => `已使用 <b>${pct}%</b> 配额。`,
        daysLeft: (d) => `剩余 <b>${d}</b> 天。`,
        deadQuota: "密钥配额已用尽。",
        deadTime: "密钥已过期。",
        deadOff: "密钥已被停用。",
        cta: "立即续期 —— 密钥不变，无需修改应用配置。",
        btn: "续期密钥",
        btnMine: "我的 API 密钥",
    },
};

const copyOf = (lang) => COPY[["vi", "en", "zh"].includes(lang) ? lang : "vi"] || COPY.vi;

function esc(v = "") {
    return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Nội dung tin nhắc. Hàm THUẦN — test được không cần Telegram.
 * `icon` là hàm lấy icon theo key config (iconOf), mặc định không icon.
 */
export function buildRenewNudge({ stage, life, key, quotaTokens, lang = "vi", icon = () => "" } = {}) {
    const t = copyOf(lang);
    const ic = (k) => { const v = icon(k); return v ? `${v} ` : ""; };
    const head = stage === STAGE_DEAD ? ic("APIKEY_WARN_DEAD") : ic("APIKEY_WARN_LOW");

    let detail;
    if (stage === STAGE_DEAD) {
        detail = life.reason === "disabled" ? t.deadOff : (life.reason === "time" ? t.deadTime : t.deadQuota);
    } else if (life.reason === "time") {
        detail = t.daysLeft(Math.max(0, Math.ceil(life.daysLeft)));
    } else {
        detail = t.quotaLeft(Math.round(life.usedPct));
    }

    const text = `${head}<b>${t.title[stage]}</b>\n━━━━━━━━━━━━━━━━\n`
        + `<code>${esc(key)}</code>\n\n`
        + `${detail}\n\n${t.cta}`;
    return { text, buttons: { renew: t.btn, mine: t.btnMine } };
}

/**
 * Một vòng quét. Trả thống kê để log và để test khẳng định.
 *
 * @param statuses  Map externalId → { quotaLimit, quotaUsed, expiresAt, enabled }
 *                  (thường là kết quả listKeyStatuses().byId)
 */
export async function runApiKeyNotifierOnce({
    prisma, telegram, statuses, now = Date.now(), batchSize = DEFAULT_BATCH,
    icon = () => "", quotaRefPrice = 0, thresholds = {},
} = {}) {
    const result = { scanned: 0, notified: 0, failed: 0, skipped: 0 };
    if (!prisma || !telegram || !(statuses instanceof Map) || statuses.size === 0) return result;

    // Chỉ xét key CÓ externalId (gia hạn được) và CHƯA nhắc hết ba mốc.
    //
    // Dùng `not: STAGE_DEAD` chứ KHÔNG phải `lt: STAGE_DEAD`: mốc chỉ nhận 0–3 nên
    // hai cách tương đương với document có field, nhưng `$lt` KHÔNG khớp document
    // THIẾU field còn `$ne` thì có. Key cấp trước khi thêm field (và mọi key mới
    // nếu ai quên cập nhật DEFAULTS trong lib/prisma.js) sẽ không có notifyStage —
    // với `lt` thì truy vấn trả 0 dòng và cả tính năng nhắc chết lặng lẽ.
    // Quét phân trang CŨ NHẤT TRƯỚC để 200 key mới nhất đang khoẻ không bỏ đói các key cũ sắp hết hạn.
    // Giữ seenIds để tương thích với mock DB trong unit test không cài skip/take.
    const customCap = Number(batchSize) && Number(batchSize) !== DEFAULT_BATCH
        ? Math.max(1, Number(batchSize))
        : DEFAULT_MAX_SCAN;
    const pageSize = Math.min(DEFAULT_PAGE_SIZE, customCap);
    const rows = [];
    const seenIds = new Set();
    for (let skip = 0; rows.length < customCap; skip += pageSize) {
        const take = Math.min(pageSize, customCap - rows.length);
        const page = await prisma.issuedApiKey.findMany({
            where: { externalId: { not: null }, notifyStage: { not: STAGE_DEAD } },
            orderBy: { createdAt: "asc" },
            skip,
            take,
        }).catch(() => []);
        if (!Array.isArray(page) || !page.length) break;
        let added = 0;
        for (const r of page) {
            const rid = String(r.id ?? r.externalId ?? "");
            if (rid && seenIds.has(rid)) continue;
            if (rid) seenIds.add(rid);
            rows.push(r);
            added += 1;
        }
        if (added === 0 || page.length < take) break;
    }
    if (!rows.length) return result;

    // Ngôn ngữ + trạng thái chặn của chủ key, lấy MỘT lượt cho cả lô (IssuedApiKey
    // không mang language). Khách đã chặn bot thì bỏ qua luôn, khỏi tốn request.
    const owners = await prisma.user.findMany({
        where: { telegramId: { in: [...new Set(rows.map((r) => String(r.telegramId)))] } },
        select: { telegramId: true, language: true, isBlocked: true },
    }).catch(() => []);
    const ownerById = new Map(owners.map((u) => [String(u.telegramId), u]));

    // CHỐT AN TOÀN: "không có trong danh sách provider" bị hiểu là "key đã bị xoá",
    // và đó là hành động MỘT CHIỀU (đóng hồ sơ vĩnh viễn, im lặng). Nếu tự dưng
    // quá nửa số key không thấy đâu thì gần như chắc chắn là phía đọc hỏng chứ
    // không phải admin vừa xoá hàng trăm key — ví dụ `GET /keys` phân trang mà chỉ
    // đọc trang đầu. Gặp ca đó thì KHÔNG đóng key nào, chỉ kêu to lên.
    const getRowStatus = (r) => {
        const byProfile = statuses._byProfile;
        if (byProfile instanceof Map && r.profileId != null) {
            const pMap = byProfile.get(Number(r.profileId));
            if (pMap instanceof Map) return pMap.get(String(r.externalId)) ?? pMap.get(r.externalId);
        }
        return statuses.get(r.externalId) ?? statuses.get(String(r.externalId));
    };
    const isRowProfileFailed = (r) => (
        r.profileId != null
        && statuses._failedProfiles instanceof Set
        && statuses._failedProfiles.has(Number(r.profileId))
    );

    const verifiableRows = rows.filter((r) => !isRowProfileFailed(r));
    const missing = verifiableRows.filter((r) => !getRowStatus(r)).length;
    const massMissing = verifiableRows.length > 5 && missing > verifiableRows.length / 2;
    if (massMissing) {
        console.error(
            `[apikey-notifier] ${missing}/${verifiableRows.length} key không có trong danh sách provider `
            + `(provider trả ${statuses.size}). Bỏ qua bước đóng hồ sơ — nghi đọc thiếu, không phải key bị xoá.`,
        );
    }

    // Ai vừa được nhắc trong 24h qua thì vòng này để yên — tính trên MỌI key của
    // họ, kể cả key đã nhắc hết ba mốc (không nằm trong `rows`).
    const recent = await prisma.issuedApiKey.findMany({
        where: {
            telegramId: { in: [...new Set(rows.map((r) => String(r.telegramId)))] },
            notifyAt: { gte: new Date(now - USER_COOLDOWN_MS) },
        },
        select: { telegramId: true },
    }).catch(() => []);
    const cooling = new Set(recent.map((r) => String(r.telegramId)));
    // Người đã nhận tin trong CHÍNH vòng quét này.
    const notifiedNow = new Set();

    // Key gấp nhất lên trước, để người có nhiều key được nhắc về cái nguy nhất.
    const urgency = (row) => {
        const s = getRowStatus(row);
        if (!s) return -1;
        return keyLifecycle({ ...s, expiresAt: s.expiresAt ?? row.expiresAt ?? null }, now, thresholds).stage;
    };
    rows.sort((a, b) => urgency(b) - urgency(a));

    for (const row of rows) {
        result.scanned += 1;
        if (isRowProfileFailed(row)) {
            result.skipped += 1;
            continue;
        }
        const st = getRowStatus(row);
        // Không có trong danh sách provider = key đã bị xoá bên đó. Đánh dấu đã
        // nhắc hết để vòng sau không quét lại mãi, nhưng KHÔNG nhắn gì — khách
        // không làm gì sai, và cũng chẳng gia hạn được nữa.
        if (!st) {
            if (!massMissing) {
                await prisma.issuedApiKey.update({ where: { id: row.id }, data: { notifyStage: STAGE_DEAD } }).catch(() => {});
            }
            result.skipped += 1;
            continue;
        }

        // Hạn dùng ưu tiên số của provider; rơi về mốc lưu ở bot khi key đời cũ
        // không có expires_at bên đó.
        const life = keyLifecycle(
            { ...st, expiresAt: st.expiresAt ?? row.expiresAt ?? null },
            now, thresholds,
        );
        const stage = nextNotifyStage(life.stage, row.notifyStage || 0);
        if (!stage) { result.skipped += 1; continue; }

        // Khách đã chặn bot → không gửi được, và cũng không nhả mốc: giữ nguyên
        // để lần sau họ mở lại bot vẫn nhận được đúng mốc đó.
        const owner = ownerById.get(String(row.telegramId));
        if (owner?.isBlocked) { result.skipped += 1; continue; }

        // Đủ một tin cho người này rồi → để dành key còn lại cho lượt sau, KHÔNG
        // đánh dấu đã nhắc (đánh dấu = họ vĩnh viễn mất tin về những key đó).
        const uid = String(row.telegramId);
        if (notifiedNow.has(uid) || cooling.has(uid)) { result.skipped += 1; continue; }

        // Key chết đã lâu thì im lặng đóng hồ sơ — nhắc gia hạn một key hết hạn
        // từ hai tháng trước chỉ làm phiền.
        const deadTooLong = life.dead && row.expiresAt
            && (now - new Date(row.expiresAt).getTime()) > MAX_DEAD_AGE_MS;
        if (deadTooLong) {
            await prisma.issuedApiKey.update({ where: { id: row.id }, data: { notifyStage: STAGE_DEAD } }).catch(() => {});
            result.skipped += 1;
            continue;
        }

        // GHI MỐC TRƯỚC KHI GỬI, có điều kiện: hai vòng quét chồng nhau (job chậm
        // hơn interval) thì chỉ một vòng qua được, khách không nhận tin đôi.
        //
        // Mốc 0 phải khớp cả document THIẾU hẳn field (`$in: [0, null]`) — khớp
        // đúng số 0 thì key đời cũ không bao giờ claim được, và vòng nào cũng bỏ
        // qua chúng trong im lặng. Vẫn atomic: lượt đầu ghi đè mốc thành 1–3 nên
        // lượt sau không còn khớp.
        const current = row.notifyStage ?? 0;
        const claimed = await prisma.issuedApiKey.updateMany({
            where: { id: row.id, notifyStage: current === 0 ? { in: [0, null] } : current },
            data: { notifyStage: stage, notifyAt: new Date(now) },
        }).catch(() => ({ count: 0 }));
        if (!claimed?.count) { result.skipped += 1; continue; }

        const quotaTokens = st.quotaLimit > 0 ? toDisplayTokens(st.quotaLimit, quotaRefPrice) : row.quotaTokens;
        const { text, buttons } = buildRenewNudge({
            stage, life, key: row.key, quotaTokens, lang: owner?.language || "vi", icon,
        });
        try {
            await telegram.sendMessage(row.telegramId, text, {
                parse_mode: "HTML",
                reply_markup: {
                    inline_keyboard: [
                        [{ text: buttons.renew, callback_data: `APIKEY_RN:${row.id}` }],
                        [{ text: buttons.mine, callback_data: "APIKEY_MINE" }],
                    ],
                },
            });
            result.notified += 1;
            notifiedNow.add(uid);
        } catch (err) {
            result.failed += 1;
            const isPermanentRecipientBlock = err?.code === 403
                || /bot was blocked|user is deactivated|chat not found/i.test(String(err?.message || ""));
            if (isPermanentRecipientBlock) {
                // Khách chặn bot / xoá tài khoản → KHÔNG nhả mốc: nhắc lại cũng thế.
                await prisma.user.update({ where: { telegramId: String(row.telegramId) }, data: { isBlocked: true } }).catch(() => {});
            } else {
                // Lỗi mạng / 429 tạm thời phía Telegram → trả lại mốc cũ để vòng sau gửi bù.
                await prisma.issuedApiKey.updateMany({
                    where: { id: row.id, notifyStage: stage },
                    data: { notifyStage: current, notifyAt: row.notifyAt ?? null },
                }).catch(() => {});
            }
        }
        // Giãn nhịp: broadcast của repo dùng 50ms, giữ nguyên cho khớp rate limit.
        await new Promise((r) => setTimeout(r, 50));
    }

    return result;
}

/** Chạy định kỳ. Gọi từ server.js, giống scheduleDeliveryRecovery. */
export function scheduleApiKeyNotifier({
    prisma, telegram, listKeyStatuses, getConfig, icon = () => "",
    intervalMs = DEFAULT_INTERVAL_MS,
} = {}) {
    if (!prisma || !telegram || typeof listKeyStatuses !== "function") return null;
    // Công tắc tắt hẳn. Đây là job TỰ ĐỘNG NHẮN CHO KHÁCH — phải có cách dừng mà
    // không cần dừng cả bot: đặt APIKEY_NOTIFY=false rồi pm2 restart bot.
    if (String(process.env.APIKEY_NOTIFY ?? "").trim().toLowerCase() === "false") {
        console.log("Nhắc gia hạn API key: TẮT (APIKEY_NOTIFY=false)");
        return null;
    }
    let running = false;

    const tick = async () => {
        if (running) return; // vòng trước còn chạy → bỏ nhịp này, không chồng nhau
        running = true;
        try {
            const cfg = await getConfig?.().catch(() => ({})) ?? {};
            // Cửa hàng tắt hoặc chưa cấu hình → không nhắc gì (nhắc gia hạn khi
            // khách không mua được là mời họ vào ngõ cụt).
            if (!cfg.configured || cfg.enabled === false) return;
            const statuses = await listKeyStatuses().catch(() => null);
            // Đọc hỏng thì BỎ HẲN vòng này (danh sách thiếu = khai tử nhầm key
            // thật). Nhưng phải kêu lên: im lặng bỏ vòng nhiều ngày liền thì
            // không ai biết job đã ngừng nhắc khách.
            if (!statuses?.ok) {
                console.error(`[apikey-notifier] bỏ vòng quét: ${statuses?.code || "không đọc được"} — ${statuses?.message || ""}`);
                return;
            }
            const res = await runApiKeyNotifierOnce({
                prisma, telegram, statuses: statuses.byId, icon,
                quotaRefPrice: cfg.quotaRefPrice ?? 0,
            });
            if (res.notified) console.log(`[apikey-notifier] nhắc ${res.notified} key (quét ${res.scanned}, lỗi ${res.failed})`);
        } catch (e) {
            console.error("[apikey-notifier]", e.message);
        } finally {
            running = false;
        }
    };

    const timer = setInterval(tick, Math.max(60_000, Number(intervalMs) || DEFAULT_INTERVAL_MS));
    if (timer.unref) timer.unref();
    console.log(`Nhắc gia hạn API key đã bật (${Math.round(intervalMs / 60000)} phút/lượt)`);
    return timer;
}

export default { buildRenewNudge, runApiKeyNotifierOnce, scheduleApiKeyNotifier };
