import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  X, ScrollText, RefreshCw, Search, Bot, ShoppingCart, Wallet,
  KeyRound, Gift, Star, Zap, MessageSquare, ShieldAlert, AlertTriangle,
  ChevronDown, ChevronRight, Copy, Check, Download, FileJson, Trash2, Clock,
} from "lucide-react";
import { api } from "../api/endpoints";
import Pagination from "./Pagination";
import EmptyState from "./EmptyState";
import { formatCurrency, relativeTime } from "../utils/format";
import { useDebouncedValue } from "../utils/useDebouncedValue";

const VIP_NAMES = [
  { name: "Thường", badge: null },
  { name: "Bạc", badge: "🥈", cls: "bg-slate-800 text-slate-300 border-slate-700/60" },
  { name: "Vàng", badge: "⭐", cls: "bg-amber-950/40 text-amber-300 border-amber-800/40" },
  { name: "Kim Cương", badge: "💎", cls: "bg-cyan-950/40 text-cyan-300 border-cyan-800/40" },
];

const CATEGORY_TABS = [
  { id: "all",       label: "Tất cả",        icon: ScrollText,   color: "indigo" },
  { id: "bot",       label: "Thao tác Bot",  icon: Bot,          color: "cyan" },
  { id: "order",     label: "Đơn hàng",      icon: ShoppingCart, color: "blue" },
  { id: "wallet",    label: "Giao dịch Ví",  icon: Wallet,       color: "emerald" },
  { id: "apikey",    label: "API Key",       icon: KeyRound,     color: "violet" },
  { id: "giftcode",  label: "Giftcode",      icon: Gift,         color: "pink" },
  { id: "referral",  label: "Giới thiệu ⭐", icon: Star,         color: "amber" },
  { id: "flashsale", label: "Flash Sale",    icon: Zap,          color: "orange" },
  { id: "complaint", label: "Khiếu nại",     icon: MessageSquare,color: "rose" },
  { id: "audit",     label: "Admin Audit",   icon: ShieldAlert,  color: "slate" },
];

const CAT_STYLE = {
  bot:       { label: "BOT",        icon: Bot,           cls: "bg-cyan-950/50 text-cyan-300 border-cyan-800/50" },
  order:     { label: "ĐƠN HÀNG",   icon: ShoppingCart,  cls: "bg-blue-950/50 text-blue-300 border-blue-800/50" },
  wallet:    { label: "VÍ",         icon: Wallet,        cls: "bg-emerald-950/50 text-emerald-300 border-emerald-800/50" },
  apikey:    { label: "API KEY",    icon: KeyRound,      cls: "bg-violet-950/50 text-violet-300 border-violet-800/50" },
  giftcode:  { label: "GIFTCODE",   icon: Gift,          cls: "bg-pink-950/50 text-pink-300 border-pink-800/50" },
  referral:  { label: "REFERRAL",   icon: Star,          cls: "bg-amber-950/50 text-amber-300 border-amber-800/50" },
  flashsale: { label: "FLASH SALE", icon: Zap,           cls: "bg-orange-950/50 text-orange-300 border-orange-800/50" },
  complaint: { label: "KHIẾU NẠI",  icon: MessageSquare, cls: "bg-rose-950/50 text-rose-300 border-rose-800/50" },
  audit:     { label: "ADMIN",      icon: ShieldAlert,   cls: "bg-slate-800/80 text-slate-300 border-slate-700/60" },
};

const LEVEL_BAR = {
  SUCCESS: "border-l-emerald-500",
  INFO:    "border-l-indigo-500/70",
  WARN:    "border-l-amber-400",
  ERROR:   "border-l-rose-500",
};

const LEVEL_BADGE = {
  SUCCESS: "bg-emerald-950/50 text-emerald-300 border-emerald-800/50",
  INFO:    "bg-slate-800/70 text-slate-300 border-slate-700/60",
  WARN:    "bg-amber-950/50 text-amber-300 border-amber-800/50",
  ERROR:   "bg-rose-950/60 text-rose-300 border-rose-800/60",
};

