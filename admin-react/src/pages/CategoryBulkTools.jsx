import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Sparkles, Pencil, Eye, EyeOff, CopyPlus, Trash2, X, CheckSquare,
  AlertTriangle, Layers, Globe, ArrowUpToLine, ArrowDownToLine,
  ArrowDownAZ, BarChart3, FolderSync, PackageCheck, PackageMinus,
  Download, FilterX
} from "lucide-react";

function parseCategoryLines(rawText, defaultIcon = "📁") {
  return String(rawText || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("|").map((s) => s.trim());
      if (parts.length >= 3) {
        return {
          icon: parts[0] || defaultIcon,
          name: parts[1] || "",
          description: parts.slice(2).join(" | "),
        };
      }
      if (parts.length === 2) {
        // Nếu phần 1 rất ngắn (<= 4 ký tự và không chứa chữ cái/số) -> hiểu là Emoji | Tên
        const p0 = parts[0];
        if (p0 && p0.length <= 6 && !/[a-zA-Z0-9À-ỹ]/.test(p0)) {
          return { icon: p0, name: parts[1], description: "" };
        }
        return { icon: defaultIcon, name: parts[0], description: parts[1] };
      }
      return { icon: defaultIcon, name: parts[0], description: "" };
    })
    .filter((it) => it.name.length > 0);
}

