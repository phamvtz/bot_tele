/**
 * Gia hạn key + vòng đời key (sắp hết / đã hết).
 *
 * TOÀN BỘ file là hàm THUẦN — không I/O, không đọc ENV, không đụng Date.now()
 * (mọi hàm nhận `now` từ ngoài). gpt2api.js lo phần gọi provider, file này chỉ
 * tính toán. Nhờ vậy test được trên máy dev không kết nối được Atlas, giống
 * apikey-pricing.js và apikey-profiles.js.
 *
 * Bối cảnh provider (xpiki admin-pub), đã xác minh bằng probe thật:
 *   GET   /keys/{public_id}  → quota_limit, quota_used, expires_at, enabled, rpm
 *   PATCH /keys/{public_id}  → nhận quota_limit, expires_at (RFC3339), rpm, tpm, enabled
 *                              KHÔNG nhận expires_in_days (im lặng bỏ qua)
 * `quota_limit` là TUYỆT ĐỐI, không phải cộng dồn → muốn nạp thêm phải đọc số
 * hiện tại rồi ghi tổng. Và provider bỏ qua field lạ mà vẫn trả code 0, nên
 * không thể tin status code — phải đọc lại để xác nhận.
 */

/** quota_limit = 0 nghĩa là KHÔNG GIỚI HẠN trên xpiki — không bao giờ được ghi nhầm. */
export const UNLIMITED_QUOTA = 0;

/** Ngưỡng vòng đời. Mỗi mốc nhắc ĐÚNG MỘT LẦN (xem nextNotifyStage). */
export const STAGE_NONE = 0;
export const STAGE_LOW = 1;      // ~80% quota, hoặc còn ≤3 ngày
export const STAGE_CRITICAL = 2; // ~95% quota, hoặc còn ≤1 ngày
export const STAGE_DEAD = 3;     // cạn quota, hoặc đã quá hạn

export const DEFAULT_THRESHOLDS = {
    lowPct: 80,
    criticalPct: 95,
    lowDays: 3,
    criticalDays: 1,
};

// ─── Quy đổi quota ────────────────────────────────────────────────────────────
// Bot hiển thị "token" (theo giá Opus 5); provider lưu `quota_limit` = token ×
// giá / 100. Xem giải thích đầy đủ ở CLAUDE.md mục "Quy đổi quota (xpiki)".

/** token hiển thị → quota_limit gửi provider. Khớp buildCreateKeyBody. */
export function toProviderQuota(tokens, quotaRefPrice = 0) {
    const raw = Math.max(0, Math.floor(Number(tokens) || 0));
    const price = Number(quotaRefPrice);
    if (!Number.isFinite(price) || price <= 0 || raw <= 0) return raw;
    // Sàn 1: số token rất nhỏ làm tròn về 0 = key VÔ HẠN trên xpiki.
    return Math.max(1, Math.round(raw * price / 100));
}

/** quota_limit của provider → token hiển thị cho khách. Nghịch đảo hàm trên. */
export function toDisplayTokens(quotaLimit, quotaRefPrice = 0) {
    const raw = Math.max(0, Math.floor(Number(quotaLimit) || 0));
    const price = Number(quotaRefPrice);
    if (!Number.isFinite(price) || price <= 0 || raw <= 0) return raw;
    return Math.round(raw * 100 / price);
}

// ─── Trạng thái vòng đời ──────────────────────────────────────────────────────

function msToDays(ms) {
    return ms / 86_400_000;
}

/**
 * Trạng thái một key từ số liệu provider trả về.
 *
 * Hai trục ĐỘC LẬP: quota và thời hạn. Key chết vì trục nào cũng là chết, nên
 * lấy trạng thái NẶNG HƠN của hai bên.
 *
 * `quotaLimit = 0` = không giới hạn → trục quota không bao giờ báo động.
 * `expiresAt = null` = không hết hạn → trục ngày không bao giờ báo động.
 */
