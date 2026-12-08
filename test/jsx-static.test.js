import test from "node:test";
import assert from "node:assert/strict";
import { scanJsxStaticInFile } from "../src/checks/jsx-static.js";

test("flags <img> missing alt and missing width/height", () => {
  const tsx = `
    export function Hero() {
      return (
        <div>
          <img src="/hero.png" className="w-full" />
          <img src="/badge.png" alt="Badge" width={40} />
        </div>
      );
    }
  `;
  const findings = scanJsxStaticInFile("components/Hero.tsx", tsx);
  assert.equal(findings.length, 3);
  assert.equal(findings.filter((f) => f.ruleId === "jsx/img-missing-alt").length, 1);
  assert.equal(findings.filter((f) => f.ruleId === "jsx/img-missing-dimensions").length, 2);
});

test("handles multi-line JSX <img> with arrow functions inside {} and valid alt=''", () => {
  const tsx = `
    export function Avatar({ url }: { url: string }) {
      return (
        <img
          src={url}
          alt=""
          width={64}
          height={64}
          onError={(e) => {
            e.currentTarget.style.display = "none";
          }}
        />
      );
    }
  `;
  const findings = scanJsxStaticInFile("components/Avatar.tsx", tsx);
  assert.equal(findings.length, 0);
});

test("skips {...props} spread and ignores <script> strings in HTML", () => {
  const jsx = `<img {...imgProps} />`;
  assert.equal(scanJsxStaticInFile("components/Wrap.jsx", jsx).length, 0);

  const html = `
    <!DOCTYPE html>
    <html>
      <body>
        <img src="/ok.png" alt="Logo" width="120" height="40" />
        <script>const s = '<img src="/fake.png">';</script>
      </body>
    </html>
  `;
  assert.equal(scanJsxStaticInFile("index.html", html).length, 0);
});

test("handles repeated unclosed <img and unclosed HTML comments/scripts in linear time", () => {
  const repeatedUnclosedImg = "<img src='/a.png' ".repeat(3000);
  const start1 = performance.now();
  const res1 = scanJsxStaticInFile("components/Broken.tsx", repeatedUnclosedImg);
  const elapsed1 = performance.now() - start1;

  assert.equal(res1.length, 0);
  assert.ok(elapsed1 < 200, `Expected linear runtime on unclosed <img>, took ${elapsed1}ms`);

  const adversarialHtml = `${"<!-- ".repeat(2000)}\n<script>${"<img src='/x'>".repeat(500)}</script>\n<img src="/a.png" />`;
  const start2 = performance.now();
  const res2 = scanJsxStaticInFile("index.html", adversarialHtml);
  const elapsed2 = performance.now() - start2;

  assert.ok(elapsed2 < 200, `Expected linear runtime on HTML masking, took ${elapsed2}ms`);
  // Unclosed comment at top masks until EOF; check closed comment + script block preserves line numbers
  const htmlLines = [
    "<!-- multi",
    "line comment -->",
    "<script>",
    '  const x = "<img src=a>";',
    "</script>",
    '<img src="/real.png" />'
  ].join("\n");
  const res3 = scanJsxStaticInFile("page.html", htmlLines);
  assert.equal(res3.length, 2);
  assert.equal(res3[0].line, 6);
});
