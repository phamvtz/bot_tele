import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Save, CheckCircle2, Plug, RefreshCw, AlertTriangle,
  KeyRound, Coins, DollarSign, Gift, Search, Copy, Check, EyeOff, Eye, Calculator,
  ArrowUp, ArrowDown, X, Plus, ChevronRight,
} from "lucide-react";
import { api } from "../api/endpoints";
import Pagination from "../components/Pagination";
import Modal from "../components/Modal";
import EmptyState from "../components/EmptyState";
import StatsCard from "../components/StatsCard";
import { formatDate } from "../utils/format";

const TABS = [
  { key: "connection", label: "Kết nối" },
  { key: "pricing", label: "Giá & giới hạn" },
  { key: "keys", label: "Key đã cấp" },
];

function fmtTokens(n) {
  const m = Number(n || 0) / 1e6;
  if (m >= 1000) return `${Number((m / 1000).toFixed(1))}B`;
  if (Number.isInteger(m)) return `${m}M`;
  return `${Number(m.toFixed(2))}M`;
}

const SOURCE_META = {
  GIFTCODE: { label: "Quà tặng", cls: "bg-pink-950/60 text-pink-300 border-pink-800/50" },
  PURCHASE: { label: "Đã mua", cls: "bg-emerald-950/60 text-emerald-300 border-emerald-800/50" },
  ADMIN:    { label: "Admin cấp", cls: "bg-violet-950/60 text-violet-300 border-violet-800/50" },
  REFERRAL: { label: "Mời bạn", cls: "bg-sky-950/60 text-sky-300 border-sky-800/50" },
};
function SourceBadge({ source }) {
  const m = SOURCE_META[source] || { label: source || "?", cls: "bg-white/[0.06] text-gray-400 border-white/[0.1]" };
  return <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium border ${m.cls}`}>{m.label}</span>;
}

// ── Các key gửi kèm khi Lưu tab "Kết nối" (token xử lý riêng) ──
const CONNECTION_KEYS = [
  "GPT2API_BASE", "GPT2API_USER_ID", "GPT2API_ENDPOINT", "GPT2API_MODELS",
  "GPT2API_FALLBACK_GROUPS", "GPT2API_DOC_URL", "GPT2API_USAGE_URL", "GPT2API_ENABLED",
  "GPT2API_PROFILE_GIFTCODE", "GPT2API_PROFILE_REFERRAL", "GPT2API_PROFILE_PURCHASE",
];

// Ba nguồn sinh ra key. Trước đây cả ba dùng chung "server đầu tiên đang bật",
// nên key tặng chạy đúng nhóm model đắt tiền mà khách phải trả tiền mới có.
const KEY_SOURCE_FIELDS = [
  {
    source: "giftcode", key: "GPT2API_PROFILE_GIFTCODE", label: "Key từ giftcode",
    hint: "Khách nhập mã quà tặng loại APIKEY. Miền quota, RPM và số ngày mặc định cũng lấy theo server này.",
  },
  {
    source: "referral", key: "GPT2API_PROFILE_REFERRAL", label: "Key quà mời bạn",
    hint: "Cấp cho cả người mời lẫn người được mời, cùng một server.",
  },
  {
    source: "purchase", key: "GPT2API_PROFILE_PURCHASE", label: "Đơn mua — chỉ đơn cũ",
    // Nói thẳng phạm vi hẹp: bot ghi server vào MỌI đơn mua mới (kể cả shop một
    // server), nên ô này chỉ chạm tới đơn tạo trước khi có tính năng nhiều server.
    // Ghi "mặc định cho đơn mua" là nói dối — admin đổi xong không thấy gì đổi.
    hint: "Hiếm khi dùng: đơn mua mới luôn tự mang server, nên ô này chỉ áp dụng cho đơn cũ tạo trước khi shop tách nhiều server mà chưa giao xong.",
  },
];

function Field({ label, hint, children }) {
  return (
    <div>
      <label className="text-xs font-medium text-gray-400 block mb-1.5 uppercase tracking-wide">{label}</label>
      {children}
      {hint && <p className="text-xs text-gray-600 mt-1">{hint}</p>}
    </div>
  );
}

// ── Chọn nhóm fallback (model groups) khi tạo key ──
// Rỗng = "tự động": bot tự lấy TẤT CẢ nhóm của tài khoản (kể cả nhóm thêm sau).
// Chọn tay = đúng danh sách đó + theo thứ tự ưu tiên (fallback_order).
function FallbackGroupsPicker({ value, onChange, testGroups, compact = false, label = "Nhóm fallback (model groups)" }) {
  const selected = String(value || "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["gpt2api-model-groups"],
    queryFn: () => api.gpt2apiModelGroups(),
    staleTime: 60_000,
  });
  // Ưu tiên danh sách từ API; nếu chưa lấy được thì dùng kết quả "Kiểm tra kết nối".
  const groups = (data?.ok && data.groups?.length ? data.groups : testGroups) || [];
  const byId = Object.fromEntries(groups.map((g) => [g.id, g]));
  const nameOf = (id) => byId[id]?.name || id;
  const unselected = groups.filter((g) => !selected.includes(g.id));
  const failed = isError || (data && !data.ok);

  const setList = (ids) => onChange(ids.join(","));
  const add = (id) => setList([...selected, id]);
  const remove = (id) => setList(selected.filter((x) => x !== id));
  function move(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= selected.length) return;
    const next = [...selected];
    [next[i], next[j]] = [next[j], next[i]];
    setList(next);
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <label className={`font-medium uppercase tracking-wide ${compact ? "text-[11px] text-gray-500" : "text-xs text-gray-400"}`}>{label}</label>
        {/* Trong card server, nút "Tải lại" của 3 picker lồng nhau chỉ là nhiễu —
            danh sách nhóm dùng chung cache, tải lại ở khối trên là đủ. */}
        {!compact && (
          <button type="button" onClick={() => refetch()} disabled={isFetching}
            className="text-[11px] text-gray-500 hover:text-gray-300 flex items-center gap-1 disabled:opacity-50">
            <RefreshCw size={11} className={isFetching ? "animate-spin" : ""} /> Tải lại
          </button>
        )}
      </div>

      {isLoading ? (
        <p className="text-xs text-gray-500 py-2">Đang lấy danh sách nhóm từ GPT2API…</p>
      ) : failed ? (
        <div className="space-y-2">
          <div className="rounded-lg border border-amber-800/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
            Chưa lấy được danh sách nhóm{data?.error || error?.message ? ` (${data?.error || error?.message})` : ""}.
            Lưu kết nối rồi bấm "Tải lại", hoặc nhập tay ID cách nhau bằng dấu phẩy:
          </div>
          <input value={value} onChange={(e) => onChange(e.target.value)}
            className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="(trống = tất cả)" />
        </div>
      ) : (
        <div className="space-y-2.5">
          {selected.length === 0 ? (
            // Trong card server, "trống" KHÔNG có nghĩa là tất cả nhóm — nó kế thừa
            // danh sách chung ở trên. Nói nhầm chỗ này là admin bật nhầm server
            // trùng hệt server khác mà không biết.
            compact ? (
              <div className="rounded-lg border border-amber-800/40 bg-amber-950/25 px-3 py-2 text-xs text-amber-300/90">
                Đang trống → <b>kế thừa danh sách chung</b> ở khối "Thông tin kết nối".
                Server nào cũng để trống thì chúng giống hệt nhau — khách chọn cái nào cũng như nhau.
              </div>
            ) : (
              <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-xs text-gray-400">
                <b className="text-gray-200">Tự động</b> — bot dùng cả {groups.length} nhóm của tài khoản (thứ tự A→Z).
                Nhóm mới thêm trên GPT2API cũng tự vào.
              </div>
            )
          ) : (
            <div className="rounded-lg border border-white/[0.08] overflow-hidden">
              {selected.map((id, i) => (
                <div key={id}
                  className={`flex items-center gap-2 px-3 py-2 text-sm ${i > 0 ? "border-t border-white/[0.05]" : ""} ${byId[id] ? "" : "bg-amber-950/20"}`}>
                  <span className="text-xs text-gray-500 w-4 tabular-nums">{i + 1}</span>
                  <span className="flex-1 text-gray-200 truncate" title={id}>
                    {nameOf(id)}
                    {!byId[id] && <span className="text-amber-400 text-[11px] ml-1">(không còn trong tài khoản?)</span>}
                  </span>
                  <button type="button" onClick={() => move(i, -1)} disabled={i === 0}
                    className="p-1 text-gray-500 hover:text-white disabled:opacity-20"><ArrowUp size={13} /></button>
                  <button type="button" onClick={() => move(i, 1)} disabled={i === selected.length - 1}
                    className="p-1 text-gray-500 hover:text-white disabled:opacity-20"><ArrowDown size={13} /></button>
                  <button type="button" onClick={() => remove(id)}
                    className="p-1 text-gray-500 hover:text-red-400"><X size={13} /></button>
                </div>
              ))}
            </div>
          )}

          {unselected.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {unselected.map((g) => (
                <button key={g.id} type="button" onClick={() => add(g.id)} title={g.id}
                  className="text-xs px-2 py-1 rounded-md border bg-white/[0.04] text-gray-400 border-white/[0.08] hover:bg-white/[0.08] hover:text-white transition-colors flex items-center gap-1">
                  <Plus size={11} /> {g.name || g.id}
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center gap-3 text-[11px]">
            {selected.length > 0 && (
              <button type="button" onClick={() => onChange("")} className="text-gray-500 hover:text-gray-300">↺ Về tự động</button>
            )}
            {selected.length < groups.length && groups.length > 0 && (
              <button type="button" onClick={() => setList(groups.map((g) => g.id))} className="text-gray-500 hover:text-gray-300">
                Chọn hết {groups.length} nhóm
              </button>
            )}
            <span className="text-gray-600 ml-auto">
              {selected.length > 0 ? `Đã chọn ${selected.length}/${groups.length} — theo thứ tự ưu tiên` : `${groups.length} nhóm khả dụng`}
            </span>
          </div>
        </div>
      )}
      {!compact && (
        <p className="text-xs text-gray-600 mt-1.5">
          Gửi kèm mỗi key làm <code>fallback_allowed_groups</code> + <code>fallback_order</code>. Lưu xong áp dụng ngay cho key mới.
        </p>
      )}
    </div>
  );
}

// ── Ô số cho knob riêng của từng server. Trống = KẾ THỪA cấu hình chung ──
// placeholder hiện giá trị đang thật sự áp dụng, để admin biết bỏ trống thì được gì.
function KnobField({ label, value, onChange, placeholder, hint, type = "number", step }) {
  return (
    <div>
      <label className="text-[11px] font-medium text-gray-500 block mb-1">{label}</label>
      <input type={type} step={step} value={value ?? ""} onChange={(e) => onChange(e.target.value)}
        className="w-full glass-input rounded-lg px-2.5 py-1.5 text-sm"
        placeholder={placeholder === undefined || placeholder === null ? "kế thừa" : String(placeholder)} />
      {hint && <p className="text-[10px] text-gray-600 mt-0.5">{hint}</p>}
    </div>
  );
}

/**
 * Danh sách "server" — cùng một kết nối GPT2API ở trên, khác nhau ở nhóm fallback
 * và bộ giá. Danh sách rỗng = shop chạy một server (bot bỏ qua bước chọn server,
 * luồng mua y như trước), nên phải có nút seed rõ ràng chứ không tự tạo ngầm.
 */
function ServersSection({ profiles, setProfiles, effective, shopGroups, maxProfiles, testGroups }) {
  const list = profiles || [];
  const effById = Object.fromEntries((effective || []).map((e) => [e.id, e]));
  // Mở một server tại một thời điểm. Mở hết cùng lúc thì 3 bộ chọn nhóm chồng lên
  // nhau đẩy trang dài ~2000px và không so sánh được server nào với server nào.
  const [openId, setOpenId] = useState(null);

  // Cùng queryKey với FallbackGroupsPicker → dùng chung cache, không thêm request.
  // Cần ở đây để hàng thu gọn hiện được TÊN nhóm thay vì id băm.
  const { data: groupData } = useQuery({
    queryKey: ["gpt2api-model-groups"],
    queryFn: () => api.gpt2apiModelGroups(),
    staleTime: 60_000,
  });
  const allGroups = (groupData?.ok && groupData.groups?.length ? groupData.groups : testGroups) || [];
  const groupName = (id) => allGroups.find((g) => g.id === id)?.name || id;

  const upd = (i, key, val) => setProfiles(list.map((p, j) => (j === i ? { ...p, [key]: val } : p)));
  const remove = (i) => setProfiles(list.filter((_, j) => j !== i));
  function add() {
    // id = max + 1, KHÔNG phải length + 1: xoá server giữa chừng rồi thêm lại sẽ
    // trùng id với server cũ, mà id nằm trong callback data và trong đơn đã lưu.
    const nextId = list.reduce((mx, p) => Math.max(mx, Number(p.id) || 0), 0) + 1;
    setProfiles([...list, { id: nextId, name: `Server ${nextId}`, enabled: false, fallbackGroups: [] }]);
    setOpenId(nextId); // mở luôn cái vừa thêm — không ai thêm server rồi để đó
  }

  if (!list.length) {
    return (
      <div className="glass rounded-xl p-5 space-y-3">
        <h2 className="text-sm font-semibold text-white">Server (nhóm fallback riêng)</h2>
        <p className="text-xs text-gray-400 leading-relaxed">
          Đang chạy <b className="text-gray-200">một server</b> — mọi key dùng nhóm fallback chung ở trên và khách
          không phải chọn gì khi mua. Tách thành nhiều server nếu muốn bán vài gói nhóm model khác nhau,
          mỗi cái một giá.
        </p>
        <button type="button" onClick={() => setProfiles([
          // Server đầu giữ nguyên nhóm fallback đang dùng → khách đang mua dở không
          // bị đổi sang nhóm khác giữa chừng.
          { id: 1, name: "Server 1", enabled: true, fallbackGroups: shopGroups || [] },
        ])}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-white/[0.06] text-gray-200 border border-white/[0.08] rounded-lg text-xs font-medium hover:bg-white/[0.1] transition-colors">
          <Plus size={12} /> Tách thành nhiều server
        </button>
      </div>
    );
  }

  const onCount = list.filter((p) => p.enabled !== false).length;

  return (
    <div className="glass rounded-xl p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Server</h2>
          <p className="text-xs text-gray-500 mt-0.5">Khác nhóm model fallback, bộ giá hoặc cổng API riêng (Claude Server, Codex...)</p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <span className="text-[11px] text-gray-500 tabular-nums">{onCount}/{list.length} đang bật</span>
          {list.length < (maxProfiles || 6) && (
            <button type="button" onClick={add}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.06] border border-white/[0.08] text-xs text-gray-300 hover:bg-white/[0.1] transition-colors">
              <Plus size={12} /> Thêm
            </button>
          )}
        </div>
      </div>

      <div className="rounded-xl border border-white/[0.08] overflow-hidden divide-y divide-white/[0.06]">
      {list.map((p, i) => {
        const e = effById[p.id] || {};
        const on = p.enabled !== false;
        const open = openId === p.id;
        const own = p.fallbackGroups || [];
        return (
          <div key={p.id} className={open ? "bg-white/[0.015]" : ""}>
            {/* Hàng thu gọn — mang đúng thứ KHÁC NHAU giữa các server: nhóm và giá.
                Nhìn một cái là biết server nào ra server nào, khỏi phải mở từng cái. */}
            <div onClick={() => setOpenId(open ? null : p.id)}
              className={`flex items-center gap-3 px-3.5 py-3 cursor-pointer transition-colors ${open ? "" : "hover:bg-white/[0.025]"}`}>
              <ChevronRight size={13} className={`flex-shrink-0 transition-transform ${open ? "rotate-90 text-gray-400" : "text-gray-600"}`} />
              <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${on ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,.7)]" : "bg-gray-600"}`} />
              <span className={`text-sm font-medium w-28 flex-shrink-0 truncate ${on ? "text-gray-100" : "text-gray-400"}`}>
                {p.name || `Server ${p.id}`}
              </span>

              <div className="flex-1 flex items-center gap-1 min-w-0 overflow-hidden">
                {p.base && (
                  <span title={`Cổng riêng: ${p.base}`}
                    className="px-1.5 py-0.5 rounded text-[10px] bg-purple-950/60 text-purple-300 border border-purple-700/40 whitespace-nowrap">
                    🌐 Cổng riêng
                  </span>
                )}
                {own.length === 0 ? (
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-950/50 text-amber-400 border border-amber-800/40 whitespace-nowrap">
                    chưa chọn nhóm → kế thừa danh sách chung
                  </span>
                ) : (
                  <>
                    {own.slice(0, 3).map((id) => (
                      <span key={id} title={groupName(id)}
                        className="px-1.5 py-0.5 rounded text-[10px] bg-white/[0.06] text-gray-400 border border-white/[0.07] truncate max-w-[110px]">
                        {groupName(id)}
                      </span>
                    ))}
                    {own.length > 3 && <span className="text-[10px] text-gray-600 whitespace-nowrap">+{own.length - 3}</span>}
                  </>
                )}
              </div>

              <span className={`text-xs tabular-nums flex-shrink-0 ${on ? "text-gray-400" : "text-gray-600"}`}>
                ${p.usdPerMtoken ?? e.usdPerMtoken ?? "—"}<span className={on ? "text-gray-600" : "text-gray-700"}>/1M</span>
              </span>

              {/* Gạt công tắc KHÔNG được kéo theo đóng/mở hàng. */}
              <label onClick={(ev) => ev.stopPropagation()}
                className="relative inline-flex items-center cursor-pointer flex-shrink-0" title={on ? "Đang bật" : "Đang tắt"}>
                <input type="checkbox" className="sr-only peer" checked={on}
                  onChange={(ev) => upd(i, "enabled", ev.target.checked)} />
                <div className="w-9 h-5 bg-white/[0.15] rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-primary-500" />
              </label>
            </div>

            {open && (
            <div className="px-3.5 pb-4 pt-3 space-y-4 border-t border-white/[0.05]">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] font-medium text-gray-500 block mb-1">Tên hiện cho khách</label>
                <input value={p.name ?? ""} onChange={(ev) => upd(i, "name", ev.target.value)}
                  className="w-full glass-input rounded-lg px-2.5 py-1.5 text-sm" placeholder={`Server ${p.id}`} />
              </div>
              <div>
                <label className="text-[11px] font-medium text-gray-500 block mb-1">
                  Ghi chú <span className="text-gray-700">— trống = ẩn</span>
                </label>
                <input value={p.note ?? ""} onChange={(ev) => upd(i, "note", ev.target.value)}
                  className="w-full glass-input rounded-lg px-2.5 py-1.5 text-sm" placeholder="VD: nhanh nhất, ưu tiên Opus" />
              </div>
            </div>

            <FallbackGroupsPicker
              compact
              label="Nhóm fallback riêng"
              value={own.join(",")}
              onChange={(v) => upd(i, "fallbackGroups", v.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))}
              testGroups={testGroups} />

            <div>
              <label className="text-[11px] font-medium text-gray-500 uppercase tracking-wide block mb-1.5">
                Cổng kết nối API riêng <span className="text-gray-700 normal-case tracking-normal">— trống = dùng kết nối chung ở trên</span>
              </label>
              <div className="grid grid-cols-3 gap-2.5">
                <KnobField label="Base URL riêng" type="text" value={p.base}
                  placeholder={e.base || "https://..."} onChange={(v) => upd(i, "base", v)} hint="VD: https://api.server2.com" />
                <KnobField label="Admin Token riêng" type="password" value={p.adminToken}
                  placeholder={e.hasAdminToken ? "•••••••••••• (đã cấu hình)" : "kế thừa chung"} onChange={(v) => upd(i, "adminToken", v)} hint="Token quản trị của server này" />
                <KnobField label="User ID riêng" type="text" value={p.userId}
                  placeholder={e.userId || "kế thừa chung"} onChange={(v) => upd(i, "userId", v)} hint="ID user trên gateway riêng" />
              </div>
            </div>

            <div>
              <label className="text-[11px] font-medium text-gray-500 uppercase tracking-wide block mb-1.5">
                Giá riêng <span className="text-gray-700 normal-case tracking-normal">— trống = theo cấu hình chung</span>
              </label>
              <div className="grid grid-cols-3 gap-2.5">
                <KnobField label="$ / 1M token" step="0.001" value={p.usdPerMtoken}
                  placeholder={e.usdPerMtoken} onChange={(v) => upd(i, "usdPerMtoken", v)} />
                <KnobField label="RPM mặc định" value={p.rpm} placeholder={e.rpm} onChange={(v) => upd(i, "rpm", v)} />
                <KnobField label="Trần mua (triệu)" value={p.maxBuyM} placeholder={e.maxBuyM} onChange={(v) => upd(i, "maxBuyM", v)} />
              </div>
            </div>

            <details className="group">
              <summary className="cursor-pointer text-[11px] text-gray-500 hover:text-gray-300 flex items-center gap-1 select-none">
                <ChevronRight size={11} className="transition-transform group-open:rotate-90" />
                Tuỳ chọn nâng cao (trống = kế thừa "Giá &amp; giới hạn" chung)
              </summary>
              <div className="mt-3 space-y-2.5">
                <div className="grid grid-cols-4 gap-2.5">
                  <KnobField label="Số ngày mặc định" value={p.validDays} placeholder={e.validDays} onChange={(v) => upd(i, "validDays", v)} />
                  <KnobField label="TPM" value={p.tpm} onChange={(v) => upd(i, "tpm", v)} />
                  <KnobField label="RPM gồm sẵn" value={p.rpmIncluded} onChange={(v) => upd(i, "rpmIncluded", v)} />
                  <KnobField label="Quy đổi quota" step="0.01" value={p.quotaRefPrice}
                    placeholder={e.quotaRefPrice} onChange={(v) => upd(i, "quotaRefPrice", v)} />
                </div>
                <div className="grid grid-cols-3 gap-2.5">
                  <KnobField label="Phụ phí RPM (%)" step="0.1" value={p.rpmSurchargePct} onChange={(v) => upd(i, "rpmSurchargePct", v)} />
                  <KnobField label="Phụ phí ngày từ ngày 2 (%)" step="0.1" value={p.daySurchargePct} onChange={(v) => upd(i, "daySurchargePct", v)} />
                  <KnobField label="Hệ số vĩnh viễn" step="0.1" value={p.noExpiryMult} onChange={(v) => upd(i, "noExpiryMult", v)} />
                </div>
                <div className="grid grid-cols-3 gap-2.5">
                  <KnobField label="Gói token (triệu)" type="text" value={p.buyPresetsM}
                    onChange={(v) => upd(i, "buyPresetsM", v)} hint="VD: 100, 200, 400" />
                  <KnobField label="Gói RPM" type="text" value={p.rpmPresets} onChange={(v) => upd(i, "rpmPresets", v)} />
                  <KnobField label="Gói số ngày" type="text" value={p.daysPresets} onChange={(v) => upd(i, "daysPresets", v)} />
                </div>
                <div className="grid grid-cols-3 gap-2.5">
                  <KnobField label="Quota quà: min (triệu)" value={p.freeMinM} onChange={(v) => upd(i, "freeMinM", v)} />
                  <KnobField label="Quota quà: max (triệu)" value={p.freeMaxM} onChange={(v) => upd(i, "freeMaxM", v)} />
                  <KnobField label="Quota quà: alpha" step="0.1" value={p.freeAlpha} onChange={(v) => upd(i, "freeAlpha", v)} />
                </div>
                <Field label="Models riêng" hint="Trống = dùng Models chung ở trên.">
                  <textarea value={typeof p.models === "string" ? p.models : (p.models || []).join(", ")}
                    onChange={(ev) => upd(i, "models", ev.target.value)} rows={2}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono resize-none"
                    placeholder="claude-opus-5, claude-sonnet-5" />
                </Field>
              </div>
            </details>

            {/* Xoá nằm CUỐI thân mở rộng, không phải cạnh công tắc ở hàng thu gọn —
                nút xoá sát nút bật/tắt là công thức bấm nhầm mất cấu hình. */}
            <div className="flex justify-end pt-1">
              <button type="button" onClick={() => { remove(i); setOpenId(null); }}
                className="text-[11px] text-gray-600 hover:text-red-400 transition-colors">
                Xoá server này
              </button>
            </div>
            </div>
            )}
          </div>
        );
      })}
      </div>

      <p className="text-[11px] text-gray-600">
        {onCount > 1
          ? <>Khách sẽ thấy thêm <b className="text-gray-500">bước chọn server</b> khi mua key.</>
          : <>Chỉ còn <b className="text-gray-500">một</b> server đang bật thì bot bỏ luôn bước chọn server — khách mua như cũ.</>}
      </p>
    </div>
  );
}

