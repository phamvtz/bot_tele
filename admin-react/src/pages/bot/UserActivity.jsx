import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, RefreshCw, ShoppingCart, Wallet, ArrowDownLeft, ArrowUpRight, RotateCcw, Search, Clock, ScrollText } from "lucide-react";
import { api } from "../../api/endpoints";
import Pagination from "../../components/Pagination";
import EmptyState from "../../components/EmptyState";
import UserLogsModal from "../../components/UserLogsModal";
import { formatCurrency, formatDate } from "../../utils/format";
import { useDebouncedValue } from "../../utils/useDebouncedValue";

// ── Config ─────────────────────────────────────────────────────────────────────
const ORDER_STATUS = {
  PENDING:   { label: "Chờ TT",   cls: "bg-gray-800/60 text-gray-400 border-gray-700/50" },
  PAID:      { label: "Đã TT",    cls: "bg-emerald-950/60 text-emerald-400 border-emerald-800/50" },
  DELIVERED: { label: "Hoàn thành", cls: "bg-blue-950/60 text-blue-400 border-blue-800/50" },
  CANCELED:  { label: "Đã hủy",   cls: "bg-red-950/60 text-red-400 border-red-800/50" },
};

const TX_CFG = {
  DEPOSIT:      { icon: ArrowDownLeft, color: "emerald", label: "Nạp ví",    bg: "bg-emerald-950/60", text: "text-emerald-400", border: "border-emerald-800/50" },
  PURCHASE:     { icon: ShoppingCart,  color: "purple",  label: "Mua hàng",  bg: "bg-purple-950/60",  text: "text-purple-400",  border: "border-purple-800/50" },
  REFUND:       { icon: RotateCcw,     color: "cyan",    label: "Hoàn tiền", bg: "bg-cyan-950/60",    text: "text-cyan-400",    border: "border-cyan-800/50" },
  ADMIN_ADD:    { icon: ArrowDownLeft, color: "blue",    label: "Admin cộng",bg: "bg-blue-950/60",    text: "text-blue-400",    border: "border-blue-800/50" },
  ADMIN_DEDUCT: { icon: ArrowUpRight,  color: "red",     label: "Admin trừ", bg: "bg-red-950/60",     text: "text-red-400",     border: "border-red-800/50" },
};

const PAYMENT_LABELS = { vietqr: "VietQR", wallet: "Ví", free: "Miễn phí" };

const VIP_BADGE = [null, "🥈", "⭐", "💎"];

// ── Components ────────────────────────────────────────────────────────────────
function Avatar({ user, telegramId }) {
  const name = user?.firstName || user?.username || telegramId || "?";
  const initials = name.slice(0, 2).toUpperCase();
  const colors = ["from-indigo-500 to-purple-600", "from-emerald-500 to-teal-600",
    "from-orange-500 to-amber-600", "from-pink-500 to-rose-600", "from-cyan-500 to-blue-600"];
  const colorClass = colors[(name.charCodeAt(0) || 0) % colors.length];
  return (
    <div className={`w-8 h-8 rounded-full bg-gradient-to-br ${colorClass} flex items-center justify-center flex-shrink-0 text-white font-bold text-xs`}>
      {initials}
    </div>
  );
}

function UserInfo({ user, telegramId }) {
  const display = user?.firstName || user?.username || `ID:${telegramId}`;
  const sub = user?.username ? `@${user.username}` : telegramId;
  const vip = user?.vipLevel;
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5">
        <span className="text-sm text-white font-medium truncate max-w-[120px]">{display}</span>
        {vip > 0 && VIP_BADGE[vip] && <span className="text-xs">{VIP_BADGE[vip]}</span>}
      </div>
      <div className="text-xs text-gray-500 truncate max-w-[120px]">{sub}</div>
    </div>
  );
}

function OrderStatusBadge({ status }) {
  const cfg = ORDER_STATUS[status] || { label: status, cls: "bg-gray-800/60 text-gray-400 border-gray-700/50" };
  return (
    <span className={`text-xs px-2 py-0.5 rounded border ${cfg.cls} whitespace-nowrap`}>{cfg.label}</span>
  );
}

