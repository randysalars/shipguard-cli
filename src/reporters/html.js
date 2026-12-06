const DEFAULT_BOOKING_URL = "mailto:randy@salars.net?subject=ShipGuard%20Hardening%20Sprint%20Request";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return DEFAULT_BOOKING_URL;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
      return parsed.toString();
    }
  } catch {
    // Fall back to default placeholder
  }
  return DEFAULT_BOOKING_URL;
}

function gradeBadgeClass(grade) {
  if (grade === "A" || grade === "B") return "grade-good";
  if (grade === "C") return "grade-warn";
  return "grade-bad";
}

/**
 * Formats a ShipGuard scan report as a self-contained, printable HTML executive scorecard.
 * @param {object} report
 * @param {object} [options]
 * @returns {string}
 */
export function formatHtmlReport(report, options = {}) {
  const bookingUrl = sanitizeHttpUrl(options.bookingUrl);
  const badgeClass = gradeBadgeClass(report.grade);

  const findingRows =
    report.findings.length === 0
      ? `<tr><td colspan="4" class="empty-state">No findings detected. All offline checks passed.</td></tr>`
      : report.findings
          .map((f) => {
            const loc = f.line ? `${f.file}:${f.line}` : f.file;
            const sevClass = `sev-${escapeHtml(f.severity)}`;
            return `<tr>
          <td><span class="pill ${sevClass}">${escapeHtml(f.severity.toUpperCase())}</span></td>
          <td class="mono">${escapeHtml(loc)}</td>
          <td><strong>${escapeHtml(f.title)}</strong><div class="muted">${escapeHtml(f.message)}</div></td>
          <td>${escapeHtml(f.fix)}</td>
        </tr>`;
          })
          .join("\n");

  const uniqueFixes = [];
  const seenFix = new Set();
  for (const f of report.findings) {
    if (f.severity === "info") continue;
    const key = `${f.ruleId}::${f.fix}`;
    if (seenFix.has(key)) continue;
    seenFix.add(key);
    uniqueFixes.push(f);
  }

  const checklistItems =
    uniqueFixes.length === 0
      ? `<li>All critical, high, and medium checks are clean. Ready for release review.</li>`
      : uniqueFixes
          .map(
            (f) =>
              `<li><span class="pill sev-${escapeHtml(f.severity)}">${escapeHtml(
                f.severity.toUpperCase()
              )}</span> <strong>${escapeHtml(f.title)}:</strong> ${escapeHtml(f.fix)}</li>`
          )
          .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ShipGuard Security Scorecard — Grade ${escapeHtml(report.grade)}</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --good: #15803d;
      --good-bg: #dcfce7;
      --warn: #b45309;
      --warn-bg: #fef3c7;
      --bad: #b91c1c;
      --bad-bg: #fee2e2;
      --info: #1d4ed8;
      --info-bg: #dbeafe;
      --accent: #0f172a;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 2rem 1rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container {
      max-width: 1040px;
      margin: 0 auto;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.5rem;
      margin-bottom: 1.25rem;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 1rem;
    }
    .brand {
      font-size: 0.85rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
    }
    h1 {
      margin: 0.25rem 0 0.5rem;
      font-size: 1.65rem;
    }
    .meta {
      font-size: 0.875rem;
      color: var(--muted);
    }
    .score-box {
      display: flex;
      align-items: center;
      gap: 1rem;
    }
    .grade-badge {
      width: 72px;
      height: 72px;
      border-radius: 14px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 2.25rem;
      font-weight: 800;
    }
    .grade-good { background: var(--good-bg); color: var(--good); }
    .grade-warn { background: var(--warn-bg); color: var(--warn); }
    .grade-bad { background: var(--bad-bg); color: var(--bad); }
    .score-num {
      font-size: 1.5rem;
      font-weight: 700;
    }
    .grid-4 {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 0.75rem;
      margin-bottom: 1.25rem;
    }
    @media (max-width: 640px) {
      .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem;
      text-align: center;
    }
    .stat-label {
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .stat-value {
      font-size: 1.75rem;
      font-weight: 800;
      margin-top: 0.25rem;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
    }
    th, td {
      text-align: left;
      padding: 0.75rem 0.6rem;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.82rem;
      word-break: break-word;
    }
    .muted {
      color: var(--muted);
      font-size: 0.85rem;
      margin-top: 0.2rem;
    }
    .pill {
      display: inline-block;
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 700;
      letter-spacing: 0.04em;
    }
    .sev-critical { background: var(--bad-bg); color: var(--bad); }
    .sev-high { background: #ffedd5; color: #9a3412; }
    .sev-medium { background: var(--warn-bg); color: var(--warn); }
    .sev-info { background: var(--info-bg); color: var(--info); }
    .checklist {
      margin: 0.5rem 0 0;
      padding-left: 1.25rem;
    }
    .checklist li {
      margin-bottom: 0.55rem;
    }
    .cta {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 1rem;
      background: #0f172a;
      color: #f8fafc;
      border-radius: 12px;
      padding: 1.25rem 1.5rem;
    }
    .cta p {
      margin: 0.25rem 0 0;
      color: #cbd5e1;
      font-size: 0.9rem;
    }
    .cta-btn {
      display: inline-block;
      background: #38bdf8;
      color: #0f172a;
      text-decoration: none;
      font-weight: 700;
      padding: 0.65rem 1.1rem;
      border-radius: 8px;
      white-space: nowrap;
    }
    .empty-state {
      text-align: center;
      color: var(--good);
      font-weight: 600;
      padding: 1.5rem;
    }
    @media print {
      body { background: #ffffff; padding: 0; }
      .card, .stat { border-color: #cbd5e1; break-inside: avoid; }
      .cta { display: none; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="card header">
      <div>
        <div class="brand">ShipGuard CLI v${escapeHtml(report.version)} • Executive Scorecard</div>
        <h1>Security &amp; Production Readiness Report</h1>
        <div class="meta">
          Target: <span class="mono">${escapeHtml(report.targetDir)}</span><br />
          Scanned ${escapeHtml(report.stats.filesScanned)} file(s) (${escapeHtml(
    report.stats.sqlFilesScanned
  )} SQL) on ${escapeHtml(report.scannedAt)} • ${
    report.stats.registryChecked ? "Registry checked" : "100% Offline scan"
  }
        </div>
      </div>
      <div class="score-box">
        <div class="grade-badge ${badgeClass}">${escapeHtml(report.grade)}</div>
        <div>
          <div class="score-num">${escapeHtml(report.score)} / 100</div>
          <div class="muted">${
            report.passed ? "CI Gate: PASS" : "CI Gate: FAIL (Critical/High found)"
          }</div>
        </div>
      </div>
    </div>

    <div class="grid-4">
      <div class="stat"><div class="stat-label">CRITICAL</div><div class="stat-value">${escapeHtml(
        report.counts.critical
      )}</div></div>
      <div class="stat"><div class="stat-label">HIGH</div><div class="stat-value">${escapeHtml(
        report.counts.high
      )}</div></div>
      <div class="stat"><div class="stat-label">MEDIUM</div><div class="stat-value">${escapeHtml(
        report.counts.medium
      )}</div></div>
      <div class="stat"><div class="stat-label">INFO</div><div class="stat-value">${escapeHtml(
        report.counts.info
      )}</div></div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Findings (${escapeHtml(report.counts.total)})</h2>
      <table>
        <thead>
          <tr>
            <th>Severity</th>
            <th>Location</th>
            <th>Issue</th>
            <th>Recommended Fix</th>
          </tr>
        </thead>
        <tbody>
          ${findingRows}
        </tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Remediation Checklist</h2>
      <ul class="checklist">
        ${checklistItems}
      </ul>
    </div>

    <div class="cta">
      <div>
        <strong>Need help hardening your Supabase, Next.js, or Stripe stack before launch?</strong>
        <p>Book a focused 48-hour launch-readiness hardening sprint with an engineer.</p>
      </div>
      <a class="cta-btn" href="${escapeHtml(bookingUrl)}" rel="noopener noreferrer" target="_blank">Book Hardening Review</a>
    </div>
  </div>
</body>
</html>
`;
}
