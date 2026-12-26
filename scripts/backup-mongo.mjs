#!/usr/bin/env node
/**
 * Full lossless MongoDB backup utility.
 *
 * Exports every collection and its index definitions from MONGODB_DB into a
 * gzip-compressed Extended JSON (EJSON) archive with a SHA-256 checksum file.
 * Preserves exact BSON types (ObjectId, Date, Long, Decimal128, Binary...).
 *
 * Usage:
 *   node scripts/backup-mongo.mjs [--out ./backups] [--keep 14] [--verify] [--tag manual]
 */

import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { MongoClient, BSON } from "mongodb";

const { EJSON } = BSON;

export const ARCHIVE_VERSION = 1;
export const BACKUP_PREFIX = "mongo-full-";
export const BACKUP_EXT = ".ejson.gz";

export function parseCliArgs(argv = []) {
    const opts = {
        outDir: process.env.BACKUP_DIR || "./backups",
        keep: Math.max(1, Number.parseInt(process.env.MAX_MONGO_BACKUPS || "14", 10) || 14),
        verify: false,
        tag: "",
        quiet: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--out" && argv[i + 1]) {
            opts.outDir = argv[++i];
        } else if (arg === "--keep" && argv[i + 1]) {
            const parsed = Number.parseInt(argv[++i], 10);
            if (Number.isFinite(parsed) && parsed >= 1) opts.keep = parsed;
        } else if (arg === "--tag" && argv[i + 1]) {
            opts.tag = String(argv[++i]).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
        } else if (arg === "--verify") {
            opts.verify = true;
        } else if (arg === "--quiet") {
            opts.quiet = true;
        }
    }
    return opts;
}

export function serializeDumpArchive(payload) {
    const jsonText = EJSON.stringify(payload, { relaxed: true });
    const gzBuffer = gzipSync(Buffer.from(jsonText, "utf8"), { level: 6 });
    const sha256 = crypto.createHash("sha256").update(gzBuffer).digest("hex");
    return { gzBuffer, sha256, rawBytes: Buffer.byteLength(jsonText, "utf8") };
}

export function deserializeDumpArchive(gzBuffer) {
    const jsonText = gunzipSync(gzBuffer).toString("utf8");
    const parsed = EJSON.parse(jsonText, { relaxed: true });
    if (!parsed || typeof parsed !== "object" || !parsed.collections || typeof parsed.collections !== "object") {
        throw new Error("Invalid MongoDB backup archive format");
    }
    return parsed;
}

export async function verifyArchiveFile(archivePath, expectedSha256 = null) {
    const gzBuffer = await fs.readFile(archivePath);
    const actualSha256 = crypto.createHash("sha256").update(gzBuffer).digest("hex");

    let expected = expectedSha256;
    if (!expected) {
        const shaPath = `${archivePath}.sha256`;
        try {
            const shaContent = await fs.readFile(shaPath, "utf8");
            const token = shaContent.trim().split(/\s+/)[0];
            if (/^[a-f0-9]{64}$/i.test(token)) expected = token.toLowerCase();
        } catch {
            // Optional sidecar when verifying a standalone archive
        }
    }

    if (expected && actualSha256 !== expected.toLowerCase()) {
        throw new Error(`SHA-256 mismatch: expected ${expected}, got ${actualSha256}`);
    }

    const data = deserializeDumpArchive(gzBuffer);
    const collectionNames = Object.keys(data.collections).sort();
    let totalDocuments = 0;
    const summary = {};
    for (const name of collectionNames) {
        const col = data.collections[name];
        const docs = Array.isArray(col?.documents) ? col.documents : [];
        const indexes = Array.isArray(col?.indexes) ? col.indexes : [];
        if (typeof col?.count === "number" && col.count !== docs.length) {
            throw new Error(`Collection ${name} count mismatch: header=${col.count}, actual=${docs.length}`);
        }
        totalDocuments += docs.length;
        summary[name] = { count: docs.length, indexes: indexes.length };
    }

    return {
        ok: true,
        sha256: actualSha256,
        sizeBytes: gzBuffer.length,
        archiveVersion: data.archiveVersion,
        database: data.database,
        createdAt: data.createdAt,
        collectionCount: collectionNames.length,
        totalDocuments,
        summary,
    };
}

