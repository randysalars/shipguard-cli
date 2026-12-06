/**
 * Formats a ShipGuard scan report as deterministic pretty-printed JSON.
 * @param {object} report
 * @returns {string}
 */
export function formatJsonReport(report) {
  return JSON.stringify(report, null, 2) + "\n";
}
