import { Markup } from "telegraf";
import { formatCurrency, truncateText } from "./format.js";
import {
    DEFAULT_ICONS,
    VALID_BUTTON_STYLES,
    getMenuIconsSync,
    getMenuIconIdsSync,
    getMenuButtonStylesSync,
    resolveMenuButtonStyles,
    CUSTOM_EMOJI_ENABLED,
    isMenuActionVisibleSync,
} from "../menu-config.js";
import { getEnabledCryptoNetworks, cryptoNetworkLabel } from "../payment/crypto.js";
import { isCryptoPayConfigured } from "../payment/cryptopay.js";
import { isGpt2apiEnabledSync } from "../gpt2api.js";
import { getMiniAppUrlSync } from "../shop-config.js";
import { formatTokens } from "../apikey-pricing.js";
import { KEY_FILTERS } from "../apikey-renew.js";
import { hasTrackedStockCount, isProductInStock } from "../api-provider.js";
import { resolveProductCopy } from "../product-i18n.js";

/**
 * Nút USDT dựng theo mạng ĐANG BẬT, không hardcode.
 *
 * Trước đây TRC20/BEP20 luôn hiện dù getEnabledCryptoNetworks() đã loại: khách
 * bấm vào rồi mới nhận "chưa cấu hình". Với Binance Pay thì tệ hơn — thiếu token
 * là không đối soát được, nút vẫn hiện là mời khách chuyển tiền vào chỗ không ai
 * kiểm tra.
 *
 * Icon key theo từng mạng để admin đổi được riêng (xem menu-config.js).
 */
const CRYPTO_BUTTONS = {
    trc20: { pay: "PAY_TRC20", deposit: "DEPOSIT_TRC20" },
    bep20: { pay: "PAY_BEP20", deposit: "DEPOSIT_BEP20" },
    binance_pay: { pay: "PAY_BINANCE_PAY", deposit: "DEPOSIT_BINANCE_PAY" },
};

function cryptoPayRows() {
    const buttons = getEnabledCryptoNetworks()
        .filter((network) => CRYPTO_BUTTONS[network])
        .map((network) => navBtn(CRYPTO_BUTTONS[network].pay, `USDT ${cryptoNetworkLabel(network)}`, `PAY_CRYPTO:${network}`));
    // Hai nút một dòng cho gọn; số lẻ thì nút cuối chiếm cả dòng.
    const rows = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    return rows;
}

export function buildCryptoDepositRows({ lang = "vi" } = {}) {
    return getEnabledCryptoNetworks()
        .filter((network) => CRYPTO_BUTTONS[network])
        .map((network) => {
            const label = network === "bep20"
                ? lang === "en"
                    ? "Top up USDT via BEP20"
                    : lang === "zh"
                        ? "通过 BEP20 充值 USDT"
                        : "Nạp USDT qua BEP20"
                : network === "trc20"
                    ? lang === "en"
                        ? "Top up USDT via TRC20"
                        : lang === "zh"
                            ? "通过 TRC20 充值 USDT"
                            : "Nạp USDT qua TRC20"
                    : lang === "en"
                        ? "Top up USD via Binance ID"
                        : lang === "zh"
                            ? "通过币安 ID 充值 USD"
                            : "Nạp USD qua Binance ID";
            return [navBtn(CRYPTO_BUTTONS[network].deposit, label, `DEPOSIT_CRYPTO:${network}`)];
        });
}

const UI_LABELS = {
    vi: {
        openMiniApp: "Mở Cửa Hàng Mini App",
        buy: "Mua hàng",
        wallet: "Ví",
        orders: "Đơn hàng",
        account: "Tài khoản",
        products: "Sản phẩm",
        help: "Hỗ trợ",
        referral: "Giới thiệu & Điểm",
        language: "Ngôn ngữ",
        hideMenu: "Ẩn menu",
        menu: "Menu",
        back: "Quay lại",
        categories: "Danh mục",
        otherPackages: "Gói khác",
        chooseAgain: "Chọn lại",
        payWallet: "Trừ ví",
        payBankQr: "QR ngân hàng",
        payQr: "Thanh toán QR",
        depositWallet: "Nạp ví",
        continueShop: "Mua tiếp",
        showQr: "Hiện lại QR thanh toán",
        checkBank: "Tôi đã chuyển, kiểm tra lại",
        showUsdt: "Hiện lại thanh toán USDT",
        checkUsdt: "Tôi đã chuyển USDT, kiểm tra",
        cancelOrder: "Hủy đơn",
        refresh: "Làm mới",
        buyAgain: "Mua lại",
        customAmount: "Nhập số khác",
        txHistory: "Lịch sử giao dịch",
        contactAdmin: "Liên hệ Admin",
        channel: "Channel",
        helpBuying: "Cách mua hàng",
        helpPayment: "Thanh toán & giao hàng",
        helpWallet: "Hướng dẫn nạp ví",
        helpReferral: "Chương trình giới thiệu",
        openWallet: "Mở ví",
        previous: "Trước",
        next: "Sau",
        outOfStock: "Hết hàng",
        customQuantity: "Số lượng khác...",
        giftcode: "Nhập GIFTCODE",
        buyApiKey: "Tạo API key",
        myApiKeys: "API key của tôi",
        apiKeyRewards: "Quà tặng & Đổi điểm",
        document: "Tài liệu",
        customRpm: "Nhập RPM khác",
        customTpm: "Nhập TPM khác",
        customDays: "Nhập số ngày khác",
        renewCustomTokens: "Nhập số token",
        renewCustomDays: "Nhập số ngày",
        renewCustomRpm: "Nhập RPM",
        daysUnlimited: "Không hết hạn",
        rpmDefault: "Mặc định",
        tpmDefault: "Mặc định nhóm",
    },
    en: {
        openMiniApp: "Open Shop Mini App",
        buy: "Buy",
        wallet: "Wallet",
        orders: "Orders",
        account: "Account",
        products: "Products",
        help: "Help",
        referral: "Referral & Points",
        language: "Language",
        hideMenu: "Hide menu",
        menu: "Menu",
        back: "Back",
        categories: "Categories",
        otherPackages: "Other products",
        chooseAgain: "Choose again",
        payWallet: "Pay wallet",
        payBankQr: "Bank QR",
        payQr: "Pay by QR",
        depositWallet: "Deposit wallet",
        continueShop: "Continue shopping",
        showQr: "Show payment QR",
        checkBank: "I have paid, check again",
        showUsdt: "Show USDT payment",
        checkUsdt: "I sent USDT, check",
        cancelOrder: "Cancel order",
        refresh: "Refresh",
        buyAgain: "Buy again",
        customAmount: "Custom amount",
        txHistory: "Transaction history",
        contactAdmin: "Contact Admin",
        channel: "Channel",
        helpBuying: "How to buy",
        helpPayment: "Payment & delivery",
        helpWallet: "Wallet deposit guide",
        helpReferral: "Referral program",
        openWallet: "Open wallet",
        previous: "Previous",
        next: "Next",
        outOfStock: "Out of stock",
        customQuantity: "Other quantity...",
        giftcode: "GIFTCODE",
        buyApiKey: "Create API key",
        myApiKeys: "My API keys",
        apiKeyRewards: "Rewards & Redeem",
        document: "Document",
        customRpm: "Custom RPM",
        customTpm: "Custom TPM",
        customDays: "Custom days",
        renewCustomTokens: "Enter tokens",
        renewCustomDays: "Enter days",
        renewCustomRpm: "Enter RPM",
        daysUnlimited: "Never expires",
        rpmDefault: "Default",
        tpmDefault: "Group default",
    },
    zh: {
        openMiniApp: "打开迷你商店",
        buy: "购买",
        wallet: "钱包",
        orders: "订单",
        account: "账户",
        products: "商品",
        help: "帮助",
        referral: "推荐与积分",
        language: "语言",
        hideMenu: "隐藏菜单",
        menu: "菜单",
        back: "返回",
        categories: "分类",
        otherPackages: "其他商品",
        chooseAgain: "重新选择",
        payWallet: "钱包付款",
        payBankQr: "银行二维码",
        payQr: "二维码支付",
        depositWallet: "充值钱包",
        continueShop: "继续购买",
        showQr: "显示支付二维码",
        checkBank: "我已付款，重新检查",
        showUsdt: "显示 USDT 支付",
        checkUsdt: "我已转 USDT，检查",
        cancelOrder: "取消订单",
        refresh: "刷新",
        buyAgain: "再次购买",
        customAmount: "自定义金额",
        txHistory: "交易记录",
        contactAdmin: "联系管理员",
        channel: "频道",
        helpBuying: "如何购买",
        helpPayment: "支付和发货",
        helpWallet: "钱包充值指南",
        helpReferral: "推荐计划",
        openWallet: "打开钱包",
        previous: "上一页",
        next: "下一页",
        outOfStock: "缺货",
        customQuantity: "其他数量...",
        giftcode: "兑换礼品码",
        buyApiKey: "创建 API 密钥",
        myApiKeys: "我的 API 密钥",
        document: "文档",
        customRpm: "自定义 RPM",
        customTpm: "自定义 TPM",
        customDays: "自定义天数",
        renewCustomTokens: "输入 token 数",
        renewCustomDays: "输入天数",
        renewCustomRpm: "输入 RPM",
        daysUnlimited: "永不过期",
        rpmDefault: "默认",
        tpmDefault: "分组默认",
    },
};

