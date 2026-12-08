import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "bin", "shipguard.js");

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" }
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? ""
    };
  }
}

test("CLI --help and --version exit 0", () => {
  const help = runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /shipguard scan/);

  const ver = runCli(["--version"]);
  assert.equal(ver.code, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("CLI end-to-end outputs terminal, json, and html and enforces exit codes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipguard-e2e-"));
  const outHtml = path.join(dir, "shipguard-report.html");
  try {
    fs.writeFileSync(
      path.join(dir, "001_init.sql"),
      "CREATE TABLE public.secrets_box (id uuid PRIMARY KEY);"
    );
    fs.writeFileSync(
      path.join(dir, ".env"),
      `${["NEXT", "PUBLIC", "STRIPE", "SECRET", "KEY"].join("_")}=${["sk", "live", "9".repeat(24)].join("_")}\n`
    );

    // Default scan fails with exit code 1 due to critical findings
    const termRes = runCli(["scan", dir, "--format", "terminal"]);
    assert.equal(termRes.code, 1);
    assert.match(termRes.stdout, /CRITICAL:/);
    assert.match(termRes.stdout, /Grade:/);

    // --no-fail exits 0 with valid JSON
    const jsonRes = runCli(["scan", dir, "--format", "json", "--no-fail"]);
    assert.equal(jsonRes.code, 0);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.passed, false);
    assert.ok(parsed.counts.critical >= 2);
    assert.ok(parsed.score < 60);
    assert.equal(parsed.grade, "F");

    // --format html --out writes self-contained HTML with custom booking URL
    const htmlRes = runCli([
      "scan",
      dir,
      "--format",
      "html",
      "--out",
      outHtml,
      "--booking-url",
      "https://example.com/book-hardening",
      "--no-fail"
    ]);
    assert.equal(htmlRes.code, 0);
    const html = fs.readFileSync(outHtml, "utf8");
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /https:\/\/example\.com\/book-hardening/);
    assert.doesNotMatch(html, /<script\s+src=/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("web/index.html parses cleanly and has zero external CDN scripts or network calls", () => {
  const htmlPath = path.join(ROOT, "web", "index.html");
  const html = fs.readFileSync(htmlPath, "utf8");

  assert.match(html, /100% Client-Side: Nothing leaves your browser\. Zero network uploads\./);
  assert.match(html, /Load Sample Broken App/);
  assert.match(html, /Need this hardened in 48 hours\?/);
  assert.match(html, /const BOOKING_URL\s*=/);
  assert.match(html, /Export Markdown/);
  assert.match(html, /Print \/ Save PDF/);
  assert.match(html, /shipguard-scorecard\.md/);
  assert.match(html, /window\.print\(\)/);
  assert.match(html, /@media print/);
  assert.match(html, /Fixed-Price Production Hardening Packages/);
  assert.match(html, /connect-src 'none'/);

  // Zero external scripts, stylesheets, or network APIs (canonical link allowed)
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+rel=["'][^"']*stylesheet[^"']*["'][^>]+href=["']https?:/i);
  assert.match(html, /<link rel="canonical" href="https:\/\/shipguard-audit\.randy-232\.workers\.dev\/" \/>/);
  assert.doesNotMatch(html, /\bfetch\s*\(/);
  assert.doesNotMatch(html, /\bXMLHttpRequest\b/);
  assert.doesNotMatch(html, /\bWebSocket\b/);
  assert.doesNotMatch(html, /\bsendBeacon\b/);

  // Extract inline script and verify it compiles with zero syntax errors
  const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(scriptMatch, "Expected inline <script> block in web/index.html");
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

test("web/_headers exists and enforces browser zero-upload CSP", () => {
  const headersPath = path.join(ROOT, "web", "_headers");
  assert.ok(fs.existsSync(headersPath), "Expected web/_headers to exist");
  const headers = fs.readFileSync(headersPath, "utf8");

  assert.match(headers, /^\/\*\s*$/m);
  assert.match(headers, /Content-Security-Policy:[^\n]*connect-src 'none'/);
  assert.match(headers, /Content-Security-Policy:[^\n]*form-action 'none'/);
  assert.match(headers, /Content-Security-Policy:[^\n]*frame-ancestors 'none'/);
  assert.match(headers, /Strict-Transport-Security:\s*max-age=31536000/);
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /X-Frame-Options:\s*DENY/);
  assert.match(headers, /Referrer-Policy:\s*no-referrer/);
});
