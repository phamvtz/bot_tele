import { Markup } from "telegraf";
import { prisma } from "./db.js";
import { getMenuIconIdsSync, iconOf } from "./menu-config.js";
import { escapeHtml, formatCurrency, renderTelegramEmoji } from "./bot-ui/format.js";
import { safeEditOrReply } from "./bot-ui/safe.js";
import { logAction, Actions } from "./audit.js";
import { sendLog } from "./lib/logger.js";
import {
    createFlashSale, listFlashSales, getFlashSale, closeFlashSale, deleteFlashSale,
    flashSaleReport, runFlashSaleSend, getSendSecsPerUser,
    FLASH_STATUS, LIVE_STATUSES, isTotalDiscountProduct, estimateOpensAt,
    normalizeDiscountPct, discountedUnitPrice,
} from "./flash-sale.js";
import { formatClock, flashPricePair, flashPerMLine } from "./flash-sale-text.js";

/**
 * Panel admin của Flash Sale (§1) — wizard 5 bước trong bot, danh sách, chi tiết,
 * thống kê, và hai nút dừng.
 *
 * Tách khỏi `admin.js` vì file đó đã ~3200 dòng; nhưng NHÁNH ĐIỀU PHỐI text vẫn nằm
 * trong router `bot.on("text")` của admin.js (`handleFlashSaleWizardText` được gọi từ
 * đó). Lý do không đăng ký một `bot.on("text")` riêng ở đây: thứ tự middleware của
 * Telegraf là thứ tự đăng ký, và bot.js nhường đường bằng `if (hasAdminSession(...))
 * return next()`. Một handler text đăng ký sau bot.js sẽ chỉ chạy được nhờ đúng câu
 * nhường đó — hoạt động, nhưng hỏng ngay khi ai đổi thứ tự đăng ký. Gọi thẳng từ
 * router thì thứ tự là hiển nhiên.
 *
 * `sessions` được TRUYỀN VÀO chứ không import ngược từ admin.js: import vòng
 * admin.js ⇄ flash-sale-admin.js sẽ khiến một trong hai bên nhận `undefined` lúc
 * module đang khởi tạo, và lỗi đó chỉ nổ khi admin bấm nút — tức là trên production.
 */

/** Số sản phẩm tối đa hiện ở bước chọn. Mỗi sản phẩm là MỘT nút nên đây là số nút. */
const PRODUCT_PICKER_MAX = 30;
/** Số đợt tối đa trên màn danh sách. */
const SALE_LIST_MAX = 20;
/** Số nút đợt gần nhất trên màn danh sách (mỗi đợt một nút). */
const SALE_BUTTONS_MAX = 10;

/**
 * Nút bấm sẵn cho ba bước nhập số. Gõ tay vẫn luôn được — nút chỉ để admin khỏi phải
 * nhớ miền giá trị hợp lệ và khỏi gõ nhầm; mỗi nút đi qua CÙNG hàm áp giá trị với ô gõ
 * (xem `applyDiscount` / `applyValidity` / `applySlots`).
 */
const PCT_PRESETS = [10, 20, 30, 50];
const VALIDITY_PRESETS = [
    { value: 15, label: "15 phút" }, { value: 30, label: "30 phút" }, { value: 60, label: "1 giờ" },
    { value: 120, label: "2 giờ" }, { value: 240, label: "4 giờ" },
];
const SLOT_PRESETS = [
    { value: 10, label: "10 suất" }, { value: 25, label: "25 suất" }, { value: 50, label: "50 suất" },
    { value: 100, label: "100 suất" }, { value: 0, label: "Không giới hạn" },
];

/**
 * Icon trạng thái đọc từ icon config (nhóm "flash" trong menu-config) — admin đổi được
 * như mọi icon khác của bot, không hardcode ở đây.
 */
const STATUS_ICON_KEY = {
    [FLASH_STATUS.SENDING]: "FLASH_SENDING",
    [FLASH_STATUS.OPENING]: "FLASH_SENDING",
    [FLASH_STATUS.OPEN]: "FLASH_ST_OPEN",
    [FLASH_STATUS.FULL]: "FLASH_ST_FULL",
    [FLASH_STATUS.CLOSED]: "FLASH_ST_CLOSED",
};

/**
 * Flash-sale admin screens are HTML messages.  `flashIcon()` deliberately returns
 * the fallback glyph only; when an icon has a Telegram custom-emoji ID, sending
 * that glyph alone silently downgrades it to a static emoji.  Render the ID as
 * a `<tg-emoji>` entity here so the icon chosen in Menu Config is used in text.
 */
const flashIcon = (action) => renderTelegramEmoji(iconOf(action), getMenuIconIdsSync()[action] ?? null);

// Inline keyboard buttons need the Bot API field instead of HTML markup.  Strip
// the fallback glyph from the label when an ID exists, otherwise Telegram shows
// both the custom icon and the old static emoji.
const LEADING_ICON_RE = /^[\p{Extended_Pictographic}\u2000-\u3300\uE000-\uF8FF\uFE00-\uFE0F\s←→⬆️⬇️🔄💬✔️✓✅❌👛🔙🔜]+\s*/u;
const stripLeadingEmoji = (label) => {
    if (typeof label !== "string") return label;
    const stripped = label.replace(LEADING_ICON_RE, "").trim();
    return stripped || label;
};

const flashButton = (action, label, callbackData, includeIcon = true) => {
    const id = includeIcon ? (getMenuIconIdsSync()[action] ?? null) : null;
    const clean = includeIcon ? stripLeadingEmoji(label) : label;
    const button = Markup.button.callback(
        id ? clean : `${includeIcon ? iconOf(action) : ""} ${clean}`.trim(),
        callbackData,
    );
    if (id) button.icon_custom_emoji_id = id;
    return button;
};

const statusIcon = (s) => flashIcon(STATUS_ICON_KEY[s]) || "❔";
const statusText = (s) => ({
    SENDING: "đang gửi", OPENING: "đang mở cổng", OPEN: "đang mở", FULL: "hết suất", CLOSED: "đã đóng",
}[s] || s);

const formatDateTime = (d) => new Date(d).toLocaleString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
});