function formatDateTimeSec(date) {
  if (!date) return "—";
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return String(date);
  return new Intl.DateTimeFormat("vi-VN", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(d);
}

function CopyButton({ text, label = "Copy" }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy(e) {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(String(text ?? ""));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard restriction
    }
  }
  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800/90 hover:bg-slate-700 border border-slate-700/70 text-[10px] font-mono text-slate-300 transition-colors cursor-pointer"
    >
      {copied ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
      <span>{copied ? "Đã copy" : label}</span>
    </button>
  );
}

function EventExpandedDetails({ ev }) {
  const d = ev.details || {};

  return (
    <div className="mt-2.5 pt-2.5 border-t border-slate-800/80 space-y-2.5 text-xs">
      {/* Order specific highlight */}
      {ev.category === "order" && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
            <div className="p-2 rounded bg-slate-950/60 border border-slate-800/80">
              <span className="text-slate-500 block text-[10px]">MÃ ĐƠN ĐẦY ĐỦ</span>
              <div className="flex items-center justify-between gap-1 mt-0.5">
                <span className="text-slate-200 truncate">{d.orderId}</span>
                <CopyButton text={d.orderId} label="ID" />
              </div>
            </div>
            <div className="p-2 rounded bg-slate-950/60 border border-slate-800/80">
              <span className="text-slate-500 block text-[10px]">THANH TOÁN</span>
              <span className="text-slate-200">{d.paymentMethod || "—"} {d.paymentRef ? `(${d.paymentRef})` : ""}</span>
            </div>
            <div className="p-2 rounded bg-slate-950/60 border border-slate-800/80">
              <span className="text-slate-500 block text-[10px]">CƠ CHẾ GIAO</span>
              <span className="text-indigo-300">{d.deliveryRef || "—"}</span>
            </div>
            <div className="p-2 rounded bg-slate-950/60 border border-slate-800/80">
              <span className="text-slate-500 block text-[10px]">CẬP NHẬT CUỐI</span>
              <span className="text-slate-300">{formatDateTimeSec(d.updatedAt)}</span>
            </div>
          </div>

          {d.deliveryError && (
            <div className="p-2.5 rounded-lg bg-rose-950/30 border border-rose-800/50 text-rose-300 font-mono text-[11px] break-all">
              <div className="font-semibold mb-0.5">✕ Lỗi giao hàng:</div>
              {d.deliveryError}
            </div>
          )}

          {d.deliveryContent && (
            <div className="p-2.5 rounded-lg bg-emerald-950/20 border border-emerald-800/40">
              <div className="flex items-center justify-between mb-1">
                <span className="text-[10px] font-mono text-emerald-400 uppercase tracking-wider">Nội dung hàng đã giao</span>
                <CopyButton text={d.deliveryContent} label="Copy hàng giao" />
              </div>
              <pre className="text-[11px] font-mono text-slate-200 whitespace-pre-wrap break-all max-h-40 overflow-y-auto bg-black/40 p-2 rounded">
                {d.deliveryContent}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Complaint messages thread */}
      {ev.category === "complaint" && Array.isArray(d.messages) && d.messages.length > 0 && (
        <div className="space-y-1.5 bg-slate-950/60 border border-slate-800/80 rounded-lg p-2.5">
          <span className="text-[10px] font-mono text-slate-400 uppercase">Lịch sử hội thoại khiếu nại</span>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {d.messages.map((m, idx) => (
              <div
                key={idx}
                className={`p-2 rounded text-xs ${
                  m.from === "admin"
                    ? "bg-indigo-950/40 border border-indigo-800/40 text-indigo-200 ml-4"
                    : "bg-slate-900 border border-slate-800 text-slate-200 mr-4"
                }`}
              >
                <div className="flex items-center justify-between text-[10px] font-mono text-slate-400 mb-0.5">
                  <span>{m.from === "admin" ? "🛡️ ADMIN" : "👤 KHÁCH HÀNG"}</span>
                  <span>{formatDateTimeSec(m.at)}</span>
                </div>
                <div className="whitespace-pre-wrap break-words">{m.text}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Raw JSON Metadata */}
      <div className="bg-black/45 border border-slate-800/80 rounded-lg p-2.5">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10px] font-mono text-slate-500 uppercase tracking-wider">Dữ liệu chi tiết (JSON)</span>
          <CopyButton text={JSON.stringify(d, null, 2)} label="Copy JSON" />
        </div>
        <pre className="text-[11px] text-slate-300 font-mono whitespace-pre-wrap break-all max-h-56 overflow-y-auto leading-relaxed">
          {JSON.stringify(d, null, 2)}
        </pre>
      </div>
    </div>
  );
}

export default function UserLogsModal({ userIdentifier, initialUser = null, onClose }) {
  const [category, setCategory] = useState("all");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 300);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [expandedId, setExpandedId] = useState(null);
  const [exporting, setExporting] = useState(false);
  const qc = useQueryClient();

  useEffect(() => {
    function onKeyDown(e) {
      if (e.key === "Escape") onClose?.();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const queryParams = {
    category,
    level: onlyErrors ? "ERROR,WARN" : "all",
    page,
    limit: pageSize,
    ...(debouncedSearch ? { search: debouncedSearch } : {}),
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
  };

  const { data, isLoading, isFetching, refetch, error } = useQuery({
    queryKey: ["user-detailed-logs", userIdentifier, queryParams],
    queryFn: () => api.userLogs(userIdentifier, queryParams),
    enabled: Boolean(userIdentifier),
  });

  const clearBotLogsMut = useMutation({
    mutationFn: () => api.clearUserBotLogs(userIdentifier),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["user-detailed-logs", userIdentifier] });
    },
  });

  const u = data?.user || initialUser || {};
  const counts = data?.countsByCategory || {};
  const errorCount = data?.errorCount ?? 0;
  const events = data?.events || [];
  const total = data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const vip = VIP_NAMES[u.vipLevel || 0] || VIP_NAMES[0];
  const displayName = [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || `User ${u.telegramId || userIdentifier}`;

  function applyPresetDays(days) {
    if (days === null) {
      setStartDate("");
      setEndDate("");
      setPage(1);
      return;
    }
    const now = new Date();
    const endStr = now.toISOString().split("T")[0];
    if (days === 0) {
      setStartDate(endStr);
      setEndDate(endStr);
    } else {
      const s = new Date(now);
      s.setDate(s.getDate() - days);
      setStartDate(s.toISOString().split("T")[0]);
      setEndDate(endStr);
    }
    setPage(1);
  }

  async function handleExport(format) {
    setExporting(true);
    try {
      const full = await api.userLogs(userIdentifier, {
        ...queryParams,
        page: 1,
        limit: 500,
      });
      const list = full?.events || [];
      const tg = full?.user?.telegramId || userIdentifier;
      let blob;
      let filename;

      if (format === "json") {
        blob = new Blob([JSON.stringify(full, null, 2)], { type: "application/json;charset=utf-8" });
        filename = `user-logs-${tg}.json`;
      } else {
        const header = ["Thời gian", "Nhóm", "Mức độ", "Mã sự kiện", "Tiêu đề", "Tóm tắt", "Số tiền", "Độ trễ (ms)"];
        const escCsv = (val) => `"${String(val ?? "").replace(/"/g, '""')}"`;
        const rows = list.map((ev) => [
          formatDateTimeSec(ev.createdAt),
          ev.category,
          ev.level,
          ev.eventType,
          ev.title,
          ev.summary,
          ev.amount ?? "",
          ev.durationMs || "",
        ].map(escCsv).join(","));
        const csvContent = "\uFEFF" + [header.map(escCsv).join(","), ...rows].join("\n");
        blob = new Blob([csvContent], { type: "text/csv;charset=utf-8" });
        filename = `user-logs-${tg}.csv`;
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert("Xuất logs thất bại: " + (e?.message || "Lỗi không xác định"));
    } finally {
      setExporting(false);
    }
  }

  return createPortal(
    <div
      onClick={onClose}
      className="fixed inset-0 bg-black/80 z-[9999] flex items-end sm:items-center justify-center p-2 sm:p-4 backdrop-blur-sm animate-fade-in"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bento-card border-slate-800 w-full max-w-5xl max-h-[92vh] flex flex-col shadow-2xl animate-modal-in overflow-hidden"
      >
        {/* ── Top Profile Header ───────────────────────────────────────── */}
        <div className="px-5 py-3.5 border-b border-slate-800/80 bg-slate-950/50 flex-shrink-0 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center font-mono font-bold text-indigo-300 text-sm flex-shrink-0">
                {(displayName[0] || "?").toUpperCase()}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="eyebrow text-cyan-400">USER AUDIT // 360° LOGS</span>
                  {vip.badge && (
                    <span className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${vip.cls}`}>
                      {vip.badge} {vip.name}
                    </span>
                  )}
                  {u.isBlocked ? (
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-rose-950/50 text-rose-400 border border-rose-800/40">
                      ⛔ ĐÃ KHÓA
                    </span>
                  ) : (
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-950/50 text-emerald-400 border border-emerald-800/40">
                      ● HOẠT ĐỘNG
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-wrap mt-0.5">
                  <h2 className="font-bold text-slate-100 text-base tracking-tight truncate">{displayName}</h2>
                  {u.username && (
                    <a
                      href={`https://t.me/${u.username}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs font-mono text-indigo-400 hover:underline"
                    >
                      @{u.username}
                    </a>
                  )}
                </div>

                <div className="flex items-center gap-2.5 flex-wrap text-[11px] font-mono text-slate-400 mt-1">
                  <span>Chat ID: <b className="text-slate-200">{u.telegramId || userIdentifier}</b></span>
                  {u.telegramId && <CopyButton text={u.telegramId} label="Copy ID" />}
                  <span>· Ngôn ngữ: <b className="text-slate-300 uppercase">{u.language || "vi"}</b></span>
                  {u.referralCode && <span>· Mã mời: <b className="text-amber-300">{u.referralCode}</b></span>}
                  {u.referrer && (
                    <span>
                      · Người mời:{" "}
                      <b className="text-cyan-300">
                        {u.referrer.firstName || (u.referrer.username ? `@${u.referrer.username}` : u.referrer.telegramId)}
                      </b>
                    </span>
                  )}
                  {u.createdAt && <span>· Tham gia: {formatDateTimeSec(u.createdAt)}</span>}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 flex-shrink-0">
              <button
                type="button"
                onClick={() => handleExport("csv")}
                disabled={exporting || isLoading}
                title="Xuất danh sách logs ra CSV"
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] font-mono text-slate-300 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Download size={12} />
                <span className="hidden sm:inline">CSV</span>
              </button>
              <button
                type="button"
                onClick={() => handleExport("json")}
                disabled={exporting || isLoading}
                title="Xuất đầy đủ dữ liệu JSON"
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] font-mono text-slate-300 transition-colors cursor-pointer disabled:opacity-50"
              >
                <FileJson size={12} />
                <span className="hidden sm:inline">JSON</span>
              </button>
              <button
                type="button"
                onClick={() => refetch()}
                disabled={isFetching}
                title="Làm mới logs"
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] font-mono text-slate-300 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={12} className={isFetching ? "animate-spin text-indigo-400" : ""} />
                <span className="hidden sm:inline">LÀM MỚI</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* ── Summary KPI Strip ──────────────────────────────────────── */}
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 font-mono">
            <div className="px-2.5 py-2 rounded-lg bg-emerald-950/20 border border-emerald-800/30">
              <span className="text-[9px] text-emerald-400/80 uppercase block">SỐ DƯ VÍ</span>
              <span className="text-xs font-bold text-emerald-400">{formatCurrency(u.wallet?.balance ?? 0)}</span>
            </div>
            <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800">
              <span className="text-[9px] text-slate-400 uppercase block">TỔNG ĐÃ CHI</span>
              <span className="text-xs font-bold text-slate-100">{formatCurrency(u.totalSpent ?? 0)}</span>
            </div>
            <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800">
              <span className="text-[9px] text-slate-400 uppercase block">ĐƠN HÀNG</span>
              <span className="text-xs font-bold text-blue-300">
                {u.stats?.deliveredOrders ?? 0}/{u.stats?.totalOrders ?? 0} giao
                {(u.stats?.failedOrders ?? 0) > 0 && (
                  <span className="text-rose-400 ml-1">({u.stats.failedOrders} lỗi)</span>
                )}
              </span>
            </div>
            <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800">
              <span className="text-[9px] text-slate-400 uppercase block">ĐIỂM REF ⭐</span>
              <span className="text-xs font-bold text-amber-300">
                {u.referralPoints ?? 0} ⭐ <span className="text-slate-500 font-normal">({u.invitedCount ?? 0} mời)</span>
              </span>
            </div>
            <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800">
              <span className="text-[9px] text-slate-400 uppercase block">KEY / GIFTCODE</span>
              <span className="text-xs font-bold text-violet-300">
                {u.stats?.issuedApiKeys ?? 0} key · {u.stats?.giftcodesRedeemed ?? 0} gift
              </span>
            </div>
            <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800">
              <span className="text-[9px] text-slate-400 uppercase block">TỔNG LOG EVENTS</span>
              <span className="text-xs font-bold text-cyan-300">
                {counts.all ?? 0} mục
              </span>
            </div>
          </div>
        </div>

        {/* ── Category Tabs & Search/Filter Toolbar ────────────────────── */}
        <div className="px-5 py-3 border-b border-slate-800/80 bg-slate-900/30 flex-shrink-0 space-y-2.5">
          {/* Category Pills */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {CATEGORY_TABS.map((t) => {
              const Icon = t.icon;
              const cnt = counts[t.id] ?? 0;
              const active = category === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => { setCategory(t.id); setPage(1); setExpandedId(null); }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono border transition-all cursor-pointer ${
                    active
                      ? "bg-indigo-600/25 text-indigo-200 border-indigo-500/50 font-semibold shadow-sm"
                      : cnt > 0
                      ? "bg-slate-900/80 text-slate-300 border-slate-800 hover:bg-slate-800 hover:text-white"
                      : "bg-slate-950/40 text-slate-500 border-slate-800/50 hover:text-slate-300"
                  }`}
                >
                  <Icon size={11} />
                  <span>{t.label}</span>
                  <span className={`px-1.5 py-0.2 rounded text-[10px] ${active ? "bg-indigo-500/30 text-white" : "bg-slate-800 text-slate-400"}`}>
                    {cnt}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Search + Level + Date Filter */}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative flex-1 min-w-[200px]">
              <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder="Tìm mã đơn, mã giao dịch, lệnh /start, tên SP, CDK, lỗi..."
                className="dev-input w-full pl-7 pr-3 py-1.5 text-xs font-mono"
              />
            </div>

            <button
              type="button"
              onClick={() => { setOnlyErrors((v) => !v); setPage(1); }}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-mono border transition-all cursor-pointer ${
                onlyErrors
                  ? "bg-rose-950/60 text-rose-300 border-rose-700/60 font-semibold"
                  : "bg-slate-900/80 text-slate-400 border-slate-800 hover:text-rose-300"
              }`}
            >
              <AlertTriangle size={11} />
              <span>Lỗi / Cảnh báo ({errorCount})</span>
            </button>

            {[["Hôm nay", 0], ["7 ngày", 7], ["30 ngày", 30]].map(([label, d]) => (
              <button
                key={label}
                type="button"
                onClick={() => applyPresetDays(d)}
                className="px-2 py-1.5 rounded-md text-[11px] font-mono bg-slate-900/80 text-slate-400 hover:text-slate-200 border border-slate-800 transition-colors cursor-pointer"
              >
                {label}
              </button>
            ))}

            <input
              type="date"
              value={startDate}
              onChange={(e) => { setStartDate(e.target.value); setPage(1); }}
              className="dev-input px-2 py-1 text-[11px] font-mono text-slate-300 w-32"
            />
            <span className="text-slate-600 text-xs">→</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => { setEndDate(e.target.value); setPage(1); }}
              className="dev-input px-2 py-1 text-[11px] font-mono text-slate-300 w-32"
            />

            {(search || startDate || endDate || onlyErrors || category !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setStartDate("");
                  setEndDate("");
                  setOnlyErrors(false);
                  setCategory("all");
                  setPage(1);
                }}
                className="text-[11px] font-mono text-rose-400 hover:underline cursor-pointer px-1"
              >
                ✕ Xóa lọc
              </button>
            )}

            {category === "bot" && (counts.bot ?? 0) > 1 && (
              <button
                type="button"
                onClick={() => {
                  if (confirm("Xóa lịch sử log thao tác Bot thô đã lưu trong DB của user này? (Đơn hàng & giao dịch ví vẫn giữ nguyên)")) {
                    clearBotLogsMut.mutate();
                  }
                }}
                disabled={clearBotLogsMut.isPending}
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-mono bg-rose-950/30 hover:bg-rose-950/60 text-rose-300 border border-rose-800/40 transition-colors cursor-pointer ml-auto"
              >
                <Trash2 size={11} />
                <span>Dọn log Bot</span>
              </button>
            )}
          </div>
        </div>

        {/* ── Main Timeline Feed ───────────────────────────────────────── */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {isLoading ? (
            <div className="py-16 text-center text-xs font-mono text-slate-500 animate-pulse">
              ĐANG TẢI NHẬT KÝ HOẠT ĐỘNG CHI TIẾT CỦA USER...
            </div>
          ) : error ? (
            <div className="py-12 text-center text-xs font-mono text-rose-400">
              ✕ Không tải được logs: {error?.response?.data?.error || error.message}
            </div>
          ) : events.length === 0 ? (
            <EmptyState icon={ScrollText} message="Không có bản ghi log nào khớp với bộ lọc hiện tại" />
          ) : (
            events.map((ev) => {
              const cat = CAT_STYLE[ev.category] || CAT_STYLE.audit;
              const CatIcon = cat.icon;
              const isOpen = expandedId === ev.id;
              const barCls = LEVEL_BAR[ev.level] || LEVEL_BAR.INFO;
              const badgeCls = LEVEL_BADGE[ev.level] || LEVEL_BADGE.INFO;

              return (
                <div
                  key={ev.id}
                  onClick={() => setExpandedId(isOpen ? null : ev.id)}
                  className={`rounded-lg bg-slate-900/55 hover:bg-slate-900/90 border border-slate-800/80 border-l-4 ${barCls} px-3.5 py-2.5 transition-all cursor-pointer`}
                >
                  <div className="flex items-start gap-3">
                    <div className="pt-0.5 text-slate-500 flex-shrink-0">
                      {isOpen ? <ChevronDown size={14} className="text-indigo-400" /> : <ChevronRight size={14} />}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border ${cat.cls}`}>
                          <CatIcon size={10} />
                          {cat.label}
                        </span>
                        {ev.badge && (
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${badgeCls}`}>
                            {ev.badge}
                          </span>
                        )}
                        {ev.durationMs > 0 && (
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${
                            ev.durationMs >= 2000
                              ? "bg-amber-950/40 text-amber-300 border-amber-800/40"
                              : "bg-slate-950/70 text-slate-400 border-slate-800"
                          }`}>
                            ⚡ {ev.durationMs}ms
                          </span>
                        )}
                        <span className="text-[11px] font-mono text-slate-500 ml-auto flex items-center gap-1">
                          <Clock size={10} />
                          <span>{formatDateTimeSec(ev.createdAt)}</span>
                          <span className="text-slate-600 hidden sm:inline">({relativeTime(ev.createdAt)})</span>
                        </span>
                      </div>

                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-slate-100 break-words">{ev.title}</p>
                          {ev.summary && (
                            <p className="text-[11px] font-mono text-slate-400 mt-0.5 break-words">{ev.summary}</p>
                          )}
                        </div>

                        {ev.amount != null && Number(ev.amount) !== 0 && (() => {
                          const unappliedWallet = ev.category === "wallet" && ev.details?.status && ev.details.status !== "SUCCESS";
                          return (
                            <div className="flex-shrink-0 text-right font-mono">
                              <span className={`text-xs font-bold ${
                                unappliedWallet
                                  ? "text-slate-500 line-through"
                                  : ev.category === "wallet"
                                    ? Number(ev.amount) >= 0 ? "text-emerald-400" : "text-rose-400"
                                    : "text-slate-100"
                              }`}>
                                {!unappliedWallet && ev.category === "wallet" && Number(ev.amount) > 0 ? "+" : ""}
                                {formatCurrency(ev.amount)}
                              </span>
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                  </div>

                  {isOpen && (
                    <div onClick={(e) => e.stopPropagation()}>
                      <EventExpandedDetails ev={ev} />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* ── Footer Pagination ────────────────────────────────────────── */}
        <div className="px-5 py-2.5 border-t border-slate-800/80 bg-slate-950/60 flex-shrink-0">
          <Pagination
            page={page}
            totalPages={totalPages}
            total={total}
            pageSize={pageSize}
            onPage={setPage}
            onPageSize={(s) => { setPageSize(s); setPage(1); }}
          />
        </div>
      </div>
    </div>,
    document.body
  );
}
