import test from "node:test";
import assert from "node:assert/strict";
import { periodRevenueBounds, summarizePeriodOrders } from "../src/spend-stats.js";

test("periodRevenueBounds & summarizePeriodOrders tính đúng ngày/tuần/tháng theo giờ VN UTC+7", () => {
    // Thứ Tư 2026-12-02 20:50:00 GMT+7 (= 2026-12-02T13:50:00Z)
    const now = Date.parse("2026-12-02T13:50:00Z");
    const bounds = periodRevenueBounds(now);

    assert.equal(bounds.todayStart.toISOString(), "2026-12-01T17:00:00.000Z");     // 2026-12-02 00:00 VN
    assert.equal(bounds.weekStart.toISOString(), "2026-11-29T17:00:00.000Z");      // Thứ Hai 2026-11-30 00:00 VN
    assert.equal(bounds.monthStart.toISOString(), "2026-11-30T17:00:00.000Z");     // Ngày 01/12 00:00 VN
    assert.equal(bounds.rolling7Start.toISOString(), "2026-11-25T17:00:00.000Z");  // 7 ngày gần nhất
    assert.equal(bounds.rolling30Start.toISOString(), "2026-11-02T17:00:00.000Z"); // 30 ngày gần nhất

    const rows = [
        { finalAmount: 200_000, createdAt: "2026-12-02T13:10:00Z" }, // Hôm nay (T4 02/12) -> mọi mốc
        { finalAmount: 100_000, createdAt: "2026-12-01T16:59:59Z" }, // 23:59:59 01/12 VN -> hôm nay KHÔNg, tháng CÓ, tuần CÓ
        { finalAmount: 50_000, createdAt: "2026-11-30T10:00:00Z" },  // Thứ Hai 30/11 VN -> tuần CÓ, tháng 12 KHÔNG, 7D CÓ
        { finalAmount: 25_000, createdAt: "2026-11-28T10:00:00Z" },  // Thứ Bảy 28/11 VN -> tuần KHÔNG, 7D CÓ, 30D CÓ
        { finalAmount: 10_000, createdAt: "2026-11-10T10:00:00Z" },  // 10/11 VN -> chỉ 30D CÓ
        { finalAmount: 99_999, createdAt: "2026-11-01T10:00:00Z" },  // Ngoài 30D -> không tính
    ];

    const s = summarizePeriodOrders(rows, bounds);
    assert.deepEqual(s.today, { revenue: 200_000, orders: 1 });
    assert.deepEqual(s.week, { revenue: 350_000, orders: 3 });          // 200k + 100k + 50k (T2-T4)
    assert.deepEqual(s.monthCalendar, { revenue: 300_000, orders: 2 }); // 200k + 100k (01-02/12)
    assert.deepEqual(s.rolling7, { revenue: 375_000, orders: 4 });      // +25k
    assert.deepEqual(s.rolling30, { revenue: 385_000, orders: 5 });     // +10k
});