export function keyLifecycle({ quotaLimit, quotaUsed, expiresAt, enabled = true } = {}, now = Date.now(), thresholds = {}) {
    const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
    const limit = Math.max(0, Math.floor(Number(quotaLimit) || 0));
    const used = Math.max(0, Math.floor(Number(quotaUsed) || 0));

    const unlimitedQuota = limit === UNLIMITED_QUOTA;
    // Dùng quá hạn mức vẫn kẹp ở 100 — hiện "112%" cho khách là vô nghĩa.
    const usedPct = unlimitedQuota ? 0 : Math.min(100, (used / limit) * 100);
    const remainingQuota = unlimitedQuota ? null : Math.max(0, limit - used);

    const expMs = expiresAt == null ? null : new Date(expiresAt).getTime();
    const hasExpiry = expMs !== null && Number.isFinite(expMs);
    const daysLeft = hasExpiry ? msToDays(expMs - now) : null;

    let quotaStage = STAGE_NONE;
    if (!unlimitedQuota) {
        if (used >= limit) quotaStage = STAGE_DEAD;
        else if (usedPct >= t.criticalPct) quotaStage = STAGE_CRITICAL;
        else if (usedPct >= t.lowPct) quotaStage = STAGE_LOW;
    }

    let timeStage = STAGE_NONE;
    if (hasExpiry) {
        if (daysLeft <= 0) timeStage = STAGE_DEAD;
        else if (daysLeft <= t.criticalDays) timeStage = STAGE_CRITICAL;
        else if (daysLeft <= t.lowDays) timeStage = STAGE_LOW;
    }

    // Provider tắt key (admin khoá, hoặc key bị thu hồi) → coi như chết.
    const stage = enabled === false ? STAGE_DEAD : Math.max(quotaStage, timeStage);

    return {
        stage,
        // Lý do NẶNG hơn — dùng để chọn câu chữ trong tin nhắn nhắc.
        reason: enabled === false ? "disabled" : (quotaStage >= timeStage ? "quota" : "time"),
        usedPct,
        remainingQuota,
        unlimitedQuota,
        daysLeft,
        hasExpiry,
        expired: hasExpiry && daysLeft <= 0,
        exhausted: !unlimitedQuota && used >= limit,
        dead: (enabled === false) || (hasExpiry && daysLeft <= 0) || (!unlimitedQuota && used >= limit),
    };
}

/**
 * Mốc cần nhắc tiếp theo, hoặc 0 nếu chưa tới lúc.
 *
 * `notified` = mốc CAO NHẤT đã nhắc cho key này. Chỉ nhắc khi trạng thái vượt
 * qua mốc đã nhắc — nên mỗi mốc đúng một tin, và key tụt thẳng từ bình thường
 * xuống "đã hết" (khách đốt hết quota trong một đêm) vẫn nhận đúng một tin cuối
 * chứ không nhận bù cả ba.
 */
export function nextNotifyStage(stage, notified = 0) {
    const seen = Math.max(0, Math.floor(Number(notified) || 0));
    const cur = Math.max(0, Math.floor(Number(stage) || 0));
    return cur > seen ? cur : STAGE_NONE;
}

// ─── Tính gia hạn ─────────────────────────────────────────────────────────────

/**
 * Giá trị MỚI cần PATCH lên provider để gia hạn.
 *
 * @param current  số liệu provider đang có: { quotaLimit, expiresAt }
 * @param addTokens token hiển thị muốn nạp thêm (0 = không nạp)
 * @param addDays   số ngày muốn cộng thêm (0 = không gia hạn ngày)
 *
 * Trả về CHỈ những field thật sự đổi — PATCH thừa field là ghi đè oan.
 * `null` = không có gì để đổi.
 */
