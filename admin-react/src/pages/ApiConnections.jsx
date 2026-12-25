import { useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link2, Plus, Pencil, Trash2, RefreshCw, Download, X, CheckSquare, Square, AlertTriangle, Bell, Save } from "lucide-react";
import { api } from "../api/endpoints";
import Modal from "../components/Modal";
import EmptyState from "../components/EmptyState";
import { ToastContainer, useToast } from "../components/Toast";
import { formatCurrency } from "../utils/format";

const EMPTY_FORM = { name: "", baseUrl: "", apiKey: "", authMode: "bearer", apiFormat: "standard", listEndpoint: "/products", purchaseEndpoint: "/orders", customHeaders: "", currency: "VND" };

// Heuristic: pick best field from an object for id/name/price
function pick(obj, candidates) {
  for (const k of candidates) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return "";
}
function guessId(p)    { return String(pick(p, ["productId","id","ID","service_id","code","product","slug"]) || ""); }
function guessName(p)  { return String(pick(p, ["name","title","Name","product_name","service_name","label","description"]) || ""); }
function guessPrice(p) {
  if (p?.price && typeof p.price === "object" && p.price.amount !== undefined) return Number(p.price.amount) || 0;
  return Number(pick(p, ["price_vnd","priceCtvVnd","priceBotVnd","price","Price","cost","amount","original_price","sell_price"]) || 0);
}
function guessStock(p) {
  if (p?.availability && typeof p.availability === "object" && p.availability.available !== undefined) return p.availability.available;
  const v = pick(p, ["available_quantity","available_stock","stock","quantity","available","qty","inStock","in_stock"]);
  return v !== "" ? v : undefined;
}
function guessDesc(p)  { return String(pick(p, ["description","desc","detail","content","note","info","remark","product_description","short_description"]) || ""); }

