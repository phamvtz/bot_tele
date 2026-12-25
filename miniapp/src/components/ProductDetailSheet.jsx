import React, { useEffect, useState } from "react";
import { X, Minus, Plus } from "lucide-react";
import { tmaFetch, makeClientRef } from "../lib/api.js";
import {
  formatVnd,
  formatUsd,
  resolveProductIconUrl,
  getProductMonogram,
} from "../lib/format.js";
import { hapticImpact, hapticNotify, openTelegramUrl } from "../lib/telegram.js";
import { tr } from "../lib/i18n.js";
import { getLocalizedProductCopy, sheetTr } from "../lib/productI18n.js";
import { useToast } from "./Toast.jsx";

export default function ProductDetailSheet({
  product,
  shop,
  balanceVnd = 0,
  lang = "vi",
  onClose,
  onOrderDelivered,
  onPendingPayment,
  onGoTopup,
}) {
  const [qty, setQty] = useState(1);
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerAccountsText, setCustomerAccountsText] = useState("");
  const [couponInput, setCouponInput] = useState("");
  const [appliedCode, setAppliedCode] = useState("");
  const [quote, setQuote] = useState(null);
  const [loadingQuote, setLoadingQuote] = useState(false);
  const [submittingMethod, setSubmittingMethod] = useState("");
  const [activeTab, setActiveTab] = useState("desc");
  const { showToast } = useToast();

  const inputReqs = product?.purchaseRequirements || null;
  const needsEmail = Boolean(inputReqs?.needsCustomerEmail);
  const needsAccounts = Boolean(inputReqs?.needsCustomerAccounts);
  const parsedAccounts = needsAccounts
    ? [...new Set(
        customerAccountsText
          .split(/\r?\n|,/)
          .map((s) => s.trim().replace(/^@+/, "").trim())
          .filter((s) => s.length >= 2 && s.length <= 200 && !/\s/.test(s)),
      )]
    : [];

  const maxQty =
    product?.stockCount !== null && product?.stockCount !== undefined
      ? Math.max(1, Number(product.stockCount || 1))
      : product?.deliveryMode === "STOCK_LINES"
        ? 1
        : 99;

  useEffect(() => {
    if (!product) return;
    setQty(1);
    setCustomerEmail("");
    setCustomerAccountsText("");
    setCouponInput("");
    setAppliedCode("");
    setActiveTab("desc");
  }, [product?.id]);

  useEffect(() => {
    if (needsAccounts) {
      setQty(Math.max(1, Math.min(maxQty, parsedAccounts.length || 1)));
    } else if (needsEmail) {
      setQty(1);
    }
  }, [needsAccounts, needsEmail, parsedAccounts.length, maxQty]);

  useEffect(() => {
    if (!product || product.deliveryMode === "CONTACT") return undefined;
    let cancelled = false;
    setLoadingQuote(true);
    const timer = setTimeout(async () => {
      try {
        const res = await tmaFetch("/orders/quote", {
          method: "POST",
          body: {
            productId: product.id,
            quantity: qty,
            couponCode: appliedCode,
          },
        });
        if (!cancelled) setQuote(res);
      } catch (err) {
        if (!cancelled) showToast(err.message, "error");
      } finally {
        if (!cancelled) setLoadingQuote(false);
      }
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [product?.id, qty, appliedCode]);

  if (!product) return null;

  const pCopy = getLocalizedProductCopy(product, lang);
  const iconUrl = resolveProductIconUrl(product);
  const soldCount = Math.max(0, Number(product.soldCount) || 0);
  const rate = shop?.usdVndRate || 26500;
  const finalVnd = quote?.finalAmountVnd ?? product.priceVnd * qty;
  const finalUsd = quote?.finalUsd ?? Number((finalVnd / rate).toFixed(2));
  const canPayWallet = (quote?.balanceVnd ?? balanceVnd) >= finalVnd;
  const isContact = product.deliveryMode === "CONTACT";
  const usdOnly = Boolean(quote?.requiresWalletTopup ?? product.requiresWalletOrCryptoPay);

  const handleApplyCoupon = () => {
    hapticImpact("light");
    setAppliedCode(couponInput.trim().toUpperCase());
  };

  const handleCheckout = async (method) => {
    if (needsEmail) {
      const cleanEmail = customerEmail.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        hapticNotify("error");
        showToast(
          lang === "en" ? "Please enter a valid Gmail address." : lang === "zh" ? "请输入有效的 Gmail 地址。" : "Vui lòng nhập đúng địa chỉ Gmail nhận lời mời.",
          "error",
        );
        return;
      }
    }
    if (needsAccounts && parsedAccounts.length === 0) {
      hapticNotify("error");
      showToast(
        lang === "en" ? "Please enter at least 1 Telegram Bot username." : lang === "zh" ? "请至少输入一个机器人用户名。" : "Vui lòng nhập ít nhất 1 Username Bot Telegram.",
        "error",
      );
      return;
    }
    hapticImpact("medium");
    setSubmittingMethod(method);
    try {
      const res = await tmaFetch("/orders/checkout", {
        method: "POST",
        body: {
          productId: product.id,
          quantity: needsEmail ? 1 : (needsAccounts ? parsedAccounts.length : qty),
          couponCode: appliedCode,
          paymentMethod: method,
          clientRef: makeClientRef("ord"),
          ...(needsEmail ? { customerEmail: customerEmail.trim().toLowerCase() } : {}),
          ...(needsAccounts ? { customerAccounts: parsedAccounts } : {}),
        },
      });

      if (method === "wallet") {
        hapticNotify("success");
        onOrderDelivered?.({
          orderId: res.orderId,
          shortId: res.shortId,
          title: pCopy.name || res.productName,
          deliveryContent: res.deliveryContent,
          customerDmSkipped: res.customerDmSkipped,
          newBalance: res.newBalance,
        });
      } else if (res.payment) {
        onPendingPayment?.({
          mode: "order",
          targetId: res.orderId,
          shortId: res.shortId,
          title: `${pCopy.name} × ${qty}`,
          amountVnd: res.finalAmountVnd,
          payment: res.payment,
        });
      }
    } catch (err) {
      if (err.code !== "CHANNEL_JOIN_REQUIRED") {
        hapticNotify("error");
        showToast(err.message, "error");
      }
    } finally {
      setSubmittingMethod("");
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/85 animate-fade-in">
      <div className="w-full max-w-lg bg-card border-t border-white/10 rounded-t-[24px] px-5 pt-3 pb-safe-sheet max-h-[90vh] overflow-y-auto animate-sheet-up">
        <div className="w-9 h-1 rounded-full bg-zinc-700/80 mx-auto mb-4" />

        {/* Header */}
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-12 h-12 rounded-2xl bg-elevated border border-white/[0.08] flex items-center justify-center shrink-0 overflow-hidden">
              {iconUrl ? (
                <img src={iconUrl} alt={pCopy.name} className="w-7 h-7 object-contain" />
              ) : (
                <span className="font-mono text-[13px] font-semibold text-zinc-300">
                  {getProductMonogram(product)}
                </span>
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-zinc-400 mb-0.5">
                <span>{product.categoryName}</span>
                <span className="text-zinc-600">·</span>
                <span className={product.inStock ? "text-emerald-400" : "text-rose-400"}>
                  {!product.inStock
                    ? tr(lang, "outOfStock")
                    : product.stockCount !== null && product.stockCount !== undefined
                      ? `${tr(lang, "inStock")} ${product.stockCount}`
                      : product.deliveryMode === "STOCK_LINES"
                        ? tr(lang, "outOfStock")
                        : tr(lang, "autoDelivery")}
                </span>
                <span className="text-zinc-600">·</span>
                <span className="text-zinc-400 tabular">
                  {tr(lang, "sold")}{" "}
                  <span className="font-mono text-zinc-200">{soldCount.toLocaleString("vi-VN")}</span>
                </span>
                {product.flashPct > 0 && (
                  <>
                    <span className="text-zinc-600">·</span>
                    <span className="text-amber-400 font-mono">−{product.flashPct}%</span>
                  </>
                )}
              </div>
              <h3 className="text-[17px] font-semibold tracking-[-0.02em] text-zinc-100 leading-snug">
                {pCopy.name}
              </h3>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-elevated text-zinc-400 hover:text-zinc-100 flex items-center justify-center shrink-0"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Mô tả / Lưu ý */}
        {(pCopy.description || pCopy.note) && (
          <div className="mb-4 rounded-2xl bg-bg border border-white/[0.07] p-3.5">
            {pCopy.description && pCopy.note && (
              <div className="inline-flex p-0.5 rounded-lg bg-elevated mb-2.5">
                <button
                  type="button"
                  onClick={() => setActiveTab("desc")}
                  className={`px-3 py-1 rounded-md text-[12px] font-medium transition-colors ${
                    activeTab === "desc" ? "bg-zinc-100 text-zinc-950" : "text-zinc-400"
                  }`}
                >
                  {sheetTr(lang, "descTab")}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("note")}
                  className={`px-3 py-1 rounded-md text-[12px] font-medium transition-colors ${
                    activeTab === "note" ? "bg-zinc-100 text-zinc-950" : "text-zinc-400"
                  }`}
                >
                  {sheetTr(lang, "noteTab")}
                </button>
              </div>
            )}
            <p className="text-[13px] text-zinc-300 whitespace-pre-line leading-relaxed max-h-36 overflow-y-auto">
              {activeTab === "note" && pCopy.note ? pCopy.note : pCopy.description || pCopy.note}
            </p>
          </div>
        )}

        {isContact ? (
          <button
            type="button"
            onClick={() =>
              openTelegramUrl(`https://t.me/${shop?.supportUsername || shop?.botUsername || ""}`)
            }
            className="w-full h-11 rounded-xl bg-zinc-100 hover:bg-white text-zinc-950 font-semibold text-[14px]"
          >
            {sheetTr(lang, "contactAdminBuy")}
          </button>
        ) : (
          <>
            {/* Bậc chiết khấu số lượng */}
            {Array.isArray(product.quantityTiers) && product.quantityTiers.length > 0 && (
              <div className="mb-3 flex items-center gap-1.5 flex-wrap">
                <span className="text-[12px] text-zinc-400">{sheetTr(lang, "qtyTierTitle")}</span>
                {product.quantityTiers.map((t, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setQty(Math.min(maxQty, Number(t.minQty) || 1))}
                    className="px-2.5 py-1 rounded-lg bg-elevated border border-white/[0.08] text-[12px] font-mono text-zinc-200 hover:border-white/20"
                  >
                    {t.minQty}+ (−{t.discountPercent}%)
                  </button>
                ))}
              </div>
            )}

            {/* Nhập Gmail / Username Bot cho sản phẩm slot hoặc upgrade_account */}
            {needsEmail && (
              <div className="mb-3 space-y-1.5">
                <label className="block text-[12px] text-zinc-300 font-medium">
                  {lang === "en" ? "📧 Gmail address for invitation (1 per order)" : lang === "zh" ? "📧 接收邀请的 Gmail 邮箱（每单限 1 个）" : "📧 Nhập Gmail nhận lời mời (mỗi đơn 1 Gmail)"}
                </label>
                <input
                  type="email"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  placeholder="ten@gmail.com"
                  className="w-full h-10 px-3.5 rounded-xl bg-bg border border-white/[0.12] text-[13px] font-mono text-zinc-100 placeholder:font-sans placeholder:text-zinc-500 focus:outline-none focus:border-white/30"
                />
              </div>
            )}
            {needsAccounts && (
              <div className="mb-3 space-y-1.5">
                <label className="block text-[12px] text-zinc-300 font-medium">
                  {lang === "en" ? "🤖 Telegram Bot username(s) (1 per line)" : lang === "zh" ? "🤖 Telegram 机器人用户名（每行一个）" : "🤖 Nhập Username Bot Telegram (mỗi dòng 1 bot, vd: BotFather)"}
                </label>
                <textarea
                  rows={2}
                  value={customerAccountsText}
                  onChange={(e) => setCustomerAccountsText(e.target.value)}
                  placeholder="BotFather"
                  className="w-full p-3 rounded-xl bg-bg border border-white/[0.12] text-[13px] font-mono text-zinc-100 placeholder:font-sans placeholder:text-zinc-500 focus:outline-none focus:border-white/30 resize-none"
                />
                {parsedAccounts.length > 0 && (
                  <p className="text-[11px] text-emerald-400 font-mono">
                    {lang === "en" ? `Count: ${parsedAccounts.length}` : lang === "zh" ? `数量：${parsedAccounts.length}` : `Số lượng tính phí: ${parsedAccounts.length} bot`}
                  </p>
                )}
              </div>
            )}

            {/* Chọn số lượng */}
            {!needsEmail && !needsAccounts && (
              <div className="flex items-center justify-between px-3.5 py-2.5 rounded-2xl bg-bg border border-white/[0.07] mb-2.5">
                <span className="text-[13px] text-zinc-300">{sheetTr(lang, "qtyLabel")}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="-"
                    disabled={qty <= 1}
                    onClick={() => setQty((q) => Math.max(1, q - 1))}
                    className="w-9 h-9 rounded-xl bg-elevated hover:bg-subtle flex items-center justify-center text-zinc-200 disabled:opacity-35"
                  >
                    <Minus className="w-4 h-4" strokeWidth={1.75} />
                  </button>
                  <span className="w-9 text-center font-mono font-semibold text-[14px] tabular">
                    {qty}
                  </span>
                  <button
                    type="button"
                    aria-label="+"
                    disabled={qty >= maxQty}
                    onClick={() => setQty((q) => Math.min(maxQty, q + 1))}
                    className="w-9 h-9 rounded-xl bg-elevated hover:bg-subtle flex items-center justify-center text-zinc-200 disabled:opacity-35"
                  >
                    <Plus className="w-4 h-4" strokeWidth={1.75} />
                  </button>
                </div>
              </div>
            )}

            {/* Mã giảm giá */}
            <div className="flex gap-2 mb-3">
              <input
                type="text"
                value={couponInput}
                onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                placeholder={sheetTr(lang, "couponPlaceholder")}
                className="flex-1 h-10 px-3.5 rounded-xl bg-bg border border-white/[0.07] text-[13px] font-mono text-zinc-100 placeholder:font-sans placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
              />
              <button
                type="button"
                onClick={handleApplyCoupon}
                className="h-10 px-4 rounded-xl bg-elevated hover:bg-subtle border border-white/[0.08] text-[13px] font-medium text-zinc-200 shrink-0"
              >
                {sheetTr(lang, "applyBtn")}
              </button>
            </div>
            {quote?.couponError && appliedCode && (
              <p className="text-[12px] text-rose-400 mb-2.5">{quote.couponError}</p>
            )}
            {quote?.coupon && (
              <p className="text-[12px] text-emerald-400 mb-2.5">
                {sheetTr(lang, "couponApplied", { code: quote.coupon.code })} (−{formatVnd(quote.coupon.discountVnd)})
              </p>
            )}

            {/* Bảng tổng kết giá */}
            <div className="rounded-2xl bg-bg border border-white/[0.07] p-3.5 space-y-2 text-[13px] mb-4 tabular">
              <div className="flex justify-between text-zinc-400">
                <span>{sheetTr(lang, "subtotal", { qty })}</span>
                <span className="font-mono">{formatVnd(quote?.grossVnd ?? product.priceVnd * qty)}</span>
              </div>
              {quote?.quantityDiscountVnd > 0 && (
                <div className="flex justify-between text-emerald-400">
                  <span>{sheetTr(lang, "qtyDiscount", { pct: quote.quantityDiscountPercent })}</span>
                  <span className="font-mono">−{formatVnd(quote.quantityDiscountVnd)}</span>
                </div>
              )}
              {quote?.vipDiscountVnd > 0 && (
                <div className="flex justify-between text-emerald-400">
                  <span>{sheetTr(lang, "vipDiscount", { pct: quote.vipDiscountPercent })}</span>
                  <span className="font-mono">−{formatVnd(quote.vipDiscountVnd)}</span>
                </div>
              )}
              {quote?.coupon?.discountVnd > 0 && (
                <div className="flex justify-between text-emerald-400">
                  <span>{sheetTr(lang, "couponDiscount", { code: quote.coupon.code })}</span>
                  <span className="font-mono">−{formatVnd(quote.coupon.discountVnd)}</span>
                </div>
              )}
              <div className="pt-2.5 border-t border-white/[0.07] flex items-baseline justify-between">
                <span className="font-medium text-zinc-200">{sheetTr(lang, "totalPay")}</span>
                <div className="text-right font-mono">
                  <span className="text-[18px] font-semibold text-zinc-100">
                    {loadingQuote ? "..." : formatUsd(finalUsd)}
                  </span>
                  <span className="text-[12px] text-zinc-500 ml-1.5">
                    {formatVnd(finalVnd)}
                  </span>
                </div>
              </div>
            </div>

            {/* Phương thức thanh toán */}
            {!product.inStock ? (
              <button
                type="button"
                disabled
                className="w-full h-11 rounded-xl bg-elevated text-zinc-500 font-medium text-[14px]"
              >
                {sheetTr(lang, "outOfStockBtn")}
              </button>
            ) : (
              <div className="space-y-2">
                {canPayWallet ? (
                  <button
                    type="button"
                    disabled={Boolean(submittingMethod)}
                    onClick={() => handleCheckout("wallet")}
                    className="w-full h-11 px-4 rounded-xl bg-zinc-100 hover:bg-white text-zinc-950 font-semibold text-[14px] transition-colors disabled:opacity-50 tabular"
                  >
                    {submittingMethod === "wallet"
                      ? sheetTr(lang, "processing")
                      : sheetTr(lang, "payWithWallet", { amount: formatVnd(finalVnd) })}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      onClose?.();
                      onGoTopup?.(Math.max(10000, finalVnd - balanceVnd));
                    }}
                    className="w-full h-11 px-4 rounded-xl bg-elevated hover:bg-subtle border border-white/[0.08] text-zinc-200 font-medium text-[13px] tabular"
                  >
                    {sheetTr(lang, "walletShort", { amount: formatVnd(Math.max(0, finalVnd - balanceVnd)) })}
                  </button>
                )}

                {!usdOnly && shop?.payments?.vietqr && (
                  <button
                    type="button"
                    disabled={Boolean(submittingMethod)}
                    onClick={() => handleCheckout("vietqr")}
                    className="w-full h-11 px-4 rounded-xl bg-elevated hover:bg-subtle border border-white/[0.08] text-zinc-100 font-medium text-[13.5px] transition-colors disabled:opacity-50"
                  >
                    {submittingMethod === "vietqr"
                      ? sheetTr(lang, "creatingQr")
                      : sheetTr(lang, "payVietQrBtn")}
                  </button>
                )}

                {!usdOnly &&
                  Array.isArray(shop?.payments?.cryptoNetworks) &&
                  shop.payments.cryptoNetworks.length > 0 && (
                    <div className="grid grid-cols-2 gap-2">
                      {shop.payments.cryptoNetworks.map((net) => (
                        <button
                          key={net.key}
                          type="button"
                          disabled={Boolean(submittingMethod)}
                          onClick={() => handleCheckout(net.method)}
                          className="h-10 px-3 rounded-xl bg-elevated hover:bg-subtle border border-white/[0.08] text-zinc-200 font-medium text-[13px] disabled:opacity-50"
                        >
                          USDT {net.label}
                        </button>
                      ))}
                    </div>
                  )}

                {shop?.payments?.cryptopay && (
                  <button
                    type="button"
                    disabled={Boolean(submittingMethod)}
                    onClick={() => handleCheckout("cryptopay")}
                    className="w-full h-10 px-4 rounded-xl bg-elevated hover:bg-subtle border border-white/[0.08] text-zinc-200 font-medium text-[13px] disabled:opacity-50"
                  >
                    {sheetTr(lang, "payCryptoBotBtn")}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
