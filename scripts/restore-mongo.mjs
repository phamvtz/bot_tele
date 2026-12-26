#!/usr/bin/env node
/**
 * Safe MongoDB restore utility for archives produced by scripts/backup-mongo.mjs.
 *
 * Defaults to read-only inspection (dry-run). Writing to MongoDB requires BOTH
 * `--apply` AND `--confirm-restore <dbName>`. By default, takes an automatic
 * pre-restore safety backup before modifying any collection.
 *
 * Usage:
 *   # Inspect & verify archive (read-only, safe):
 *   node scripts/restore-mongo.mjs backups/mongo-full-2026-12-26...ejson.gz
 *
 *   # Restore specific collections only:
 *   node scripts/restore-mongo.mjs backups/mongo-full-....ejson.gz --only products,categories,settings --apply --confirm-restore shopbottele
 *
 *   # Full database restore:
 *   node scripts/restore-mongo.mjs backups/mongo-full-....ejson.gz --apply --confirm-restore shopbottele
 */

import "dotenv/config";
import dns from "node:dns";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import {
    backupMongoDatabase,
    deserializeDumpArchive,
    verifyArchiveFile,
} from "./backup-mongo.mjs";

const INSERT_BATCH_SIZE = 500;

function parseArgs(argv = []) {
    const opts = {
        archivePath: "",
        apply: false,
        confirmDb: "",
        only: null,
        skipPreBackup: false,
        targetDb: process.env.MONGODB_DB || "shopbottele",
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (!arg.startsWith("--") && !opts.archivePath) {
            opts.archivePath = arg;
        } else if (arg === "--apply") {
            opts.apply = true;
        } else if (arg === "--confirm-restore" && argv[i + 1]) {
            opts.confirmDb = argv[++i];
        } else if (arg === "--db" && argv[i + 1]) {
            opts.targetDb = argv[++i];
        } else if (arg === "--only" && argv[i + 1]) {
            opts.only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
        } else if (arg === "--skip-pre-backup") {
            opts.skipPreBackup = true;
        }
    }
    return opts;
}

function sanitizeIndexSpec(idx) {
    if (!idx || !idx.key || idx.name === "_id_") return null;
    const options = {};
    if (idx.name) options.name = idx.name;
    if (idx.unique) options.unique = true;
    if (idx.sparse) options.sparse = true;
    if (typeof idx.expireAfterSeconds === "number") options.expireAfterSeconds = idx.expireAfterSeconds;
    if (idx.partialFilterExpression) options.partialFilterExpression = idx.partialFilterExpression;
    if (idx.collation) options.collation = idx.collation;
    return { key: idx.key, options };
}

async function restoreCollection(db, name, colData) {
    const col = db.collection(name);
    const docs = Array.isArray(colData?.documents) ? colData.documents : [];
    const indexes = Array.isArray(colData?.indexes) ? colData.indexes : [];

    await col.deleteMany({});

    for (let i = 0; i < docs.length; i += INSERT_BATCH_SIZE) {
        const batch = docs.slice(i, i + INSERT_BATCH_SIZE);
        await col.insertMany(batch, { ordered: false });
    }

    let createdIndexes = 0;
    for (const rawIdx of indexes) {
        const spec = sanitizeIndexSpec(rawIdx);
        if (!spec) continue;
        try {
            await col.createIndex(spec.key, spec.options);
            createdIndexes += 1;
        } catch (err) {
            console.warn(`[restore-mongo] index warning on ${name}.${spec.options.name || ""}: ${err.message}`);
        }
    }

    return { restoredDocs: docs.length, createdIndexes };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.archivePath) {
        console.error("Usage: node scripts/restore-mongo.mjs <archive.ejson.gz> [--only col1,col2] [--apply --confirm-restore <dbName>]");
        process.exit(1);
    }

    const resolvedPath = path.resolve(opts.archivePath);
    const check = await verifyArchiveFile(resolvedPath);
    const selectedCols = Object.keys(check.summary).filter((name) => !opts.only || opts.only.has(name));

    console.log(JSON.stringify({
        mode: opts.apply ? "APPLY" : "DRY_RUN",
        archive: resolvedPath,
        archiveDatabase: check.database,
        targetDatabase: opts.targetDb,
        createdAt: check.createdAt,
        sha256: check.sha256,
        selectedCollections: selectedCols.length,
        collections: Object.fromEntries(selectedCols.map((c) => [c, check.summary[c]])),
    }, null, 2));

    if (!opts.apply) {
        console.log("\nDry-run OK. To actually restore, re-run with: --apply --confirm-restore " + opts.targetDb);
        return;
    }

    if (opts.confirmDb !== opts.targetDb) {
        throw new Error(`Safety guard: --confirm-restore must match target DB "${opts.targetDb}"`);
    }
    if (!process.env.MONGODB_URI) {
        throw new Error("Missing MONGODB_URI environment variable");
    }

    if (!opts.skipPreBackup) {
        console.log("[restore-mongo] Taking automatic pre-restore safety backup first...");
        const safety = await backupMongoDatabase({
            dbName: opts.targetDb,
            outDir: path.dirname(resolvedPath),
            keep: 20,
            verify: true,
            tag: "pre-restore",
        });
        console.log(`[restore-mongo] Safety backup saved: ${safety.filepath}`);
    }

    const gzBuffer = await fs.readFile(resolvedPath);
    const archive = deserializeDumpArchive(gzBuffer);

    dns.setServers((process.env.MONGODB_DNS_SERVERS || "8.8.8.8,1.1.1.1").split(","));
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    await client.connect();
    try {
        const db = client.db(opts.targetDb);
        const report = {};
        for (const name of selectedCols) {
            report[name] = await restoreCollection(db, name, archive.collections[name]);
        }
        console.log("[restore-mongo] Restore completed:", JSON.stringify(report, null, 2));
    } finally {
        await client.close().catch(() => {});
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("[restore-mongo] FAILED:", err?.message || err);
        process.exit(1);
    });
}
