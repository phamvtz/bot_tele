import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("Bot, Mini App và Web Shop đều cộng tổng quantity (_sum.quantity) thay vì đếm số đơn (_count)", () => {
    const botSrc = readFileSync(new URL("../src/bot.js", import.meta.url), "utf8");
    const tmaSrc = readFileSync(new URL("../src/tma-api.js", import.meta.url), "utf8");
    const serverSrc = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");

    assert.match(botSrc, /getCachedSoldCount[\s\S]*?prisma\.order\.aggregate\([\s\S]*?_sum:\s*\{\s*quantity:\s*true\s*\}/);
    assert.match(tmaSrc, /soldCountRows[\s\S]*?_sum:\s*\{\s*quantity:\s*true\s*\}/);
    assert.doesNotMatch(tmaSrc, /soldCountRows\.map\([^)]*_count/);
    assert.match(serverSrc, /soldCountRows[\s\S]*?_sum:\s*\{\s*quantity:\s*true\s*\}/);
    assert.match(serverSrc, /soldRows[\s\S]*?_sum:\s*\{\s*quantity:\s*true\s*\}/);
    assert.doesNotMatch(serverSrc, /soldBy(?:Product)?Id\s*=\s*new Map\([^)]*_count\._all/);
});

test("Mini App (ShopPage & ProductDetailSheet), miniapp/dist và Web /shop hiển thị số lượng đã bán", () => {
    const shopPage = readFileSync(new URL("../miniapp/src/pages/ShopPage.jsx", import.meta.url), "utf8");
    const detailSheet = readFileSync(new URL("../miniapp/src/components/ProductDetailSheet.jsx", import.meta.url), "utf8");
    const miniI18n = readFileSync(new URL("../miniapp/src/lib/i18n.js", import.meta.url), "utf8");
    const webShopJs = readFileSync(new URL("../public/shop/app.js", import.meta.url), "utf8");
    const distHtml = readFileSync(new URL("../miniapp/dist/index.html", import.meta.url), "utf8");
    const jsMatch = distHtml.match(/src="\/app\/(assets\/index-[^"]+\.js)"/);

    assert.match(miniI18n, /sold:\s*"Đã bán"/);
    assert.match(shopPage, /p\.soldCount/);
    assert.match(shopPage, /tr\(lang,\s*"sold"\)/);
    assert.match(detailSheet, /product\.soldCount/);
    assert.match(detailSheet, /tr\(lang,\s*"sold"\)/);
    assert.match(webShopJs, /p\.soldCount/);
    assert.match(webShopJs, /product\.soldCount/);
    assert.match(webShopJs, /sold:\s*"Đã bán"/);
    assert.ok(jsMatch, "miniapp/dist/index.html thiếu bundle JS");
    const bundle = readFileSync(new URL(`../miniapp/dist/${jsMatch[1]}`, import.meta.url), "utf8");
    assert.match(bundle, /soldCount/);
    assert.match(bundle, /Đã bán/);
});
