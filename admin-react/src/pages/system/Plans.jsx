import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CheckCircle2,
  Crown,
  RotateCcw,
  Save,
  Sparkles,
  TrendingUp,
  Users,
} from "lucide-react";
import { api } from "../../api/endpoints";
import EmptyState from "../../components/EmptyState";
import { formatCurrency } from "../../utils/format";

const TIER_ACCENTS = {
  0: { border: "border-slate-700/60", glow: "text-slate-300", bg: "bg-slate-500/10", label: "TIER 00" },
  1: { border: "border-slate-400/40", glow: "text-slate-200", bg: "bg-slate-400/10", label: "TIER 01" },
  2: { border: "border-yellow-500/40", glow: "text-yellow-400", bg: "bg-yellow-500/10", label: "TIER 02" },
  3: { border: "border-electric-cyan/50", glow: "text-electric-cyan", bg: "bg-electric-cyan/10", label: "TIER 03" },
};

function getTierMeta(lvl) {
  const n = Number(lvl);
  if (Number.isInteger(n) && TIER_ACCENTS[n]) return TIER_ACCENTS[n];
  return {
    border: "border-electric-indigo/50",
    glow: "text-electric-indigo",
    bg: "bg-electric-indigo/10",
    label: `TIER ${String(Number.isFinite(n) ? n : 0).padStart(2, "0")}`,
  };
}

function parseIntField(raw, label, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return { ok: false, error: `${label} không được để trống.` };
  }
  const trimmed = String(raw).trim().replace(/[\s,]+/g, "");
  const normalized = /^\d{1,3}(\.\d{3})+$/.test(trimmed) ? trimmed.replace(/\./g, "") : trimmed;
  const num = Number(normalized);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, error: `${label} phải là số nguyên hợp lệ.` };
  }
  if (num < 0 || num > max) {
    return { ok: false, error: `${label} phải nằm trong khoảng 0 đến ${max}.` };
  }
  return { ok: true, value: num };
}

function makeInitialForm(level) {
  return {
    name: level.name ?? "",
    minSpent: String(level.minSpent ?? 0),
    discountPercent: String(level.discountPercent ?? 0),
    referralBonus: String(level.referralBonus ?? 0),
  };
}

