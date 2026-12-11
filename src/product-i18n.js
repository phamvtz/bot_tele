import defaultPrisma from "./lib/prisma.js";

export const PRODUCT_TRANSLATIONS_SETTING_KEY = "product_translations";
export const SUPPORTED_TRANSLATION_LANGS = ["en", "zh"];

const TRANSLATABLE_FIELDS = ["name", "description", "note"];

let cachedTranslations = null;
let loadPromise = null;

/**
 * Chuẩn hóa mã ngôn ngữ về "vi" | "en" | "zh".
 */
export function normalizeLangCode(lang) {
    const raw = String(lang || "vi").trim().toLowerCase();
    if (raw.startsWith("en")) return "en";
    if (raw.startsWith("zh")) return "zh";
    return "vi";
}

function cleanString(value) {
    if (typeof value !== "string") return "";
    return value.trim();
}

function parseMaybeJson(raw) {
    if (typeof raw !== "string") return raw;
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
        return JSON.parse(trimmed);
    } catch {
        return {};
    }
}

/**
 * Chuẩn hóa bản dịch của 1 sản phẩm: { en?: { name?, description?, note? }, zh?: { name?, description?, note? } }.
 * Chỉ giữ các ngôn ngữ và field không rỗng.
 */
export function normalizeProductTranslationEntry(raw) {
    const obj = parseMaybeJson(raw);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};

    const out = {};
    for (const lang of SUPPORTED_TRANSLATION_LANGS) {
        const langObj = obj[lang];
        if (!langObj || typeof langObj !== "object" || Array.isArray(langObj)) continue;
        const cleanLang = {};
        for (const field of TRANSLATABLE_FIELDS) {
            const val = cleanString(langObj[field]);
            if (val) cleanLang[field] = val;
        }
        if (Object.keys(cleanLang).length > 0) {
            out[lang] = cleanLang;
        }
    }
    return out;
}

/**
 * Chuẩn hóa toàn bộ map bản dịch { [productId]: entry }.
 */
export function normalizeProductTranslationsMap(raw) {
    const obj = parseMaybeJson(raw);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};

    const out = {};
    for (const [rawId, entry] of Object.entries(obj)) {
        const productId = String(rawId || "").trim();
        if (!productId) continue;
        const cleanEntry = normalizeProductTranslationEntry(entry);
        if (Object.keys(cleanEntry).length > 0) {
            out[productId] = cleanEntry;
        }
    }
    return out;
}

/**
 * Trả về bản dịch đã cache trong RAM (dùng cho helper đồng bộ).
 */
export function getProductTranslationsSync() {
    return cachedTranslations || {};
}

export function invalidateProductTranslationsCache() {
    cachedTranslations = null;
    loadPromise = null;
}

/**
 * Tải map bản dịch sản phẩm từ bảng Setting (cache trong RAM khi dùng defaultPrisma).
 */
export async function getProductTranslations({ force = false, prisma: db = defaultPrisma } = {}) {
    const usesCustomDb = db && db !== defaultPrisma;
    if (usesCustomDb) {
        if (typeof db?.setting?.findUnique !== "function") {
            return cachedTranslations || {};
        }
        try {
            const row = await db.setting.findUnique({
                where: { key: PRODUCT_TRANSLATIONS_SETTING_KEY },
            });
            return normalizeProductTranslationsMap(row?.value);
        } catch {
            return cachedTranslations || {};
        }
    }

    if (!force && cachedTranslations !== null) return cachedTranslations;
    if (!force && loadPromise) return loadPromise;

    loadPromise = (async () => {
        try {
            if (typeof defaultPrisma?.setting?.findUnique !== "function") {
                return cachedTranslations || {};
            }
            const row = await defaultPrisma.setting.findUnique({
                where: { key: PRODUCT_TRANSLATIONS_SETTING_KEY },
            });
            cachedTranslations = normalizeProductTranslationsMap(row?.value);
            return cachedTranslations;
        } catch {
            return cachedTranslations || {};
        } finally {
            loadPromise = null;
        }
    })();

    return loadPromise;
}

async function saveProductTranslationsMap(nextMap, db = defaultPrisma) {
    const normalized = normalizeProductTranslationsMap(nextMap);
    if (!db || db === defaultPrisma) {
        cachedTranslations = normalized;
    }
    if (typeof db?.setting?.upsert === "function") {
        await db.setting.upsert({
            where: { key: PRODUCT_TRANSLATIONS_SETTING_KEY },
            update: { value: JSON.stringify(normalized) },
            create: {
                key: PRODUCT_TRANSLATIONS_SETTING_KEY,
                value: JSON.stringify(normalized),
            },
        });
    }
    return normalized;
}

/**
 * Lưu / xóa bản dịch của 1 sản phẩm theo productId.
 */