export function computeRenewal({
    current = {}, addTokens = 0, addDays = 0, newRpm = 0, quotaRefPrice = 0, now = Date.now(),
} = {}) {
    const tokens = Math.max(0, Math.floor(Number(addTokens) || 0));
    const days = Math.max(0, Math.floor(Number(addDays) || 0));
    const patch = {};

    // Nâng RPM: CHỈ nâng. Hạ RPM bằng gia hạn là hạ cấp thứ khách đã trả tiền, và
    // "đặt về đúng số cũ" là PATCH thừa — nên chỉ ghi khi số mới lớn hơn số hiện có.
    const wantRpm = Math.max(0, Math.floor(Number(newRpm) || 0));
    const curRpm = Math.max(0, Math.floor(Number(current.rpm) || 0));
    if (wantRpm > 0 && wantRpm > curRpm) patch.rpm = wantRpm;

    if (tokens > 0) {
        const curLimit = Math.max(0, Math.floor(Number(current.quotaLimit) || 0));
        // Key ĐANG vô hạn (quota_limit = 0) mà cộng thêm token thì thành HỮU HẠN
        // — đó là hạ cấp thứ khách đã trả tiền. Không đụng vào.
        if (curLimit !== UNLIMITED_QUOTA) {
            patch.quota_limit = curLimit + toProviderQuota(tokens, quotaRefPrice);
        }
    }

    if (days > 0) {
        const expMs = current.expiresAt == null ? null : new Date(current.expiresAt).getTime();
        const hasExpiry = expMs !== null && Number.isFinite(expMs);
        // Key KHÔNG hết hạn thì cộng ngày vào là tự dưng gắn hạn cho nó — cũng là
        // hạ cấp. Bỏ qua, y như trường hợp quota vô hạn ở trên.
        if (hasExpiry) {
            // Key đã quá hạn thì tính từ BÂY GIỜ, không phải từ mốc cũ đã trôi qua
            // (cộng 30 ngày vào mốc của tháng trước = khách trả tiền mua quá khứ).
            const base = Math.max(now, expMs);
            patch.expires_at = new Date(base + days * 86_400_000).toISOString();
        }
    }

    return Object.keys(patch).length ? patch : null;
}

/**
 * Những gì khách được/không được gia hạn trên một key — để UI không mời chào
 * thứ sẽ bị computeRenewal bỏ qua rồi khách tưởng mất tiền oan.
 */
/**
 * Số token dùng làm CƠ SỞ tính tiền gia hạn NGÀY.
 *
 * - Key còn hạn: toàn bộ hạn mức hiện tại (giữ nguyên giá cũ).
 * - Key ĐÃ HẾT HẠN: chỉ phần token CÒN LẠI. Phần đã dùng hết không cần sống thêm, tính
 *   trên nó là bắt khách trả tiền cho token không còn tồn tại (hồi sinh key chết từng
 *   đắt hơn mua mới tới 88%). An toàn vì giá nạp token đã tính theo ngày còn lại nên
 *   "gia hạn ngày lúc key còn nhỏ rồi nạp token" không còn là kẽ hở.
 * - Quota vô hạn: không có "token còn lại" → giữ hạn mức đã lưu.
 */
export function renewDayBasis({ life = {}, keyTokens = 0, remainingTokens = 0 } = {}) {
    const key = Math.max(0, Number(keyTokens) || 0);
    if (life.expired && !life.unlimitedQuota) {
        return { tokens: Math.max(0, Number(remainingTokens) || 0), remaining: true };
    }
    return { tokens: key, remaining: false };
}

/**
 * Lý do một lượt gia hạn BỊ CHẶN, hoặc null nếu được bán. Thuần — bot dùng cả để ẩn nút
 * lẫn để báo đúng lý do (trả null im lặng đưa khách về màn cửa hàng không ai hiểu gì).
 *
 * Thứ tự quan trọng: tắt/khoá đứng đầu — gia hạn KHÔNG bật lại key, nên khách trả tiền
 * cho một key admin đã thu hồi sẽ vẫn không dùng được.
 */
export function renewBlockReason({
    status = {}, life = {}, addTokens = 0, days = 0, newRpm = 0, curRpm = 0, maxRpm = Infinity, maxTokens = 0,
} = {}) {
    if (status.enabled === false) return "disabled";
    if (status.lockReason || status.lockedAt) return "locked";
    const wantRpm = Math.max(0, Math.floor(Number(newRpm) || 0));
    if (wantRpm > 0) {
        if (wantRpm <= curRpm) return "rpm_not_higher";
        if (wantRpm > maxRpm) return "rpm_over_max";
        if (life.unlimitedQuota) return "rpm_unlimited";
    }
    if (maxTokens > 0 && addTokens > maxTokens) return "tokens_over_max";
    if (days > 0 && addTokens === 0 && life.exhausted && !life.unlimitedQuota) return "exhausted_days_only";
    if (life.expired && days === 0 && (addTokens > 0 || wantRpm > 0)) return "expired_no_days";
    if (addTokens <= 0 && days <= 0 && wantRpm <= 0) return "nothing";
    return null;
}