function VipCard({ level, onSave, isSaving }) {
  const [form, setForm] = useState(() => makeInitialForm(level));
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const successTimerRef = useRef(null);

  useEffect(() => {
    setForm(makeInitialForm(level));
  }, [level.id, level.name, level.minSpent, level.discountPercent, level.referralBonus]);

  useEffect(() => {
    return () => {
      if (successTimerRef.current) clearTimeout(successTimerRef.current);
    };
  }, []);

  const meta = getTierMeta(level.level);
  const f = (k) => (e) => {
    setErrorMsg("");
    setSavedSuccess(false);
    setForm((p) => ({ ...p, [k]: e.target.value }));
  };

  const isDirty =
    form.name.trim() !== String(level.name ?? "").trim() ||
    String(form.minSpent).trim() !== String(level.minSpent ?? 0) ||
    String(form.discountPercent).trim() !== String(level.discountPercent ?? 0) ||
    String(form.referralBonus).trim() !== String(level.referralBonus ?? 0);

  const handleReset = () => {
    setForm(makeInitialForm(level));
    setErrorMsg("");
    setSavedSuccess(false);
  };

  const handleSave = () => {
    setErrorMsg("");
    setSavedSuccess(false);

    const name = form.name.trim();
    if (!name) {
      setErrorMsg("Tên hạng VIP không được để trống.");
      return;
    }
    if (name.length > 80) {
      setErrorMsg("Tên hạng VIP tối đa 80 ký tự.");
      return;
    }

    const minSpentRes = parseIntField(form.minSpent, "Chi tối thiểu");
    if (!minSpentRes.ok) {
      setErrorMsg(minSpentRes.error);
      return;
    }

    const discountRes = parseIntField(form.discountPercent, "Giảm giá đơn (%)", { max: 100 });
    if (!discountRes.ok) {
      setErrorMsg(discountRes.error);
      return;
    }

    const refRes = parseIntField(form.referralBonus, "Hoa hồng ref (%)", { max: 100 });
    if (!refRes.ok) {
      setErrorMsg(refRes.error);
      return;
    }

    onSave(
      level.id ?? String(level.level),
      {
        name,
        minSpent: minSpentRes.value,
        discountPercent: discountRes.value,
        referralBonus: refRes.value,
      },
      {
        onSuccess: () => {
          setSavedSuccess(true);
          if (successTimerRef.current) clearTimeout(successTimerRef.current);
          successTimerRef.current = setTimeout(() => setSavedSuccess(false), 3000);
        },
        onError: (msg) => {
          setErrorMsg(msg || "Không thể lưu thay đổi cấp VIP.");
        },
      }
    );
  };

  const previewMinSpent = Number(String(form.minSpent).replace(/[\s,]+/g, "")) || 0;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        handleSave();
      }}
      className={`bento-card p-5 relative overflow-hidden border ${meta.border} transition-all duration-200`}
    >
      <div className="flex items-center justify-between gap-3 mb-4 pb-3 thin-divider">
        <div className="flex items-center gap-3 min-w-0">
          <div className={`w-9 h-9 rounded-lg ${meta.bg} flex items-center justify-center border border-white/[0.08] flex-shrink-0`}>
            <Crown size={18} className={meta.glow} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="mono-badge text-[10px] bg-slate-900/90 text-slate-400 border border-slate-800">
                {meta.label}
              </span>
              <span className="text-[11px] font-mono text-slate-500">LEVEL #{level.level}</span>
              {isDirty && (
                <span className="text-[10px] font-mono text-amber-400 bg-amber-950/50 border border-amber-700/50 px-1.5 py-0.5 rounded">
                  Chưa lưu
                </span>
              )}
            </div>
            <input
              value={form.name}
              onChange={f("name")}
              placeholder="Tên hạng VIP"
              className="mt-1 font-semibold text-slate-100 bg-transparent border-b border-dashed border-slate-700 hover:border-slate-500 focus:border-electric-indigo focus:outline-none w-full text-sm tracking-tight"
            />
          </div>
        </div>

        <div className="text-right flex-shrink-0">
          <span className="eyebrow text-slate-500 block mb-0.5">CURRENT REQUIREMENT</span>
          <span className="font-mono text-xs font-semibold text-emerald-400">
            ≥ {formatCurrency(previewMinSpent)}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
        <div className="bg-slate-950/40 p-3 rounded-lg border border-slate-800/80">
          <div className="flex items-center justify-between mb-1">
            <label className="eyebrow text-slate-400">Chi tối thiểu</label>
            <span className="text-[10px] font-mono text-slate-500">VND</span>
          </div>
          <input
            type="number"
            min="0"
            step="1"
            value={form.minSpent}
            onChange={f("minSpent")}
            className="w-full dev-input px-2.5 py-1.5 text-xs font-mono text-slate-100"
          />
          <p className="text-[10px] text-slate-500 mt-1 font-mono">
            {formatCurrency(previewMinSpent)}
          </p>
        </div>

        <div className="bg-slate-950/40 p-3 rounded-lg border border-slate-800/80">
          <div className="flex items-center justify-between mb-1">
            <label className="eyebrow text-slate-400">Giảm giá đơn</label>
            <span className="text-[10px] font-mono text-electric-cyan font-bold">% OFF</span>
          </div>
          <input
            type="number"
            min="0"
            max="100"
            step="1"
            value={form.discountPercent}
            onChange={f("discountPercent")}
            className="w-full dev-input px-2.5 py-1.5 text-xs font-mono text-slate-100"
          />
          <p className="text-[10px] text-slate-500 mt-1">Áp dụng trực tiếp giỏ hàng</p>
        </div>

        <div className="bg-slate-950/40 p-3 rounded-lg border border-slate-800/80">
          <div className="flex items-center justify-between mb-1">
            <label className="eyebrow text-slate-400">Hoa hồng ref</label>
            <span className="text-[10px] font-mono text-purple-400 font-bold">% BONUS</span>
          </div>
          <input
            type="number"
            min="0"
            max="100"
            step="1"
            value={form.referralBonus}
            onChange={f("referralBonus")}
            className="w-full dev-input px-2.5 py-1.5 text-xs font-mono text-slate-100"
          />
          <p className="text-[10px] text-slate-500 mt-1">Cộng thêm cho F1 nạp tiền</p>
        </div>
      </div>

      {errorMsg && (
        <div className="mb-3 flex items-center gap-2 text-[11px] font-mono text-rose-300 bg-rose-950/60 border border-rose-800/60 px-2.5 py-2 rounded-lg">
          <AlertCircle size={13} className="flex-shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-2">
        <div className="flex items-center gap-2 min-h-[24px]">
          {savedSuccess && (
            <span className="flex items-center gap-1 text-[11px] font-mono text-emerald-400 bg-emerald-950/50 px-2 py-0.5 rounded border border-emerald-800/60 animate-in fade-in">
              <CheckCircle2 size={12} /> Đã cập nhật bậc #{level.level}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {isDirty && (
            <button
              type="button"
              onClick={handleReset}
              disabled={isSaving}
              className="flex items-center gap-1 px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 rounded-lg text-xs font-medium transition-all disabled:opacity-50"
            >
              <RotateCcw size={12} />
              <span>Hoàn tác</span>
            </button>
          )}
          <button
            type="submit"
            disabled={isSaving}
            className="flex items-center gap-1.5 px-3.5 py-1.5 bg-electric-indigo hover:bg-indigo-500 text-white rounded-lg text-xs font-medium transition-all shadow-sm active:scale-95 disabled:opacity-50"
          >
            <Save size={13} />
            <span>{isSaving ? "Đang lưu..." : "Lưu thay đổi"}</span>
          </button>
        </div>
      </div>
    </form>
  );
}

