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
 * Lưu / xóa bản dịch hàng loạt cho nhiều sản phẩm trong 1 lần ghi DB duy nhất (tránh race condition).
 * patchById: { [productId]: entry | null } — nếu entry rỗng/null sẽ xóa bản dịch của productId đó.
 */
export async function setProductTranslationsBatch(patchById, { prisma: db = defaultPrisma } = {}) {
    if (!patchById || typeof patchById !== "object") {
        return getProductTranslations({ prisma: db });
    }
    const entries = Object.entries(patchById);
    if (entries.length === 0) {
        return getProductTranslations({ prisma: db });
    }

    const current = { ...(await getProductTranslations({ force: true, prisma: db })) };
    let changed = false;
    for (const [rawId, entry] of entries) {
        const id = String(rawId || "").trim();
        if (!id) continue;
        const cleanEntry = entry ? normalizeProductTranslationEntry(entry) : {};
        if (Object.keys(cleanEntry).length === 0) {
            if (Object.prototype.hasOwnProperty.call(current, id)) {
                delete current[id];
                changed = true;
            }
        } else {
            current[id] = cleanEntry;
            changed = true;
        }
    }
    if (!changed) return current;
    return saveProductTranslationsMap(current, db);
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

const BROWSER_TRANSLATE_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const ANDROID_TRANSLATE_UA =
    "GoogleTranslate/6.29.59279 (Linux; U; Android 12; Pixel 6)";
const TRANSLATE_CACHE_TTL_MS = 10 * 60_000;
const TRANSLATE_CACHE_MAX = 500;
const _translateMemo = new Map();

function getCachedTranslation(key) {
    const hit = _translateMemo.get(key);
    if (!hit) return null;
    if (Date.now() - hit.ts > TRANSLATE_CACHE_TTL_MS) {
        _translateMemo.delete(key);
        return null;
    }
    return hit.value;
}

function setCachedTranslation(key, value) {
    if (!value) return;
    if (_translateMemo.size >= TRANSLATE_CACHE_MAX && !_translateMemo.has(key)) {
        const firstKey = _translateMemo.keys().next().value;
        if (firstKey !== undefined) _translateMemo.delete(firstKey);
    }
    _translateMemo.set(key, { value, ts: Date.now() });
}

function makeTimeoutSignal(ms = 8000) {
    return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

/**
 * Dịch một đoạn text qua chuỗi endpoint đa tầng (POST tránh giới hạn URL & HTTP 429 trên IP VPS,
 * tự động fallback qua nhiều cụm máy chủ nếu một nguồn bị rate-limit).
 */
export async function translateText(text, { from = "vi", to = "en", fetchImpl = fetch } = {}) {
    const sourceText = String(text || "").trim();
    if (!sourceText) return "";

    const targetLang = normalizeLangCode(to) === "zh" ? "zh-CN" : normalizeLangCode(to);
    const sourceLang = normalizeLangCode(from);
    if (targetLang === sourceLang) return sourceText;

    const useCache = fetchImpl === fetch;
    const cacheKey = `${sourceLang}->${targetLang}:${sourceText}`;
    if (useCache) {
        const cached = getCachedTranslation(cacheKey);
        if (cached) return cached;
    }

    const providers = [
        // 1. Google GTX POST + Browser UA (nhanh ~180ms, không vướng URL length / Node UA 429)
        async () => {
            const url =
                "https://translate.googleapis.com/translate_a/single" +
                `?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t`;
            const res = await fetchImpl(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                    "User-Agent": BROWSER_TRANSLATE_UA,
                },
                body: new URLSearchParams({ q: sourceText }).toString(),
                signal: makeTimeoutSignal(8000),
            });
            if (!res.ok) throw new Error(`Translate failed (${res.status})`);
            const data = await res.json();
            const segments = Array.isArray(data?.[0]) ? data[0] : [];
            return segments
                .map((seg) => (Array.isArray(seg) ? String(seg[0] || "") : ""))
                .join("")
                .trim();
        },
        // 2. Google Android Translate endpoint (client=at&dj=1)
        async () => {
            const res = await fetchImpl("https://translate.google.com/translate_a/single?client=at&dt=t&dj=1", {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                    "User-Agent": ANDROID_TRANSLATE_UA,
                },
                body: new URLSearchParams({ sl: sourceLang, tl: targetLang, q: sourceText }).toString(),
                signal: makeTimeoutSignal(8000),
            });
            if (!res.ok) throw new Error(`Translate failed (${res.status})`);
            const data = await res.json();
            const sentences = Array.isArray(data?.sentences) ? data.sentences : [];
            return sentences
                .map((s) => String(s?.trans || ""))
                .join("")
                .trim();
        },
        // 3. Google Chrome Dict Extension endpoint (clients5)
        async () => {
            const url =
                "https://clients5.google.com/translate_a/t" +
                `?client=dict-chrome-ex&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}`;
            const res = await fetchImpl(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                    "User-Agent": BROWSER_TRANSLATE_UA,
                },
                body: new URLSearchParams({ q: sourceText }).toString(),
                signal: makeTimeoutSignal(8000),
            });
            if (!res.ok) throw new Error(`Translate failed (${res.status})`);
            const data = await res.json();
            if (typeof data === "string") return data.trim();
            if (Array.isArray(data)) {
                if (typeof data[0] === "string") return data.join("").trim();
                if (Array.isArray(data[0])) {
                    return data.map((item) => (Array.isArray(item) ? String(item[0] || "") : "")).join("").trim();
                }
            }
            return "";
        },
        // 4. MyMemory fallback cho đoạn ngắn (<= 480 bytes UTF-8)
        async () => {
            if (Buffer.byteLength(sourceText, "utf8") > 480) {
                throw new Error("Skip MyMemory for >480B payload");
            }
            const url =
                "https://api.mymemory.translated.net/get" +
                `?q=${encodeURIComponent(sourceText)}&langpair=${encodeURIComponent(sourceLang)}|${encodeURIComponent(targetLang)}`;
            const res = await fetchImpl(url, {
                method: "GET",
                headers: { "User-Agent": BROWSER_TRANSLATE_UA },
                signal: makeTimeoutSignal(8000),
            });
            if (!res.ok) throw new Error(`Translate failed (${res.status})`);
            const data = await res.json();
            if (Number(data?.responseStatus) !== 200) {
                throw new Error(`Translate failed (${data?.responseStatus || 502})`);
            }
            return String(data?.responseData?.translatedText || "").trim();
        },
    ];

    let lastError = null;
    for (const runProvider of providers) {
        try {
            const translated = await runProvider();
            if (translated) {
                if (useCache) setCachedTranslation(cacheKey, translated);
                return translated;
            }
        } catch (err) {
            lastError = err;
        }
    }

    throw lastError || new Error("Translate failed");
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

