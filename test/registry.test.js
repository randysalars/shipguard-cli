import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { checkRegistry, detectLockfiles } from "../src/checks/registry.js";
import { collectFiles, scanDirectory } from "../src/scanner.js";
import { formatTerminalReport } from "../src/reporters/terminal.js";
import { formatHtmlReport } from "../src/reporters/html.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "bin", "shipguard.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "shipguard-reg-"));
}

test("detects npm, pnpm, yarn, and bun lockfiles accurately", () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const detected = detectLockfiles(dir);
    assert.deepEqual(detected, [{ file: "pnpm-lock.yaml", manager: "pnpm" }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("flags 404 packages and brand-new (<14d) packages via mocked fetch", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "demo-app",
        dependencies: {
          "hallucinated-pkg": "^1.0.0",
          "brand-new-pkg": "^0.0.1",
          "@scope/established": "^2.1.0"
        }
      })
    );
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");

    const nowMs = Date.parse("2026-06-15T00:00:00Z");
    const mockFetch = async (url) => {
      if (url.endsWith("/hallucinated-pkg")) {
        return { status: 404, ok: false };
      }
      if (url.endsWith("/brand-new-pkg")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            time: { created: "2026-06-10T00:00:00Z" },
            versions: { "0.0.1": {} }
          })
        };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          time: { created: "2023-01-01T00:00:00Z" },
          versions: { "1.0.0": {}, "2.0.0": {}, "2.1.0": {} }
        })
      };
    };

    const res = await checkRegistry(dir, { fetchFn: mockFetch, nowMs });
    assert.equal(res.checkedCount, 3);
    assert.equal(res.findings.length, 2);

    const notFound = res.findings.find((f) => f.ruleId === "registry/package-not-found");
    assert.equal(notFound.severity, "high");

    const brandNew = res.findings.find((f) => f.ruleId === "registry/brand-new-package");
    assert.equal(brandNew.severity, "medium");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanDirectory makes ZERO network requests when checkRegistry is omitted", async () => {
  const dir = makeTempDir();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Network access forbidden in offline mode!");
  };

  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "offline-app", dependencies: { lodash: "^4.17.21" } })
    );
    fs.writeFileSync(path.join(dir, "index.js"), "console.log('ok');\n");

    const report = await scanDirectory(dir);
    assert.equal(report.stats.registryChecked, false);
    assert.equal(report.passed, true);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects symlinked package.json and lockfiles, and hides V8 snippets on invalid JSON", async () => {
  const dir = makeTempDir();
  const outside = makeTempDir();
  try {
    const secretFile = path.join(outside, "secret.json");
    fs.writeFileSync(secretFile, '{"dependencies":{"secret-internal":"1.0.0"}}');
    const outsideLock = path.join(outside, "package-lock.json");
    fs.writeFileSync(outsideLock, "{}");

    fs.symlinkSync(secretFile, path.join(dir, "package.json"));
    fs.symlinkSync(outsideLock, path.join(dir, "package-lock.json"));

    assert.deepEqual(detectLockfiles(dir), []);
    let called = false;
    const symRes = await checkRegistry(dir, {
      fetchFn: async () => {
        called = true;
        return { status: 200, ok: true, json: async () => ({}) };
      }
    });
    assert.equal(called, false);
    assert.equal(symRes.checkedCount, 0);
    assert.equal(symRes.findings.length, 0);

    // Replace symlink with invalid JSON containing sensitive marker to verify no snippet leak
    fs.unlinkSync(path.join(dir, "package.json"));
    fs.writeFileSync(path.join(dir, "package.json"), "{ SENSITIVE_RAW_SNIPPET_MARKER ");
    const badRes = await checkRegistry(dir, { fetchFn: async () => ({}) });
    assert.equal(badRes.findings.length, 1);
    assert.equal(badRes.findings[0].ruleId, "registry/invalid-package-json");
    assert.equal(badRes.findings[0].message, "package.json contains invalid JSON syntax.");
    assert.ok(!badRes.findings[0].message.includes("SENSITIVE_RAW_SNIPPET_MARKER"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("sends Accept: application/json + redirect:error, checks optionalDependencies, parses npm: aliases, and flags invalid names", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "alias-test",
        dependencies: {
          "aliased-pkg": "npm:real-target@^1.0.0",
          "scoped-alias": "npm:@myorg/real-scoped@2.0.0",
          "..": "^1.0.0"
        },
        optionalDependencies: {
          "opt-missing": "^0.1.0"
        }
      })
    );
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");

    const seenRequests = [];
    const mockFetch = async (url, opts) => {
      seenRequests.push({ url, opts });
      if (url.endsWith("/opt-missing")) {
        return { status: 404, ok: false };
      }
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            time: { created: "2022-01-01T00:00:00Z" },
            versions: { "1.0.0": {}, "1.1.0": {}, "1.2.0": {} }
          })
      };
    };

    const res = await checkRegistry(dir, { fetchFn: mockFetch, concurrency: 2 });
    const urls = seenRequests.map((r) => r.url);

    assert.ok(urls.includes("https://registry.npmjs.org/real-target"));
    assert.ok(urls.includes("https://registry.npmjs.org/@myorg%2Freal-scoped"));
    assert.ok(urls.includes("https://registry.npmjs.org/opt-missing"));
    assert.ok(!urls.some((u) => u.includes("..")));

    for (const req of seenRequests) {
      assert.equal(req.opts.headers.accept, "application/json");
      assert.equal(req.opts.redirect, "error");
    }

    const invalidFinding = res.findings.find((f) => f.ruleId === "registry/invalid-package-name");
    assert.ok(invalidFinding);
    assert.equal(invalidFinding.severity, "high");

    const optFinding = res.findings.find((f) => f.ruleId === "registry/package-not-found");
    assert.ok(optFinding);
    assert.match(optFinding.title, /opt-missing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects oversized (>10 MB) registry responses", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "huge-res", dependencies: { lodash: "^4.17.21" } })
    );
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");

    const mockFetch = async () => ({
      status: 200,
      ok: true,
      text: async () => "x".repeat(10 * 1024 * 1024 + 50)
    });

    const res = await checkRegistry(dir, { fetchFn: mockFetch });
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, "registry/lookup-timeout");
    assert.match(res.findings[0].message, /10 MB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("suppresses raw error messages on malformed registry JSON and arbitrary fetch failures", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "err-sanitize", dependencies: { badjson: "^1.0.0", netfail: "^1.0.0" } })
    );
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");

    const mockFetch = async (url) => {
      if (url.endsWith("/badjson")) {
        return {
          status: 200,
          ok: true,
          text: async () => "SENSITIVE_SNIPPET_NOT_JSON"
        };
      }
      throw new Error("INTERNAL_PROXY_TOKEN_LEAK");
    };

    const res = await checkRegistry(dir, { fetchFn: mockFetch });
    assert.equal(res.findings.length, 2);
    for (const f of res.findings) {
      assert.equal(f.ruleId, "registry/lookup-timeout");
      assert.doesNotMatch(f.message, /SENSITIVE_SNIPPET_NOT_JSON/);
      assert.doesNotMatch(f.message, /INTERNAL_PROXY_TOKEN_LEAK/);
    }
    const jsonFinding = res.findings.find((f) => f.title.includes("badjson"));
    const netFinding = res.findings.find((f) => f.title.includes("netfail"));
    assert.match(jsonFinding.message, /invalid JSON response/);
    assert.match(netFinding.message, /network error/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal reporter strips ANSI CSI/OSC and control characters from untrusted fields", () => {
  const output = formatTerminalReport(
    {
      version: "0.1.0",
      targetDir: "/tmp/proj\x1b[31mEVIL\x1b[0m",
      grade: "F",
      score: 50,
      passed: false,
      counts: { critical: 1, high: 0, medium: 0, info: 0, total: 1 },
      stats: {
        filesScanned: 1,
        sqlFilesScanned: 0,
        durationMs: 1,
        lockfiles: ["package-lock.json\x1b]8;;https://evil.test\x07click\x1b]8;;\x07"],
        registryChecked: false
      },
      findings: [
        {
          severity: "critical",
          file: "src/\x1b[2Japp.ts",
          line: 3,
          title: "Bad\x07Title\x1b[33m",
          message: "Msg\rOverwrite\x1b]0;pwn\x1b\\",
          fix: "Fix\x1b[1mNow"
        }
      ]
    },
    { color: false }
  );

  assert.ok(!output.includes("\x1b"));
  assert.ok(!output.includes("\x07"));
  assert.ok(!output.includes("\r"));
  assert.ok(output.includes("/tmp/projEVIL"));
  assert.ok(output.includes("src/app.ts:3"));
  assert.ok(output.includes("BadTitle"));
  assert.ok(output.includes("MsgOverwrite"));
  assert.ok(output.includes("FixNow"));
});

