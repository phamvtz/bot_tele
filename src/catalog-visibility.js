/**
 * Helper thuần xác định danh mục và sản phẩm hiển thị trên catalog (Bot / Mini App / Web Shop / API).
 * Khi Admin ẩn một danh mục (`isActive: false`), mọi sản phẩm thường thuộc danh mục đó
 * cũng bị ẩn theo dù cờ `Product.isActive` riêng lẻ vẫn đang bật.
 */

export function splitCategoriesByVisibility(categories = []) {
    const activeCategories = [];
    const hiddenCategoryIds = new Set();
    for (const category of categories || []) {
        if (!category) continue;
        if (category.isActive === false) {
            if (category.id !== undefined && category.id !== null) {
                hiddenCategoryIds.add(String(category.id));
            }
        } else {
            activeCategories.push(category);
        }
    }
    return { activeCategories, hiddenCategoryIds };
}

export function isProductHiddenByCategory(product, hiddenCategoryIds = new Set()) {
    if (!product || !product.categoryId) return false;
    if (product.category?.isActive === false) return true;
    return hiddenCategoryIds instanceof Set && hiddenCategoryIds.has(String(product.categoryId));
}

export function filterProductsByVisibleCategories(products = [], hiddenCategoryIds = new Set()) {
    if (!Array.isArray(products)) return [];
    return products.filter((product) => product && !isProductHiddenByCategory(product, hiddenCategoryIds));
}
