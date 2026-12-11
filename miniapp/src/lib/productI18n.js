const PRODUCT_SHEET_DICT = {
  vi: {
    descTab: "Mô tả",
    noteTab: "Lưu ý bảo hành",
    qtyLabel: "Số lượng",
    couponPlaceholder: "Nhập mã giảm giá (nếu có)",
    applyBtn: "Áp dụng",
    couponRemoved: "Đã gỡ mã giảm giá",
    couponInvalid: "Mã giảm giá không hợp lệ",
    couponApplied: "Đã áp dụng mã {code}",
    subtotal: "Tạm tính ({qty})",
    qtyDiscount: "Giảm theo số lượng (−{pct}%)",
    vipDiscount: "Giảm VIP (−{pct}%)",
    couponDiscount: "Mã {code}",
    totalPay: "Tổng thanh toán",
    outOfStockBtn: "Tạm hết hàng",
    processing: "Đang xử lý...",
    creatingQr: "Đang tạo QR...",
    payWithWallet: "Thanh toán bằng Ví · {amount}",
    walletShort: "Số dư ví thiếu {amount} · Nạp thêm Ví",
    payVietQrBtn: "Chuyển khoản ngân hàng (VietQR)",
    payCryptoBotBtn: "Thanh toán qua @CryptoBot",
    contactAdminBuy: "Liên hệ Admin để đặt mua",
    contactPrice: "Liên hệ",
    qtyTierTitle: "Mua nhiều giảm:",
    soldCountLabel: "Đã bán {count}",
    inStockCountLabel: "Còn {count}",
    autoDeliveryLabel: "Giao tự động",
    flashSaleLabel: "Flash Sale −{pct}%",
    vipPriceLabel: "VIP",
    sortDefault: "Mặc định",
    sortBestseller: "Bán chạy",
    sortPriceAsc: "Giá thấp",
    sortPriceDesc: "Giá cao",
    limitedOffers: "Ưu đãi giới hạn",
    autoDelivery247: "Giao tự động 24/7",
    specialOffer: "Ưu đãi đặc biệt",
    slotLeft: "Còn {left}/{max}",
    savedOfferBtn: "Đã nhận (xem Đơn)",
    claimOfferBtn: "Nhận ưu đãi",
    noProductsFound: "Không tìm thấy sản phẩm",
    resetFilters: "Đặt lại bộ lọc",
    orderFailed: "Không tạo được đơn hàng",
    walletPaidSuccess: "Thanh toán thành công, kiểm tra tin nhắn Bot!",
    walletPaidTitle: "Đã trừ ví thành công",
  },
  en: {
    descTab: "Description",
    noteTab: "Warranty / Notes",
    qtyLabel: "Quantity",
    couponPlaceholder: "Promo code (optional)",
    applyBtn: "Apply",
    couponRemoved: "Promo code removed",
    couponInvalid: "Invalid promo code",
    couponApplied: "Applied code {code}",
    subtotal: "Subtotal ({qty})",
    qtyDiscount: "Bulk discount (−{pct}%)",
    vipDiscount: "VIP discount (−{pct}%)",
    couponDiscount: "Code {code}",
    totalPay: "Total due",
    outOfStockBtn: "Out of stock",
    processing: "Processing...",
    creatingQr: "Creating QR...",
    payWithWallet: "Pay with Wallet · {amount}",
    walletShort: "Wallet short {amount} · Top up Wallet",
    payVietQrBtn: "Bank Transfer (VietQR)",
    payCryptoBotBtn: "Pay via @CryptoBot",
    contactAdminBuy: "Contact Admin to Order",
    contactPrice: "Contact",
    qtyTierTitle: "Bulk discount:",
    soldCountLabel: "Sold {count}",
    inStockCountLabel: "{count} left",
    autoDeliveryLabel: "Auto delivery",
    flashSaleLabel: "Flash Sale −{pct}%",
    vipPriceLabel: "VIP",
    sortDefault: "Default",
    sortBestseller: "Best sellers",
    sortPriceAsc: "Price low to high",
    sortPriceDesc: "Price high to low",
    limitedOffers: "Limited Offers",
    autoDelivery247: "24/7 Auto Delivery",
    specialOffer: "Special Offer",
    slotLeft: "{left}/{max} left",
    claimOfferBtn: "Claim Offer",
    savedOfferBtn: "Claimed (view Orders)",
    noProductsFound: "No products found",
    resetFilters: "Reset filters",
    orderFailed: "Failed to create order",
    walletPaidSuccess: "Payment successful, check Bot messages!",
    walletPaidTitle: "Wallet payment completed",
  },
  zh: {
    descTab: "商品描述",
    noteTab: "质保 / 注意",
    qtyLabel: "数量",
    couponPlaceholder: "优惠码（可选）",
    applyBtn: "使用",
    couponRemoved: "已移除优惠码",
    couponInvalid: "无效的优惠码",
    couponApplied: "已使用优惠码 {code}",
    subtotal: "小计 ({qty})",
    qtyDiscount: "批量折扣 (−{pct}%)",
    vipDiscount: "VIP 折扣 (−{pct}%)",
    couponDiscount: "优惠码 {code}",
    totalPay: "应付总额",
    outOfStockBtn: "暂时缺货",
    processing: "处理中...",
    creatingQr: "正在生成二维码...",
    payWithWallet: "钱包支付 · {amount}",
    walletShort: "钱包还差 {amount} · 去充值",
    payVietQrBtn: "银行扫码转账 (VietQR)",
    payCryptoBotBtn: "通过 @CryptoBot 支付",
    contactAdminBuy: "联系管理员下单",
    contactPrice: "联系询价",
    qtyTierTitle: "多买优惠：",
    soldCountLabel: "已售 {count}",
    inStockCountLabel: "剩余 {count}",
    autoDeliveryLabel: "自动发货",
    flashSaleLabel: "限时闪购 −{pct}%",
    vipPriceLabel: "VIP",
    sortDefault: "默认排序",
    sortBestseller: "销量优先",
    sortPriceAsc: "价格从低到高",
    sortPriceDesc: "价格从高到低",
    limitedOffers: "限时特惠",
    autoDelivery247: "24/7 自动发货",
    specialOffer: "限时特价",
    slotLeft: "仅剩 {left}/{max}",
    claimOfferBtn: "立即领取",
    savedOfferBtn: "已领取（查看订单）",
    noProductsFound: "未找到相关商品",
    resetFilters: "重置筛选",
    orderFailed: "创建订单失败",
    walletPaidSuccess: "支付成功，请查看机器人消息！",
    walletPaidTitle: "钱包扣款成功",
  },
};

