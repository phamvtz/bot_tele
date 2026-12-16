import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Sparkles, Pencil, Eye, EyeOff, Link2, Copy, CopyPlus, Trash2, X,
  CheckSquare, AlertTriangle, Layers, Globe, RefreshCw, Zap, Bell,
  Download, FileText, Eraser, Tag, PackageX, Unlock
} from "lucide-react";
import { formatCurrency } from "../utils/format";

function parseFlexibleVnd(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/đ|vnd|\s+/g, "");
  if (!s) return 0;
  // 24k9 -> 24900, 1m5 -> 1500000
  const kSplit = s.match(/^(\d+)k(\d+)$/);
  if (kSplit) {
    const head = Number(kSplit[1]) * 1000;
    const tailStr = kSplit[2].slice(0, 3).padEnd(3, "0");
    return head + Number(tailStr);
  }
  const mSplit = s.match(/^(\d+)m(\d+)$/);
  if (mSplit) {
    const head = Number(mSplit[1]) * 1000000;
    const tailStr = mSplit[2].slice(0, 6).padEnd(6, "0");
    return head + Number(tailStr);
  }
  if (s.endsWith("k")) {
    const n = Number(s.slice(0, -1).replace(/,/g, "."));
    return Number.isFinite(n) ? Math.round(n * 1000) : 0;
  }
  if (s.endsWith("m") || s.endsWith("tr")) {
    const cut = s.endsWith("tr") ? s.slice(0, -2) : s.slice(0, -1);
    const n = Number(cut.replace(/,/g, "."));
    return Number.isFinite(n) ? Math.round(n * 1000000) : 0;
  }
  const digits = s.replace(/[.,_]/g, "");
  const n = Number(digits);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