function uiLabel(lang = "vi", key, fallback) {
    return UI_LABELS[lang]?.[key] || UI_LABELS.vi[key] || fallback;
}

function productPrice(product) {
    return product.price > 0 ? formatCurrency(product.price, product.currency) : "Liên hệ";
}

function formatCompactButtonPrice(product) {
    const raw = Number(product?.price);
    if (!Number.isFinite(raw) || raw <= 0) return "";
    const cur = String(product?.currency || "VND").trim().toUpperCase();
    if (cur === "USD" || cur === "USDT") {
        return `$${Number(raw.toFixed(2))}`;
    }
    const rounded = Math.round(raw);
    if (rounded < 1000) return `${rounded}đ`;
    if (rounded % 1000 === 0) return `${Math.round(rounded / 1000).toLocaleString("vi-VN")}k`;
    if (rounded % 100 === 0) return `${Number((rounded / 1000).toFixed(1))}k`;
    return `${rounded.toLocaleString("vi-VN")}đ`;
}

const MAX_PRODUCT_BUTTON_CHARS = 62;

export function resolveProductButtonIcon(product, { emojiById = new Map(), category = null } = {}) {
    const emoji = emojiById?.get?.(product?.id) || null;
    const ownEmojiId = String(product?.iconEmojiId || "").trim() || null;
    const catEmojiId = String(category?.iconEmojiId || "").trim() || null;
    const rawCustomId = ownEmojiId || String(emoji?.id || "").trim() || catEmojiId || null;
    const customEmojiId = CUSTOM_EMOJI_ENABLED ? rawCustomId : null;

    if (customEmojiId) {
        return { customEmojiId, unicodeIcon: "" };
    }

    // Khi danh mục chỉ dùng emoji thường (vd 🎨 XINGTU, ✨ WINK) hoặc CUSTOM_EMOJI_ENABLED=false,
    // kế thừa đúng emoji của danh mục thay vì bắt admin nhập icon cho từng sản phẩm.
    const unicodeIcon = emoji?.fromCategory
        ? String(emoji.char || "").trim()
        : String(category?.icon || "").trim();
    return { customEmojiId: null, unicodeIcon };
}

export function compactProductLabel(product, { stockById = new Map(), soldById = new Map(), emojiById = new Map(), category = null, lang = "vi", flashPct = 0, outOfStockLabel = null } = {}) {
    // Nhãn nút KHÔNG parse HTML và bị Telegram giới hạn, nên dấu hiệu flash sale ở
    // đây chỉ là ⚡ đầu nhãn và −N% cuối nhãn; giá gọn `| 42k` nằm ngay sau tên để
    // khách nhìn thấy giá luôn không cần bấm vào chi tiết. Tính phần tên còn lại theo
    // độ dài tag tồn kho / giá / flash / icon danh mục để giữ giá luôn hiển thị đủ.
    const pct = Number(flashPct) > 0 ? Number(flashPct) : 0;
    const { unicodeIcon } = resolveProductButtonIcon(product, { emojiById, category });
    const rawName = resolveProductCopy(product, lang).name || product.name;
    const rawCount = stockById.get(product.id);
    const hasStockTag = hasTrackedStockCount(product, rawCount);
    const skipDupUnicode = Boolean(unicodeIcon && !hasStockTag && String(rawName || "").trimStart().startsWith(unicodeIcon));
    const iconPrefix = unicodeIcon && !skipDupUnicode ? `${unicodeIcon} ` : "";
    const prefix = `${iconPrefix}${pct ? "⚡ " : ""}`;
    const priceStr = formatCompactButtonPrice(product);
    const priceTag = priceStr ? ` | ${priceStr}` : "";
    const suffix = pct ? ` −${pct}%` : "";
    const tail = `${priceTag}${suffix}`;
    if (hasStockTag) {
        const count = rawCount ?? 0;
        const stockTag = count > 0 ? `[${count}]` : `[${outOfStockLabel || uiLabel(lang, "outOfStock")}]`;
        const maxNameLen = Math.max(24, MAX_PRODUCT_BUTTON_CHARS - prefix.length - stockTag.length - 1 - tail.length);
        const name = truncateText(rawName, maxNameLen).toUpperCase();
        return `${prefix}${stockTag} ${name}${tail}`;
    }

    const maxNameLen = Math.max(28, MAX_PRODUCT_BUTTON_CHARS - prefix.length - tail.length);
    return `${prefix}${truncateText(rawName, maxNameLen).toUpperCase()}${tail}`;
}

export function buildProductButton(product, { stockById = new Map(), soldById = new Map(), emojiById = new Map(), category = null, lang = "vi", flashPct = 0, outOfStockLabel = null } = {}) {
    const { customEmojiId } = resolveProductButtonIcon(product, { emojiById, category });
    const btn = {
        text: compactProductLabel(product, { stockById, soldById, emojiById, category, lang, flashPct, outOfStockLabel }),
        callback_data: `product:${product.id}`,
        style: isProductInStock(product, stockById.get(product.id)) ? "success" : "danger",
    };
    if (customEmojiId) btn.icon_custom_emoji_id = customEmojiId;
    return btn;
}

function buildCategoryButton(category) {
    const count = category._count?.products ?? category.productCount ?? 0;
    const fallbackIcon = getMenuIconsSync().CATEGORY_FALLBACK ?? DEFAULT_ICONS.CATEGORY_FALLBACK;
    // Chỉ bỏ icon tĩnh khi icon động thật sự render được (xem CUSTOM_EMOJI_ENABLED).
    const emojiId = CUSTOM_EMOJI_ENABLED ? category.iconEmojiId : null;
    const text = emojiId
        ? `${truncateText(category.name, 36)} · ${count}`
        : `${category.icon || fallbackIcon} ${truncateText(category.name, 36)} · ${count}`;

    return {
        text,
        callback_data: `category:${category.id}`,
        style: "primary",
        ...(emojiId ? { icon_custom_emoji_id: emojiId } : {}),
    };
}

function ic(action, icons) {
    return icons[action] ?? DEFAULT_ICONS[action] ?? "";
}

const LEADING_ICON_RE = /^[\p{Extended_Pictographic}\u2000-\u3300\uE000-\uF8FF\uFE00-\uFE0F\s←→⬆️⬇️🔄💬✔️✓✅❌👛🔙🔜]+\s*/u;

export function stripLeadingEmoji(label) {
    if (typeof label !== "string") return label;
    const stripped = label.replace(LEADING_ICON_RE, "").trim();
    return stripped || label;
}