export function CategoryBulkToolbar({
  selectedCount,
  totalFiltered,
  busy,
  onSelectAllFiltered,
  onClearSelection,
  onQuickAction,
  onReorder,
  onOpenTranslate,
  onOpenEdit,
  onOpenMoveProducts,
  onOpenDelete,
  onExportCsv,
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
            ĐÃ CHỌN {selectedCount} DANH MỤC
          </span>
          {totalFiltered > selectedCount && (
            <button
              type="button"
              disabled={busy}
              onClick={onSelectAllFiltered}
              className="text-[11px] font-mono text-cyan-300 hover:text-cyan-200 underline underline-offset-2 cursor-pointer disabled:opacity-40"
            >
              Chọn toàn bộ {totalFiltered} danh mục đang lọc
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

      {/* Hàng 1: Dịch AI, Sửa, Gộp sản phẩm, Hiển thị Danh mục & Sản phẩm bên trong */}
      <div className="flex items-center gap-1.5 flex-wrap pt-1.5 border-t border-slate-800/80">
        <button
          type="button"
          disabled={busy}
          onClick={onOpenTranslate}
          className={`${btnBase} bg-indigo-600/25 text-indigo-200 border-indigo-500/40 hover:bg-indigo-600/40`}
          title="Dịch tự động Tiếng Anh & Tiếng Trung cho các danh mục đang chọn"
        >
          <Sparkles size={12} className="text-indigo-300" />
          <span>Dịch Danh mục</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("translate_products")}
          className={`${btnBase} bg-purple-600/20 text-purple-200 border-purple-500/40 hover:bg-purple-600/35`}
          title="Tự động dịch Tiếng Anh & Tiếng Trung cho toàn bộ sản phẩm nằm trong các danh mục đã chọn"
        >
          <Globe size={12} className="text-purple-300" />
          <span>Dịch luôn SP bên trong</span>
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
          onClick={onOpenMoveProducts}
          className={`${btnBase} bg-amber-500/15 text-amber-200 border-amber-500/35 hover:bg-amber-500/25`}
          title="Gộp hoặc chuyển toàn bộ sản phẩm sang một danh mục khác"
        >
          <FolderSync size={12} className="text-amber-300" />
          <span>Gộp / Chuyển SP</span>
        </button>

        <span className="h-4 w-px bg-slate-800 mx-0.5 hidden sm:inline-block" />

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("activate")}
          className={`${btnBase} bg-emerald-500/15 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/25`}
        >
          <Eye size={12} />
          <span>Hiện nhóm</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("deactivate")}
          className={`${btnBase} bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-800`}
        >
          <EyeOff size={12} />
          <span>Ẩn nhóm</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (confirm("Mở bán (bật hiển thị) tất cả sản phẩm bên trong các danh mục đã chọn?")) {
              onQuickAction("activate_products");
            }
          }}
          className={`${btnBase} bg-slate-900 text-emerald-300 border-slate-700 hover:border-emerald-500/40`}
          title="Bật mở bán toàn bộ sản phẩm thuộc các danh mục đang chọn"
        >
          <PackageCheck size={12} />
          <span>Mở bán hết SP</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (confirm("Tạm ẩn tất cả sản phẩm bên trong các danh mục đã chọn?")) {
              onQuickAction("deactivate_products");
            }
          }}
          className={`${btnBase} bg-slate-900 text-slate-300 border-slate-700 hover:text-amber-300 hover:border-amber-500/40`}
          title="Tạm ẩn toàn bộ sản phẩm thuộc các danh mục đang chọn"
        >
          <PackageMinus size={12} />
          <span>Ẩn hết SP</span>
        </button>
      </div>

      {/* Hàng 2: Sắp xếp vị trí, Dọn nhóm trống, Xuất CSV, Nhân bản & Xóa */}
      <div className="flex items-center gap-1.5 flex-wrap pt-1.5 border-t border-slate-800/50">
        <button
          type="button"
          disabled={busy}
          onClick={() => onReorder("move_top")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-indigo-300 hover:border-indigo-500/40`}
          title="Đưa các danh mục đã chọn lên đầu menu Bot"
        >
          <ArrowUpToLine size={12} />
          <span>Đưa lên đầu</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onReorder("move_bottom")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-indigo-300 hover:border-indigo-500/40`}
          title="Đưa các danh mục đã chọn xuống cuối menu Bot"
        >
          <ArrowDownToLine size={12} />
          <span>Đưa xuống cuối</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onReorder("sort_az")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-cyan-300 hover:border-cyan-500/40`}
          title="Sắp xếp các danh mục đã chọn theo thứ tự bảng chữ cái A → Z"
        >
          <ArrowDownAZ size={12} />
          <span>Xếp A → Z</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onReorder("sort_by_products")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-cyan-300 hover:border-cyan-500/40`}
          title="Đưa các danh mục có nhiều sản phẩm đang bán nhất lên trước"
        >
          <BarChart3 size={12} />
          <span>Xếp theo nhiều SP</span>
        </button>

        <span className="h-4 w-px bg-slate-800 mx-0.5 hidden sm:inline-block" />

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("hide_empty")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-amber-300 hover:border-amber-500/40`}
          title="Tự động chuyển sang Đang ẩn với các nhóm không có sản phẩm nào đang mở bán"
        >
          <FilterX size={12} />
          <span>Ẩn nhóm 0 SP bán</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onExportCsv}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-cyan-300 hover:border-cyan-500/40`}
        >
          <Download size={12} />
          <span>Xuất CSV</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onQuickAction("duplicate")}
          className={`${btnBase} bg-slate-900/90 text-slate-300 border-slate-800 hover:text-indigo-300 hover:border-indigo-500/40`}
        >
          <CopyPlus size={12} />
          <span>Nhân bản</span>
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

