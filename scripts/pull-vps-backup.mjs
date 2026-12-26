#!/usr/bin/env node
/**
 * Pulls the latest verified MongoDB backup from the VPS over a restricted
 * read-only SSH key (no password stored, no shell access on VPS, no MongoDB
 * Atlas IP-whitelist requirement for dynamic PC IPs).
 *
 * Verifies SHA-256 + full gzip/EJSON integrity locally and rotates old backups.
 *
 * Usage:
 *   node scripts/pull-vps-backup.mjs [--host root@<vps>] [--key ~/.ssh/shopbot_backup_ed25519] [--out ./backups] [--keep 14]
 */

import "dotenv/config";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
    BACKUP_EXT,
    BACKUP_PREFIX,
    rotateBackupFiles,
    verifyArchiveFile,
} from "./backup-mongo.mjs";

const SAFE_ARCHIVE_NAME_RE = /^mongo-full-[a-zA-Z0-9._-]+\.ejson\.gz$/;

export function parseBackupStreamBuffer(rawBuffer) {
    const nl1 = rawBuffer.indexOf(0x0a);
    if (nl1 < 0) throw new Error("Missing FILENAME header line from backup stream");
    const nl2 = rawBuffer.indexOf(0x0a, nl1 + 1);
    if (nl2 < 0) throw new Error("Missing SHA256 header line from backup stream");

    const line1 = rawBuffer.subarray(0, nl1).toString("utf8").replace(/\r$/, "").trim();
    const line2 = rawBuffer.subarray(nl1 + 1, nl2).toString("utf8").replace(/\r$/, "").trim();

    if (!line1.startsWith("FILENAME:")) {
        throw new Error(`Unexpected first header line: ${line1.slice(0, 60)}`);
    }
    if (!line2.startsWith("SHA256:")) {
        throw new Error(`Unexpected second header line: ${line2.slice(0, 60)}`);
    }

    const filename = line1.slice("FILENAME:".length).trim();
    const sha256 = line2.slice("SHA256:".length).trim().toLowerCase();

    if (!SAFE_ARCHIVE_NAME_RE.test(filename) || !filename.startsWith(BACKUP_PREFIX) || !filename.endsWith(BACKUP_EXT)) {
        throw new Error(`Unsafe backup filename from remote: ${filename}`);
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error(`Invalid SHA-256 header from remote: ${sha256}`);
    }

    const body = rawBuffer.subarray(nl2 + 1);
    if (!body.length) throw new Error("Empty backup archive payload");
    return { filename, sha256, body };
}

async function loadLocalBackupEnv(outDir) {
    const envPath = path.join(outDir, "pc-backup.env");
    const values = {};
    try {
        const text = await fs.readFile(envPath, "utf8");
        for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith("#")) continue;
            const eq = line.indexOf("=");
            if (eq <= 0) continue;
            const key = line.slice(0, eq).trim();
            const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
            values[key] = val;
        }
    } catch {
        // Optional file
    }
    return values;
}

function parseCliArgs(argv = []) {
    const opts = {
        outDir: process.env.BACKUP_DIR || "./backups",
        keep: Math.max(1, Number.parseInt(process.env.MAX_MONGO_BACKUPS || "14", 10) || 14),
        host: "",
        keyPath: "",
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--out" && argv[i + 1]) opts.outDir = argv[++i];
        else if (arg === "--keep" && argv[i + 1]) {
            const n = Number.parseInt(argv[++i], 10);
            if (Number.isFinite(n) && n >= 1) opts.keep = n;
        } else if (arg === "--host" && argv[i + 1]) opts.host = argv[++i];
        else if (arg === "--key" && argv[i + 1]) opts.keyPath = argv[++i];
    }
    return opts;
}

function runSshBackupPull({ host, keyPath }) {
    return new Promise((resolve, reject) => {
        const args = [
            "-i", keyPath,
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ConnectTimeout=20",
            host,
        ];
        const child = spawn("ssh", args, { windowsHide: true });
        const outChunks = [];
        const errChunks = [];

        child.stdout.on("data", (chunk) => outChunks.push(chunk));
        child.stderr.on("data", (chunk) => errChunks.push(chunk));
        child.on("error", (err) => reject(err));
        child.on("close", (code) => {
            const stderr = Buffer.concat(errChunks).toString("utf8").trim();
            if (code !== 0) {
                return reject(new Error(`ssh exited with code ${code}${stderr ? `: ${stderr}` : ""}`));
            }
            resolve({ stdout: Buffer.concat(outChunks), stderr });
        });
    });
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main() {
    const opts = parseCliArgs(process.argv.slice(2));
    const outDir = path.resolve(opts.outDir);
    await fs.mkdir(outDir, { recursive: true });

    const localEnv = await loadLocalBackupEnv(outDir);
    const host = opts.host || process.env.BACKUP_SSH_HOST || localEnv.BACKUP_SSH_HOST || "";
    const keyPath = opts.keyPath
        || process.env.BACKUP_SSH_KEY
        || localEnv.BACKUP_SSH_KEY
        || path.join(os.homedir(), ".ssh", "shopbot_backup_ed25519");

    if (!host) {
        throw new Error("Missing BACKUP_SSH_HOST (set in backups/pc-backup.env or pass --host)");
    }

    const started = Date.now();
    const { stdout } = await runSshBackupPull({ host, keyPath });
    const { filename, sha256, body } = parseBackupStreamBuffer(stdout);

    const finalPath = path.join(outDir, filename);
    const tempPath = `${finalPath}.tmp-${process.pid}`;
    const shaPath = `${finalPath}.sha256`;

    await fs.writeFile(tempPath, body);
    await fs.rename(tempPath, finalPath);
    await fs.writeFile(shaPath, `${sha256}  ${filename}\n`, "utf8");

    const verified = await verifyArchiveFile(finalPath, sha256);
    const rotation = await rotateBackupFiles(outDir, opts.keep);

    console.log(JSON.stringify({
        status: "ok",
        source: "vps-ssh-pull",
        database: verified.database,
        file: finalPath,
        sha256: verified.sha256,
        collections: verified.collectionCount,
        documents: verified.totalDocuments,
        compressedSize: formatBytes(verified.sizeBytes),
        verified: verified.ok,
        keptBackups: rotation.kept,
        removedOldBackups: rotation.removed.length,
        elapsedMs: Date.now() - started,
    }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("[pull-vps-backup] FAILED:", err?.message || err);
        process.exit(1);
    });
}
