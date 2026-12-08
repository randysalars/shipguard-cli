import fs from "node:fs";
import path from "node:path";

const LOCKFILE_CANDIDATES = [
  { file: "package-lock.json", manager: "npm" },
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "bun.lock", manager: "bun" },
  { file: "bun.lockb", manager: "bun" }
];

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PKG_JSON_BYTES = 1024 * 1024; // 1 MB
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB
const VALID_NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

function isContainedPath(realRoot, realTarget) {
  const rel = path.relative(realRoot, realTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Detects which package-manager lockfiles exist in targetDir. Offline filesystem check only.
 * @param {string} targetDir
 * @returns {Array<{ file: string, manager: string }>}
 */
export function detectLockfiles(targetDir) {
  const found = [];
  let realRoot;
  try {
    realRoot = fs.realpathSync(targetDir);
  } catch {
    return found;
  }

  for (const candidate of LOCKFILE_CANDIDATES) {
    const fullPath = path.join(targetDir, candidate.file);
    try {
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
      const realPath = fs.realpathSync(fullPath);
      if (!isContainedPath(realRoot, realPath)) continue;
      found.push(candidate);
    } catch {
      // Ignore missing or unreadable lockfile
    }
  }
  return found;
}

function resolveTargetPackageName(pkgName, spec) {
  const trimmed = spec.trim();
  if (/^npm:/i.test(trimmed)) {
    const rest = trimmed.slice(4).trim();
    if (!rest) return "";
    if (rest.startsWith("@")) {
      const atIdx = rest.indexOf("@", 1);
      return atIdx === -1 ? rest : rest.slice(0, atIdx);
    }
    const atIdx = rest.indexOf("@");
    return atIdx === -1 ? rest : rest.slice(0, atIdx);
  }
  return pkgName;
}

function createRegistryError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function parseRegistryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw createRegistryError("REGISTRY_INVALID_JSON", "invalid JSON response");
  }
}

async function readResponseJsonCapped(res) {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      throw createRegistryError("REGISTRY_SIZE_LIMIT", "response exceeded 10 MB size limit");
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw createRegistryError("REGISTRY_SIZE_LIMIT", "response exceeded 10 MB size limit");
      }
      chunks.push(Buffer.from(value));
    }
    return parseRegistryJson(Buffer.concat(chunks).toString("utf8"));
  }

  if (typeof res.text === "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw createRegistryError("REGISTRY_SIZE_LIMIT", "response exceeded 10 MB size limit");
    }
    return parseRegistryJson(text);
  }

  try {
    return await res.json();
  } catch {
    throw createRegistryError("REGISTRY_INVALID_JSON", "invalid JSON response");
  }
}

function encodePackageName(pkgName) {
  if (pkgName.startsWith("@")) {
    return `@${encodeURIComponent(pkgName.slice(1))}`;
  }
  return encodeURIComponent(pkgName);
}

/**
 * Checks direct dependencies/devDependencies against https://registry.npmjs.org/<pkg>.
 * Only invoked when --check-registry is explicitly passed.
 * @param {string} targetDir
 * @param {object} [options]
 * @returns {Promise<{ findings: Array<object>, lockfiles: Array<{ file: string, manager: string }>, checkedCount: number }>}
 */