// Builds a nav button using current cached icon config (supports custom animated emoji)
export function navBtn(action, label, callbackData, style = null) {
    const icons = getMenuIconsSync();
    const iconIds = getMenuIconIdsSync();
    const id = iconIds[action];
    const cleanLabel = stripLeadingEmoji(label);
    const btn = {
        text: id ? cleanLabel : `${icons[action] ?? DEFAULT_ICONS[action] ?? ""} ${cleanLabel}`.trim(),
        callback_data: callbackData ?? action,
    };
    if (id) btn.icon_custom_emoji_id = id;
    if (style && VALID_BUTTON_STYLES.has(style)) btn.style = style;
    return btn;
}

export function iconUrlBtn(action, label, url, style = null) {
    const icons = getMenuIconsSync();
    const iconIds = getMenuIconIdsSync();
    const id = iconIds[action];
    const cleanLabel = stripLeadingEmoji(label);
    const btn = {
        text: id ? cleanLabel : `${icons[action] ?? DEFAULT_ICONS[action] ?? ""} ${cleanLabel}`.trim(),
        url,
    };
    if (id) btn.icon_custom_emoji_id = id;
    if (style && VALID_BUTTON_STYLES.has(style)) btn.style = style;
    return btn;
}

export function iconWebAppBtn(action, label, url, style = null) {
    const icons = getMenuIconsSync();
    const iconIds = getMenuIconIdsSync();
    const id = iconIds[action];
    const cleanLabel = stripLeadingEmoji(label);
    const btn = {
        text: id ? cleanLabel : `${icons[action] ?? DEFAULT_ICONS[action] ?? ""} ${cleanLabel}`.trim(),
        web_app: { url },
    };
    if (id) btn.icon_custom_emoji_id = id;
    if (style && VALID_BUTTON_STYLES.has(style)) btn.style = style;
    return btn;
}

export function buildMainMenuKeyboard({ isAdmin = false, icons = {}, iconIds = {}, buttonStyles = null, lang = "vi" } = {}) {
    const styles = buttonStyles ? resolveMenuButtonStyles(buttonStyles) : getMenuButtonStylesSync();
    const b = (action, label) => {
        const id = iconIds[action];
        const style = styles[action];
        const btn = { text: id ? label : `${ic(action, icons)} ${label}`.trim(), callback_data: action };
        if (id) btn.icon_custom_emoji_id = id;
        if (style) btn.style = style;
        return btn;
    };
    // Link ngoài: Channel + Liên hệ Admin (lấy từ ENV). Dùng iconUrlBtn để theo đúng
    // hệ thống icon config (JOIN_GROUP cho Channel, CONTACT_ADMIN cho Liên hệ Admin) —
    // admin đổi được, không hardcode emoji. Chỉ hiện nếu có URL.
    const channelUrl = process.env.SUPPORT_CHANNEL_URL || process.env.REQUIRED_GROUP_URL || "";
    const adminUser = (process.env.ADMIN_TELEGRAM || "").replace(/^@/, "");
    // Admin ẩn nút nào thì nút đó biến khỏi menu (tab "Menu Buttons" trong web
    // admin). Hàng nào rỗng sạch thì bỏ luôn hàng, không để lại khoảng trống.
    const vis = (action) => isMenuActionVisibleSync(action);
    const pushRow = (rows, ...btns) => {
        const row = btns.filter(Boolean);
        if (row.length) rows.push(row);
    };

    const linkRow = (lg) => {
        const row = [];
        if (channelUrl && vis("JOIN_GROUP")) row.push(iconUrlBtn("JOIN_GROUP", uiLabel(lg, "channel"), channelUrl, styles.JOIN_GROUP));
        if (adminUser && vis("CONTACT_ADMIN")) row.push(iconUrlBtn("CONTACT_ADMIN", uiLabel(lg, "contactAdmin"), `https://t.me/${adminUser}`, styles.CONTACT_ADMIN));
        return row;
    };

    // Bố cục theo phong cách shop: nút quan trọng full-width trên cùng, phần còn lại
    // 2 cột, và hàng link (Channel / Liên hệ Admin) ở cuối.
    //
    // GIFTCODE + Tạo API key nằm NGAY DƯỚI "Mua hàng": đây là hai lối vào chính của
    // cửa hàng key, đặt sâu trong menu Ví thì khách không tìm ra. Hai nút này chỉ hiện
    // khi GPT2API đã cấu hình xong (base + adm_ token + user_id) — nút dẫn tới màn báo
    // "chưa cấu hình" thì thà không hiện.
    const buildRows = (lg) => {
        const rows = [];
        const miniAppUrl = getMiniAppUrlSync();
        if (miniAppUrl && vis("OPEN_MINI_APP")) {
            rows.push([iconWebAppBtn("OPEN_MINI_APP", uiLabel(lg, "openMiniApp"), miniAppUrl, styles.OPEN_MINI_APP)]);
        }
        pushRow(rows, vis("LIST_PRODUCTS") && b("LIST_PRODUCTS", uiLabel(lg, "buy"))); // Mua hàng — full width
        if (isGpt2apiEnabledSync()) {
            pushRow(rows, vis("APIKEY_BUY") && b("APIKEY_BUY", uiLabel(lg, "buyApiKey"))); // Tạo API key — full width nằm giữa
            pushRow(rows, vis("REDEEM_GIFTCODE") && b("REDEEM_GIFTCODE", uiLabel(lg, "giftcode")));
        }
        pushRow(rows,
            vis("ALL_PRODUCTS") && b("ALL_PRODUCTS", uiLabel(lg, "products")),
            vis("WALLET") && b("WALLET", uiLabel(lg, "wallet")),
        );
        pushRow(rows,
            vis("MY_ORDERS") && b("MY_ORDERS", uiLabel(lg, "orders")),
            vis("ACCOUNT") && b("ACCOUNT", uiLabel(lg, "account")),
        );
        pushRow(rows, vis("REFERRAL") && b("REFERRAL", uiLabel(lg, "referral")));
        pushRow(rows, vis("HELP") && b("HELP", uiLabel(lg, "help")));
        const links = linkRow(lg);
        // Ngôn ngữ đứng cạnh Liên hệ Admin nếu còn chỗ, ngược lại 1 hàng riêng.
        if (links.length) rows.push(links);
        pushRow(rows, vis("LANGUAGE") && b("LANGUAGE", uiLabel(lg, "language")));
        // Nút admin KHÔNG chịu ảnh hưởng của cấu hình ẩn — admin tự tắt lối vào
        // panel của chính mình là tự khoá cửa.
        if (isAdmin) rows.push([b("ADMIN_PANEL", "Admin Panel")]);
        return rows;
    };

    return Markup.inlineKeyboard(buildRows(lang || "vi"));
}

export function appendReplyMiniAppToken(url, token) {
    const rawUrl = String(url || "").trim();
    const tok = String(token || "").trim();
    if (!rawUrl || !tok) return rawUrl;
    try {
        const parsed = new URL(rawUrl);
        parsed.searchParams.set("tma_sess", tok);
        return parsed.toString();
    } catch {
        return rawUrl;
    }
}

