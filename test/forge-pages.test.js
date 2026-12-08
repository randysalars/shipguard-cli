import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..", "web");
const ORIGIN = "https://shipguard-audit.randy-232.workers.dev";
const APPS = ["seatguard", "pageguard", "checkguard", "approvalguard"];

test("web/forge-og-card.svg exists with accessible title and desc", () => {
  const svgPath = path.join(WEB_DIR, "forge-og-card.svg");
  assert.ok(fs.existsSync(svgPath), "Missing web/forge-og-card.svg");
  const svg = fs.readFileSync(svgPath, "utf8");
  assert.ok(svg.includes('width="1200" height="630"'));
  assert.ok(svg.includes("<title"));
  assert.ok(svg.includes("<desc"));
  assert.ok(!/<script\b/i.test(svg));
});

test("all 12 Forge Guard public pages have canonical URLs, OG metadata, WCAG landmarks, and required compliance disclosures", () => {
  for (const app of APPS) {
    for (const suffix of ["", "-privacy", "-terms"]) {
      const slug = `${app}${suffix}`;
      const htmlPath = path.join(WEB_DIR, `${slug}.html`);
      assert.ok(fs.existsSync(htmlPath), `Missing web/${slug}.html`);
      const html = fs.readFileSync(htmlPath, "utf8");

      assert.ok(html.includes('<html lang="en">'), `${slug} missing lang="en"`);
      assert.ok(
        html.includes(`<link rel="canonical" href="${ORIGIN}/${slug}" />`),
        `${slug} missing exact canonical URL`
      );
      assert.ok(html.includes('<meta name="description"'), `${slug} missing meta description`);
      assert.ok(html.includes('property="og:title"'), `${slug} missing og:title`);
      assert.ok(html.includes('property="og:description"'), `${slug} missing og:description`);
      assert.ok(
        html.includes(`property="og:url" content="${ORIGIN}/${slug}"`),
        `${slug} missing exact og:url`
      );
      assert.ok(
        html.includes(`property="og:image" content="${ORIGIN}/forge-og-card.svg"`),
        `${slug} missing og:image`
      );
      assert.ok(html.includes('class="skip-link"'), `${slug} missing skip-link`);
      assert.ok(html.includes("<main"), `${slug} missing <main> landmark`);
      assert.ok(html.includes("<footer"), `${slug} missing <footer> landmark`);
      assert.ok(html.includes("randy@salars.net"), `${slug} missing support contact email`);
      assert.ok(!/https?:\/\/[^"']*cdn/i.test(html), `${slug} must not reference external CDNs`);

      if (suffix === "-privacy") {
        assert.ok(
          /Zero-Retention LLM Subprocessor/i.test(html),
          `${slug} missing zero-retention LLM subprocessor policy`
        );
        assert.ok(
          /zero external/i.test(html),
          `${slug} missing zero external egress disclosure`
        );
      }

      if (suffix === "-terms") {
        assert.ok(
          /Merchant of Record/i.test(html),
          `${slug} missing Atlassian Marketplace Merchant of Record disclosure`
        );
        assert.ok(
          /New Mexico Gross Receipts Tax/i.test(html),
          `${slug} missing tax/NM GRT disclosure`
        );
        assert.ok(
          /24 hours for SEV-1/i.test(html) && /72 hours/i.test(html),
          `${slug} missing 24h SEV-1 / 72h dispute SLA disclosure`
        );
      }
    }
  }
});

test("branded 404.html, robots.txt, sitemap.xml, wrangler.jsonc, and index.html metadata are complete", () => {
  const notFound = fs.readFileSync(path.join(WEB_DIR, "404.html"), "utf8");
  assert.ok(notFound.includes('<html lang="en">'));
  assert.ok(notFound.includes('class="skip-link"'));
  assert.ok(notFound.includes("<main"));
  assert.ok(notFound.includes("<footer"));
  assert.ok(notFound.includes("HTTP 404"));
  for (const app of APPS) {
    assert.ok(notFound.includes(`href="/${app}"`), `404.html missing link to /${app}`);
  }

  const robots = fs.readFileSync(path.join(WEB_DIR, "robots.txt"), "utf8");
  assert.ok(robots.includes(`Sitemap: ${ORIGIN}/sitemap.xml`));

  const favicon = fs.readFileSync(path.join(WEB_DIR, "favicon.ico"));
  assert.ok(favicon.length > 22 && favicon.readUInt16LE(2) === 1, "web/favicon.ico must be a valid ICO");

  const sitemap = fs.readFileSync(path.join(WEB_DIR, "sitemap.xml"), "utf8");
  assert.ok(sitemap.includes(`<loc>${ORIGIN}/</loc>`));
  for (const app of APPS) {
    for (const suffix of ["", "-privacy", "-terms"]) {
      assert.ok(
        sitemap.includes(`<loc>${ORIGIN}/${app}${suffix}</loc>`),
        `sitemap.xml missing ${app}${suffix}`
      );
    }
  }

  const wrangler = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "..", "wrangler.jsonc"), "utf8")
  );
  assert.equal(wrangler.assets?.not_found_handling, "404-page");
  assert.equal(wrangler.observability?.enabled, true);

  const indexHtml = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  assert.ok(indexHtml.includes(`<link rel="canonical" href="${ORIGIN}/" />`));
  assert.ok(indexHtml.includes('property="og:title"'));
  assert.ok(indexHtml.includes(`property="og:image" content="${ORIGIN}/forge-og-card.svg"`));
  assert.ok(indexHtml.includes('class="skip-link"'));
  assert.ok(indexHtml.includes('<main id="main-content"'));
  assert.ok(indexHtml.includes('<footer class="trust-footer'));
  for (const app of APPS) {
    assert.ok(indexHtml.includes(`href="/${app}"`), `index.html footer missing /${app}`);
  }
});