export function BulkActionToolbar({
  selectedCount,
  totalFiltered,
  selectingAllFiltered,
  busy,
  botUsername,
  onSelectAllFiltered,
  onClearSelection,
  onQuickAction,
  onOpenTranslate,
  onOpenSyncApi,
  onOpenEdit,
  onOpenFlashSale,
  onOpenDelete,
  onCopyLinks,
  onCopyPriceList,
  onExportCsv,
  onExportStock,
  onClearUnsoldStock,
}) {
  if (selectedCount <= 0) return null;

  const btnBase =
    "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-mono font-medium border transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed";

  return (
    <div className="sticky top-2 z-30 rounded-xl bg-slate-950/95 border border-indigo-500/40 shadow-xl shadow-indigo-950/30 p-3 space-y-2 animate-fade-in">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-500/20 text-indigo-200 border border-indigo-400/40 text-[11px] font-mono font-semibold">
            <CheckSquare size={12} className="text-indigo-300" />
            ĐÃ CHỌN {selectedCount} SẢN PHẨM
          </span>
          {totalFiltered > selectedCount && (
            <button
              type="button"
              disabled={selectingAllFiltered || busy}
              onClick={onSelectAllFiltered}
              className="text-[11px] font-mono text-cyan-300 hover:text-cyan-200 underline underline-offset-2 cursor-pointer disabled:opacity-40"
            >
              {selectingAllFiltered ? "Đang chọn..." : `Chọn toàn bộ ${totalFiltered} SP theo bộ lọc`}
            </button>
          )}
        </div>

        <button
          type="button"
          disabled={busy}
          onClick={onClearSelection}
          className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400 hover:text-white px-2 py-1 rounded hover:bg-slate-800/70 transition-colors cursor-pointer"
        >
          <X size={12} /> Bỏ chọn
        </button>
      </div>

      {/* Hàng 1: AI, API, Chỉnh sửa, Khuyến mãi & Hiển thị */}
      <div className="flex items-center gap-1.5 flex-wrap pt-1.5 border-t border-slate-800/80">
        <button
          type="button"
          disabled={busy}
          onClick={onOpenTranslate}
          className={`${btnBase} bg-indigo-600/25 text-indigo-200 border-indigo-500/40 hover:bg-indigo-600/40`}
          title="Dịch tự động Tiếng Anh & Tiếng Trung cho các sản phẩm đã chọn"
        >
          <Sparkles size={12} className="text-indigo-300" />
          <span>Dịch Anh / Trung</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onOpenSyncApi}
          className={`${btnBase} bg-purple-600/20 text-purple-200 border-purple-500/40 hover:bg-purple-600/35`}
          title="Kéo tên, giá vốn, mô tả sạch & trạng thái mới nhất từ API nhà cung cấp"
        >
          <RefreshCw size={12} className="text-purple-300" />
          <span>Đồng bộ API</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onOpenEdit}
          className={`${btnBase} bg-cyan-500/15 text-cyan-200 border-cyan-500/35 hover:bg-cyan-500/25`}
        >
          <Pencil size={12} className="text-cyan-300" />
          <span>Sửa hàng loạt</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onOpenFlashSale}
          className={`${btnBase} bg-amber-500/20 text-amber-200 border-amber-500/40 hover:bg-amber-500/30`}
          title="Khởi chạy chiến dịch Flash Sale giảm giá cho sản phẩm đang chọn"
        >
          <Zap size={12} className="text-amber-300" />
          <span>Flash Sale</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("notify_restock")}
          className={`${btnBase} bg-sky-500/15 text-sky-200 border-sky-500/35 hover:bg-sky-500/25`}
          title="Gửi tin nhắn Telegram báo Kho hàng vừa bổ sung kèm giá & nút Mua ngay cho khách"
        >
          <Bell size={12} className="text-sky-300" />
          <span>Báo lên hàng</span>
        </button>

        <span className="h-4 w-px bg-slate-800 mx-0.5 hidden sm:inline-block" />

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("activate")}
          className={`${btnBase} bg-emerald-500/15 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/25`}
          title="Bật hiển thị công khai trên Bot & Web"
        >
          <Eye size={12} />
          <span>Mở bán</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("deactivate")}
          className={`${btnBase} bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-800`}
          title="Tạm ẩn khỏi Bot & Web"
        >
          <EyeOff size={12} />
          <span>Tạm ẩn</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("set_unlisted")}
          className={`${btnBase} bg-amber-500/15 text-amber-300 border-amber-500/30 hover:bg-amber-500/25`}
          title="Chuyển sang chỉ bán qua link riêng"
        >
          <Link2 size={12} />
          <span>Bán riêng</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("set_public")}
          className={`${btnBase} bg-slate-900 text-slate-300 border-slate-700 hover:text-emerald-300 hover:border-emerald-500/40`}
          title="Tắt chế độ bán riêng để hiện công khai trong danh mục"
        >
          <Unlock size={12} />
          <span>Công khai</span>
        </button>
      </div>

      {/* Hàng 2: Copy, Báo giá, Xuất CSV/Kho, Dọn dẹp & Xóa */}
      <div className="flex items-center gap-1.5 flex-wrap pt-1.5 border-t border-slate-800/50">
        {botUsername && (
          <button
            type="button"
            disabled={busy}
            onClick={onCopyLinks}
            className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-amber-300 hover:border-amber-500/40`}
            title="Copy danh sách link mua trực tiếp trên Telegram"
          >
            <Copy size={12} />
            <span>Copy link</span>
          </button>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={onCopyPriceList}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-emerald-300 hover:border-emerald-500/40`}
          title="Copy bảng báo giá đẹp (Tên + Giá + Bảo hành + Link) để dán vào nhóm/kênh"
        >
          <FileText size={12} />
          <span>Copy Báo giá</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onExportCsv}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-cyan-300 hover:border-cyan-500/40`}
          title="Tải file CSV (chuẩn UTF-8 mở bằng Excel) của các sản phẩm đang chọn"
        >
          <Download size={12} />
          <span>Xuất CSV</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onExportStock}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-cyan-300 hover:border-cyan-500/40`}
          title="Tải toàn bộ dòng tài khoản/mã chưa bán của các SP kho dòng ra file .txt"
        >
          <Download size={12} />
          <span>Xuất kho (.txt)</span>
        </button>

        <span className="h-4 w-px bg-slate-800 mx-0.5 hidden sm:inline-block" />

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("clean_html")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-indigo-300 hover:border-indigo-500/40`}
          title="Gỡ sạch thẻ HTML / tg-emoji rác trong mô tả và lưu ý"
        >
          <Eraser size={12} />
          <span>Dọn HTML mô tả</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("regen_code")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-indigo-300 hover:border-indigo-500/40`}
          title="Tạo lại mã Code sản phẩm sạch theo tên hiện tại"
        >
          <Tag size={12} />
          <span>Tạo lại Mã SP</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("duplicate")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-indigo-300 hover:border-indigo-500/40`}
          title="Tạo bản sao nháp (đang ẩn) kèm sẵn bản dịch"
        >
          <CopyPlus size={12} />
          <span>Nhân bản</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onClearUnsoldStock}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-rose-300 hover:border-rose-500/40`}
          title="Xóa toàn bộ các dòng kho chưa bán của các SP STOCK đang chọn"
        >
          <PackageX size={12} />
          <span>Dọn kho trống</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onOpenDelete}
          className={`${btnBase} ml-auto bg-rose-950/50 text-rose-300 border-rose-800/50 hover:bg-rose-900/50`}
        >
          <Trash2 size={12} />
          <span>Xóa / Dọn ({selectedCount})</span>
        </button>
      </div>
    </div>
  );
}