export function normalizeShopLang(lang = "vi") {
  const s = String(lang || "vi").trim().toLowerCase();
  if (s.startsWith("en")) return "en";
  if (s.startsWith("zh")) return "zh";
  return "vi";
}

export function sheetTr(lang, key, vars = null) {
  const norm = normalizeShopLang(lang);
  let text = PRODUCT_SHEET_DICT[norm]?.[key] || PRODUCT_SHEET_DICT.vi[key] || key;
  if (vars && typeof vars === "object") {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v ?? ""));
    }
  }
  return text;
}

export function getLocalizedProductCopy(product, lang = "vi") {
  const baseName = product?.name || "";
  const baseDesc = product?.description || "";
  const baseNote = product?.note || "";
  const norm = normalizeShopLang(lang);
  if (!product || norm === "vi") {
    return { name: baseName, description: baseDesc, note: baseNote };
  }
  const tr = product.translations?.[norm];
  if (!tr || typeof tr !== "object") {
    return { name: baseName, description: baseDesc, note: baseNote };
  }
  const pick = (v, fallback) => (typeof v === "string" && v.trim() ? v.trim() : fallback);
  return {
    name: pick(tr.name, baseName),
    description: pick(tr.description, baseDesc),
    note: pick(tr.note, baseNote),
  };
}