/**
 * Text nút là PLAIN TEXT — không escape. `escapeHtml` ở đây sẽ hiện nguyên `&amp;`
 * trên nút của sản phẩm tên "A & B", và cắt theo số ký tự sau khi escape còn cắt
 * nhầm vào giữa một thực thể.
 */
const btnLabel = (s, max) => String(s ?? "").slice(0, max);

/**
 * Nhãn sản phẩm trong wizard: tên + giá.
 *
 * Hàng API key KHÔNG in giá: giá của nó là 0 (sản phẩm ẩn chỉ để treo đơn mua key),
 * in "0,00 US$" lên màn nhập % chỉ khiến admin tưởng bot đọc sai giá. Nhãn nói thẳng
 * cách tính giá của loại hàng này thay vì một con số vô nghĩa.
 */
function productLabel(p) {
    if (isTotalDiscountProduct(p)) return `${p.name} (hàng API key — giá tính theo số token)`;
    const price = formatCurrency(Number(p.price) || 0, p.currency || "VND");
    return `${p.name} (${price})`;
}

/** Số khách sẽ nhận tin — cùng một định nghĩa với `createFlashSale` dùng. */
const countRecipients = () => prisma.user.count({ where: { isBlocked: false } }).catch(() => 0);

/**
 * Ước lượng giờ mở cho màn XEM TRƯỚC.
 *
 * Gọi đúng `estimateOpensAt` mà `createFlashSale` sẽ gọi, với cùng đầu vào — hai chỗ
 * tự ước lượng theo hai cách là preview hứa một giờ và tin gửi đi in một giờ khác.
 */
async function previewEstimate(now = Date.now()) {
    const [customerCount, secsPerUser] = await Promise.all([countRecipients(), getSendSecsPerUser()]);
    return {
        customerCount,
        secsPerUser,
        opensAt: new Date(estimateOpensAt({ startedAt: now, customerCount, secsPerUser })),
    };
}

// ─── Danh sách ─────────────────────────────────────────────────────────────────────

export async function showFlashSaleList(ctx) {
    const sales = await listFlashSales({ take: SALE_LIST_MAX });
    const rows = [];
    if (!sales.length) {
        rows.push(`${flashIcon("ADMIN_EMPTY")} Chưa có đợt flash sale nào.`);
    } else {
        rows.push(`${flashIcon("FLASH_TITLE")} <b>FLASH SALE</b> — ${sales.length} đợt gần nhất\n`);
        for (const s of sales) {
            const slots = Number(s.maxSlots) > 0 ? `${Number(s.acceptedCount) || 0}/${s.maxSlots}` : `${Number(s.acceptedCount) || 0}✓`;
            rows.push(
                `${statusIcon(s.status)} <b>${escapeHtml(s.productName || "?")}</b> −${Number(s.discountPct) || 0}%`
                + ` · ${escapeHtml(statusText(s.status))}\n`
                + `   ${flashIcon("FLASH_SENT")} ${Number(s.sentCount) || 0}/${Number(s.recipientTotal) || 0} đã gửi`
                + ` · ${flashIcon("FLASH_ACCEPT")} ${slots} nhận · ${flashIcon("FLASH_SKIP")} ${Number(s.skippedCount) || 0} bỏ qua`
                + ` · ${flashIcon("FLASH_PURCHASED")} ${Number(s.purchasedCount) || 0} mua`,
            );
        }
    }
    await safeEditOrReply(ctx, rows.join("\n"), Markup.inlineKeyboard([
        [flashButton("ADMIN_ADD", "Tạo đợt mới", "ADMIN:FLASHSALE_NEW")],
        ...sales.slice(0, SALE_BUTTONS_MAX).map((s) => [
            flashButton(
                STATUS_ICON_KEY[s.status],
                `${btnLabel(s.productName || "?", 22)} −${Number(s.discountPct) || 0}%`,
                `ADMIN:FLASHSALE_VIEW:${s.id}`,
            ),
        ]),
        [flashButton("NAV_BACK", "Về admin", "ADMIN:PANEL")],
    ]));
}

// ─── Chi tiết một đợt (§1, §6) ─────────────────────────────────────────────────────

function detailText(rep) {
    const p = rep.progress;
    const lines = [
        `${statusIcon(rep.status)} <b>${escapeHtml(rep.productName || "?")}</b>`,
        `${escapeHtml(statusText(rep.status).toUpperCase())} · giảm <b>${rep.discountPct}%</b>`,
        ``,
        `${flashIcon("FLASH_VALIDITY")} Hiệu lực: <b>${rep.validityMinutes} phút</b> kể từ lúc khách nhận`,
        `${flashIcon("FLASH_SLOTS")} Suất: <b>${rep.maxSlots > 0 ? rep.maxSlots : "không giới hạn"}</b>`,
        `${flashIcon("FLASH_OPEN")} Mở nhận lúc: <b>${formatClock(rep.opensAt)}</b>`,
    ];
    if (p) {
        // Tiến độ THẬT, không phải một câu "đang gửi" — admin cần biết bot còn bao lâu
        // nữa và có đang kẹt hay không (§3: màn chi tiết hiện thanh + số + ETA).
        lines.push(``, `${flashIcon("FLASH_SENDING")} Đang gửi: ${p.bar} <b>${p.pct}%</b>`, `${flashIcon("FLASH_ETA")} Còn lại: ~${Math.max(0, p.etaSeconds)}s`);
    }
    lines.push(
        ``,
        `<b>${flashIcon("FLASH_STATS")} Số liệu đợt</b>`,
        `${flashIcon("FLASH_SENT")} Đã gửi tin: <b>${rep.sentCount}</b> · ${flashIcon("FLASH_BLOCKED")} Chặn bot: <b>${rep.blockedCount}</b> · ${flashIcon("FLASH_WARN")} Gửi lỗi: <b>${rep.errorCount}</b>`,
        `${flashIcon("FLASH_ACCEPT")} Đã nhận ưu đãi: <b>${rep.acceptedCount}</b>${rep.maxSlots > 0 ? ` / ${rep.maxSlots} suất` : ""}`,
        `${flashIcon("FLASH_SKIP")} Bỏ qua: <b>${rep.skippedCount}</b> · ${flashIcon("FLASH_NORESP")} Chưa bấm gì: <b>${rep.noResponse}</b>`,
        `${flashIcon("FLASH_PURCHASED")} Đã mua bằng giá giảm: <b>${rep.purchasedCount}</b>`,
        `${flashIcon("FLASH_DISCOUNT")} Tổng tiền shop đã bớt: <b>${formatCurrency(rep.discountGivenTotal, rep.moneyCurrency)}</b>`,
    );
    if (rep.status === FLASH_STATUS.CLOSED && rep.closedAt) {
        lines.push(``, `${flashIcon("FLASH_ST_CLOSED")} Đóng lúc ${formatDateTime(rep.closedAt)}`);
    }
    return lines.join("\n");
}