export function renewability(current = {}) {
    const curLimit = Math.max(0, Math.floor(Number(current.quotaLimit) || 0));
    const expMs = current.expiresAt == null ? null : new Date(current.expiresAt).getTime();
    return {
        canAddTokens: curLimit !== UNLIMITED_QUOTA,
        canAddDays: expMs !== null && Number.isFinite(expMs),
        // RPM nâng được trên mọi key (kể cả vô hạn quota/không hết hạn) — trần RPM do caller kiểm.
        canUpgradeRpm: true,
    };
}

// ─── Giá gia hạn ──────────────────────────────────────────────────────────────
// Dùng lại ĐÚNG hệ số của công thức bán key (keyPriceFactors) để giá gia hạn
// không lệch khỏi giá mua mới — khách so được ngay và admin chỉ chỉnh một bộ knob.

/**
 * Làm tròn LÊN cent, nhưng cắt nhiễu số thực trước.
 * `1 + 30/30 × 5/100 - 1` ra 0.050000000000000044 → ×100 = 5.000000000000004 →
 * ceil thẳng thành 6 cent, tức thu oan 1 cent trên mỗi lần gia hạn.
 *
 * THỨ TỰ LÀ QUAN TRỌNG: nhân 100 TRƯỚC, rồi mới `toFixed(6)`. Làm ngược (toFixed
 * trên số đô-la rồi mới nhân 100) sẽ khử nhiễu xong rồi đưa nhiễu TRỞ LẠI —
 * `Number((0.07).toFixed(6)) * 100 = 7.000000000000001` → ceil → 8 cent. Bản flash
 * sale từng viết ngược như vậy và thu oan 1 cent; giờ nó import chính hàm này.
 *
 * Export vì `flash-sale-math.js` cần ĐÚNG luật làm tròn này cho đơn API key. File này
 * không import gì nên việc đó không phá tính thuần của bên kia.
 */
export function ceilCents(usd) {
    const cents = Number(usd) * 100;
    if (!Number.isFinite(cents) || cents <= 0) return 0;
    return Math.ceil(Number(cents.toFixed(6))) / 100;
}

/**
 * Số ngày còn lại của key dùng để tính phụ phí thời gian khi NẠP TOKEN.
 * `null` = key không hết hạn; số = ngày còn lại làm tròn LÊN (0 nếu đã quá hạn).
 */
export function remainingDaysForPricing(current = {}, now = Date.now()) {
    const expMs = current.expiresAt == null ? null : new Date(current.expiresAt).getTime();
    if (expMs === null || !Number.isFinite(expMs)) return null;
    return Math.max(0, Math.ceil((expMs - now) / 86_400_000));
}

/**
 * Hệ số thời gian cho phần token nạp thêm = đúng hệ số ngày của công thức mua mới
 * cho khoảng thời gian token đó sống: ngày đầu miễn phụ phí, từ ngày 2 +pct%/ngày;
 * key không hết hạn thì ×noExpiryMult.
 *
 * `daysLeft`: undefined = không xét thời gian (hành vi cũ, ×1); null = key không hết
 * hạn; số = số ngày token mới sẽ sống (≤ 1 → ×1).
 */
export function topUpTimeMult(daysLeft, { rpm = 0, factors } = {}) {
    if (!factors || daysLeft === undefined) return 1;
    if (daysLeft === null) return factors({ rpm, validDays: 0 }).daysMult;
    return factors({ rpm, validDays: Math.max(1, Math.ceil(Number(daysLeft) || 0)) }).daysMult;
}

/**
 * Giá nạp thêm token: token × $/1M × hệ_số_RPM × hệ_số_thời_gian_còn_lại.
 *
 * Hệ số thời gian là thứ chặn kẽ hở thứ tự mua: không có nó thì mua key nhỏ → gia
 * hạn một năm (rẻ vì key còn nhỏ) → nạp 1 tỷ token (không phụ phí) ra giá bằng
 * ~1/70 mua thẳng. Có nó thì mọi thứ tự đều ra cùng số tiền với mua mới.
 * `daysLeft` bỏ trống = không xét thời gian (tương thích caller cũ).
 */