export async function setProductTranslation(productId, entry, { prisma: db = defaultPrisma } = {}) {
    const id = String(productId || "").trim();
    if (!id) return {};

    const current = { ...(await getProductTranslations({ force: true, prisma: db })) };
    const cleanEntry = normalizeProductTranslationEntry(entry);
    if (Object.keys(cleanEntry).length === 0) {
        delete current[id];
    } else {
        current[id] = cleanEntry;
    }
    const saved = await saveProductTranslationsMap(current, db);
    return saved[id] || {};
}

/**
 * Xóa bản dịch khi sản phẩm bị xóa.
 */
export async function deleteProductTranslation(productId, { prisma: db = defaultPrisma } = {}) {
    const id = String(productId || "").trim();
    if (!id) return;

    const current = await getProductTranslations({ force: true, prisma: db });
    if (!Object.prototype.hasOwnProperty.call(current, id)) return;
    const next = { ...current };
    delete next[id];
    await saveProductTranslationsMap(next, db);
}

/**
 * Lấy { name, description, note } theo ngôn ngữ khách, rơi về tiếng Việt gốc nếu thiếu bản dịch.
 */
export function resolveProductCopy(product, lang = "vi", translationsMap = null) {
    const baseName = product?.name || "";
    const baseDesc = product?.description || "";
    const baseNote = product?.note || "";

    const normLang = normalizeLangCode(lang);
    if (!product || normLang === "vi") {
        return { name: baseName, description: baseDesc, note: baseNote };
    }

    const id = product?.id ? String(product.id) : "";
    const entry =
        (translationsMap && id ? translationsMap[id] : null) ??
        product?.translations ??
        (id ? getProductTranslationsSync()[id] : null);
    const tr = entry && typeof entry === "object" ? entry[normLang] : null;
    if (!tr || typeof tr !== "object") {
        return { name: baseName, description: baseDesc, note: baseNote };
    }

    return {
        name: cleanString(tr.name) || baseName,
        description: cleanString(tr.description) || baseDesc,
        note: cleanString(tr.note) || baseNote,
    };
}

/**
 * Trả bản sao product đã ghi đè name / description / note theo ngôn ngữ đích.
 */
export function localizeProduct(product, lang = "vi", translationsMap = null) {
    if (!product || typeof product !== "object") return product;
    const copy = resolveProductCopy(product, lang, translationsMap);
    return {
        ...product,
        name: copy.name,
        description: copy.description,
        note: copy.note,
    };
}

/**
 * Dịch một đoạn text qua endpoint công khai Google Translate (hỗ trợ nút tự dịch trong Web Admin).
 */
export async function translateText(text, { from = "vi", to = "en", fetchImpl = fetch } = {}) {
    const sourceText = String(text || "").trim();
    if (!sourceText) return "";

    const targetLang = normalizeLangCode(to) === "zh" ? "zh-CN" : normalizeLangCode(to);
    const sourceLang = normalizeLangCode(from);
    if (targetLang === sourceLang) return sourceText;

    const url =
        "https://translate.googleapis.com/translate_a/single" +
        `?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(sourceText)}`;

    const res = await fetchImpl(url, {
        method: "GET",
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(8000) : undefined,
    });
    if (!res.ok) {
        throw new Error(`Translate failed (${res.status})`);
    }
    const data = await res.json();
    const segments = Array.isArray(data?.[0]) ? data[0] : [];
    return segments
        .map((seg) => (Array.isArray(seg) ? String(seg[0] || "") : ""))
        .join("")
        .trim();
}

/**
 * Dịch bộ { name, description, note } sang các ngôn ngữ đích (mặc định ["en", "zh"]).
 */
export async function translateProductCopy({
    name = "",
    description = "",
    note = "",
    from = "vi",
    targets = SUPPORTED_TRANSLATION_LANGS,
    fetchImpl = fetch,
} = {}) {
    const out = {};
    const validTargets = (Array.isArray(targets) ? targets : SUPPORTED_TRANSLATION_LANGS)
        .map((l) => normalizeLangCode(l))
        .filter((l) => l !== "vi");

    for (const lang of validTargets) {
        const [tName, tDesc, tNote] = await Promise.all([
            name.trim() ? translateText(name, { from, to: lang, fetchImpl }) : Promise.resolve(""),
            description.trim() ? translateText(description, { from, to: lang, fetchImpl }) : Promise.resolve(""),
            note.trim() ? translateText(note, { from, to: lang, fetchImpl }) : Promise.resolve(""),
        ]);
        const entry = {};
        if (tName) entry.name = tName;
        if (tDesc) entry.description = tDesc;
        if (tNote) entry.note = tNote;
        if (Object.keys(entry).length > 0) {
            out[lang] = entry;
        }
    }
    return out;
}