/**
 * Nút hành động, theo TRẠNG THÁI.
 *
 * §1: đang mở thì hiện 🔒 Ngừng nhận thêm; đang gửi thì hiện 🛑 Dừng gửi & đóng.
 * Cả hai đều gọi `closeFlashSale` — khác nhau ở chỗ 🛑 còn phải cắt vòng gửi đang chạy,
 * việc mà `_abortSend` bên trong `closeFlashSale` đã làm sẵn cho cả hai. Tách hai nút
 * là vì admin cần biết mình đang làm gì: ngừng nhận thêm trên một đợt ĐANG GỬI là vô
 * nghĩa (chưa ai nhận được), và dừng gửi trên một đợt ĐÃ MỞ là đóng luôn ưu đãi của
 * những người đã nhận.
 */
function actionButtons(rep) {
    const rows = [];
    if (rep.status === FLASH_STATUS.SENDING) {
        rows.push([flashButton("FLASH_STOP", "Dừng gửi & đóng", `ADMIN:FLASHSALE_STOP:${rep.id}`)]);
    } else if (rep.status === FLASH_STATUS.OPEN || rep.status === FLASH_STATUS.FULL) {
        rows.push([flashButton("FLASH_LOCK", "Ngừng nhận thêm", `ADMIN:FLASHSALE_CLOSE:${rep.id}`)]);
    }
    rows.push([
        flashButton("ADMIN_RESET", "Làm mới", `ADMIN:FLASHSALE_VIEW:${rep.id}`),
        flashButton("ADMIN_DELETE", "Xoá đợt", `ADMIN:FLASHSALE_DEL:${rep.id}`),
    ]);
    rows.push([flashButton("NAV_BACK", "Danh sách", "ADMIN:FLASHSALE")]);
    return Markup.inlineKeyboard(rows);
}

export async function showFlashSaleDetail(ctx, saleId) {
    const sale = await getFlashSale(saleId);
    if (!sale) {
        return safeEditOrReply(ctx, `${flashIcon("STATUS_ERROR")} Không tìm thấy đợt này.`, Markup.inlineKeyboard([
            [flashButton("NAV_BACK", "Danh sách", "ADMIN:FLASHSALE")],
        ]));
    }
    const rep = await flashSaleReport(sale);
    await safeEditOrReply(ctx, detailText(rep), actionButtons(rep));
}

// ─── Wizard 5 bước (§1) ────────────────────────────────────────────────────────────

/**
 * Danh sách sản phẩm cho bước 1.
 *
 * Sản phẩm API key (`__API_KEY__`) bị cố tình `isActive: false, unlisted: true` vì nó
 * không phải một mặt hàng khách chọn được — nó là chỗ treo đơn mua key. Lọc theo
 * `isActive` như mọi màn quản lý sản phẩm khác sẽ LOẠI NÓ RA, và admin không thể tạo
 * flash sale cho API key: đúng ca mà §4 dành cả một mục để giải thích tại sao phải
 * giảm trên tổng đơn. Vì vậy lấy cả hàng `deliveryMode === "API_KEY"` bất kể cờ active.
 */
export async function pickableProducts() {
    const [active, apikey] = await Promise.all([
        prisma.product.findMany({ where: { isActive: true }, orderBy: { createdAt: "desc" } }),
        prisma.product.findMany({ where: { deliveryMode: "API_KEY" }, orderBy: { createdAt: "desc" } }),
    ]);
    const byId = new Map();
    for (const p of [...apikey, ...active]) byId.set(String(p.id), p);
    // Hàng API key lên đầu: nó là ca dễ chọn nhầm nhất (giảm tổng đơn, không giảm giá/1M).
    return [...byId.values()].sort(
        (a, b) => Number(isTotalDiscountProduct(b)) - Number(isTotalDiscountProduct(a)),
    );
}

async function showProductPicker(ctx) {
    const [products, sales] = await Promise.all([pickableProducts(), listFlashSales({ take: 200 })]);
    const busy = new Set(sales.filter((s) => LIVE_STATUSES.includes(s.status)).map((s) => String(s.productId)));
    const shown = products.slice(0, PRODUCT_PICKER_MAX);

    const notes = [
        `${flashIcon("FLASH_TITLE")} <b>Tạo flash sale — bước 1/5: chọn sản phẩm</b>`,
        ``,
        `Bot sẽ nhắn ưu đãi cho <b>tất cả khách</b> đang dùng bot. Khách bấm ${flashIcon("FLASH_ACCEPT")} Nhận để giữ giá giảm trong một khoảng thời gian; hết thời gian đó giá của riêng họ tự về như cũ.`,
        ``,
        products.length > shown.length ? `<i>Hiện ${shown.length}/${products.length} sản phẩm.</i>` : null,
        `${flashIcon("FLASH_LOCK")} = sản phẩm đang có đợt chưa kết thúc. Một sản phẩm chỉ chạy MỘT đợt cùng lúc — muốn tạo đợt mới thì đóng đợt cũ trước.`,
    ].filter(Boolean);

    await safeEditOrReply(ctx, notes.join("\n"), Markup.inlineKeyboard([
        ...shown.map((p) => [
            flashButton("FLASH_LOCK", btnLabel(p.name, 26), `ADMIN:FLASHSALE_PROD:${p.id}`, busy.has(String(p.id))),
        ]),
        [flashButton("NAV_BACK", "Về admin", "ADMIN:PANEL")],
    ]));
}