export function priceAddTokens(addTokens, { usdPerMtoken, rpm = 0, factors, daysLeft } = {}) {
    const t = Math.max(0, Number(addTokens) || 0);
    if (t <= 0) return 0;
    const rate = Number(usdPerMtoken) > 0 ? Number(usdPerMtoken) : 0.01;
    const rpmMult = factors ? factors({ rpm, validDays: 1 }).rpmMult : 1;
    const timeMult = topUpTimeMult(daysLeft, { rpm, factors });
    return ceilCents((t / 1_000_000) * rate * rpmMult * timeMult);
}

/**
 * Giá gia hạn ngày = ĐÚNG phần phụ phí ngày mà công thức bán key đã tính:
 * giá_gốc_key × (số ngày × daySurchargePct%).
 *
 * Nói cách khác, mua key 30 ngày đắt hơn key 1 ngày bao nhiêu thì gia hạn thêm
 * 29 ngày cũng đúng bấy nhiêu.
 *
 * `keyTokens` là quota HIỆN TẠI của key (caller truyền `status.quotaLimit` đã quy
 * đổi), tức đã gồm những lần nạp thêm trước đó — KHÔNG phải quota lúc mới mua và
 * cũng KHÔNG phải quota còn lại. Khách trả tiền để giữ nguyên cả bộ quota đó sống
 * thêm, nên key càng lớn thì mỗi ngày gia hạn càng đắt.
 */
export function priceAddDays(addDays, { keyTokens, usdPerMtoken, rpm = 0, factors } = {}) {
    const d = Math.max(0, Math.floor(Number(addDays) || 0));
    const t = Math.max(0, Number(keyTokens) || 0);
    if (d <= 0 || t <= 0) return 0;
    const rate = Number(usdPerMtoken) > 0 ? Number(usdPerMtoken) : 0.01;
    if (!factors) return 0;
    const base = (t / 1_000_000) * rate * factors({ rpm, validDays: 1 }).rpmMult;
    // Key đã tồn tại nên ngày ĐẦU (miễn phụ phí khi mua mới) đã được trả rồi — mọi
    // ngày gia hạn đều là ngày thêm. daysMult(d + 1) − 1 = d × daySurchargePct%.
    const extra = factors({ rpm, validDays: d + 1 }).daysMult - 1;
    return ceilCents(base * Math.max(0, extra));
}

/**
 * Giá NÂNG RPM trên key đang có: chênh hệ số RPM × token CÒN LẠI × hệ số thời hạn còn lại.
 *
 * Vì sao tính trên token CÒN LẠI (không phải tổng quota): RPM là tốc độ dùng nên chỉ có
 * ý nghĩa với phần chưa dùng — token đã tiêu rồi không bắt trả lại. Không có kẽ hở: dùng
 * hết token rồi mới nâng thì gần như miễn phí, nhưng token nạp sau đó tính theo RPM MỚI
 * (xem renewPriceBreakdown) nên tổng tiền vẫn khớp mua thẳng RPM cao.
 * Hệ số thời hạn = đúng hệ số ngày của mua mới cho khoảng thời gian token còn sống.
 *
 * `daysLeft`: undefined = không xét thời gian (×1); null = key không hết hạn; số = ngày.
 */
export function priceUpgradeRpm({
    remainingTokens = 0, usdPerMtoken, fromRpm = 0, toRpm = 0, factors, daysLeft,
} = {}) {
    const rem = Math.max(0, Number(remainingTokens) || 0);
    const from = Math.max(0, Number(fromRpm) || 0);
    const to = Math.max(0, Number(toRpm) || 0);
    if (!factors || rem <= 0 || to <= from) return 0;
    const rate = Number(usdPerMtoken) > 0 ? Number(usdPerMtoken) : 0.01;
    const diff = factors({ rpm: to, validDays: 1 }).rpmMult - factors({ rpm: from, validDays: 1 }).rpmMult;
    if (!(diff > 0)) return 0;
    const timeMult = topUpTimeMult(daysLeft, { rpm: to, factors });
    return ceilCents((rem / 1_000_000) * rate * diff * timeMult);
}

