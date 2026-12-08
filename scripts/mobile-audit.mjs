#!/usr/bin/env node
/**
 * Automated Playwright Mobile Critical-Journey & WCAG Audit for ShipGuard & Forge Guard Public Site.
 *
 * Usage:
 *   node scripts/mobile-audit.mjs                                           (offline local web/ server)
 *   node scripts/mobile-audit.mjs --url https://shipguard-audit.randy-232.workers.dev
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..", "web");

function buildPlaywrightCandidates() {
  const candidates = [process.env.PLAYWRIGHT_PATH, "playwright"].filter(Boolean);
  if (process.env.HOME) {
    const misePlaywrightDir = path.join(
      process.env.HOME,
      ".local",
      "share",
      "mise",
      "installs",
      "playwright"
    );
    if (fs.existsSync(misePlaywrightDir)) {
      try {
        const versions = fs.readdirSync(misePlaywrightDir).sort().reverse();
        for (const ver of versions) {
          const entry = path.join(misePlaywrightDir, ver, "node_modules", "playwright", "index.mjs");
          if (fs.existsSync(entry)) candidates.push(entry);
        }
      } catch {
        // ignore unreadable mise directory
      }
    }
  }
  return candidates;
}

const PUBLIC_ROUTES = [
  "/",
  "/privacy",
  "/terms",
  "/seatguard",
  "/seatguard-privacy",
  "/seatguard-terms",
  "/pageguard",
  "/pageguard-privacy",
  "/pageguard-terms",
  "/checkguard",
  "/checkguard-privacy",
  "/checkguard-terms",
  "/approvalguard",
  "/approvalguard-privacy",
  "/approvalguard-terms"
];

const VIEWPORTS = [
  { name: "mobile_390x844", width: 390, height: 844 },
  { name: "mobile_360x800", width: 360, height: 800 }
];

async function loadChromium() {
  for (const spec of buildPlaywrightCandidates()) {
    try {
      const mod = await import(spec);
      if (mod?.chromium) return mod.chromium;
    } catch {
      // try next candidate
    }
  }
  throw new Error("Playwright chromium module not found.");
}

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return null;
}

function startLocalStaticServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const clean = pathname === "/" ? "/index.html" : pathname;
    const candidates = [
      path.join(WEB_DIR, clean),
      path.join(WEB_DIR, `${clean}.html`)
    ];
    for (const filePath of candidates) {
      const resolved = path.resolve(filePath);
      if (
        !resolved.startsWith(WEB_DIR + path.sep) ||
        !fs.existsSync(resolved) ||
        fs.lstatSync(resolved).isSymbolicLink() ||
        fs.statSync(resolved).isDirectory()
      ) {
        continue;
      }
      const ext = path.extname(resolved).toLowerCase();
      const mimeTypes = {
        ".html": "text/html; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".ico": "image/x-icon",
        ".png": "image/png",
        ".svg": "image/svg+xml",
        ".xml": "application/xml"
      };
      const mime = mimeTypes[ext] || "text/plain; charset=utf-8";
      res.writeHead(200, { "Content-Type": mime });
      res.end(fs.readFileSync(resolved));
      return;
    }
    const notFoundPath = path.join(WEB_DIR, "404.html");
    res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.existsSync(notFoundPath) ? fs.readFileSync(notFoundPath) : "Not Found");
  });

  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function runAudit() {
  const liveUrl = parseArg("--url");
  const screenshotDir = parseArg("--screenshots");
  let localServer = null;
  const baseUrl = liveUrl ? liveUrl.replace(/\/$/, "") : (localServer = await startLocalStaticServer()).baseUrl;

  const chromium = await loadChromium();
  const launchArgs = ["--disable-gpu"];
  if (process.env.CI === "true" || process.env.PLAYWRIGHT_NO_SANDBOX === "1") {
    launchArgs.unshift("--no-sandbox");
  }
  const launchOpts = { headless: true, args: launchArgs };
  if (fs.existsSync("/usr/bin/chromium")) {
    launchOpts.executablePath = "/usr/bin/chromium";
  }

  const browser = await chromium.launch(launchOpts);
  const failures = [];
  const report = { ok: true, target: baseUrl, viewports: {}, failures };

  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      const vpReport = { routes: {}, status404: null, sampleAuditPassed: false };

      for (const route of PUBLIC_ROUTES) {
        const consoleErrors = [];
        const pageErrors = [];
        const onConsole = (m) => {
          if (m.type() === "error") consoleErrors.push(m.text());
        };
        const onPageErr = (e) => pageErrors.push(String(e));
        page.on("console", onConsole);
        page.on("pageerror", onPageErr);

        const t0 = Date.now();
        const response = await page.goto(`${baseUrl}${route}`, { waitUntil: "domcontentloaded", timeout: 15000 });
        const loadMs = Date.now() - t0;
        const status = response ? response.status() : 0;

        const metrics = await page.evaluate(() => ({
          lang: document.documentElement.getAttribute("lang") || "",
          overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          h1Count: document.querySelectorAll("h1").length,
          hasSkipLink: Boolean(document.querySelector(".skip-link")),
          hasMain: Boolean(document.querySelector("main")),
          hasFooter: Boolean(document.querySelector("footer")),
          canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") || ""
        }));

        page.off("console", onConsole);
        page.off("pageerror", onPageErr);

        vpReport.routes[route] = {
          status,
          loadMs,
          ...metrics,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length
        };

        if (status !== 200) failures.push(`${vp.name} ${route}: HTTP ${status}`);
        if (metrics.overflowPx > 0) failures.push(`${vp.name} ${route}: overflow ${metrics.overflowPx}px`);
        if (metrics.h1Count !== 1) failures.push(`${vp.name} ${route}: h1Count=${metrics.h1Count}`);
        if (!metrics.hasSkipLink || !metrics.hasMain || !metrics.hasFooter) {
          failures.push(`${vp.name} ${route}: missing WCAG landmark`);
        }
        if (consoleErrors.length > 0 || pageErrors.length > 0) {
          failures.push(`${vp.name} ${route}: errors=${consoleErrors.length + pageErrors.length}`);
        }
        if (loadMs > 3000) failures.push(`${vp.name} ${route}: slow load ${loadMs}ms`);

        // Interactive critical journey on /
        if (route === "/") {
          await page.click("#sample-btn");
          await page.waitForSelector("#results:not(.results-hidden)", { timeout: 5000 });
          const gradeText = (await page.textContent("#grade-badge"))?.trim() || "";
          vpReport.sampleAuditPassed = Boolean(gradeText.length >= 1);
          if (!vpReport.sampleAuditPassed) failures.push(`${vp.name} /: sample audit did not render grade`);
          if (screenshotDir && vp.name === "mobile_360x800") {
            await page.screenshot({ path: path.join(screenshotDir, "shipguard-home-mobile.png"), fullPage: false });
          }
        }
      }

      // Branded 404 check
      const res404 = await page.goto(`${baseUrl}/does-not-exist-audit-check`, { waitUntil: "domcontentloaded" });
      vpReport.status404 = res404 ? res404.status() : 0;
      const body404 = await page.evaluate(() => ({
        text: document.body.innerText || "",
        overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        hasHomeLink: Boolean(document.querySelector('a[href="/"]'))
      }));
      if (vpReport.status404 !== 404 || !body404.text.includes("404") || !body404.hasHomeLink || body404.overflowPx > 0) {
        failures.push(`${vp.name} /does-not-exist: branded 404 check failed (status=${vpReport.status404})`);
      }
      if (screenshotDir && vp.name === "mobile_360x800") {
        await page.screenshot({ path: path.join(screenshotDir, "shipguard-404-mobile.png"), fullPage: false });
      }

      report.viewports[vp.name] = vpReport;
      await context.close();
    }

    if (screenshotDir) {
      const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const dPage = await desktopCtx.newPage();
      await dPage.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await dPage.screenshot({ path: path.join(screenshotDir, "shipguard-home-desktop.png"), fullPage: false });
      await dPage.goto(`${baseUrl}/does-not-exist-audit-check`, { waitUntil: "domcontentloaded" });
      await dPage.screenshot({ path: path.join(screenshotDir, "shipguard-404-desktop.png"), fullPage: false });
      await desktopCtx.close();
    }
  } finally {
    await browser.close();
    if (localServer) localServer.server.close();
  }

  report.ok = failures.length === 0;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

runAudit().catch((err) => {
  console.error(err);
  process.exit(1);
});
