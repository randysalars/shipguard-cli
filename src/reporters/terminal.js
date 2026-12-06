const SEVERITIES = ["critical", "high", "medium", "info"];

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
  bgRed: "\x1b[41m",
  bgYellow: "\x1b[43m",
  bgGreen: "\x1b[42m",
  white: "\x1b[37m"
};

/**
 * Formats a ShipGuard scan report for ANSI terminal output.
 * @param {object} report
 * @param {object} [options]
 * @returns {string}
 */
export function formatTerminalReport(report, options = {}) {
  const useColor =
    options.color !== undefined
      ? options.color
      : !process.env.NO_COLOR && process.env.TERM !== "dumb";

  const c = (code, text) => (useColor ? `${code}${text}${ANSI.reset}` : text);

  const gradeColor =
    report.grade === "A" || report.grade === "B"
      ? ANSI.green
      : report.grade === "C"
        ? ANSI.yellow
        : ANSI.red;

  const lines = [];
  lines.push("");
  lines.push(
    `${c(ANSI.bold + ANSI.cyan, "ShipGuard")} ${c(ANSI.dim, `v${report.version}`)}  ${c(
      ANSI.dim,
      report.stats.registryChecked ? "[online: --check-registry]" : "[offline mode]"
    )}`
  );
  lines.push(`${c(ANSI.dim, "Target:")} ${report.targetDir}`);
  lines.push(
    `${c(ANSI.dim, "Scanned:")} ${report.stats.filesScanned} file(s) (${report.stats.sqlFilesScanned} SQL) in ${report.stats.durationMs}ms`
  );
  if (report.stats.lockfiles.length > 0) {
    lines.push(`${c(ANSI.dim, "Lockfile:")} ${report.stats.lockfiles.join(", ")}`);
  }
  lines.push("");

  lines.push(
    `  ${c(ANSI.bold + gradeColor, `Grade: ${report.grade}`)}  ${c(
      ANSI.bold,
      `Score: ${report.score}/100`
    )}  ${
      report.passed
        ? c(ANSI.green, "PASS (0 critical/high)")
        : c(ANSI.red, "FAIL (critical/high issues found)")
    }`
  );
  lines.push(
    `  ${c(ANSI.red, `CRITICAL: ${report.counts.critical}`)}  ${c(
      ANSI.red,
      `HIGH: ${report.counts.high}`
    )}  ${c(ANSI.yellow, `MEDIUM: ${report.counts.medium}`)}  ${c(
      ANSI.blue,
      `INFO: ${report.counts.info}`
    )}`
  );
  lines.push("");

  if (report.findings.length === 0) {
    lines.push(c(ANSI.green, "No security or production-readiness issues detected."));
    lines.push("");
    return lines.join("\n");
  }

  for (const sev of SEVERITIES) {
    const group = report.findings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;

    const sevLabel = sev.toUpperCase();
    const sevColor =
      sev === "critical" || sev === "high"
        ? ANSI.red
        : sev === "medium"
          ? ANSI.yellow
          : ANSI.blue;

    lines.push(c(ANSI.bold + sevColor, `[${sevLabel}] (${group.length})`));
    for (const item of group) {
      const loc = item.line ? `${item.file}:${item.line}` : item.file;
      lines.push(`  • ${c(ANSI.bold, item.title)} ${c(ANSI.dim, `(${loc})`)}`);
      lines.push(`    ${item.message}`);
      lines.push(`    ${c(ANSI.cyan, "Fix:")} ${item.fix}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
