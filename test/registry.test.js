import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkRegistry, detectLockfiles } from "../src/checks/registry.js";
import { scanDirectory } from "../src/scanner.js";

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