/**
 * Màn xem trước ở bước 5.
 *
 * Nằm Ở ĐÂY chứ không trong flash-sale-text.js vì đây là màn ADMIN: mọi icon phải đọc
 * từ icon config (`iconOf`, nhóm "flash") để admin đổi được như mọi icon khác của bot,
 * trong khi flash-sale-text.js cố tình KHÔNG import menu-config (kéo theo prisma) để
 * giữ bản thuần cho test toán. Chữ gửi cho KHÁCH vẫn nằm trong FLASH_COPY.
 *
 * Phải hiện ĐỦ: giá gạch ngang, hạn, suất, số khách sẽ nhận tin, thời gian gửi dự
 * kiến và giờ mở. Admin bấm Gửi ngay là bot nhắn cho toàn bộ khách hàng — một hành
 * động không rút lại được, nên màn này là chốt kiểm tra cuối cùng.
 *
 * Giờ mở ở đây là DỰ KIẾN: `opensAt` thật chỉ được chốt lúc tạo đợt (từ thời điểm đó,
 * không phải từ lúc admin đọc màn này). Nói "dự kiến" là cố ý — màn hình có nhiệm vụ
 * làm chốt kiểm tra mà lại in một con số khác con số sẽ gửi cho khách thì nó là một
 * cái chốt sai, tệ hơn là không có chốt.
 */
function buildAdminPreview({
    productName = "", priceBefore = 0, priceAfter = 0, currency = "VND",
    discountPct = 0, validityMinutes = 60, maxSlots = 0,
    customerCount = 0, opensAt = null, secsPerUser = 0, perMUsd = 0, totalDiscount = false,
    guideText = null,
} = {}) {
    const pct = normalizeDiscountPct(discountPct);
    const sendSeconds = Math.max(0, Math.round(Number(customerCount) * Number(secsPerUser || 0)));
    const priceLine = totalDiscount
        ? flashPerMLine({ perMUsd, pct, lang: "vi", totalDiscount: true })
        : flashPricePair({ priceBefore, priceAfter, currency, lang: "vi", pct });

    return [
        `${flashIcon("FLASH_TITLE")} <b>XEM TRƯỚC — chưa gửi gì cả</b>`,
        ``,
        `<b>Khách sẽ thấy:</b>`,
        `${flashIcon("FLASH_PRODUCT")} Sản phẩm: <b>${escapeHtml(productName)}</b>`,
        `${flashIcon("FLASH_PRICE")} Giá: ${priceLine}`,
        `${flashIcon("FLASH_VALIDITY")} Giữ giá giảm: <b>${validityMinutes} phút</b> sau khi bấm ${flashIcon("FLASH_ACCEPT")} Nhận`,
        `${flashIcon("FLASH_SLOTS")} Số suất: <b>${maxSlots > 0 ? maxSlots : "không giới hạn"}</b>`,
        `${flashIcon("FLASH_GUIDE")} Kèm hướng dẫn: <b>1️⃣ Nhận ưu đãi → 2️⃣ Mua ngay</b>`,
        guideText ? `📝 Lưu ý riêng: <b>${escapeHtml(guideText)}</b>` : null,
        ``,
        `<b>Bot sẽ làm:</b>`,
        `${flashIcon("FLASH_SENT")} Nhắn ưu đãi cho <b>${customerCount.toLocaleString("vi-VN")}</b> khách`,
        `${flashIcon("FLASH_ETA")} Gửi hết mất khoảng <b>~${Math.ceil(sendSeconds / 60)} phút</b>`,
        `${flashIcon("FLASH_OPEN")} Khách bấm Nhận được từ khoảng <b>${formatClock(opensAt)}</b>`,
        ``,
        `${flashIcon("FLASH_WARN")} Bấm ${flashIcon("FLASH_ROCKET")} Gửi ngay là nhắn cho TOÀN BỘ khách hàng — không thu hồi được.`,
        `<i>Giờ mở chốt lại đúng lúc bạn bấm Gửi ngay; các số trên là dự kiến.</i>`,
    ].filter(Boolean).join("\n");
}

/**
 * Màn XEM TRƯỚC (bước 5).
 *
 * Không tạo đợt ở đây — chỉ khi admin bấm 🚀 Gửi ngay. Đây là chốt cuối trước một
 * hành động không rút lại được (nhắn cho toàn bộ khách hàng), nên màn này in đủ mọi
 * con số mà §1 yêu cầu, kể cả những con số admin không tự nhập vào (số khách, thời
 * gian gửi, giờ mở).
 */
async function showFlashSalePreview(ctx, session) {
    const est = await previewEstimate();
    const text = buildAdminPreview({
        productName: session.productName,
        priceBefore: session.productPrice,
        priceAfter: session.priceAfter,
        currency: session.productCurrency,
        discountPct: session.discountPct,
        validityMinutes: session.validityMinutes,
        maxSlots: session.maxSlots,
        customerCount: est.customerCount,
        opensAt: est.opensAt,
        secsPerUser: est.secsPerUser,
        perMUsd: session.perMUsd,
        totalDiscount: session.totalDiscount,
        guideText: session.guideText,
    });
    await ctx.reply(text, {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
            [flashButton("FLASH_ROCKET", "Gửi ngay", "ADMIN:FLASHSALE_SEND")],
            [flashButton("ADMIN_CANCEL", "Huỷ", "ADMIN:FLASHSALE_CANCEL")],
        ]),
    });
}

/**
 * Ba bước nhập số — dùng chung cho CẢ gõ tay lẫn bấm nút sẵn.
 *
 * Hai đường nhập phải đi qua cùng một hàm: mỗi bên tự áp giá trị riêng là hai chỗ có
 * thể lệch nhau (quên tính `priceAfter`, quên đổi `step`), mà lệch ở wizard này thì
 * con số trên tin gửi cho toàn bộ khách hàng sai mà không lượt nào phát hiện.
 */