/**
 * Bóc tách giá gia hạn thành từng dòng để GIẢI THÍCH cho khách — đối xứng với
 * `priceBreakdown` của luồng mua key.
 *
 * Dựng từ CHÍNH hai hàm tính tiền ở trên (`total` gọi thẳng chúng), nên con số
 * trong bảng giải thích không thể lệch khỏi số bị trừ khỏi ví. Tách bảng ra tự
 * tính lại là kiểu bug tệ nhất: khách đọc một đằng, trả một nẻo.
 *
 * `keyTokens` là quota HIỆN TẠI của key (đã cộng những lần nạp trước), không phải
 * quota lúc mới mua — key càng lớn thì giữ nó sống thêm càng đắt, và đó là số
 * khách nhìn thấy trong /mykey.
 */
export function renewPriceBreakdown({
    addTokens = 0, addDays = 0, keyTokens = 0, usdPerMtoken, rpm: currentRpm = 0, factors, knobs = {}, daysLeft,
    newRpm = 0, remainingTokens = 0,
} = {}) {
    const add = Math.max(0, Number(addTokens) || 0);
    const days = Math.max(0, Math.floor(Number(addDays) || 0));
    const kt = Math.max(0, Number(keyTokens) || 0);
    const perM = Number(usdPerMtoken) > 0 ? Number(usdPerMtoken) : 0.01;
    const f = factors || (() => ({ rpmMult: 1, daysMult: 1 }));
    // Nâng RPM: mọi phần còn lại của đơn (nạp token, gia hạn ngày) tính theo RPM MỚI —
    // đúng thứ giúp tổng tiền không phụ thuộc thứ tự mua.
    const curRpm = Math.max(0, Number(currentRpm) || 0);
    const upgradeRpm = Math.max(0, Math.floor(Number(newRpm) || 0)) > curRpm;
    const rpm = upgradeRpm ? Math.floor(Number(newRpm)) : curRpm;
    const rpmMult = f({ rpm, validDays: 1 }).rpmMult;
    const mode = upgradeRpm
        ? (add > 0 || days > 0 ? "bundle" : "rpm")
        : add > 0 && days > 0 ? "both" : add > 0 ? "tokens" : "days";

    // Giá token thuần của phần đang được tính: token nạp thêm (mode tokens), toàn
    // bộ quota của key (mode days), hoặc cả hai phần (mode both).
    const tokenBase = (add / 1_000_000) * perM;
    const dayBase = (kt / 1_000_000) * perM;
    // Giữ `base`/`baseWithRpm` tương thích cho hai mode cũ; mode `both` dùng
    // thêm các trường tách riêng bên dưới để bảng giá không bỏ sót một phần.
    const unitsM = (mode === "tokens" ? add : mode === "both" ? add + kt : kt) / 1_000_000;
    const base = unitsM * perM;
    // Giá gốc ĐÃ gồm hệ số RPM — đây mới là số mà phụ phí ngày nhân vào
    // (`priceAddDays` cũng nhân rpmMult trước). Dòng "giá gốc của key" trong tin
    // nhắn phải in số này; in `base` là khách nhân tay ra kết quả khác bot.
    const baseWithRpm = base * rpmMult;
    // daysMult(d) − 1 = phần phụ phí thuần của d ngày, đúng thứ priceAddDays nhân vào.
    const extra = days > 0 ? Math.max(0, f({ rpm, validDays: days + 1 }).daysMult - 1) : 0;
    // Token nạp thêm sống đến hết hạn của key SAU gia hạn: mode both thì cộng luôn số
    // ngày mua thêm — đúng thứ làm tổng tiền không phụ thuộc thứ tự mua.
    const timeApplied = factors !== undefined && daysLeft !== undefined;
    const tokenDays = !timeApplied ? undefined : daysLeft === null ? null : daysLeft + days;
    const timeMult = add > 0 ? topUpTimeMult(tokenDays, { rpm, factors: f }) : 1;
    const tokenTotal = add > 0
        ? priceAddTokens(add, { usdPerMtoken: perM, rpm, factors: f, daysLeft: tokenDays })
        : 0;
    const dayTotal = days > 0
        ? priceAddDays(days, { keyTokens: kt, usdPerMtoken: perM, rpm, factors: f })
        : 0;
    // Phần nâng RPM tính trên token CÒN LẠI TRƯỚC khi nạp thêm, với thời hạn SAU gia hạn.
    const rpmFromMult = f({ rpm: curRpm, validDays: 1 }).rpmMult;
    const rpmUpgradeTotal = upgradeRpm
        ? priceUpgradeRpm({
            remainingTokens, usdPerMtoken: perM, fromRpm: curRpm, toRpm: rpm, factors: f, daysLeft: tokenDays,
        })
        : 0;
    const rpmTimeMult = upgradeRpm ? topUpTimeMult(tokenDays, { rpm, factors: f }) : 1;

    return {
        upgradeRpm,
        rpmFrom: curRpm,
        rpmTo: upgradeRpm ? rpm : curRpm,
        rpmFromMult,
        rpmUpgradeTotal,
        rpmTimeMult,
        remainingTokens: Math.max(0, Number(remainingTokens) || 0),
        mode,
        addTokens: add,
        addDays: days,
        keyTokens: kt,
        unitsM,
        perM,
        base,
        baseWithRpm,
        tokenBase,
        dayBaseWithRpm: dayBase * rpmMult,
        tokenTotal,
        dayTotal,
        rpm: Math.max(0, Number(rpm) || 0),
        rpmIncluded: Number(knobs.rpmIncluded) || 0,
        rpmSurchargePct: Number(knobs.rpmSurchargePct) || 0,
        rpmMult,
        // Phụ phí thời gian của phần token nạp thêm (×1 khi không xét thời gian).
        timeApplied,
        timeMult,
        noExpiry: timeApplied && daysLeft === null,
        timeDays: typeof tokenDays === "number" ? tokenDays : 0,
        daySurchargePct: Number(knobs.daySurchargePct) || 0,
        extra,
        extraPct: Math.round(extra * 10000) / 100,
        total: tokenTotal + dayTotal + rpmUpgradeTotal,
    };
}