export function buildReplyKeyboard({
    isAdmin = false,
    icons = {},
    iconIds = null,
    buttonStyles = null,
    miniAppSessionToken = "",
    lang = "vi",
} = {}) {
    // Icon động (custom emoji Premium): KeyboardButton.icon_custom_emoji_id hiện emoji
    // trước text, nên khi có ID thì text phải BỎ emoji tĩnh đi (không thì hiện 2 icon).
    // Dispatcher text trong bot.js đã nhận cả label trần để nút vẫn bấm được.
    // Yêu cầu của Telegram: chủ bot có Premium, hoặc bot đã mua username trên Fragment.
    //
    // iconIds PHẢI được caller await và truyền vào. Cache đồng bộ chỉ là fallback:
    // lúc cache nguội (mới khởi động, hoặc admin vừa lưu icon → invalidateMenuCache)
    // getMenuIconIdsSync() trả {} nên bàn phím sẽ mất icon động và Telegram cache
    // bàn phím hỏng đó trên máy user.
    const ids = iconIds || getMenuIconIdsSync();
    const styles = buttonStyles ? resolveMenuButtonStyles(buttonStyles) : getMenuButtonStylesSync();
    const t = (action, label) => {
        const id = ids[action];
        const style = styles[action];
        const text = id ? label : `${ic(action, icons)} ${label}`.trim();
        if (!id && !style) return text;
        return {
            text,
            ...(id ? { icon_custom_emoji_id: id } : {}),
            ...(style ? { style } : {}),
        };
    };
    const replyWebAppBtn = (action, label, url) => {
        const id = ids[action];
        const style = styles[action];
        const cleanLabel = stripLeadingEmoji(label);
        const btn = {
            text: id ? cleanLabel : `${ic(action, icons)} ${cleanLabel}`.trim(),
            web_app: { url },
        };
        if (id) btn.icon_custom_emoji_id = id;
        if (style) btn.style = style;
        return btn;
    };
    // Menu dưới: Mở Mini App / Mua hàng / Tạo API key / Hỗ trợ / Ví / API key của tôi / Nhập GIFTCODE / Ngôn ngữ.
    // Thêm nút Mua hàng (LIST_PRODUCTS) full-width ngay dưới Mở Mini App để đồng bộ
    // lối vào chính với menu inline. Ô đầu hàng kế tiếp vẫn ưu tiên "Tạo API key"
    // (nếu tắt hoặc chưa cấu hình thì rơi về "Sản phẩm").
    // Bàn phím dưới cũng theo cấu hình ẩn — để nút vẫn nằm đây sau khi admin ẩn
    // nó khỏi menu inline thì coi như chưa ẩn được gì.
    const vis = (action) => isMenuActionVisibleSync(action);
    const buildReplyRows = (lg) => {
        const rows = [];
        const miniAppUrl = getMiniAppUrlSync();
        if (miniAppUrl && vis("OPEN_MINI_APP")) {
            const replyMiniAppUrl = appendReplyMiniAppToken(miniAppUrl, miniAppSessionToken);
            rows.push([
                replyWebAppBtn("OPEN_MINI_APP", lg ? uiLabel(lg, "openMiniApp") : "Mở Cửa Hàng Mini App", replyMiniAppUrl),
            ]);
        }
        if (vis("LIST_PRODUCTS")) {
            rows.push([
                t("LIST_PRODUCTS", lg ? uiLabel(lg, "buy") : "Mua hàng"),
            ]);
        }
        const apikeyOk = isGpt2apiEnabledSync() && vis("APIKEY_BUY");
        const first = apikeyOk
            ? t("APIKEY_BUY", lg ? uiLabel(lg, "buyApiKey") : "Tạo API key")
            : (vis("ALL_PRODUCTS") && t("ALL_PRODUCTS", lg ? uiLabel(lg, "products") : "Sản phẩm"));
        const top = [
            first,
            vis("HELP") && t("HELP", lg ? uiLabel(lg, "help") : "Hỗ trợ"),
        ].filter(Boolean);
        if (top.length) rows.push(top);
        // Giftcode và key của tôi chỉ có nghĩa khi cửa hàng API key đang bật — CÙNG
        // điều kiện với menu inline, để hai bàn phím không nói hai điều khác nhau.
        const gptOk = isGpt2apiEnabledSync();
        const money = [
            vis("WALLET") && t("WALLET", lg ? uiLabel(lg, "wallet") : "Ví"),
            gptOk && vis("APIKEY_MY_KEYS")
                && t("APIKEY_MY_KEYS", lg ? uiLabel(lg, "myApiKeys") : "API key của tôi"),
        ].filter(Boolean);
        if (money.length) rows.push(money);
        const tail = [
            gptOk && vis("REDEEM_GIFTCODE")
                && t("REDEEM_GIFTCODE", lg ? uiLabel(lg, "giftcode") : "Nhập GIFTCODE"),
            vis("LANGUAGE") && t("LANGUAGE", lg ? uiLabel(lg, "language") : "Ngôn ngữ"),
        ].filter(Boolean);
        if (tail.length) rows.push(tail);
        if (isAdmin) rows.push([t("ADMIN_PANEL", "Admin Panel")]);
        return rows;
    };

    const rows = buildReplyRows(lang || null);
    // Markup.keyboard([]) gửi một bàn phím rỗng — Telegram giữ nguyên bàn phím cũ
    // trên máy khách, tức là ẩn không ăn. Gỡ hẳn mới đúng ý admin.
    if (!rows.length) return Markup.removeKeyboard();
    return Markup.keyboard(rows).resize();
}

export function buildCategoriesKeyboard(categories, { page = 1, totalPages = 1, lang = "vi" } = {}) {
    const rows = [];
    for (let index = 0; index < categories.length; index += 2) {
        rows.push(categories.slice(index, index + 2).map(buildCategoryButton));
    }

    if (totalPages > 1) {
        const nav = [];
        if (page > 1) nav.push(navBtn("NAV_PREV", uiLabel(lang, "previous"), `category_page:${page - 1}`, "primary"));
        if (page < totalPages) nav.push(navBtn("NAV_NEXT", uiLabel(lang, "next"), `category_page:${page + 1}`, "primary"));
        if (nav.length) rows.push(nav);
    }

    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME", "primary")]);

    return Markup.inlineKeyboard(rows);
}

export function buildProductsKeyboard(products, { categoryId, category = null, page = 1, totalPages = 1, stockById = new Map(), soldById = new Map(), emojiById = new Map(), lang = "vi", flashById = new Map() } = {}) {
    const rows = products.map((product) => {
        // `flashById` rỗng (mặc định) → hệt hành vi cũ. Chỉ khách ĐÃ NHẬN ưu đãi mới
        // có phần tử trong map này, nên người khác nhìn danh sách không thấy gì lạ.
        const btn = buildProductButton(product, {
            stockById,
            soldById,
            emojiById,
            category,
            lang,
            flashPct: flashById.get(product.id)?.discountPct || 0,
        });
        return [btn];
    });

    if (totalPages > 1) {
        const nav = [];
        if (page > 1) nav.push(navBtn("NAV_PREV", uiLabel(lang, "previous"), `products:${categoryId}:${page - 1}`, "primary"));
        if (page < totalPages) nav.push(navBtn("NAV_NEXT", uiLabel(lang, "next"), `products:${categoryId}:${page + 1}`, "primary"));
        if (nav.length) rows.push(nav);
    }

    if (categoryId) {
        rows.push([navBtn("ORDER_REFRESH", uiLabel(lang, "refresh"), `products_refresh:${categoryId}:${page}`, "success")]);
    }

    rows.push([
        navBtn("NAV_CATS", uiLabel(lang, "categories"), "LIST_PRODUCTS", "primary"),
        navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME", "primary"),
    ]);

    return Markup.inlineKeyboard(rows);
}

export function buildProductDetailKeyboard({ productId, inStock = true, categoryId = null, stockCount = null, deliveryMode = "TEXT", promptMode = false, lang = "vi" } = {}) {
    if (!inStock) {
        return Markup.inlineKeyboard([
            [navBtn("OUT_OF_STOCK", uiLabel(lang, "outOfStock"), "NO_PRODUCTS", "danger")],
            [
                navBtn("NAV_CATS", uiLabel(lang, "otherPackages"), categoryId ? `products:${categoryId}:1` : "LIST_PRODUCTS", "primary"),
                navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME", "primary"),
            ],
        ]);
    }

    // promptMode: user will type quantity — no qty buttons needed
    if (promptMode) {
        return Markup.inlineKeyboard([
            [
                navBtn("NAV_CATS", uiLabel(lang, "otherPackages"), categoryId ? `products:${categoryId}:1` : "LIST_PRODUCTS", "primary"),
                navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME", "primary"),
            ],
        ]);
    }

    let quickQtys;
    let hasMore = false;
    if ((deliveryMode === "STOCK_LINES" || deliveryMode === "API_CALL") && stockCount !== null && stockCount > 0) {
        const max = Math.min(stockCount, 5);
        quickQtys = Array.from({ length: max }, (_, i) => i + 1);
        hasMore = stockCount > 5;
    } else {
        quickQtys = [1, 2, 3, 5, 10];
        hasMore = true;
    }

    const rows = [];
    for (let i = 0; i < quickQtys.length; i += 5) {
        rows.push(
            quickQtys.slice(i, i + 5).map((n) => navBtn("BUY_QUANTITY", String(n), `buy_now:${productId}:${n}`, "success"))
        );
    }
    if (hasMore) {
        rows.push([navBtn("CUSTOM_QUANTITY", uiLabel(lang, "customQuantity"), `CUSTOM_QTY:${productId}`, "success")]);
    }
    rows.push([
        navBtn("NAV_CATS", uiLabel(lang, "otherPackages"), categoryId ? `products:${categoryId}:1` : "LIST_PRODUCTS", "primary"),
        navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME", "primary"),
    ]);

    return Markup.inlineKeyboard(rows);
}