export function BulkTranslateCategoriesModal({ open, count, busy, onClose, onConfirm }) {
  const [targetPreset, setTargetPreset] = useState("both");
  const [mode, setMode] = useState("missing");

  if (!open) return null;
  const targets = targetPreset === "en" ? ["en"] : targetPreset === "zh" ? ["zh"] : ["en", "zh"];

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-md flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div>
            <span className="eyebrow text-indigo-400 block mb-0.5">AUTO I18N // CATEGORY TRANSLATOR</span>
            <h2 className="font-bold text-slate-100 text-sm">
              Dịch đa ngôn ngữ ({count} danh mục)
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
                  "Giữ nguyên các bản dịch bạn đã sửa tay, chỉ tự dịch bổ sung tên/mô tả còn trống.",
                ],
                [
                  "overwrite",
                  "Dịch mới & ghi đè toàn bộ",
                  "Dịch lại toàn bộ tên và mô tả danh mục từ Tiếng Việt hiện tại.",
                ],
                [
                  "clear",
                  "Xóa bản dịch đã lưu",
                  "Gỡ bản dịch để danh mục hiển thị tên Tiếng Việt gốc.",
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
                    name="bulkCatTransMode"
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
            onClick={() => onConfirm({ mode, targets })}
            className={`flex-1 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5 ${
              mode === "clear" ? "bg-rose-600 hover:bg-rose-500" : "bg-indigo-600 hover:bg-indigo-500"
            }`}
          >
            <Globe size={13} />
            <span>{busy ? "ĐANG XỬ LÝ..." : mode === "clear" ? `XÓA DỊCH (${count})` : `BẮT ĐẦU DỊCH (${count})`}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkEditCategoriesModal({ open, count, busy, onClose, onConfirm }) {
  const [iconEnabled, setIconEnabled] = useState(false);
  const [icon, setIcon] = useState("📁");
  const [iconEmojiId, setIconEmojiId] = useState("");

  const [statusEnabled, setStatusEnabled] = useState(false);
  const [isActive, setIsActive] = useState(true);

  const [orderEnabled, setOrderEnabled] = useState(false);
  const [orderValue, setOrderValue] = useState("1");

  const [descEnabled, setDescEnabled] = useState(false);
  const [descMode, setDescMode] = useState("replace");
  const [descText, setDescText] = useState("");

  if (!open) return null;

  const anyEnabled = iconEnabled || statusEnabled || orderEnabled || descEnabled;

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between flex-shrink-0">
          <div>
            <span className="eyebrow text-cyan-400 block mb-0.5">BATCH EDITOR // CATEGORIES</span>
            <h2 className="font-bold text-slate-100 text-sm">
              Sửa hàng loạt ({count} danh mục đã chọn)
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 p-5 space-y-3 text-xs font-mono">
          {/* 1. Emoji & Custom Emoji ID */}
          <div className={`p-3 rounded-xl border transition-colors ${iconEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
              <input type="checkbox" checked={iconEnabled} onChange={(e) => setIconEnabled(e.target.checked)} className="accent-indigo-500" />
              <span>1. Đổi Emoji & Custom Emoji ID</span>
            </label>
            {iconEnabled && (
              <div className="mt-2.5 grid grid-cols-[72px_1fr] gap-2">
                <input value={icon} onChange={(e) => setIcon(e.target.value)} maxLength={8} className="dev-input px-2 py-2 text-center text-sm" />
                <input value={iconEmojiId} onChange={(e) => setIconEmojiId(e.target.value)} placeholder="Telegram Custom Emoji ID (tùy chọn)" className="dev-input px-3 py-2 text-xs font-mono" />
              </div>
            )}
          </div>

          {/* 2. Trạng thái hiển thị */}
          <div className={`p-3 rounded-xl border transition-colors ${statusEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
              <input type="checkbox" checked={statusEnabled} onChange={(e) => setStatusEnabled(e.target.checked)} className="accent-indigo-500" />
              <span>2. Đặt Trạng thái hiển thị</span>
            </label>
            {statusEnabled && (
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setIsActive(true)}
                  className={`py-1.5 rounded-lg border text-xs cursor-pointer ${
                    isActive ? "bg-emerald-500/20 text-emerald-200 border-emerald-500/40" : "bg-slate-900 text-slate-400 border-slate-800"
                  }`}
                >
                  ĐANG HIỂN THỊ
                </button>
                <button
                  type="button"
                  onClick={() => setIsActive(false)}
                  className={`py-1.5 rounded-lg border text-xs cursor-pointer ${
                    !isActive ? "bg-amber-500/20 text-amber-200 border-amber-500/40" : "bg-slate-900 text-slate-400 border-slate-800"
                  }`}
                >
                  TẠM ẨN
                </button>
              </div>
            )}
          </div>

          {/* 3. Đánh lại số thứ tự vị trí */}
          <div className={`p-3 rounded-xl border transition-colors ${orderEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
              <input type="checkbox" checked={orderEnabled} onChange={(e) => setOrderEnabled(e.target.checked)} className="accent-indigo-500" />
              <span>3. Đánh lại số Thứ tự hiển thị liên tiếp</span>
            </label>
            {orderEnabled && (
              <div className="mt-2.5 flex items-center gap-2">
                <span className="text-[11px] text-slate-400 font-sans">Bắt đầu từ vị trí số:</span>
                <input type="number" value={orderValue} onChange={(e) => setOrderValue(e.target.value)} className="w-24 dev-input px-2.5 py-1.5 text-xs font-mono" />
              </div>
            )}
          </div>

          {/* 4. Mô tả ngắn */}
          <div className={`p-3 rounded-xl border transition-colors ${descEnabled ? "bg-indigo-950/20 border-indigo-500/40" : "bg-slate-900/40 border-slate-800/80"}`}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-200">
                <input type="checkbox" checked={descEnabled} onChange={(e) => setDescEnabled(e.target.checked)} className="accent-indigo-500" />
                <span>4. Sửa Mô tả danh mục</span>
              </label>
              {descEnabled && (
                <select value={descMode} onChange={(e) => setDescMode(e.target.value)} className="dev-input px-2 py-1 text-[11px] font-sans">
                  <option value="replace">Ghi đè mới</option>
                  <option value="append">Nối thêm vào cuối</option>
                  <option value="clear">Xóa trắng</option>
                </select>
              )}
            </div>
            {descEnabled && descMode !== "clear" && (
              <textarea
                rows={2}
                value={descText}
                onChange={(e) => setDescText(e.target.value)}
                placeholder="Nhập mô tả chung..."
                className="mt-2.5 w-full dev-input px-3 py-2 text-xs font-sans resize-y"
              />
            )}
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 flex-shrink-0 font-mono">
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
            disabled={busy || !anyEnabled}
            onClick={() =>
              onConfirm({
                icon: { enabled: iconEnabled, icon, iconEmojiId },
                status: { enabled: statusEnabled, isActive },
                orderStart: { enabled: orderEnabled, value: Number(orderValue) || 1 },
                description: { enabled: descEnabled, mode: descMode, text: descText },
              })
            }
            className="flex-1 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? "ĐANG CẬP NHẬT..." : `ÁP DỤNG CHO ${count} DANH MỤC`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkCreateCategoriesModal({ open, busy, onClose, onConfirm }) {
  const [defaultIcon, setDefaultIcon] = useState("📁");
  const [isActive, setIsActive] = useState(true);
  const [autoTranslate, setAutoTranslate] = useState(true);
  const [linesText, setLinesText] = useState("");

  const parsedItems = useMemo(() => parseCategoryLines(linesText, defaultIcon || "📁"), [linesText, defaultIcon]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between flex-shrink-0">
          <div>
            <span className="eyebrow text-indigo-400 block mb-0.5">CATALOG // BATCH CATEGORY CREATOR</span>
            <h2 className="font-bold text-slate-100 text-sm flex items-center gap-2">
              <Layers size={15} className="text-indigo-400" />
              Thêm nhanh nhiều danh mục cùng lúc
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 p-5 space-y-4 text-xs font-mono">
          <div className="flex items-center gap-4 flex-wrap">
            <div>
              <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Icon mặc định</label>
              <input value={defaultIcon} onChange={(e) => setDefaultIcon(e.target.value)} maxLength={8} className="w-20 dev-input px-2 py-1.5 text-center text-sm" />
            </div>
            <div className="flex flex-col gap-2 pt-3 font-sans">
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                <input type="checkbox" checked={autoTranslate} onChange={(e) => setAutoTranslate(e.target.checked)} className="accent-indigo-500" />
                <span>✨ Tự động dịch Tiếng Anh & Tiếng Trung ngay khi tạo</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} className="accent-emerald-500" />
                <span>👁️ Bật hiển thị ngay trên menu Bot & Web</span>
              </label>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5 flex-wrap gap-2">
              <label className="text-[10px] text-slate-300 uppercase tracking-wider font-semibold">
                Mỗi dòng 1 danh mục: <span className="text-indigo-300">Icon | Tên danh mục | Mô tả (tùy chọn)</span>
              </label>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                {parsedItems.length} NHÓM HỢP LỆ
              </span>
            </div>
            <textarea
              rows={6}
              value={linesText}
              onChange={(e) => setLinesText(e.target.value)}
              placeholder={
                "🤖 | CHATGPT | Tài khoản ChatGPT Plus & Pro chính hãng\n" +
                "✨ | GEMINI AI | Tài khoản Google Gemini Ultra / Pro\n" +
                "📧 | GMAIL | Gmail cổ, Gmail new reg phone"
              }
              className="w-full dev-input px-3 py-2.5 text-xs font-mono resize-y"
            />
          </div>

          {parsedItems.length > 0 && (
            <div className="rounded-lg border border-slate-800 overflow-hidden max-h-40 overflow-y-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="bg-slate-900/80 text-slate-400 border-b border-slate-800 sticky top-0">
                  <tr>
                    <th className="px-2.5 py-1.5 w-12">Icon</th>
                    <th className="px-2.5 py-1.5">Tên danh mục</th>
                    <th className="px-2.5 py-1.5">Mô tả</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-sans">
                  {parsedItems.map((it, idx) => (
                    <tr key={idx} className="bg-slate-950/40">
                      <td className="px-2.5 py-1.5 text-sm">{it.icon}</td>
                      <td className="px-2.5 py-1.5 text-slate-100 font-medium">{it.name}</td>
                      <td className="px-2.5 py-1.5 text-slate-400 truncate max-w-[240px]">{it.description || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 flex-shrink-0 font-mono">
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
            disabled={busy || parsedItems.length === 0}
            onClick={() => onConfirm({ items: parsedItems, isActive, autoTranslate })}
            className="flex-1 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? "ĐANG TẠO..." : `TẠO ${parsedItems.length} DANH MỤC`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkMoveProductsModal({ open, count, selectedIds, categories, busy, onClose, onConfirm }) {
  const [targetCategoryId, setTargetCategoryId] = useState("");
  const [afterSourceMode, setAfterSourceMode] = useState("keep"); // keep | hide | delete

  if (!open) return null;

  const selectedSet = new Set(selectedIds);
  const availableTargets = categories.filter((c) => !selectedSet.has(c.id));

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-md flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div>
            <span className="eyebrow text-amber-400 block mb-0.5">MERGE & REASSIGN // PRODUCTS</span>
            <h2 className="font-bold text-slate-100 text-sm">
              Gộp / Chuyển sản phẩm từ {count} danh mục
            </h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs font-sans">
          <div>
            <label className="text-[10px] font-mono text-slate-400 block mb-1.5 uppercase tracking-wider">
              1. Chuyển toàn bộ sản phẩm sang danh mục đích
            </label>
            <select
              value={targetCategoryId}
              onChange={(e) => setTargetCategoryId(e.target.value)}
              className="w-full dev-input px-3 py-2 text-xs"
            >
              <option value="">— Gỡ khỏi danh mục (Chưa phân loại) —</option>
              {availableTargets.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.icon} {c.name} ({c._count?.products ?? 0} SP)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-[10px] font-mono text-slate-400 block mb-1.5 uppercase tracking-wider">
              2. Xử lý {count} danh mục nguồn sau khi chuyển hết SP
            </label>
            <div className="space-y-2">
              {[
                ["keep", "Giữ nguyên các danh mục nguồn"],
                ["hide", "Tự động Tạm ẩn các danh mục nguồn"],
                ["delete", "Xóa luôn các danh mục nguồn sau khi gộp"],
              ].map(([val, label]) => (
                <label
                  key={val}
                  className={`flex items-center gap-2.5 p-2.5 rounded-lg border cursor-pointer ${
                    afterSourceMode === val
                      ? "bg-amber-500/10 border-amber-500/40 text-slate-100"
                      : "bg-slate-900/50 border-slate-800 text-slate-300"
                  }`}
                >
                  <input
                    type="radio"
                    name="afterSourceMode"
                    checked={afterSourceMode === val}
                    onChange={() => setAfterSourceMode(val)}
                    className="accent-amber-500"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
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
            onClick={() => onConfirm({ targetCategoryId: targetCategoryId || null, afterSourceMode })}
            className="flex-1 py-1.5 rounded-lg text-xs font-medium text-black bg-amber-500 hover:bg-amber-400 disabled:opacity-50 cursor-pointer"
          >
            {busy ? "ĐANG CHUYỂN..." : "XÁC NHẬN CHUYỂN SP"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function BulkDeleteCategoriesModal({ open, count, selectedIds, categories, busy, onClose, onConfirm }) {
  const [deleteMode, setDeleteMode] = useState("unlink"); // unlink | empty_only | hide
  const [reassignCategoryId, setReassignCategoryId] = useState("");

  if (!open) return null;

  const selectedSet = new Set(selectedIds);
  const availableTargets = categories.filter((c) => !selectedSet.has(c.id));

  return createPortal(
    <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 animate-fade-in">
      <div className="bento-card border-slate-800 w-full max-w-md flex flex-col shadow-2xl animate-modal-in">
        <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="text-rose-400" />
            <h2 className="font-bold text-slate-100 text-sm">Xóa / Dọn {count} danh mục đã chọn</h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-white p-1 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-3 text-xs font-sans">
          {[
            [
              "unlink",
              "Xóa danh mục & giữ nguyên toàn bộ Sản phẩm (Khuyên dùng)",
              "Xóa các danh mục đã chọn; sản phẩm bên trong không bị mất mà được gỡ phân loại hoặc chuyển sang danh mục bên dưới.",
            ],
            [
              "empty_only",
              "Chỉ xóa hẳn danh mục trống (0 SP)",
              "Danh mục nào không có sản phẩm sẽ bị xóa vĩnh viễn; danh mục đang có sản phẩm sẽ tự chuyển sang Tạm ẩn.",
            ],
            [
              "hide",
              "Chỉ Tạm ẩn danh mục khỏi Bot & Web",
              "Giữ nguyên toàn bộ danh mục và sản phẩm trong database.",
            ],
          ].map(([val, title, desc]) => (
            <label
              key={val}
              className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                deleteMode === val
                  ? "bg-indigo-500/10 border-indigo-500/40"
                  : "bg-slate-900/50 border-slate-800 hover:border-slate-700"
              }`}
            >
              <input
                type="radio"
                name="bulkCatDeleteMode"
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

          {deleteMode === "unlink" && availableTargets.length > 0 && (
            <div className="pt-1">
              <label className="text-[10px] font-mono text-slate-400 block mb-1 uppercase tracking-wider">
                Chuyển sản phẩm bên trong sang (tùy chọn)
              </label>
              <select
                value={reassignCategoryId}
                onChange={(e) => setReassignCategoryId(e.target.value)}
                className="w-full dev-input px-3 py-2 text-xs"
              >
                <option value="">— Để trống (Chưa gắn danh mục) —</option>
                {availableTargets.map((c) => (
                  <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
                ))}
              </select>
            </div>
          )}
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
            onClick={() => onConfirm({ deleteMode, reassignCategoryId: reassignCategoryId || null })}
            className="flex-1 py-1.5 rounded-lg text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
          >
            {busy ? "ĐANG XỬ LÝ..." : `XÁC NHẬN (${count})`}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
