import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus, Package, Pencil, Trash2, X, Eye, EyeOff, Copy, Check,
  ChevronDown, ChevronUp, Link2, Link2Off, Sparkles, CheckSquare,
  Square, MinusSquare, Layers, RefreshCw, Zap, Bell, CopyPlus
} from "lucide-react";
import { api } from "../api/endpoints";
import SearchBar from "../components/SearchBar";
import Pagination from "../components/Pagination";
import TabFilter from "../components/TabFilter";
import EmptyState from "../components/EmptyState";
import { ToastContainer, useToast } from "../components/Toast";
import { formatCurrency, formatDate } from "../utils/format";
import { useDebouncedValue } from "../utils/useDebouncedValue";
import {
  BulkActionToolbar,
  BulkTranslateModal,
  BulkEditModal,
  BulkCreateModal,
  BulkDeleteModal,
  BulkSyncApiModal,
  QuickFlashSaleModal,
} from "./ProductBulkTools";

const normalizeFormTranslations = (raw) => ({
  en: {
    name: raw?.en?.name || "",
    description: raw?.en?.description || "",
    note: raw?.en?.note || "",
  },
  zh: {
    name: raw?.zh?.name || "",
    description: raw?.zh?.description || "",
    note: raw?.zh?.note || "",
  },
});

const EMPTY_FORM = {
  name: "", description: "", price: "", costPrice: "",
  currency: "VND", deliveryMode: "TEXT", payload: "", note: "",
  categoryId: "", minQty: "1", maxQty: "", icon: "📦", iconEmojiId: "",
  translations: normalizeFormTranslations(),
};

const LANG_TABS = [
  { id: "vi", label: "🇻🇳 Tiếng Việt" },
  { id: "en", label: "🇬🇧 English" },
  { id: "zh", label: "🇨🇳 中文" },
];

const STATUS_TABS = [
  { value: "all",      label: "Tất cả" },
  { value: "active",   label: "Đang bán" },
  { value: "inactive", label: "Đã ẩn" },
  { value: "unlisted", label: "Bán riêng" },
];

const DELIVERY_BADGE = {
  STOCK_LINES: { label: "STOCK",   cls: "bg-emerald-950/60 text-emerald-300 border-emerald-800/40" },
  TEXT:        { label: "TEXT",    cls: "bg-indigo-950/60 text-indigo-300 border-indigo-800/40" },
  FILE:        { label: "FILE",    cls: "bg-purple-950/60 text-purple-300 border-purple-800/40" },
  API_CALL:    { label: "API",     cls: "bg-amber-950/60 text-amber-300 border-amber-800/40" },
};

