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

test("CLI rejects invalid --booking-url and unexpected extra positional arguments with exit code 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipguard-cli-args-"));
  try {
    const jsUrlRes = runCli(["scan", dir, "--booking-url", "javascript:alert(1)"]);
    assert.equal(jsUrlRes.code, 2);

    const httpUrlRes = runCli(["scan", dir, "--booking-url", "http://example.com/book"]);
    assert.equal(httpUrlRes.code, 2);

    const extraArgRes = runCli(["scan", dir, "extra"]);
    assert.equal(extraArgRes.code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("web/index.html and web/app.js parse cleanly with strict CSP and zero network calls", () => {
  const htmlPath = path.join(ROOT, "web", "index.html");
  const appJsPath = path.join(ROOT, "web", "app.js");
  const html = fs.readFileSync(htmlPath, "utf8");
  const appJs = fs.readFileSync(appJsPath, "utf8");

  assert.match(html, /100% Client-Side: Nothing leaves your browser\. Zero network uploads\./);
  assert.match(html, /Load Sample Broken App/);
  assert.match(html, /Need this hardened in 48 hours\?/);
  assert.match(html, /Fixed-Price Production Hardening Packages/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*default-src 'none'[^"]*script-src 'self'[^"]*connect-src 'none'[^"]*"/i);
  assert.match(html, /<link\s+rel="icon"\s+href="\/favicon\.ico"\s*\/>/i);
  assert.match(html, /property="og:image"\s+content="https:\/\/shipguard-audit\.randy-232\.workers\.dev\/shipguard-og\.png"/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/terms"/);

  // Only same-origin external /app.js script; zero inline <script> blocks or external scripts/stylesheets
  assert.match(html, /<script\s+src="\/app\.js"\s+defer><\/script>/i);
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
  assert.equal(scriptTags.length, 1, "Expected exactly one <script> tag in web/index.html");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="\/app\.js")[^>]*>/i);
  assert.doesNotMatch(html, /<script\b[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i);
  assert.doesNotMatch(html, /<link[^>]+rel=["'][^"']*stylesheet[^"']*["'][^>]+href=["']https?:/i);
  assert.match(html, /<link rel="canonical" href="https:\/\/shipguard-audit\.randy-232\.workers\.dev\/" \/>/);

  // web/app.js must compile cleanly, have zero network APIs, and pin GitHub tag instead of npx shipguard-cli
  assert.match(appJs, /const BOOKING_URL\s*=/);
  assert.match(appJs, /Export Markdown|buildMarkdownScorecard/);
  assert.match(appJs, /shipguard-scorecard\.md/);
  assert.match(appJs, /window\.print\(\)/);
  assert.match(html, /@media print/);
  assert.doesNotMatch(appJs, /npx\s+shipguard-cli\s+scan/);
  assert.match(appJs, /npx git\+https:\/\/github\.com\/randysalars\/shipguard-cli\.git#v0\.1\.1 scan \./);
  assert.doesNotMatch(appJs, /\bfetch\s*\(/);
  assert.doesNotMatch(appJs, /\bXMLHttpRequest\b/);
  assert.doesNotMatch(appJs, /\bWebSocket\b/);
  assert.doesNotMatch(appJs, /\bsendBeacon\b/);
  assert.doesNotThrow(() => new Function(appJs));
});

test("web/_headers exists and enforces tightened browser zero-upload CSP", () => {
  const headersPath = path.join(ROOT, "web", "_headers");
  assert.ok(fs.existsSync(headersPath), "Expected web/_headers to exist");
  const headers = fs.readFileSync(headersPath, "utf8");

  assert.match(headers, /^\/\*\s*$/m);
  const cspLine = headers.split(/\r?\n/).find((l) => /Content-Security-Policy:/i.test(l));
  assert.ok(cspLine, "Expected Content-Security-Policy header");
  assert.match(cspLine, /default-src 'none'/);
  assert.match(cspLine, /script-src 'self'(?!\s*'unsafe-inline')/);
  assert.doesNotMatch(cspLine, /default-src[^;]*'unsafe-inline'/);
  assert.doesNotMatch(cspLine, /script-src[^;]*'unsafe-inline'/);
  assert.match(cspLine, /object-src 'none'/);
  assert.match(cspLine, /connect-src 'none'/);
  assert.match(cspLine, /form-action 'none'/);
  assert.match(cspLine, /frame-ancestors 'none'/);
  assert.match(cspLine, /base-uri 'none'/);
  assert.match(headers, /Strict-Transport-Security:\s*max-age=31536000/);
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /X-Frame-Options:\s*DENY/);
  assert.match(headers, /Referrer-Policy:\s*no-referrer/);
});