export default function Plans() {
  const qc = useQueryClient();
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["vip-levels"],
    queryFn: api.vipLevels,
  });

  const updateMut = useMutation({
    mutationFn: ({ id, data: payload }) => api.updateVipLevel(id, payload),
    onSuccess: (updated, variables) => {
      qc.setQueryData(["vip-levels"], (old) => {
        if (!old) return old;
        const replaceItem = (arr) =>
          arr.map((item) =>
            item.id === updated?.id || item.id === variables.id || item.level === updated?.level
              ? { ...item, ...updated }
              : item
          );
        if (Array.isArray(old)) return replaceItem(old);
        if (Array.isArray(old.vipLevels)) return { ...old, vipLevels: replaceItem(old.vipLevels) };
        return old;
      });
      qc.invalidateQueries({ queryKey: ["vip-levels"] });
      variables.onSuccess?.(updated);
    },
    onError: (err, variables) => {
      const msg = err?.response?.data?.error || err?.message || "Lưu cấp VIP thất bại";
      variables.onError?.(msg);
    },
  });

  const levels = data?.vipLevels || (Array.isArray(data) ? data : []);
  const savingId = updateMut.isPending ? updateMut.variables?.id : null;
  const loadErrorMsg = error?.response?.data?.error || error?.message || "Không thể tải danh sách cấp VIP.";

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="eyebrow text-electric-amber mb-1 flex items-center gap-2">
            <span>MEMBERSHIP // VIP TIERS & BENEFITS</span>
          </div>
          <h1 className="text-xl font-bold tracking-tight text-slate-100">Cấu hình cấp bậc VIP</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Quản lý điều kiện tích lũy chi tiêu và các đặc quyền giảm giá, hoa hồng cho từng cấp bậc khách hàng
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="mono-badge bg-slate-900 border border-slate-800 text-slate-400">
            ACTIVE TIERS: {levels.length}
          </span>
        </div>
      </div>

      {/* Bento Overview Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="bento-card p-3.5 flex items-start gap-3">
          <div className="p-2 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <TrendingUp size={16} />
          </div>
          <div>
            <span className="eyebrow text-slate-500 block mb-0.5">AUTO ELEVATION</span>
            <p className="text-xs text-slate-300 font-medium">Tự động nâng hạng khi đạt mốc</p>
            <p className="text-[11px] text-slate-500 mt-0.5">Hệ thống quét tổng nạp sau mỗi đơn thành công để set VIP tức thì.</p>
          </div>
        </div>

        <div className="bento-card p-3.5 flex items-start gap-3">
          <div className="p-2 rounded-lg bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">
            <Sparkles size={16} />
          </div>
          <div>
            <span className="eyebrow text-slate-500 block mb-0.5">EXCLUSIVE DISCOUNTS</span>
            <p className="text-xs text-slate-300 font-medium">Chiết khấu trực tiếp trên đơn</p>
            <p className="text-[11px] text-slate-500 mt-0.5">Tự động trừ theo % cấu hình khi bot tạo hóa đơn thanh toán.</p>
          </div>
        </div>

        <div className="bento-card p-3.5 flex items-start gap-3">
          <div className="p-2 rounded-lg bg-purple-500/10 text-purple-400 border border-purple-500/20">
            <Users size={16} />
          </div>
          <div>
            <span className="eyebrow text-slate-500 block mb-0.5">REFERRAL REWARDS</span>
            <p className="text-xs text-slate-300 font-medium">Tăng tỷ lệ hoa hồng đại lý</p>
            <p className="text-[11px] text-slate-500 mt-0.5">Khách VIP nhận % hoa hồng cao hơn khi bạn bè nạp tiền vào bot.</p>
          </div>
        </div>
      </div>

      {/* Main Content */}
      {isLoading ? (
        <div className="bento-card p-12 text-center">
          <div className="animate-spin w-6 h-6 border-2 border-electric-indigo border-t-transparent rounded-full mx-auto mb-2" />
          <p className="text-xs font-mono text-slate-500">Đang tải danh sách bậc VIP...</p>
        </div>
      ) : isError ? (
        <div className="bento-card p-6 border border-rose-800/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-rose-300 text-xs font-mono">
            <AlertCircle size={16} className="text-rose-400 flex-shrink-0" />
            <span>Lỗi tải dữ liệu cấp VIP: {loadErrorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => refetch()}
            className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-lg text-xs font-medium self-start sm:self-auto"
          >
            Thử lại
          </button>
        </div>
      ) : levels.length === 0 ? (
        <div className="bento-card p-8">
          <EmptyState icon={Crown} message="Chưa có bậc VIP nào được thiết lập trong database" />
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {levels.map((level) => {
            const cardId = level.id ?? String(level.level);
            return (
              <VipCard
                key={cardId}
                level={level}
                isSaving={savingId === cardId}
                onSave={(id, payload, callbacks) =>
                  updateMut.mutate({ id, data: payload, ...callbacks })
                }
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
