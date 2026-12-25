import client from "./client";

export const api = {
  // Stats
  stats: (params) => client.get("/stats", { params }).then((r) => r.data),
  botStatus: () => client.get("/bot-status").then((r) => r.data),

  // Products
  products: (params) => client.get("/products", { params }).then((r) => r.data),
  createProduct: (data) => client.post("/products", data).then((r) => r.data),
  bulkCreateProducts: (data) => client.post("/products/bulk-create", data).then((r) => r.data),
  bulkProducts: (data) => client.post("/products/bulk", data).then((r) => r.data),
  apiLiveStocks: (data) => client.post("/products/api-live-stocks", data).then((r) => r.data),
  exportProductsStock: (ids) => client.post("/products/export-stock", { ids }).then((r) => r.data),
  updateProduct: (id, data) => client.put(`/products/${id}`, data).then((r) => r.data),
  deleteProduct: (id, hard = false) =>
    client.delete(`/products/${id}`, { params: hard ? { hard: "true" } : undefined }).then((r) => r.data),
  toggleProductActive: (id) => client.put(`/products/${id}/toggle-active`).then((r) => r.data),
  // unlisted: ẩn khỏi danh mục/web shop nhưng vẫn bán được qua deep link
  toggleProductUnlisted: (id) => client.put(`/products/${id}/toggle-unlisted`).then((r) => r.data),
  translateProduct: (data) => client.post("/products/translate", data).then((r) => r.data),

  // Categories
  categories: () => client.get("/categories").then((r) => r.data),
  createCategory: (data) => client.post("/categories", data).then((r) => r.data),
  updateCategory: (id, data) => client.put(`/categories/${id}`, data).then((r) => r.data),
  deleteCategory: (id) => client.delete(`/categories/${id}`).then((r) => r.data),
  translateCategory: (data) => client.post("/categories/translate", data).then((r) => r.data),
  bulkCreateCategories: (data) => client.post("/categories/bulk-create", data).then((r) => r.data),
  bulkCategories: (data) => client.post("/categories/bulk", data).then((r) => r.data),

  // Orders
  orders: (params) => client.get("/orders", { params }).then((r) => r.data),
  order: (id) => client.get(`/orders/${id}`).then((r) => r.data),
  updateOrderStatus: (id, status) => client.put(`/orders/${id}/status`, { status }).then((r) => r.data),
  refundOrder: (id, note) => client.post(`/orders/${id}/refund`, { note }).then((r) => r.data),
  redeliverOrder: (id) => client.post(`/orders/${id}/redeliver`).then((r) => r.data),
  clearOrderWip: (id) => client.post(`/orders/${id}/clear-wip`).then((r) => r.data),

  // Users / Customers
  users: (params) => client.get("/users", { params }).then((r) => r.data),
  userOrders: (id, params) => client.get(`/users/${id}/orders`, { params }).then((r) => r.data),
  userLogs: (id, params) => client.get(`/users/${encodeURIComponent(id)}/logs`, { params }).then((r) => r.data),
  clearUserBotLogs: (id) => client.delete(`/users/${encodeURIComponent(id)}/bot-logs`).then((r) => r.data),
  adjustWallet: (id, data) => client.put(`/users/${id}/wallet`, data).then((r) => r.data),
  blockUser: (id) => client.put(`/users/${id}/block`).then((r) => r.data),
  unblockUser: (id) => client.put(`/users/${id}/unblock`).then((r) => r.data),
  setOrderNotifications: (id, mode) => client.put(`/users/${id}/order-notifications`, { mode }).then((r) => r.data),

  // Transactions
  transactions: (params) => client.get("/transactions", { params }).then((r) => r.data),
  reverseRefund: (id) => client.post(`/transactions/${id}/reverse-refund`).then((r) => r.data),

  // Coupons
  coupons: () => client.get("/coupons").then((r) => r.data),
  createCoupon: (data) => client.post("/coupons", data).then((r) => r.data),
  updateCoupon: (id, data) => client.put(`/coupons/${id}`, data).then((r) => r.data),
  deleteCoupon: (id) => client.delete(`/coupons/${id}`).then((r) => r.data),

  // Giftcodes (mã quà tặng — cộng ví hoặc cấp API key free). Định danh bằng `code`.
  giftcodes: (params) => client.get("/giftcodes", { params }).then((r) => r.data),
  createGiftcode: (data) => client.post("/giftcodes", data).then((r) => r.data),
  updateGiftcode: (code, data) => client.put(`/giftcodes/${encodeURIComponent(code)}`, data).then((r) => r.data),
  toggleGiftcode: (code) => client.post(`/giftcodes/${encodeURIComponent(code)}/toggle`).then((r) => r.data),
  deleteGiftcode: (code) => client.delete(`/giftcodes/${encodeURIComponent(code)}`).then((r) => r.data),
  giftcodeRedemptions: (code, params) => client.get(`/giftcodes/${encodeURIComponent(code)}/redemptions`, { params }).then((r) => r.data),

  // Audit logs
  auditLogs: (params) => client.get("/audit-logs", { params }).then((r) => r.data),

  // Settings
  settings: () => client.get("/settings").then((r) => r.data),
  updateSettings: (data) => client.put("/settings", data).then((r) => r.data),
  checkMenuIcons: (iconIds) => client.post("/settings/check-icons", { iconIds }).then((r) => r.data),
  iconKeys: () => client.get("/settings/icon-keys").then((r) => r.data),
  emojiPack: (name) => client.get("/settings/emoji-pack", { params: { name } }).then((r) => r.data),
  // Ảnh emoji phải đi qua axios (auth bằng header x-admin-token, <img src> không gửi được header)
  emojiThumb: (fileId) =>
    client.get(`/settings/emoji-thumb/${fileId}`, { responseType: "blob" }).then((r) => URL.createObjectURL(r.data)),

  // VIP levels
  vipLevels: () => client.get("/vip-levels").then((r) => r.data),
  updateVipLevel: (id, data) => client.put(`/vip-levels/${id}`, data).then((r) => r.data),

  // API Providers
  apiProviders: () => client.get("/api-providers").then((r) => r.data),
  apiProviderBalances: () => client.get("/api-providers/balances").then((r) => r.data),
  apiRestockStatus: () => client.get("/api-restock/status").then((r) => r.data),
  createApiProvider: (data) => client.post("/api-providers", data).then((r) => r.data),
  updateApiProvider: (id, data) => client.put(`/api-providers/${id}`, data).then((r) => r.data),
  deleteApiProvider: (id, products = "keep") => client.delete(`/api-providers/${id}?products=${products}`).then((r) => r.data),
  apiProviderProducts: (id) => client.get(`/api-providers/${id}/products`).then((r) => r.data),
  apiProviderOrphans: () => client.get("/api-providers-orphans").then((r) => r.data),
  cleanupApiProviderOrphans: (mode) => client.post("/api-providers-orphans/cleanup", { mode }).then((r) => r.data),
  fetchProviderProducts: (id) => client.post(`/api-providers/${id}/fetch-products`).then((r) => r.data),
  importProviderProducts: (id, products, opts = {}) => client.post(`/api-providers/${id}/import`, { products, ...opts }).then((r) => r.data),

  // Referral
  referralStats: () => client.get("/referral-stats").then((r) => r.data),
  referralLeaderboard: (limit = 50) => client.get("/referral/leaderboard", { params: { limit } }).then((r) => r.data),
  referralConfig: () => client.get("/referral/config").then((r) => r.data),
  updateReferralConfig: (data) => client.put("/referral/config", data).then((r) => r.data),
  resetReferralTokenBatch: () => client.post("/referral/reset-token-batch").then((r) => r.data),
  adjustReferralPoints: (data) => client.post("/referral/bonus", data).then((r) => r.data),
  referralEvents: (params) => client.get("/referral/events", { params }).then((r) => r.data),
  referralGrants: (params) => client.get("/referral/grants", { params }).then((r) => r.data),
  referralInvitePairs: (params) => client.get("/referral/invite-pairs", { params }).then((r) => r.data),
  retryReferralGrants: () => client.post("/referral/grants/retry").then((r) => r.data),

  // Event Key 1.5B (Key dùng chung khóa IP)
  key1bStatus: (params) => client.get("/key1b/status", { params }).then((r) => r.data),
  updateKey1bConfig: (data) => client.put("/key1b/config", data).then((r) => r.data),
  resetKey1bBatch: () => client.post("/key1b/reset").then((r) => r.data),

  // Stock items
  stockItems: (params) => client.get("/stock-items", { params }).then((r) => r.data),
  bulkAddStock: (productId, lines) => client.post("/stock-items/bulk", { productId, lines }).then((r) => r.data),
  bulkAddStockFiles: (productId, items) => client.post("/stock-items/bulk-items", { productId, items }).then((r) => r.data),
  deleteStockItem: (id) => client.delete(`/stock-items/${id}`).then((r) => r.data),
  clearUnsoldStock: (productId) => client.delete(`/products/${productId}/stock-unsold`).then((r) => r.data),

  // Broadcast
  broadcastHistory: () => client.get("/broadcast/history").then((r) => r.data),
  sendBroadcast: (data) => client.post("/broadcast/send", data).then((r) => r.data),

  // Export CSV (responseType blob → triggers browser download)
  exportOrders: (params) => client.get("/export/orders", { params, responseType: "blob" }).then((r) => r.data),
  exportRevenue: (params) => client.get("/export/revenue", { params, responseType: "blob" }).then((r) => r.data),
  exportUsers: () => client.get("/export/users", { responseType: "blob" }).then((r) => r.data),

  // Bank Monitor
  bankStatus: () => client.get("/bank/status").then((r) => r.data),
  bankRecent: () => client.get("/bank/recent").then((r) => r.data),

  // User Activity
  userActivity: (params) => client.get("/user-activity", { params }).then((r) => r.data),

  // Seller API Keys
  sellerKeys: () => client.get("/seller-keys/keys").then((r) => r.data),
  createSellerKey: (data) => client.post("/seller-keys/keys", data).then((r) => r.data),
  updateSellerKey: (id, data) => client.put(`/seller-keys/keys/${id}`, data).then((r) => r.data),
  deleteSellerKey: (id) => client.delete(`/seller-keys/keys/${id}`).then((r) => r.data),
  toggleSellerKey: (id) => client.patch(`/seller-keys/keys/${id}/toggle`).then((r) => r.data),

  // Cửa hàng API key (GPT2API) — cấu hình kết nối
  gpt2apiConfig: () => client.get("/gpt2api/config").then((r) => r.data),
  updateGpt2apiConfig: (data) => client.put("/gpt2api/config", data).then((r) => r.data),
  testGpt2api: () => client.post("/gpt2api/test").then((r) => r.data),
  gpt2apiModelGroups: (force) => client.get("/gpt2api/model-groups", { params: force ? { force: 1 } : {} }).then((r) => r.data),
  gpt2apiPricePreview: (data) => client.post("/gpt2api/price-preview", data).then((r) => r.data),
  gpt2apiQuotaPreview: (params) => client.get("/gpt2api/quota-preview", { params }).then((r) => r.data),

  // Cửa hàng API key — key đã cấp cho khách
  issuedKeys: (params) => client.get("/issued-keys", { params }).then((r) => r.data),
  issuedKey: (id) => client.get(`/issued-keys/${id}`).then((r) => r.data),
  issuedKeyStats: () => client.get("/issued-keys/stats").then((r) => r.data),
  hideIssuedKey: (id, hidden = true) => client.post(`/issued-keys/${id}/hide`, { hidden }).then((r) => r.data),
  toggleIssuedKey: (id, enabled) => client.post(`/issued-keys/${id}/toggle`, { enabled }).then((r) => r.data),
  renewIssuedKey: (id, data) => client.post(`/issued-keys/${id}/renew`, data).then((r) => r.data),
  issueApiKey: (data) => client.post("/issued-keys", data).then((r) => r.data),

  // Đơn hàng Key API
  keyOrders: (params) => client.get("/key-orders", { params }).then((r) => r.data),
  retryKeyOrder: (id) => client.post(`/key-orders/${id}/retry`).then((r) => r.data),

  // Sidebar badge counts (complaints open, etc.)
  sidebarBadges: () => client.get("/sidebar-badges").then((r) => r.data),

  // Complaints / Tickets
  complaints: (params) => client.get("/complaints", { params }).then((r) => r.data),
  complaint: (id) => client.get(`/complaints/${id}`).then((r) => r.data),
  replyComplaint: (id, message) => client.post(`/complaints/${id}/reply`, { message }).then((r) => r.data),
  updateComplaintStatus: (id, status) => client.put(`/complaints/${id}/status`, { status }).then((r) => r.data),

  // Quantity discounts (per-product tiers)
  quantityDiscounts: (params) => client.get("/quantity-discounts", { params }).then((r) => r.data),
  setQuantityDiscounts: (productId, tiers) => client.put(`/quantity-discounts/${productId}`, { tiers }).then((r) => r.data),

  // Reseller orders
  resellerOrders: (params) => client.get("/reseller-orders", { params }).then((r) => r.data),

  // Scheduled broadcasts
  scheduledBroadcasts: () => client.get("/scheduled-broadcasts").then((r) => r.data),
  createScheduledBroadcast: (data) => client.post("/scheduled-broadcasts", data).then((r) => r.data),
  deleteScheduledBroadcast: (id) => client.delete(`/scheduled-broadcasts/${id}`).then((r) => r.data),

  // Flash sale — CHỈ đọc / đóng / xoá. KHÔNG có route tạo mới: bước cuối của wizard
  // là nhắn tin cho TOÀN BỘ khách hàng, nên nó phải đi qua màn preview + nút "Gửi ngay"
  // trong bot (/flashsale). Một nút "Tạo" trên web không có chỗ đó để xác nhận.
  flashSales: (params) => client.get("/flash-sales", { params }).then((r) => r.data),
  flashSale: (id) => client.get(`/flash-sales/${id}`).then((r) => r.data),
  createFlashSale: (data) => client.post("/flash-sales", data).then((r) => r.data),
  pickableProducts: () => client.get("/flash-sales/pickable-products").then((r) => r.data),
  closeFlashSale: (id) => client.post(`/flash-sales/${id}/close`).then((r) => r.data),
  deleteFlashSale: (id) => client.delete(`/flash-sales/${id}`).then((r) => r.data),

  // SePay debug
  sepayDebug: (params) => client.get("/sepay/debug", { params }).then((r) => r.data),

  // Crypto Bot (Crypto Pay) — kiểm tra token
  cryptopayTest: (data) => client.post("/cryptopay/test", data).then((r) => r.data),

  // Database viewer (read-only)
  dbCollections: () => client.get("/db/collections").then((r) => r.data),
  dbDocuments: (collection, params) => client.get(`/db/collections/${collection}`, { params }).then((r) => r.data),
};