function DeliveryBadge({ mode }) {
  const b = DELIVERY_BADGE[mode] || { label: mode, cls: "bg-slate-900 text-slate-400 border-slate-800" };
  return (
    <span className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded border ${b.cls}`}>{b.label}</span>
  );
}

function StockBadge({ count, onClick }) {
  if (count === 0) {
    return (
      <button onClick={onClick} className="text-xs font-mono font-semibold text-rose-400 hover:text-rose-300 transition-colors px-2 py-0.5 rounded bg-rose-950/40 border border-rose-800/40 cursor-pointer">
        0
      </button>
    );
  }
  if (count <= 5) {
    return (
      <button onClick={onClick} className="text-xs font-mono font-semibold text-amber-400 hover:text-amber-300 transition-colors px-2 py-0.5 rounded bg-amber-950/40 border border-amber-800/40 cursor-pointer">
        {count}
      </button>
    );
  }
  return (
    <button onClick={onClick} className="text-xs font-mono font-semibold text-emerald-400 hover:text-emerald-300 transition-colors px-2 py-0.5 rounded bg-emerald-950/40 border border-emerald-800/40 cursor-pointer">
      {count}
    </button>
  );
}

export default function Products() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 300);
  const [status, setStatus] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [modeFilter, setModeFilter] = useState("");
  const [translationFilter, setTranslationFilter] = useState("");
  const [sortCol, setSortCol] = useState("createdAt");
  const [sortDir, setSortDir] = useState("desc");
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [descLang, setDescLang] = useState("vi");
  const [stockProduct, setStockProduct] = useState(null);
  const [stockLines, setStockLines] = useState("");
  const [stockPage, setStockPage] = useState(1);
  const [showSold, setShowSold] = useState(false);
  const [copied, setCopied] = useState(null);
  const [selectedMap, setSelectedMap] = useState({});
  const [selectingAllFiltered, setSelectingAllFiltered] = useState(false);
  const [bulkModal, setBulkModal] = useState(null); // null | "translate" | "edit" | "create" | "delete" | "sync_api"
  const [flashSaleProduct, setFlashSaleProduct] = useState(null);
  const [apiStockMap, setApiStockMap] = useState({});
  const [loadingApiStocks, setLoadingApiStocks] = useState(false);
  const [quickTranslatingId, setQuickTranslatingId] = useState(null);
  const lastClickedIdxRef = useRef(null);
  const qc = useQueryClient();
  const toast = useToast();

  function toggleSort(col) {
    if (sortCol === col) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSortCol(col); setSortDir("desc"); }
    setPage(1);
  }

  const { data, isLoading } = useQuery({
    queryKey: ["products", page, pageSize, debouncedSearch, status, categoryFilter, modeFilter, translationFilter, sortCol, sortDir],
    queryFn: () => api.products({
      page, limit: pageSize, search: debouncedSearch, status, sort: sortCol, order: sortDir,
      ...(categoryFilter ? { categoryId: categoryFilter } : {}),
      ...(modeFilter ? { deliveryMode: modeFilter } : {}),
      ...(translationFilter ? { translationStatus: translationFilter } : {}),
    }),
  });
  const { data: catData } = useQuery({ queryKey: ["categories"], queryFn: api.categories });
  const { data: botStatus } = useQuery({ queryKey: ["bot-status"], queryFn: api.botStatus });
  const botUsername = botStatus?.username;
  const { data: stockData, isLoading: stockLoading } = useQuery({
    queryKey: ["stock-items", stockProduct?.id, stockPage, showSold],
    queryFn: () => api.stockItems({ productId: stockProduct.id, page: stockPage, limit: 50, sold: showSold ? "true" : "false" }),
    enabled: !!stockProduct,
  });

  const saveMut = useMutation({
    mutationFn: (d) => modal?.product ? api.updateProduct(modal.product.id, d) : api.createProduct(d),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["products"] }); setModal(null); },
  });
  const delMut    = useMutation({ mutationFn: (id) => api.deleteProduct(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["products"] }) });
  const toggleMut = useMutation({ mutationFn: (id) => api.toggleProductActive(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["products"] }) });
  const unlistMut = useMutation({ mutationFn: (id) => api.toggleProductUnlisted(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["products"] }) });
  const translateMut = useMutation({
    mutationFn: (payload) => api.translateProduct(payload),
    onSuccess: (res) => {
      const tr = res?.translations || {};
      setForm((prev) => ({
        ...prev,
        translations: {
          en: {
            name: tr.en?.name ?? prev.translations?.en?.name ?? "",
            description: tr.en?.description ?? prev.translations?.en?.description ?? "",
            note: tr.en?.note ?? prev.translations?.en?.note ?? "",
          },
          zh: {
            name: tr.zh?.name ?? prev.translations?.zh?.name ?? "",
            description: tr.zh?.description ?? prev.translations?.zh?.description ?? "",
            note: tr.zh?.note ?? prev.translations?.zh?.note ?? "",
          },
        },
      }));
    },
  });
  const bulkAddMut = useMutation({
    mutationFn: () => api.bulkAddStock(stockProduct.id, stockLines),
    onSuccess: () => { setStockLines(""); qc.invalidateQueries({ queryKey: ["stock-items", stockProduct.id] }); qc.invalidateQueries({ queryKey: ["products"] }); },
  });
  const delStockMut = useMutation({
    mutationFn: (id) => api.deleteStockItem(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["stock-items", stockProduct.id] }); qc.invalidateQueries({ queryKey: ["products"] }); },
  });
  const clearStockMut = useMutation({
    mutationFn: () => api.clearUnsoldStock(stockProduct.id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["stock-items", stockProduct.id] }); qc.invalidateQueries({ queryKey: ["products"] }); },
  });

  const bulkMut = useMutation({
    mutationFn: (payload) => api.bulkProducts(payload),
    onSuccess: (res, vars) => {
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["categories"] });
      const act = vars?.action;
      if (act === "translate") {
        if (vars.mode === "clear") {
          toast.success(`✓ Đã xóa bản dịch của ${res?.cleared ?? 0} sản phẩm`);
        } else {
          const parts = [`Đã dịch ${res?.translated ?? 0} SP`];
          if (res?.skipped) parts.push(`bỏ qua ${res.skipped} SP đã đủ`);
          if (res?.failed) parts.push(`lỗi ${res.failed} SP`);
          toast.success(`✓ ${parts.join(" · ")}`);
        }
        setBulkModal(null);
      } else if (act === "edit") {
        toast.success(
          res?.skippedCostMarkup
            ? `✓ Đã cập nhật ${res.affected} SP (${res.skippedCostMarkup} SP chưa có giá vốn nên giữ nguyên giá)`
            : `✓ Đã cập nhật ${res?.affected ?? 0} sản phẩm`,
        );
        setBulkModal(null);
      } else if (act === "delete") {
        const msgParts = [];
        if (res?.deleted) msgParts.push(`xóa hẳn ${res.deleted} SP`);
        if (res?.hidden) msgParts.push(`tạm ẩn ${res.hidden} SP`);
        toast.success(`✓ Đã xử lý: ${msgParts.join(", ") || `${res?.affected ?? 0} SP`}`);
        setSelectedMap({});
        setBulkModal(null);
      } else if (act === "duplicate") {
        toast.success(`✓ Đã nhân bản ${res?.affected ?? 0} sản phẩm (ở trạng thái Đã ẩn)`);
      } else if (act === "activate") {
        toast.success(`✓ Đã mở bán ${res?.affected ?? 0} sản phẩm`);
      } else if (act === "deactivate") {
        toast.success(`✓ Đã tạm ẩn ${res?.affected ?? 0} sản phẩm`);
      } else if (act === "set_unlisted") {
        toast.success(`✓ Đã chuyển ${res?.affected ?? 0} sản phẩm sang Bán riêng`);
      } else if (act === "set_public") {
        toast.success(`✓ Đã chuyển ${res?.affected ?? 0} sản phẩm sang Công khai`);
      } else if (act === "clean_html") {
        toast.success(`✓ Đã làm sạch thẻ HTML mô tả cho ${res?.affected ?? 0} sản phẩm`);
      } else if (act === "regen_code") {
        toast.success(`✓ Đã tạo lại mã Code cho ${res?.affected ?? 0} sản phẩm`);
      } else if (act === "clear_unsold_stock") {
        toast.success(`✓ Đã dọn ${res?.affected ?? 0} dòng kho chưa bán`);
      } else if (act === "notify_restock") {
        toast.success(
          res?.skippedOut
            ? `✓ Đã phát thông báo lên hàng cho ${res.notified} SP (bỏ qua ${res.skippedOut} SP đang hết kho)`
            : `✓ Đã phát thông báo lên hàng Telegram cho ${res?.notified ?? 0} sản phẩm!`,
        );
      } else if (act === "sync_api") {
        const parts = [`Đồng bộ ${res?.synced ?? 0} SP API`];
        if (res?.disabledMissing) parts.push(`tạm ẩn ${res.disabledMissing} SP nguồn đã gỡ`);
        if (res?.skippedNonApi) parts.push(`bỏ qua ${res.skippedNonApi} SP không phải API`);
        toast.success(`✓ ${parts.join(" · ")}`);
        setBulkModal(null);
      }
    },
    onError: (e) => {
      toast.error(`❌ ${e?.response?.data?.error || e.message || "Thao tác hàng loạt thất bại"}`);
    },
  });

  const flashSaleMut = useMutation({
    mutationFn: (payload) => api.createFlashSale(payload),
    onSuccess: () => {
      setFlashSaleProduct(null);
      toast.success("⚡ Đã khởi chạy chiến dịch Flash Sale thành công!");
    },
    onError: (e) => {
      toast.error(`❌ Flash Sale thất bại: ${e?.response?.data?.error || e.message}`);
    },
  });

  const bulkCreateMut = useMutation({
    mutationFn: (payload) => api.bulkCreateProducts(payload),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["categories"] });
      setBulkModal(null);
      toast.success(
        res?.translated
          ? `✓ Đã tạo ${res.created} sản phẩm và tự dịch EN/ZH cho ${res.translated} SP!`
          : `✓ Đã tạo nhanh ${res?.created ?? 0} sản phẩm!`,
      );
    },
    onError: (e) => {
      toast.error(`❌ ${e?.response?.data?.error || e.message || "Tạo hàng loạt thất bại"}`);
    },
  });

  const products      = data?.products || [];
  const total         = data?.total || 0;
  const totalPages    = Math.ceil(total / pageSize) || 1;
  const categories    = catData?.categories || catData || [];
  const stockItems    = stockData?.items || [];
  const stockTotal    = stockData?.total || 0;
  const stockSoldCount   = stockData?.soldCount || 0;
  const stockUnsoldCount = !showSold && stockData ? stockTotal : (stockProduct?._count?.stockItems ?? 0);
  const stockTotalPages  = Math.ceil(stockTotal / 50) || 1;
  const stockLineCount   = stockLines.trim().split("\n").filter(Boolean).length;

  const selectedIds = Object.keys(selectedMap);
  const selectedCount = selectedIds.length;
  const pageSelectedCount = products.filter((p) => Boolean(selectedMap[p.id])).length;
  const allPageSelected = products.length > 0 && pageSelectedCount === products.length;
  const somePageSelected = pageSelectedCount > 0 && !allPageSelected;

  function hasFullTranslations(p) {
    const enOk = Boolean(p.translations?.en?.name || p.translations?.en?.description || p.translations?.en?.note);
    const zhOk = Boolean(p.translations?.zh?.name || p.translations?.zh?.description || p.translations?.zh?.note);
    return enOk && zhOk;
  }

  function summarizeForSelect(p) {
    return {
      id: p.id,
      code: p.code || "",
      name: p.name || "",
      price: Number(p.price) || 0,
      costPrice: p.costPrice ?? "",
      currency: p.currency || "VND",
      deliveryMode: p.deliveryMode || "",
      categoryName: p.category?.name || "",
      isActive: Boolean(p.isActive),
      unlisted: Boolean(p.unlisted),
      note: p.note || "",
      stockCount: p.deliveryMode === "STOCK_LINES" ? (p._count?.stockItems ?? 0) : (apiStockMap[p.id] ?? ""),
    };
  }

  function toggleRowSelect(prod, idx, shiftKey = false) {
    setSelectedMap((prev) => {
      const next = { ...prev };
      const willSelect = !next[prod.id];
      if (shiftKey && lastClickedIdxRef.current !== null && products.length > 0) {
        const start = Math.max(0, Math.min(lastClickedIdxRef.current, idx));
        const end = Math.min(products.length - 1, Math.max(lastClickedIdxRef.current, idx));
        for (let i = start; i <= end; i++) {
          const item = products[i];
          if (!item) continue;
          if (willSelect) next[item.id] = summarizeForSelect(item);
          else delete next[item.id];
        }
      } else if (willSelect) {
        next[prod.id] = summarizeForSelect(prod);
      } else {
        delete next[prod.id];
      }
      lastClickedIdxRef.current = idx;
      return next;
    });
  }

  function togglePageSelect() {
    setSelectedMap((prev) => {
      const next = { ...prev };
      if (allPageSelected) {
        for (const p of products) delete next[p.id];
      } else {
        for (const p of products) next[p.id] = summarizeForSelect(p);
      }
      return next;
    });
  }

  function selectUntranslatedOnPage() {
    const missing = products.filter((p) => !hasFullTranslations(p));
    if (missing.length === 0) {
      toast.success("✓ Tất cả sản phẩm trên trang này đã có đủ bản dịch EN & ZH");
      return;
    }
    setSelectedMap((prev) => {
      const next = { ...prev };
      for (const p of missing) next[p.id] = summarizeForSelect(p);
      return next;
    });
    toast.success(`✓ Đã chọn ${missing.length} sản phẩm chưa dịch đủ trên trang này`);
  }

  async function selectAllFiltered() {
    setSelectingAllFiltered(true);
    try {
      const res = await api.products({
        page: 1,
        limit: 500,
        search: debouncedSearch,
        status,
        sort: sortCol,
        order: sortDir,
        ...(categoryFilter ? { categoryId: categoryFilter } : {}),
        ...(modeFilter ? { deliveryMode: modeFilter } : {}),
        ...(translationFilter ? { translationStatus: translationFilter } : {}),
      });
      const list = res?.products || [];
      const next = {};
      for (const p of list) {
        next[p.id] = summarizeForSelect(p);
      }
      setSelectedMap(next);
      toast.success(`✓ Đã chọn toàn bộ ${list.length} sản phẩm theo bộ lọc`);
    } catch (e) {
      toast.error(`❌ Không thể tải danh sách chọn: ${e?.response?.data?.error || e.message}`);
    } finally {
      setSelectingAllFiltered(false);
    }
  }

  async function refreshApiLiveStocks(targetIds = null) {
    const ids = targetIds || products.filter((p) => p.deliveryMode === "API_CALL").map((p) => p.id);
    if (ids.length === 0) {
      toast.success("Trang hiện tại không có sản phẩm API_CALL nào");
      return;
    }
    setLoadingApiStocks(true);
    try {
      const res = await api.apiLiveStocks({ ids, force: true });
      setApiStockMap((prev) => ({ ...prev, ...(res?.stocks || {}) }));
      toast.success(`✓ Đã cập nhật tồn kho Live cho ${Object.keys(res?.stocks || {}).length} sản phẩm API`);
    } catch (e) {
      toast.error(`❌ Lỗi kiểm tra kho API: ${e?.response?.data?.error || e.message}`);
    } finally {
      setLoadingApiStocks(false);
    }
  }

  function copySelectedLinks() {
    if (!botUsername || selectedIds.length === 0) return;
    const lines = selectedIds.map((id) => {
      const info = selectedMap[id];
      const url = `https://t.me/${botUsername}?start=product_${id}`;
      return info?.name
        ? `${info.name} (${info.price > 0 ? formatCurrency(info.price) : "Liên hệ"}): ${url}`
        : url;
    });
    navigator.clipboard?.writeText(lines.join("\n"));
    toast.success(`✓ Đã copy ${lines.length} link sản phẩm vào clipboard`);
  }

  function copySelectedPriceList() {
    if (selectedIds.length === 0) return;
    const header = "🔥 BẢNG BÁO GIÁ SẢN PHẨM 🔥\n━━━━━━━━━━━━━━━━━━";
    const rows = selectedIds.map((id, idx) => {
      const info = selectedMap[id] || {};
      const priceText = info.price > 0 ? formatCurrency(info.price) : "Liên hệ";
      const notePart = info.note ? ` · ${info.note}` : "";
      const linkPart = botUsername ? `\n   👉 Mua ngay: https://t.me/${botUsername}?start=product_${id}` : "";
      return `${idx + 1}. ${info.name || id} — 💰 ${priceText}${notePart}${linkPart}`;
    });
    navigator.clipboard?.writeText(`${header}\n${rows.join("\n")}`);
    toast.success(`✓ Đã copy bảng báo giá (${rows.length} sản phẩm) vào clipboard`);
  }

  function exportSelectedCsv() {
    if (selectedIds.length === 0) return;
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = ["ID", "Mã SP", "Tên sản phẩm", "Danh mục", "Giá bán", "Giá vốn", "Kiểu giao", "Tồn kho", "Trạng thái", "Lưu ý"];
    const lines = [headers.map(esc).join(",")];
    for (const id of selectedIds) {
      const it = selectedMap[id] || { id };
      const st = !it.isActive ? "Đã ẩn" : it.unlisted ? "Bán riêng" : "Đang bán";
      const stockVal = it.deliveryMode === "API_CALL" ? (apiStockMap[id] ?? it.stockCount ?? "") : (it.stockCount ?? "");
      lines.push([
        it.id,
        it.code,
        it.name,
        it.categoryName,
        it.price,
        it.costPrice,
        it.deliveryMode,
        stockVal,
        st,
        it.note,
      ].map(esc).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `products-export-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`✓ Đã xuất file CSV (${selectedIds.length} sản phẩm)`);
  }

  async function exportSelectedUnsoldStock() {
    if (selectedIds.length === 0) return;
    try {
      const res = await api.exportProductsStock(selectedIds);
      if (!res?.count || !res?.text) {
        toast.error("Các sản phẩm đã chọn hiện không có dòng kho chưa bán nào để xuất");
        return;
      }
      const blob = new Blob([res.text], { type: "text/plain;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `unsold-stock-${new Date().toISOString().slice(0, 10)}.txt`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(`✓ Đã tải ${res.count} dòng kho chưa bán (.txt)`);
    } catch (e) {
      toast.error(`❌ Xuất kho thất bại: ${e?.response?.data?.error || e.message}`);
    }
  }

  async function quickTranslateRow(prod) {
    setQuickTranslatingId(prod.id);
    try {
      const res = await api.bulkProducts({
        ids: [prod.id],
        action: "translate",
        mode: hasFullTranslations(prod) ? "overwrite" : "missing",
        targets: ["en", "zh"],
      });
      qc.invalidateQueries({ queryKey: ["products"] });
      toast.success(
        res?.translated
          ? `✓ Đã tự dịch EN / ZH cho "${prod.name}"`
          : `✓ "${prod.name}" đã có sẵn đủ bản dịch`,
      );
    } catch (e) {
      toast.error(`❌ Dịch thất bại: ${e?.response?.data?.error || e.message}`);
    } finally {
      setQuickTranslatingId(null);
    }
  }

  function openCreate() {
    setDescLang("vi");
    translateMut.reset();
    setForm({ ...EMPTY_FORM, translations: normalizeFormTranslations() });
    setModal({ product: null });
  }
  function openEdit(p) {
    setDescLang("vi");
    translateMut.reset();
    setForm({
      name: p.name, description: p.description || "", price: p.price, costPrice: p.costPrice || "",
      currency: p.currency || "VND", deliveryMode: p.deliveryMode, payload: p.payload || "", note: p.note || "",
      categoryId: p.categoryId || "", minQty: p.minQty ?? "1", maxQty: p.maxQty || "", icon: p.icon || "📦",
      iconEmojiId: p.iconEmojiId || "",
      translations: normalizeFormTranslations(p.translations),
    });
    setModal({ product: p });
  }
  function openStock(p) { setStockProduct(p); setStockPage(1); setShowSold(false); setStockLines(""); }
  function copyItem(content, id) {
    navigator.clipboard?.writeText(content);
    setCopied(id);
    setTimeout(() => setCopied(null), 1500);
  }
  const f = (k) => (e) => setForm((prev) => ({ ...prev, [k]: e.target.value }));
  const fTrans = (lang, field) => (e) => {
    const val = e.target.value;
    setForm((prev) => ({
      ...prev,
      translations: {
        ...prev.translations,
        [lang]: { ...(prev.translations?.[lang] || {}), [field]: val },
      },
    }));
  };

  return (
    <div className="space-y-4 pb-10">
      {/* Header with eyebrow, tight tracking, dev toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-1">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="eyebrow text-slate-400">CATALOG // INVENTORY</span>
            <span className="w-1 h-1 rounded-full bg-slate-600" />
            <span className="text-[10px] font-mono text-indigo-400">STOCK ENGINE</span>
          </div>
          <h1 className="text-xl font-bold text-slate-100 tracking-tight flex items-center gap-2">
            Sản phẩm
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-300 border border-indigo-500/25">
              {total} SẢN PHẨM
            </span>
          </h1>
          <p className="text-xs text-slate-400 mt-0.5 tracking-tight">
            Quản lý kho hàng, chế độ giao tự động/thủ công và link bán riêng
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => refreshApiLiveStocks()}
            disabled={loadingApiStocks}
            title="Kiểm tra & hiển thị số lượng tồn kho Live của các sản phẩm API ngay trên bảng"
            className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900/80 hover:bg-slate-800 text-amber-300 border border-amber-500/30 rounded-lg text-xs font-mono font-medium transition-all cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={13} className={loadingApiStocks ? "animate-spin" : ""} />
            <span>{loadingApiStocks ? "ĐANG CHECK KHO..." : "CHECK KHO API"}</span>
          </button>
          <button
            onClick={() => setBulkModal("create")}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900/80 hover:bg-slate-800 text-indigo-300 border border-indigo-500/30 rounded-lg text-xs font-mono font-medium transition-all cursor-pointer"
          >
            <Layers size={13} />
            <span>+ THÊM HÀNG LOẠT</span>
          </button>
          <button
            onClick={openCreate}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-mono font-medium transition-all shadow-sm cursor-pointer"
          >
            <Plus size={13} />
            <span>THÊM SẢN PHẨM</span>
          </button>
        </div>
      </div>

      {/* Main Bento Card Container */}
      <div className="bento-card p-4 space-y-3.5">
        <TabFilter tabs={STATUS_TABS} active={status} onChange={(v) => { setStatus(v); setPage(1); }} />

        <div className="pt-1 border-t border-slate-800/60">
          <SearchBar placeholder="Tìm tên, mã sản phẩm..." value={search} onChange={(v) => { setSearch(v); setPage(1); }} onSearch={() => setPage(1)} />
        </div>

        {/* Filter Toolbar row */}
        <div className="flex items-center gap-2 pt-1 border-t border-slate-800/60 flex-wrap">
          <select
            value={categoryFilter}
            onChange={(e) => { setCategoryFilter(e.target.value); setPage(1); }}
            className="dev-input rounded-lg px-2.5 py-1 text-xs font-mono text-slate-300"
          >
            <option value="">Tất cả danh mục</option>
            <option value="__none__">— Chưa gắn danh mục —</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>

          <select
            value={translationFilter}
            onChange={(e) => { setTranslationFilter(e.target.value); setPage(1); }}
            className="dev-input rounded-lg px-2.5 py-1 text-xs font-mono text-slate-300"
          >
            <option value="">Tất cả bản dịch</option>
            <option value="missing">Chưa dịch đủ EN / ZH</option>
            <option value="translated">Đã dịch đủ EN / ZH</option>
          </select>

          {[["", "TẤT CẢ KIỂU"], ["STOCK_LINES", "STOCK"], ["TEXT", "TEXT"], ["FILE", "FILE"], ["API_CALL", "API"]].map(([v, label]) => (
            <button
              key={v}
              onClick={() => { setModeFilter(v); setPage(1); }}
              className={`text-[11px] font-mono px-2.5 py-1 rounded-md transition-all border cursor-pointer ${
                modeFilter === v
                  ? "bg-indigo-500/15 text-indigo-300 border-indigo-500/30"
                  : "bg-slate-900/60 text-slate-400 border-slate-800 hover:text-slate-200 hover:bg-slate-800"
              }`}
            >
              {label}
            </button>
          ))}

          {products.length > 0 && (
            <div className="flex items-center gap-1.5 ml-auto flex-wrap">
              <button
                type="button"
                onClick={selectUntranslatedOnPage}
                className="inline-flex items-center gap-1 text-[11px] font-mono px-2.5 py-1 rounded-md bg-slate-900/70 text-indigo-300 border border-indigo-500/25 hover:bg-indigo-500/15 transition-colors cursor-pointer"
                title="Chọn tất cả sản phẩm chưa có đủ bản dịch EN/ZH trên trang hiện tại"
              >
                <Sparkles size={11} />
                <span>Chọn chưa dịch</span>
              </button>
              {total > 0 && (
                <button
                  type="button"
                  disabled={selectingAllFiltered}
                  onClick={selectAllFiltered}
                  className="inline-flex items-center gap-1 text-[11px] font-mono px-2.5 py-1 rounded-md bg-slate-900/70 text-slate-300 border border-slate-800 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-40"
                >
                  <CheckSquare size={11} />
                  <span>{selectingAllFiltered ? "Đang chọn..." : `Chọn hết (${total})`}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <BulkActionToolbar
          selectedCount={selectedCount}
          totalFiltered={total}
          selectingAllFiltered={selectingAllFiltered}
          busy={bulkMut.isPending}
          botUsername={botUsername}
          onSelectAllFiltered={selectAllFiltered}
          onClearSelection={() => setSelectedMap({})}
          onQuickAction={(action) => bulkMut.mutate({ ids: selectedIds, action })}
          onOpenTranslate={() => setBulkModal("translate")}
          onOpenSyncApi={() => setBulkModal("sync_api")}
          onOpenEdit={() => setBulkModal("edit")}
          onOpenFlashSale={() => {
            const firstId = selectedIds[0];
            const found = products.find((p) => p.id === firstId) || selectedMap[firstId];
            if (found) setFlashSaleProduct(found);
          }}
          onOpenDelete={() => setBulkModal("delete")}
          onCopyLinks={copySelectedLinks}
          onCopyPriceList={copySelectedPriceList}
          onExportCsv={exportSelectedCsv}
          onExportStock={exportSelectedUnsoldStock}
          onClearUnsoldStock={() => {
            if (confirm(`Xóa toàn bộ các dòng kho chưa bán của ${selectedCount} sản phẩm đang chọn?`)) {
              bulkMut.mutate({ ids: selectedIds, action: "clear_unsold_stock" });
            }
          }}
        />

        {isLoading ? (
          <div className="py-16 text-center text-xs font-mono text-slate-500 animate-pulse">
            ĐANG TẢI SẢN PHẨM...
          </div>
        ) : products.length === 0 ? (
          <EmptyState icon={Package} message="Chưa có sản phẩm nào khớp với điều kiện lọc" />
        ) : (
          <>
            <div className="overflow-x-auto rounded-lg border border-slate-800/80">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="bg-slate-900/60 border-b border-slate-800/80 text-[10px] font-mono text-slate-400 uppercase tracking-wider">
                    <th className="pl-3.5 pr-1 py-2.5 w-9">
                      <button
                        type="button"
                        onClick={togglePageSelect}
                        title={allPageSelected ? "Bỏ chọn trang này" : "Chọn tất cả trang này"}
                        className="text-slate-400 hover:text-indigo-400 transition-colors flex items-center cursor-pointer"
                      >
                        {allPageSelected ? (
                          <CheckSquare size={14} className="text-indigo-400" />
                        ) : somePageSelected ? (
                          <MinusSquare size={14} className="text-indigo-400" />
                        ) : (
                          <Square size={14} />
                        )}
                      </button>
                    </th>
                    <th
                      className="px-3.5 py-2.5 font-medium cursor-pointer select-none hover:text-slate-200 transition-colors"
                      onClick={() => toggleSort("name")}
                    >
                      <span className="flex items-center gap-1">
                        TÊN SẢN PHẨM {sortCol === "name" ? (sortDir === "asc" ? <ChevronUp size={11} className="text-indigo-400" /> : <ChevronDown size={11} className="text-indigo-400" />) : <ChevronDown size={11} className="opacity-30" />}
                      </span>
                    </th>
                    <th className="px-3 py-2.5 font-medium">DANH MỤC</th>
                    <th
                      className="px-3 py-2.5 font-medium cursor-pointer select-none hover:text-slate-200 transition-colors"
                      onClick={() => toggleSort("price")}
                    >
                      <span className="flex items-center gap-1">
                        GIÁ BÁN {sortCol === "price" ? (sortDir === "asc" ? <ChevronUp size={11} className="text-indigo-400" /> : <ChevronDown size={11} className="text-indigo-400" />) : <ChevronDown size={11} className="opacity-30" />}
                      </span>
                    </th>
                    <th className="px-3 py-2.5 font-medium">KIỂU GIAO</th>
                    <th className="px-3 py-2.5 font-medium text-center">TỒN KHO</th>
                    <th className="px-3 py-2.5 font-medium">TRẠNG THÁI</th>
                    <th
                      className="px-3 py-2.5 font-medium cursor-pointer select-none hover:text-slate-200 transition-colors"
                      onClick={() => toggleSort("createdAt")}
                    >
                      <span className="flex items-center gap-1">
                        NGÀY TẠO {sortCol === "createdAt" ? (sortDir === "asc" ? <ChevronUp size={11} className="text-indigo-400" /> : <ChevronDown size={11} className="text-indigo-400" />) : <ChevronDown size={11} className="opacity-30" />}
                      </span>
                    </th>
                    <th className="px-3.5 py-2.5 font-medium text-right">THAO TÁC</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-sans">
                  {products.map((p, idx) => {
                    const isSelected = Boolean(selectedMap[p.id]);
                    return (
                    <tr
                      key={p.id}
                      className={`transition-colors ${
                        isSelected
                          ? "bg-indigo-500/[0.08] hover:bg-indigo-500/[0.12]"
                          : "hover:bg-slate-800/30"
                      } ${!p.isActive ? "opacity-60" : ""}`}
                    >
                      <td className="pl-3.5 pr-1 py-3 w-9">
                        <button
                          type="button"
                          onClick={(e) => toggleRowSelect(p, idx, e.shiftKey)}
                          title="Chọn sản phẩm (giữ Shift để chọn theo dãy)"
                          className="text-slate-400 hover:text-indigo-400 transition-colors flex items-center cursor-pointer"
                        >
                          {isSelected ? (
                            <CheckSquare size={14} className="text-indigo-400" />
                          ) : (
                            <Square size={14} />
                          )}
                        </button>
                      </td>
                      <td className="px-3.5 py-3 max-w-[240px]">
                        <p className="font-medium text-slate-100 truncate text-xs">{p.name}</p>
                        <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                          {p.code && <span className="text-[10px] text-slate-500 font-mono">{p.code}</span>}
                          {(p.translations?.en?.name || p.translations?.en?.description || p.translations?.en?.note) && (
                            <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-sky-950/60 text-sky-300 border border-sky-800/40">EN</span>
                          )}
                          {(p.translations?.zh?.name || p.translations?.zh?.description || p.translations?.zh?.note) && (
                            <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-rose-950/60 text-rose-300 border border-rose-800/40">ZH</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-slate-400 text-xs">
                        {p.category?.name || <span className="text-slate-600">—</span>}
                      </td>
                      <td className="px-3 py-3 font-mono font-semibold text-slate-100 text-xs">
                        {p.price > 0 ? formatCurrency(p.price) : <span className="text-slate-500 font-normal">Liên hệ</span>}
                      </td>
                      <td className="px-3 py-3">
                        <DeliveryBadge mode={p.deliveryMode} />
                      </td>
                      <td className="px-3 py-3 text-center">
                        {p.deliveryMode === "STOCK_LINES" ? (
                          <StockBadge count={p._count?.stockItems ?? 0} onClick={() => openStock(p)} />
                        ) : p.deliveryMode === "API_CALL" ? (
                          apiStockMap[p.id] !== undefined && apiStockMap[p.id] !== null ? (
                            <StockBadge count={apiStockMap[p.id]} onClick={() => refreshApiLiveStocks([p.id])} />
                          ) : (
                            <button
                              type="button"
                              onClick={() => refreshApiLiveStocks([p.id])}
                              title="Bấm để xem tồn kho API live"
                              className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-900 text-amber-300/80 hover:text-amber-200 border border-slate-800 hover:border-amber-500/40 transition-colors cursor-pointer"
                            >
                              Check
                            </button>
                          )
                        ) : (
                          <span className="text-xs font-mono text-slate-600">∞</span>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {!p.isActive ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full border bg-slate-900 text-slate-500 border-slate-800">
                            <span className="w-1 h-1 rounded-full bg-slate-500" />
                            ĐÃ ẨN
                          </span>
                        ) : p.unlisted ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full border bg-amber-950/40 text-amber-400 border-amber-800/40" title="Chỉ bán qua link">
                            <span className="w-1 h-1 rounded-full bg-amber-400" />
                            BÁN RIÊNG
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full border bg-emerald-950/40 text-emerald-400 border-emerald-800/40">
                            <span className="w-1 h-1 rounded-full bg-emerald-400" />
                            ĐANG BÁN
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 font-mono text-[11px] text-slate-400">
                        {formatDate(p.createdAt)}
                      </td>
                      <td className="px-3.5 py-3 text-right">
                        <div className="flex items-center justify-end gap-1">
                          {p.deliveryMode === "STOCK_LINES" && (
                            <button
                              onClick={() => openStock(p)}
                              title="Quản lý kho dòng (Nạp / Xóa kho)"
                              className="p-1.5 rounded border border-transparent hover:border-slate-700 text-slate-500 hover:text-emerald-400 hover:bg-slate-800/60 transition-all cursor-pointer"
                            >
                              <Package size={13} />
                            </button>
                          )}
                          <button
                            onClick={() => toggleMut.mutate(p.id)}
                            disabled={toggleMut.isPending}
                            title={p.isActive ? "Ẩn khỏi bot" : "Hiện trên bot"}
                            className={`p-1.5 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer ${
                              p.isActive ? "text-emerald-400 hover:text-slate-400 hover:bg-slate-800/60" : "text-slate-500 hover:text-emerald-400 hover:bg-slate-800/60"
                            }`}
                          >
                            {p.isActive ? <Eye size={13} /> : <EyeOff size={13} />}
                          </button>
                          <button
                            onClick={() => unlistMut.mutate(p.id)}
                            disabled={unlistMut.isPending || !p.isActive}
                            title={!p.isActive ? "Bật sản phẩm trước" : p.unlisted ? "Hiện công khai" : "Chỉ bán qua link"}
                            className={`p-1.5 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer ${
                              !p.isActive ? "text-slate-700 cursor-not-allowed" : p.unlisted ? "text-amber-400 hover:text-slate-400 hover:bg-slate-800/60" : "text-slate-500 hover:text-amber-400 hover:bg-slate-800/60"
                            }`}
                          >
                            {p.unlisted ? <Link2Off size={13} /> : <Link2 size={13} />}
                          </button>
                          {botUsername && (
                            <button
                              onClick={() => copyItem(`https://t.me/${botUsername}?start=product_${p.id}`, `link-${p.id}`)}
                              title="Copy link mua trực tiếp trên Telegram"
                              className="p-1.5 rounded border border-transparent hover:border-slate-700 text-slate-500 hover:text-amber-400 hover:bg-slate-800/60 transition-all cursor-pointer"
                            >
                              {copied === `link-${p.id}` ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                            </button>
                          )}
                          <button
                            onClick={() => setFlashSaleProduct(p)}
                            title="Tạo nhanh Flash Sale cho sản phẩm này"
                            className="p-1.5 rounded border border-transparent hover:border-slate-700 text-slate-500 hover:text-amber-300 hover:bg-slate-800/60 transition-all cursor-pointer"
                          >
                            <Zap size={13} />
                          </button>
                          <button
                            onClick={() => bulkMut.mutate({ ids: [p.id], action: "notify_restock" })}
                            disabled={bulkMut.isPending}
                            title="Bắn thông báo Lên hàng Telegram cho sản phẩm này"
                            className="p-1.5 rounded border border-transparent hover:border-slate-700 text-slate-500 hover:text-sky-300 hover:bg-slate-800/60 transition-all cursor-pointer"
                          >
                            <Bell size={13} />
                          </button>
                          <button
                            onClick={() => quickTranslateRow(p)}
                            disabled={quickTranslatingId === p.id || bulkMut.isPending}
                            title={hasFullTranslations(p) ? "Dịch lại EN / ZH" : "Tự dịch nhanh EN / ZH"}
                            className={`p-1.5 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer ${
                              quickTranslatingId === p.id
                                ? "text-indigo-300 animate-pulse"
                                : hasFullTranslations(p)
                                  ? "text-sky-400/80 hover:text-sky-300 hover:bg-slate-800/60"
                                  : "text-slate-500 hover:text-indigo-400 hover:bg-slate-800/60"
                            }`}
                          >
                            <Sparkles size={13} />
                          </button>
                          <button
                            onClick={() => bulkMut.mutate({ ids: [p.id], action: "duplicate" })}
                            disabled={bulkMut.isPending}
                            title="Nhân bản nhanh sản phẩm này"
                            className="p-1.5 text-slate-500 hover:text-indigo-300 hover:bg-slate-800/60 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer"
                          >
                            <CopyPlus size={13} />
                          </button>
                          <button
                            onClick={() => openEdit(p)}
                            title="Sửa sản phẩm"
                            className="p-1.5 text-slate-400 hover:text-indigo-400 hover:bg-slate-800/60 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer"
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            onClick={() => { if (confirm(`Ẩn sản phẩm "${p.name}"? (Muốn xóa vĩnh viễn hãy tick chọn rồi bấm Xóa / Dọn)`)) delMut.mutate(p.id); }}
                            title="Ẩn sản phẩm"
                            className="p-1.5 text-slate-400 hover:text-rose-400 hover:bg-slate-800/60 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <Pagination
              page={page}
              totalPages={totalPages}
              total={total}
              pageSize={pageSize}
              onPage={setPage}
              onPageSize={(s) => { setPageSize(s); setPage(1); }}
            />
          </>
        )}
      </div>

      {/* ── Create / Edit modal ────────────────────────────── */}
      {modal && createPortal(
        <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 backdrop-blur-sm animate-fade-in">
          <div className="bento-card border-slate-800 w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl animate-modal-in">
            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between flex-shrink-0">
              <div>
                <span className="eyebrow text-slate-400 block mb-0.5">PRODUCT CONFIGURATION</span>
                <h2 className="font-bold text-slate-100 tracking-tight text-sm">
                  {modal.product ? "Sửa sản phẩm" : "Thêm sản phẩm mới"}
                </h2>
              </div>
              <button
                onClick={() => setModal(null)}
                className="text-slate-400 hover:text-slate-200 p-1 rounded hover:bg-slate-800/60 transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="overflow-y-auto flex-1 p-5 space-y-4 text-xs font-mono">
              {/* Section: Thông tin cơ bản */}
              <div>
                <span className="eyebrow text-slate-400 block mb-2">THÔNG TIN CƠ BẢN</span>
                <div className="space-y-2.5">
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">
                      Tên sản phẩm <span className="text-rose-400">*</span>
                    </label>
                    <input
                      value={form.name}
                      onChange={f("name")}
                      placeholder="VD: ChatGPT Plus 1 Tháng"
                      className="w-full dev-input px-3 py-2 text-xs font-sans"
                    />
                  </div>
                  <div className="grid grid-cols-[80px_1fr] gap-2.5">
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Emoji</label>
                      <input
                        value={form.icon}
                        onChange={f("icon")}
                        maxLength={8}
                        className="w-full dev-input px-3 py-2 text-xs text-center font-mono"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Custom Emoji ID</label>
                      <input
                        value={form.iconEmojiId}
                        onChange={f("iconEmojiId")}
                        inputMode="numeric"
                        placeholder="Để trống = tự lấy icon của danh mục"
                        className="w-full dev-input px-3 py-2 text-xs font-mono"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Lưu ý cho khách</label>
                    <input
                      value={form.note}
                      onChange={f("note")}
                      placeholder="VD: Bảo hành 1 đổi 1 trong 24h"
                      className="w-full dev-input px-3 py-2 text-xs font-sans"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Danh mục</label>
                    <select
                      value={form.categoryId}
                      onChange={f("categoryId")}
                      className="w-full dev-input px-3 py-2 text-xs font-sans"
                    >
                      <option value="">— Không có —</option>
                      {categories.map((c) => <option key={c.id} value={c.id}>{c.icon} {c.name}</option>)}
                    </select>
                  </div>
                </div>
              </div>

              <div className="border-t border-slate-800/60" />

              {/* Section: Giá & số lượng */}
              <div>
                <span className="eyebrow text-slate-400 block mb-2">GIÁ & SỐ LƯỢNG MUA</span>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">
                      Giá bán (VND) <span className="text-rose-400">*</span>
                    </label>
                    <input
                      type="number"
                      value={form.price}
                      onChange={f("price")}
                      placeholder="35000"
                      className="w-full dev-input px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Giá vốn (VND)</label>
                    <input
                      type="number"
                      value={form.costPrice}
                      onChange={f("costPrice")}
                      placeholder="Tùy chọn"
                      className="w-full dev-input px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">SL tối thiểu</label>
                    <input
                      type="number"
                      min="1"
                      value={form.minQty}
                      onChange={f("minQty")}
                      className="w-full dev-input px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">SL tối đa</label>
                    <input
                      type="number"
                      min="1"
                      value={form.maxQty}
                      onChange={f("maxQty")}
                      placeholder="Vô hạn"
                      className="w-full dev-input px-3 py-2 text-xs font-mono"
                    />
                  </div>
                </div>
              </div>

              <div className="border-t border-slate-800/60" />

              {/* Section: Giao hàng */}
              <div>
                <span className="eyebrow text-slate-400 block mb-2">CƠ CHẾ PHÁT HÀNG</span>
                <div className="space-y-2.5">
                  <div>
                    <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Kiểu giao hàng</label>
                    <select
                      value={form.deliveryMode}
                      onChange={f("deliveryMode")}
                      className="w-full dev-input px-3 py-2 text-xs font-mono"
                    >
                      <option value="TEXT">TEXT — Nội dung cố định</option>
                      <option value="STOCK_LINES">STOCK_LINES — Tài khoản/mã từ kho</option>
                      <option value="FILE">FILE — File đính kèm</option>
                      <option value="API_CALL">API_CALL — Gọi API nhà cung cấp</option>
                    </select>
                  </div>
                  {form.deliveryMode === "TEXT" && (
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Nội dung gửi</label>
                      <textarea
                        value={form.payload}
                        onChange={f("payload")}
                        rows={3}
                        placeholder="Nội dung sẽ gửi cho khách sau khi mua..."
                        className="w-full dev-input px-3 py-2 text-xs font-sans resize-none"
                      />
                    </div>
                  )}
                  {form.deliveryMode === "FILE" && (
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1 uppercase tracking-wider">Đường dẫn file</label>
                      <input
                        value={form.payload}
                        onChange={f("payload")}
                        placeholder="/path/to/file.pdf"
                        className="w-full dev-input px-3 py-2 text-xs font-mono"
                      />
                    </div>
                  )}
                  {form.deliveryMode === "STOCK_LINES" && (
                    <p className="text-[11px] text-slate-400 bg-slate-900/60 border border-slate-800 rounded-lg px-3 py-2 font-mono">
                      Stock được quản lý trong mục <span className="text-emerald-400 font-semibold">Tồn kho</span> của sản phẩm này.
                    </p>
                  )}
                  {form.deliveryMode === "API_CALL" && (
                    <p className="text-[11px] text-slate-400 bg-slate-900/60 border border-slate-800 rounded-lg px-3 py-2 font-mono">
                      Cấu hình API được kết nối qua mục <span className="text-amber-400 font-semibold">Kết nối API</span>.
                    </p>
                  )}
                </div>
              </div>

              <div className="border-t border-slate-800/60" />

              {/* Mô tả & Lưu ý đa ngôn ngữ (VI / EN / ZH) */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="eyebrow text-slate-400">NỘI DUNG ĐA NGÔN NGỮ (VI / EN / ZH)</span>
                  <button
                    type="button"
                    disabled={translateMut.isPending || (!form.name?.trim() && !form.description?.trim() && !form.note?.trim())}
                    onClick={() => translateMut.mutate({ name: form.name, description: form.description, note: form.note })}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-mono bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 hover:bg-indigo-500/25 disabled:opacity-40 transition-colors cursor-pointer"
                  >
                    <Sparkles size={11} />
                    <span>{translateMut.isPending ? "Đang dịch..." : "Tự dịch Anh / Trung"}</span>
                  </button>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {LANG_TABS.map((tab) => {
                    const hasContent = tab.id === "vi"
                      ? Boolean(form.description?.trim() || form.note?.trim())
                      : Boolean(
                          form.translations?.[tab.id]?.name?.trim() ||
                          form.translations?.[tab.id]?.description?.trim() ||
                          form.translations?.[tab.id]?.note?.trim()
                        );
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setDescLang(tab.id)}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-mono border transition-colors cursor-pointer ${
                          descLang === tab.id
                            ? "bg-indigo-600/25 text-indigo-200 border-indigo-500/50"
                            : "bg-slate-900/60 text-slate-400 border-slate-800 hover:text-slate-200"
                        }`}
                      >
                        <span>{tab.label}</span>
                        {hasContent && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
                      </button>
                    );
                  })}
                </div>

                {translateMut.isError && (
                  <p className="text-[11px] font-mono text-rose-400">
                    {translateMut.error?.response?.data?.error || translateMut.error?.message || "Không thể dịch tự động"}
                  </p>
                )}
                {translateMut.isSuccess && (
                  <p className="text-[11px] font-mono text-emerald-400">
                    Đã tự dịch sang EN / ZH. Bấm tab từng ngôn ngữ để kiểm tra lại rồi Lưu.
                  </p>
                )}

                {descLang === "vi" ? (
                  <>
                    <div>
                      <span className="eyebrow text-slate-400 block mb-1">MÔ TẢ CHI TIẾT (TIẾNG VIỆT)</span>
                      <textarea
                        value={form.description}
                        onChange={f("description")}
                        rows={3}
                        placeholder="Mô tả chi tiết sản phẩm..."
                        className="w-full dev-input px-3 py-2 text-xs font-sans resize-y"
                      />
                    </div>
                    <div>
                      <span className="eyebrow text-slate-400 block mb-1">LƯU Ý / BẢO HÀNH (TIẾNG VIỆT)</span>
                      <textarea
                        value={form.note}
                        onChange={f("note")}
                        rows={2}
                        placeholder="Lưu ý bảo hành, điều kiện sử dụng..."
                        className="w-full dev-input px-3 py-2 text-xs font-sans resize-y"
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <span className="eyebrow text-slate-400 block mb-1">
                        TÊN SẢN PHẨM ({descLang.toUpperCase()} — ĐỂ TRỐNG DÙNG TÊN GỐC)
                      </span>
                      <input
                        value={form.translations?.[descLang]?.name || ""}
                        onChange={fTrans(descLang, "name")}
                        placeholder={form.name || "Product name..."}
                        className="w-full dev-input px-3 py-2 text-xs font-sans"
                      />
                    </div>
                    <div>
                      <span className="eyebrow text-slate-400 block mb-1">MÔ TẢ CHI TIẾT ({descLang.toUpperCase()})</span>
                      <textarea
                        value={form.translations?.[descLang]?.description || ""}
                        onChange={fTrans(descLang, "description")}
                        rows={3}
                        placeholder={descLang === "en" ? "Product description in English..." : "商品详情描述（中文）..."}
                        className="w-full dev-input px-3 py-2 text-xs font-sans resize-y"
                      />
                    </div>
                    <div>
                      <span className="eyebrow text-slate-400 block mb-1">LƯU Ý / BẢO HÀNH ({descLang.toUpperCase()})</span>
                      <textarea
                        value={form.translations?.[descLang]?.note || ""}
                        onChange={fTrans(descLang, "note")}
                        rows={2}
                        placeholder={descLang === "en" ? "Warranty / usage notes in English..." : "质保 / 使用说明（中文）..."}
                        className="w-full dev-input px-3 py-2 text-xs font-sans resize-y"
                      />
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="px-5 py-3 border-t border-slate-800/80 flex gap-2 flex-shrink-0">
              {saveMut.isError && (
                <span className="w-full text-xs font-mono text-rose-400">
                  {saveMut.error?.response?.data?.error || saveMut.error?.message}
                </span>
              )}
              <button
                onClick={() => setModal(null)}
                className="flex-1 py-1.5 rounded-lg text-xs font-mono text-slate-400 border border-slate-800 hover:text-white transition-colors cursor-pointer"
              >
                HỦY
              </button>
              <button
                onClick={() => saveMut.mutate(form)}
                disabled={!form.name || form.price === "" || form.price == null || Number(form.price) < 0 || saveMut.isPending}
                className="flex-1 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-mono font-medium disabled:opacity-50 transition-all cursor-pointer shadow-sm"
              >
                {saveMut.isPending ? "ĐANG LƯU..." : modal.product ? "LƯU THAY ĐỔI" : "TẠO SẢN PHẨM"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ── Stock modal ────────────────────────────────────── */}
      {stockProduct && createPortal(
        <div className="fixed inset-0 bg-black/80 z-[9999] flex items-center justify-center p-4 backdrop-blur-sm animate-fade-in">
          <div className="bento-card border-slate-800 w-full max-w-2xl max-h-[85vh] flex flex-col shadow-2xl animate-modal-in">
            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-start justify-between flex-shrink-0">
              <div>
                <span className="eyebrow text-slate-400 block mb-0.5">INVENTORY // STOCK REPOSITORY</span>
                <h2 className="font-bold text-slate-100 text-sm tracking-tight">{stockProduct.name}</h2>
                <p className="text-[11px] font-mono text-slate-500 mt-0.5">
                  <span className="text-emerald-400 font-semibold">{stockUnsoldCount} CHƯA BÁN</span> ·{" "}
                  <span className="text-slate-400">{stockSoldCount} ĐÃ BÁN</span>
                </p>
              </div>
              <button
                onClick={() => setStockProduct(null)}
                className="text-slate-400 hover:text-slate-200 p-1 rounded hover:bg-slate-800/60 transition-colors cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>

            {/* Bulk add */}
            <div className="px-5 py-3.5 border-b border-slate-800/80 bg-slate-900/40 flex-shrink-0 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-mono uppercase text-slate-400 tracking-wider">
                  Nhập stock mới — mỗi dòng 1 tài khoản/mã
                </span>
                {stockLineCount > 0 && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-300 border border-indigo-500/25">
                    {stockLineCount} DÒNG
                  </span>
                )}
              </div>
              <textarea
                value={stockLines}
                onChange={(e) => setStockLines(e.target.value)}
                rows={3}
                placeholder={"user1:pass1\nuser2:pass2\nuser3:pass3"}
                className="w-full dev-input px-3 py-2 text-xs font-mono resize-none"
              />
              <div className="flex items-center gap-2 pt-1">
                <button
                  onClick={() => bulkAddMut.mutate()}
                  disabled={!stockLines.trim() || bulkAddMut.isPending}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-mono font-medium disabled:opacity-50 transition-all cursor-pointer shadow-sm"
                >
                  <Plus size={12} />
                  <span>{bulkAddMut.isPending ? "ĐANG THÊM..." : `THÊM ${stockLineCount} DÒNG`}</span>
                </button>
                {bulkAddMut.isSuccess && bulkAddMut.data && (
                  <span className="text-xs font-mono text-emerald-400 flex items-center gap-1">
                    <Check size={12} /> Đã thêm {bulkAddMut.data.created} mục
                  </span>
                )}
                <button
                  onClick={() => { if (confirm(`Xóa toàn bộ ${stockUnsoldCount} mục chưa bán?`)) clearStockMut.mutate(); }}
                  disabled={clearStockMut.isPending || stockUnsoldCount === 0}
                  className="ml-auto text-xs font-mono text-rose-400 hover:text-rose-300 disabled:opacity-30 transition-colors cursor-pointer"
                >
                  {clearStockMut.isPending ? "ĐANG XÓA..." : "XÓA TẤT CẢ CHƯA BÁN"}
                </button>
              </div>
            </div>

            {/* Tabs */}
            <div className="flex items-center gap-1 px-5 py-2 border-b border-slate-800/80 flex-shrink-0">
              <button
                onClick={() => { setShowSold(false); setStockPage(1); }}
                className={`px-2.5 py-1 text-xs font-mono rounded-md transition-all cursor-pointer ${
                  !showSold
                    ? "bg-slate-800 text-emerald-400 border border-slate-700 font-semibold"
                    : "text-slate-500 hover:text-slate-300"
                }`}
              >
                CHƯA BÁN ({stockUnsoldCount})
              </button>
              <button
                onClick={() => { setShowSold(true); setStockPage(1); }}
                className={`px-2.5 py-1 text-xs font-mono rounded-md transition-all cursor-pointer ${
                  showSold
                    ? "bg-slate-800 text-slate-200 border border-slate-700 font-semibold"
                    : "text-slate-500 hover:text-slate-300"
                }`}
              >
                ĐÃ BÁN ({stockSoldCount})
              </button>
            </div>

            {/* Items list */}
            <div className="overflow-y-auto flex-1 py-2 px-4 space-y-1">
              {stockLoading ? (
                <p className="text-center py-10 text-xs font-mono text-slate-500 animate-pulse">ĐANG TẢI DỮ LIỆU KHO...</p>
              ) : stockItems.length === 0 ? (
                <p className="text-center py-10 text-xs font-mono text-slate-600">
                  {showSold ? "Chưa có mục nào đã bán" : "Kho trống — nhập stock ở trên"}
                </p>
              ) : (
                stockItems.map((item, idx) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-2.5 py-1.5 px-2.5 rounded-lg hover:bg-slate-800/40 group transition-colors border border-transparent hover:border-slate-800"
                  >
                    <span className="text-[10px] text-slate-600 w-6 text-right flex-shrink-0 font-mono">
                      {(stockPage - 1) * 50 + idx + 1}
                    </span>
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${item.isSold ? "bg-slate-600" : "bg-emerald-400"}`} />
                    <span className="font-mono text-xs text-slate-300 flex-1 truncate">{item.content}</span>
                    {item.isSold && item.soldAt && (
                      <span className="text-[10px] font-mono text-slate-500 flex-shrink-0">
                        {new Date(item.soldAt).toLocaleDateString("vi-VN")}
                      </span>
                    )}
                    <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 flex-shrink-0 transition-opacity">
                      <button
                        onClick={() => copyItem(item.content, item.id)}
                        title="Sao chép"
                        className="p-1 text-slate-500 hover:text-slate-200 transition-colors cursor-pointer"
                      >
                        {copied === item.id ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
                      </button>
                      {!item.isSold && (
                        <button
                          onClick={() => delStockMut.mutate(item.id)}
                          disabled={delStockMut.isPending}
                          title="Xóa"
                          className="p-1 text-slate-500 hover:text-rose-400 transition-colors cursor-pointer"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Pagination */}
            {stockTotalPages > 1 && (
              <div className="px-5 py-2.5 border-t border-slate-800/80 flex items-center justify-between text-xs font-mono text-slate-500 flex-shrink-0">
                <span>{stockTotal} MỤC · TRANG {stockPage}/{stockTotalPages}</span>
                <div className="flex gap-1">
                  <button
                    disabled={stockPage === 1}
                    onClick={() => setStockPage((p) => p - 1)}
                    className="w-6 h-6 flex items-center justify-center border border-slate-800 rounded hover:bg-slate-800 text-slate-400 hover:text-white disabled:opacity-30 cursor-pointer"
                  >
                    ‹
                  </button>
                  <button
                    disabled={stockPage === stockTotalPages}
                    onClick={() => setStockPage((p) => p + 1)}
                    className="w-6 h-6 flex items-center justify-center border border-slate-800 rounded hover:bg-slate-800 text-slate-400 hover:text-white disabled:opacity-30 cursor-pointer"
                  >
                    ›
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* ── Bulk Modals & Toasts ───────────────────────────── */}
      <BulkTranslateModal
        open={bulkModal === "translate"}
        count={selectedCount}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={({ mode, targets }) =>
          bulkMut.mutate({ ids: selectedIds, action: "translate", mode, targets })
        }
      />

      <BulkEditModal
        open={bulkModal === "edit"}
        count={selectedCount}
        categories={categories}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={(patch) =>
          bulkMut.mutate({ ids: selectedIds, action: "edit", patch })
        }
      />

      <BulkCreateModal
        open={bulkModal === "create"}
        categories={categories}
        busy={bulkCreateMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={(payload) => bulkCreateMut.mutate(payload)}
      />

      <BulkDeleteModal
        open={bulkModal === "delete"}
        count={selectedCount}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={(deleteMode) =>
          bulkMut.mutate({ ids: selectedIds, action: "delete", deleteMode })
        }
      />

      <BulkSyncApiModal
        open={bulkModal === "sync_api"}
        count={selectedCount}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={(options) =>
          bulkMut.mutate({ ids: selectedIds, action: "sync_api", options })
        }
      />

      <QuickFlashSaleModal
        product={flashSaleProduct}
        busy={flashSaleMut.isPending}
        onClose={() => setFlashSaleProduct(null)}
        onConfirm={(payload) => flashSaleMut.mutate(payload)}
      />

      <ToastContainer toasts={toast.toasts} onRemove={toast.removeToast} />
    </div>
  );
}