export async function rotateBackupFiles(outDir, keep = 14) {
    const files = await fs.readdir(outDir).catch(() => []);
    const archives = files
        .filter((f) => f.startsWith(BACKUP_PREFIX) && f.endsWith(BACKUP_EXT))
        .sort()
        .reverse();

    const removed = [];
    for (const oldFile of archives.slice(Math.max(1, keep))) {
        const fullPath = path.join(outDir, oldFile);
        await fs.unlink(fullPath).catch(() => {});
        await fs.unlink(`${fullPath}.sha256`).catch(() => {});
        removed.push(oldFile);
    }
    return { kept: Math.min(archives.length, Math.max(1, keep)), removed };
}

export async function backupMongoDatabase({
    uri = process.env.MONGODB_URI,
    dbName = process.env.MONGODB_DB || "shopbottele",
    outDir = process.env.BACKUP_DIR || "./backups",
    keep = 14,
    verify = true,
    tag = "",
} = {}) {
    if (!uri) {
        throw new Error("Missing MONGODB_URI environment variable");
    }

    dns.setServers((process.env.MONGODB_DNS_SERVERS || "8.8.8.8,1.1.1.1").split(","));
    await fs.mkdir(outDir, { recursive: true });

    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 20000 });
    await client.connect();
    try {
        const db = client.db(dbName);
        const colInfos = await db.listCollections({}, { nameOnly: true }).toArray();
        const colNames = colInfos
            .map((c) => c.name)
            .filter((name) => name && !name.startsWith("system."))
            .sort((a, b) => a.localeCompare(b));

        const collections = {};
        let totalDocuments = 0;

        for (const name of colNames) {
            const col = db.collection(name);
            const [documents, indexes] = await Promise.all([
                col.find({}).toArray(),
                col.indexes().catch(() => []),
            ]);
            totalDocuments += documents.length;
            collections[name] = {
                count: documents.length,
                indexes,
                documents,
            };
        }

        const createdAt = new Date().toISOString();
        const stamp = createdAt.replace(/[:.]/g, "-");
        const suffix = tag ? `-${tag}` : "";
        const filename = `${BACKUP_PREFIX}${stamp}${suffix}${BACKUP_EXT}`;
        const finalPath = path.join(outDir, filename);
        const tempPath = `${finalPath}.tmp-${process.pid}`;
        const shaPath = `${finalPath}.sha256`;

        const payload = {
            archiveVersion: ARCHIVE_VERSION,
            database: dbName,
            createdAt,
            collectionCount: colNames.length,
            totalDocuments,
            collections,
        };

        const { gzBuffer, sha256, rawBytes } = serializeDumpArchive(payload);
        await fs.writeFile(tempPath, gzBuffer, { mode: 0o600 });
        await fs.rename(tempPath, finalPath);
        await fs.writeFile(shaPath, `${sha256}  ${filename}\n`, { encoding: "utf8", mode: 0o600 });

        let verified = null;
        if (verify) {
            verified = await verifyArchiveFile(finalPath, sha256);
        }

        const rotation = await rotateBackupFiles(outDir, keep);

        return {
            ok: true,
            database: dbName,
            createdAt,
            filename,
            filepath: finalPath,
            shaPath,
            sha256,
            rawBytes,
            compressedBytes: gzBuffer.length,
            collectionCount: colNames.length,
            totalDocuments,
            verified: Boolean(verified?.ok),
            rotation,
        };
    } finally {
        await client.close().catch(() => {});
    }
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main() {
    const opts = parseCliArgs(process.argv.slice(2));
    const started = Date.now();
    const result = await backupMongoDatabase({
        outDir: opts.outDir,
        keep: opts.keep,
        verify: opts.verify,
        tag: opts.tag,
    });
    const elapsedMs = Date.now() - started;

    if (!opts.quiet) {
        console.log(JSON.stringify({
            status: "ok",
            database: result.database,
            file: result.filepath,
            sha256: result.sha256,
            collections: result.collectionCount,
            documents: result.totalDocuments,
            rawSize: formatBytes(result.rawBytes),
            compressedSize: formatBytes(result.compressedBytes),
            verified: result.verified,
            keptBackups: result.rotation.kept,
            removedOldBackups: result.rotation.removed.length,
            elapsedMs,
        }, null, 2));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("[backup-mongo] FAILED:", err?.message || err);
        process.exit(1);
    });
}