export default function ApiConnections() {
  const qc = useQueryClient();
  const toast = useToast();
  const [providerModal, setProviderModal] = useState(null); // null | { provider? }
  const [browseProvider, setBrowseProvider] = useState(null);
  // Xóa provider: hỏi xử lý sản phẩm đã import trước khi xóa
  const [delModal, setDelModal] = useState(null); // null | { provider, count, loading }
  const [delMode, setDelMode] = useState("keep"); // keep | disable | delete
  const [form, setForm] = useState(EMPTY_FORM);
  const f = (k) => (e) => setForm((p) => ({ ...p, [k]: e.target.value }));

  // Browse state
  const [rawProducts, setRawProducts] = useState([]);
  const [fetchError, setFetchError] = useState("");
  const [rawSample, setRawSample] = useState(null);
  const [idField, setIdField] = useState("");
  const [nameField, setNameField] = useState("");
  const [priceField, setPriceField] = useState("");
  const [selected, setSelected] = useState({}); // { origId: true }
  // Import dạng ẩn: sản phẩm không hiện trong danh mục/web shop, chỉ bán qua
  // link t.me/<bot>?start=product_<id>. Copy link ở trang Sản phẩm.
  const [importUnlisted, setImportUnlisted] = useState(false);
  const [importNotifyRestock, setImportNotifyRestock] = useState(true);
  const [userPrices, setUserPrices] = useState({}); // { origId: number } — user's selling price
  const [userNames, setUserNames] = useState({}); // { origId: string } — user's display name
  const [stockField, setStockField] = useState("");
  const [descField, setDescField] = useState("");
  const [catId, setCatId] = useState("");
  const [importMsg, setImportMsg] = useState("");
  const [importError, setImportError] = useState("");
  const [bulkPrice, setBulkPrice] = useState("");
  const [markupPct, setMarkupPct] = useState("50");
  const [testingId, setTestingId] = useState(null);
  const [testResult, setTestResult] = useState({});
  const [notifyDraft, setNotifyDraft] = useState({});

  const { data, isLoading } = useQuery({ queryKey: ["api-providers"], queryFn: api.apiProviders });
  const { data: balanceData, isFetching: balancesFetching, refetch: refetchBalances } = useQuery({
    queryKey: ["api-provider-balances"],
    queryFn: api.apiProviderBalances,
    refetchOnWindowFocus: false,
  });
  const { data: catData } = useQuery({ queryKey: ["categories"], queryFn: api.categories });
  const { data: settingsData } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: restockStatusData, isFetching: restockStatusFetching, refetch: refetchRestockStatus } = useQuery({
    queryKey: ["api-restock-status"],
    queryFn: api.apiRestockStatus,
    refetchOnWindowFocus: false,
  });
  // Sản phẩm mồ côi: import từ provider đã bị xóa trước đây — vẫn hiện trên bot
  const { data: orphanData } = useQuery({ queryKey: ["api-provider-orphans"], queryFn: api.apiProviderOrphans });
  const providers = data?.providers || [];
  const balanceByProviderId = Object.fromEntries((balanceData?.balances || []).map((b) => [String(b.providerId), b]));
  const categories = catData?.categories || catData || [];
  const orphans = orphanData?.products || [];
  const settings = settingsData?.settings || {};
  const restockProducts = restockStatusData?.products || [];
  const restockTrackedCount = restockStatusData?.trackedCount ?? 0;
  const restockTotalCount = restockStatusData?.total ?? restockProducts.length;
  const notifyEnabled = (notifyDraft.API_STOCK_NOTIFY_ENABLED ?? settings.API_STOCK_NOTIFY_ENABLED ?? "true") !== "false";
  const notifyMinIncrease = notifyDraft.API_STOCK_NOTIFY_MIN_INCREASE ?? settings.API_STOCK_NOTIFY_MIN_INCREASE ?? "1";
  const notifyIntervalSec = notifyDraft.API_STOCK_NOTIFY_INTERVAL_SEC ?? settings.API_STOCK_NOTIFY_INTERVAL_SEC ?? "30";
  const notifyCooldownSec = notifyDraft.API_STOCK_NOTIFY_COOLDOWN_SEC ?? settings.API_STOCK_NOTIFY_COOLDOWN_SEC ?? "180";
  const lowStockEnabled = (notifyDraft.LOW_STOCK_USER_NOTIFY_ENABLED ?? settings.LOW_STOCK_USER_NOTIFY_ENABLED ?? "true") !== "false";
  const lowStockThreshold = notifyDraft.LOW_STOCK_USER_NOTIFY_THRESHOLD ?? settings.LOW_STOCK_USER_NOTIFY_THRESHOLD ?? "5";
  const lowBalWarnEnabled = (notifyDraft.API_LOW_BALANCE_WARN_ENABLED ?? settings.API_LOW_BALANCE_WARN_ENABLED ?? "true") !== "false";
  const lowBalWarnVnd = notifyDraft.API_LOW_BALANCE_WARN_VND ?? settings.API_LOW_BALANCE_WARN_VND ?? "200000";
  const priceDriftEnabled = (notifyDraft.API_PRICE_DRIFT_WARN_ENABLED ?? settings.API_PRICE_DRIFT_WARN_ENABLED ?? "true") !== "false";
  const autoDisableOnLoss = (notifyDraft.API_AUTO_DISABLE_ON_LOSS ?? settings.API_AUTO_DISABLE_ON_LOSS ?? "false") === "true";
  const autoSyncNameEnabled = (notifyDraft.API_AUTO_SYNC_NAME_ENABLED ?? settings.API_AUTO_SYNC_NAME_ENABLED ?? "true") !== "false";

  const notifyMut = useMutation({
    mutationFn: (patch) => api.updateSettings(patch),
    onSuccess: (_res, patch) => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      setNotifyDraft((prev) => {
        const next = { ...prev };
        Object.keys(patch).forEach((k) => { delete next[k]; });
        return next;
      });
      toast.success("✓ Đã lưu cấu hình thông báo lên hàng API");
    },
    onError: (e) => toast.error(`❌ ${e.response?.data?.error || e.message}`),
  });

  const saveMut = useMutation({
    mutationFn: (d) => providerModal?.provider ? api.updateApiProvider(providerModal.provider.id, d) : api.createApiProvider(d),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["api-providers"] }); setProviderModal(null); },
  });
  const delMut = useMutation({
    mutationFn: ({ id, mode }) => api.deleteApiProvider(id, mode),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["api-providers"] });
      qc.invalidateQueries({ queryKey: ["api-provider-orphans"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      setDelModal(null);
      toast.success(res?.affected
        ? `✓ Đã xóa provider — ${delMode === "delete" ? "xóa" : "ẩn"} ${res.affected} sản phẩm`
        : "✓ Đã xóa provider");
    },
    onError: (e) => toast.error(`❌ ${e.response?.data?.error || e.message}`),
  });
  const cleanupMut = useMutation({
    mutationFn: (mode) => api.cleanupApiProviderOrphans(mode),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["api-provider-orphans"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      toast.success(`✓ Đã xử lý ${res.affected} sản phẩm mồ côi`);
    },
    onError: (e) => toast.error(`❌ ${e.response?.data?.error || e.message}`),
  });
  const fetchMut = useMutation({
    mutationFn: () => api.fetchProviderProducts(browseProvider.id),
    onSuccess: (data) => {
      setRawProducts(data.products || []);
      setFetchError("");
      setRawSample(data.rawSample || null);
      setSelected({});
      // Auto-detect fields from first item
      if (data.products?.length) {
        const first = data.products[0];
        const keys = Object.keys(first);
        const autoId = keys.find((k) => /^(id|product|code|productId|service_id)$/i.test(k)) || keys.find((k) => /id|ID/i.test(k)) || keys[0];
        const autoName = keys.find((k) => /name|title|service/i.test(k)) || keys[1] || "";
        const autoPrice = keys.find((k) => /^price_vnd$/i.test(k)) || keys.find((k) => /price|cost|amount/i.test(k)) || "";
        const autoStock = keys.find((k) => /^(available_quantity|available_stock|stock|quantity|available|qty)$/i.test(k)) || keys.find((k) => /stock|quantity|available|qty/i.test(k)) || "";
        const autoDesc = keys.find((k) => /desc|description|detail|content/i.test(k)) || "";
        setIdField(autoId || ""); setNameField(autoName); setPriceField(autoPrice); setStockField(autoStock); setDescField(autoDesc);
      }
    },
    onError: (e) => setFetchError(e.response?.data?.error || e.message),
  });
  const importMut = useMutation({
    mutationFn: (items) => {
      const toImport = (items || mappedProducts.filter((p) => selected[p.origId]))
        .map((p) => {
          const oid = p.originalId ?? p.origId;
          return {
            originalId: oid,
            productCode: p.origCode || p.raw?.code || p.raw?.product || "",
            name: userNames[oid] ?? p.name ?? p.origName,
            price: userPrices[oid] !== undefined ? userPrices[oid] : (p.price ?? p.origPrice ?? 0),
            costPrice: p.origPrice > 0 ? p.origPrice : undefined,
            productType: p.raw?.productType || undefined,
            purchaseRequirements: p.raw?.purchaseRequirements || undefined,
            description: p.origDesc || "",
            categoryId: catId || null,
          };
        });
      return api.importProviderProducts(browseProvider.id, toImport, {
        idField,
        stockField,
        unlisted: importUnlisted,
        notifyRestock: !importUnlisted && importNotifyRestock,
      });
    },
    onSuccess: (data) => {
      toast.success(
        data?.notified > 0
          ? `✓ Đã nhập ${data.created} SP và đang báo nhập kho cho ${data.notified} SP có sẵn hàng!`
          : `✓ Đã nhập ${data.created} sản phẩm vào bot!`,
      );
      setImportMsg("");
      setImportError("");
      setSelected({});
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["api-restock-status"] });
    },
    onError: (e) => {
      toast.error(`❌ Nhập thất bại: ${e.response?.data?.error || e.message || "Lỗi không xác định"}`);
      setImportError(e.response?.data?.error || e.message || "Lỗi không xác định khi nhập");
      setImportMsg("");
    },
  });

  function importAll() {
    if (!mappedProducts.length) return;
    if (!confirm(`Nhập tất cả ${mappedProducts.length} sản phẩm vào bot?`)) return;
    const all = mappedProducts.map((item) => ({
      origId: item.origId, origCode: item.origCode, origName: userNames[item.origId] ?? item.origName,
      origPrice: userPrices[item.origId] !== undefined ? userPrices[item.origId] : item.origPrice,
      origDesc: item.origDesc,
      originalId: item.origId, productCode: item.origCode || item.raw?.code || item.raw?.product || "", name: userNames[item.origId] ?? item.origName,
      price: userPrices[item.origId] !== undefined ? userPrices[item.origId] : item.origPrice,
      description: item.origDesc || "",
    }));
    importMut.mutate(all);
  }

  function openCreate() { setForm(EMPTY_FORM); setProviderModal({ provider: null }); }

  // Mở dialog xóa — đếm sản phẩm đã import trước để admin biết hậu quả
  async function openDelete(p) {
    setDelMode("keep");
    setDelModal({ provider: p, count: null, loading: true });
    try {
      const res = await api.apiProviderProducts(p.id);
      setDelModal({ provider: p, count: res.count, loading: false });
      if (res.count > 0) setDelMode("disable");
    } catch {
      setDelModal({ provider: p, count: null, loading: false });
    }
  }
  function openEdit(p) { setForm({ name: p.name, baseUrl: p.baseUrl, apiKey: "", authMode: p.authMode || "bearer", apiFormat: p.apiFormat || "standard", listEndpoint: p.listEndpoint, purchaseEndpoint: p.purchaseEndpoint, customHeaders: p.customHeaders || "", currency: p.currency || "VND" }); setProviderModal({ provider: p }); }
  function openBrowse(p) { setBrowseProvider(p); setRawProducts([]); setFetchError(""); setRawSample(null); setSelected({}); setUserPrices({}); setUserNames({}); setImportMsg(""); setImportError(""); setIdField(""); setNameField(""); setPriceField(""); setStockField(""); setDescField(""); setBulkPrice(""); }

  function handleFormatChange(e) {
    const nextFmt = e.target.value;
    const isDefaultList = (v) => !v || v === "/products" || v === "/api/v1/products" || v === "/api/v1/shop/products" || v === "/api/v1/telehub/products" || v === "/v1/buyer/products" || v === "/api/v2/telegram-buyer/products";
    const isDefaultBuy = (v) => !v || v === "/orders" || v === "/api/v1/orders" || v === "/api/v1/shop/buy" || v === "/api/v1/telehub/buy" || v === "/v1/buyer/orders" || v === "/api/v2/telegram-buyer/purchase";
    setForm((prev) => {
      if (nextFmt === "canboso") {
        return {
          ...prev,
          apiFormat: nextFmt,
          authMode: "x-api-key",
          listEndpoint: isDefaultList(prev.listEndpoint) ? "/api/v2/telegram-buyer/products" : prev.listEndpoint,
          purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/api/v2/telegram-buyer/purchase" : prev.purchaseEndpoint,
        };
      }
      if (nextFmt === "tfymmo") {
        return {
          ...prev,
          apiFormat: nextFmt,
          authMode: "x-api-key",
          listEndpoint: isDefaultList(prev.listEndpoint) ? "/v1/buyer/products" : prev.listEndpoint,
          purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/v1/buyer/orders" : prev.purchaseEndpoint,
        };
      }
      if (nextFmt === "bunnies") {
        return {
          ...prev,
          apiFormat: nextFmt,
          authMode: "bearer",
          listEndpoint: isDefaultList(prev.listEndpoint) ? "/api/v1/products" : prev.listEndpoint,
          purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/api/v1/orders" : prev.purchaseEndpoint,
        };
      }
      if (nextFmt === "telehub") {
        return {
          ...prev,
          apiFormat: nextFmt,
          authMode: "x-api-key",
          listEndpoint: isDefaultList(prev.listEndpoint) ? "/api/v1/telehub/products" : prev.listEndpoint,
          purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/api/v1/telehub/buy" : prev.purchaseEndpoint,
        };
      }
      if (nextFmt === "mrdev") {
        return {
          ...prev,
          apiFormat: nextFmt,
          authMode: "x-api-key",
          listEndpoint: isDefaultList(prev.listEndpoint) ? "/api/v1/shop/products" : prev.listEndpoint,
          purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/api/v1/shop/buy" : prev.purchaseEndpoint,
        };
      }
      if (nextFmt === "teleshop") {
        return {
          ...prev,
          apiFormat: nextFmt,
          authMode: "bearer",
          listEndpoint: isDefaultList(prev.listEndpoint) ? "/api/v1/products" : prev.listEndpoint,
          purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/api/v1/orders" : prev.purchaseEndpoint,
        };
      }
      return {
        ...prev,
        apiFormat: nextFmt,
        listEndpoint: isDefaultList(prev.listEndpoint) ? "/products" : prev.listEndpoint,
        purchaseEndpoint: isDefaultBuy(prev.purchaseEndpoint) ? "/orders" : prev.purchaseEndpoint,
      };
    });
  }

  async function testProvider(p) {
    setTestingId(p.id);
    try {
      const res = await api.fetchProviderProducts(p.id);
      setTestResult((prev) => ({ ...prev, [p.id]: { ok: true, count: res?.products?.length ?? 0 } }));
    } catch {
      setTestResult((prev) => ({ ...prev, [p.id]: { ok: false } }));
    } finally {
      setTestingId(null);
    }
  }

  // Mapped view of rawProducts
  const mappedProducts = rawProducts.map((raw) => {
    const origId = String(idField ? raw[idField] ?? "" : guessId(raw));
    const origCode = String(raw?.code || "").trim();
    const origName = String(nameField ? raw[nameField] ?? "" : guessName(raw));
    const rawPriceVal = priceField ? raw[priceField] : undefined;
    const origPrice = rawPriceVal && typeof rawPriceVal === "object" && rawPriceVal.amount !== undefined
      ? Number(rawPriceVal.amount) || 0
      : Number(priceField ? rawPriceVal ?? 0 : guessPrice(raw));
    const rawStockVal = stockField ? raw[stockField] : undefined;
    const origStock = rawStockVal && typeof rawStockVal === "object" && rawStockVal.available !== undefined
      ? rawStockVal.available
      : (stockField ? rawStockVal : guessStock(raw));
    const origDesc = String(descField ? raw[descField] ?? "" : guessDesc(raw));
    return { origId, origCode, origName, origPrice, origStock, origDesc, raw };
  });

  const allFields = rawProducts.length ? Object.keys(rawProducts[0]) : [];
  const selCount = Object.keys(selected).length;

  function toggleSelect(item) {
    setSelected((prev) => { const next = { ...prev }; if (next[item.origId]) delete next[item.origId]; else next[item.origId] = true; return next; });
  }

  function toggleAll() {
    if (selCount === mappedProducts.length) { setSelected({}); }
    else { const all = {}; mappedProducts.forEach((item) => { all[item.origId] = true; }); setSelected(all); }
  }

  const zeroPriceCount = selCount > 0
    ? mappedProducts.filter((p) => selected[p.origId] && (userPrices[p.origId] !== undefined ? userPrices[p.origId] : p.origPrice) <= 0).length
    : 0;

  return (
    <div className="space-y-4 pb-10">
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="eyebrow text-slate-400">INTEGRATIONS // UPSTREAM PROVIDERS</span>
            <span className="w-1 h-1 rounded-full bg-slate-600" />
            <span className="text-[10px] font-mono text-cyan-400">REST INVENTORY</span>
          </div>
          <h1 className="text-xl font-bold text-slate-100 tracking-tight flex items-center gap-2">
            Kết nối API
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-cyan-500/10 text-cyan-300 border border-cyan-500/25">
              {providers.length} PROVIDERS
            </span>
          </h1>
          <p className="text-xs text-slate-400 mt-0.5 tracking-tight">
            Kết nối website/nhà cung cấp có API để tự nhập và bán sản phẩm với giá tùy chỉnh
          </p>
        </div>
        <button
          onClick={openCreate}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md text-xs font-mono font-medium transition-colors cursor-pointer"
        >
          <Plus size={13} /> THÊM PROVIDER
        </button>
      </div>

      {/* How it works - Bento 3-column banner */}
      <div className="bento-card p-4 space-y-2.5">
        <p className="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold">QUY TRÌNH KẾT NỐI // WORKFLOW</p>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
          {[
            ["01. THÊM PROVIDER", "Nhập URL, token API của nhà cung cấp"],
            ["02. DUYỆT SẢN PHẨM", "Kéo catalog từ API, chọn mặt hàng muốn bán"],
            ["03. NHẬP VÀO BOT", "Đặt biên lợi nhuận — bot tự động giao qua API khi có đơn"],
          ].map(([t, d]) => (
            <div key={t} className="p-3 bg-slate-900/60 rounded-md border border-slate-800/60 space-y-1">
              <p className="font-mono text-xs font-bold text-slate-200">{t}</p>
              <p className="text-xs text-slate-400 tracking-tight">{d}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Tự động thông báo khi API nguồn lên hàng */}
      <div className="bento-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <Bell size={14} className="text-cyan-400" />
              <p className="text-xs font-mono font-bold text-slate-200 uppercase tracking-wider">
                THÔNG BÁO KHI API NGUỒN LÊN HÀNG
              </p>
              <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                notifyEnabled
                  ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/25"
                  : "bg-slate-800 text-slate-400 border-slate-700"
              }`}>
                {notifyEnabled ? "ĐANG BẬT" : "ĐANG TẮT"}
              </span>
            </div>
            <p className="text-xs text-slate-400 tracking-tight">
              Áp dụng cho tất cả sản phẩm nối API đang mở bán công khai. Khi tồn kho từ API nguồn tăng đạt ngưỡng, bot tự gửi thông báo tới tất cả khách hàng và Admin.
            </p>
          </div>
          <button
            type="button"
            disabled={notifyMut.isPending}
            onClick={() => {
              const next = notifyEnabled ? "false" : "true";
              setNotifyDraft((p) => ({ ...p, API_STOCK_NOTIFY_ENABLED: next }));
              notifyMut.mutate({ API_STOCK_NOTIFY_ENABLED: next });
            }}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 cursor-pointer ${
              notifyEnabled ? "bg-indigo-600" : "bg-slate-800 border border-slate-700/60"
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                notifyEnabled ? "translate-x-4" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        <div className="flex flex-wrap items-end gap-3 pt-1">
          <div>
            <label className="text-[11px] font-mono text-slate-400 block mb-1">TĂNG TỐI THIỂU ĐỂ BÁO</label>
            <input
              type="number"
              min="1"
              max="100000"
              value={notifyMinIncrease}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_STOCK_NOTIFY_MIN_INCREASE: e.target.value }))}
              className="dev-input w-32 px-3 py-1.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="text-[11px] font-mono text-slate-400 block mb-1">CHU KỲ QUÉT (GIÂY)</label>
            <input
              type="number"
              min="15"
              max="3600"
              value={notifyIntervalSec}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_STOCK_NOTIFY_INTERVAL_SEC: e.target.value }))}
              className="dev-input w-32 px-3 py-1.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="text-[11px] font-mono text-slate-400 block mb-1">CHỐNG SPAM / GOM ĐỢT (GIÂY)</label>
            <input
              type="number"
              min="0"
              max="86400"
              value={notifyCooldownSec}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_STOCK_NOTIFY_COOLDOWN_SEC: e.target.value }))}
              className="dev-input w-36 px-3 py-1.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="text-[11px] font-mono text-slate-400 block mb-1">BÁO KHÁCH KHI DƯỚI (SP)</label>
            <input
              type="number"
              min="2"
              max="1000"
              value={lowStockThreshold}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, LOW_STOCK_USER_NOTIFY_THRESHOLD: e.target.value }))}
              className="dev-input w-32 px-3 py-1.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="text-[11px] font-mono text-slate-400 block mb-1">CẢNH BÁO CẠN VÍ SỚM (VND)</label>
            <input
              type="number"
              min="0"
              step="10000"
              value={lowBalWarnVnd}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_LOW_BALANCE_WARN_VND: e.target.value }))}
              className="dev-input w-36 px-3 py-1.5 text-xs font-mono"
            />
          </div>
          <label className="flex items-center gap-2 pb-1.5 text-xs font-mono text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={lowStockEnabled}
              onChange={(e) => {
                const next = e.target.checked ? "true" : "false";
                setNotifyDraft((p) => ({ ...p, LOW_STOCK_USER_NOTIFY_ENABLED: next }));
              }}
              className="accent-amber-500"
            />
            BÁO SẮP HẾT HÀNG
          </label>
          <label className="flex items-center gap-2 pb-1.5 text-xs font-mono text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={lowBalWarnEnabled}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_LOW_BALANCE_WARN_ENABLED: e.target.checked ? "true" : "false" }))}
              className="accent-cyan-500"
            />
            BÁO CẠN VÍ SỚM
          </label>
          <label className="flex items-center gap-2 pb-1.5 text-xs font-mono text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={priceDriftEnabled}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_PRICE_DRIFT_WARN_ENABLED: e.target.checked ? "true" : "false" }))}
              className="accent-rose-500"
            />
            CẢNH BÁO NGUỒN TĂNG GIÁ / LỖ
          </label>
          <label className="flex items-center gap-2 pb-1.5 text-xs font-mono text-slate-300 cursor-pointer select-none"
            title="Nếu giá gốc nguồn tăng vượt giá bán hiện tại, bot tự tắt mở bán mã đó để tránh bán lỗ">
            <input
              type="checkbox"
              checked={autoDisableOnLoss}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_AUTO_DISABLE_ON_LOSS: e.target.checked ? "true" : "false" }))}
              className="accent-rose-600"
            />
            TỰ ẨN NẾU BÁN LỖ
          </label>
          <label className="flex items-center gap-2 pb-1.5 text-xs font-mono text-slate-300 cursor-pointer select-none"
            title="Khi nguồn API đổi tên/gói bảo hành, bot tự đổi tên theo (tự gỡ cặp giá gốc trong tên nguồn) và báo Admin">
            <input
              type="checkbox"
              checked={autoSyncNameEnabled}
              onChange={(e) => setNotifyDraft((p) => ({ ...p, API_AUTO_SYNC_NAME_ENABLED: e.target.checked ? "true" : "false" }))}
              className="accent-emerald-500"
            />
            TỰ ĐỔI TÊN THEO NGUỒN
          </label>
          <button
            type="button"
            disabled={notifyMut.isPending}
            onClick={() => notifyMut.mutate({
              API_STOCK_NOTIFY_MIN_INCREASE: String(notifyMinIncrease || "1"),
              API_STOCK_NOTIFY_INTERVAL_SEC: String(notifyIntervalSec || "30"),
              API_STOCK_NOTIFY_COOLDOWN_SEC: String(notifyCooldownSec || "0"),
              LOW_STOCK_USER_NOTIFY_ENABLED: lowStockEnabled ? "true" : "false",
              LOW_STOCK_USER_NOTIFY_THRESHOLD: String(lowStockThreshold || "5"),
              API_LOW_BALANCE_WARN_ENABLED: lowBalWarnEnabled ? "true" : "false",
              API_LOW_BALANCE_WARN_VND: String(lowBalWarnVnd || "200000"),
              API_PRICE_DRIFT_WARN_ENABLED: priceDriftEnabled ? "true" : "false",
              API_AUTO_DISABLE_ON_LOSS: autoDisableOnLoss ? "true" : "false",
              API_AUTO_SYNC_NAME_ENABLED: autoSyncNameEnabled ? "true" : "false",
            })}
            className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md text-xs font-mono font-medium transition-colors disabled:opacity-50 cursor-pointer"
          >
            <Save size={12} /> {notifyMut.isPending ? "ĐANG LƯU..." : "LƯU CẤU HÌNH"}
          </button>
        </div>

        <div className="pt-2 border-t border-slate-800/80 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono font-bold text-slate-300 uppercase">
                Trạng thái theo dõi sản phẩm API
              </span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border bg-cyan-500/10 text-cyan-300 border-cyan-500/25">
                {restockTrackedCount}/{restockTotalCount} ĐANG THEO DÕI
              </span>
            </div>
            <button
              type="button"
              disabled={restockStatusFetching}
              onClick={() => refetchRestockStatus()}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-700 hover:border-cyan-500/40 bg-slate-900/70 text-[11px] font-mono text-slate-300 hover:text-cyan-300 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw size={11} className={restockStatusFetching ? "animate-spin" : ""} />
              {restockStatusFetching ? "Đang kiểm tra..." : "Kiểm tra kho live"}
            </button>
          </div>

          {restockProducts.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5 max-h-60 overflow-y-auto pr-1">
              {restockProducts.map((item) => {
                const badgeMap = {
                  tracked: { label: "Đang theo dõi", cls: "bg-emerald-500/10 text-emerald-300 border-emerald-500/25" },
                  inactive: { label: "Đang tắt", cls: "bg-slate-800 text-slate-400 border-slate-700" },
                  unlisted: { label: "Ẩn link riêng", cls: "bg-amber-500/10 text-amber-300 border-amber-500/25" },
                  hidden_category: { label: "Danh mục ẩn", cls: "bg-amber-500/10 text-amber-300 border-amber-500/25" },
                  missing_config: { label: "Thiếu cấu hình", cls: "bg-rose-500/10 text-rose-300 border-rose-500/25" },
                  stock_unavailable: { label: "Không đọc được kho", cls: "bg-rose-500/10 text-rose-300 border-rose-500/25" },
                };
                const badge = badgeMap[item.skipReason || "tracked"] || badgeMap.missing_config;
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-slate-800/80 bg-slate-950/50 text-[11px]"
                  >
                    <div className="min-w-0">
                      <p className="font-mono text-slate-200 truncate">{item.name}</p>
                      <p className="text-[10px] font-mono text-slate-500 truncate">
                        {item.host || "—"} · Live: {item.liveStock ?? "—"} · Mốc: {item.snapshotStock ?? "—"}
                      </p>
                    </div>
                    <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border whitespace-nowrap ${badge.cls}`}>
                      {badge.label}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Sản phẩm mồ côi — provider đã xóa nhưng SP vẫn còn trên bot */}
      {orphans.length > 0 && (
        <div className="bento-card border-amber-500/30 bg-amber-950/20 p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle size={16} className="text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="flex-1 space-y-2">
              <div>
                <p className="text-xs font-mono font-bold text-amber-300">
                  {orphans.length} SẢN PHẨM CÒN SÓT TỪ PROVIDER ĐÃ XÓA
                </p>
                <p className="text-xs text-slate-400 mt-0.5 tracking-tight">
                  Các sản phẩm này vẫn hiển thị trên bot và khách vẫn mua được qua token lưu trong cache.
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {orphans.slice(0, 12).map((o) => (
                  <span key={o.id} className={`text-[11px] font-mono px-2 py-0.5 rounded border ${
                    o.isActive ? "bg-amber-500/10 text-amber-300 border-amber-500/30" : "bg-slate-900 text-slate-500 border-slate-800 line-through"
                  }`}>
                    {o.name}
                  </span>
                ))}
                {orphans.length > 12 && <span className="text-xs font-mono text-amber-400/80 self-center">+{orphans.length - 12} nữa</span>}
              </div>
              <div className="flex gap-2 pt-1">
                <button
                  onClick={() => cleanupMut.mutate("disable")}
                  disabled={cleanupMut.isPending}
                  className="px-3 py-1 bg-amber-500/15 border border-amber-500/40 text-amber-300 rounded text-xs font-mono font-medium hover:bg-amber-500/25 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  ẨN TẤT CẢ KHỎI BOT
                </button>
                <button
                  onClick={() => { if (confirm(`Xóa hẳn ${orphans.length} sản phẩm này khỏi database? Không hoàn tác được.`)) cleanupMut.mutate("delete"); }}
                  disabled={cleanupMut.isPending}
                  className="px-3 py-1 border border-rose-500/40 text-rose-300 rounded text-xs font-mono font-medium hover:bg-rose-500/15 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  XÓA HẲN
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Provider list */}
      {isLoading ? (
        <p className="text-xs font-mono text-slate-500 py-12 text-center animate-pulse">ĐANG TẢI DANH SÁCH PROVIDERS...</p>
      ) : providers.length === 0 ? (
        <div className="bento-card p-12">
          <EmptyState icon={Link2} message="Chưa kết nối API provider nào" action="Thêm provider" onAction={openCreate} />
        </div>
      ) : (
        <div className="grid gap-3">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-mono text-slate-400 uppercase tracking-wider">
              DANH SÁCH NGUỒN & SỐ DƯ VÍ LIVE
            </span>
            <button
              type="button"
              disabled={balancesFetching}
              onClick={() => refetchBalances()}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-700 hover:border-cyan-500/40 bg-slate-900/70 text-[11px] font-mono text-slate-300 hover:text-cyan-300 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw size={11} className={balancesFetching ? "animate-spin" : ""} />
              {balancesFetching ? "Đang tải số dư..." : "Làm mới số dư ví"}
            </button>
          </div>
          {providers.map((p) => {
            const tr = testResult[p.id];
            const bal = balanceByProviderId[String(p.id)];
            return (
              <div key={p.id} className="bento-card p-4 space-y-3">
                <div className="flex items-start justify-between flex-wrap gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-bold text-slate-100 text-sm tracking-tight">{p.name}</p>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700/60">
                        {p.currency}
                      </span>
                      {bal && bal.supported && (
                        bal.balance ? (
                          <span className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                            bal.lowBalance
                              ? "bg-rose-500/15 text-rose-300 border-rose-500/40"
                              : "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
                          }`}>
                            💰 {bal.display}{bal.lowBalance ? " · SẮP CẠN" : ""}
                          </span>
                        ) : (
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                            💰 Không đọc được ví
                          </span>
                        )
                      )}
                      {bal && bal.activeProducts > 0 && (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/25">
                          {bal.activeProducts} SP đang bán
                        </span>
                      )}
                    </div>
                    <p className="text-xs font-mono text-slate-400">{p.baseUrl}</p>
                    <div className="flex gap-2 text-[11px] font-mono text-slate-400 pt-1">
                      <span>List: <code className="bg-slate-900 text-indigo-300 px-1.5 py-0.5 rounded border border-slate-800">{p.listEndpoint}</code></span>
                      <span>Order: <code className="bg-slate-900 text-indigo-300 px-1.5 py-0.5 rounded border border-slate-800">{p.purchaseEndpoint}</code></span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => openBrowse(p)}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md text-xs font-mono font-medium transition-colors cursor-pointer"
                    >
                      <Download size={12} />
                      DUYỆT CATALOG
                    </button>
                    <button
                      onClick={() => testProvider(p)}
                      disabled={testingId === p.id}
                      title="Test kết nối"
                      className="flex items-center gap-1.5 text-xs font-mono px-3 py-1.5 border border-slate-800 rounded-md text-slate-300 bg-slate-900/60 hover:bg-slate-800 hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
                    >
                      <RefreshCw size={12} className={testingId === p.id ? "animate-spin text-cyan-400" : "text-slate-400"} />
                      PING
                    </button>
                    <button
                      onClick={() => openEdit(p)}
                      className="text-slate-400 hover:text-indigo-400 transition-colors p-1.5 rounded hover:bg-slate-800 cursor-pointer"
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      onClick={() => openDelete(p)}
                      className="text-slate-400 hover:text-rose-400 transition-colors p-1.5 rounded hover:bg-slate-800 cursor-pointer"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
                {tr && (
                  <div className={`text-xs font-mono px-3 py-1.5 rounded border ${
                    tr.ok ? "bg-emerald-950/40 text-emerald-300 border-emerald-800/40" : "bg-rose-950/40 text-rose-300 border-rose-800/40"
                  }`}>
                    {tr.ok ? `✓ Kết nối thành công — ${tr.count} sản phẩm sẵn sàng` : "✗ Kết nối thất bại — kiểm tra base URL và API key"}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add/Edit Provider Modal */}
      <Modal open={!!providerModal} onClose={() => setProviderModal(null)} title={providerModal?.provider ? "Sửa provider" : "Thêm provider API"}>
        <div className="space-y-3">
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">Tên provider</label>
            <input value={form.name} onChange={f("name")} placeholder="VD: GameShop API"
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">Base URL</label>
            <input value={form.baseUrl} onChange={f("baseUrl")} placeholder="https://api.example.com"
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">API Key (nếu có)</label>
            <input type="password" autoComplete="off" value={form.apiKey} onChange={f("apiKey")}
              placeholder={providerModal?.provider?.apiKeySet ? "••••••• (để trống nếu không đổi)" : "Key / token xác thực"}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" />
          </div>
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">Cách gửi API Key</label>
            <select value={form.authMode} onChange={f("authMode")}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm">
              <option value="bearer">Authorization: Bearer {"{key}"} (phổ biến nhất)</option>
              <option value="plain">Authorization: {"{key}"} (không có Bearer)</option>
              <option value="x-api-key">X-Api-Key: {"{key}"}</option>
              <option value="query">Query param: ?api_key={"{key}"}</option>
              <option value="none">Không gửi tự động (dùng Custom Headers)</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">Kiểu API mua hàng</label>
            <select value={form.apiFormat} onChange={handleFormatChange}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm">
              <option value="standard">Mặc định (POST productId / quantity / orderId)</option>
              <option value="teleshop">TeleShop / ShopMail API v1 (/api/v1/products & /api/v1/orders)</option>
              <option value="mrdev">Gemini Shop / mrdev API v1 (/api/v1/shop/products & /api/v1/shop/buy)</option>
              <option value="telehub">QwanHai / Telehub API v1 (/api/v1/telehub/products & /api/v1/telehub/buy)</option>
              <option value="bunnies">Bunnies Shop Worker API v1 (/api/v1/products & /api/v1/orders — category_id)</option>
              <option value="tfymmo">TFYMMO Buyer API v1 (/v1/buyer/products & /v1/buyer/orders)</option>
              <option value="canboso">Canboso Buyer API v2 (/api/v2/telegram-buyer/products & /purchase)</option>
            </select>
            {form.apiFormat === "canboso" && (
              <p className="text-[11px] text-cyan-400 mt-1">Tự gửi header <code>X-Api-Key</code> + <code>Idempotency-Key</code>, đọc tồn kho <code>availability.available</code>, giá <code>price.amount</code>, hỗ trợ cả gói <code>slot</code> (Gmail) & <code>upgrade_account</code> (username bot).</p>
            )}
            {form.apiFormat === "tfymmo" && (
              <p className="text-[11px] text-cyan-400 mt-1">Tự gửi header <code>X-Api-Key</code>, body <code>{"{ productId, qty, requestId, currency }"}</code>, đọc ví <code>/v1/buyer/wallet</code> và trích <code>order.deliveredKey</code>.</p>
            )}
            {form.apiFormat === "bunnies" && (
              <p className="text-[11px] text-cyan-400 mt-1">Tự gửi <code>Authorization: Bearer</code> + <code>Idempotency-Key</code>, body <code>{"{ category_id, quantity, currency }"}</code> và đọc tồn kho <code>available_stock</code>.</p>
            )}
            {form.apiFormat === "teleshop" && (
              <p className="text-[11px] text-cyan-400 mt-1">Tự gửi <code>product_code</code> + header <code>Idempotency-Key</code> và tách mỗi dòng tài khoản.</p>
            )}
            {form.apiFormat === "mrdev" && (
              <p className="text-[11px] text-cyan-400 mt-1">Tự gửi header <code>X-Api-Key</code>, body <code>{"{ product, quantity }"}</code>, đọc tồn kho <code>available_quantity</code> và trích mã CDK / link.</p>
            )}
            {form.apiFormat === "telehub" && (
              <p className="text-[11px] text-cyan-400 mt-1">Tự gửi header <code>X-Api-Key</code>, body <code>{"{ product_id, quantity, currency }"}</code>, đọc tồn kho <code>stock</code> và trích mảng <code>accounts</code>.</p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-gray-400 block mb-1">Endpoint danh sách SP</label>
              <input value={form.listEndpoint} onChange={f("listEndpoint")} placeholder="/products"
                className="w-full glass-input rounded-lg px-3 py-2 text-sm" />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-400 block mb-1">Endpoint mua hàng</label>
              <input value={form.purchaseEndpoint} onChange={f("purchaseEndpoint")} placeholder="/orders"
                className="w-full glass-input rounded-lg px-3 py-2 text-sm" />
            </div>
          </div>
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">Headers tùy chỉnh (key: value, mỗi dòng)</label>
            <textarea value={form.customHeaders} onChange={f("customHeaders")} rows={2} placeholder={"X-Api-Key: abc123\nX-Partner-ID: xyz"}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono resize-none" />
          </div>
          <div>
            <label className="text-xs font-medium text-gray-400 block mb-1">Tiền tệ</label>
            <select value={form.currency} onChange={f("currency")}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm">
              <option value="VND">VND</option><option value="USD">USD</option>
            </select>
          </div>
          <button onClick={() => saveMut.mutate(form)} disabled={!form.name || !form.baseUrl || saveMut.isPending}
            className="w-full py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors shadow-glow-sm hover:shadow-glow">
            {saveMut.isPending ? "Đang lưu..." : "Lưu provider"}
          </button>
        </div>
      </Modal>

      {/* Xóa provider — chọn cách xử lý sản phẩm đã import */}
      <Modal open={!!delModal} onClose={() => setDelModal(null)} title={`Xóa provider "${delModal?.provider?.name || ""}"?`}>
        <div className="space-y-3">
          {delModal?.loading ? (
            <p className="text-sm text-gray-400">Đang kiểm tra sản phẩm đã import...</p>
          ) : delModal?.count > 0 ? (
            <>
              <div className="bg-amber-950/40 border border-amber-500/30 rounded-lg px-3 py-2 text-xs text-amber-300">
                Provider này đã import <b>{delModal.count} sản phẩm</b> vào bot. Chọn cách xử lý:
              </div>
              {[
                ["disable", "Ẩn khỏi bot (khuyên dùng)", "Sản phẩm không còn hiện trên bot nhưng vẫn giữ trong database, có thể bật lại sau."],
                ["delete", "Xóa hẳn sản phẩm", "Xóa toàn bộ sản phẩm và kho khỏi database. Không hoàn tác được."],
                ["keep", "Giữ nguyên sản phẩm", "Chỉ xóa kết nối provider. Sản phẩm vẫn bán bình thường (API key đã lưu trong sản phẩm)."],
              ].map(([val, label, desc]) => (
                <label key={val} className={`flex gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${delMode === val ? "border-primary-500/60 bg-primary-500/10" : "border-white/[0.07] hover:bg-white/[0.03]"}`}>
                  <input type="radio" name="delMode" value={val} checked={delMode === val}
                    onChange={() => setDelMode(val)} className="mt-0.5 accent-primary-500" />
                  <div>
                    <p className="text-sm font-medium text-white">{label}</p>
                    <p className="text-xs text-gray-400 mt-0.5">{desc}</p>
                  </div>
                </label>
              ))}
            </>
          ) : (
            <p className="text-sm text-gray-400">Provider này chưa import sản phẩm nào. Xóa an toàn.</p>
          )}
          <div className="flex gap-2 pt-1">
            <button onClick={() => setDelModal(null)}
              className="flex-1 py-2 border border-white/[0.07] text-gray-300 rounded-lg text-sm font-medium hover:bg-white/[0.05] transition-colors">
              Hủy
            </button>
            <button onClick={() => delMut.mutate({ id: delModal.provider.id, mode: delModal.count > 0 ? delMode : "keep" })}
              disabled={delModal?.loading || delMut.isPending}
              className="flex-1 py-2 bg-red-600 text-white rounded-lg text-sm font-medium hover:bg-red-700 disabled:opacity-50 transition-colors">
              {delMut.isPending ? "Đang xóa..." : "Xóa provider"}
            </button>
          </div>
        </div>
      </Modal>

      {/* Browse Products Modal */}
      {browseProvider && createPortal(
        <div className="fixed inset-0 bg-black/70 z-[9999] flex items-center justify-center p-4">
          <div className="glass-md rounded-2xl shadow-modal w-full max-w-4xl max-h-[90vh] flex flex-col">
            {/* Header */}
            <div className="px-5 py-4 border-b border-white/[0.07] flex items-center justify-between flex-shrink-0">
              <div>
                <h2 className="font-semibold text-white">Duyệt sản phẩm — {browseProvider.name}</h2>
                <p className="text-xs text-gray-400 mt-0.5">{browseProvider.baseUrl}{browseProvider.listEndpoint}</p>
              </div>
              <button onClick={() => setBrowseProvider(null)} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
            </div>

            {/* Toolbar */}
            <div className="px-5 py-3 border-b border-white/[0.07] flex items-center gap-3 flex-shrink-0">
              <button onClick={() => fetchMut.mutate()} disabled={fetchMut.isPending}
                className="flex items-center gap-1.5 px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors">
                <RefreshCw size={13} className={fetchMut.isPending ? "animate-spin" : ""} />
                {fetchMut.isPending ? "Đang tải..." : rawProducts.length ? "Tải lại" : "Tải sản phẩm từ API"}
              </button>

              {rawProducts.length > 0 && (
                <button onClick={importAll} disabled={importMut.isPending}
                  className="flex items-center gap-1.5 px-4 py-2 bg-green-500 text-white rounded-lg text-sm font-medium hover:bg-green-600 disabled:opacity-50 transition-colors">
                  <Download size={13} />
                  {importMut.isPending ? "Đang nhập..." : `Nhập tất cả (${mappedProducts.length})`}
                </button>
              )}

              {rawProducts.length > 0 && (
                <>
                  <span className="text-xs text-gray-400">{rawProducts.length} sản phẩm từ API</span>
                  <div className="flex items-center gap-2 ml-auto">
                    <label className="text-xs text-gray-500">Danh mục khi nhập:</label>
                    <select value={catId} onChange={(e) => setCatId(e.target.value)}
                      className="glass-input rounded-lg px-2 py-1 text-xs">
                      <option value="">— Không có —</option>
                      {categories.map((c) => <option key={c.id} value={c.id}>{c.icon} {c.name}</option>)}
                    </select>
                  </div>
                </>
              )}
            </div>

            {/* Field mapping */}
            {rawProducts.length > 0 && (
              <div className="px-5 py-2 border-b border-white/[0.07] bg-white/[0.02] flex items-center gap-4 flex-shrink-0">
                <span className="text-xs font-medium text-gray-400">Ánh xạ trường:</span>
                {[["ID sản phẩm", idField, setIdField], ["Tên", nameField, setNameField], ["Giá gốc", priceField, setPriceField], ["Tồn kho", stockField, setStockField], ["Mô tả", descField, setDescField]].map(([label, val, setter]) => (
                  <div key={label} className="flex items-center gap-1.5">
                    <span className="text-xs text-gray-500">{label}:</span>
                    <select value={val} onChange={(e) => setter(e.target.value)}
                      className="glass-input rounded px-2 py-0.5 text-xs">
                      <option value="">— tự động —</option>
                      {allFields.map((f) => <option key={f} value={f}>{f}</option>)}
                    </select>
                  </div>
                ))}
              </div>
            )}

            {fetchError && (
              <div className="mx-5 mt-3 bg-red-950/60 border border-red-800/50 rounded-lg px-4 py-2 text-xs text-red-400 flex-shrink-0">{fetchError}</div>
            )}

            {/* Product table */}
            <div className="flex-1 overflow-y-auto px-5 py-3">
              {rawProducts.length === 0 ? (
                <div>
                  {rawSample && (
                    <div className="mb-4">
                      <p className="text-xs font-semibold text-yellow-400 mb-1">API trả về dữ liệu nhưng không tìm thấy mảng sản phẩm. Response gốc:</p>
                      <pre className="bg-gray-900 text-green-400 rounded-lg p-3 text-xs overflow-x-auto whitespace-pre-wrap break-all max-h-48 font-mono">
                        {JSON.stringify(rawSample, null, 2)}
                      </pre>
                      <p className="text-xs text-yellow-300 mt-1">Hãy kiểm tra key chứa mảng sản phẩm và nhập vào endpoint danh sách SP (ví dụ: nếu mảng nằm trong <code>response.list</code> thì thêm <code>/products?format=list</code> hoặc liên hệ API provider).</p>
                    </div>
                  )}
                  {!rawSample && !fetchError && (
                    <div className="text-center py-12 text-gray-400 text-sm">Nhấn "Tải sản phẩm từ API" để bắt đầu</div>
                  )}
                </div>
              ) : (
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-[#0c0a15]">
                    <tr className="border-b border-white/[0.06] text-left text-xs text-gray-500">
                      <th className="px-2 py-2 rounded-l-lg w-8">
                        <button onClick={toggleAll} className="text-gray-400 hover:text-primary-600 transition-colors">
                          {selCount === mappedProducts.length ? <CheckSquare size={14} className="text-primary-500" /> : <Square size={14} />}
                        </button>
                      </th>
                      <th className="px-2 py-2 font-medium">ID gốc</th>
                      <th className="px-2 py-2 font-medium min-w-[180px]">Tên hiển thị trên bot</th>
                      <th className="px-2 py-2 font-medium">Giá gốc</th>
                      <th className="px-2 py-2 font-medium">Tồn kho</th>
                      <th className="px-2 py-2 font-medium rounded-r-lg">Giá bán của bạn</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mappedProducts.map((item) => {
                      const isSel = !!selected[item.origId];
                      return (
                        <tr key={item.origId} className={`border-b border-white/[0.04] ${isSel ? "bg-white/[0.08]" : "hover:bg-white/[0.03]"} transition-colors`}>
                          <td className="px-2 py-2">
                            <button onClick={() => toggleSelect(item)} className="text-gray-400 hover:text-primary-600 transition-colors">
                              {isSel ? <CheckSquare size={14} className="text-primary-500" /> : <Square size={14} />}
                            </button>
                          </td>
                          <td className="px-2 py-2 text-xs text-gray-400 font-mono max-w-[100px] truncate">{item.origId}</td>
                          <td className="px-2 py-2">
                            <input value={userNames[item.origId] ?? item.origName}
                              onChange={(e) => setUserNames((p) => ({ ...p, [item.origId]: e.target.value }))}
                              className="w-full glass-input rounded px-2 py-1 text-xs" />
                          </td>
                          <td className="px-2 py-2 text-xs text-gray-400">{item.origPrice > 0 ? formatCurrency(item.origPrice) : "—"}</td>
                          <td className="px-2 py-2 text-xs text-gray-500">
                            {item.origStock !== undefined && item.origStock !== null
                              ? (Number(item.origStock) <= 0 ? <span className="text-red-400">Hết hàng</span> : String(item.origStock))
                              : <span className="text-emerald-400">Còn hàng</span>}
                          </td>
                          <td className="px-2 py-2">
                            <input type="number" min="0"
                              value={userPrices[item.origId] !== undefined ? userPrices[item.origId] : (item.origPrice > 0 ? item.origPrice : "")}
                              onChange={(e) => setUserPrices((p) => ({ ...p, [item.origId]: Number(e.target.value) }))}
                              placeholder="Nhập giá"
                              className={`w-28 glass-input rounded px-2 py-1 text-xs ${(userPrices[item.origId] !== undefined ? userPrices[item.origId] : item.origPrice) > 0 ? "" : "border-orange-400/50 bg-orange-950/20 placeholder-orange-400"}`} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {/* Footer */}
            {rawProducts.length > 0 && (
              <div className="px-5 py-3 border-t border-white/[0.07] flex-shrink-0">
                {importError && (
                  <div className="mb-2 bg-red-950/60 border border-red-800/50 rounded-lg px-3 py-2 text-xs text-red-400">❌ {importError}</div>
                )}
                {/* Bulk price & markup % */}
                <div className="flex items-center gap-2 mb-2 flex-wrap">
                  <span className="text-xs text-gray-500 flex-shrink-0">Tăng theo %:</span>
                  <input type="number" min="0" max="1000" value={markupPct} onChange={(e) => setMarkupPct(e.target.value)}
                    placeholder="50"
                    className="w-20 glass-input rounded px-2 py-1 text-xs font-mono" />
                  <button onClick={() => {
                    const pct = Number(markupPct);
                    if (!Number.isFinite(pct) || pct < 0) return;
                    const next = { ...userPrices };
                    mappedProducts.forEach((p) => {
                      if (p.origPrice > 0) {
                        const raw = p.origPrice * (1 + pct / 100);
                        next[p.origId] = raw < 10000 ? Math.ceil(raw / 500) * 500 : Math.round(raw / 1000) * 1000;
                      }
                    });
                    setUserPrices(next);
                  }} className="px-3 py-1 bg-indigo-600/80 hover:bg-indigo-500 text-white rounded text-xs font-medium transition-colors cursor-pointer">
                    Áp +{markupPct || 0}% (tròn 1k)
                  </button>
                  <span className="text-xs text-gray-600">|</span>
                  <span className="text-xs text-gray-500 flex-shrink-0">Đặt giá chung:</span>
                  <input type="number" min="0" value={bulkPrice} onChange={(e) => setBulkPrice(e.target.value)}
                    placeholder="VD: 50000"
                    className="w-28 glass-input rounded px-2 py-1 text-xs" />
                  <button onClick={() => {
                    const v = Number(bulkPrice);
                    if (!v) return;
                    const next = {};
                    mappedProducts.forEach((p) => { next[p.origId] = v; });
                    setUserPrices(next);
                  }} className="px-3 py-1 bg-white/[0.08] hover:bg-white/[0.12] text-gray-300 rounded text-xs font-medium transition-colors cursor-pointer">
                    Áp cho tất cả
                  </button>
                </div>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-gray-500">Đã chọn <b>{selCount}</b> / {mappedProducts.length} sản phẩm</span>
                    {selCount === 0 && (
                      <button onClick={toggleAll} className="text-xs text-primary-600 hover:underline">Chọn tất cả</button>
                    )}
                    {selCount > 0 && selCount < mappedProducts.length && (
                      <button onClick={toggleAll} className="text-xs text-gray-400 hover:underline">Chọn tất cả</button>
                    )}
                    {selCount === mappedProducts.length && (
                      <button onClick={toggleAll} className="text-xs text-gray-400 hover:underline">Bỏ chọn tất cả</button>
                    )}
                  </div>
                  <div className="flex items-center gap-3 flex-wrap justify-end">
                    {zeroPriceCount > 0 && (
                      <span className="text-xs text-orange-400 bg-orange-950/40 border border-orange-800/50 rounded-lg px-2 py-1">
                        ⚠ {zeroPriceCount} SP chưa có giá — sẽ hiện 0đ trên bot
                      </span>
                    )}
                    {importMsg && <span className="text-xs text-emerald-400">{importMsg}</span>}
                    <label className="flex items-center gap-1.5 text-xs text-gray-400 cursor-pointer select-none"
                      title="Sản phẩm sẽ KHÔNG hiện trong danh mục bot và web shop — chỉ bán được qua link riêng">
                      <input type="checkbox" checked={importUnlisted}
                        onChange={(e) => setImportUnlisted(e.target.checked)}
                        className="accent-amber-500" />
                      Nhập dạng ẩn (chỉ bán qua link)
                    </label>
                    <label className={`flex items-center gap-1.5 text-xs select-none ${importUnlisted ? "text-gray-600 cursor-not-allowed" : "text-gray-400 cursor-pointer"}`}
                      title="Tự động gửi thông báo nhập kho tới Admin & khách hàng ngay khi import nếu sản phẩm đang có tồn kho > 0">
                      <input type="checkbox"
                        checked={!importUnlisted && importNotifyRestock}
                        disabled={importUnlisted}
                        onChange={(e) => setImportNotifyRestock(e.target.checked)}
                        className="accent-emerald-500" />
                      Báo nhập kho ngay (nếu có sẵn hàng)
                    </label>
                    <button onClick={() => importMut.mutate(null)} disabled={selCount === 0 || importMut.isPending}
                      className="flex items-center gap-1.5 px-5 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors">
                      <Download size={14} />
                      {importMut.isPending ? "Đang nhập..." : selCount === 0 ? "Chọn sản phẩm để nhập" : `Nhập ${selCount} sản phẩm vào bot`}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      <ToastContainer toasts={toast.toasts} onRemove={toast.removeToast} />
    </div>
  );
}