// ─── Sắp xếp + lọc danh sách key cho màn /mykey ────────────────────────────
// Ở một chỗ DUY NHẤT, vì tin nhắn và bàn phím phải khớp nhau tuyệt đối: nút
// "Gia hạn #3" mà trỏ sang key khác dòng số 3 là khách gia hạn nhầm key.

/** Bộ lọc khách chọn được. Thứ tự này cũng là thứ tự nút hiện ra. */
export const KEY_FILTERS = ["all", "active", "low", "exhausted", "expired"];

export function normalizeKeyFilter(v) {
    return KEY_FILTERS.includes(v) ? v : "all";
}

export function matchesKeyFilter(life, filter) {
    switch (filter) {
        case "active": return !life.dead;
        // "Sắp hết" = đã tới mốc nhắc nhưng CHƯA chết. Gộp key đã chết vào đây
        // thì bộ lọc mất tác dụng: khách lọc "sắp hết" là để biết cái nào cần
        // gia hạn TRƯỚC KHI gián đoạn.
        case "low": return !life.dead && (life.stage === STAGE_LOW || life.stage === STAGE_CRITICAL);
        case "exhausted": return life.exhausted;
        case "expired": return life.expired;
        default: return true;
    }
}

/**
 * Nhãn trạng thái một key cho bảng admin. Nói CÁI GÌ hết chứ không gộp thành
 * "đã chết", vì admin xử lý khác nhau: hết quota thì mời nạp thêm token, hết hạn
 * thì mời gia hạn ngày, còn "không thấy" là key đã bị xoá bên nhà cung cấp —
 * chẳng mời được gì, phải cấp lại.
 */
export function classifyKeyStatus(life, { enabled = true, missing = false } = {}) {
    if (missing) return "missing";
    if (enabled === false) return "disabled";
    // Hết quota xét TRƯỚC hết hạn: key vừa cạn vừa quá hạn thì cái khách chạm
    // phải trước là quota.
    if (life?.exhausted) return "exhausted";
    if (life?.expired) return "expired";
    if ((life?.stage ?? 0) >= STAGE_LOW) return "low";
    return "active";
}

