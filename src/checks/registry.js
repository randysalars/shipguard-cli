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

/**
 * Detects which package-manager lockfiles exist in targetDir. Offline filesystem check only.
 * @param {string} targetDir
 * @returns {Array<{ file: string, manager: string }>}
 */
export function detectLockfiles(targetDir) {
  const found = [];
  for (const candidate of LOCKFILE_CANDIDATES) {
    const fullPath = path.join(targetDir, candidate.file);
    if (fs.existsSync(fullPath)) {
      found.push(candidate);
    }
  }
  return found;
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
  if (!fs.existsSync(pkgPath)) {
    return { findings, lockfiles, checkedCount: 0 };
  }

  let pkgJson;
  try {
    pkgJson = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (err) {
    findings.push({
      ruleId: "registry/invalid-package-json",
      category: "registry",
      severity: "medium",
      file: "package.json",
      line: 1,
      title: "Unable to parse package.json",
      message: `package.json could not be parsed: ${err.message}`,
      fix: "Fix JSON syntax errors in package.json."
    });
    return { findings, lockfiles, checkedCount: 0 };
  }

  const allDeps = {
    ...(pkgJson.dependencies || {}),
    ...(pkgJson.devDependencies || {})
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

      const url = `https://registry.npmjs.org/${encodePackageName(pkgName)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetchFn(url, {
          method: "GET",
          headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
          signal: controller.signal
        });

        if (res.status === 404) {
          findings.push({
            ruleId: "registry/package-not-found",
            category: "registry",
            severity: "high",
            file: "package.json",
            line: 1,
            title: `Package "${pkgName}" returned 404 from npm registry`,
            message: `Package "${pkgName}" was not found on registry.npmjs.org. It may be private, unpublished, or an AI-hallucinated slopsquatting candidate.`,
            fix: `Verify "${pkgName}" is an intentional private registry package or remove/replace it with a verified package.`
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
            title: `Registry check returned HTTP ${res.status} for "${pkgName}"`,
            message: `Could not verify metadata for "${pkgName}" (HTTP ${res.status}).`,
            fix: "Re-run --check-registry when registry access is healthy."
          });
          continue;
        }

        const data = await res.json();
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
                title: `Newly published package "${pkgName}" (${ageDays}d old, ${versionCount} version${versionCount === 1 ? "" : "s"})`,
                message: `Package "${pkgName}" was created less than 14 days ago with very few published versions, a common trait of supply-chain or slopsquatting packages.`,
                fix: `Manually audit "${pkgName}" on npmjs.com (maintainers, repository link, download history) before shipping.`
              });
            }
          }
        }
      } catch (err) {
        findings.push({
          ruleId: "registry/lookup-timeout",
          category: "registry",
          severity: "info",
          file: "package.json",
          line: 1,
          title: `Registry lookup failed for "${pkgName}"`,
          message: `Skipped metadata check for "${pkgName}": ${err?.name === "AbortError" ? `timed out after ${timeoutMs}ms` : err?.message || "network error"}.`,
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