export async function checkRegistry(targetDir, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const concurrency = options.concurrency ?? 6;
  const timeoutMs = options.timeoutMs ?? 5000;
  const nowMs = options.nowMs ?? Date.now();
  const lockfiles = detectLockfiles(targetDir);
  const findings = [];

  const pkgPath = path.join(targetDir, "package.json");
  let realRoot;
  let realPkgPath;
  try {
    realRoot = fs.realpathSync(targetDir);
    const lstat = fs.lstatSync(pkgPath);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_PKG_JSON_BYTES) {
      return { findings, lockfiles, checkedCount: 0 };
    }
    realPkgPath = fs.realpathSync(pkgPath);
    if (!isContainedPath(realRoot, realPkgPath)) {
      return { findings, lockfiles, checkedCount: 0 };
    }
  } catch {
    return { findings, lockfiles, checkedCount: 0 };
  }

  let pkgJson;
  try {
    pkgJson = JSON.parse(fs.readFileSync(realPkgPath, "utf8"));
  } catch {
    findings.push({
      ruleId: "registry/invalid-package-json",
      category: "registry",
      severity: "medium",
      file: "package.json",
      line: 1,
      title: "Unable to parse package.json",
      message: "package.json contains invalid JSON syntax.",
      fix: "Fix JSON syntax errors in package.json."
    });
    return { findings, lockfiles, checkedCount: 0 };
  }

  if (!pkgJson || typeof pkgJson !== "object" || Array.isArray(pkgJson)) {
    findings.push({
      ruleId: "registry/invalid-package-json",
      category: "registry",
      severity: "medium",
      file: "package.json",
      line: 1,
      title: "Unable to parse package.json",
      message: "package.json must contain a JSON object.",
      fix: "Ensure package.json is a valid JSON object."
    });
    return { findings, lockfiles, checkedCount: 0 };
  }

  const allDeps = {
    ...(pkgJson.dependencies || {}),
    ...(pkgJson.devDependencies || {}),
    ...(pkgJson.optionalDependencies || {})
  };
  const depNames = Object.keys(allDeps);

  if (depNames.length > 0 && lockfiles.length === 0) {
    findings.push({
      ruleId: "registry/missing-lockfile",
      category: "registry",
      severity: "medium",
      file: "package.json",
      line: 1,
      title: "No lockfile detected in project root",
      message:
        "Dependencies exist in package.json without a package-lock.json, pnpm-lock.yaml, yarn.lock, or bun.lock file.",
      fix: "Run your package manager install command and commit the generated lockfile for reproducible builds."
    });
  } else if (lockfiles.length > 1) {
    const managers = [...new Set(lockfiles.map((l) => l.manager))];
    if (managers.length > 1) {
      findings.push({
        ruleId: "registry/multiple-lockfiles",
        category: "registry",
        severity: "info",
        file: lockfiles[0].file,
        line: 1,
        title: "Multiple package manager lockfiles detected",
        message: `Detected lockfiles for multiple managers (${lockfiles.map((l) => l.file).join(", ")}).`,
        fix: "Standardize on a single package manager and remove unused lockfiles."
      });
    }
  }

  if (depNames.length === 0 || typeof fetchFn !== "function") {
    return { findings, lockfiles, checkedCount: 0 };
  }

  let nextIdx = 0;
  async function worker() {
    while (nextIdx < depNames.length) {
      const idx = nextIdx++;
      const pkgName = depNames[idx];
      const spec = String(allDeps[pkgName] || "");
      // Skip local file:/workspace:/link:/git+ dependencies
      if (/^(?:file:|workspace:|link:|git\+|https?:)/i.test(spec)) {
        continue;
      }

      const targetPkgName = resolveTargetPackageName(pkgName, spec);
      if (!VALID_NPM_PACKAGE_NAME_RE.test(targetPkgName) || targetPkgName.length > 214) {
        findings.push({
          ruleId: "registry/invalid-package-name",
          category: "registry",
          severity: "high",
          file: "package.json",
          line: 1,
          title: `Invalid npm package name "${targetPkgName}"`,
          message: `Dependency "${pkgName}" resolves to invalid npm package name "${targetPkgName}" and was not queried against the registry.`,
          fix: `Replace "${pkgName}" with a valid npm package name in package.json.`
        });
        continue;
      }

      const url = `https://registry.npmjs.org/${encodePackageName(targetPkgName)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetchFn(url, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: controller.signal
        });

        if (res.status === 404) {
          findings.push({
            ruleId: "registry/package-not-found",
            category: "registry",
            severity: "high",
            file: "package.json",
            line: 1,
            title: `Package "${targetPkgName}" returned 404 from npm registry`,
            message: `Package "${targetPkgName}" was not found on registry.npmjs.org. It may be private, unpublished, or an AI-hallucinated slopsquatting candidate.`,
            fix: `Verify "${targetPkgName}" is an intentional private registry package or remove/replace it with a verified package.`
          });
          continue;
        }

        if (!res.ok) {
          findings.push({
            ruleId: "registry/lookup-error",
            category: "registry",
            severity: "info",
            file: "package.json",
            line: 1,
            title: `Registry check returned HTTP ${res.status} for "${targetPkgName}"`,
            message: `Could not verify metadata for "${targetPkgName}" (HTTP ${res.status}).`,
            fix: "Re-run --check-registry when registry access is healthy."
          });
          continue;
        }

        const data = await readResponseJsonCapped(res);
        const createdIso = data?.time?.created;
        const versionCount = data?.versions ? Object.keys(data.versions).length : 0;
        if (createdIso) {
          const createdMs = Date.parse(createdIso);
          if (Number.isFinite(createdMs)) {
            const ageMs = nowMs - createdMs;
            const ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));
            if (ageMs >= 0 && ageMs < FOURTEEN_DAYS_MS && versionCount <= 2) {
              findings.push({
                ruleId: "registry/brand-new-package",
                category: "registry",
                severity: "medium",
                file: "package.json",
                line: 1,
                title: `Newly published package "${targetPkgName}" (${ageDays}d old, ${versionCount} version${versionCount === 1 ? "" : "s"})`,
                message: `Package "${targetPkgName}" was created less than 14 days ago with very few published versions, a common trait of supply-chain or slopsquatting packages.`,
                fix: `Manually audit "${targetPkgName}" on npmjs.com (maintainers, repository link, download history) before shipping.`
              });
            }
          }
        }
      } catch (err) {
        let reason = "network error";
        if (err?.name === "AbortError") {
          reason = `timed out after ${timeoutMs}ms`;
        } else if (err?.code === "REGISTRY_SIZE_LIMIT") {
          reason = "response exceeded 10 MB size limit";
        } else if (err?.code === "REGISTRY_INVALID_JSON") {
          reason = "invalid JSON response";
        }
        findings.push({
          ruleId: "registry/lookup-timeout",
          category: "registry",
          severity: "info",
          file: "package.json",
          line: 1,
          title: `Registry lookup failed for "${targetPkgName}"`,
          message: `Skipped metadata check for "${targetPkgName}": ${reason}.`,
          fix: "Check network connectivity or retry with --check-registry."
        });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const workerCount = Math.min(concurrency, depNames.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return { findings, lockfiles, checkedCount: depNames.length };
}
