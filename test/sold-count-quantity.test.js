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