/** Bước 2 → 3. `priceAfter` tính MỘT lần ở đây; preview chỉ đọc lại, không tính lần hai. */
async function applyDiscount(ctx, session, pct) {
    session.discountPct = pct;
    // Giá mới tính NGAY ở đây và dùng lại cho cả preview: preview tự tính lần hai
    // là hai chỗ có thể lệch nhau, mà lệch ở màn chốt cuối trước khi nhắn toàn bộ
    // khách hàng thì không có lượt kiểm tra nào sau đó.
    session.priceAfter = session.totalDiscount
        ? session.productPrice
        : discountedUnitPrice(session.productPrice, pct);
    session.step = 3;
    await ctx.reply(
        `${flashIcon("FLASH_TITLE")} <b>Bước 3/5 — ưu đãi giữ được bao lâu?</b>\n\n`
        + `Mỗi khách bấm ${flashIcon("FLASH_ACCEPT")} Nhận sẽ giữ giá giảm trong chừng này phút, rồi giá của riêng khách đó trở về như cũ. Đợt vẫn mở cho khách khác.\n\n`
        + `Bấm nút sẵn hoặc gõ số phút (1–1440):`,
        {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
                VALIDITY_PRESETS.slice(0, 3).map((v) => Markup.button.callback(v.label, `ADMIN:FLASHSALE_MIN:${v.value}`)),
                VALIDITY_PRESETS.slice(3).map((v) => Markup.button.callback(v.label, `ADMIN:FLASHSALE_MIN:${v.value}`)),
            ]),
        },
    );
}

/** Bước 3 → 4. */
async function applyValidity(ctx, session, mins) {
    session.validityMinutes = mins;
    session.step = 4;
    await ctx.reply(
        `${flashIcon("FLASH_TITLE")} <b>Bước 4/5 — giới hạn bao nhiêu suất?</b>\n\n`
        + `Suất = số khách được nhận giá giảm. Hết suất thì người bấm ${flashIcon("FLASH_ACCEPT")} Nhận sau sẽ thấy "đã hết suất".\n\n`
        + `Bấm nút sẵn hoặc gõ số suất (0 = không giới hạn):`,
        {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
                SLOT_PRESETS.slice(0, 3).map((v) => Markup.button.callback(v.label, `ADMIN:FLASHSALE_SLOT:${v.value}`)),
                SLOT_PRESETS.slice(3).map((v) => Markup.button.callback(v.label, `ADMIN:FLASHSALE_SLOT:${v.value}`)),
            ]),
        },
    );
}

/** Bước 4 → 5 (màn xem trước). */
async function applySlots(ctx, session, slots) {
    session.maxSlots = slots;
    session.step = 5;
    await showFlashSalePreview(ctx, session);
}

/**
 * Xử lý text của wizard — gọi từ router `bot.on("text")` trong admin.js.
 *
 * Mỗi bước chỉ nhận ĐÚNG loại dữ liệu của nó và hỏi lại khi sai, không tự sửa: admin
 * gõ "300" mà bot âm thầm kẹp về 90 thì con số trên tin gửi cho toàn bộ khách hàng
 * khác con số admin nghĩ mình đã đặt.
 */
export async function handleFlashSaleWizardText(ctx, session, text, { sessions } = {}) {
    void sessions; // giữ chữ ký ổn định nếu về sau cần xoá session giữa chừng
    const step = Number(session.step) || 0;
    const again = (msg) => ctx.reply(`${flashIcon("STATUS_ERROR")} ${msg}`, { parse_mode: "HTML" });

    if (step === 2) {
        const pct = normalizeDiscountPct(text);
        if (!pct) return await again("Gõ số nguyên từ 1 đến 90 (ví dụ 30), hoặc bấm một nút % ở tin trước. Nhập lại:"), true;
        await applyDiscount(ctx, session, pct);
        return true;
    }

    if (step === 3) {
        const mins = parseInt(String(text).replace(/[^\d]/g, ""), 10);
        if (!Number.isFinite(mins) || mins < 1 || mins > 1440) {
            return await again("Số phút phải từ 1 đến 1440 (tối đa 24 giờ). Nhập lại:"), true;
        }
        await applyValidity(ctx, session, mins);
        return true;
    }

    if (step === 4) {
        const slots = parseInt(String(text).replace(/[^\d]/g, ""), 10);
        if (!Number.isFinite(slots) || slots < 0) {
            return await again("Số suất phải là số nguyên ≥ 0 (0 = không giới hạn). Nhập lại:"), true;
        }
        await applySlots(ctx, session, slots);
        return true;
    }

    // Đang ở bước 5: tin nhắn tiếp theo không phải một bước nào cả. KHÔNG xoá session
    // ở đây — admin gõ thừa một chữ là mất cả 4 bước vừa nhập. Chỉ nhắc họ dùng nút.
    await ctx.reply(
        `${flashIcon("ADMIN_NOTE")} Bạn đang ở màn xem trước (bước 5/5) — gõ thêm không đổi được số nữa. Bấm ${flashIcon("FLASH_ROCKET")} Gửi ngay để gửi, hoặc ${flashIcon("ADMIN_CANCEL")} Huỷ để bỏ.`,
        { parse_mode: "HTML" },
    );
    return true;
}

// ─── Đăng ký handler ───────────────────────────────────────────────────────────────

