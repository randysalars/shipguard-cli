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
