import { useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus, FolderOpen, Pencil, Trash2, Eye, EyeOff, Sparkles,
  CheckSquare, Square, MinusSquare, Layers, ChevronUp, ChevronDown,
  CopyPlus, BarChart3, ArrowDownAZ
} from "lucide-react";
import { api } from "../api/endpoints";
import EmptyState from "../components/EmptyState";
import Modal from "../components/Modal";
import SearchBar from "../components/SearchBar";
import TabFilter from "../components/TabFilter";
import { ToastContainer, useToast } from "../components/Toast";
import { useDebouncedValue } from "../utils/useDebouncedValue";
import {
  CategoryBulkToolbar,
  BulkTranslateCategoriesModal,
  BulkEditCategoriesModal,
  BulkCreateCategoriesModal,
  BulkMoveProductsModal,
  BulkDeleteCategoriesModal,
} from "./CategoryBulkTools";

const normalizeCatTranslations = (raw) => ({
  en: { name: raw?.en?.name || "", description: raw?.en?.description || "" },
  zh: { name: raw?.zh?.name || "", description: raw?.zh?.description || "" },
});

const EMPTY_FORM = {
  name: "",
  icon: "📁",
  iconEmojiId: "",
  description: "",
  order: "",
  isActive: true,
  translations: normalizeCatTranslations(),
};

const LANG_TABS = [
  { id: "vi", label: "🇻🇳 Tiếng Việt" },
  { id: "en", label: "🇬🇧 English" },
  { id: "zh", label: "🇨🇳 中文" },
];

const STATUS_TABS = [
  { value: "all", label: "Tất cả" },
  { value: "active", label: "Đang hiển thị" },
  { value: "inactive", label: "Đang ẩn" },
  { value: "empty", label: "Trống SP bán (0)" },
];