export function registerFlashSaleAdmin(bot, { sessions, isAdmin }) {
    bot.action("ADMIN:FLASHSALE", async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        await ctx.answerCbQuery();
        await showFlashSaleList(ctx);
    });

    bot.action("ADMIN:FLASHSALE_NEW", async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        await ctx.answerCbQuery();
        await showProductPicker(ctx);
    });

    bot.action(/^ADMIN:FLASHSALE_PROD:(.+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const product = await prisma.product.findUnique({ where: { id: ctx.match[1] } });
        if (!product) {
            await ctx.answerCbQuery("Không tìm thấy sản phẩm", { show_alert: true });
            return showProductPicker(ctx);
        }
        const totalDiscount = isTotalDiscountProduct(product);
        let profiles = [];
        if (totalDiscount) {
            try {
                const { getProfiles } = await import("./gpt2api.js");
                profiles = await getProfiles({ onlyEnabled: true }).catch(() => []);
            } catch {}
        }

        // Chặn ngay ở bước chọn thay vì để tới lúc bấm Gửi (riêng API Key đa server thì chỉ
        // chặn sớm nếu đang có đợt áp dụng cho TẤT CẢ server; đợt riêng từng server kiểm ở bước chọn server).
        const sales = await listFlashSales({ take: 200 });
        const clash = sales.find((s) => {
            if (String(s.productId) !== String(product.id) || !LIVE_STATUSES.includes(s.status)) return false;
            if (totalDiscount && profiles.length > 1) {
                return s.targetProfileId === null || s.targetProfileId === undefined;
            }
            return true;
        });
        if (clash) {
            await ctx.answerCbQuery(`Sản phẩm này đang ${statusText(clash.status)}. Đóng đợt đó trước.`, { show_alert: true });
            return;
        }
        await ctx.answerCbQuery();

        if (totalDiscount) {
            if (profiles.length > 1) {
                sessions.set(ctx.from.id, {
                    action: "CREATE_FLASHSALE",
                    step: "SERVER",
                    productId: product.id,
                    baseProductName: product.name,
                    productName: product.name,
                    productPrice: Number(product.price) || 0,
                    productCurrency: product.currency || "VND",
                    totalDiscount: true,
                    targetProfileId: null,
                    perMUsd: 0,
                    discountPct: 0,
                    priceAfter: Number(product.price) || 0,
                    validityMinutes: 60,
                    maxSlots: 0,
                });

                const rows = [
                    [Markup.button.callback("🌐 Tất cả Server (áp dụng chung)", "ADMIN:FLASHSALE_SRV:all")],
                    ...profiles.map((p) => [
                        Markup.button.callback(
                            `🖥️ ${btnLabel(p.profileName, 20)} ($${p.usdPerMtoken}/1M)`,
                            `ADMIN:FLASHSALE_SRV:${p.profileId}`,
                        ),
                    ]),
                    [flashButton("ADMIN_CANCEL", "Huỷ", "ADMIN:FLASHSALE_CANCEL")],
                ];

                return ctx.reply(
                    `${flashIcon("FLASH_TITLE")} <b>Tạo flash sale API Key — chọn Server áp dụng</b>\n\n`
                    + `Bạn muốn giảm giá cho <b>tất cả server</b> hay chỉ riêng <b>một server</b> cụ thể?\n\n`
                    + `<i>Ví dụ: chỉ giảm giá cho Server Claude hoặc Server 2 Codex.</i>`,
                    { parse_mode: "HTML", ...Markup.inlineKeyboard(rows) },
                );
            }
        }

        sessions.set(ctx.from.id, {
            action: "CREATE_FLASHSALE",
            step: 2,
            productId: product.id,
            productName: product.name,
            productPrice: Number(product.price) || 0,
            productCurrency: product.currency || "VND",
            totalDiscount,
            targetProfileId: null,
            perMUsd: 0,
            discountPct: 0,
            priceAfter: Number(product.price) || 0,
            validityMinutes: 60,
            maxSlots: 0,
        });

        if (totalDiscount) {
            // Đọc MỘT lần lúc mở wizard. Không đọc lại ở màn preview: giá $/1M đổi giữa
            // hai màn thì preview hiện một con số và tin gửi đi hiện con số khác.
            let perM = 0;
            try {
                const mod = await import("./gpt2api.js");
                perM = Number((await mod.getConfig())?.usdPerMtoken) || 0;
            } catch { /* chưa cấu hình cửa hàng API key → preview chỉ nêu %, không bịa số */ }
            const s = sessions.get(ctx.from.id);
            if (s) s.perMUsd = perM;
        }

        await ctx.reply(
            `${flashIcon("FLASH_TITLE")} <b>Bước 2/5 — giảm bao nhiêu phần trăm?</b>\n\n`
            + `${flashIcon("FLASH_PRODUCT")} <b>${escapeHtml(productLabel(product))}</b>\n`
            + (totalDiscount
                ? `<i>Hàng API key: % giảm trừ vào TỔNG TIỀN đơn của khách (đơn 10$ giảm 30% còn 7$); giá niêm yết mỗi 1M token giữ nguyên.</i>\n`
                : `<i>Khách sẽ thấy giá gạch ngang: giá cũ bị gạch, giá mới in đậm.</i>\n`)
            + `\nBấm nút sẵn hoặc gõ số từ 1 đến 90:`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    PCT_PRESETS.map((p) => Markup.button.callback(`−${p}%`, `ADMIN:FLASHSALE_PCT:${p}`)),
                ]),
            },
        );
    });

    bot.action(/^ADMIN:FLASHSALE_SRV:(all|\d+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const session = sessions.get(ctx.from.id);
        if (!session || session.action !== "CREATE_FLASHSALE") {
            return ctx.answerCbQuery("Phiên tạo đã hết — bấm Tạo đợt mới để bắt đầu lại", { show_alert: true });
        }
        await ctx.answerCbQuery();

        const choice = ctx.match[1];
        let targetProfileId = null;
        let perM = 0;
        let displayName = session.baseProductName || session.productName || "API Key";

        if (choice !== "all") {
            targetProfileId = Number(choice);
            try {
                const { getProfileConfig } = await import("./gpt2api.js");
                const pcfg = await getProfileConfig(targetProfileId).catch(() => null);
                if (pcfg) {
                    displayName = `${displayName} (${pcfg.profileName})`;
                    perM = Number(pcfg.usdPerMtoken) || 0;
                }
            } catch {}
        } else {
            try {
                const { getConfig } = await import("./gpt2api.js");
                perM = Number((await getConfig())?.usdPerMtoken) || 0;
            } catch {}
        }

        const sales = await listFlashSales({ take: 200 });
        const clash = sales.find((s) => {
            if (String(s.productId) !== String(session.productId) || !LIVE_STATUSES.includes(s.status)) return false;
            const sPid = s.targetProfileId !== null && s.targetProfileId !== undefined ? Number(s.targetProfileId) : null;
            if (targetProfileId === null) return true;
            return sPid === null || sPid === targetProfileId;
        });
        if (clash) {
            return ctx.reply(`${flashIcon("STATUS_ERROR")} Mục tiêu này đang có đợt flash sale chưa kết thúc. Đóng đợt đó trước.`, { parse_mode: "HTML" });
        }

        session.step = 2;
        session.targetProfileId = targetProfileId;
        session.productName = displayName;
        session.perMUsd = perM;

        await ctx.reply(
            `${flashIcon("FLASH_TITLE")} <b>Bước 2/5 — giảm bao nhiêu phần trăm?</b>\n\n`
            + `${flashIcon("FLASH_PRODUCT")} <b>${escapeHtml(displayName)}</b>\n`
            + `<i>Hàng API key: % giảm trừ vào TỔNG TIỀN đơn của khách (đơn 10$ giảm 30% còn 7$); giá niêm yết mỗi 1M token giữ nguyên.</i>\n`
            + `\nBấm nút sẵn hoặc gõ số từ 1 đến 90:`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    PCT_PRESETS.map((p) => Markup.button.callback(`−${p}%`, `ADMIN:FLASHSALE_PCT:${p}`)),
                ]),
            },
        );
    });

    /**
     * Nút bấm sẵn của ba bước nhập số. Cùng đường với gõ tay: cả hai gọi chung
     * `applyDiscount` / `applyValidity` / `applySlots` nên không tồn tại hai bản logic.
     */
    const wizardSessionAt = async (ctx, wantStep) => {
        const session = sessions.get(ctx.from.id);
        if (!session || session.action !== "CREATE_FLASHSALE") {
            await ctx.answerCbQuery("Phiên tạo đã hết — bấm Tạo đợt mới để bắt đầu lại", { show_alert: true });
            return null;
        }
        // Nút cũ nằm lại trong lịch sử chat: bấm nó không được âm thầm nhảy bước.
        if (Number(session.step) !== wantStep) {
            await ctx.answerCbQuery("Bạn đã qua bước này rồi — làm tiếp ở tin mới nhất", { show_alert: true });
            return null;
        }
        return session;
    };

    bot.action(/^ADMIN:FLASHSALE_PCT:(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const session = await wizardSessionAt(ctx, 2);
        if (!session) return;
        const pct = normalizeDiscountPct(ctx.match[1]);
        if (!pct) return ctx.answerCbQuery("Mức giảm không hợp lệ", { show_alert: true });
        await ctx.answerCbQuery();
        await applyDiscount(ctx, session, pct);
    });

    bot.action(/^ADMIN:FLASHSALE_MIN:(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const session = await wizardSessionAt(ctx, 3);
        if (!session) return;
        const mins = Number(ctx.match[1]);
        if (!Number.isFinite(mins) || mins < 1 || mins > 1440) return ctx.answerCbQuery("Số phút không hợp lệ", { show_alert: true });
        await ctx.answerCbQuery();
        await applyValidity(ctx, session, mins);
    });

    bot.action(/^ADMIN:FLASHSALE_SLOT:(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const session = await wizardSessionAt(ctx, 4);
        if (!session) return;
        await ctx.answerCbQuery();
        await applySlots(ctx, session, Number(ctx.match[1]));
    });

    bot.action("ADMIN:FLASHSALE_CANCEL", async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        sessions.delete(ctx.from.id);
        await ctx.answerCbQuery("Đã huỷ");
        await ctx.reply(`${flashIcon("ADMIN_CANCEL")} Đã huỷ tạo flash sale.`, { parse_mode: "HTML" });
    });

    /**
     * 🚀 Gửi ngay — điểm KHÔNG QUAY LẠI ĐƯỢC.
     *
     * Tạo đợt ở trạng thái 📤 SENDING với giờ mở đã tính sẵn, rồi khởi động vòng gửi
     * mà KHÔNG await: vòng đó chạy hàng nghìn tin, await nó là treo callback của admin
     * hàng phút và Telegram sẽ báo nút chết.
     *
     * Session được đọc lại chứ không tin vào closure: TTL session là 15 phút, admin để
     * màn preview quá lâu rồi mới bấm thì phải nói rõ là hết phiên — KHÔNG được tạo một
     * đợt với % giảm bằng 0 chỉ vì session rỗng.
     */
    bot.action("ADMIN:FLASHSALE_SEND", async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const session = sessions.get(ctx.from.id);
        if (!session || session.action !== "CREATE_FLASHSALE" || !session.productId || !session.discountPct) {
            await ctx.answerCbQuery("Phiên tạo đã hết hạn, vui lòng tạo lại", { show_alert: true });
            return showProductPicker(ctx);
        }
        await ctx.answerCbQuery();
        // Xoá TRƯỚC khi tạo: nếu `createFlashSale` ném lỗi, session đã nhập vẫn nên hết
        // hiệu lực — để lại là admin bấm Gửi ngay lần nữa và tạo hai đợt giống hệt nhau.
        sessions.delete(ctx.from.id);

        let sale;
        try {
            sale = await createFlashSale({
                productId: session.productId,
                productName: session.productName,
                targetProfileId: session.targetProfileId,
                discountPct: session.discountPct,
                validityMinutes: session.validityMinutes,
                maxSlots: session.maxSlots,
                adminId: ctx.from.id,
                guideText: session.guideText || null,
            });
        } catch (err) {
            if (err?.code === "already_running") {
                return ctx.reply(
                    `${flashIcon("STATUS_ERROR")} Sản phẩm này đang có đợt chưa kết thúc. Đóng đợt cũ rồi tạo lại.`,
                    { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback("Danh sách flash sale", "ADMIN:FLASHSALE")]]) },
                );
            }
            console.error("[flash-sale-admin] createFlashSale:", err);
            return ctx.reply(`${flashIcon("STATUS_ERROR")} Không tạo được đợt: ${escapeHtml(err?.message || "?")}`, { parse_mode: "HTML" });
        }

        await logAction(ctx.from.id, Actions.FLASHSALE_CREATE, sale.productName, {
            saleId: sale.id,
            discountPct: sale.discountPct,
            validityMinutes: sale.validityMinutes,
            maxSlots: sale.maxSlots,
            recipientTotal: sale.recipientTotal,
            opensAt: sale.opensAt,
        });

        await ctx.reply(
            `${flashIcon("FLASH_TITLE")} <b>Đã tạo đợt flash sale</b>\n\n`
            + `${flashIcon("FLASH_PRODUCT")} ${escapeHtml(sale.productName)} · −${sale.discountPct}%\n`
            + `${flashIcon("FLASH_SENDING")} Đang gửi tới <b>${Number(sale.recipientTotal).toLocaleString("vi-VN")}</b> khách\n`
            + `${flashIcon("FLASH_OPEN")} Mở nhận lúc <b>${formatClock(sale.opensAt)}</b>\n\n`
            + `<i>Khách bấm Nhận trước giờ đó sẽ thấy thanh tiến độ thật. Bot sẽ báo khi gửi xong.</i>`,
            {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([
                    [Markup.button.callback("Xem chi tiết đợt", `ADMIN:FLASHSALE_VIEW:${sale.id}`)],
                    [flashButton("NAV_BACK", "Về admin", "ADMIN:PANEL")],
                ]),
            },
        );

        // Chạy nền. Nếu vòng gửi chết giữa chừng thì `flashSaleTick` (chạy mỗi 5s từ
        // server.js) nhặt lại từ con trỏ đã lưu — đây chính là cơ chế resume của §3.
        runFlashSaleSend(bot, sale.id).catch((err) => {
            console.error("[flash-sale-admin] runFlashSaleSend:", err?.message);
            sendLog("ERROR", `Flash sale gửi lỗi\nĐợt: ${sale.id}\nLỗi: ${err?.message}`);
        });
    });

    bot.action(/^ADMIN:FLASHSALE_VIEW:(.+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        await ctx.answerCbQuery();
        await showFlashSaleDetail(ctx, ctx.match[1]);
    });

    /** 🔒 Ngừng nhận thêm — giữ nguyên ưu đãi của người đã nhận (§8). */
    bot.action(/^ADMIN:FLASHSALE_CLOSE:(.+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const saleId = ctx.match[1];
        const changed = await closeFlashSale(saleId, { reason: "admin_close" });
        await ctx.answerCbQuery(changed ? "Đã đóng" : "Đợt này đã đóng rồi");
        if (changed) {
            const sale = await getFlashSale(saleId);
            await logAction(ctx.from.id, Actions.FLASHSALE_CLOSE, sale?.productName || saleId, { saleId, reason: "admin_close" });
        }
        await showFlashSaleDetail(ctx, saleId);
    });

    /** 🛑 Dừng gửi & đóng — cắt vòng gửi VĨNH VIỄN, đợt này không bao giờ mở (§3). */
    bot.action(/^ADMIN:FLASHSALE_STOP:(.+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const saleId = ctx.match[1];
        const changed = await closeFlashSale(saleId, { reason: "admin_stop_sending" });
        await ctx.answerCbQuery(changed ? "Đã dừng gửi & đóng" : "Không còn gì để dừng");
        if (changed) {
            const sale = await getFlashSale(saleId);
            await logAction(ctx.from.id, Actions.FLASHSALE_CLOSE, sale?.productName || saleId, { saleId, reason: "admin_stop_sending" });
            sendLog("SYSTEM", `⚡ Flash sale: admin dừng gửi & đóng đợt ${saleId} (${sale?.productName || "?"})`);
        }
        await showFlashSaleDetail(ctx, saleId);
    });

    /**
     * 🗑 Xoá — hỏi lại trước, vì xoá đợt là XOÁ CẢ claim của khách (§8): ưu đãi đang
     * sống của họ biến mất ngay lập tức. Đây là lý do màn xác nhận nói thẳng ra hậu
     * quả đó và khuyên dùng Đóng.
     */
    bot.action(/^ADMIN:FLASHSALE_DEL:(.+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        await ctx.answerCbQuery();
        const sale = await getFlashSale(ctx.match[1]);
        if (!sale) return showFlashSaleList(ctx);
        const live = LIVE_STATUSES.includes(sale.status);
        await safeEditOrReply(ctx, [
            `${flashIcon("ADMIN_DELETE")} <b>Xoá đợt flash sale?</b>`,
            ``,
            `${flashIcon("FLASH_PRODUCT")} ${escapeHtml(sale.productName)} · −${Number(sale.discountPct)}% · ${statusIcon(sale.status)} ${escapeHtml(statusText(sale.status))}`,
            `${flashIcon("FLASH_ACCEPT")} Đã có <b>${Number(sale.acceptedCount) || 0}</b> khách nhận ưu đãi này.`,
            ``,
            live
                ? `${flashIcon("FLASH_WARN")} Đợt này ĐANG CHẠY. Xoá là ưu đãi của những khách đã nhận <b>biến mất ngay</b> — họ bấm mua sẽ trả giá gốc.`
                : `Xoá sẽ gỡ ưu đãi của những khách đã nhận (nếu chưa hết hạn).`,
            ``,
            `<i>Muốn chỉ ngừng nhận THÊM mà giữ ưu đãi đã phát ra? Dùng ${flashIcon("FLASH_LOCK")} Ngừng nhận thêm, đừng xoá.</i>`,
        ].join("\n"), Markup.inlineKeyboard([
            [flashButton("ADMIN_DELETE", "Xoá hẳn đợt này", `ADMIN:FLASHSALE_DELCONF:${sale.id}`)],
            [flashButton("ADMIN_CANCEL", "Không xoá", `ADMIN:FLASHSALE_VIEW:${sale.id}`)],
        ]));
    });

    bot.action(/^ADMIN:FLASHSALE_DELCONF:(.+)$/, async (ctx) => {
        if (!isAdmin(ctx.from?.id)) return ctx.answerCbQuery();
        const saleId = ctx.match[1];
        const sale = await getFlashSale(saleId);
        const removed = await deleteFlashSale(saleId);
        await ctx.answerCbQuery("Đã xoá");
        await logAction(ctx.from.id, Actions.FLASHSALE_DELETE, sale?.productName || saleId, {
            saleId, responsesDeleted: removed.responses,
        });
        sendLog("SYSTEM", `⚡ Flash sale: admin XOÁ đợt ${saleId} (${sale?.productName || "?"}) — ${removed.responses} claim đã bị gỡ`);
        await showFlashSaleList(ctx);
    });
}

export default {
    registerFlashSaleAdmin,
    handleFlashSaleWizardText,
    showFlashSaleList,
    showFlashSaleDetail,
    previewEstimate,
    pickableProducts,
};