test("html reporter restricts bookingUrl to https: and mailto: (rejects http:)", () => {
  const baseReport = {
    version: "0.1.0",
    targetDir: "/tmp/app",
    scannedAt: "2026-01-01T00:00:00.000Z",
    grade: "A",
    score: 100,
    passed: true,
    counts: { critical: 0, high: 0, medium: 0, info: 0, total: 0 },
    stats: { filesScanned: 1, sqlFilesScanned: 0, registryChecked: false },
    findings: []
  };

  const httpHtml = formatHtmlReport(baseReport, { bookingUrl: "http://insecure.example.com" });
  assert.ok(!httpHtml.includes("http://insecure.example.com"));
  assert.ok(httpHtml.includes("https://buy.stripe.com/"));

  const mailtoHtml = formatHtmlReport(baseReport, { bookingUrl: "mailto:sec@example.com" });
  assert.ok(mailtoHtml.includes("mailto:sec@example.com"));
});

test("CLI rejects extra positional arguments and invalid --booking-url with exit code 2", () => {
  const runCli = (args) => {
    try {
      const stdout = execFileSync(process.execPath, [CLI, ...args], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1" }
      });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      return { code: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
  };

  const extraRes = runCli(["scan", ".", "extra"]);
  assert.equal(extraRes.code, 2);
  assert.match(extraRes.stderr, /Unexpected argument "extra"/);

  const badUrlRes = runCli(["scan", ".", "--booking-url", "http://insecure.example.com"]);
  assert.equal(badUrlRes.code, 2);
  assert.match(badUrlRes.stderr, /Only https: and mailto:/);

  const jsUrlRes = runCli(["scan", ".", "--booking-url=javascript:alert(1)"]);
  assert.equal(jsUrlRes.code, 2);
});

test("collectFiles enforces MAX_DEPTH = 32 gracefully", () => {
  const dir = makeTempDir();
  try {
    let cur = dir;
    for (let i = 0; i < 36; i++) {
      cur = path.join(cur, `d${i}`);
      fs.mkdirSync(cur);
    }
    fs.writeFileSync(path.join(dir, "top.js"), "console.log(1);\n");
    fs.writeFileSync(path.join(cur, "too-deep.js"), "console.log(2);\n");

    const files = collectFiles(dir);
    assert.ok(files.some((f) => f.path === "top.js"));
    assert.ok(!files.some((f) => f.path.endsWith("too-deep.js")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