export function buildContactProductKeyboard(adminUsername, categoryId = null, lang = "vi") {
    const rows = [];
    if (adminUsername) {
        rows.push([iconUrlBtn("CONTACT_ADMIN", uiLabel(lang, "contactAdmin"), `https://t.me/${adminUsername.replace(/^@/, "")}`)]);
    }
    rows.push([
        navBtn("NAV_CATS", uiLabel(lang, "otherPackages"), categoryId ? `products:${categoryId}:1` : "LIST_PRODUCTS"),
        navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME"),
    ]);
    return Markup.inlineKeyboard(rows);
}

export function buildCheckoutKeyboard({ canPayWallet = false, canDeposit = true, requireWalletTopup = false, lang = "vi" } = {}) {
    const cryptoRows = buildCryptoDepositRows({ lang: lang || "vi" }).map((row) => row.map((button) => ({
        ...button,
        callback_data: button.callback_data.replace("DEPOSIT_CRYPTO:", "PAY_CRYPTO:"),
    })));
    const cryptoBotRow = isCryptoPayConfigured() ? [
        navBtn("PAY_CRYPTOPAY", lang === "en" ? "💳 Crypto Bot (USDT)" : lang === "zh" ? "💳 Crypto Bot (USDT)" : "💳 Crypto Bot (USDT)", "PAY_CRYPTOPAY"),
    ] : null;

    if (lang) {
        const rows = [];
        if (requireWalletTopup) {
            if (canPayWallet) rows.push([navBtn("PAY_WALLET", uiLabel(lang, "payWallet"), "PAY_WALLET")]);
            if (cryptoBotRow) rows.push(cryptoBotRow);
            rows.push(...cryptoRows);
            if (canDeposit) rows.push([navBtn("WALLET_DEPOSIT", uiLabel(lang, "depositWallet"), "WALLET")]);
        } else if (canPayWallet) {
            rows.push([
                navBtn("PAY_WALLET", uiLabel(lang, "payWallet"), "PAY_WALLET"),
                navBtn("PAY_QR", uiLabel(lang, "payBankQr"), "PAY_QR"),
            ]);
            if (cryptoBotRow) rows.push(cryptoBotRow);
            rows.push(...cryptoRows);
        } else {
            rows.push([navBtn("PAY_QR", uiLabel(lang, "payQr"), "PAY_QR")]);
            if (cryptoBotRow) rows.push(cryptoBotRow);
            rows.push(...cryptoRows);
            if (canDeposit) rows.push([navBtn("WALLET_DEPOSIT", uiLabel(lang, "depositWallet"), "WALLET")]);
        }
        rows.push([
            navBtn("NAV_CATS", uiLabel(lang, "chooseAgain"), "LIST_PRODUCTS"),
            navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME"),
        ]);
        return Markup.inlineKeyboard(rows);
    }
    const rows = [];
    if (requireWalletTopup) {
        if (canPayWallet) rows.push([navBtn("PAY_WALLET", "Trừ ví", "PAY_WALLET")]);
        if (cryptoBotRow) rows.push(cryptoBotRow);
        rows.push(...cryptoRows);
        if (canDeposit) rows.push([navBtn("WALLET_DEPOSIT", "Nạp ví", "WALLET")]);
    } else if (canPayWallet) {
        rows.push([
            navBtn("PAY_WALLET", "Trừ ví", "PAY_WALLET"),
            navBtn("PAY_QR", "QR ngân hàng", "PAY_QR"),
        ]);
        if (cryptoBotRow) rows.push(cryptoBotRow);
        rows.push(...cryptoRows);
    } else {
        rows.push([navBtn("PAY_QR", "Thanh toán QR", "PAY_QR")]);
        if (cryptoBotRow) rows.push(cryptoBotRow);
        rows.push(...cryptoRows);
        if (canDeposit) {
            rows.push([navBtn("WALLET_DEPOSIT", "Nạp ví", "WALLET")]);
        }
    }
    rows.push([
        navBtn("NAV_CATS", "Chọn lại", "LIST_PRODUCTS"),
        navBtn("BACK_HOME", "Menu", "BACK_HOME"),
    ]);
    return Markup.inlineKeyboard(rows);
}

export function buildOrderListKeyboard(orders = [], { lang = "vi" } = {}) {
    if (lang) {
        const orderWord = lang === "en" ? "Order" : lang === "zh" ? "订单" : "Đơn";
        const rows = orders.slice(0, 10).map((order) => [
            Markup.button.callback(`${orderWord} ${order.id.slice(-8).toUpperCase()}`, `ORDER:${order.id}`),
        ]);
        rows.push([
            navBtn("CONTINUE_SHOP", uiLabel(lang, "continueShop"), "LIST_PRODUCTS"),
            navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME"),
        ]);
        return Markup.inlineKeyboard(rows);
    }
    const rows = orders.slice(0, 10).map((order) => [
        Markup.button.callback(`Đơn ${order.id.slice(-8).toUpperCase()}`, `ORDER:${order.id}`),
    ]);
    rows.push([
        navBtn("CONTINUE_SHOP", "Mua tiếp", "LIST_PRODUCTS"),
        navBtn("BACK_HOME", "Menu", "BACK_HOME"),
    ]);
    return Markup.inlineKeyboard(rows);
}

export function buildOrderDetailKeyboard(order, { lang = "vi" } = {}) {
    if (lang) {
        const rows = [];
        if (order?.status === "PENDING" && order?.paymentMethod === "vietqr") {
            rows.push([navBtn("SHOW_QR", uiLabel(lang, "showQr"), `SHOW_ORDER_QR:${order.id}`)]);
            rows.push([navBtn("CHECK_PAID", uiLabel(lang, "checkBank"), `ORDER_BANK_CHECK:${order.id}`)]);
        }
        if (order?.status === "PENDING" && String(order?.paymentMethod || "").startsWith("crypto_")) {
            rows.push([navBtn("SHOW_USDT", uiLabel(lang, "showUsdt"), `SHOW_CRYPTO_PAY:${order.id}`)]);
            rows.push([navBtn("CHECK_USDT", uiLabel(lang, "checkUsdt"), `ORDER_CRYPTO_CHECK:${order.id}`)]);
        }
        if (order?.status === "PENDING" && order?.paymentMethod === "cryptopay") {
            if (order.cryptoAddress) {
                rows.push([Markup.button.url(lang === "en" ? "💳 Pay via Crypto Bot" : lang === "zh" ? "💳 前往 Crypto Bot 支付" : "💳 Thanh toán qua Crypto Bot", order.cryptoAddress)]);
            }
            rows.push([navBtn("CHECK_CRYPTOPAY", lang === "en" ? "🔄 Check payment" : lang === "zh" ? "🔄 检查支付状态" : "🔄 Kiểm tra thanh toán", `ORDER_CRYPTOPAY_CHECK:${order.id}`)]);
        }
        rows.push([
            navBtn("ORDER_REFRESH", uiLabel(lang, "refresh"), `ORDER:${order.id}`),
            navBtn("BUY_AGAIN", uiLabel(lang, "buyAgain"), `product:${order.productId}`),
        ]);
        rows.push([
            navBtn("MY_ORDERS", uiLabel(lang, "orders"), "MY_ORDERS"),
            navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME"),
        ]);
        return Markup.inlineKeyboard(rows);
    }
    const rows = [];
    if (order?.status === "PENDING" && order?.paymentMethod === "vietqr") {
        rows.push([navBtn("SHOW_QR", "Hiện lại QR thanh toán", `SHOW_ORDER_QR:${order.id}`)]);
        rows.push([navBtn("CHECK_PAID", "Tôi đã chuyển, kiểm tra lại", `ORDER_BANK_CHECK:${order.id}`)]);
    }
    if (order?.status === "PENDING" && String(order?.paymentMethod || "").startsWith("crypto_")) {
        rows.push([navBtn("SHOW_USDT", "Hiện lại thanh toán USDT", `SHOW_CRYPTO_PAY:${order.id}`)]);
        rows.push([navBtn("CHECK_USDT", "Tôi đã chuyển USDT, kiểm tra", `ORDER_CRYPTO_CHECK:${order.id}`)]);
    }
    if (order?.status === "PENDING" && order?.paymentMethod === "cryptopay") {
        if (order.cryptoAddress) {
            rows.push([Markup.button.url("💳 Thanh toán qua Crypto Bot", order.cryptoAddress)]);
        }
        rows.push([navBtn("CHECK_CRYPTOPAY", "🔄 Kiểm tra thanh toán", `ORDER_CRYPTOPAY_CHECK:${order.id}`)]);
    }
    rows.push([
        navBtn("ORDER_REFRESH", "Làm mới", `ORDER:${order.id}`),
        navBtn("BUY_AGAIN", "Mua lại", `product:${order.productId}`),
    ]);
    rows.push([
        navBtn("MY_ORDERS", "Đơn hàng", "MY_ORDERS"),
        navBtn("BACK_HOME", "Menu", "BACK_HOME"),
    ]);
    return Markup.inlineKeyboard(rows);
}

