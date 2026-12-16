import { prisma } from "./db.js";
import { iconOf } from "./menu-config.js";

/**
 * Statistics Module
 * Provides advanced statistics and reporting
 */

/**
 * Get stats for a time period
 */
export async function getStats(period = "today") {
    const now = new Date();
    let startDate;

    switch (period) {
        case "today":
            startDate = new Date(now.setHours(0, 0, 0, 0));
            break;
        case "week":
            startDate = new Date(now.setDate(now.getDate() - 7));
            break;
        case "month":
            startDate = new Date(now.setMonth(now.getMonth() - 1));
            break;
        default:
            startDate = null;
    }

    const where = startDate
        ? { status: "DELIVERED", createdAt: { gte: startDate } }
        : { status: "DELIVERED" };

    const [orderAgg, totalProducts, activeProducts, totalUsers, newUsers, totalStock] = await Promise.all([
        prisma.order.aggregate({ where, _sum: { finalAmount: true }, _count: true }),
        prisma.product.count(),
        prisma.product.count({ where: { isActive: true } }),
        prisma.user.count(),
        startDate ? prisma.user.count({ where: { createdAt: { gte: startDate } } }) : Promise.resolve(null),
        prisma.stockItem.count({ where: { isSold: false } }),
    ]);

    const revenue = Number(orderAgg?._sum?.finalAmount) || 0;
    const orderCount = Number(orderAgg?._count) || 0;

    return {
        period,
        revenue,
        orderCount,
        avgOrderValue: orderCount ? Math.round(revenue / orderCount) : 0,
        totalProducts,
        activeProducts,
        totalUsers,
        newUsers: startDate ? newUsers : totalUsers,
        totalStock,
    };
}

/**
 * Get top selling products
 */
export async function getTopProducts(limit = 5, period = null) {
    let startDate = null;
    if (period === "week") {
        startDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    } else if (period === "month") {
        startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    }

    const where = {
        status: "DELIVERED",
        ...(startDate && { createdAt: { gte: startDate } }),
    };

    const grouped = await prisma.order.groupBy({
        by: ["productId"],
        where: { ...where, productId: { not: null } },
        _sum: { quantity: true, finalAmount: true },
        orderBy: { _sum: { quantity: "desc" } },
        take: limit,
    });
    const pids = grouped.map((g) => g.productId).filter(Boolean);
    const products = pids.length
        ? await prisma.product.findMany({ where: { id: { in: pids } } })
        : [];
    const productById = new Map(products.map((p) => [String(p.id), p]));

    return grouped.map((g) => ({
        product: productById.get(String(g.productId)) || null,
        quantity: Number(g._sum?.quantity) || 0,
        revenue: Number(g._sum?.finalAmount) || 0,
    }));
}

/**
 * Get revenue by day for chart
 */
export async function getRevenueByDay(days = 7, preloadedOrders = null) {
    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(startDate.getDate() - (days - 1));
    startDate.setHours(0, 0, 0, 0);

    // Reuse preloaded rows if provided, otherwise run a single projected query
    const orders = Array.isArray(preloadedOrders)
        ? preloadedOrders.filter((o) => new Date(o.createdAt) >= startDate)
        : await prisma.order.findMany({
            where: { status: { in: ["PAID", "DELIVERED"] }, createdAt: { gte: startDate } },
            select: { finalAmount: true, createdAt: true },
        });

    // Build day buckets
    const buckets = new Map();
    for (let i = days - 1; i >= 0; i--) {
        const d = new Date(now);
        d.setDate(d.getDate() - i);
        d.setHours(0, 0, 0, 0);
        buckets.set(d.toDateString(), { date: d, revenue: 0, count: 0 });
    }

    for (const o of orders) {
        const key = new Date(o.createdAt).toDateString();
        if (buckets.has(key)) {
            buckets.get(key).revenue += o.finalAmount;
            buckets.get(key).count += 1;
        }
    }

    return Array.from(buckets.values()).map(({ date, revenue, count }) => ({
        date: date.toLocaleDateString("vi-VN", { weekday: "short", day: "numeric" }),
        revenue,
        count,
    }));
}

/**
 * Generate text-based chart for Telegram
 */
export function generateTextChart(data, maxWidth = 20) {
    if (!data.length) return "Không có dữ liệu";

    const maxValue = Math.max(...data.map((d) => d.revenue));
    if (maxValue === 0) return "Không có doanh thu";

    const lines = data.map((d) => {
        const barLength = Math.round((d.revenue / maxValue) * maxWidth);
        const bar = "█".repeat(barLength) + "░".repeat(maxWidth - barLength);
        const value = formatCurrency(d.revenue);
        return `${d.date.padEnd(8)} ${bar} ${value}`;
    });

    return "```\n" + lines.join("\n") + "\n```";
}

/**
 * Format currency
 */
function formatCurrency(amount) {
    return new Intl.NumberFormat("vi-VN").format(amount) + "đ";
}

/**
 * Get full stats message
 */
export async function getStatsMessage(period = "today") {
    const stats = await getStats(period);
    const topProducts = await getTopProducts(3, period === "all" ? null : period);

    const periodLabels = {
        today: `${iconOf("ADMIN_DATE")} Hôm nay`,
        week: `${iconOf("ADMIN_DATE")} 7 ngày qua`,
        month: `${iconOf("ADMIN_DATE")} 30 ngày qua`,
        all: `${iconOf("ADMIN_TREND")} Tất cả`,
    };

    let msg = `${iconOf("ADMIN_STATS")} *Thống kê - ${periodLabels[period]}*\n\n`;
    msg += `${iconOf("ADMIN_MONEY")} Doanh thu: ${formatCurrency(stats.revenue)}\n`;
    msg += `${iconOf("ADMIN_ORDERS")} Đơn hàng: ${stats.orderCount}\n`;
    msg += `${iconOf("ADMIN_MONEY")} TB/đơn: ${formatCurrency(stats.avgOrderValue)}\n\n`;
    msg += `${iconOf("ADMIN_PRODUCTS")} Sản phẩm: ${stats.activeProducts}/${stats.totalProducts}\n`;
    msg += `${iconOf("ADMIN_USERS")} Người dùng: ${stats.totalUsers} (+${stats.newUsers} mới)\n`;
    msg += `${iconOf("ADMIN_STATS")} Stock còn: ${stats.totalStock}\n`;

    if (topProducts.length > 0) {
        msg += `\n${iconOf("ADMIN_TOP")} *Top sản phẩm:*\n`;
        topProducts.forEach((p, i) => {
            const safeProdName = String(p.product?.name || "[SP đã xóa]").replace(/[*_`[\]]/g, "");
            msg += `${i + 1}. ${safeProdName}: ${p.quantity} bán\n`;
        });
    }

    return msg;
}

export default {
    getStats,
    getTopProducts,
    getRevenueByDay,
    generateTextChart,
    getStatsMessage,
};