export default function Categories() {
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [descLang, setDescLang] = useState("vi");
  const [statusTab, setStatusTab] = useState("all");
  const [translationFilter, setTranslationFilter] = useState("");
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 250);

  const [selectedMap, setSelectedMap] = useState({});
  const [bulkModal, setBulkModal] = useState(null); // null | "translate" | "edit" | "create" | "move" | "delete"
  const [quickTranslatingId, setQuickTranslatingId] = useState(null);
  const lastClickedIdxRef = useRef(null);

  const qc = useQueryClient();
  const toast = useToast();

  const { data, isLoading } = useQuery({ queryKey: ["categories"], queryFn: api.categories });
  const categories = useMemo(() => data?.categories || data || [], [data]);

  function hasFullTranslations(c) {
    const enOk = Boolean(c.translations?.en?.name || c.translations?.en?.description);
    const zhOk = Boolean(c.translations?.zh?.name || c.translations?.zh?.description);
    return enOk && zhOk;
  }

  const filteredCategories = useMemo(() => {
    const q = debouncedSearch.trim().toLowerCase();
    return categories.filter((c) => {
      if (statusTab === "active" && !c.isActive) return false;
      if (statusTab === "inactive" && c.isActive) return false;
      if (statusTab === "empty" && (c.activeProductsCount ?? c._count?.products ?? 0) > 0) return false;
      if (translationFilter === "missing" && hasFullTranslations(c)) return false;
      if (translationFilter === "translated" && !hasFullTranslations(c)) return false;
      if (q) {
        const hay = `${c.name || ""} ${c.description || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [categories, statusTab, translationFilter, debouncedSearch]);

  const saveMut = useMutation({
    mutationFn: (d) => (modal?.cat ? api.updateCategory(modal.cat.id, d) : api.createCategory(d)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["categories"] });
      setModal(null);
      toast.success(modal?.cat ? "✓ Đã cập nhật danh mục" : "✓ Đã tạo danh mục mới");
    },
    onError: (e) => toast.error(`❌ ${e?.response?.data?.error || e.message}`),
  });

  const delMut = useMutation({
    mutationFn: (id) => api.deleteCategory(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["categories"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      toast.success("✓ Đã xóa danh mục (sản phẩm bên trong được giữ an toàn)");
    },
    onError: (e) => toast.error(`❌ ${e?.response?.data?.error || e.message}`),
  });

  const toggleMut = useMutation({
    mutationFn: ({ id, isActive }) => api.updateCategory(id, { isActive }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["categories"] }),
  });

  const translateFormMut = useMutation({
    mutationFn: (payload) => api.translateCategory(payload),
    onSuccess: (res) => {
      const tr = res?.translations || {};
      setForm((prev) => ({
        ...prev,
        translations: {
          en: {
            name: tr.en?.name ?? prev.translations?.en?.name ?? "",
            description: tr.en?.description ?? prev.translations?.en?.description ?? "",
          },
          zh: {
            name: tr.zh?.name ?? prev.translations?.zh?.name ?? "",
            description: tr.zh?.description ?? prev.translations?.zh?.description ?? "",
          },
        },
      }));
      toast.success("✓ Đã tự dịch tên & mô tả danh mục sang EN / ZH");
    },
    onError: (e) => toast.error(`❌ Dịch thất bại: ${e?.response?.data?.error || e.message}`),
  });

  const bulkMut = useMutation({
    mutationFn: (payload) => api.bulkCategories(payload),
    onSuccess: (res, vars) => {
      qc.invalidateQueries({ queryKey: ["categories"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      const act = vars?.action;
      if (act === "translate") {
        if (vars.mode === "clear") {
          toast.success(`✓ Đã xóa bản dịch của ${res?.cleared ?? 0} danh mục`);
        } else {
          const parts = [`Đã dịch ${res?.translated ?? 0} danh mục`];
          if (res?.skipped) parts.push(`bỏ qua ${res.skipped} nhóm đã đủ`);
          toast.success(`✓ ${parts.join(" · ")}`);
        }
        setBulkModal(null);
      } else if (act === "translate_products") {
        toast.success(`✓ Đã tự dịch EN/ZH cho ${res?.translated ?? 0} sản phẩm bên trong (bỏ qua ${res?.skipped ?? 0} SP đã đủ)`);
      } else if (act === "edit") {
        toast.success(`✓ Đã cập nhật ${res?.affected ?? 0} danh mục`);
        setBulkModal(null);
      } else if (act === "move_products") {
        toast.success(`✓ Đã chuyển ${res?.movedProducts ?? 0} sản phẩm từ ${res?.affectedCategories ?? 0} danh mục`);
        setSelectedMap({});
        setBulkModal(null);
      } else if (act === "delete") {
        const parts = [];
        if (res?.deleted) parts.push(`xóa ${res.deleted} nhóm`);
        if (res?.hidden) parts.push(`tạm ẩn ${res.hidden} nhóm còn SP`);
        toast.success(`✓ Đã xử lý: ${parts.join(", ") || "hoàn tất"}`);
        setSelectedMap({});
        setBulkModal(null);
      } else if (act === "reorder") {
        toast.success("✓ Đã cập nhật thứ tự hiển thị danh mục");
      } else if (act === "duplicate") {
        toast.success(`✓ Đã nhân bản ${res?.affected ?? 0} danh mục (ở trạng thái Đang ẩn)`);
      } else if (act === "activate") {
        toast.success(`✓ Đã bật hiển thị ${res?.affected ?? 0} danh mục`);
      } else if (act === "deactivate") {
        toast.success(`✓ Đã tạm ẩn ${res?.affected ?? 0} danh mục`);
      } else if (act === "activate_products") {
        toast.success(`✓ Đã mở bán ${res?.affected ?? 0} sản phẩm bên trong`);
      } else if (act === "deactivate_products") {
        toast.success(`✓ Đã tạm ẩn ${res?.affected ?? 0} sản phẩm bên trong`);
      } else if (act === "hide_empty") {
        toast.success(`✓ Đã tạm ẩn ${res?.affected ?? 0} danh mục không có SP đang bán`);
      }
    },
    onError: (e) => toast.error(`❌ ${e?.response?.data?.error || e.message || "Thao tác thất bại"}`),
  });

  const bulkCreateMut = useMutation({
    mutationFn: (payload) => api.bulkCreateCategories(payload),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["categories"] });
      setBulkModal(null);
      const parts = [`Tạo ${res?.created ?? 0} danh mục`];
      if (res?.translated) parts.push(`tự dịch ${res.translated} nhóm`);
      if (res?.skippedDuplicate) parts.push(`bỏ qua ${res.skippedDuplicate} tên trùng`);
      toast.success(`✓ ${parts.join(" · ")}`);
    },
    onError: (e) => toast.error(`❌ ${e?.response?.data?.error || e.message}`),
  });

  const selectedIds = Object.keys(selectedMap);
  const selectedCount = selectedIds.length;
  const viewSelectedCount = filteredCategories.filter((c) => Boolean(selectedMap[c.id])).length;
  const allViewSelected = filteredCategories.length > 0 && viewSelectedCount === filteredCategories.length;
  const someViewSelected = viewSelectedCount > 0 && !allViewSelected;

  function summarizeCat(c) {
    return {
      id: c.id,
      icon: c.icon || "📁",
      name: c.name || "",
      description: c.description || "",
      order: c.order ?? 0,
      isActive: Boolean(c.isActive),
      activeProductsCount: c.activeProductsCount ?? 0,
      totalProductsCount: c._count?.products ?? 0,
    };
  }

  function toggleRowSelect(cat, idx, shiftKey = false) {
    setSelectedMap((prev) => {
      const next = { ...prev };
      const willSelect = !next[cat.id];
      if (shiftKey && lastClickedIdxRef.current !== null && filteredCategories.length > 0) {
        const start = Math.max(0, Math.min(lastClickedIdxRef.current, idx));
        const end = Math.min(filteredCategories.length - 1, Math.max(lastClickedIdxRef.current, idx));
        for (let i = start; i <= end; i++) {
          const item = filteredCategories[i];
          if (!item) continue;
          if (willSelect) next[item.id] = summarizeCat(item);
          else delete next[item.id];
        }
      } else if (willSelect) {
        next[cat.id] = summarizeCat(cat);
      } else {
        delete next[cat.id];
      }
      lastClickedIdxRef.current = idx;
      return next;
    });
  }

  function toggleViewSelect() {
    setSelectedMap((prev) => {
      const next = { ...prev };
      if (allViewSelected) {
        for (const c of filteredCategories) delete next[c.id];
      } else {
        for (const c of filteredCategories) next[c.id] = summarizeCat(c);
      }
      return next;
    });
  }

  function selectUntranslated() {
    const missing = filteredCategories.filter((c) => !hasFullTranslations(c));
    if (missing.length === 0) {
      toast.success("✓ Tất cả danh mục đang hiển thị đã có đủ bản dịch EN & ZH");
      return;
    }
    const next = { ...selectedMap };
    for (const c of missing) next[c.id] = summarizeCat(c);
    setSelectedMap(next);
    toast.success(`✓ Đã chọn ${missing.length} danh mục chưa dịch đủ EN/ZH`);
  }

  function selectEmptyCategories() {
    const empty = filteredCategories.filter((c) => (c.activeProductsCount ?? c._count?.products ?? 0) === 0);
    if (empty.length === 0) {
      toast.success("Không có danh mục nào đang trống sản phẩm bán");
      return;
    }
    const next = {};
    for (const c of empty) next[c.id] = summarizeCat(c);
    setSelectedMap(next);
    toast.success(`✓ Đã chọn ${empty.length} danh mục không có sản phẩm đang bán`);
  }

  function moveSingleRow(catId, direction) {
    const idx = categories.findIndex((c) => c.id === catId);
    const swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= categories.length) return;
    const orderedIds = categories.map((c) => c.id);
    [orderedIds[idx], orderedIds[swapIdx]] = [orderedIds[swapIdx], orderedIds[idx]];
    bulkMut.mutate({ action: "reorder", reorderMode: "explicit", orderedIds });
  }

  async function quickTranslateRow(cat) {
    setQuickTranslatingId(cat.id);
    try {
      const res = await api.bulkCategories({
        ids: [cat.id],
        action: "translate",
        mode: hasFullTranslations(cat) ? "overwrite" : "missing",
        targets: ["en", "zh"],
      });
      qc.invalidateQueries({ queryKey: ["categories"] });
      toast.success(res?.translated ? `✓ Đã dịch EN/ZH cho "${cat.name}"` : `✓ "${cat.name}" đã có đủ bản dịch`);
    } catch (e) {
      toast.error(`❌ Dịch thất bại: ${e?.response?.data?.error || e.message}`);
    } finally {
      setQuickTranslatingId(null);
    }
  }

  function exportSelectedCsv() {
    if (selectedIds.length === 0) return;
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = ["ID", "Vị trí", "Icon", "Tên danh mục", "Mô tả", "SP đang bán", "Tổng SP", "Trạng thái"];
    const lines = [headers.map(esc).join(",")];
    for (const id of selectedIds) {
      const c = categories.find((x) => x.id === id) || selectedMap[id] || { id };
      lines.push([
        c.id,
        c.order ?? 0,
        c.icon || "📁",
        c.name || "",
        c.description || "",
        c.activeProductsCount ?? 0,
        c._count?.products ?? c.totalProductsCount ?? 0,
        c.isActive ? "Đang hiển thị" : "Đang ẩn",
      ].map(esc).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `categories-export-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`✓ Đã xuất CSV (${selectedIds.length} danh mục)`);
  }

  function openCreate() {
    setDescLang("vi");
    translateFormMut.reset();
    setForm({
      ...EMPTY_FORM,
      order: String((categories.reduce((m, c) => Math.max(m, Number(c.order) || 0), 0) || 0) + 1),
      translations: normalizeCatTranslations(),
    });
    setModal({ cat: null });
  }

  function openEdit(c) {
    setDescLang("vi");
    translateFormMut.reset();
    setForm({
      name: c.name,
      icon: c.icon || "📁",
      iconEmojiId: c.iconEmojiId || "",
      description: c.description || "",
      order: c.order ?? 0,
      isActive: c.isActive !== false,
      translations: normalizeCatTranslations(c.translations),
    });
    setModal({ cat: c });
  }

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

  const activeTotal = categories.filter((c) => c.isActive).length;
  const hiddenTotal = categories.length - activeTotal;

  return (
    <div className="space-y-4 pb-10">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-1">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="eyebrow text-slate-400">CATALOG // CATEGORIES</span>
            <span className="w-1 h-1 rounded-full bg-slate-600" />
            <span className="text-[10px] font-mono text-indigo-400">HIERARCHY</span>
          </div>
          <h1 className="text-xl font-bold text-slate-100 tracking-tight flex items-center gap-2 flex-wrap">
            Danh mục sản phẩm
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-300 border border-indigo-500/25">
              {categories.length} NHÓM
            </span>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
              {activeTotal} HIỂN THỊ
            </span>
            {hiddenTotal > 0 && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20">
                {hiddenTotal} ĐANG ẨN
              </span>
            )}
          </h1>
          <p className="text-xs text-slate-400 mt-0.5 tracking-tight">
            Quản lý nhóm phân loại, thứ tự menu, đa ngôn ngữ (VI / EN / ZH) và thao tác hàng loạt
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => bulkMut.mutate({ action: "reorder", reorderMode: "sort_by_products" })}
            disabled={bulkMut.isPending || categories.length < 2}
            title="Tự động đưa các danh mục có nhiều sản phẩm đang bán lên trên"
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-900/80 hover:bg-slate-800 text-cyan-300 border border-cyan-500/30 rounded-lg text-xs font-mono font-medium transition-all cursor-pointer disabled:opacity-40"
          >
            <BarChart3 size={13} />
            <span>XẾP THEO SP</span>
          </button>
          <button
            onClick={() => bulkMut.mutate({ action: "reorder", reorderMode: "sort_az" })}
            disabled={bulkMut.isPending || categories.length < 2}
            title="Sắp xếp toàn bộ danh mục theo bảng chữ cái A → Z"
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-900/80 hover:bg-slate-800 text-slate-300 border border-slate-700 rounded-lg text-xs font-mono font-medium transition-all cursor-pointer disabled:opacity-40"
          >
            <ArrowDownAZ size={13} />
            <span>A → Z</span>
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
            <span>THÊM DANH MỤC</span>
          </button>
        </div>
      </div>

      {/* Bento Main Card */}
      <div className="bento-card p-4 space-y-3.5">
        <TabFilter tabs={STATUS_TABS} active={statusTab} onChange={setStatusTab} />

        <div className="pt-1 border-t border-slate-800/60">
          <SearchBar placeholder="Tìm tên hoặc mô tả danh mục..." value={search} onChange={setSearch} onSearch={() => {}} />
        </div>

        {/* Filter & Quick-select row */}
        <div className="flex items-center gap-2 pt-1 border-t border-slate-800/60 flex-wrap">
          <select
            value={translationFilter}
            onChange={(e) => setTranslationFilter(e.target.value)}
            className="dev-input rounded-lg px-2.5 py-1 text-xs font-mono text-slate-300"
          >
            <option value="">Tất cả bản dịch</option>
            <option value="missing">Chưa dịch đủ EN / ZH</option>
            <option value="translated">Đã dịch đủ EN / ZH</option>
          </select>

          {filteredCategories.length > 0 && (
            <div className="flex items-center gap-1.5 ml-auto flex-wrap">
              <button
                type="button"
                onClick={selectUntranslated}
                className="inline-flex items-center gap-1 text-[11px] font-mono px-2.5 py-1 rounded-md bg-slate-900/70 text-indigo-300 border border-indigo-500/25 hover:bg-indigo-500/15 transition-colors cursor-pointer"
              >
                <Sparkles size={11} />
                <span>Chọn chưa dịch</span>
              </button>
              <button
                type="button"
                onClick={selectEmptyCategories}
                className="inline-flex items-center gap-1 text-[11px] font-mono px-2.5 py-1 rounded-md bg-slate-900/70 text-amber-300 border border-amber-500/25 hover:bg-amber-500/15 transition-colors cursor-pointer"
              >
                <span>Chọn nhóm 0 SP bán</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = {};
                  for (const c of filteredCategories) next[c.id] = summarizeCat(c);
                  setSelectedMap(next);
                }}
                className="inline-flex items-center gap-1 text-[11px] font-mono px-2.5 py-1 rounded-md bg-slate-900/70 text-slate-300 border border-slate-800 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <CheckSquare size={11} />
                <span>Chọn hết ({filteredCategories.length})</span>
              </button>
            </div>
          )}
        </div>

        <CategoryBulkToolbar
          selectedCount={selectedCount}
          totalFiltered={filteredCategories.length}
          busy={bulkMut.isPending}
          onSelectAllFiltered={() => {
            const next = {};
            for (const c of filteredCategories) next[c.id] = summarizeCat(c);
            setSelectedMap(next);
          }}
          onClearSelection={() => setSelectedMap({})}
          onQuickAction={(action) => bulkMut.mutate({ ids: selectedIds, action })}
          onReorder={(reorderMode) => bulkMut.mutate({ ids: selectedIds, action: "reorder", reorderMode })}
          onOpenTranslate={() => setBulkModal("translate")}
          onOpenEdit={() => setBulkModal("edit")}
          onOpenMoveProducts={() => setBulkModal("move")}
          onOpenDelete={() => setBulkModal("delete")}
          onExportCsv={exportSelectedCsv}
        />

        {isLoading ? (
          <div className="py-16 text-center text-xs font-mono text-slate-500 animate-pulse">
            ĐANG TẢI DANH MỤC...
          </div>
        ) : filteredCategories.length === 0 ? (
          <EmptyState
            icon={FolderOpen}
            message={categories.length === 0 ? "Chưa có danh mục nào" : "Không có danh mục nào khớp bộ lọc"}
            action={categories.length === 0 ? "Thêm danh mục" : undefined}
            onAction={categories.length === 0 ? openCreate : undefined}
          />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-800/80">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="bg-slate-900/60 border-b border-slate-800/80 text-[10px] font-mono text-slate-400 uppercase tracking-wider">
                  <th className="pl-3.5 pr-1 py-2.5 w-9">
                    <button
                      type="button"
                      onClick={toggleViewSelect}
                      title={allViewSelected ? "Bỏ chọn tất cả" : "Chọn tất cả danh mục đang lọc"}
                      className="text-slate-400 hover:text-indigo-400 transition-colors flex items-center cursor-pointer"
                    >
                      {allViewSelected ? (
                        <CheckSquare size={14} className="text-indigo-400" />
                      ) : someViewSelected ? (
                        <MinusSquare size={14} className="text-indigo-400" />
                      ) : (
                        <Square size={14} />
                      )}
                    </button>
                  </th>
                  <th className="px-2.5 py-2.5 font-medium w-20 text-center">VỊ TRÍ</th>
                  <th className="px-2.5 py-2.5 font-medium w-14">ICON</th>
                  <th className="px-3.5 py-2.5 font-medium">TÊN DANH MỤC</th>
                  <th className="px-3 py-2.5 font-medium">MÔ TẢ</th>
                  <th className="px-3 py-2.5 font-medium text-center">SẢN PHẨM</th>
                  <th className="px-3 py-2.5 font-medium">TRẠNG THÁI</th>
                  <th className="px-3.5 py-2.5 font-medium text-right">THAO TÁC</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-sans">
                {filteredCategories.map((c, idx) => {
                  const isSelected = Boolean(selectedMap[c.id]);
                  const activeCount = c.activeProductsCount ?? 0;
                  const totalCount = c._count?.products ?? 0;
                  const globalIdx = categories.findIndex((x) => x.id === c.id);

                  return (
                    <tr
                      key={c.id}
                      className={`transition-colors ${
                        isSelected
                          ? "bg-indigo-500/[0.08] hover:bg-indigo-500/[0.12]"
                          : "hover:bg-slate-800/30"
                      } ${!c.isActive ? "opacity-60" : ""}`}
                    >
                      <td className="pl-3.5 pr-1 py-3 w-9">
                        <button
                          type="button"
                          onClick={(e) => toggleRowSelect(c, idx, e.shiftKey)}
                          title="Chọn danh mục (giữ Shift để chọn theo dãy)"
                          className="text-slate-400 hover:text-indigo-400 transition-colors flex items-center cursor-pointer"
                        >
                          {isSelected ? (
                            <CheckSquare size={14} className="text-indigo-400" />
                          ) : (
                            <Square size={14} />
                          )}
                        </button>
                      </td>

                      <td className="px-2.5 py-3 text-center font-mono">
                        <div className="inline-flex items-center gap-1">
                          <span className="text-[11px] text-slate-400 w-5 text-center">{globalIdx >= 0 ? globalIdx + 1 : c.order ?? idx + 1}</span>
                          <div className="flex flex-col">
                            <button
                              type="button"
                              disabled={globalIdx <= 0 || bulkMut.isPending}
                              onClick={() => moveSingleRow(c.id, -1)}
                              title="Đẩy lên trên"
                              className="text-slate-500 hover:text-indigo-400 disabled:opacity-20 cursor-pointer"
                            >
                              <ChevronUp size={11} />
                            </button>
                            <button
                              type="button"
                              disabled={globalIdx < 0 || globalIdx >= categories.length - 1 || bulkMut.isPending}
                              onClick={() => moveSingleRow(c.id, 1)}
                              title="Đẩy xuống dưới"
                              className="text-slate-500 hover:text-indigo-400 disabled:opacity-20 cursor-pointer"
                            >
                              <ChevronDown size={11} />
                            </button>
                          </div>
                        </div>
                      </td>

                      <td className="px-2.5 py-3 text-lg">
                        <span title={c.iconEmojiId ? `Custom Emoji ID: ${c.iconEmojiId}` : "Emoji thường"}>
                          {c.icon || "📁"}
                          {c.iconEmojiId ? <sup className="text-[9px] text-indigo-400 font-mono">✨</sup> : null}
                        </span>
                      </td>

                      <td className="px-3.5 py-3 text-slate-200">
                        <div className="font-medium flex items-center gap-1.5 flex-wrap">
                          <span>{c.name}</span>
                          {(c.translations?.en?.name || c.translations?.en?.description) && (
                            <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-sky-950/60 text-sky-300 border border-sky-800/40">EN</span>
                          )}
                          {(c.translations?.zh?.name || c.translations?.zh?.description) && (
                            <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-rose-950/60 text-rose-300 border border-rose-800/40">ZH</span>
                          )}
                        </div>
                        {c.translations?.en?.name && (
                          <p className="text-[10px] text-slate-500 truncate max-w-[240px] mt-0.5">
                            EN: {c.translations.en.name}
                            {c.translations?.zh?.name ? ` · ZH: ${c.translations.zh.name}` : ""}
                          </p>
                        )}
                      </td>

                      <td className="px-3 py-3 text-slate-400 text-xs max-w-[220px] truncate">
                        {c.description || "—"}
                      </td>

                      <td className="px-3 py-3 font-mono text-center">
                        <span
                          title={`${activeCount} sản phẩm đang bán / ${totalCount} tổng sản phẩm`}
                          className={`px-2 py-0.5 rounded-full border text-[11px] ${
                            activeCount > 0
                              ? "bg-emerald-950/40 text-emerald-300 border-emerald-800/40"
                              : "bg-slate-900/80 text-slate-500 border-slate-800"
                          }`}
                        >
                          {activeCount} / {totalCount}
                        </span>
                      </td>

                      <td className="px-3 py-3">
                        {c.isActive ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full border bg-emerald-950/40 text-emerald-400 border-emerald-800/40">
                            <span className="w-1 h-1 rounded-full bg-emerald-400" />
                            HIỂN THỊ
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full border bg-slate-900 text-slate-500 border-slate-800">
                            <span className="w-1 h-1 rounded-full bg-slate-500" />
                            ĐANG ẨN
                          </span>
                        )}
                      </td>

                      <td className="px-3.5 py-3 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={() => toggleMut.mutate({ id: c.id, isActive: !c.isActive })}
                            title={c.isActive ? "Ẩn danh mục" : "Hiện danh mục"}
                            className={`p-1.5 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer ${
                              c.isActive ? "text-emerald-400 hover:text-slate-400 hover:bg-slate-800/60" : "text-slate-500 hover:text-emerald-400 hover:bg-slate-800/60"
                            }`}
                          >
                            {c.isActive ? <Eye size={13} /> : <EyeOff size={13} />}
                          </button>

                          <button
                            onClick={() => quickTranslateRow(c)}
                            disabled={quickTranslatingId === c.id || bulkMut.isPending}
                            title={hasFullTranslations(c) ? "Dịch lại EN / ZH" : "Tự dịch nhanh EN / ZH"}
                            className={`p-1.5 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer ${
                              quickTranslatingId === c.id
                                ? "text-indigo-300 animate-pulse"
                                : hasFullTranslations(c)
                                  ? "text-sky-400/80 hover:text-sky-300 hover:bg-slate-800/60"
                                  : "text-slate-500 hover:text-indigo-400 hover:bg-slate-800/60"
                            }`}
                          >
                            <Sparkles size={13} />
                          </button>

                          <button
                            onClick={() => bulkMut.mutate({ ids: [c.id], action: "duplicate" })}
                            disabled={bulkMut.isPending}
                            title="Nhân bản nhanh danh mục này"
                            className="p-1.5 text-slate-500 hover:text-indigo-300 hover:bg-slate-800/60 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer"
                          >
                            <CopyPlus size={13} />
                          </button>

                          <button
                            onClick={() => openEdit(c)}
                            title="Sửa danh mục"
                            className="p-1.5 text-slate-400 hover:text-indigo-400 hover:bg-slate-800/60 rounded border border-transparent hover:border-slate-700 transition-all cursor-pointer"
                          >
                            <Pencil size={13} />
                          </button>

                          <button
                            onClick={() => {
                              if (confirm(`Xóa danh mục "${c.name}"? (Các sản phẩm bên trong vẫn được giữ nguyên)`)) {
                                delMut.mutate(c.id);
                              }
                            }}
                            title="Xóa danh mục"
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
        )}
      </div>

      {/* Create / Edit Single Category Modal */}
      <Modal open={!!modal} onClose={() => setModal(null)} title={modal?.cat ? "Sửa danh mục" : "Thêm danh mục"}>
        <div className="space-y-3.5">
          <div className="flex gap-3">
            <div style={{ flex: "0 0 76px" }}>
              <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                Icon
              </label>
              <input
                value={form.icon}
                onChange={(e) => setForm((f) => ({ ...f, icon: e.target.value }))}
                className="w-full dev-input px-3 py-2 text-sm text-center font-mono"
              />
            </div>
            <div className="flex-1">
              <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                Tên danh mục (Tiếng Việt)
              </label>
              <input
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="VD: Tài khoản ChatGPT..."
                className="w-full dev-input px-3 py-2 text-xs"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                Custom Emoji ID
              </label>
              <input
                value={form.iconEmojiId}
                onChange={(e) => setForm((f) => ({ ...f, iconEmojiId: e.target.value.trim() }))}
                inputMode="numeric"
                placeholder="5368324170671202286"
                className="w-full dev-input px-3 py-2 text-xs font-mono"
              />
            </div>
            <div>
              <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                Vị trí hiển thị (#)
              </label>
              <input
                type="number"
                value={form.order}
                onChange={(e) => setForm((f) => ({ ...f, order: e.target.value }))}
                className="w-full dev-input px-3 py-2 text-xs font-mono"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={form.isActive}
              onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))}
              className="accent-emerald-500"
            />
            <span>Hiển thị danh mục này trên Bot Telegram & Web Shop</span>
          </label>

          {/* Đa ngôn ngữ VI / EN / ZH */}
          <div className="pt-2 border-t border-slate-800/80 space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="eyebrow text-slate-400">ĐA NGÔN NGỮ (VI / EN / ZH)</span>
              <button
                type="button"
                disabled={translateFormMut.isPending || (!form.name?.trim() && !form.description?.trim())}
                onClick={() => translateFormMut.mutate({ name: form.name, description: form.description })}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-mono bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 hover:bg-indigo-500/25 disabled:opacity-40 transition-colors cursor-pointer"
              >
                <Sparkles size={11} />
                <span>{translateFormMut.isPending ? "Đang dịch..." : "Tự dịch Anh / Trung"}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              {LANG_TABS.map((tab) => {
                const hasContent =
                  tab.id === "vi"
                    ? Boolean(form.name?.trim() || form.description?.trim())
                    : Boolean(form.translations?.[tab.id]?.name?.trim() || form.translations?.[tab.id]?.description?.trim());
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

            {descLang === "vi" ? (
              <div>
                <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                  Mô tả ngắn (Tiếng Việt)
                </label>
                <textarea
                  value={form.description}
                  onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                  rows={2}
                  placeholder="Mô tả danh mục..."
                  className="w-full dev-input px-3 py-2 text-xs resize-none"
                />
              </div>
            ) : (
              <div className="space-y-2.5">
                <div>
                  <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                    Tên danh mục ({descLang.toUpperCase()} — để trống dùng tên gốc)
                  </label>
                  <input
                    value={form.translations?.[descLang]?.name || ""}
                    onChange={fTrans(descLang, "name")}
                    placeholder={form.name || "Category name..."}
                    className="w-full dev-input px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-mono uppercase text-slate-400 block mb-1 tracking-wider">
                    Mô tả ngắn ({descLang.toUpperCase()})
                  </label>
                  <textarea
                    value={form.translations?.[descLang]?.description || ""}
                    onChange={fTrans(descLang, "description")}
                    rows={2}
                    placeholder={descLang === "en" ? "Category description in English..." : "分类描述（中文）..."}
                    className="w-full dev-input px-3 py-2 text-xs resize-none"
                  />
                </div>
              </div>
            )}
          </div>

          {saveMut.isError && (
            <p className="text-xs font-mono text-rose-400">
              {saveMut.error?.response?.data?.error || saveMut.error?.message}
            </p>
          )}
          <button
            onClick={() =>
              saveMut.mutate({
                ...form,
                order: form.order !== "" && form.order !== null ? Number(form.order) : undefined,
              })
            }
            disabled={!form.name.trim() || saveMut.isPending}
            className="w-full py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-mono font-medium disabled:opacity-50 transition-all cursor-pointer shadow-sm"
          >
            {saveMut.isPending ? "ĐANG LƯU..." : "XÁC NHẬN LƯU"}
          </button>
        </div>
      </Modal>

      {/* Bulk Modals */}
      <BulkTranslateCategoriesModal
        open={bulkModal === "translate"}
        count={selectedCount}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={({ mode, targets }) => bulkMut.mutate({ ids: selectedIds, action: "translate", mode, targets })}
      />

      <BulkEditCategoriesModal
        open={bulkModal === "edit"}
        count={selectedCount}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={(patch) => bulkMut.mutate({ ids: selectedIds, action: "edit", patch })}
      />

      <BulkCreateCategoriesModal
        open={bulkModal === "create"}
        busy={bulkCreateMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={(payload) => bulkCreateMut.mutate(payload)}
      />

      <BulkMoveProductsModal
        open={bulkModal === "move"}
        count={selectedCount}
        selectedIds={selectedIds}
        categories={categories}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={({ targetCategoryId, afterSourceMode }) =>
          bulkMut.mutate({ ids: selectedIds, action: "move_products", targetCategoryId, afterSourceMode })
        }
      />

      <BulkDeleteCategoriesModal
        open={bulkModal === "delete"}
        count={selectedCount}
        selectedIds={selectedIds}
        categories={categories}
        busy={bulkMut.isPending}
        onClose={() => setBulkModal(null)}
        onConfirm={({ deleteMode, reassignCategoryId }) =>
          bulkMut.mutate({ ids: selectedIds, action: "delete", deleteMode, reassignCategoryId })
        }
      />

      <ToastContainer toasts={toast.toasts} onRemove={toast.removeToast} />
    </div>
  );
}
