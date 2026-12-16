export const DIVIDER = "━━━━━━━━━━━━━━━━━━━━━━━━";

/**
 * Sync getter — đọc từ cache đã pre-warm.
 * Để hot-reload khi admin đổi tên shop, gọi invalidateMenuCache() trong menu-config.js.
 */
let _shopNameRef = null;
export function setShopNameRef(getter) { _shopNameRef = getter; }
export function getShopName() {
    if (typeof _shopNameRef === "function") {
        try { return _shopNameRef() || process.env.SHOP_NAME || "Shop Bot Tele"; } catch {}
    }
    return process.env.SHOP_NAME || process.env.BOT_SHOP_NAME || "Shop Bot Tele";
}

export function formatCurrency(amount = 0, currency = "VND") {
    const value = Number(amount || 0);
    if (currency === "VND") {
        return `${new Intl.NumberFormat("vi-VN").format(value)}đ`;
    }

    return new Intl.NumberFormat("vi-VN", {
        style: "currency",
        currency,
    }).format(value);
}

export function formatDateTime(date) {
    if (!date) return "Không rõ";
    return new Intl.DateTimeFormat("vi-VN", {
        timeZone: "Asia/Ho_Chi_Minh",
        hour: "2-digit",
        minute: "2-digit",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
    }).format(new Date(date));
}

export function escapeHtml(value = "") {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function renderTelegramEmoji(icon = "📁", iconEmojiId = null) {
    const fallback = escapeHtml(icon || "📁");
    if (!iconEmojiId) return fallback;
    return `<tg-emoji emoji-id="${escapeHtml(iconEmojiId)}">${fallback}</tg-emoji>`;
}

export function truncateText(value = "", maxLength = 48) {
    const text = String(value || "").trim();
    if (text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(0, maxLength - 1)).trim()}…`;
}

/**
 * Cắt ngắn caption ảnh/media HTML an toàn cho giới hạn 1024 ký tự hiển thị của Telegram:
 * - Đếm độ dài văn bản HIỂN THỊ (không tính độ dài thẻ `<tg-emoji emoji-id="...">` hay thẻ HTML),
 * - Không cắt giữa thẻ HTML / entity / `<tg-emoji>...</tg-emoji>` / cặp surrogate UTF-16,
 * - Tự động đóng toàn bộ thẻ HTML đang mở nếu phải cắt ngắn.
 */
export function truncateHtmlCaption(html = "", maxVisibleUnits = 1000) {
    const str = String(html || "");
    if (!str) return "";
    const VOID_TAGS = new Set(["br", "hr", "img"]);
    const TOKEN_RE = /<tg-emoji\b[^>]*>[\s\S]*?<\/tg-emoji>|<\/?([a-zA-Z][a-zA-Z0-9-]*)[^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z0-9]+);/g;

    // Ước lượng nhanh độ dài hiển thị thực tế trước khi quyết định cắt
    const visibleOnly = str
        .replace(/<tg-emoji\b[^>]*>([\s\S]*?)<\/tg-emoji>/gi, "$1")
        .replace(/<[^>]+>/g, "")
        .replace(/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z0-9]+);/g, "x");
    if (visibleOnly.length <= maxVisibleUnits + 20 && visibleOnly.length <= 1024) {
        return str;
    }

    let out = "";
    let visibleCount = 0;
    const openTags = [];
    let lastIndex = 0;
    let truncated = false;

    const appendPlainChunk = (chunk) => {
        for (const ch of chunk) {
            const units = ch.length; // 1 hoặc 2 (surrogate pair)
            if (visibleCount + units > maxVisibleUnits) {
                truncated = true;
                return false;
            }
            out += ch;
            visibleCount += units;
        }
        return true;
    };

    for (const match of str.matchAll(TOKEN_RE)) {
        const idx = match.index;
        if (idx > lastIndex) {
            if (!appendPlainChunk(str.slice(lastIndex, idx))) break;
        }
        const token = match[0];
        lastIndex = idx + token.length;

        if (/^<tg-emoji\b/i.test(token)) {
            const inner = token.replace(/^<tg-emoji\b[^>]*>([\s\S]*?)<\/tg-emoji>$/i, "$1");
            if (visibleCount + inner.length > maxVisibleUnits) {
                truncated = true;
                break;
            }
            out += token;
            visibleCount += inner.length;
        } else if (token.startsWith("</")) {
            const tagName = String(match[1] || "").toLowerCase();
            const pos = openTags.lastIndexOf(tagName);
            if (pos !== -1) openTags.splice(pos, 1);
            out += token;
        } else if (token.startsWith("<")) {
            const tagName = String(match[1] || "").toLowerCase();
            if (!VOID_TAGS.has(tagName) && !token.endsWith("/>")) {
                openTags.push(tagName);
            }
            out += token;
        } else {
            // HTML entity (&amp;, &lt;, ...) = 1 ký tự hiển thị
            if (visibleCount + 1 > maxVisibleUnits) {
                truncated = true;
                break;
            }
            out += token;
            visibleCount += 1;
        }
    }

    if (!truncated && lastIndex < str.length) {
        appendPlainChunk(str.slice(lastIndex));
    }

    if (truncated) {
        out = out.replace(/\s+$/, "") + "…";
    }
    for (let i = openTags.length - 1; i >= 0; i--) {
        out += `</${openTags[i]}>`;
    }
    return out;
}

export function statusLabel(status) {
    const labels = {
        PENDING: "Đang chờ thanh toán",
        PAID: "Đã thanh toán",
        DELIVERED: "Đã giao hàng",
        CANCELED: "Đã hủy",
    };
    return labels[status] || status || "Không rõ";
}

export function stockLabel(product, stockCount) {
    if (!product) return "Không rõ";
    if (product.deliveryMode !== "STOCK_LINES") return "Còn hàng";
    if (stockCount <= 0) return "Hết hàng";
    return `Còn ${stockCount}`;
}
