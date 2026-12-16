import { useState, useEffect, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Save, CheckCircle2, RefreshCw, Sparkles, Wand2, X, Filter } from "lucide-react";
import { api } from "../../api/endpoints";

const TABS = [
  { key: "shop",     label: "Cửa hàng" },
  { key: "general",  label: "Cài đặt chung" },
  { key: "payment",  label: "Thanh toán & Kênh" },
  { key: "security", label: "Bảo mật" },
  { key: "theme",    label: "Giao diện" },
  { key: "icons",    label: "Icons" },
];

// Ảnh thumbnail của 1 custom emoji — tải qua axios vì API cần header auth.
function EmojiThumb({ fileId, emoji, size = 28 }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    if (!fileId) return undefined;
    let revoked = null;
    let alive = true;
    api.emojiThumb(fileId)
      .then((u) => { if (alive) { revoked = u; setUrl(u); } else URL.revokeObjectURL(u); })
      .catch(() => {});
    return () => { alive = false; if (revoked) URL.revokeObjectURL(revoked); };
  }, [fileId]);
  if (!url) return <span style={{ fontSize: size * 0.7 }}>{emoji || "✨"}</span>;
  return <img src={url} alt={emoji || ""} width={size} height={size} className="object-contain" />;
}

const EMPTY_GROUPS = [];

const BUTTON_STYLE_OPTIONS = [
  { value: "primary", label: "Xanh dương", dotClass: "bg-sky-500", previewClass: "bg-sky-600/80 ring-1 ring-sky-400/50 text-white" },
  { value: "success", label: "Xanh lá", dotClass: "bg-emerald-500", previewClass: "bg-emerald-600/80 ring-1 ring-emerald-400/50 text-white" },
  { value: "danger", label: "Đỏ", dotClass: "bg-rose-500", previewClass: "bg-rose-600/80 ring-1 ring-rose-400/50 text-white" },
  { value: "none", label: "Không màu", dotClass: "bg-slate-600", previewClass: "bg-white/[0.06]" },
];
const BUTTON_STYLE_META = Object.fromEntries(BUTTON_STYLE_OPTIONS.map((o) => [o.value, o]));