// ─── Category Translations (EN / ZH) ─────────────────────────────────────────
export const CATEGORY_TRANSLATIONS_SETTING_KEY = "category_translations";
let cachedCategoryTranslations = null;
let categoryLoadPromise = null;

export function invalidateCategoryTranslationsCache() {
    cachedCategoryTranslations = null;
    categoryLoadPromise = null;
}

export async function getCategoryTranslations({ force = false, prisma: db = defaultPrisma } = {}) {
    const usesCustomDb = db && db !== defaultPrisma;
    if (usesCustomDb) {
        if (typeof db?.setting?.findUnique !== "function") return cachedCategoryTranslations || {};
        try {
            const row = await db.setting.findUnique({ where: { key: CATEGORY_TRANSLATIONS_SETTING_KEY } });
            return normalizeProductTranslationsMap(row?.value);
        } catch {
            return cachedCategoryTranslations || {};
        }
    }
    if (!force && cachedCategoryTranslations !== null) return cachedCategoryTranslations;
    if (!force && categoryLoadPromise) return categoryLoadPromise;

    categoryLoadPromise = (async () => {
        try {
            if (typeof defaultPrisma?.setting?.findUnique !== "function") {
                return cachedCategoryTranslations || {};
            }
            const row = await defaultPrisma.setting.findUnique({ where: { key: CATEGORY_TRANSLATIONS_SETTING_KEY } });
            cachedCategoryTranslations = normalizeProductTranslationsMap(row?.value);
            return cachedCategoryTranslations;
        } catch {
            return cachedCategoryTranslations || {};
        } finally {
            categoryLoadPromise = null;
        }
    })();
    return categoryLoadPromise;
}

async function saveCategoryTranslationsMap(nextMap, db = defaultPrisma) {
    const normalized = normalizeProductTranslationsMap(nextMap);
    if (!db || db === defaultPrisma) {
        cachedCategoryTranslations = normalized;
    }
    if (typeof db?.setting?.upsert === "function") {
        await db.setting.upsert({
            where: { key: CATEGORY_TRANSLATIONS_SETTING_KEY },
            update: { value: JSON.stringify(normalized) },
            create: { key: CATEGORY_TRANSLATIONS_SETTING_KEY, value: JSON.stringify(normalized) },
        });
    }
    return normalized;
}

export async function setCategoryTranslation(categoryId, entry, { prisma: db = defaultPrisma } = {}) {
    const id = String(categoryId || "").trim();
    if (!id) return {};
    const current = { ...(await getCategoryTranslations({ force: true, prisma: db })) };
    const cleanEntry = normalizeProductTranslationEntry(entry);
    if (Object.keys(cleanEntry).length === 0) {
        delete current[id];
    } else {
        current[id] = cleanEntry;
    }
    const saved = await saveCategoryTranslationsMap(current, db);
    return saved[id] || {};
}

export async function setCategoryTranslationsBatch(patchById, { prisma: db = defaultPrisma } = {}) {
    if (!patchById || typeof patchById !== "object") {
        return getCategoryTranslations({ prisma: db });
    }
    const entries = Object.entries(patchById);
    if (entries.length === 0) return getCategoryTranslations({ prisma: db });

    const current = { ...(await getCategoryTranslations({ force: true, prisma: db })) };
    let changed = false;
    for (const [rawId, entry] of entries) {
        const id = String(rawId || "").trim();
        if (!id) continue;
        const cleanEntry = entry ? normalizeProductTranslationEntry(entry) : {};
        if (Object.keys(cleanEntry).length === 0) {
            if (Object.prototype.hasOwnProperty.call(current, id)) {
                delete current[id];
                changed = true;
            }
        } else {
            current[id] = cleanEntry;
            changed = true;
        }
    }
    if (!changed) return current;
    return saveCategoryTranslationsMap(current, db);
}

export function localizeCategory(category, lang = "vi", translationsMap = null) {
    if (!category || typeof category !== "object") return category;
    const normLang = normalizeLangCode(lang);
    if (normLang === "vi") return category;
    const id = category.id ? String(category.id) : "";
    const entry =
        (translationsMap && id ? translationsMap[id] : null) ??
        category.translations ??
        (id && cachedCategoryTranslations ? cachedCategoryTranslations[id] : null);
    const tr = entry && typeof entry === "object" ? entry[normLang] : null;
    if (!tr || typeof tr !== "object") return category;
    return {
        ...category,
        name: cleanString(tr.name) || category.name,
        description: cleanString(tr.description) || category.description,
    };
}
