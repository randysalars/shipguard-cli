import fs from "node:fs";
import path from "node:path";
import { checkSecrets } from "./checks/key-exposure.js";
import { checkSqlRls } from "./checks/sql-rls.js";
import { checkStripeWebhooks } from "./checks/stripe-webhooks.js";
import { checkJsxStatic } from "./checks/jsx-static.js";
import { checkRegistry, detectLockfiles } from "./checks/registry.js";

const MAX_FILE_BYTES = 1024 * 1024; // 1 MB
const MAX_DEPTH = 32;
const MAX_FILES = 10000;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MB

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".wrangler",
  "coverage",
  ".turbo",
  ".vercel",
  ".svelte-kit",
  ".nuxt",
  "out"
]);

const SKIP_BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".avif",
  ".bmp",
  ".tiff",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".wasm",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".lockb",
  ".pyc",
  ".class",
  ".jar"
]);

const SKIP_LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock"
]);

export const SEVERITY_ORDER = ["critical", "high", "medium", "info"];
export const SEVERITY_WEIGHTS = {
  critical: 25,
  high: 15,
  medium: 5,
  info: 0
};

/**
 * Computes weighted score (0-100), letter grade (A-F), and severity counts.
 * @param {Array<object>} findings
 */
export function computeScoreAndGrade(findings) {
  const counts = { critical: 0, high: 0, medium: 0, info: 0, total: findings.length };
  let penalty = 0;

  for (const f of findings) {
    const sev = SEVERITY_WEIGHTS[f.severity] !== undefined ? f.severity : "info";
    counts[sev] += 1;
    penalty += SEVERITY_WEIGHTS[sev];
  }

  const score = Math.max(0, 100 - penalty);
  let grade = "F";
  if (score >= 90) grade = "A";
  else if (score >= 80) grade = "B";
  else if (score >= 70) grade = "C";
  else if (score >= 60) grade = "D";

  const passed = counts.critical === 0 && counts.high === 0;
  return { score, grade, counts, passed };
}

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Safely walks targetDir and collects readable text files under 1MB.
 * @param {string} targetDir
 * @returns {Array<{ path: string, content: string }>}
 */
export function collectFiles(targetDir) {
  const absRoot = path.resolve(targetDir);
  const collected = [];
  let totalBytes = 0;
  let limitReached = false;

  function walk(currentDir, depth = 0) {
    if (limitReached || depth > MAX_DEPTH || collected.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) {
      limitReached = true;
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (limitReached || collected.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) {
        limitReached = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (depth < MAX_DEPTH) {
          walk(fullPath, depth + 1);
        }
        continue;
      }

      if (!entry.isFile()) continue;
      if (SKIP_LOCKFILES.has(entry.name)) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_BINARY_EXTS.has(ext)) continue;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;
      if (totalBytes + stat.size > MAX_TOTAL_BYTES) {
        limitReached = true;
        break;
      }

      let buf;
      try {
        buf = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;
      if (totalBytes + buf.length > MAX_TOTAL_BYTES) {
        limitReached = true;
        break;
      }

      totalBytes += buf.length;
      const relPath = path.relative(absRoot, fullPath).split(path.sep).join("/");
      collected.push({ path: relPath, content: buf.toString("utf8") });
    }
  }

  walk(absRoot, 0);
  return collected;
}

/**
 * Runs all ShipGuard checks on targetDir and returns a structured scan report.
 * @param {string} targetDir
 * @param {object} [options]
 */
export async function scanDirectory(targetDir, options = {}) {
  const startMs = Date.now();
  const absTargetDir = path.resolve(targetDir);

  if (!fs.existsSync(absTargetDir)) {
    throw new Error(`Target directory does not exist: ${absTargetDir}`);
  }
  const stat = fs.statSync(absTargetDir);
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${absTargetDir}`);
  }

  const files = collectFiles(absTargetDir);
  const sqlFilesCount = files.filter((f) => f.path.toLowerCase().endsWith(".sql")).length;
  const lockfiles = detectLockfiles(absTargetDir);

  const findings = [
    ...checkSecrets(files),
    ...checkSqlRls(files),
    ...checkStripeWebhooks(files, absTargetDir),
    ...checkJsxStatic(files)
  ];

  let registryCheckedCount = 0;
  if (options.checkRegistry === true) {
    const regResult = await checkRegistry(absTargetDir, {
      fetchFn: options.fetchFn,
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      nowMs: options.nowMs
    });
    findings.push(...regResult.findings);
    registryCheckedCount = regResult.checkedCount;
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
    if (sevDiff !== 0) return sevDiff;
    const fileCmp = (a.file || "").localeCompare(b.file || "");
    if (fileCmp !== 0) return fileCmp;
    return (a.line || 0) - (b.line || 0);
  });

  const { score, grade, counts, passed } = computeScoreAndGrade(findings);
  const durationMs = Date.now() - startMs;

  return {
    tool: "shipguard-cli",
    version: options.version || "0.1.0",
    scannedAt: new Date().toISOString(),
    targetDir: absTargetDir,
    score,
    grade,
    passed,
    counts,
    stats: {
      filesScanned: files.length,
      sqlFilesScanned: sqlFilesCount,
      durationMs,
      lockfiles: lockfiles.map((l) => l.file),
      registryChecked: options.checkRegistry === true,
      registryPackagesChecked: registryCheckedCount
    },
    findings
  };
}