export function BulkTranslateModal({ open, count, busy, onClose, onConfirm }) {
  const [targetPreset, setTargetPreset] = useState("both"); // both | en | zh
  const [mode, setMode] = useState("missing"); // missing | overwrite | clear

  if (!open) return null;

  const targets = targetPreset === "en" ? ["en"] : targetPreset === "zh" ? ["zh"] : ["en", "zh"];

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-md flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div>
            <span className="eyebrow text-indigo-400 block mb-0.5">AUTO I18N // BATCH TRANSLATOR</span>
            <h2 className="font-bold text-slate-100 text-sm">
              Dịch đa ngôn ngữ hàng loạt ({count} sản phẩm)
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs font-mono">
          <div>
            <label className="text-[10px] text-slate-400 block mb-1.5 uppercase tracking-wider">1. Ngôn ngữ đích</label>
            <div className="grid grid-cols-3 gap-2">
              {[
                ["both", "🇬🇧 + 🇨🇳 Anh & Trung"],
                ["en", "🇬🇧 Chỉ Tiếng Anh"],
                ["zh", "🇨🇳 Chỉ Tiếng Trung"],
              ].map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setTargetPreset(val)}
                  className={`px-2.5 py-2 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                    targetPreset === val
                      ? "bg-indigo-600/25 text-indigo-200 border-indigo-500/50"
                      : "bg-slate-900/60 text-slate-400 border-slate-800 hover:text-slate-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-[10px] text-slate-400 block mb-1.5 uppercase tracking-wider">2. Chế độ xử lý</label>
            <div className="space-y-2 font-sans">
              {[
                [
                  "missing",
                  "Chỉ dịch phần còn thiếu (Khuyên dùng)",
                  "Giữ nguyên các bản dịch bạn đã chỉnh tay, chỉ tự dịch bổ sung tên/mô tả/lưu ý chưa có bản dịch.",
                ],
                [
                  "overwrite",
                  "Dịch mới & ghi đè toàn bộ",
                  "Dịch lại từ nội dung Tiếng Việt hiện tại và ghi đè lên bản dịch cũ của các ngôn ngữ đã chọn.",
                ],
                [
                  "clear",
                  "Xóa bản dịch đã lưu",
                  "Gỡ bỏ bản dịch của ngôn ngữ đã chọn để sản phẩm quay về hiển thị Tiếng Việt gốc.",
                ],
              ].map(([val, title, desc]) => (
                <label
                  key={val}
                  className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                    mode === val
                      ? "bg-indigo-500/10 border-indigo-500/40"
                      : "bg-slate-900/50 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <input
                    type="radio"
                    name="bulkTranslateMode"
                    checked={mode === val}
                    onChange={() => setMode(val)}
                    className="mt-0.5 accent-indigo-500"
                  />
                  <div>
                    <p className="text-xs font-semibold text-slate-100">{title}</p>
                    <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">{desc}</p>
                  </div>
                </label>
              ))}
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 py-1.5 rounded-lg text-xs font-mono text-slate-400 border border-slate-800 hover:text-white cursor-pointer"
          >
            HỦY
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onConfirm({ mode, targets })}
            className={`flex-1 py-1.5 rounded-lg text-xs font-mono font-medium text-white transition-all cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5 ${
              mode === "clear" ? "bg-rose-600 hover:bg-rose-500" : "bg-indigo-600 hover:bg-indigo-500"
            }`}
          >
            <Globe size={13} />
            <span>
              {busy
                ? "ĐANG XỬ LÝ..."
                : mode === "clear"
                  ? `XÓA DỊCH (${count} SP)`
                  : `BẮT ĐẦU DỊCH (${count} SP)`}
            </span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkEditModal({ open, count, categories, busy, onClose, onConfirm }) {
  const [catEnabled, setCatEnabled] = useState(false);
  const [categoryId, setCategoryId] = useState("");

  const [priceEnabled, setPriceEnabled] = useState(false);
  const [priceMode, setPriceMode] = useState("percent"); // set | percent | delta | cost_markup
  const [priceValue, setPriceValue] = useState("20");
  const [roundTo1k, setRoundTo1k] = useState(true);

  const [costEnabled, setCostEnabled] = useState(false);
  const [costValue, setCostValue] = useState("");

  const [modeEnabled, setModeEnabled] = useState(false);
  const [deliveryMode, setDeliveryMode] = useState("STOCK_LINES");

  const [iconEnabled, setIconEnabled] = useState(false);
  const [icon, setIcon] = useState("📦");
  const [iconEmojiId, setIconEmojiId] = useState("");

  const [qtyEnabled, setQtyEnabled] = useState(false);
  const [minQty, setMinQty] = useState("1");
  const [maxQty, setMaxQty] = useState("");

  const [noteEnabled, setNoteEnabled] = useState(false);
  const [noteMode, setNoteMode] = useState("replace");
  const [noteText, setNoteText] = useState("");

  const [descEnabled, setDescEnabled] = useState(false);
  const [descMode, setDescMode] = useState("append");
  const [descText, setDescText] = useState("");

  if (!open) return null;

  const anyEnabled =
    catEnabled || priceEnabled || costEnabled || modeEnabled || iconEnabled || qtyEnabled || noteEnabled || descEnabled;

  function handleApply() {
    onConfirm({
      category: { enabled: catEnabled, categoryId: categoryId || null },
      price: {
        enabled: priceEnabled,
        mode: priceMode,
        value: Number(priceValue) || 0,
        roundTo1k,
      },
      costPrice: { enabled: costEnabled, value: costValue },
      deliveryMode: { enabled: modeEnabled, value: deliveryMode },
      icon: { enabled: iconEnabled, icon, iconEmojiId },
      qtyLimits: { enabled: qtyEnabled, minQty, maxQty },
      note: { enabled: noteEnabled, mode: noteMode, text: noteText },
      description: { enabled: descEnabled, mode: descMode, text: descText },
    });
  }

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between flex-shrink-0">
          <div>
            <span className="eyebrow text-cyan-400 block mb-0.5">BATCH EDITOR // MULTI-PRODUCT PATCH</span>
            <h2 className="font-bold text-slate-100 text-sm">
              Sửa hàng loạt ({count} sản phẩm đang chọn)
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Tick chọn những mục bạn muốn áp dụng — các mục không tick sẽ giữ nguyên dữ liệu cũ.
            </p>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 p-5 space-y-3 text-xs font-mono">
          {/* 1. Danh mục */}
          <div className={`p-3 rounded-xl border transition-colors ${catEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
              <input type="checkbox" checked={catEnabled} onChange={(e) => setCatEnabled(e.target.checked)} className="accent-indigo-500" />
              <span>1. Đổi Danh mục sản phẩm</span>
            </label>
            {catEnabled && (
              <div className="mt-2.5">
                <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full dev-input px-3 py-2 text-xs font-sans">
                  <option value="">— Không gắn danh mục —</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 2. Giá bán */}
          <div className={`p-3 rounded-xl border transition-colors ${priceEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
              <input type="checkbox" checked={priceEnabled} onChange={(e) => setPriceEnabled(e.target.checked)} className="accent-indigo-500" />
              <span>2. Điều chỉnh Giá bán hàng loạt</span>
            </label>
            {priceEnabled && (
              <div className="mt-2.5 space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select value={priceMode} onChange={(e) => setPriceMode(e.target.value)} className="dev-input px-3 py-2 text-xs font-sans">
                    <option value="percent">Tăng / Giảm theo % (VD: 20 hoặc -15)</option>
                    <option value="delta">Cộng / Trừ số tiền VND (VD: 10000 hoặc -5000)</option>
                    <option value="set">Đặt đồng giá cố định (VND)</option>
                    <option value="cost_markup">% Lợi nhuận từ Giá vốn (VD: 50 = Vốn × 1.5)</option>
                  </select>
                  <input
                    type="number"
                    value={priceValue}
                    onChange={(e) => setPriceValue(e.target.value)}
                    placeholder={priceMode === "percent" ? "VD: 20 hoặc -15" : "Nhập giá trị..."}
                    className="dev-input px-3 py-2 text-xs font-mono"
                  />
                </div>
                {(priceMode === "percent" || priceMode === "cost_markup") && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] text-slate-400">Chọn nhanh:</span>
                    {(priceMode === "cost_markup" ? [20, 30, 50, 75, 100] : [-30, -20, -10, 10, 20, 50]).map(( preset ) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setPriceValue(String(preset))}
                        className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700 cursor-pointer"
                      >
                        {preset > 0 ? `+${preset}%` : `${preset}%`}
                      </button>
                    ))}
                  </div>
                )}
                <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none">
                  <input type="checkbox" checked={roundTo1k} onChange={(e) => setRoundTo1k(e.target.checked)} className="accent-indigo-500" />
                  <span>Tự động làm tròn đến 1.000đ gần nhất</span>
                </label>
              </div>
            )}
          </div>

          {/* 3. Giá vốn & Kiểu giao */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className={`p-3 rounded-xl border transition-colors ${costEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={costEnabled} onChange={(e) => setCostEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>3. Đặt Giá vốn (VND)</span>
              </label>
              {costEnabled && (
                <input
                  type="number"
                  value={costValue}
                  onChange={(e) => setCostValue(e.target.value)}
                  placeholder="Để trống = xóa giá vốn"
                  className="mt-2.5 w-full dev-input px-3 py-2 text-xs font-mono"
                />
              )}
            </div>

            <div className={`p-3 rounded-xl border transition-colors ${modeEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={modeEnabled} onChange={(e) => setModeEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>4. Đổi Kiểu giao hàng</span>
              </label>
              {modeEnabled && (
                <select value={deliveryMode} onChange={(e) => setDeliveryMode(e.target.value)} className="mt-2.5 w-full dev-input px-3 py-2 text-xs font-mono">
                  <option value="STOCK_LINES">STOCK_LINES — Kho dòng</option>
                  <option value="TEXT">TEXT — Nội dung cố định</option>
                  <option value="FILE">FILE — File đính kèm</option>
                  <option value="API_CALL">API_CALL — API nguồn</option>
                </select>
              )}
            </div>
          </div>

          {/* 5. Icon & Giới hạn SL */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className={`p-3 rounded-xl border transition-colors ${iconEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={iconEnabled} onChange={(e) => setIconEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>5. Emoji & Custom Emoji ID</span>
              </label>
              {iconEnabled && (
                <div className="mt-2.5 grid grid-cols-[70px_1fr] gap-2">
                  <input value={icon} onChange={(e) => setIcon(e.target.value)} maxLength={8} className="dev-input px-2 py-1.5 text-center text-xs" />
                  <input value={iconEmojiId} onChange={(e) => setIconEmojiId(e.target.value)} placeholder="Custom Emoji ID" className="dev-input px-2.5 py-1.5 text-xs font-mono" />
                </div>
              )}
            </div>

            <div className={`p-3 rounded-xl border transition-colors ${qtyEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={qtyEnabled} onChange={(e) => setQtyEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>6. Giới hạn SL mua (Min / Max)</span>
              </label>
              {qtyEnabled && (
                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  <input type="number" min="1" value={minQty} onChange={(e) => setMinQty(e.target.value)} placeholder="Min (1)" className="dev-input px-2.5 py-1.5 text-xs font-mono" />
                  <input type="number" min="1" value={maxQty} onChange={(e) => setMaxQty(e.target.value)} placeholder="Max (Vô hạn)" className="dev-input px-2.5 py-1.5 text-xs font-mono" />
                </div>
              )}
            </div>
          </div>

          {/* 7. Lưu ý bảo hành */}
          <div className={`p-3 rounded-xl border transition-colors ${noteEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={noteEnabled} onChange={(e) => setNoteEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>7. Sửa Lưu ý / Bảo hành (Note)</span>
              </label>
              {noteEnabled && (
                <select value={noteMode} onChange={(e) => setNoteMode(e.target.value)} className="dev-input px-2 py-1 text-[11px] font-sans">
                  <option value="replace">Ghi đè mới</option>
                  <option value="append">Nối thêm vào cuối</option>
                  <option value="clear">Xóa trắng</option>
                </select>
              )}
            </div>
            {noteEnabled && noteMode !== "clear" && (
              <textarea
                rows={2}
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="VD: Bảo hành 1 đổi 1 trong 24h..."
                className="mt-2.5 w-full dev-input px-3 py-2 text-xs font-sans resize-y"
              />
            )}
          </div>

          {/* 8. Mô tả chi tiết */}
          <div className={`p-3 rounded-xl border transition-colors ${descEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={descEnabled} onChange={(e) => setDescEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>8. Sửa Mô tả chi tiết (Description)</span>
              </label>
              {descEnabled && (
                <select value={descMode} onChange={(e) => setDescMode(e.target.value)} className="dev-input px-2 py-1 text-[11px] font-sans">
                  <option value="append">Nối thêm vào cuối</option>
                  <option value="replace">Ghi đè toàn bộ</option>
                  <option value="clear">Xóa trắng</option>
                </select>
              )}
            </div>
            {descEnabled && descMode !== "clear" && (
              <textarea
                rows={3}
                value={descText}
                onChange={(e) => setDescText(e.target.value)}
                placeholder="Nhập nội dung mô tả muốn chèn thêm hoặc ghi đè..."
                className="mt-2.5 w-full dev-input px-3 py-2 text-xs font-sans resize-y"
              />
            )}
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 flex-shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 py-1.5 rounded-lg text-xs font-mono text-slate-400 border border-slate-800 hover:text-white cursor-pointer"
          >
            HỦY
          </button>
          <button
            type="button"
            disabled={busy || !anyEnabled}
            onClick={handleApply}
            className="flex-1 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-mono font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? "ĐANG CẬP NHẬT..." : `ÁP DỤNG CHO ${count} SẢN PHẨM`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkCreateModal({ open, categories, busy, onClose, onConfirm }) {
  const [categoryId, setCategoryId] = useState("");
  const [deliveryMode, setDeliveryMode] = useState("STOCK_LINES");
  const [icon, setIcon] = useState("📦");
  const [iconEmojiId, setIconEmojiId] = useState("");
  const [note, setNote] = useState("");
  const [unlisted, setUnlisted] = useState(false);
  const [autoTranslate, setAutoTranslate] = useState(true);
  const [linesText, setLinesText] = useState("");

  const parsedItems = useMemo(() => {
    return linesText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split("|").map((s) => s.trim());
        const name = parts[0] || "";
        const price = parseFlexibleVnd(parts[1] || "0");
        let costPrice = null;
        let description = "";
        if (parts.length >= 4) {
          costPrice = parts[2] ? parseFlexibleVnd(parts[2]) : null;
          description = parts.slice(3).join(" | ");
        } else if (parts.length === 3) {
          // Nếu cột 3 là số/giá (VD: 30k, 45000) thì hiểu là Giá vốn, ngược lại hiểu là Mô tả ngắn
          const maybeCost = parseFlexibleVnd(parts[2]);
          if (/^[\d.,_\s]+(k|m|tr|đ|vnd)?(\d*)$/i.test(parts[2]) && maybeCost > 0) {
            costPrice = maybeCost;
          } else {
            description = parts[2];
          }
        }
        return { name, price, costPrice, description };
      })
      .filter((it) => it.name.length > 0);
  }, [linesText]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between flex-shrink-0">
          <div>
            <span className="eyebrow text-indigo-400 block mb-0.5">CATALOG // FAST BATCH CREATOR</span>
            <h2 className="font-bold text-slate-100 text-sm flex items-center gap-2">
              <Layers size={15} className="text-indigo-400" />
              Thêm nhanh nhiều sản phẩm cùng lúc
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 p-5 space-y-4 text-xs font-mono">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Danh mục chung</label>
              <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full dev-input px-3 py-2 text-xs font-sans">
                <option value="">— Không có —</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Kiểu giao hàng</label>
              <select value={deliveryMode} onChange={(e) => setDeliveryMode(e.target.value)} className="w-full dev-input px-3 py-2 text-xs font-mono">
                <option value="STOCK_LINES">STOCK_LINES — Kho dòng</option>
                <option value="TEXT">TEXT — Nội dung cố định</option>
                <option value="FILE">FILE — File đính kèm</option>
                <option value="API_CALL">API_CALL — API nguồn</option>
              </select>
            </div>
            <div className="grid grid-cols-[64px_1fr] gap-2">
              <div>
                <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Emoji</label>
                <input value={icon} onChange={(e) => setIcon(e.target.value)} maxLength={8} className="w-full dev-input px-2 py-2 text-center text-xs" />
              </div>
              <div>
                <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Custom Emoji ID</label>
                <input value={iconEmojiId} onChange={(e) => setIconEmojiId(e.target.value)} placeholder="Tùy chọn" className="w-full dev-input px-2.5 py-2 text-xs font-mono" />
              </div>
            </div>
          </div>

          <div>
            <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Lưu ý bảo hành mặc định (áp cho cả lô)</label>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="VD: Bảo hành 1 đổi 1 trong 24h"
              className="w-full dev-input px-3 py-2 text-xs font-sans"
            />
          </div>

          <div className="flex items-center gap-5 flex-wrap py-1">
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none font-sans">
              <input type="checkbox" checked={autoTranslate} onChange={(e) => setAutoTranslate(e.target.checked)} className="accent-indigo-500" />
              <span>✨ Tự động dịch Tiếng Anh & Tiếng Trung ngay sau khi tạo</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none font-sans">
              <input type="checkbox" checked={unlisted} onChange={(e) => setUnlisted(e.target.checked)} className="accent-amber-500" />
              <span>🔗 Tạo ở chế độ Bán riêng (chỉ mua qua link)</span>
            </label>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5 flex-wrap gap-2">
              <label className="text-[10px] text-slate-300 uppercase tracking-wider font-semibold">
                Danh sách sản phẩm — mỗi dòng 1 sản phẩm: <span className="text-indigo-300">Tên SP | Giá bán | Giá vốn (tùy chọn) | Mô tả (tùy chọn)</span>
              </label>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                {parsedItems.length} DÒNG HỢP LỆ
              </span>
            </div>
            <textarea
              rows={6}
              value={linesText}
              onChange={(e) => setLinesText(e.target.value)}
              placeholder={
                "ChatGPT Plus 1 Tháng | 125k | 95k | Tài khoản riêng tư, bảo hành 7 ngày\n" +
                "CapCut Pro 30 Ngày | 35000 | Bảo hành full thời gian\n" +
                "Gmail New Reg Phone | 8k"
              }
              className="w-full dev-input px-3 py-2.5 text-xs font-mono resize-y"
            />
            <p className="text-[11px] text-slate-500 mt-1 font-sans">
              Hỗ trợ gõ tắt giá kiểu <code className="text-slate-300">8k</code>, <code className="text-slate-300">24k9</code>, <code className="text-slate-300">125k</code>, <code className="text-slate-300">1m5</code> hoặc <code className="text-slate-300">125.000</code>.
            </p>
          </div>

          {parsedItems.length > 0 && (
            <div className="rounded-lg border border-slate-800 overflow-hidden max-h-44 overflow-y-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="bg-slate-900/80 text-slate-400 border-b border-slate-800 sticky top-0">
                  <tr>
                    <th className="px-2.5 py-1.5">#</th>
                    <th className="px-2.5 py-1.5">Tên sản phẩm</th>
                    <th className="px-2.5 py-1.5">Giá bán</th>
                    <th className="px-2.5 py-1.5">Giá vốn</th>
                    <th className="px-2.5 py-1.5">Mô tả</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-sans">
                  {parsedItems.map((it, idx) => (
                    <tr key={idx} className="bg-slate-950/40">
                      <td className="px-2.5 py-1.5 font-mono text-slate-500">{idx + 1}</td>
                      <td className="px-2.5 py-1.5 text-slate-100 font-medium">{it.name}</td>
                      <td className="px-2.5 py-1.5 font-mono text-emerald-400">{formatCurrency(it.price)}</td>
                      <td className="px-2.5 py-1.5 font-mono text-slate-400">{it.costPrice ? formatCurrency(it.costPrice) : "—"}</td>
                      <td className="px-2.5 py-1.5 text-slate-400 truncate max-w-[200px]">{it.description || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 flex-shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 py-1.5 rounded-lg text-xs font-mono text-slate-400 border border-slate-800 hover:text-white cursor-pointer"
          >
            HỦY
          </button>
          <button
            type="button"
            disabled={busy || parsedItems.length === 0}
            onClick={() =>
              onConfirm({
                items: parsedItems,
                categoryId: categoryId || null,
                deliveryMode,
                icon,
                iconEmojiId,
                note,
                unlisted,
                autoTranslate,
              })
            }
            className="flex-1 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-mono font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? "ĐANG TẠO..." : `TẠO ${parsedItems.length} SẢN PHẨM`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkDeleteModal({ open, count, busy, onClose, onConfirm }) {
  const [deleteMode, setDeleteMode] = useState("safe_hard"); // hide | safe_hard | force_hard

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-md flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="text-rose-400" />
            <h2 className="font-bold text-slate-100 text-sm">Xóa / Dọn {count} sản phẩm đã chọn</h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-2.5 text-xs font-sans">
          {[
            [
              "safe_hard",
              "Xóa thông minh (Khuyên dùng)",
              "Xóa vĩnh viễn các sản phẩm chưa từng có đơn hàng; tự động chuyển Tạm ẩn các sản phẩm đã có đơn cũ để giữ nguyên lịch sử khách hàng.",
            ],
            [
              "hide",
              "Chỉ Tạm ẩn khỏi Bot & Web",
              "Giữ nguyên sản phẩm và tồn kho trong database, chỉ tắt hiển thị.",
            ],
            [
              "force_hard",
              "Xóa vĩnh viễn toàn bộ khỏi Database",
              "Xóa hẳn toàn bộ sản phẩm đã chọn kèm kho chưa bán và bản dịch (không thể hoàn tác).",
            ],
          ].map(([val, title, desc]) => (
            <label
              key={val}
              className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                deleteMode === val
                  ? val === "force_hard"
                    ? "bg-rose-950/40 border-rose-500/50"
                    : "bg-indigo-500/10 border-indigo-500/40"
                  : "bg-slate-900/50 border-slate-800 hover:border-slate-700"
              }`}
            >
              <input
                type="radio"
                name="bulkDeleteMode"
                checked={deleteMode === val}
                onChange={() => setDeleteMode(val)}
                className="mt-0.5 accent-rose-500"
              />
              <div>
                <p className="text-xs font-semibold text-slate-100">{title}</p>
                <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">{desc}</p>
              </div>
            </label>
          ))}
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 font-mono">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 py-1.5 rounded-lg text-xs text-slate-400 border border-slate-800 hover:text-white cursor-pointer"
          >
            HỦY
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onConfirm(deleteMode)}
            className="flex-1 py-1.5 rounded-lg text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
          >
            {busy ? "ĐANG XỬ LÝ..." : `XÁC NHẬN (${count} SP)`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkSyncApiModal({ open, count, busy, onClose, onConfirm }) {
  const [syncName, setSyncName] = useState(true);
  const [syncCost, setSyncCost] = useState(true);
  const [syncDesc, setSyncDesc] = useState(true);
  const [disableMissing, setDisableMissing] = useState(true);
  const [recalcPrice, setRecalcPrice] = useState(false);
  const [markupPct, setMarkupPct] = useState("50");
  const [roundTo1k, setRoundTo1k] = useState(true);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-lg flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div>
            <span className="eyebrow text-purple-400 block mb-0.5">UPSTREAM SYNC // API PROVIDER</span>
            <h2 className="font-bold text-slate-100 text-sm">
              Đồng bộ từ API nguồn ({count} sản phẩm đã chọn)
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-3 text-xs font-sans">
          <p className="text-slate-400 leading-relaxed">
            Hệ thống sẽ gọi trực tiếp API nhà cung cấp của từng sản phẩm <code className="text-amber-300 font-mono">API_CALL</code> đang chọn để đồng bộ dữ liệu mới nhất:
          </p>

          {[
            [syncName, setSyncName, "Cập nhật Tên sản phẩm mới nhất từ API nguồn"],
            [syncCost, setSyncCost, "Cập nhật Giá vốn (costPrice) theo giá API nguồn hiện tại"],
            [syncDesc, setSyncDesc, "Cập nhật Mô tả mới nhất & tự động bóc sạch thẻ HTML rác"],
            [disableMissing, setDisableMissing, "Tự động Tạm ẩn nếu sản phẩm đã bị nhà cung cấp xóa khỏi API"],
          ].map(([val, setter, label]) => (
            <label key={label} className="flex items-center gap-2.5 p-2.5 rounded-lg bg-slate-900/60 border border-slate-800 cursor-pointer select-none text-slate-200">
              <input type="checkbox" checked={val} onChange={(e) => setter(e.target.checked)} className="accent-purple-500" />
              <span>{label}</span>
            </label>
          ))}

          <div className={`p-3 rounded-xl border transition-colors ${recalcPrice ? "bg-purple-950/25 border-purple-500/40" : "bg-slate-900/60 border-slate-800"}`}>
            <label className="flex items-center gap-2.5 cursor-pointer select-none font-semibold text-slate-200">
              <input type="checkbox" checked={recalcPrice} onChange={(e) => setRecalcPrice(e.target.checked)} className="accent-purple-500" />
              <span>Tự tính lại Giá bán theo % lợi nhuận từ giá API nguồn</span>
            </label>
            {recalcPrice && (
              <div className="mt-2.5 space-y-2 font-mono">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] text-slate-400">Lợi nhuận (%):</span>
                  <input
                    type="number"
                    value={markupPct}
                    onChange={(e) => setMarkupPct(e.target.value)}
                    className="w-24 dev-input px-2.5 py-1 text-xs"
                  />
                  {[20, 30, 50, 75, 100].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setMarkupPct(String(pct))}
                      className={`px-2 py-0.5 rounded text-[11px] border cursor-pointer ${
                        Number(markupPct) === pct
                          ? "bg-purple-600/30 text-purple-200 border-purple-400/50"
                          : "bg-slate-800 text-slate-300 border-slate-700"
                      }`}
                    >
                      +{pct}%
                    </button>
                  ))}
                </div>
                <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer select-none font-sans">
                  <input type="checkbox" checked={roundTo1k} onChange={(e) => setRoundTo1k(e.target.checked)} className="accent-purple-500" />
                  <span>Làm tròn đến 1.000đ gần nhất</span>
                </label>
              </div>
            )}
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 font-mono">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 py-1.5 rounded-lg text-xs text-slate-400 border border-slate-800 hover:text-white cursor-pointer"
          >
            HỦY
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              onConfirm({
                syncName,
                syncCost,
                syncDesc,
                disableMissing,
                recalcPrice,
                markupPct: Number(markupPct) || 0,
                roundTo1k,
              })
            }
            className="flex-1 py-1.5 rounded-lg text-xs font-medium text-white bg-purple-600 hover:bg-purple-500 disabled:opacity-50 cursor-pointer flex items-center justify-center gap-1.5"
          >
            <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
            <span>{busy ? "ĐANG ĐỒNG BỘ..." : "ĐỒNG BỘ NGAY"}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function QuickFlashSaleModal({ product, busy, onClose, onConfirm }) {
  const [discountPct, setDiscountPct] = useState(20);
  const [validityMinutes, setValidityMinutes] = useState(60);
  const [maxSlots, setMaxSlots] = useState(0);
  const [sendBroadcast, setSendBroadcast] = useState(true);
  const [guideText, setGuideText] = useState("");

  if (!product) return null;

  const origPrice = Number(product.price) || 0;
  const pct = Math.min(90, Math.max(1, Number(discountPct) || 0));
  const salePrice = Math.round(origPrice * (1 - pct / 100));

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-md flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div>
            <span className="eyebrow text-amber-400 block mb-0.5">QUICK PROMOTION // FLASH SALE</span>
            <h2 className="font-bold text-slate-100 text-sm flex items-center gap-1.5">
              <Zap size={14} className="text-amber-400" />
              Tạo nhanh Flash Sale
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-3.5 text-xs font-mono">
          <div className="p-3 rounded-xl bg-amber-950/20 border border-amber-500/30 space-y-1 font-sans">
            <p className="font-semibold text-slate-100">{product.name}</p>
            {origPrice > 0 && (
              <p className="text-slate-300">
                Giá gốc: <span className="line-through text-slate-500">{formatCurrency(origPrice)}</span>{" "}
                ➔ Flash Sale: <span className="font-bold text-emerald-400">{formatCurrency(salePrice)}</span>{" "}
                <span className="text-amber-300">(−{pct}%)</span>
              </p>
            )}
          </div>

          <div>
            <label className="text-[10px] text-slate-400 block mb-1.5 uppercase tracking-wider">Mức giảm giá (%)</label>
            <div className="flex items-center gap-2 flex-wrap">
              <input
                type="number"
                min={1}
                max={90}
                value={discountPct}
                onChange={(e) => setDiscountPct(e.target.value)}
                className="w-20 dev-input px-2.5 py-1.5 text-xs"
              />
              {[10, 15, 20, 30, 50].map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setDiscountPct(p)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer ${
                    Number(discountPct) === p
                      ? "bg-amber-500 text-black"
                      : "bg-slate-900 border border-slate-800 text-slate-400 hover:text-white"
                  }`}
                >
                  {p}%
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Thời hạn giữ ưu đãi</label>
              <select
                value={validityMinutes}
                onChange={(e) => setValidityMinutes(Number(e.target.value))}
                className="w-full dev-input px-2.5 py-1.5 text-xs font-sans"
              >
                <option value={15}>15 phút</option>
                <option value={30}>30 phút</option>
                <option value={60}>1 giờ</option>
                <option value={120}>2 giờ</option>
                <option value={240}>4 giờ</option>
                <option value={1440}>24 giờ</option>
              </select>
            </div>
            <div>
              <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Số suất tối đa</label>
              <select
                value={maxSlots}
                onChange={(e) => setMaxSlots(Number(e.target.value))}
                className="w-full dev-input px-2.5 py-1.5 text-xs font-sans"
              >
                <option value={0}>∞ Không giới hạn</option>
                <option value={10}>10 suất</option>
                <option value={20}>20 suất</option>
                <option value={50}>50 suất</option>
                <option value={100}>100 suất</option>
              </select>
            </div>
          </div>

          <label className="flex items-start gap-2.5 p-2.5 rounded-lg bg-slate-900/60 border border-slate-800 cursor-pointer select-none font-sans">
            <input
              type="checkbox"
              checked={sendBroadcast}
              onChange={(e) => setSendBroadcast(e.target.checked)}
              className="mt-0.5 accent-amber-500"
            />
            <div>
              <p className="text-xs font-medium text-slate-200">Phát sóng thông báo Telegram cho toàn bộ khách</p>
              <p className="text-[11px] text-slate-500 mt-0.5">Tự gửi kèm nút [⚡ Nhận ưu đãi] ngay sau khi bấm khởi chạy.</p>
            </div>
          </label>

          <div>
            <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Lưu ý đính kèm (Tùy chọn)</label>
            <input
              value={guideText}
              onChange={(e) => setGuideText(e.target.value)}
              placeholder="Để trống nếu dùng hướng dẫn mặc định..."
              className="w-full dev-input px-3 py-1.5 text-xs font-sans"
            />
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 font-mono">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 py-1.5 rounded-lg text-xs text-slate-400 border border-slate-800 hover:text-white cursor-pointer"
          >
            HỦY
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              onConfirm({
                productId: product.id,
                discountPct: pct,
                validityMinutes,
                maxSlots,
                sendBroadcast,
                guideText: guideText.trim() || undefined,
              })
            }
            className="flex-1 py-1.5 rounded-lg text-xs font-medium text-black bg-amber-500 hover:bg-amber-400 disabled:opacity-50 cursor-pointer flex items-center justify-center gap-1.5"
          >
            <Zap size={13} />
            <span>{busy ? "ĐANG KHỞI CHẠY..." : "KHỞI CHẠY FLASH SALE"}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