// ─────────────────────────── Tab: Kết nối ───────────────────────────
/**
 * Nguồn key → server nào. Tách ra khỏi ServersSection vì đây là câu hỏi khác:
 * ServersSection định nghĩa CÁC server, khối này quyết định ai dùng server nào.
 */
function KeySourceRouting({ f, set, servers, applied, unsaved }) {
  const enabledCount = servers.filter((s) => s.enabled).length;
  const firstEnabled = servers.find((s) => s.enabled);
  const byId = (id) => servers.find((x) => x.id === id);
  const nameOf = (id) => byId(id)?.name || `#${id}`;

  return (
    <div className="glass rounded-xl p-5 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-white">Nguồn key dùng server nào</h2>
        <p className="text-xs text-gray-500 mt-1">
          Để trống = server đầu tiên đang bật
          {firstEnabled && <span className="text-gray-400"> (hiện là “{firstEnabled.name}”)</span>}.
          Mẹo: tạo một server riêng gắn nhóm model rẻ, <b>tắt bán</b> nó để khách không thấy trong
          menu mua, rồi trỏ giftcode và quà mời bạn vào đó — key tặng vẫn cấp được bình thường.
        </p>
      </div>

      {servers.length < 2 && (
        <p className="text-xs text-amber-400">
          Shop mới có {servers.length} server nên mọi nguồn đều dùng chung nó. Thêm server ở khối
          bên trên trước đã.
        </p>
      )}

      <div className="space-y-3">
        {KEY_SOURCE_FIELDS.map(({ source, key, label, hint }) => {
          const val = String(f(key) ?? "");
          const appliedId = applied[source] ?? null;
          // Id còn sót lại sau khi admin xoá server: backend bỏ qua nó, nhưng nếu
          // không render một <option> khớp thì <select> hiện TRỐNG TRƠN (React đặt
          // value không khớp → selectedIndex = -1), đọc như UI hỏng.
          const orphan = val && !servers.some((s) => String(s.id) === val);
          const isNew = !!byId(Number(val))?.isNew;
          return (
            <div key={key}>
              <label className="text-xs font-medium text-gray-400 block mb-1.5 uppercase tracking-wide">{label}</label>
              <select value={val} onChange={(e) => set(key, e.target.value)}
                className="w-full glass-input rounded-lg px-3 py-2 text-sm">
                <option value="">— Server đầu tiên đang bật —</option>
                {servers.map((s) => (
                  <option key={s.id} value={String(s.id)}>
                    {s.name}{s.enabled ? "" : " (đang tắt bán)"}{s.isNew ? " • chưa lưu" : ""}
                  </option>
                ))}
                {orphan && <option value={val}>#{val} — server đã xoá</option>}
              </select>
              <p className="text-xs text-gray-600 mt-1">
                {hint}
                {orphan && (
                  <span className="text-amber-400"> Server đã chọn không còn tồn tại — đang dùng server mặc định.
                    {" "}Chọn lại rồi bấm Lưu để dọn.</span>
                )}
                {isNew && (
                  <span className="text-amber-400"> Server này chưa được lưu — bấm Lưu để định tuyến có hiệu lực.</span>
                )}
                {!val && appliedId && <span className="text-gray-500"> Đang áp dụng: {nameOf(appliedId)}.</span>}
              </p>
            </div>
          );
        })}
      </div>

      {unsaved && (
        <p className="text-xs text-amber-400">
          Danh sách server ở trên đang có thay đổi chưa lưu. Bấm <b>Lưu</b> một lần là cả server lẫn
          định tuyến cùng ghi xuống.
        </p>
      )}

      {enabledCount === 0 && (
        <p className="text-xs text-red-400">
          Không có server nào đang bật bán. Key tặng vẫn cấp được nếu bạn trỏ chúng vào một server
          cụ thể ở trên, nhưng khách không mua được key mới.
        </p>
      )}
    </div>
  );
}

function ConnectionTab() {
  const [form, setForm] = useState({});
  const [tokenInput, setTokenInput] = useState("");
  const [saved, setSaved] = useState(false);
  const [noChange, setNoChange] = useState(false);
  const [groups, setGroups] = useState(null);
  // null = admin CHƯA đụng tới danh sách server → không gửi lên khi Lưu. Mảng rỗng
  // là trạng thái hợp lệ khác hẳn (xoá hết server = quay về chế độ một server).
  const [profiles, setProfiles] = useState(null);
  const qc = useQueryClient();

  const { data, isLoading } = useQuery({ queryKey: ["gpt2api-config"], queryFn: api.gpt2apiConfig });
  const config = data?.config || {};
  const eff = data?.effective || {};

  // KHÔNG reset `form` mỗi khi query refetch (focus cửa sổ, sau "Kiểm tra kết
  // nối"…). Trước đây làm vậy → admin chọn nhóm xong, chuyển tab qua xpiki rồi
  // quay lại là mất sạch lựa chọn, bấm Lưu ra payload rỗng mà vẫn báo "Đã lưu".
  // `f()` đã tự rơi về config/eff khi `form` chưa có key. Chỉ dọn `form` sau khi
  // lưu THẬT (saveMut.onSuccess).

  // Giá trị đang thật sự áp dụng (từ ENV/mặc định) khi bảng Setting để trống —
  // đổ vào ô để admin thấy hết cấu hình hiện tại. `endpoint` để placeholder (nó
  // tự suy ra khi trống). `token` không bao giờ đổ nguyên văn.
  const EFF_FOR_KEY = {
    GPT2API_BASE: eff.base,
    GPT2API_USER_ID: eff.userId,
    GPT2API_MODELS: (eff.models || []).join(", "),
    GPT2API_FALLBACK_GROUPS: (eff.fallbackGroups || []).join(", "),
    GPT2API_DOC_URL: eff.docUrl,
    GPT2API_USAGE_URL: eff.usageUrl,
  };
  const f = (key) => {
    if (form[key] != null) return form[key];
    if (config[key] != null && config[key] !== "") return config[key];
    return EFF_FOR_KEY[key] ?? "";
  };
  const set = (key, val) => setForm((p) => ({ ...p, [key]: val }));

  const enabledRaw = form.GPT2API_ENABLED ?? config.GPT2API_ENABLED;
  const enabled = enabledRaw == null || enabledRaw === ""
    ? (data?.enabled ?? true)
    : String(enabledRaw).toLowerCase() !== "false";

  const saveMut = useMutation({
    mutationFn: api.updateGpt2apiConfig,
    onSuccess: () => {
      setForm({});
      setTokenInput("");
      // Về null để đọc lại bản server đã chuẩn hoá (id có thể bị cấp lại).
      setProfiles(null);
      qc.invalidateQueries({ queryKey: ["gpt2api-config"] });
      qc.invalidateQueries({ queryKey: ["gpt2api-model-groups"] });
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    },
  });

  const testMut = useMutation({
    mutationFn: api.testGpt2api,
    onSuccess: (res) => {
      if (res?.ok && Array.isArray(res.groups)) setGroups(res.groups);
      qc.invalidateQueries({ queryKey: ["gpt2api-model-groups"] });
    },
  });

  // Danh sách server cho dropdown định tuyến. Phải đọc STATE ĐANG SỬA, không phải
  // `effectiveProfiles` từ server: admin vừa thêm server "Miễn phí" mà dropdown
  // chưa có nó thì hướng dẫn ngay trong khối ("thêm server ở khối bên trên") hoá
  // ra sai, và không ai đoán được là phải Lưu rồi mở lại mới chọn được.
  const savedProfiles = data?.effectiveProfiles || [];
  const savedIds = new Set(savedProfiles.map((s) => Number(s.id)));
  const routingServers = profiles === null
    ? savedProfiles
    : profiles.map((p) => ({
      id: Number(p.id),
      name: String(p.name || "").trim() || `Server ${p.id}`,
      enabled: p.enabled !== false,
      // Server chưa từng lưu → định tuyến vào nó chưa có hiệu lực cho tới khi Lưu.
      isNew: !savedIds.has(Number(p.id)),
    }));

  function saveConnection() {
    // Chỉ gửi ô admin THẬT SỰ sửa (có trong `form`). Ô hiển thị giá trị kế thừa
    // từ ENV mà không đụng vào thì không ghi đè vào DB. Xoá trắng ô = gửi "" =
    // về mặc định.
    const payload = {};
    for (const k of CONNECTION_KEYS) {
      if (k in form) payload[k] = String(form[k] ?? "");
    }
    const tok = tokenInput.trim();
    if (tok) payload.GPT2API_ADMIN_TOKEN = tok;
    // Gửi MẢNG — backend tự chuẩn hoá + serialize (String(mảng) sẽ hỏng dữ liệu).
    if (profiles !== null) payload.GPT2API_PROFILES = profiles;

    // Dọn định tuyến trỏ tới server VỪA BỊ XOÁ trong cùng lần lưu này. Để lại thì
    // id mồ côi nằm im trong Setting, và vì `add()` cấp id = max+1, xoá server id
    // lớn nhất rồi thêm cái mới sẽ tái dùng đúng id đó → định tuyến cũ âm thầm
    // sống lại và trỏ key tặng vào một server hoàn toàn khác.
    if (profiles !== null) {
      const liveIds = new Set(routingServers.map((s) => String(s.id)));
      for (const { key } of KEY_SOURCE_FIELDS) {
        const cur = String(f(key) ?? "");
        if (cur && !liveIds.has(cur)) payload[key] = "";
      }
    }

    if (!Object.keys(payload).length) { setNoChange(true); setTimeout(() => setNoChange(false), 2500); return; }
    saveMut.mutate(payload);
  }

  if (isLoading) return <div className="py-16 text-center text-sm text-gray-400">Đang tải cấu hình...</div>;

  return (
    // max-w-3xl chứ không phải 2xl: hàng server thu gọn cần chỗ cho tên + chip
    // nhóm + giá + công tắc trên một dòng, hẹp quá là chip bị cắt hết.
    <div className="max-w-3xl space-y-5">
      {saved && (
        <div className="flex items-center gap-1.5 text-sm text-emerald-400"><CheckCircle2 size={14} /> Đã lưu</div>
      )}
      {noChange && (
        <div className="flex items-center gap-1.5 text-sm text-gray-400"><AlertTriangle size={14} /> Chưa có ô nào thay đổi — không lưu gì</div>
      )}

      <div className="glass rounded-xl p-4 flex items-center justify-between">
        <div>
          <p className="text-sm font-medium text-gray-200">Bật cửa hàng API key</p>
          <p className="text-xs text-gray-500 mt-0.5">Tắt = ẩn nút "Tạo API key" + chặn giftcode APIKEY</p>
        </div>
        <label className="relative inline-flex items-center cursor-pointer">
          <input type="checkbox" className="sr-only peer" checked={enabled}
            onChange={(e) => set("GPT2API_ENABLED", e.target.checked ? "true" : "false")} />
          <div className="w-9 h-5 bg-white/[0.15] rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-primary-500" />
        </label>
      </div>

      <div className="glass rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">Thông tin kết nối</h2>

        <Field label="Base URL" hint="Admin Public API của GPT2API, kết thúc bằng /api/admin-pub">
          <input value={f("GPT2API_BASE")} onChange={(e) => set("GPT2API_BASE", e.target.value)}
            className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="https://api.xpiki.com/api/admin-pub" />
        </Field>

        <Field label="Admin token (adm_*)"
          hint={data?.tokenConfigured
            ? `Đang lưu: ${config.GPT2API_ADMIN_TOKEN || "•••"} — để trống nếu không đổi`
            : "Token có scope key:write + key:read. Coi như mật khẩu."}>
          <input type="password" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)}
            className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
            placeholder={data?.tokenConfigured ? "••••••••••••  (để trống = giữ nguyên)" : "adm_..."} />
        </Field>

        <Field label="User ID" hint="user_id sở hữu key sinh ra (tài khoản shop)">
          <input value={f("GPT2API_USER_ID")} onChange={(e) => set("GPT2API_USER_ID", e.target.value)}
            className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="386572b4-4ea5-4d07-..." />
        </Field>

        <Field label="Model endpoint"
          hint={`Endpoint khách gọi model. Để trống = suy ra: ${data?.derivedEndpoint || "<origin>/v1"}`}>
          <input value={f("GPT2API_ENDPOINT")} onChange={(e) => set("GPT2API_ENDPOINT", e.target.value)}
            className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
            placeholder={data?.derivedEndpoint || "https://api.xpiki.com/v1"} />
        </Field>

        <Field label="Models" hint="Phân cách bằng dấu phẩy/xuống dòng. Gửi kèm key làm allowed_models + hiện trong hướng dẫn.">
          <textarea value={f("GPT2API_MODELS")} onChange={(e) => set("GPT2API_MODELS", e.target.value)} rows={3}
            className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono resize-none"
            placeholder="claude-opus-5, claude-sonnet-5, claude-haiku-4-5" />
        </Field>

        <FallbackGroupsPicker
          // Khi đã tách server, danh sách này là MẶC ĐỊNH cho server nào không tự
          // chọn. Không nói rõ thì admin tưởng nó vẫn quyết định mọi key.
          label={(profiles ?? data?.profiles ?? []).length
            ? "Nhóm fallback chung (mặc định cho server không tự chọn)"
            : "Nhóm fallback (model groups)"}
          value={f("GPT2API_FALLBACK_GROUPS")}
          onChange={(v) => set("GPT2API_FALLBACK_GROUPS", v)}
          testGroups={groups} />

        <div className="grid grid-cols-2 gap-3">
          <Field label="Link tài liệu" hint="Nút 'Tài liệu' sau khi giao key. Trống = ẩn.">
            <input value={f("GPT2API_DOC_URL")} onChange={(e) => set("GPT2API_DOC_URL", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="https://..." />
          </Field>
          <Field label="Link xem usage" hint="Trang khách tự xem mức dùng. Trống = ẩn.">
            <input value={f("GPT2API_USAGE_URL")} onChange={(e) => set("GPT2API_USAGE_URL", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="https://..." />
          </Field>
        </div>
      </div>

      <ServersSection
        profiles={profiles ?? data?.profiles ?? []}
        setProfiles={setProfiles}
        effective={data?.effectiveProfiles}
        shopGroups={eff.fallbackGroups}
        maxProfiles={data?.maxProfiles}
        testGroups={groups} />

      <KeySourceRouting
        f={f} set={set}
        servers={routingServers}
        applied={data?.sourceProfiles || {}}
        unsaved={profiles !== null} />

      {testMut.data && (
        <div className={`rounded-xl px-4 py-3 text-xs border ${
          testMut.data.ok ? "text-emerald-300 bg-emerald-950/30 border-emerald-800/40" : "text-red-300 bg-red-950/40 border-red-800/40"
        }`}>
          {testMut.data.ok
            ? <span className="flex items-center gap-1.5"><CheckCircle2 size={13} /> Kết nối OK — lấy được {testMut.data.groupCount} model group.</span>
            : <span className="flex items-center gap-1.5"><AlertTriangle size={13} /> {testMut.data.error}</span>}
        </div>
      )}
      {testMut.isError && (
        <div className="rounded-xl px-4 py-3 text-xs text-red-300 bg-red-950/40 border border-red-800/40">
          {testMut.error?.response?.data?.error || testMut.error?.message}
        </div>
      )}
      {saveMut.isError && (
        <div className="rounded-xl px-4 py-3 text-xs text-red-300 bg-red-950/40 border border-red-800/40">
          Lỗi lưu: {saveMut.error?.response?.data?.error || saveMut.error?.message}
        </div>
      )}

      <div className="flex items-center gap-3">
        <button onClick={saveConnection} disabled={saveMut.isPending}
          className="flex items-center gap-1.5 px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors shadow-glow-sm">
          <Save size={13} /> {saveMut.isPending ? "Đang lưu..." : "Lưu thay đổi"}
        </button>
        <button onClick={() => testMut.mutate()} disabled={testMut.isPending}
          className="flex items-center gap-1.5 px-4 py-2 bg-white/[0.06] text-gray-200 border border-white/[0.08] rounded-lg text-sm font-medium hover:bg-white/[0.1] disabled:opacity-50 transition-colors">
          {testMut.isPending ? <RefreshCw size={13} className="animate-spin" /> : <Plug size={13} />}
          {testMut.isPending ? "Đang kiểm tra..." : "Kiểm tra kết nối"}
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────── Tab: Key đã cấp ───────────────────────────

// Trạng thái SỐNG, đọc từ provider. Phân biệt rõ "hết quota" với "hết hạn" vì
// admin xử lý khác nhau: hết quota thì mời nạp token, hết hạn thì mời thêm ngày.
const KEY_STATUS_META = {
  active: { label: "Còn dùng", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-700/40" },
  low: { label: "Sắp hết", cls: "bg-amber-500/15 text-amber-400 border-amber-700/40" },
  exhausted: { label: "Hết quota", cls: "bg-red-500/15 text-red-400 border-red-700/40" },
  expired: { label: "Hết hạn", cls: "bg-red-500/15 text-red-400 border-red-700/40" },
  disabled: { label: "Đã tắt", cls: "bg-gray-500/15 text-gray-400 border-gray-600/40" },
  missing: { label: "Không thấy", cls: "bg-purple-500/15 text-purple-300 border-purple-700/40" },
};

function StatusBadge({ status, live }) {
  const m = KEY_STATUS_META[status] || KEY_STATUS_META.missing;
  return (
    <span className={`inline-block text-[11px] px-2 py-0.5 rounded-md border ${m.cls}`}
      title={live ? "" : "Không đọc được số liệu từ nhà cung cấp — suy ra từ ngày hết hạn đã lưu"}>
      {m.label}{live ? "" : " ?"}
    </span>
  );
}

/** Thanh mức dùng. Quota vô hạn không có "phần trăm" nào để vẽ. */
function UsageBar({ pct, unlimited }) {
  if (unlimited) return <span className="text-[11px] text-gray-500">vô hạn</span>;
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const color = p >= 95 ? "bg-red-500" : p >= 80 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <div className="flex items-center gap-1.5 min-w-[86px]">
      <div className="flex-1 h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
        <div className={`h-full ${color}`} style={{ width: `${p}%` }} />
      </div>
      <span className="text-[11px] text-gray-400 tabular-nums w-8 text-right">{p}%</span>
    </div>
  );
}

function KeyDetailModal({ id, onClose }) {
  const [copied, setCopied] = useState(false);
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["issued-key", id],
    queryFn: () => api.issuedKey(id),
    enabled: !!id,
  });
  const hideMut = useMutation({
    mutationFn: ({ hidden }) => api.hideIssuedKey(id, hidden),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["issued-key", id] });
      qc.invalidateQueries({ queryKey: ["issued-keys"] });
    },
  });
  const k = data?.key;
  const live = data?.live || { live: false, status: "missing" };
  const renewals = data?.renewals || [];

  function copyKey() {
    if (!k?.key) return;
    navigator.clipboard.writeText(k.key);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Modal open={!!id} onClose={onClose} title="Chi tiết API key" width="max-w-xl">
      {isLoading || !k ? (
        <p className="text-sm text-gray-400 py-6 text-center">Đang tải...</p>
      ) : (
        <div className="space-y-4 text-sm">
          <div>
            <p className="text-xs text-gray-500 mb-1">Key (sk-*)</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 bg-black/40 text-emerald-300 text-xs font-mono px-3 py-2 rounded-lg break-all">{k.key}</code>
              <button onClick={copyKey} className="flex-shrink-0 p-2 glass rounded-lg text-gray-400 hover:text-white transition-colors">
                {copied ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
              </button>
            </div>
          </div>

          {/* Số liệu SỐNG đọc thẳng từ nhà cung cấp — đây mới là thứ khách đang
              thấy. Số lưu ở bot là số ĐÃ BÁN, hai cái lệch nhau sau khi gia hạn. */}
          <div className="rounded-lg border border-white/[0.07] px-3 py-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs text-gray-500">Tình trạng thực tế (nhà cung cấp)</p>
              <StatusBadge status={live.status} live={live.live} />
            </div>
            {live.live ? (
              <>
                <UsageBar pct={live.usedPct} unlimited={live.unlimitedQuota} />
                <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-1">
                  <Info label="Quota hiện tại" value={live.unlimitedQuota ? "Vô hạn"
                    : `${fmtTokens(live.quotaTokensLive)} token`} />
                  <Info label="Đã dùng" value={live.unlimitedQuota ? "—"
                    : `${fmtTokens(live.usedTokensLive)} token (${live.usedPct}%)`} />
                  <Info label="RPM / TPM (đặt trên key)" value={`${live.rpmLive || 0} / ${live.tpmLive || 0}`} />
                  <Info label="RPM / TPM (thực tế áp)" value={`${live.effectiveRpm || 0} / ${live.effectiveTpm || 0}`} />
                  <Info label="Hết hạn (nhà cung cấp)" value={live.expiresAtLive
                    ? `${formatDate(live.expiresAtLive)}${live.daysLeft != null ? ` · còn ${live.daysLeft} ngày` : ""}`
                    : "Không hết hạn"} />
                  <Info label="Dùng lần cuối" value={live.lastUsedAt
                    ? `${formatDate(live.lastUsedAt)}${live.lastUsedIp ? ` · ${live.lastUsedIp}` : ""}`
                    : "Chưa dùng lần nào"} />
                  <Info label="Đang bật" value={live.enabled ? "Có" : "Không"} />
                  <Info label="Tên bên nhà cung cấp" value={live.providerName || "—"} />
                </div>
                {live.lockReason && (
                  <p className="text-xs text-red-300">Bị khoá: {live.lockReason}</p>
                )}
              </>
            ) : (
              <p className="text-xs text-gray-400">
                Không đọc được key này bên nhà cung cấp (đã bị xoá bên đó, hoặc lỗi mạng).
                Các số bên dưới là số bot đã lưu lúc cấp.
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Info label="Khách" value={data.user
              ? <span>{data.user.firstName || data.user.username || "—"}
                  {data.user.username && <span className="text-gray-500"> @{data.user.username}</span>}
                  {data.user.isBlocked && <span className="text-red-400"> · đã chặn bot</span>}
                </span>
              : "—"} />
            <Info label="Telegram ID" value={<code className="text-xs">{k.telegramId}</code>} />
            <Info label="Nguồn" value={<SourceBadge source={k.source} />} />
            <Info label="VIP / tổng chi" value={data.user
              ? `VIP ${data.user.vipLevel ?? 0} · ${Number(data.user.totalSpent || 0).toLocaleString("vi-VN")}đ` : "—"} />
            <Info label="Quota đã bán" value={`${fmtTokens(k.quotaTokens)} token (${Number(k.quotaTokens).toLocaleString("en-US")})`} />
            <Info label="RPM đã bán" value={k.rpm > 0 ? `${k.rpm} lệnh/phút` : "—"} />
            <Info label="Giá (USD)" value={k.priceUsd != null ? `$${Number(k.priceUsd).toFixed(2)}` : "—"} />
            <Info label="Hết hạn (bot lưu)" value={k.expiresAt ? formatDate(k.expiresAt) : "Không hết hạn"} />
            <Info label="Số lần gia hạn" value={k.renewCount > 0
              ? `${k.renewCount} lần · gần nhất ${formatDate(k.lastRenewAt)}` : "Chưa gia hạn"} />
            <Info label="Đã nhắc gia hạn" value={
              ["Chưa nhắc", "Sắp hết", "Sắp cạn", "Đã hết"][k.notifyStage || 0]
              + (k.notifyAt ? ` · ${formatDate(k.notifyAt)}` : "")} />
            <Info label="Tạo lúc" value={formatDate(k.createdAt)} />
            <Info label="Ẩn khỏi /mykey" value={k.hiddenAt ? formatDate(k.hiddenAt) : "Không"} />
            <Info label="ID key phía GPT2API" value={<code className="text-[11px] break-all">{k.externalId || "—"}</code>} />
            {/* Key cấp trước khi tách nhiều server không có field này. */}
            <Info label="Server" value={k.profileName || (k.profileId != null ? `#${k.profileId}` : "—")} />
            <Info label="Models" value={(k.models || []).join(", ") || "—"} />
          </div>

          {data.order && (
            <div className="rounded-lg border border-white/[0.07] px-3 py-2">
              <p className="text-xs text-gray-500 mb-1">Đơn mua liên kết</p>
              <p className="text-gray-300 text-xs font-mono">{data.order.code} · {data.order.status}
                {data.order.displayFinalUsd != null && ` · $${Number(data.order.displayFinalUsd).toFixed(2)}`}
                {data.order.paymentMethod && ` · ${data.order.paymentMethod}`}
                {` · ${formatDate(data.order.createdAt)}`}</p>
            </div>
          )}
          {renewals.length > 0 && (
            <div className="rounded-lg border border-white/[0.07] px-3 py-2">
              <p className="text-xs text-gray-500 mb-1.5">Lịch sử gia hạn ({renewals.length})</p>
              <div className="space-y-1">
                {renewals.map((r) => (
                  <p key={r.id} className="text-gray-300 text-xs font-mono">
                    {r.code} · {[r.addTokens > 0 ? `+${fmtTokens(r.addTokens)} token` : null,
                      r.addDays > 0 ? `+${r.addDays} ngày` : null].filter(Boolean).join(" · ")}
                    {r.displayFinalUsd != null && ` · $${Number(r.displayFinalUsd).toFixed(2)}`}
                    <span className={r.status === "DELIVERED" ? "text-emerald-400" : "text-amber-400"}> · {r.status}</span>
                    {` · ${formatDate(r.createdAt)}`}
                  </p>
                ))}
              </div>
            </div>
          )}
          {data.giftCode && (
            <div className="rounded-lg border border-white/[0.07] px-3 py-2">
              <p className="text-xs text-gray-500 mb-1">Giftcode liên kết</p>
              <p className="text-gray-300 text-xs font-mono">{data.giftCode.code} · {data.giftCode.rewardType}</p>
            </div>
          )}

          <div className="rounded-lg border border-amber-800/30 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
            "Ẩn" chỉ giấu key khỏi <code className="bg-white/10 px-1 rounded">/mykey</code> của khách — GPT2API không
            cho vô hiệu/xoá key, khách vẫn dùng được tới khi cạn quota.
          </div>

          <div className="flex justify-end gap-2 pt-1">
            {k.hiddenAt ? (
              <button onClick={() => hideMut.mutate({ hidden: false })} disabled={hideMut.isPending}
                className="flex items-center gap-1.5 px-3 py-2 bg-white/[0.06] text-gray-200 border border-white/[0.08] rounded-lg text-sm hover:bg-white/[0.1] disabled:opacity-50 transition-colors">
                <Eye size={13} /> Hiện lại
              </button>
            ) : (
              <button onClick={() => hideMut.mutate({ hidden: true })} disabled={hideMut.isPending}
                className="flex items-center gap-1.5 px-3 py-2 bg-amber-600/20 text-amber-200 border border-amber-700/40 rounded-lg text-sm hover:bg-amber-600/30 disabled:opacity-50 transition-colors">
                <EyeOff size={13} /> Ẩn khỏi /mykey
              </button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function Info({ label, value }) {
  return (
    <div>
      <p className="text-xs text-gray-500 mb-0.5">{label}</p>
      <div className="text-gray-300 break-words">{value}</div>
    </div>
  );
}

function IssueKeyModal({ onClose }) {
  const [form, setForm] = useState({ telegramId: "", tokensM: "10", rpm: "100", days: "0", notify: true, profileId: "" });
  const [copied, setCopied] = useState(false);
  const qc = useQueryClient();
  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));

  // Danh sách server để admin chọn cấp từ đâu. Chỉ hiện khi shop có từ 2 trở lên —
  // một server thì không có gì để chọn.
  const { data: cfgData } = useQuery({ queryKey: ["gpt2api-config"], queryFn: api.gpt2apiConfig });
  const servers = cfgData?.effectiveProfiles || [];

  const previewMut = useMutation({ mutationFn: api.gpt2apiPricePreview });
  const issueMut = useMutation({
    mutationFn: api.issueApiKey,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["issued-keys"] });
      qc.invalidateQueries({ queryKey: ["issued-key-stats"] });
    },
  });

  const tokens = (Number(form.tokensM) || 0) * 1e6;
  const rpm = Number(form.rpm) || 0;
  const validDays = Number(form.days) || 0;
  const validId = /^\d{3,}$/.test(form.telegramId.trim());
  const canPreview = validId && tokens >= 1e6;

  function runPreview() {
    previewMut.mutate({
      tokens, rpm, validDays,
      profileId: form.profileId === "" ? undefined : Number(form.profileId),
    });
  }
  function submit() {
    issueMut.mutate({
      telegramId: form.telegramId.trim(), tokens, rpm, validDays, notify: form.notify,
      // Trống = server đầu tiên đang bật (backend tự chọn).
      profileId: form.profileId === "" ? undefined : Number(form.profileId),
    });
  }
  function copyKey() {
    navigator.clipboard.writeText(issueMut.data.key);
    setCopied(true); setTimeout(() => setCopied(false), 2000);
  }

  const done = issueMut.data?.ok;

  return (
    <Modal open onClose={onClose} title="Cấp API key thủ công" width="max-w-lg">
      {done ? (
        <div className="space-y-3 text-sm">
          <p className="text-emerald-400 flex items-center gap-1.5"><CheckCircle2 size={14} /> Đã cấp key
            {issueMut.data.notified ? " và gửi cho khách qua bot." : " (chưa gửi tin cho khách)."}</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 bg-black/40 text-emerald-300 text-xs font-mono px-3 py-2 rounded-lg break-all">{issueMut.data.key}</code>
            <button onClick={copyKey} className="flex-shrink-0 p-2 glass rounded-lg text-gray-400 hover:text-white transition-colors">
              {copied ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
            </button>
          </div>
          <button onClick={onClose} className="px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 transition-colors">Xong</button>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <Field label="Telegram ID khách" hint="Chỉ số, không phải @username">
            <input value={form.telegramId} onChange={(e) => set("telegramId", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="123456789" />
          </Field>
          {servers.length > 1 && (
            <Field label="Server" hint="Quyết định nhóm model fallback của key. Trống = server đầu tiên đang bật.">
              <select value={form.profileId} onChange={(e) => set("profileId", e.target.value)}
                className="w-full glass-input rounded-lg px-3 py-2 text-sm">
                <option value="">(mặc định)</option>
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}{s.enabled === false ? " — đang tắt" : ""}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <div className="grid grid-cols-3 gap-2">
            <Field label="Token (triệu)"><input type="number" value={form.tokensM} onChange={(e) => set("tokensM", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" /></Field>
            <Field label="RPM" hint="0 = mặc định"><input type="number" value={form.rpm} onChange={(e) => set("rpm", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" /></Field>
            <Field label="Số ngày" hint="0 = ∞"><input type="number" value={form.days} onChange={(e) => set("days", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm" /></Field>
          </div>
          <label className="flex items-center gap-2 text-gray-300">
            <input type="checkbox" checked={form.notify} onChange={(e) => set("notify", e.target.checked)} />
            Gửi key cho khách qua bot ngay
          </label>

          <div className="rounded-lg border border-amber-800/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
            Sẽ tạo <b>key thật</b> trên GPT2API — tốn credit của tài khoản shop. Kiểm tra kỹ trước khi xác nhận.
          </div>

          {previewMut.data && (
            <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-xs text-gray-300">
              Giá ước tính (theo cấu hình hiện tại): <b className="text-emerald-300">${previewMut.data.priceUsd.toFixed(2)}</b>
              <span className="text-gray-500"> (gốc ${previewMut.data.baseUsd.toFixed(2)}
                {previewMut.data.rpmPct > 0 && `, RPM +${previewMut.data.rpmPct}%`}
                {previewMut.data.daysPct > 0 && `, ngày +${previewMut.data.daysPct}%`})</span>
              {previewMut.data.overMax && <span className="text-amber-400"> · vượt trần mua</span>}
            </div>
          )}
          {issueMut.isError && (
            <div className="rounded-lg border border-red-800/40 bg-red-950/40 px-3 py-2 text-xs text-red-300">
              {issueMut.error?.response?.data?.error || issueMut.error?.message}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button onClick={runPreview} disabled={!canPreview || previewMut.isPending}
              className="px-3 py-2 bg-white/[0.06] text-gray-200 border border-white/[0.08] rounded-lg text-sm hover:bg-white/[0.1] disabled:opacity-50 transition-colors">
              {previewMut.isPending ? "..." : "Xem giá ước tính"}
            </button>
            <button onClick={submit} disabled={!canPreview || issueMut.isPending}
              className="px-3 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors">
              {issueMut.isPending ? "Đang tạo key..." : "Xác nhận — tạo key thật"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function IssuedKeysTab() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [source, setSource] = useState("");
  const [status, setStatus] = useState("");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [detailId, setDetailId] = useState(null);
  const [issueOpen, setIssueOpen] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ["issued-keys", { page, pageSize, source, q, status }],
    queryFn: () => api.issuedKeys({
      page, limit: pageSize,
      source: source || undefined, q: q || undefined, status: status || undefined,
    }),
  });
  const { data: stats } = useQuery({ queryKey: ["issued-key-stats"], queryFn: api.issuedKeyStats });

  const keys = data?.keys || [];
  const total = data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  function applySearch() { setQ(qInput.trim()); setPage(1); }
  function pickSource(s) { setSource(s); setPage(1); }
  function pickStatus(s) { setStatus(s === status ? "" : s); setPage(1); }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <button onClick={() => setIssueOpen(true)}
          className="flex items-center gap-1.5 px-3 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 transition-colors">
          <KeyRound size={14} /> Cấp key thủ công
        </button>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatsCard icon={KeyRound} label="Tổng key" value={stats ? stats.total : "—"} />
        <StatsCard icon={Coins} label="Tổng quota" value={stats ? `${fmtTokens(stats.totalQuota)} token` : "—"}
          iconBg="bg-amber-500/20" iconColor="text-amber-400" />
        <StatsCard icon={DollarSign} label="Doanh thu key" value={stats ? `$${stats.revenueUsd.toFixed(2)}` : "—"}
          iconBg="bg-emerald-500/20" iconColor="text-emerald-400" />
        <StatsCard icon={Gift} label="Từ giftcode" value={stats ? stats.bySource.GIFTCODE : "—"}
          iconBg="bg-pink-500/20" iconColor="text-pink-400" />
      </div>

      {/* Sức khoẻ đội key ngay lúc này — bấm vào là lọc luôn ra nhóm đó. Đây là
          câu hỏi admin mở trang này để trả lời: hôm nay ai cần mời gia hạn. */}
      {stats?.byStatus && (
        <div className="glass rounded-xl p-3">
          <div className="flex items-center justify-between mb-2">
            <p className="text-xs text-gray-500">Tình trạng thực tế (bấm để lọc)</p>
            {stats.renewedKeys > 0 && (
              <p className="text-xs text-gray-500">
                Đã gia hạn: <span className="text-emerald-400">{stats.renewedKeys} key</span> / {stats.renewTotal} lượt
              </p>
            )}
          </div>
          {!stats.liveOk && (
            <p className="text-xs text-amber-400 mb-2">
              Không đọc được số liệu từ nhà cung cấp — các con số dưới đây chỉ suy ra từ ngày hết hạn đã lưu.
            </p>
          )}
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(KEY_STATUS_META).map(([s, m]) => (
              <button key={s} onClick={() => pickStatus(s)}
                className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${
                  status === s ? m.cls : "text-gray-400 hover:text-white glass border-white/[0.06]"
                }`}>
                {m.label} <span className="tabular-nums">({stats.byStatus[s] ?? 0})</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="glass rounded-xl p-3 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-[220px]">
          <Search size={15} className="text-gray-500 flex-shrink-0" />
          <input value={qInput} onChange={(e) => setQInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && applySearch()}
            placeholder="tên khách, @username, telegramId, mã đơn, giftcode, tên server, hoặc tiền tố key..."
            className="flex-1 glass-input rounded-lg px-3 py-1.5 text-sm" />
          <button onClick={applySearch}
            className="px-3 py-1.5 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 transition-colors flex-shrink-0">
            Tìm
          </button>
        </div>
        <div className="flex gap-1">
          {[["", "Tất cả"], ["GIFTCODE", "Quà tặng"], ["PURCHASE", "Đã mua"], ["ADMIN", "Admin"], ["REFERRAL", "Mời bạn"]].map(([v, l]) => (
            <button key={v} onClick={() => pickSource(v)}
              className={`text-xs px-3 py-1.5 rounded-lg transition-colors ${
                source === v ? "bg-primary-600/20 text-primary-400 border border-primary-700/50"
                             : "text-gray-400 hover:text-white glass border border-white/[0.06]"
              }`}>
              {l}
            </button>
          ))}
        </div>
      </div>

      <div className="glass rounded-xl overflow-hidden">
        {isLoading ? (
          <p className="text-sm text-gray-400 text-center py-10">Đang tải...</p>
        ) : keys.length === 0 ? (
          <EmptyState icon={KeyRound} message="Chưa có key nào khớp" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/[0.06] text-xs text-gray-500 text-left whitespace-nowrap">
                  <th className="px-3 py-3 font-medium">Khách</th>
                  <th className="px-3 py-3 font-medium">Trạng thái</th>
                  <th className="px-3 py-3 font-medium">Quota · đã dùng</th>
                  <th className="px-3 py-3 font-medium">RPM / TPM</th>
                  <th className="px-3 py-3 font-medium">Gia hạn</th>
                  <th className="px-3 py-3 font-medium">Đơn / mã</th>
                  <th className="px-3 py-3 font-medium">Server</th>
                  <th className="px-3 py-3 font-medium">Nguồn</th>
                  <th className="px-3 py-3 font-medium">Giá</th>
                  <th className="px-3 py-3 font-medium">Hết hạn</th>
                  <th className="px-3 py-3 font-medium">Dùng lần cuối</th>
                  <th className="px-3 py-3 font-medium">Tạo</th>
                  <th className="px-3 py-3 font-medium">Key</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} onClick={() => setDetailId(k.id)}
                    className={`border-b border-white/[0.04] hover:bg-white/[0.03] transition-colors cursor-pointer ${k.hiddenAt ? "opacity-50" : ""}`}>
                    <td className="px-3 py-3">
                      <p className="text-gray-200 whitespace-nowrap">
                        {k.userName || "—"}
                        {k.userBlocked && <span className="text-red-400 text-[11px]"> · chặn</span>}
                      </p>
                      <p className="text-[11px] text-gray-500 font-mono">
                        {k.userUsername ? `@${k.userUsername} · ` : ""}{k.telegramId}
                      </p>
                    </td>
                    <td className="px-3 py-3"><StatusBadge status={k.status} live={k.live} /></td>
                    <td className="px-3 py-3">
                      {/* Số SỐNG khi đọc được, vì đó là thứ khách đang thấy; số đã
                          bán chỉ hiện thêm khi hai cái lệch nhau (đã gia hạn). */}
                      <p className="text-gray-300 whitespace-nowrap">
                        {k.live && !k.unlimitedQuota ? fmtTokens(k.quotaTokensLive) : k.unlimitedQuota ? "∞" : fmtTokens(k.quotaTokens)}
                        {k.live && !k.unlimitedQuota && k.quotaTokensLive !== k.quotaTokens && (
                          <span className="text-[11px] text-gray-500"> (bán {fmtTokens(k.quotaTokens)})</span>
                        )}
                      </p>
                      {k.live && <UsageBar pct={k.usedPct} unlimited={k.unlimitedQuota} />}
                    </td>
                    <td className="px-3 py-3 text-gray-400 whitespace-nowrap">
                      {k.live ? `${k.rpmLive || 0} / ${k.tpmLive || 0}` : (k.rpm > 0 ? `${k.rpm} / —` : "—")}
                      {k.live && (k.effectiveRpm !== k.rpmLive || k.effectiveTpm !== k.tpmLive) && (
                        <p className="text-[11px] text-gray-600">áp {k.effectiveRpm || 0} / {fmtTokens(k.effectiveTpm || 0)}</p>
                      )}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      {k.renewCount > 0 ? (
                        <span className="text-emerald-400">×{k.renewCount}</span>
                      ) : <span className="text-gray-600">—</span>}
                      {k.lastRenewAt && <p className="text-[11px] text-gray-500">{formatDate(k.lastRenewAt).slice(0, 10)}</p>}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      {k.orderCode ? (
                        <>
                          <p className="font-mono text-[11px] text-gray-300">{k.orderCode}</p>
                          <p className="text-[11px] text-gray-500">{k.orderStatus || ""}</p>
                        </>
                      ) : k.giftCode ? (
                        <p className="font-mono text-[11px] text-pink-300">{k.giftCode}</p>
                      ) : <span className="text-gray-600">—</span>}
                    </td>
                    {/* Key cấp trước khi shop tách nhiều server không có field này. */}
                    <td className="px-3 py-3 text-xs text-gray-400">{k.profileName || "—"}</td>
                    <td className="px-3 py-3"><SourceBadge source={k.source} /></td>
                    <td className="px-3 py-3 text-gray-400 whitespace-nowrap">{k.priceUsd != null ? `$${Number(k.priceUsd).toFixed(2)}` : "—"}</td>
                    <td className="px-3 py-3 text-xs text-gray-400 whitespace-nowrap">
                      {(k.expiresAtLive || k.expiresAt) ? formatDate(k.expiresAtLive || k.expiresAt).slice(0, 10) : "∞"}
                      {k.live && k.daysLeft != null && k.daysLeft >= 0 && (
                        <p className={`text-[11px] ${k.daysLeft <= 3 ? "text-amber-400" : "text-gray-600"}`}>còn {k.daysLeft}n</p>
                      )}
                    </td>
                    <td className="px-3 py-3 text-xs text-gray-400 whitespace-nowrap">
                      {k.lastUsedAt ? formatDate(k.lastUsedAt).slice(0, 10) : <span className="text-gray-600">chưa dùng</span>}
                    </td>
                    <td className="px-3 py-3 text-xs text-gray-400 whitespace-nowrap">{formatDate(k.createdAt).slice(0, 10)}</td>
                    <td className="px-3 py-3 font-mono text-[11px] text-gray-500">{k.keyMasked}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {/* Lọc theo trạng thái phải quét trong bộ nhớ (số liệu nằm ở nhà cung
            cấp, không query DB được). Chạm trần thì nói thẳng, đừng để admin
            tưởng đã nhìn thấy hết. */}
        {data?.scanLimit && data.scanned >= data.scanLimit && (
          <p className="px-4 pb-3 text-xs text-amber-400">
            Chỉ quét {data.scanLimit} key mới nhất khi lọc theo trạng thái — có thể còn key cũ hơn chưa được tính.
            Thu hẹp bằng ô tìm kiếm hoặc bộ lọc nguồn.
          </p>
        )}
        {total > 0 && (
          <div className="px-4 pb-3">
            <Pagination page={page} totalPages={totalPages} total={total} pageSize={pageSize}
              onPage={setPage} onPageSize={(s) => { setPageSize(s); setPage(1); }} />
          </div>
        )}
      </div>

      {detailId && <KeyDetailModal id={detailId} onClose={() => setDetailId(null)} />}
      {issueOpen && <IssueKeyModal onClose={() => setIssueOpen(false)} />}
    </div>
  );
}

// ─────────────────────────── Tab: Giá & giới hạn ───────────────────────────
const PRICING_KEYS = [
  "GPT2API_USD_PER_MTOKEN", "GPT2API_BUY_PRESETS_M",
  "GPT2API_ALLOWED_MODELS_MODE", "GPT2API_QUOTA_REF_PRICE",
  "GPT2API_KEY_RPM", "GPT2API_KEY_TPM", "GPT2API_KEY_VALID_DAYS",
  "GPT2API_RPM_INCLUDED", "GPT2API_RPM_SURCHARGE_PCT", "GPT2API_DAY_SURCHARGE_PCT", "GPT2API_NO_EXPIRY_MULT",
  "GPT2API_MAX_BUY_M", "GPT2API_RPM_PRESETS", "GPT2API_DAYS_PRESETS",
  "GPT2API_FREE_MIN_M", "GPT2API_FREE_MAX_M", "GPT2API_FREE_ALPHA",
];

// Ô số: đổ giá trị ĐANG ÁP DỤNG (eff) vào khi bảng Setting để trống, để admin
// thấy hết cấu hình hiện tại. Không đụng vào = không ghi đè DB (xem save()).
function NumField({ label, k, form, config, eff, set, hint, step, placeholder }) {
  const effVal = eff != null ? String(eff) : "";
  const shown = form[k] ?? (config[k] != null && config[k] !== "" ? config[k] : effVal);
  return (
    <Field label={label} hint={hint}>
      <input type="number" step={step || "any"}
        value={shown}
        onChange={(e) => set(k, e.target.value)}
        placeholder={placeholder ?? ""}
        className="w-full glass-input rounded-lg px-3 py-2 text-sm" />
    </Field>
  );
}
function TextField({ label, k, form, config, eff, set, hint, placeholder }) {
  const effStr = Array.isArray(eff) ? eff.join(", ") : (eff != null ? String(eff) : "");
  const shown = form[k] ?? (config[k] != null && config[k] !== "" ? config[k] : effStr);
  return (
    <Field label={label} hint={hint}>
      <input value={shown}
        onChange={(e) => set(k, e.target.value)}
        placeholder={placeholder ?? ""}
        className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" />
    </Field>
  );
}

/**
 * Bảng giá 6 gói ở bước 1, tính NGAY khi admin gõ (chưa cần bấm Lưu) — để thấy
 * liền "đổi giá token thì gói nào thành bao nhiêu".
 *
 * Chỉ nhân giá gốc: đây đúng là con số hiện trên NÚT bước 1 của bot
 * (priceUsdForTokens = ceil(triệu_token × USD/1M, tới cent)). Phụ phí RPM/ngày
 * nhân thêm ở màn xác nhận — dùng ô "Xem trước giá" bên dưới cho số cuối cùng.
 */
function PresetPricePreview({ perM, presetsM }) {
  if (!(perM > 0) || !presetsM?.length) return null;
  const fmtTokens = (m) => (m >= 1000 ? `${Number((m / 1000).toFixed(1))}B` : `${m}M`);
  const price = (m) => Math.ceil(m * perM * 100) / 100;
  return (
    <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3">
      <p className="text-xs text-gray-400 mb-2">
        Giá các nút ở <b className="text-gray-200">bước 1</b> với mức <b className="text-primary-300">${perM}</b>/1M
        <span className="text-gray-600"> — đổi ô trên là bảng này đổi ngay:</span>
      </p>
      <div className="flex flex-wrap gap-2">
        {presetsM.map((m) => (
          <span key={m} className="px-2 py-1 rounded-md bg-white/[0.04] border border-white/[0.08] text-xs text-gray-300">
            {fmtTokens(m)} · <b className="text-emerald-300">${price(m).toFixed(2)}</b>
          </span>
        ))}
      </div>
      <p className="text-xs text-gray-600 mt-2">
        Chưa gồm phụ phí RPM / số ngày (nhân thêm ở màn xác nhận của khách).
      </p>
    </div>
  );
}

function PricingTab() {
  const [form, setForm] = useState({});
  const [saved, setSaved] = useState(false);
  const [pv, setPv] = useState({ tokensM: 50, rpm: 100, days: 30 });
  const qc = useQueryClient();

  const { data, isLoading } = useQuery({ queryKey: ["gpt2api-config"], queryFn: api.gpt2apiConfig });
  const config = data?.config || {};
  const eff = data?.effective || {};

  // Không reset `form` khi query refetch — chỉ dọn sau khi lưu thật (xem
  // ConnectionTab). NumField/TextField đã tự rơi về config/eff khi form trống.
  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));

  const saveMut = useMutation({
    mutationFn: api.updateGpt2apiConfig,
    onSuccess: () => {
      setForm({});
      qc.invalidateQueries({ queryKey: ["gpt2api-config"] });
      setSaved(true); setTimeout(() => setSaved(false), 2500);
    },
  });
  const priceMut = useMutation({ mutationFn: api.gpt2apiPricePreview });

  // Giá/gói ĐANG GÕ (form) → chưa lưu vẫn xem được bảng giá. Thứ tự fallback
  // giống NumField/TextField: form → Setting DB → giá trị đang áp dụng.
  const livePerM = Number(form.GPT2API_USD_PER_MTOKEN ?? config.GPT2API_USD_PER_MTOKEN ?? eff.usdPerMtoken) || 0;
  const livePresetsM = String(form.GPT2API_BUY_PRESETS_M ?? config.GPT2API_BUY_PRESETS_M ?? (eff.buyPresetsM || []).join(","))
    .split(",")
    .map((s) => Math.floor(Number(s.trim())))
    .filter((n) => Number.isFinite(n) && n > 0);

  // Bảng xác suất quà tặng theo miền đang nhập.
  const freeMinM = Number(form.GPT2API_FREE_MIN_M ?? config.GPT2API_FREE_MIN_M ?? eff.freeMinM) || eff.freeMinM;
  const freeMaxM = Number(form.GPT2API_FREE_MAX_M ?? config.GPT2API_FREE_MAX_M ?? eff.freeMaxM) || eff.freeMaxM;
  const freeAlpha = Number(form.GPT2API_FREE_ALPHA ?? config.GPT2API_FREE_ALPHA ?? eff.freeAlpha) || eff.freeAlpha;
  const { data: quota } = useQuery({
    queryKey: ["gpt2api-quota-preview", freeMinM, freeMaxM, freeAlpha],
    queryFn: () => api.gpt2apiQuotaPreview({ minM: freeMinM, maxM: freeMaxM, alpha: freeAlpha }),
    enabled: !!freeMinM && !!freeMaxM,
  });

  function save() {
    const payload = {};
    for (const k of PRICING_KEYS) {
      const v = form[k] ?? config[k];
      if (v != null && v !== "") payload[k] = String(v);
      else if (k in form) payload[k] = ""; // admin xoá ô = về mặc định
    }
    saveMut.mutate(payload);
  }

  function runPreview() {
    priceMut.mutate({ tokens: (Number(pv.tokensM) || 0) * 1e6, rpm: Number(pv.rpm) || 0, validDays: Number(pv.days) || 0 });
  }

  if (isLoading) return <div className="py-16 text-center text-sm text-gray-400">Đang tải cấu hình...</div>;

  return (
    <div className="max-w-3xl space-y-5">
      {saved && <div className="flex items-center gap-1.5 text-sm text-emerald-400"><CheckCircle2 size={14} /> Đã lưu</div>}

      <div className="glass rounded-xl p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-white">Giá bán</h2>
          <p className="text-xs text-gray-500 mt-1">
            Chỉ cần đổi <b className="text-gray-300">USD / 1M token</b> — mọi giá khác tự tính theo ô này.
            Các mục ở "Nâng cao" là <b className="text-gray-300">tỉ lệ %</b>, không phải giá, nên đổi giá gốc là không phải đụng tới.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <NumField label="USD / 1M token" k="GPT2API_USD_PER_MTOKEN" step="0.001" {...{ form, config, set }} eff={eff.usdPerMtoken}
            hint="Giá gốc theo token, trước phụ phí RPM/ngày" />
          <TextField label="Gói token bán sẵn (triệu)" k="GPT2API_BUY_PRESETS_M" {...{ form, config, set }} eff={eff.buyPresetsM}
            hint="Các nút bấm nhanh ở bước 1, cách nhau dấu phẩy" />
        </div>

        <PresetPricePreview perM={livePerM} presetsM={livePresetsM} />
      </div>

      <details className="group">
        <summary className="cursor-pointer list-none glass rounded-xl px-5 py-3 flex items-center gap-2 text-sm text-gray-300 hover:text-white transition-colors">
          <ChevronRight size={14} className="transition-transform group-open:rotate-90" />
          <span className="font-semibold">Nâng cao</span>
          <span className="text-xs text-gray-500">— phụ phí, quy đổi xpiki, mặc định key, quà tặng (ít khi cần đổi)</span>
        </summary>
        <div className="space-y-5 mt-5">

      <div className="glass rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">Model & quy đổi quota (xpiki)</h2>
        <p className="text-xs text-gray-500 -mt-2">
          xpiki lưu <b>credit</b> = <code>quota_limit / 10.000</code>, và hiện <code>token = credit / giá_Opus5 × 1.000.000</code>.
          Để "10M token" trên bot = "10M token" trong panel xpiki, bot gửi <code>quota_limit = token × giá / 100</code>.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Chế độ allowed models" hint="'all' = key xài mọi model group cho phép (khớp nút All models). 'restrict' = giới hạn theo danh sách Models ở tab Kết nối.">
            <select value={form.GPT2API_ALLOWED_MODELS_MODE ?? config.GPT2API_ALLOWED_MODELS_MODE ?? eff.allowedModelsMode ?? "all"}
              onChange={(e) => set("GPT2API_ALLOWED_MODELS_MODE", e.target.value)}
              className="w-full glass-input rounded-lg px-3 py-2 text-sm">
              <option value="all">All models (khuyên)</option>
              <option value="restrict">Restrict theo danh sách</option>
            </select>
          </Field>
          <NumField label="Giá tham chiếu Opus 5 / 1M" k="GPT2API_QUOTA_REF_PRICE" {...{ form, config, set }} eff={eff.quotaRefPrice}
            hint="= 'Claude Opus 5 input price per 1M' trong panel xpiki (hiện 15). Đặt 0 = tắt quy đổi, gửi token thô." />
        </div>
      </div>

      <div className="glass rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">Mặc định cho key mới</h2>
        <div className="grid grid-cols-3 gap-3">
          <NumField label="RPM mặc định" k="GPT2API_KEY_RPM" {...{ form, config, set }} eff={eff.keyRpm} hint="0 = không đặt" />
          <NumField label="TPM mặc định" k="GPT2API_KEY_TPM" {...{ form, config, set }} eff={eff.keyTpm} hint="Key giftcode/quà tặng. Khách mua luôn 100M. 0 = dùng 100M" />
          <NumField label="Số ngày mặc định" k="GPT2API_KEY_VALID_DAYS" {...{ form, config, set }} eff={eff.keyValidDays} hint="0 = không hết hạn" />
        </div>
      </div>

      <div className="glass rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">Phụ phí (nhân vào giá token)</h2>
        <p className="text-xs text-gray-500 -mt-2">
          giá cuối = giá_token × [1 + (RPM vượt mức)/mức × %RPM] × [1 + ngày/30 × %ngày] (key vĩnh viễn: × hệ số riêng).
          Đặt 2 ô % về 0 và hệ số vĩnh viễn về 1 để tắt phụ phí.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <NumField label="RPM gồm sẵn trong giá" k="GPT2API_RPM_INCLUDED" {...{ form, config, set }} eff={eff.rpmIncluded} />
          <NumField label="+% mỗi 100 RPM vượt mức" k="GPT2API_RPM_SURCHARGE_PCT" {...{ form, config, set }} eff={eff.rpmSurchargePct} />
          <NumField label="+% mỗi ngày, từ ngày thứ 2" k="GPT2API_DAY_SURCHARGE_PCT" {...{ form, config, set }} eff={eff.daySurchargePct} hint="Ngày đầu miễn phụ phí. Gia hạn: mỗi ngày thêm +% này" />
          <NumField label="Hệ số key không hết hạn" k="GPT2API_NO_EXPIRY_MULT" step="0.1" {...{ form, config, set }} eff={eff.noExpiryMult} hint="≥ 1. 1.5 = đắt hơn 50%" />
        </div>

        {/* Xem trước giá */}
        <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3 mt-1">
          <div className="flex items-center gap-2 mb-2 text-xs font-semibold text-gray-300">
            <Calculator size={13} /> Xem trước giá (dùng cấu hình ĐÃ LƯU)
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-gray-500">Token (M)
              <input type="number" value={pv.tokensM} onChange={(e) => setPv((p) => ({ ...p, tokensM: e.target.value }))}
                className="block w-24 glass-input rounded-lg px-2 py-1.5 text-sm mt-0.5" /></label>
            <label className="text-xs text-gray-500">RPM
              <input type="number" value={pv.rpm} onChange={(e) => setPv((p) => ({ ...p, rpm: e.target.value }))}
                className="block w-24 glass-input rounded-lg px-2 py-1.5 text-sm mt-0.5" /></label>
            <label className="text-xs text-gray-500">Số ngày
              <input type="number" value={pv.days} onChange={(e) => setPv((p) => ({ ...p, days: e.target.value }))}
                className="block w-24 glass-input rounded-lg px-2 py-1.5 text-sm mt-0.5" /></label>
            <button onClick={runPreview} disabled={priceMut.isPending}
              className="px-3 py-1.5 bg-white/[0.08] text-gray-200 border border-white/[0.1] rounded-lg text-sm hover:bg-white/[0.14] transition-colors">
              Tính
            </button>
            {priceMut.data && (
              <span className="text-sm text-emerald-300 font-medium">
                ${priceMut.data.priceUsd.toFixed(2)}
                <span className="text-gray-500 font-normal">
                  {" "}(gốc ${priceMut.data.baseUsd.toFixed(2)}
                  {priceMut.data.rpmPct > 0 && ` · RPM +${priceMut.data.rpmPct}%`}
                  {priceMut.data.daysPct > 0 && ` · ngày +${priceMut.data.daysPct}%`})
                </span>
                {priceMut.data.overMax && <span className="text-amber-400"> · vượt trần</span>}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="glass rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">Giới hạn khách chọn</h2>
        <div className="grid grid-cols-3 gap-3">
          <NumField label="Trần mua (triệu token)" k="GPT2API_MAX_BUY_M" {...{ form, config, set }} eff={eff.maxBuyM}
            hint="Để trống = coi như không giới hạn" />
          <TextField label="Nút RPM bán sẵn" k="GPT2API_RPM_PRESETS" {...{ form, config, set }} eff={eff.rpmPresets} />
          <TextField label="Nút số ngày bán sẵn" k="GPT2API_DAYS_PRESETS" {...{ form, config, set }} eff={eff.daysPresets} />
        </div>
      </div>

      <div className="glass rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">Quà tặng (giftcode APIKEY)</h2>
        <p className="text-xs text-gray-500 -mt-2">
          Miền quota random mặc định khi tạo mã giftcode để trống ô quota. Mã đã tạo giữ nguyên miền của nó.
        </p>
        <div className="grid grid-cols-3 gap-3">
          <NumField label="Quota tối thiểu (M)" k="GPT2API_FREE_MIN_M" {...{ form, config, set }} eff={eff.freeMinM} />
          <NumField label="Quota tối đa (M)" k="GPT2API_FREE_MAX_M" {...{ form, config, set }} eff={eff.freeMaxM} />
          <NumField label="Alpha (độ hiếm mốc cao)" k="GPT2API_FREE_ALPHA" step="0.1" {...{ form, config, set }} eff={eff.freeAlpha}
            hint="Càng lớn mốc cao càng hiếm. 2 là hợp lý" />
        </div>
        {quota && (
          <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3 text-xs">
            <p className="text-gray-400 mb-2">Xác suất theo dải (trung bình ≈ <b className="text-gray-200">{quota.avgM}M</b>):</p>
            <div className="flex flex-wrap gap-2">
              {quota.bands.map((b) => (
                <span key={b.label} className="px-2 py-1 rounded-md bg-white/[0.04] border border-white/[0.08] text-gray-300">
                  {b.label}: <b className="text-primary-300">{(b.probability * 100).toFixed(1)}%</b>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

        </div>
      </details>

      {saveMut.isError && (
        <div className="rounded-xl px-4 py-3 text-xs text-red-300 bg-red-950/40 border border-red-800/40">
          Lỗi lưu: {saveMut.error?.response?.data?.error || saveMut.error?.message}
        </div>
      )}
      <button onClick={save} disabled={saveMut.isPending}
        className="flex items-center gap-1.5 px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors shadow-glow-sm">
        <Save size={13} /> {saveMut.isPending ? "Đang lưu..." : "Lưu giá & giới hạn"}
      </button>
    </div>
  );
}

// ─────────────────────────── Shell ───────────────────────────
export default function ApiKeyShop() {
  const [activeTab, setActiveTab] = useState("connection");
  const { data } = useQuery({ queryKey: ["gpt2api-config"], queryFn: api.gpt2apiConfig });

  const cfgEnabled = data?.enabled ?? true;

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="eyebrow text-electric-cyan mb-1 flex items-center gap-2">
            <span>INTEGRATIONS // GPT2API STORE (XPIKI)</span>
          </div>
          <h1 className="text-xl font-bold tracking-tight text-slate-100">Cửa hàng API key</h1>
          <p className="text-xs text-slate-400 mt-0.5">Kết nối GPT2API (xpiki) — nguồn tạo key sk-* tự động bán cho khách hàng</p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`mono-badge text-[10px] ${
            data?.configured ? "text-emerald-400 border-emerald-800/60 bg-emerald-950/40"
                             : "text-amber-400 border-amber-800/60 bg-amber-950/40"
          }`}>
            {data?.configured ? "STATUS: CONFIGURED" : "STATUS: UNCONFIGURED"}
          </span>
          <span className={`mono-badge text-[10px] ${
            cfgEnabled ? "text-emerald-400 border-emerald-800/60 bg-emerald-950/40"
                       : "text-slate-400 border-slate-800 bg-slate-900"
          }`}>
            {cfgEnabled ? "SHOP: ENABLED" : "SHOP: DISABLED"}
          </span>
        </div>
      </div>

      <div className="flex gap-1.5 p-1 bg-slate-950/80 border border-slate-800/80 rounded-lg w-fit">
        {TABS.map((t) => (
          <button key={t.key} onClick={() => setActiveTab(t.key)}
            className={`text-xs font-mono px-3.5 py-1.5 rounded-md transition-all ${
              activeTab === t.key ? "bg-electric-indigo/20 text-slate-100 border border-electric-indigo/40 shadow-sm font-semibold"
                                  : "text-slate-400 hover:text-slate-200 hover:bg-slate-900 border border-transparent"
            }`}>
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === "connection" && <ConnectionTab />}
      {activeTab === "pricing" && <PricingTab />}
      {activeTab === "keys" && <IssuedKeysTab />}
    </div>
  );
}
