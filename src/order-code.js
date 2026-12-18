export const ORDER_CODE_LENGTH = 8;

export function formatOrderCode(orderId) {
    const value = String(orderId || "").trim();
    if (!value) return "";
    return value.slice(-ORDER_CODE_LENGTH).toUpperCase();
}

/**
 * Chuẩn hóa chuỗi tìm kiếm mã đơn do admin/khách nhập:
 *   "#6CE63518" -> "6CE63518"
 *   "SHOP6CE63518" / "ORD6CE63518" / "ORD-6CE63518" / "ORD6CE63518_DELIVERY.txt" -> "6CE63518"
 *   "#6b1b93e33451b00c6ce63518" -> "6b1b93e33451b00c6ce63518"
 */
export function normalizeOrderCodeQuery(raw) {
    const unquoted = String(raw || "").trim().replace(/^["']+|["']+$/g, "").trim();
    if (!unquoted) return "";
    const withoutHash = unquoted.replace(/^#+/, "").trim();
    if (!withoutHash) return "";
    const wrapped = withoutHash.match(/^(?:SHOP|ORD|ORDER|DH)[-_]?([a-z0-9-]{4,36})(?:_(?:DELIVERY|PARTIAL))?(?:\.txt)?$/i);
    if (wrapped) return wrapped[1];
    if (/\s/.test(withoutHash)) {
        const embeddedPrefixed = unquoted.match(/(?:#|(?:SHOP|ORD|ORDER|DH)[-_]?)([a-f0-9]{8,24})\b/i);
        if (embeddedPrefixed) return embeddedPrefixed[1];
        const embeddedHex = withoutHash.match(/\b([a-f0-9]{24}|[a-f0-9]{8})\b/i);
        if (embeddedHex) return embeddedHex[1];
    }
    return withoutHash;
}

/**
 * Chuẩn hóa chuỗi tìm user (bỏ ký tự @ ở đầu nếu admin gõ @username).
 */
export function normalizeUsernameQuery(raw) {
    return String(raw || "")
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .trim()
        .replace(/^@+/, "")
        .trim();
}

/**
 * Tạo mảng điều kiện Prisma `OR` để tìm theo mã đơn rút gọn (8 ký tự),
 * mã có tiền tố (# / SHOP / ORD), hoặc ObjectId 24 ký tự đầy đủ.
 */
export function buildOrderIdSearchClauses(raw, field = "id") {
    const code = normalizeOrderCodeQuery(raw);
    if (!code) return [];
    if (/^[a-f0-9]{24}$/i.test(code)) {
        return [{ [field]: code.toLowerCase() }];
    }
    if (/^[a-z0-9_-]{3,36}$/i.test(code)) {
        return [{ [field]: { contains: code, mode: "insensitive" } }];
    }
    return [];
}