function parseSettingMap(value) {
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

// Keys per tab — Lưu chỉ gửi keys của tab đang mở
const TAB_KEYS = {
  shop:     ["SHOP_NAME", "SHOP_DESC", "SHOP_LOGO", "SHOP_SUPPORT_USERNAME", "WELCOME_GREETING"],
  general:  ["CURRENCY", "TIMEZONE", "MIN_DEPOSIT", "MAX_DEPOSIT", "ORDER_EXPIRE_MINUTES", "USER_COUNT_OFFSET"],
  payment:  [
    "BANK_CODE", "SHOP_BANK_NAME", "SHOP_BANK_ACCOUNT", "SHOP_BANK_ACCOUNT_NAME",
    "SUPPORT_CHANNEL_URL", "ORDER_NOTIFY_CHANNEL", "ORDER_CHANNEL_NOTIFY_ENABLED", "ORDER_BOT_BROADCAST_ENABLED", "DEPOSIT_PRESETS",
    "CRYPTO_PAY_ENABLED", "CRYPTO_POLL_ENABLED", "CRYPTO_POLL_INTERVAL_MS", "CRYPTO_EXPIRE_MINUTES",
    "CRYPTO_USD_VND_RATE", "TRC20_USDT_ADDRESS", "TRONGRID_API_KEY", "BEP20_USDT_ADDRESS",
    "BINANCE_API_KEY", "BINANCE_API_SECRET", "BINANCE_PAY_ID", "BINANCE_PAY_TOKEN",
    "CRYPTOPAY_ENABLED", "CRYPTOPAY_ASSET", "CRYPTOPAY_API_TOKEN", "CRYPTOPAY_API_BASE",
  ],
  security: ["ADMIN_IDS", "ADMIN_SECRET"],
  theme:    ["DARK_MODE", "ACCENT_COLOR"],
};

// Key mà API không trả giá trị thật về (chỉ trả cờ <KEY>_SET). Ô nhập rỗng nghĩa
// là "không đổi", không phải "xoá" — xem saveTab().
const SECRET_KEYS = new Set([
  "BINANCE_API_SECRET", "BINANCE_PAY_TOKEN", "CRYPTOPAY_API_TOKEN", "TRONGRID_API_KEY", "ADMIN_SECRET",
]);

// Crypto Bot tính giá theo USD nên chỉ nhận stablecoin neo 1 USD.
const CRYPTOPAY_ASSETS = ["USDT", "USDC"];

export default function Settings() {
  const [activeTab, setActiveTab] = useState("shop");
  const [saved, setSaved] = useState(false);
  const qc = useQueryClient();

  const { data, isLoading } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const settings = data?.settings || {};

  // Pre-populate form với dữ liệu thật khi load xong
  const [form, setForm] = useState({});
  const [iconEmojis, setIconEmojis] = useState({});
  const [iconIds, setIconIds] = useState({});
  const [buttonStyles, setButtonStyles] = useState({});
  const [iconCheckResult, setIconCheckResult] = useState(null);
  useEffect(() => {
    if (data) {
      // The query result is the source used to reset the editable form snapshot.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setForm(data.settings || {});
      setIconEmojis(parseSettingMap(data.settings?.menu_buttons));
      setIconIds(parseSettingMap(data.settings?.menu_button_ids));
      setButtonStyles(parseSettingMap(data.settings?.menu_button_styles));
    }
  }, [data]);

  const f = (key) => form[key] ?? settings[key] ?? "";
  const set = (key, val) => setForm((p) => ({ ...p, [key]: val }));

  const saveMut = useMutation({
    mutationFn: api.updateSettings,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    },
  });

  // Thử token Crypto Bot (kể cả token chưa lưu) — token không bao giờ được trả về.
  const [cpTest, setCpTest] = useState(null);
  const cpTestMut = useMutation({
    mutationFn: api.cryptopayTest,
    onSuccess: setCpTest,
    onError: (e) => setCpTest({ ok: false, error: e.response?.data?.error || e.message }),
  });

  const iconCheckMut = useMutation({
    mutationFn: api.checkMenuIcons,
    onSuccess: setIconCheckResult,
  });

  // Danh sách icon key lấy từ server (menu-config.js) — không hardcode lại ở FE.
  const { data: iconKeyData } = useQuery({
    queryKey: ["icon-keys"],
    queryFn: api.iconKeys,
    enabled: activeTab === "icons",
    staleTime: Infinity,
  });
  const iconGroups = iconKeyData?.groups || EMPTY_GROUPS;
  const iconLabels = useMemo(
    () => Object.fromEntries(iconGroups.flatMap((g) => g.items.map((i) => [i.key, i.label]))),
    [iconGroups],
  );

  // === Emoji pack ===
  const [packName, setPackName] = useState("");
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [onlyMenuButtons, setOnlyMenuButtons] = useState(false);
  const [pack, setPack] = useState(null);
  const [pickerKey, setPickerKey] = useState(null); // key đang chọn emoji
  const [autoMapInfo, setAutoMapInfo] = useState(null);

  // Key nào chưa có custom emoji ID -> vẫn là icon tĩnh.
  const missingKeys = useMemo(
    () => iconGroups.flatMap((g) => g.items.map((i) => i.key)).filter((k) => !iconIds[k]?.trim()),
    [iconGroups, iconIds],
  );
  const menuStyleCount = useMemo(
    () => iconGroups.flatMap((g) => g.items).filter((i) => i.defaultStyle).length,
    [iconGroups],
  );
  const visibleGroups = useMemo(() => {
    if (!onlyMissing && !onlyMenuButtons) return iconGroups;
    return iconGroups
      .map((g) => ({
        ...g,
        items: g.items.filter((i) => {
          if (onlyMenuButtons && !i.defaultStyle) return false;
          if (onlyMissing && iconIds[i.key]?.trim()) return false;
          return true;
        }),
      }))
      .filter((g) => g.items.length > 0);
  }, [iconGroups, iconIds, onlyMissing, onlyMenuButtons]);

  const packMut = useMutation({
    mutationFn: api.emojiPack,
    onSuccess: (d) => { setPack(d); setAutoMapInfo(null); },
    onError: () => setPack(null),
  });

  function loadPack() {
    const name = packName.trim();
    if (!name) return;
    setPack(null);
    packMut.mutate(name);
  }

  // Gán ID hàng loạt: với mỗi key, tìm emoji trong pack trùng emoji Unicode đang dùng.
  function autoMapFromPack() {
    if (!pack?.stickers?.length) return;
    const byEmoji = new Map();
    for (const s of pack.stickers) {
      if (s.emoji && !byEmoji.has(s.emoji)) byEmoji.set(s.emoji, s.id);
    }
    const nextIds = { ...iconIds };
    const matched = [];
    const unmatched = [];
    for (const group of iconGroups) {
      for (const { key, label, def } of group.items) {
        // Khi đang lọc "chưa động", không ghi đè ID đã chọn tay.
        if (onlyMissing && nextIds[key]?.trim()) continue;
        const current = iconEmojis[key] ?? def;
        const found = byEmoji.get(current) || byEmoji.get(String(current).replace(/️/g, ""));
        if (found) { nextIds[key] = found; matched.push(key); }
        else unmatched.push(label || key);
      }
    }
    setIconIds(nextIds);
    setIconCheckResult(null);
    setAutoMapInfo({ matched: matched.length, unmatched });
  }

  function pickEmoji(key, sticker) {
    setIconIds((p) => ({ ...p, [key]: sticker.id }));
    if (sticker.emoji) setIconEmojis((p) => ({ ...p, [key]: sticker.emoji }));
    setIconCheckResult(null);
    setPickerKey(null);
  }

  function saveIcons() {
    const cleanIds = Object.fromEntries(Object.entries(iconIds).filter(([, v]) => v?.trim()));
    const cleanStyles = Object.fromEntries(
      Object.entries(buttonStyles).filter(([, v]) => v && BUTTON_STYLE_META[v]),
    );
    saveMut.mutate({
      menu_buttons: JSON.stringify(iconEmojis),
      menu_button_ids: JSON.stringify(cleanIds),
      menu_button_styles: JSON.stringify(cleanStyles),
    });
  }

  function setButtonStyle(key, value, defaultStyle) {
    setButtonStyles((p) => {
      const next = { ...p };
      if (!value || value === defaultStyle) delete next[key];
      else next[key] = value;
      return next;
    });
  }

  function checkIcons() {
    const cleanIds = Object.fromEntries(Object.entries(iconIds).filter(([, value]) => value?.trim()));
    setIconCheckResult(null);
    iconCheckMut.mutate(cleanIds);
  }

  function resetIcon(key) {
    setIconEmojis(p => { const n = { ...p }; delete n[key]; return n; });
    setIconIds(p => { const n = { ...p }; delete n[key]; return n; });
    setButtonStyles(p => { const n = { ...p }; delete n[key]; return n; });
    setIconCheckResult(null);
  }

  function saveTab() {
    const keys = TAB_KEYS[activeTab] || [];
    const payload = Object.fromEntries(keys.map((k) => [k, f(k)]).filter(([k, v]) => {
      if (v === undefined || v === null) return false;
      // Secret không được trả về khi GET (chỉ có cờ *_SET), nên ô nhập luôn rỗng.
      // Gửi chuỗi rỗng đi là XOÁ secret đã lưu — chỉ gửi khi admin thật sự nhập mới.
      if (SECRET_KEYS.has(k) && !String(v).trim()) return false;
      return true;
    }));
    if (!Object.keys(payload).length) return;
    saveMut.mutate(payload);
  }

  const shopInitials = (f("SHOP_NAME") || "S").slice(0, 2).toUpperCase();

  if (isLoading) return (
    <div className="flex items-center justify-center py-20 text-sm text-gray-400">Đang tải cấu hình...</div>
  );

  return (
    <div className="space-y-4 pb-10">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="eyebrow text-slate-400">CORE // SYSTEM CONFIGURATION</span>
            <span className="w-1 h-1 rounded-full bg-slate-600" />
            <span className="text-[10px] font-mono text-indigo-400">GLOBAL SETTINGS</span>
          </div>
          <h1 className="text-xl font-bold text-slate-100 tracking-tight flex items-center gap-2">
            Cấu hình Hệ thống
          </h1>
          <p className="text-xs text-slate-400 mt-0.5 tracking-tight">
            Quản trị các tham số cốt lõi của cửa hàng, cổng thanh toán ngân hàng, bảo mật và tùy biến icons
          </p>
        </div>
        {saved && (
          <span className="flex items-center gap-1.5 text-xs font-mono text-emerald-400 bg-emerald-950/40 border border-emerald-800/40 px-3 py-1.5 rounded-md">
            <CheckCircle2 size={13} /> ĐÃ LƯU THÀNH CÔNG
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Tab list sidebar - 3 cols */}
        <div className="lg:col-span-3">
          <div className="bento-card p-1.5 space-y-1">
            {TABS.map((t) => (
              <button
                key={t.key}
                onClick={() => setActiveTab(t.key)}
                className={`w-full text-left px-3 py-2 text-xs font-mono rounded-md transition-all cursor-pointer flex items-center justify-between ${
                  activeTab === t.key
                    ? "bg-indigo-600 text-white font-medium shadow-sm"
                    : "text-slate-400 hover:text-slate-200 hover:bg-slate-800/50"
                }`}
              >
                <span>{t.label}</span>
                {activeTab === t.key && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
              </button>
            ))}
          </div>
        </div>

        {/* Panel - 9 cols */}
        <div className="lg:col-span-9 bento-card p-5">

          {/* ── Shop Tab ── */}
          {activeTab === "shop" && (
            <div>
              <h2 className="text-sm font-semibold text-white mb-4">Thông tin cửa hàng</h2>
              <div className="flex items-start gap-5">
                <div className="w-14 h-14 rounded-xl bg-primary-500 flex items-center justify-center flex-shrink-0 text-white text-lg font-bold">
                  {shopInitials}
                </div>
                <div className="flex-1 space-y-3">
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">TÊN CỬA HÀNG</label>
                    <input value={f("SHOP_NAME")} onChange={(e) => set("SHOP_NAME", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="Tên shop hiển thị trong bot" />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">MÔ TẢ</label>
                    <textarea value={f("SHOP_DESC")} onChange={(e) => set("SHOP_DESC", e.target.value)} rows={2}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm resize-none" placeholder="Mô tả ngắn..." />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">LOGO URL</label>
                    <input value={f("SHOP_LOGO")} onChange={(e) => set("SHOP_LOGO", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="https://..." />
                    <p className="text-xs text-gray-600 mt-1">PNG vuông không nền, tối giản</p>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">USERNAME HỖ TRỢ</label>
                    <input value={f("SHOP_SUPPORT_USERNAME")} onChange={(e) => set("SHOP_SUPPORT_USERNAME", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="@username" />
                    <p className="text-xs text-gray-600 mt-1">Hiện khi giao hàng thất bại</p>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">LỜI CHÀO /start</label>
                    <textarea value={f("WELCOME_GREETING")} onChange={(e) => set("WELCOME_GREETING", e.target.value)} rows={2}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm resize-none" placeholder="Chào {name}. Đây là bảng điều khiển mua hàng của bạn." />
                    <p className="text-xs text-gray-600 mt-1">Hiện khi user gõ /start. Dùng <code className="bg-white/10 px-1 rounded">{"{name}"}</code> để chèn tên user.</p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── General Tab ── */}
          {activeTab === "general" && (
            <div>
              <h2 className="text-sm font-semibold text-white mb-4">Cài đặt chung</h2>
              <div className="space-y-4">
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">ĐƠN VỊ TIỀN TỆ</label>
                  <select value={f("CURRENCY")} onChange={(e) => set("CURRENCY", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm">
                    <option value="VND">VND — Việt Nam Đồng</option>
                    <option value="USD">USD — US Dollar</option>
                    <option value="USDT">USDT — Tether</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">MÚI GIỜ</label>
                  <select value={f("TIMEZONE")} onChange={(e) => set("TIMEZONE", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm">
                    <option value="Asia/Ho_Chi_Minh">Asia/Ho_Chi_Minh (UTC+7)</option>
                    <option value="Asia/Bangkok">Asia/Bangkok (UTC+7)</option>
                    <option value="Asia/Singapore">Asia/Singapore (UTC+8)</option>
                    <option value="UTC">UTC</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">NẠP TỐI THIỂU (VND)</label>
                  <input type="number" value={f("MIN_DEPOSIT")} onChange={(e) => set("MIN_DEPOSIT", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="10000" min="0" step="1000" />
                  <p className="text-xs text-gray-600 mt-1">Số tiền tối thiểu mỗi lần nạp ví</p>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">NẠP TỐI ĐA (VND)</label>
                  <input type="number" value={f("MAX_DEPOSIT")} onChange={(e) => set("MAX_DEPOSIT", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="0 = không giới hạn" min="0" step="1000" />
                  <p className="text-xs text-gray-600 mt-1">Số tiền tối đa mỗi lần nạp ví (0 = không giới hạn)</p>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">THỜI GIAN HẾT HẠN ĐƠN (PHÚT)</label>
                  <input type="number" value={f("ORDER_EXPIRE_MINUTES")} onChange={(e) => set("ORDER_EXPIRE_MINUTES", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="10" min="1" max="1440" />
                  <p className="text-xs text-gray-600 mt-1">Đơn QR chưa thanh toán sẽ tự hủy sau số phút này (1–1440)</p>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">SỐ THÀNH VIÊN ẢO</label>
                  <input type="number" value={f("USER_COUNT_OFFSET")} onChange={(e) => set("USER_COUNT_OFFSET", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="0" min="0" step="100" />
                  <p className="text-xs text-gray-600 mt-1">Cộng thêm vào số thành viên hiển thị trong menu bot (0 = tắt)</p>
                </div>
              </div>
            </div>
          )}

          {/* ── Payment & Channel Tab ── */}
          {activeTab === "payment" && (
            <div>
              <h2 className="text-sm font-semibold text-white mb-4">Thông tin ngân hàng & Kênh thông báo</h2>
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">MÃ NGÂN HÀNG (VietQR)</label>
                    <input value={f("BANK_CODE")} onChange={(e) => set("BANK_CODE", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm uppercase" placeholder="MB" />
                    <p className="text-xs text-gray-600 mt-1">VD: MB, VCB, TCB, ACB...</p>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">TÊN NGÂN HÀNG</label>
                    <input value={f("SHOP_BANK_NAME")} onChange={(e) => set("SHOP_BANK_NAME", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="MBBank" />
                  </div>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">SỐ TÀI KHOẢN</label>
                  <input value={f("SHOP_BANK_ACCOUNT")} onChange={(e) => set("SHOP_BANK_ACCOUNT", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="0123456789" />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">CHỦ TÀI KHOẢN</label>
                  <input value={f("SHOP_BANK_ACCOUNT_NAME")} onChange={(e) => set("SHOP_BANK_ACCOUNT_NAME", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm uppercase" placeholder="NGUYEN VAN A" />
                  <p className="text-xs text-gray-600 mt-1">Thông tin này dùng để tạo mã QR chuyển khoản</p>
                </div>

                <div className="border-t border-white/[0.07] pt-4 mt-2">
                  <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-3">Kênh thông báo</h3>
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] px-3 py-2">
                        <span className="text-sm text-gray-300">Báo đơn vào channel</span>
                        <input type="checkbox" checked={f("ORDER_CHANNEL_NOTIFY_ENABLED") !== "false"}
                          onChange={(e) => set("ORDER_CHANNEL_NOTIFY_ENABLED", String(e.target.checked))} />
                      </label>
                      <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] px-3 py-2">
                        <span className="text-sm text-gray-300">Báo đơn trong bot</span>
                        <input type="checkbox" checked={f("ORDER_BOT_BROADCAST_ENABLED") !== "false"}
                          onChange={(e) => set("ORDER_BOT_BROADCAST_ENABLED", String(e.target.checked))} />
                      </label>
                    </div>
                    <div>
                      <label className="text-xs font-medium text-gray-400 block mb-1.5">LINK CHANNEL KHÁCH HÀNG</label>
                      <input value={f("SUPPORT_CHANNEL_URL")} onChange={(e) => set("SUPPORT_CHANNEL_URL", e.target.value)}
                        className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="https://t.me/your_channel" />
                      <p className="text-xs text-gray-600 mt-1">Nút "Vào Channel Khách Hàng" hiện sau khi giao hàng</p>
                    </div>
                    <div>
                      <label className="text-xs font-medium text-gray-400 block mb-1.5">CHANNEL BÁO ĐƠN MỚI</label>
                      <input value={f("ORDER_NOTIFY_CHANNEL")} onChange={(e) => set("ORDER_NOTIFY_CHANNEL", e.target.value)}
                        className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="-1001234567890 hoặc @channel" />
                      <p className="text-xs text-gray-600 mt-1">Bot gửi thông báo mỗi khi có đơn tự giao. Bot phải là admin của channel.</p>
                    </div>
                  </div>
                </div>

                <div className="border-t border-white/[0.07] pt-4 mt-2">
                  <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-3">Mức nạp nhanh</h3>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">CÁC MỨC GỢI Ý (VND)</label>
                    <input value={f("DEPOSIT_PRESETS")} onChange={(e) => set("DEPOSIT_PRESETS", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="50000, 100000, 200000, 500000" />
                    <p className="text-xs text-gray-600 mt-1">Các nút gợi ý số tiền khi nạp ví, phân cách bằng dấu phẩy. Để trống = mặc định.</p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Security Tab ── */}
          {activeTab === "payment" && (
            <div className="mt-5 pt-4 border-t border-white/[0.07]">
              <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-3">USDT BEP20 / TRC20 / Binance Pay</h3>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] px-3 py-2">
                  <span className="text-sm text-gray-300">Bật thanh toán USDT</span>
                  <input type="checkbox" checked={f("CRYPTO_PAY_ENABLED") !== "false"} onChange={(e) => set("CRYPTO_PAY_ENABLED", String(e.target.checked))} />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] px-3 py-2">
                  <span className="text-sm text-gray-300">Bật auto scan</span>
                  <input type="checkbox" checked={f("CRYPTO_POLL_ENABLED") !== "false"} onChange={(e) => set("CRYPTO_POLL_ENABLED", String(e.target.checked))} />
                </label>
              </div>
              <div className="grid grid-cols-3 gap-3 mt-3">
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">TY GIA DU PHONG USD/VND</label>
                  <input type="number" value={f("CRYPTO_USD_VND_RATE")} onChange={(e) => set("CRYPTO_USD_VND_RATE", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="26500" min="1" />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">HET HAN USDT (PHUT)</label>
                  <input type="number" value={f("CRYPTO_EXPIRE_MINUTES")} onChange={(e) => set("CRYPTO_EXPIRE_MINUTES", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="20" min="1" />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">SCAN INTERVAL (MS)</label>
                  <input type="number" value={f("CRYPTO_POLL_INTERVAL_MS")} onChange={(e) => set("CRYPTO_POLL_INTERVAL_MS", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm" placeholder="15000" min="5000" />
                </div>
              </div>
              <div className="space-y-3 mt-3">
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">BINANCE API KEY</label>
                  <input value={f("BINANCE_API_KEY")} onChange={(e) => set("BINANCE_API_KEY", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="API key (chi can quyen doc)" />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">
                    BINANCE API SECRET
                    {settings.BINANCE_API_SECRET_SET === "1" && (
                      <span className="ml-2 text-emerald-400 normal-case font-normal">đã lưu</span>
                    )}
                  </label>
                  <input type="password" value={f("BINANCE_API_SECRET")} onChange={(e) => set("BINANCE_API_SECRET", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
                    placeholder={settings.BINANCE_API_SECRET_SET === "1" ? "••••••• (để trống nếu không đổi)" : "API secret"} />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">VI USDT BEP20 (dia chi nap Binance)</label>
                  <input value={f("BEP20_USDT_ADDRESS")} onChange={(e) => set("BEP20_USDT_ADDRESS", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="0x..." />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">VI USDT TRC20 (dia chi nap Binance)</label>
                  <input value={f("TRC20_USDT_ADDRESS")} onChange={(e) => set("TRC20_USDT_ADDRESS", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="T..." />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">
                    TRONGRID API KEY (du phong cho TRC20)
                    {settings.TRONGRID_API_KEY_SET === "1" && (
                      <span className="ml-2 text-emerald-400 normal-case font-normal">đã lưu</span>
                    )}
                  </label>
                  <input type="password" value={f("TRONGRID_API_KEY")} onChange={(e) => set("TRONGRID_API_KEY", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
                    placeholder={settings.TRONGRID_API_KEY_SET === "1" ? "••••••• (để trống nếu không đổi)" : "API key"} />
                </div>
              </div>
              <div className="mt-4 pt-3 border-t border-white/[0.07] space-y-3">
                <h4 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Binance Pay (chuyen noi bo, khong on-chain)</h4>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">BINANCE PAY ID (nguoi nhan)</label>
                  <input value={f("BINANCE_PAY_ID")} onChange={(e) => set("BINANCE_PAY_ID", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="Pay ID / so dien thoai dang ky Binance" />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">
                    TOKEN THUEAPIBANK (doc lich su Binance Pay)
                    {settings.BINANCE_PAY_TOKEN_SET === "1" && (
                      <span className="ml-2 text-emerald-400 normal-case font-normal">đã lưu</span>
                    )}
                  </label>
                  <input type="password" value={f("BINANCE_PAY_TOKEN")} onChange={(e) => set("BINANCE_PAY_TOKEN", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
                    placeholder={settings.BINANCE_PAY_TOKEN_SET === "1" ? "••••••• (để trống nếu không đổi)" : "token"} />
                </div>
              </div>
              <div className="mt-4 pt-3 border-t border-white/[0.07] space-y-3">
                <h4 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Crypto Bot (@CryptoBot — Crypto Pay)</h4>
                <label className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] px-3 py-2">
                  <span className="text-sm text-gray-300">Bật thanh toán Crypto Bot</span>
                  <input type="checkbox" checked={f("CRYPTOPAY_ENABLED") !== "false"} onChange={(e) => set("CRYPTOPAY_ENABLED", String(e.target.checked))} />
                </label>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">
                    API TOKEN CRYPTO PAY (@CryptoBot → Crypto Pay → Create App)
                    {settings.CRYPTOPAY_API_TOKEN_SET === "1" && (
                      <span className="ml-2 text-emerald-400 normal-case font-normal">đã lưu</span>
                    )}
                  </label>
                  <input type="password" autoComplete="off" value={f("CRYPTOPAY_API_TOKEN")} onChange={(e) => set("CRYPTOPAY_API_TOKEN", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
                    placeholder={settings.CRYPTOPAY_API_TOKEN_SET === "1" ? "••••••• (để trống nếu không đổi)" : "123456:AAxxxxxxxx"} />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">ASSET THANH TOÁN</label>
                    <select value={f("CRYPTOPAY_ASSET") || "USDT"} onChange={(e) => set("CRYPTOPAY_ASSET", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm">
                      {CRYPTOPAY_ASSETS.map((a) => <option key={a} value={a}>{a}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-400 block mb-1.5">API BASE (để trống = mainnet)</label>
                    <input value={f("CRYPTOPAY_API_BASE")} onChange={(e) => set("CRYPTOPAY_API_BASE", e.target.value)}
                      className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="https://testnet-pay.crypt.bot/api" />
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <button type="button" disabled={cpTestMut.isPending}
                    onClick={() => { setCpTest(null); cpTestMut.mutate({ token: String(form.CRYPTOPAY_API_TOKEN || "").trim() }); }}
                    className="px-3 py-1.5 rounded-lg border border-white/[0.12] text-xs text-gray-200 hover:bg-white/[0.06] disabled:opacity-50">
                    {cpTestMut.isPending ? "Đang kiểm tra…" : "Kiểm tra kết nối"}
                  </button>
                  {cpTest?.ok && (
                    <span className="text-xs text-emerald-400">
                      Kết nối OK — app <b>{cpTest.appName || cpTest.appId}</b>{cpTest.botUsername ? ` (@${cpTest.botUsername})` : ""}
                    </span>
                  )}
                  {cpTest && !cpTest.ok && <span className="text-xs text-red-400">{cpTest.error}</span>}
                </div>
                <div className="rounded-lg border border-amber-800/30 bg-amber-950/30 px-3 py-2.5 text-xs text-amber-300 space-y-1">
                  <p>Webhook (tuỳ chọn, bot vẫn tự đối soát mỗi 20 giây): đặt trong Crypto Pay → My Apps → Webhooks tới <code className="bg-white/10 px-1 rounded">{window.location.origin}/webhook/cryptopay</code></p>
                  <p>Giá được tính theo USD nên <b>chỉ hỗ trợ stablecoin USDT / USDC</b> — chọn coin biến động (TON, BTC…) sẽ tính sai giá.</p>
                  <p>Token chỉ lưu ở server và không bao giờ hiện lại; để trống ô token khi lưu nghĩa là giữ nguyên token cũ.</p>
                </div>
              </div>
              <div className="mt-3 rounded-lg border border-amber-800/30 bg-amber-950/30 px-3 py-2.5 text-xs text-amber-300 space-y-1">
                <p>Xác nhận nạp USDT đọc từ lịch sử nạp của tài khoản Binance (mọi mạng, một API).</p>
                <p>Vì vậy ví nhận phải là <b>địa chỉ nạp của chính tài khoản Binance</b> đó. API key chỉ cần quyền đọc — <b>không</b> bật rút tiền hay giao dịch.</p>
                <p>Chưa nhập key Binance thì BEP20 bị ẩn khỏi bot (không có cách đối soát); TRC20 vẫn chạy qua TronGrid.</p>
                <p><b>Binance Pay là luồng tiền riêng</b>, không nằm trong lịch sử nạp on-chain ở trên. Thiếu Pay ID hoặc token thì nút Binance Pay bị ẩn.</p>
                <p>Binance Pay <b>không mang nội dung chuyển khoản</b>: bot khớp đơn hoàn toàn bằng số USDT lẻ duy nhất, và không hiện QR (Pay ID không quét được).</p>
              </div>
              <p className="text-xs text-gray-600 mt-3">QR USDT được bot tự tạo trong Telegram. Khách cần chuyển đúng số USDT lẻ để hệ thống tự khớp.</p>
            </div>
          )}

          {activeTab === "security" && (
            <div>
              <h2 className="text-sm font-semibold text-white mb-4">Bảo mật & Telegram</h2>
              <div className="space-y-4">
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">ADMIN TELEGRAM IDs</label>
                  <input value={f("ADMIN_IDS")} onChange={(e) => set("ADMIN_IDS", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono" placeholder="123456789,987654321" />
                  <p className="text-xs text-gray-600 mt-1">Phân cách bằng dấu phẩy. Cần restart bot để có hiệu lực.</p>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-400 block mb-1.5">ADMIN SECRET (API token)</label>
                  <input type="password" value={f("ADMIN_SECRET")} onChange={(e) => set("ADMIN_SECRET", e.target.value)}
                    className="w-full glass-input rounded-lg px-3 py-2 text-sm font-mono"
                    placeholder={settings.ADMIN_SECRET_SET === "1" ? "••••••• (để trống nếu không đổi)" : "••••••••••••••••"} />
                  <p className="text-xs text-gray-600 mt-1">Token dùng xác thực request đến API admin</p>
                </div>
                <div className="bg-amber-950/30 border border-amber-800/30 rounded-lg px-3 py-2.5 text-xs text-amber-300 space-y-1">
                  <p>⚠ Các giá trị này đọc từ <code className="bg-white/10 px-1 rounded">.env</code>, không phải DB. Thay đổi ở đây chỉ lưu vào DB để tham khảo.</p>
                  <p>Để có hiệu lực thật sự: cập nhật <code className="bg-white/10 px-1 rounded">.env</code> rồi chạy <code className="bg-white/10 px-1 rounded">pm2 restart all</code>.</p>
                </div>
              </div>
            </div>
          )}

          {/* ── Theme Tab ── */}
          {activeTab === "theme" && (
            <div>
              <h2 className="text-sm font-semibold text-white mb-4">Giao diện</h2>
              <div className="space-y-5">
                <div className="flex items-center justify-between py-3 border-b border-white/[0.07]">
                  <div>
                    <p className="text-sm font-medium text-gray-300">Chế độ tối</p>
                    <p className="text-xs text-gray-500">Lưu tùy chọn giao diện</p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input type="checkbox" className="sr-only peer"
                      checked={f("DARK_MODE") === "true"}
                      onChange={(e) => {
                        set("DARK_MODE", String(e.target.checked));
                        saveMut.mutate({ DARK_MODE: String(e.target.checked) });
                      }} />
                    <div className="w-9 h-5 bg-white/[0.15] rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-primary-500" />
                  </label>
                </div>
                <div>
                  <p className="text-sm font-medium text-gray-300 mb-3">Màu chủ đạo</p>
                  <div className="flex gap-2 flex-wrap">
                    {[
                      { hex: "#10b981", name: "Emerald" },
                      { hex: "#3b82f6", name: "Blue" },
                      { hex: "#8b5cf6", name: "Purple" },
                      { hex: "#f59e0b", name: "Amber" },
                      { hex: "#ef4444", name: "Red" },
                      { hex: "#ec4899", name: "Pink" },
                    ].map(({ hex, name }) => (
                      <button key={hex} title={name}
                        onClick={() => { set("ACCENT_COLOR", hex); saveMut.mutate({ ACCENT_COLOR: hex }); }}
                        className={`w-8 h-8 rounded-lg transition-transform hover:scale-110 ${
                          f("ACCENT_COLOR") === hex ? "ring-2 ring-white ring-offset-2 ring-offset-black scale-110" : "border-2 border-white/20"
                        }`}
                        style={{ backgroundColor: hex }} />
                    ))}
                  </div>
                  {f("ACCENT_COLOR") && (
                    <p className="text-xs text-gray-500 mt-2">Màu hiện tại: <span className="font-mono">{f("ACCENT_COLOR")}</span></p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── Icons Tab ── */}
          {activeTab === "icons" && (
            <div className="space-y-6">
              {/* Header */}
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-sm font-semibold text-white mb-1">Icons & Màu nút menu bot ({Object.keys(iconLabels).length})</h2>
                  <p className="text-xs text-gray-500 leading-relaxed">
                    Đổi emoji, thêm ID icon động và chọn màu nền nút (Xanh dương / Xanh lá / Đỏ / Không màu) cho bàn phím dưới và menu chính.<br />
                    Lấy ID: nạp emoji pack ở dưới, hoặc gửi custom emoji vào bot → bot trả về ID ngay.<br />
                    <span className="text-gray-600">Icon ✨ là icon động — màu nút hiển thị trên Telegram bản hỗ trợ Bot API mới.</span>
                  </p>
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  <button onClick={() => setOnlyMenuButtons((v) => !v)}
                    className={`flex-shrink-0 flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium border transition-colors ${
                      onlyMenuButtons
                        ? "bg-sky-500/20 text-sky-200 border-sky-500/40 hover:bg-sky-500/30"
                        : "bg-white/[0.06] text-gray-200 border-white/[0.08] hover:bg-white/[0.1]"
                    }`}>
                    <Filter size={13} />
                    {onlyMenuButtons ? `Đang lọc: ${menuStyleCount} nút Menu` : `Nút Menu & Màu (${menuStyleCount})`}
                  </button>
                  {Object.keys(buttonStyles).length > 0 && (
                    <button onClick={() => setButtonStyles({})}
                      className="flex-shrink-0 flex items-center gap-1.5 px-3 py-2 bg-white/[0.06] text-gray-300 border border-white/[0.08] rounded-lg text-sm font-medium hover:bg-white/[0.1] transition-colors"
                      title="Khôi phục màu nút menu về mặc định">
                      ↩ Reset màu
                    </button>
                  )}
                  <button onClick={() => setOnlyMissing((v) => !v)}
                    className={`flex-shrink-0 flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium border transition-colors ${
                      onlyMissing
                        ? "bg-amber-500/20 text-amber-200 border-amber-500/40 hover:bg-amber-500/30"
                        : "bg-white/[0.06] text-gray-200 border-white/[0.08] hover:bg-white/[0.1]"
                    }`}>
                    <Filter size={13} />
                    {onlyMissing ? `Đang lọc: ${missingKeys.length} chưa động` : `Chỉ hiện chưa động (${missingKeys.length})`}
                  </button>
                  <button onClick={checkIcons} disabled={iconCheckMut.isPending}
                    className="flex-shrink-0 flex items-center gap-1.5 px-4 py-2 bg-white/[0.06] text-gray-200 border border-white/[0.08] rounded-lg text-sm font-medium hover:bg-white/[0.1] disabled:opacity-50 transition-colors">
                    <RefreshCw size={13} className={iconCheckMut.isPending ? "animate-spin" : ""} />
                    {iconCheckMut.isPending ? "Đang kiểm tra..." : "Kiểm tra icon"}
                  </button>
                  <button onClick={saveIcons} disabled={saveMut.isPending}
                    className="flex-shrink-0 flex items-center gap-1.5 px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors shadow-glow-sm">
                    <Save size={13} />{saveMut.isPending ? "Đang lưu..." : "Lưu tất cả"}
                  </button>
                </div>
              </div>

              {saveMut.isError && (
                <div className="text-xs text-red-400 bg-red-950/40 border border-red-800/30 rounded-lg px-3 py-2">
                  Lỗi lưu: {saveMut.error?.response?.data?.error || saveMut.error?.message}
                </div>
              )}
              {saved && (
                <div className="text-xs text-emerald-400 bg-emerald-950/40 border border-emerald-800/30 rounded-lg px-3 py-2 flex items-center gap-1.5">
                  <CheckCircle2 size={12} /> Đã lưu thành công
                </div>
              )}
              {iconCheckMut.isError && (
                <div className="text-xs text-red-400 bg-red-950/40 border border-red-800/30 rounded-lg px-3 py-2">
                  Lỗi kiểm tra: {iconCheckMut.error?.response?.data?.error || iconCheckMut.error?.message}
                </div>
              )}
              {iconCheckResult && iconCheckResult.total === 0 && (
                <div className="text-xs text-amber-300 bg-amber-950/30 border border-amber-700/30 rounded-lg px-3 py-2">
                  Chưa có Custom Emoji ID nào để kiểm tra. Hãy nhập ID vào ít nhất một icon.
                </div>
              )}
              {iconCheckResult && iconCheckResult.total > 0 && iconCheckResult.invalid === 0 && (
                <div className="text-xs text-emerald-400 bg-emerald-950/40 border border-emerald-800/30 rounded-lg px-3 py-2 flex items-center gap-1.5">
                  <CheckCircle2 size={12} /> Telegram đã tải được toàn bộ {iconCheckResult.valid}/{iconCheckResult.total} icon.
                </div>
              )}
              {iconCheckResult?.invalid > 0 && (
                <div className="text-xs text-red-300 bg-red-950/40 border border-red-800/30 rounded-lg px-3 py-2 leading-relaxed">
                  Telegram tải được {iconCheckResult.valid}/{iconCheckResult.total} icon. Không tải được: {iconCheckResult.items
                    .filter((item) => !item.valid)
                    .map((item) => iconLabels[item.key] || item.key)
                    .join(", ")}.
                </div>
              )}

              {missingKeys.length > 0 && (
                <div className="text-xs text-amber-300 bg-amber-950/30 border border-amber-700/30 rounded-lg px-3 py-2 leading-relaxed">
                  <b>{missingKeys.length}</b> / {Object.keys(iconLabels).length} icon chưa có ID động — đang dùng emoji tĩnh.
                  Bấm <b className="text-gray-100">Chỉ hiện chưa động</b> để lọc ra đúng những dòng cần thay.
                </div>
              )}

              {/* ── Emoji pack loader ── */}
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <Sparkles size={14} className="text-primary-400" />
                  <h3 className="text-sm font-semibold text-white">Nạp emoji từ pack Telegram</h3>
                </div>
                <p className="text-xs text-gray-500 leading-relaxed">
                  Dán link <code className="bg-white/10 px-1 rounded">t.me/addemoji/...</code> hoặc tên pack.
                  Sau khi nạp, bấm <b className="text-gray-300">Tự động gán</b> để map toàn bộ icon theo emoji đang dùng,
                  hoặc bấm <b className="text-gray-300">Chọn</b> ở từng dòng để chỉ định thủ công.
                </p>
                <div className="flex flex-wrap gap-2">
                  <input
                    value={packName}
                    onChange={(e) => setPackName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") loadPack(); }}
                    placeholder="t.me/addemoji/MyPack hoặc MyPack"
                    className="glass-input rounded-lg px-3 py-2 text-sm flex-1 min-w-[220px]"
                  />
                  <button onClick={loadPack} disabled={packMut.isPending || !packName.trim()}
                    className="flex items-center gap-1.5 px-4 py-2 bg-white/[0.06] text-gray-200 border border-white/[0.08] rounded-lg text-sm font-medium hover:bg-white/[0.1] disabled:opacity-50 transition-colors">
                    <RefreshCw size={13} className={packMut.isPending ? "animate-spin" : ""} />
                    {packMut.isPending ? "Đang nạp..." : "Nạp pack"}
                  </button>
                  {pack?.stickers?.length > 0 && (
                    <button onClick={autoMapFromPack}
                      className="flex items-center gap-1.5 px-4 py-2 bg-primary-500/20 text-primary-200 border border-primary-500/40 rounded-lg text-sm font-medium hover:bg-primary-500/30 transition-colors">
                      <Wand2 size={13} /> Tự động gán
                    </button>
                  )}
                </div>

                {packMut.isError && (
                  <div className="text-xs text-red-400 bg-red-950/40 border border-red-800/30 rounded-lg px-3 py-2">
                    {packMut.error?.response?.data?.error || packMut.error?.message}
                  </div>
                )}
                {pack?.stickers?.length > 0 && (
                  <div className="text-xs text-emerald-400 bg-emerald-950/30 border border-emerald-800/30 rounded-lg px-3 py-2">
                    Đã nạp <b>{pack.title}</b> — {pack.stickers.length} custom emoji.
                  </div>
                )}
                {autoMapInfo && (
                  <div className="text-xs text-gray-300 bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 leading-relaxed">
                    Đã gán <b className="text-emerald-400">{autoMapInfo.matched}</b> icon từ pack.
                    {autoMapInfo.unmatched.length > 0 && (
                      <> Còn <b className="text-amber-400">{autoMapInfo.unmatched.length}</b> icon pack không có emoji tương ứng
                        {autoMapInfo.unmatched.length <= 12 && <>: {autoMapInfo.unmatched.join(", ")}</>} — chọn thủ công hoặc để nguyên emoji thường.</>
                    )}
                    {" "}Nhớ bấm <b className="text-gray-100">Lưu tất cả</b>.
                  </div>
                )}
              </div>

              {/* Groups */}
              {visibleGroups.map((group) => (
                <div key={group.id || group.label}>
                  <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2 px-1">{group.label}</h3>
                  <div className="rounded-xl border border-white/[0.06] overflow-hidden">
                    {group.items.map(({ key, label, def, defaultStyle }, idx) => {
                      const activeStyle = defaultStyle ? (buttonStyles[key] || defaultStyle) : null;
                      const styleMeta = activeStyle ? BUTTON_STYLE_META[activeStyle] : null;
                      const styleChanged = Boolean(defaultStyle && buttonStyles[key] && buttonStyles[key] !== defaultStyle);
                      const hasCustom = !!(iconIds[key]?.trim() || (iconEmojis[key] && iconEmojis[key] !== def) || styleChanged);
                      const checkedIcon = iconCheckResult?.items?.find((item) => item.key === key);
                      const activeSticker = iconIds[key]?.trim()
                        ? pack?.stickers?.find((s) => s.id === iconIds[key].trim())
                        : null;
                      return (
                        <div key={key}
                          className={`flex flex-wrap md:flex-nowrap items-center gap-3 px-4 py-3 ${idx < group.items.length - 1 ? "border-b border-white/[0.04]" : ""} hover:bg-white/[0.025] transition-colors`}>
                          {/* Preview */}
                          <div className={`relative w-9 h-9 rounded-lg flex items-center justify-center text-lg flex-shrink-0 transition-all ${
                            styleMeta
                              ? styleMeta.previewClass
                              : iconIds[key]?.trim()
                                ? "bg-primary-500/10 ring-1 ring-primary-500/40 shadow-[0_0_8px_rgba(139,92,246,0.3)]"
                                : "bg-white/[0.06]"
                          }`}>
                            {activeSticker?.thumbFileId
                              ? <EmojiThumb fileId={activeSticker.thumbFileId} emoji={iconEmojis[key] ?? def} size={26} />
                              : (iconEmojis[key] ?? def)}
                            {iconIds[key]?.trim() && (
                              <span className="absolute -top-1 -right-1 text-[9px] leading-none">✨</span>
                            )}
                          </div>
                          {/* Label */}
                          <div className="w-36 flex-shrink-0">
                            <p className="text-sm text-gray-300">{label}</p>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              {iconIds[key]?.trim()
                                ? checkedIcon
                                  ? <span className={`text-[10px] ${checkedIcon.valid ? "text-emerald-400" : "text-red-400"}`}>
                                      {checkedIcon.valid ? "✓ Đã tải được" : "Không tải được"}
                                    </span>
                                  : <span className="text-[10px] text-primary-400">✨ Icon động</span>
                                : (iconEmojis[key] && iconEmojis[key] !== def)
                                  ? <span className="text-[10px] text-yellow-500">● Đã đổi emoji</span>
                                  : null
                              }
                              {styleChanged && (
                                <span className="text-[10px] text-sky-400">● Đã đổi màu</span>
                              )}
                            </div>
                          </div>
                          {/* Emoji input */}
                          <input
                            value={iconEmojis[key] ?? def}
                            onChange={e => setIconEmojis(p => ({ ...p, [key]: e.target.value }))}
                            className="glass-input rounded-lg px-2 py-1.5 text-base text-center w-14 flex-shrink-0"
                            maxLength={8}
                            title="Emoji"
                          />
                          {/* Chọn từ pack */}
                          {pack?.stickers?.length > 0 && (
                            <button onClick={() => setPickerKey(pickerKey === key ? null : key)}
                              className={`flex-shrink-0 text-xs px-2 py-1.5 rounded-md border transition-colors ${
                                pickerKey === key
                                  ? "bg-primary-500/25 text-primary-100 border-primary-500/50"
                                  : "bg-white/[0.04] text-gray-400 border-white/[0.08] hover:text-white hover:bg-white/[0.08]"
                              }`}
                              title="Chọn emoji từ pack">Chọn</button>
                          )}
                          {/* ID input */}
                          <input
                            value={iconIds[key] ?? ""}
                            onChange={e => {
                              setIconIds(p => ({ ...p, [key]: e.target.value }));
                              setIconCheckResult(null);
                            }}
                            placeholder="ID icon động (để trống nếu không dùng)"
                            className="glass-input rounded-lg px-3 py-1.5 text-xs text-gray-300 font-mono flex-1 min-w-[140px]"
                          />
                          {/* Button style picker */}
                          {defaultStyle && (
                            <div className="flex items-center gap-1.5 flex-shrink-0 px-2 py-1 rounded-lg bg-white/[0.03] border border-white/[0.07]"
                              title={`Màu nút: ${styleMeta?.label || "Mặc định"}`}>
                              {BUTTON_STYLE_OPTIONS.map((opt) => {
                                const selected = activeStyle === opt.value;
                                return (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    onClick={() => setButtonStyle(key, opt.value, defaultStyle)}
                                    title={`${opt.label}${opt.value === defaultStyle ? " (mặc định)" : ""}`}
                                    aria-label={`Đặt màu ${opt.label} cho ${label}`}
                                    className={`w-4 h-4 rounded-full transition-transform ${opt.dotClass} ${
                                      selected
                                        ? "ring-2 ring-white ring-offset-1 ring-offset-slate-900 scale-110"
                                        : "opacity-55 hover:opacity-100 hover:scale-105"
                                    }`}
                                  />
                                );
                              })}
                            </div>
                          )}
                          {/* Reset */}
                          {hasCustom ? (
                            <button onClick={() => resetIcon(key)}
                              className="flex-shrink-0 text-xs px-2 py-1 rounded-md text-gray-500 hover:text-white hover:bg-white/[0.08] transition-colors"
                              title="Reset về mặc định">↩</button>
                          ) : (
                            <div className="w-8 flex-shrink-0" />
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {/* Lưới emoji của pack — hiện dưới nhóm đang mở picker */}
                  {pickerKey && group.items.some((i) => i.key === pickerKey) && pack?.stickers?.length > 0 && (
                    <div className="mt-2 rounded-xl border border-primary-500/30 bg-primary-950/20 p-3">
                      <div className="flex items-center justify-between mb-2">
                        <p className="text-xs text-gray-300">
                          Chọn emoji cho <b className="text-white">{iconLabels[pickerKey] || pickerKey}</b>
                        </p>
                        <button onClick={() => setPickerKey(null)}
                          className="text-gray-500 hover:text-white transition-colors" title="Đóng">
                          <X size={14} />
                        </button>
                      </div>
                      <div className="max-h-64 overflow-y-auto grid grid-cols-[repeat(auto-fill,minmax(40px,1fr))] gap-1">
                        {pack.stickers.map((s) => (
                          <button key={s.id} onClick={() => pickEmoji(pickerKey, s)}
                            className={`h-10 rounded-lg flex items-center justify-center transition-colors ${
                              iconIds[pickerKey] === s.id
                                ? "bg-primary-500/30 ring-1 ring-primary-400"
                                : "bg-white/[0.04] hover:bg-white/[0.12]"
                            }`}
                            title={`${s.emoji || ""} ${s.id}`}>
                            <EmojiThumb fileId={s.thumbFileId} emoji={s.emoji} size={26} />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}

              <div className="pt-2 flex items-center gap-3">
                <button onClick={saveIcons} disabled={saveMut.isPending}
                  className="flex items-center gap-1.5 px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors shadow-glow-sm hover:shadow-glow">
                  <Save size={13} />{saveMut.isPending ? "Đang lưu..." : "Lưu tất cả"}
                </button>
              </div>
            </div>
          )}

          {/* Save button — không hiện ở theme (auto-save) và icons (has own button) */}
          {activeTab !== "theme" && activeTab !== "icons" && (
            <div className="mt-5 pt-4 border-t border-white/[0.07] flex items-center gap-3">
              <button onClick={saveTab} disabled={saveMut.isPending}
                className="flex items-center gap-1.5 px-4 py-2 bg-primary-500 text-white rounded-lg text-sm font-medium hover:bg-primary-600 disabled:opacity-50 transition-colors shadow-glow-sm hover:shadow-glow">
                <Save size={13} />
                {saveMut.isPending ? "Đang lưu..." : "Lưu thay đổi"}
              </button>
              {saveMut.isError && (
                <span className="text-xs text-red-400">{saveMut.error?.response?.data?.error || "Lỗi lưu"}</span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