function TxBadge({ txType }) {
  const cfg = TX_CFG[txType] || { label: txType, bg: "bg-gray-800/60", text: "text-gray-400", border: "border-gray-700/50", icon: Wallet };
  const Icon = cfg.icon;
  return (
    <span className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded border ${cfg.bg} ${cfg.text} ${cfg.border} whitespace-nowrap`}>
      <Icon size={10} />
      {cfg.label}
    </span>
  );
}

// ── Tabs config ───────────────────────────────────────────────────────────────
const ORDER_STATUS_TABS = [
  { value: "", label: "Tất cả" },
  { value: "PAID", label: "Đã thanh toán" },
  { value: "PENDING", label: "Chờ TT" },
  { value: "DELIVERED", label: "Hoàn thành" },
  { value: "CANCELED", label: "Đã hủy" },
];

const WALLET_TYPE_TABS = [
  { value: "", label: "Tất cả" },
  { value: "DEPOSIT", label: "Nạp ví" },
  { value: "PURCHASE", label: "Mua hàng" },
  { value: "ADMIN_ADD,ADMIN_DEDUCT", label: "Thủ công" },
  { value: "REFUND", label: "Hoàn tiền" },
];

// ── Main ───────────────────────────────────────────────────────────────────────
export default function UserActivity() {
  const [mainTab, setMainTab] = useState("order"); // "order" | "wallet"
  const [subFilter, setSubFilter] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(30);
  const [searchInput, setSearchInput] = useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);
  const [logsTarget, setLogsTarget] = useState(null);

  const queryParams = {
    type: mainTab,
    page, limit: pageSize,
    ...(search ? { search } : {}),
    ...(mainTab === "order" && subFilter ? { status: subFilter } : {}),
    ...(mainTab === "wallet" && subFilter ? { txType: subFilter } : {}),
  };

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ["user-activity", queryParams],
    queryFn: () => api.userActivity(queryParams),
    staleTime: 30_000,
  });

  const activities = data?.activities || [];
  const total = data?.total || 0;
  const totalPages = Math.ceil(total / pageSize) || 1;

  function switchMain(tab) {
    setMainTab(tab);
    setSubFilter("");
    setPage(1);
  }
  function switchSub(v) { setSubFilter(v); setPage(1); }

  function doSearch(e) {
    e.preventDefault();
    setPage(1);
  }

  const subTabs = mainTab === "order" ? ORDER_STATUS_TABS : WALLET_TYPE_TABS;

  return (
    <div className="space-y-4 pb-10">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="eyebrow text-slate-400">ANALYTICS // USER TIMELINE & ACTIVITY</span>
            <span className="w-1 h-1 rounded-full bg-slate-600" />
            <span className="text-[10px] font-mono text-cyan-400">REALTIME STREAM</span>
          </div>
          <h1 className="text-xl font-bold text-slate-100 tracking-tight flex items-center gap-2">
            Hoạt động người dùng
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-300 border border-indigo-500/25">
              {total} EVENTS
            </span>
          </h1>
          <p className="text-xs text-slate-400 mt-0.5 tracking-tight">
            Theo dõi dòng giao dịch mua hàng và biến động số dư ví nội bộ của người dùng theo thời gian thực
          </p>
        </div>
        <button
          onClick={() => refetch()}
          disabled={isFetching}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-900 border border-slate-800 text-xs font-mono text-slate-300 hover:text-white hover:bg-slate-800 transition-colors disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw size={12} className={isFetching ? "animate-spin text-indigo-400" : "text-slate-400"} />
          LÀM MỚI
        </button>
      </div>

      {/* Main Bento Card */}
      <div className="bento-card p-4 space-y-4">
        {/* Main tabs + Search */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-1.5 p-1 bg-slate-900/80 border border-slate-800/80 rounded-lg">
            <button
              onClick={() => switchMain("order")}
              className={`flex items-center gap-1.5 px-3 py-1 text-[11px] font-mono rounded-md transition-all cursor-pointer ${
                mainTab === "order"
                  ? "bg-indigo-600 text-white font-medium shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <ShoppingCart size={12} />
              ĐƠN HÀNG
            </button>
            <button
              onClick={() => switchMain("wallet")}
              className={`flex items-center gap-1.5 px-3 py-1 text-[11px] font-mono rounded-md transition-all cursor-pointer ${
                mainTab === "wallet"
                  ? "bg-indigo-600 text-white font-medium shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Wallet size={12} />
              GIAO DỊCH VÍ
            </button>
          </div>

          {/* Search form */}
          <form onSubmit={doSearch} className="flex items-center gap-2">
            <div className="relative">
              <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <input
                value={searchInput}
                onChange={(e) => { setSearchInput(e.target.value); setPage(1); }}
                placeholder="Mã đơn, Telegram ID, @user..."
                className="dev-input pl-7 pr-3 py-1 text-xs font-mono w-48"
              />
            </div>
            <button
              type="submit"
              className="px-3 py-1 text-xs font-mono bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 rounded-md transition-colors cursor-pointer"
            >
              TÌM
            </button>
            {searchInput && (
              <button
                type="button"
                onClick={() => { setSearchInput(""); setPage(1); }}
                className="text-[11px] font-mono text-slate-500 hover:text-rose-400 transition-colors cursor-pointer"
              >
                ✕ XÓA
              </button>
            )}
          </form>
        </div>

        {/* Sub-filter tabs */}
        <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-slate-800/60">
          {subTabs.map((t) => (
            <button
              key={t.value}
              onClick={() => switchSub(t.value)}
              className={`px-2.5 py-1 rounded-md text-[11px] font-mono border transition-all cursor-pointer ${
                subFilter === t.value
                  ? "bg-indigo-500/15 text-indigo-300 border-indigo-500/30 font-medium"
                  : "bg-slate-900/60 text-slate-400 border-slate-800 hover:text-slate-200 hover:bg-slate-800"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Feed List */}
        {isLoading ? (
          <div className="py-16 text-center text-xs font-mono text-slate-500 animate-pulse">
            ĐANG TẢI DÒNG HOẠT ĐỘNG THỜI GIAN THỰC...
          </div>
        ) : activities.length === 0 ? (
          <EmptyState icon={Activity} message="Không có hoạt động nào được ghi nhận" />
        ) : (
          <div>
            <div className="divide-y divide-slate-800/50">
              {activities.map((a) => (
                <div key={a.id} className="flex items-center gap-3 px-3 py-3 hover:bg-slate-800/25 transition-colors">
                  {/* Avatar + User info (click to view full user logs) */}
                  <button
                    type="button"
                    onClick={() => a.telegramId && setLogsTarget({ telegramId: a.telegramId, user: a.user })}
                    title="Xem chi tiết Logs 360° của người dùng này"
                    className="flex items-center gap-3 text-left hover:opacity-90 transition-opacity cursor-pointer"
                  >
                    <Avatar user={a.user} telegramId={a.telegramId} />
                    <UserInfo user={a.user} telegramId={a.telegramId} />
                  </button>

                  {/* Action details */}
                  <div className="flex-1 min-w-0 ml-1">
                    {a.type === "order" ? (
                      <div className="flex items-center gap-2 flex-wrap">
                        <ShoppingCart size={12} className="text-slate-500 flex-shrink-0" />
                        <span className="text-xs font-semibold text-slate-200 truncate max-w-[180px]">{a.productName}</span>
                        {a.quantity > 1 && <span className="text-[11px] font-mono text-slate-400">×{a.quantity}</span>}
                        {a.paymentMethod && (
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800">
                            {PAYMENT_LABELS[a.paymentMethod] || a.paymentMethod}
                          </span>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 flex-wrap">
                        <TxBadge txType={a.txType} />
                        {a.description && (
                          <span className="text-xs text-slate-400 truncate max-w-[200px]">
                            {String(a.description).slice(0, 50)}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Amount + status */}
                  <div className="flex flex-col items-end gap-1 flex-shrink-0">
                    <span className={`text-xs font-mono font-bold ${a.type === "order" ? "text-slate-100" : (a.amount >= 0 ? "text-emerald-400" : "text-rose-400")}`}>
                      {a.type === "wallet" && a.amount >= 0 ? "+" : ""}
                      {formatCurrency(Math.abs(a.amount || 0))}
                    </span>
                    {a.type === "order" ? (
                      <OrderStatusBadge status={a.status} />
                    ) : (
                      <span className="text-[10px] font-mono text-slate-500">{a.txType === "DEPOSIT" ? "PENDING→" : ""}{a.status}</span>
                    )}
                  </div>

                  {/* Time + Quick Logs button */}
                  <div className="flex-shrink-0 text-[11px] font-mono text-slate-500 whitespace-nowrap flex items-center gap-2 ml-2">
                    <span className="flex items-center gap-1">
                      <Clock size={10} />
                      {formatDate(a.createdAt)}
                    </span>
                    {a.telegramId && (
                      <button
                        type="button"
                        onClick={() => setLogsTarget({ telegramId: a.telegramId, user: a.user })}
                        title="Xem chi tiết Logs của user này"
                        className="p-1 rounded text-cyan-400 hover:bg-cyan-950/40 border border-transparent hover:border-cyan-800/40 transition-colors cursor-pointer"
                      >
                        <ScrollText size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="pt-3 border-t border-slate-800/60">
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
        )}
      </div>

      {logsTarget && (
        <UserLogsModal
          userIdentifier={logsTarget.telegramId}
          initialUser={logsTarget.user ? { ...logsTarget.user, telegramId: logsTarget.telegramId } : { telegramId: logsTarget.telegramId }}
          onClose={() => setLogsTarget(null)}
        />
      )}
    </div>
  );
}