export function buildWalletKeyboard(presets = null, { lang = "vi" } = {}) {
    const bankLabel = lang === "en" ? "Bank QR top-up" : lang === "zh" ? "银行二维码充值" : "Nạp qua QR ngân hàng";
    const giftLabel = lang === "en" ? "Redeem giftcode" : lang === "zh" ? "兑换礼品码" : "Nhập giftcode";
    const cryptoPayLabel = lang === "en" ? "Top up via Crypto Bot" : lang === "zh" ? "通过 Crypto Bot 充值" : "Nạp qua Crypto Bot (USDT)";
    const cryptoPayRow = isCryptoPayConfigured() ? [[navBtn("DEPOSIT_CRYPTOPAY", cryptoPayLabel, "DEPOSIT_CRYPTOPAY")]] : [];
    if (lang) {
        return Markup.inlineKeyboard([
            [navBtn("DEPOSIT_BANK", bankLabel, "DEPOSIT_BANK")],
            ...cryptoPayRow,
            ...buildCryptoDepositRows({ lang }),
            [navBtn("REDEEM_GIFTCODE", giftLabel, "REDEEM_GIFTCODE")],
            [navBtn("TX_HISTORY", uiLabel(lang, "txHistory"), "TX_HISTORY")],
            [navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")],
        ]);
    }

    return Markup.inlineKeyboard([
        [navBtn("DEPOSIT_BANK", "Nạp qua QR ngân hàng", "DEPOSIT_BANK")],
        ...cryptoPayRow,
        ...buildCryptoDepositRows({ lang: "vi" }),
        [navBtn("REDEEM_GIFTCODE", "Nhập giftcode", "REDEEM_GIFTCODE")],
        [navBtn("TX_HISTORY", "Lịch sử giao dịch", "TX_HISTORY")],
        [navBtn("BACK_HOME", "Menu", "BACK_HOME")],
    ]);
}

/**
 * Bàn phím sau khi giao key — dẫn tới danh sách key và tài liệu.
 * docUrl rỗng thì bỏ nút Tài liệu (URL rỗng làm Telegram từ chối cả bàn phím).
 */
export function buildApiKeyDeliveredKeyboard({ lang = "vi", docUrl = "" } = {}) {
    const rows = [[navBtn("APIKEY_MY_KEYS", uiLabel(lang, "myApiKeys"), "APIKEY_MINE")]];
    if (docUrl) rows.push([iconUrlBtn("APIKEY_DOCS", uiLabel(lang, "document"), docUrl)]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bàn phím màn "API key của tôi".
 *
 * `renewable` = mảng { n, id } của những key GIA HẠN ĐƯỢC, `n` là số thứ tự đúng
 * như trong tin nhắn (khách bấm "Gia hạn #2" phải khớp dòng số 2 họ đang nhìn).
 * `filter` = bộ lọc đang bật, `counts` = số key của từng bộ lọc (từ arrangeKeys)
 * để vẽ nhãn "Sắp hết (3)". Không truyền `counts` thì không hiện hàng nút lọc.
 */
const KEY_FILTER_LABELS = {
    vi: { all: "Tất cả", active: "Còn dùng", low: "Sắp hết", exhausted: "Hết quota", expired: "Hết hạn" },
    en: { all: "All", active: "Usable", low: "Running low", exhausted: "No quota", expired: "Expired" },
    zh: { all: "全部", active: "可用", low: "即将用完", exhausted: "配额用尽", expired: "已过期" },
};

export function buildMyKeysKeyboard({
    lang = "vi", docUrl = "", renewable = [], filter = "all", counts = null,
} = {}) {
    const rows = [];
    const renewLabel = lang === "en" ? "Renew" : lang === "zh" ? "续期" : "Gia hạn";
    const btns = renewable.slice(0, 8).map((r) => navBtn("APIKEY_RENEW", `${renewLabel} #${r.n}`, `APIKEY_RN:${r.id}`));
    for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));

    // Bộ lọc. Chỉ hiện những lựa chọn CÓ key bên trong (ngoài "Tất cả" và lựa
    // chọn đang bật) — nút "Hết hạn (0)" chỉ tổ làm khách bấm vào chỗ trống.
    const L = KEY_FILTER_LABELS[lang] || KEY_FILTER_LABELS.vi;
    if (counts) {
        // Khách mà key nào cũng khoẻ thì bộ lọc chỉ là rác màn hình: mọi nút cho
        // ra cùng một danh sách. Chỉ hiện khi thật sự có key sắp/đã hết — hoặc
        // khi đang bật một bộ lọc (không thì họ kẹt, không có đường về "Tất cả").
        const hasVariety = counts.active < counts.all || counts.low > 0;
        const available = hasVariety || filter !== "all"
            ? KEY_FILTERS.filter((f) => f === "all" || f === filter || counts[f] > 0)
            : [];
        if (available.length > 1) {
            const fb = available.map((f) => {
                const n = counts[f] ?? 0;
                // Dấu chấm đánh dấu lựa chọn đang bật — Telegram không có trạng
                // thái "nút đang chọn", phải tự vẽ vào nhãn.
                const label = `${f === filter ? "• " : ""}${L[f]}${f === "all" ? "" : ` (${n})`}`;
                return Markup.button.callback(label, `APIKEY_FLT:${f}`);
            });
            for (let i = 0; i < fb.length; i += 3) rows.push(fb.slice(i, i + 3));
        }
    }

    if (docUrl) rows.push([iconUrlBtn("APIKEY_DOCS", uiLabel(lang, "document"), docUrl)]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bàn phím gia hạn MỘT key: gói token nạp thêm và gói ngày gia hạn, mỗi nút là
 * một lần mua độc lập (đơn giản hơn hẳn một wizard hai bước, và khách muốn cả
 * hai thì bấm hai lần).
 *
 * `tokenOpts` / `dayOpts` = [{ v, label }] đã dựng sẵn nhãn kèm giá ở bot.js —
 * keyboards.js không biết giá.
 */
export function buildApiKeyRenewKeyboard(keyId, {
    lang = "vi", tokenOpts = [], dayOpts = [], rpmOpts = [], bundleOpts = [], comboOpts = [],
    customTokens = false, customDays = false, customRpm = false,
} = {}) {
    const rows = [];
    // Gia hạn ngày + nâng RPM trong một đơn (key đã hết hạn): callback mang ngày và RPM mới.
    for (const o of comboOpts) rows.push([Markup.button.callback(o.label, `APIKEY_RNX:${keyId}:${o.d}:${o.r}`)]);
    // Gói "hồi sinh" (token + ngày trong MỘT đơn) lên đầu: key chết cần cả hai.
    for (const o of bundleOpts) rows.push([Markup.button.callback(o.label, `APIKEY_RNB:${keyId}:${o.m}:${o.d}`)]);
    const tb = tokenOpts.map((o) => Markup.button.callback(o.label, `APIKEY_RNT:${keyId}:${o.v}`));
    for (let i = 0; i < tb.length; i += 2) rows.push(tb.slice(i, i + 2));
    const db = dayOpts.map((o) => Markup.button.callback(o.label, `APIKEY_RND:${keyId}:${o.v}`));
    for (let i = 0; i < db.length; i += 2) rows.push(db.slice(i, i + 2));
    const rb = rpmOpts.map((o) => Markup.button.callback(o.label, `APIKEY_RNR:${keyId}:${o.v}`));
    for (let i = 0; i < rb.length; i += 2) rows.push(rb.slice(i, i + 2));
    const custom = [];
    if (customTokens) custom.push(Markup.button.callback(uiLabel(lang, "renewCustomTokens", "Nhập số token"), `APIKEY_RNTC:${keyId}`));
    if (customDays) custom.push(Markup.button.callback(uiLabel(lang, "renewCustomDays", "Nhập số ngày"), `APIKEY_RNDC:${keyId}`));
    if (customRpm) custom.push(Markup.button.callback(uiLabel(lang, "renewCustomRpm", "Nhập RPM"), `APIKEY_RNRC:${keyId}`));
    for (let i = 0; i < custom.length; i += 2) rows.push(custom.slice(i, i + 2));
    rows.push([navBtn("NAV_BACK", uiLabel(lang, "chooseAgain"), "APIKEY_MINE")]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bàn phím chọn gói token khi mua key. `presetsM` là mảng số TRIỆU token,
 * `priceOf` trả nhãn giá cho một lượng token thô.
 */
export function buildApiKeyBuyKeyboard(presetsM = [], priceOf = () => "", { lang = "vi", pid = 1, showBack = false } = {}) {
    const rows = [];
    // formatTokens chứ không phải `${m}M`: gói 1000 triệu phải hiện "1B" cho gọn,
    // khớp với cách /mykey và tin giao key hiển thị quota.
    const buttons = presetsM.map((m) => Markup.button.callback(
        `${formatTokens(m * 1_000_000)} · ${priceOf(m * 1_000_000)}`,
        `APIKEY_BUY_TOK:${pid}:${m * 1_000_000}`,
    ));
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([navBtn("APIKEY_CUSTOM", uiLabel(lang, "customAmount"), `APIKEY_BUY_CUSTOM:${pid}`)]);
    // Chỉ có nút lùi khi thật sự có bước trước để lùi về (shop mở nhiều server).
    if (showBack) rows.push([navBtn("NAV_BACK", uiLabel(lang, "chooseAgain"), "APIKEY_BUY")]);
    rows.push([
        navBtn("APIKEY_MY_KEYS", uiLabel(lang, "myApiKeys"), "APIKEY_MINE"),
        navBtn("GIFT_WIN", uiLabel(lang, "apiKeyRewards", "Quà tặng & Đổi điểm"), "APIKEY_REWARDS"),
    ]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bước 0 — chọn "server" (profile). Chỉ hiện khi shop bật từ 2 profile trở lên;
 * một profile thì bot vào thẳng bước token, giữ nguyên luồng cũ.
 *
 * `profiles` là mảng { id, label } đã dựng sẵn nhãn ở bot.js — keyboards.js
 * không biết gì về giá nên không tự ghép được.
 */
export function buildApiKeyServerKeyboard(profiles = [], { lang = "vi" } = {}) {
    const rows = profiles.map((p) => [Markup.button.callback(p.label, `APIKEY_SRV:${p.id}`)]);
    rows.push([
        navBtn("APIKEY_MY_KEYS", uiLabel(lang, "myApiKeys"), "APIKEY_MINE"),
        navBtn("GIFT_WIN", uiLabel(lang, "apiKeyRewards", "Quà tặng & Đổi điểm"), "APIKEY_REWARDS"),
    ]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bước 2 — chọn RPM. `presets` là mảng số request/phút; `defaultRpm` được đánh
 * dấu để khách biết mốc cấu hình sẵn của shop. Nút "nhập RPM khác" cho khách tự
 * gõ số ngoài preset.
 *
 * Callback mang theo `tokens` vì mỗi bước là một tin nhắn độc lập — session có
 * thể mất sau restart, callback data thì không.
 */
export function buildApiKeyRpmKeyboard(pid, tokens, presets = [], { lang = "vi", defaultRpm = 0 } = {}) {
    const rows = [];
    const buttons = presets.map((rpm) => Markup.button.callback(
        rpm === defaultRpm ? `${rpm} · ${uiLabel(lang, "rpmDefault")}` : String(rpm),
        `APIKEY_RPM:${pid}:${tokens}:${rpm}`,
    ));
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([navBtn("APIKEY_CUSTOM", uiLabel(lang, "customRpm"), `APIKEY_RPM_CUSTOM:${pid}:${tokens}`)]);
    // Lùi về bước CHỌN TOKEN của đúng server này, không phải về đầu luồng — khách
    // đổi gói token thì không phải chọn lại server.
    rows.push([navBtn("NAV_BACK", uiLabel(lang, "chooseAgain"), `APIKEY_SRV:${pid}`)]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bước chọn TPM — chọn giới hạn token mỗi phút (Tokens Per Minute).
 * Giá trị 0 = Mặc định theo nhóm (0 uses group defaults), giống web admin.
 */
export function buildApiKeyTpmKeyboard(pid, tokens, rpm, presets = [], { lang = "vi", defaultTpm = 0 } = {}) {
    const rows = [];
    const fmtTpmBtn = (tpm) => {
        if (tpm === 0) return `0 · ${uiLabel(lang, "tpmDefault", "Mặc định nhóm")}`;
        if (tpm >= 1_000_000) return `${Number((tpm / 1_000_000).toFixed(2))}M TPM`;
        if (tpm >= 1_000) return `${Number((tpm / 1_000).toFixed(1))}K TPM`;
        return `${tpm.toLocaleString("vi-VN")} TPM`;
    };
    const buttons = presets.map((tpm) => Markup.button.callback(
        fmtTpmBtn(tpm),
        `APIKEY_TPM:${pid}:${tokens}:${rpm}:${tpm}`,
    ));
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([navBtn("APIKEY_CUSTOM", uiLabel(lang, "customTpm", "Nhập TPM khác"), `APIKEY_TPM_CUSTOM:${pid}:${tokens}:${rpm}`)]);
    // Lùi về bước chọn RPM
    rows.push([navBtn("NAV_BACK", uiLabel(lang, "chooseAgain", "Chọn lại"), `APIKEY_BUY_TOK:${pid}:${tokens}`)]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu", "Menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

/**
 * Bước chọn số ngày hiệu lực. Luôn có nút "Không hết hạn" (days=0) vì đó là
 * lựa chọn hợp lệ: key chỉ hết khi cạn quota.
 * Hỗ trợ cả chữ ký legacy (pid, tokens, rpm, presets, opts) và chữ ký mới kèm tpm.
 */
export function buildApiKeyDaysKeyboard(pid, tokens, rpm, tpmOrPresets = [], presetsOrOpts = [], maybeOpts = {}) {
    let tpm = 0;
    let presets = [];
    let opts = {};
    const hasExplicitTpm = typeof tpmOrPresets === "number";
    if (hasExplicitTpm) {
        tpm = tpmOrPresets;
        presets = Array.isArray(presetsOrOpts) ? presetsOrOpts : [];
        opts = maybeOpts || {};
    } else {
        presets = Array.isArray(tpmOrPresets) ? tpmOrPresets : [];
        opts = presetsOrOpts || {};
    }
    const { lang = "vi", dayLabel = "ngày" } = opts;
    const rows = [];
    const prefix = hasExplicitTpm
        ? `APIKEY_DAYS:${pid}:${tokens}:${rpm}:${tpm}`
        : `APIKEY_DAYS:${pid}:${tokens}:${rpm}`;
    const buttons = presets.map((d) => Markup.button.callback(
        `${d} ${dayLabel}`,
        `${prefix}:${d}`,
    ));
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([Markup.button.callback(uiLabel(lang, "daysUnlimited"), `${prefix}:0`)]);
    const customData = hasExplicitTpm
        ? `APIKEY_DAYS_CUSTOM:${pid}:${tokens}:${rpm}:${tpm}`
        : `APIKEY_DAYS_CUSTOM:${pid}:${tokens}:${rpm}`;
    rows.push([navBtn("APIKEY_CUSTOM", uiLabel(lang, "customDays"), customData)]);
    const backTarget = hasExplicitTpm
        ? `APIKEY_RPM:${pid}:${tokens}:${rpm}`
        : `APIKEY_BUY_TOK:${pid}:${tokens}`;
    rows.push([navBtn("NAV_BACK", uiLabel(lang, "chooseAgain"), backTarget)]);
    rows.push([navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")]);
    return Markup.inlineKeyboard(rows);
}

export function buildBankDepositKeyboard(presets = null, { lang = "vi" } = {}) {
    const fmt = (n) => n.toLocaleString("vi-VN") + "đ";
    const list = Array.isArray(presets) && presets.length ? presets : [50000, 100000, 200000, 500000];
    const rows = [];
    for (let i = 0; i < list.length; i += 2) {
        rows.push(list.slice(i, i + 2).map((amt) => Markup.button.callback(fmt(amt), `DEPOSIT:${amt}`)));
    }
    rows.push([navBtn("DEPOSIT_CUSTOM", uiLabel(lang, "customAmount"), "DEPOSIT:CUSTOM")]);
    rows.push([navBtn("BACK_WALLET", uiLabel(lang, "wallet"), "WALLET")]);
    return Markup.inlineKeyboard(rows);
}
export function buildSupportKeyboard(adminUsername, { lang = "vi" } = {}) {
    if (lang) {
        const rows = [];
        if (adminUsername) {
            const icons = getMenuIconsSync();
            const iconIds = getMenuIconIdsSync();
            const id = iconIds["CONTACT_ADMIN"];
            const icon = id ? "" : (icons["CONTACT_ADMIN"] ?? DEFAULT_ICONS["CONTACT_ADMIN"] ?? "");
            const btn = {
                text: icon ? `${icon} ${uiLabel(lang, "contactAdmin")}` : uiLabel(lang, "contactAdmin"),
                url: `https://t.me/${adminUsername.replace(/^@/, "")}`,
            };
            if (id) btn.icon_custom_emoji_id = id;
            rows.push([btn]);
        }
        rows.push(
            [navBtn("HELP_BUYING", uiLabel(lang, "helpBuying"), "HELP:BUYING")],
            [navBtn("HELP_PAYMENT", uiLabel(lang, "helpPayment"), "HELP:PAYMENT")],
            [navBtn("HELP_WALLET", uiLabel(lang, "helpWallet"), "HELP:WALLET")],
            [navBtn("HELP_REFERRAL", uiLabel(lang, "helpReferral"), "HELP:REFERRAL")],
            [navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")],
        );
        return Markup.inlineKeyboard(rows);
    }
    const rows = [];
    if (adminUsername) {
        const icons = getMenuIconsSync();
        const iconIds = getMenuIconIdsSync();
        const id = iconIds["CONTACT_ADMIN"];
        const icon = id ? "" : (icons["CONTACT_ADMIN"] ?? DEFAULT_ICONS["CONTACT_ADMIN"] ?? "");
        const btn = {
            text: icon ? `${icon} Liên hệ admin` : "Liên hệ admin",
            url: `https://t.me/${adminUsername.replace(/^@/, "")}`,
        };
        if (id) btn.icon_custom_emoji_id = id;
        rows.push([btn]);
    }
    rows.push(
        [navBtn("HELP_BUYING", "Cách mua hàng", "HELP:BUYING")],
        [navBtn("HELP_PAYMENT", "Thanh toán & giao hàng", "HELP:PAYMENT")],
        [navBtn("HELP_WALLET", "Hướng dẫn nạp ví", "HELP:WALLET")],
        [navBtn("HELP_REFERRAL", "Chương trình giới thiệu", "HELP:REFERRAL")],
        [navBtn("BACK_HOME", "Menu", "BACK_HOME")],
    );
    return Markup.inlineKeyboard(rows);
}

export function buildAccountKeyboard({ lang = "vi" } = {}) {
    const icons = getMenuIconsSync();
    const iconIds = getMenuIconIdsSync();
    const b = (action, label) => {
        const id = iconIds[action];
        const btn = { text: id ? label : `${icons[action] ?? DEFAULT_ICONS[action] ?? ""} ${label}`, callback_data: action };
        if (id) btn.icon_custom_emoji_id = id;
        return btn;
    };
    if (lang) {
        return Markup.inlineKeyboard([
            [b("WALLET", uiLabel(lang, "openWallet"))],
            [b("MY_ORDERS", uiLabel(lang, "orders"))],
            [navBtn("BACK_HOME", uiLabel(lang, "menu"), "BACK_HOME")],
        ]);
    }
    return Markup.inlineKeyboard([
        [b("WALLET", "Mở ví")],
        [b("MY_ORDERS", "Đơn hàng")],
        [navBtn("BACK_HOME", "Menu", "BACK_HOME")],
    ]);
}

export function buildAdminMenuKeyboard() {
    return Markup.inlineKeyboard([
        [
            navBtn("ADMIN_ORDERS", "Đơn hàng", "ADMIN:ORDERS"),
            navBtn("ADMIN_PRODUCTS", "Sản phẩm", "ADMIN:PRODUCTS"),
        ],
        [
            navBtn("ADMIN_CATEGORIES", "Danh mục", "ADMIN:CATEGORIES"),
            navBtn("ADMIN_USERS", "Người dùng", "ADMIN:USERS"),
        ],
        [
            navBtn("ADMIN_STATS", "Thống kê", "ADMIN:STATS"),
            navBtn("ADMIN_WALLET", "Ví khách", "ADMIN:WALLET"),
        ],
        [
            navBtn("ADMIN_GIFTCODES", "Giftcode", "ADMIN:GIFTCODES"),
        ],
        [
            navBtn("ADMIN_BROADCAST", "Broadcast", "ADMIN:BROADCAST"),
            navBtn("ADMIN_EXPORT", "Export", "ADMIN:EXPORT"),
        ],
        [
            navBtn("ADMIN_BACKUP", "Backup", "ADMIN:BACKUP"),
        ],
        [navBtn("ADMIN_MENU_CONFIG", "Giao diện menu", "ADMIN:MENU_CONFIG"), navBtn("ADMIN_WELCOME_CONFIG", "Lời chào", "ADMIN:WELCOME_CONFIG")],
        [navBtn("ADMIN_PRODUCT_DISPLAY", "Hiển thị sản phẩm", "ADMIN:PRODUCT_DISPLAY"), navBtn("ADMIN_SELLER_API", "API Seller", "ADMIN:SELLER_API")],
        // Flash sale đứng riêng một hàng cùng Coupon: cả hai là công cụ khuyến mãi,
        // và nút này dẫn tới một hành động nhắn tin cho TOÀN BỘ khách hàng — nhét nó
        // vào giữa hàng Backup/Export là chỗ dễ bấm nhầm nhất có thể.
        [navBtn("ADMIN_FLASHSALE", "⚡ Flash sale", "ADMIN:FLASHSALE"), navBtn("ADMIN_COUPONS", "Coupon", "ADMIN:COUPONS")],
        [navBtn("BACK_HOME", "Về shop", "BACK_HOME")],
    ]);
}
