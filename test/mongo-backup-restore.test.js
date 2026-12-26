import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ObjectId } from "mongodb";

import {
    ARCHIVE_VERSION,
    BACKUP_EXT,
    BACKUP_PREFIX,
    deserializeDumpArchive,
    rotateBackupFiles,
    serializeDumpArchive,
    verifyArchiveFile,
} from "../scripts/backup-mongo.mjs";
import { parseBackupStreamBuffer } from "../scripts/pull-vps-backup.mjs";

test("backup-mongo giữ nguyên kiểu BSON (ObjectId, Date) và phát hiện hỏng SHA-256", async () => {
    const oid = new ObjectId("6b0ac539c5da3125e37d3e5f");
    const createdAt = new Date("2026-12-26T03:30:00.000Z");

    const payload = {
        archiveVersion: ARCHIVE_VERSION,
        database: "shopbottele",
        createdAt: createdAt.toISOString(),
        collectionCount: 2,
        totalDocuments: 2,
        collections: {
            orders: {
                count: 1,
                indexes: [{ v: 2, key: { _id: 1 }, name: "_id_" }],
                documents: [{ _id: oid, amount: 150000, createdAt, meta: { ok: true } }],
            },
            products: {
                count: 1,
                indexes: [{ v: 2, key: { code: 1 }, name: "code_1", unique: true }],
                documents: [{ _id: new ObjectId(), code: "GPTUPIRNJU", price: 150000 }],
            },
        },
    };

    const { gzBuffer, sha256 } = serializeDumpArchive(payload);
    const restored = deserializeDumpArchive(gzBuffer);

    assert.equal(restored.database, "shopbottele");
    assert.strictEqual(restored.collections.orders.count, 1);
    const doc = restored.collections.orders.documents[0];
    assert.ok(doc._id instanceof ObjectId, "_id phải giữ nguyên ObjectId");
    assert.equal(doc._id.toHexString(), oid.toHexString());
    assert.strictEqual(doc.amount, 150000);
    assert.ok(doc.createdAt instanceof Date, "createdAt phải giữ nguyên Date");
    assert.equal(doc.createdAt.toISOString(), createdAt.toISOString());

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mongo-backup-test-"));
    try {
        const file = path.join(tmpDir, `${BACKUP_PREFIX}2026-12-26T03-30-00-000Z${BACKUP_EXT}`);
        await fs.writeFile(file, gzBuffer);
        await fs.writeFile(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`);

        const check = await verifyArchiveFile(file);
        assert.equal(check.ok, true);
        assert.equal(check.collectionCount, 2);
        assert.equal(check.totalDocuments, 2);
        assert.equal(check.sha256, sha256);

        // Giả lập hỏng checksum → phải báo lỗi
        await fs.writeFile(`${file}.sha256`, `${"0".repeat(64)}  ${path.basename(file)}\n`);
        await assert.rejects(() => verifyArchiveFile(file), /SHA-256 mismatch/);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test("rotateBackupFiles giữ đúng số bản mới nhất và xóa cả file .sha256 đi kèm", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mongo-rotate-test-"));
    try {
        const names = [
            `${BACKUP_PREFIX}2026-12-20T03-30-00-000Z${BACKUP_EXT}`,
            `${BACKUP_PREFIX}2026-12-21T03-30-00-000Z${BACKUP_EXT}`,
            `${BACKUP_PREFIX}2026-12-22T03-30-00-000Z${BACKUP_EXT}`,
            `${BACKUP_PREFIX}2026-12-23T03-30-00-000Z${BACKUP_EXT}`,
        ];
        for (const name of names) {
            await fs.writeFile(path.join(tmpDir, name), "gz");
            await fs.writeFile(path.join(tmpDir, `${name}.sha256`), "sha");
        }
        // File khác không bị động vào
        await fs.writeFile(path.join(tmpDir, "backup-legacy.json"), "{}");

        const rot = await rotateBackupFiles(tmpDir, 2);
        assert.equal(rot.kept, 2);
        assert.equal(rot.removed.length, 2);

        const left = (await fs.readdir(tmpDir)).sort();
        assert.deepEqual(left, [
            "backup-legacy.json",
            `${BACKUP_PREFIX}2026-12-22T03-30-00-000Z${BACKUP_EXT}`,
            `${BACKUP_PREFIX}2026-12-22T03-30-00-000Z${BACKUP_EXT}.sha256`,
            `${BACKUP_PREFIX}2026-12-23T03-30-00-000Z${BACKUP_EXT}`,
            `${BACKUP_PREFIX}2026-12-23T03-30-00-000Z${BACKUP_EXT}.sha256`,
        ]);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test("parseBackupStreamBuffer tách đúng header FILENAME/SHA256 và chặn tên file path-traversal", () => {
    const sha = "a".repeat(64);
    const body = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    const stream = Buffer.concat([
        Buffer.from(`FILENAME:mongo-full-2026-12-26T03-30-00-000Z-daily.ejson.gz\nSHA256:${sha}\n`, "utf8"),
        body,
    ]);
    const parsed = parseBackupStreamBuffer(stream);
    assert.equal(parsed.filename, "mongo-full-2026-12-26T03-30-00-000Z-daily.ejson.gz");
    assert.equal(parsed.sha256, sha);
    assert.deepEqual(parsed.body, body);

    const bad = Buffer.from(`FILENAME:../evil.ejson.gz\nSHA256:${sha}\nxyz`, "utf8");
    assert.throws(() => parseBackupStreamBuffer(bad), /Unsafe backup filename/);
});