/**
 * Gắn trạng thái sống/chết cho từng key.
 * Không đọc được số liệu provider → vẫn suy ra được trục THỜI GIAN từ mốc đã lưu
 * (chỉ không biết quota còn bao nhiêu), tốt hơn là coi như không biết gì.
 */
export function decorateKeys(keys = [], { statusById = null, now = Date.now(), thresholds } = {}) {
    return keys.map((k) => {
        const st = (statusById?._byProfile instanceof Map && k?.profileId != null
            ? statusById._byProfile.get(Number(k.profileId))?.get(String(k.externalId))
            : null)
            || statusById?.get?.(k.externalId)
            || (k?.externalId != null ? statusById?.get?.(String(k.externalId)) : null)
            || null;
        const expMs = k.expiresAt ? new Date(k.expiresAt).getTime() : null;
        const expiredByDate = expMs !== null && Number.isFinite(expMs) && expMs <= now;
        const life = st
            ? keyLifecycle({ ...st, expiresAt: st.expiresAt ?? k.expiresAt ?? null }, now, thresholds)
            : {
                stage: expiredByDate ? STAGE_DEAD : STAGE_NONE,
                reason: expiredByDate ? "time" : "", usedPct: 0, remainingQuota: null,
                unlimitedQuota: true, daysLeft: null, hasExpiry: expMs !== null,
                expired: expiredByDate, exhausted: false, dead: expiredByDate,
            };
        return { key: k, st, life, dead: life.dead };
    });
}

/**
 * Áp bộ lọc + xếp thứ tự hiển thị. Key còn sống lên trước, key chết dồn xuống
 * cuối; trong mỗi nhóm giữ nguyên thứ tự đầu vào (mới nhất trước).
 *
 * `counts` là số key của TỪNG bộ lọc, để nhãn nút hiện được "Sắp hết (3)" —
 * khách thấy ngay có gì trong đó trước khi bấm. Vì thế caller phải truyền vào
 * TOÀN BỘ key của khách, không phải một trang: số đếm trên nút đọc như tổng, cắt
 * đầu vào trước khi đếm là nói dối khách.
 *
 * `limit` cắt số DÒNG hiển thị (tin Telegram tối đa 4096 ký tự), tách bạch với
 * việc đếm. Phần bị cắt nằm ở `overflowCount`, khác hẳn `hiddenCount` (bị bộ lọc
 * loại) — hai lý do biến mất khác nhau thì phải nói khác nhau.
 */
export function arrangeKeys(decorated = [], filter = "all", { limit = 0 } = {}) {
    const f = normalizeKeyFilter(filter);
    const counts = Object.fromEntries(
        KEY_FILTERS.map((name) => [name, decorated.filter((d) => matchesKeyFilter(d.life, name)).length]),
    );
    const kept = decorated.filter((d) => matchesKeyFilter(d.life, f));
    const ordered = [...kept.filter((d) => !d.dead), ...kept.filter((d) => d.dead)];
    const max = Math.max(0, Math.floor(Number(limit) || 0));
    const shown = max > 0 ? ordered.slice(0, max) : ordered;
    return {
        shown, counts, filter: f,
        hiddenCount: decorated.length - ordered.length,
        overflowCount: ordered.length - shown.length,
    };
}

export default {
    UNLIMITED_QUOTA,
    STAGE_NONE, STAGE_LOW, STAGE_CRITICAL, STAGE_DEAD,
    DEFAULT_THRESHOLDS,
    KEY_FILTERS,
    toProviderQuota,
    toDisplayTokens,
    keyLifecycle,
    nextNotifyStage,
    computeRenewal,
    renewability,
    priceAddTokens,
    remainingDaysForPricing,
    topUpTimeMult,
    priceUpgradeRpm,
    renewDayBasis,
    renewBlockReason,
    priceAddDays,
    renewPriceBreakdown,
    normalizeKeyFilter,
    classifyKeyStatus,
    matchesKeyFilter,
    decorateKeys,
    arrangeKeys,
};
