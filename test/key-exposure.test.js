import test from "node:test";
import assert from "node:assert/strict";
import { scanSecretsInFile } from "../src/checks/key-exposure.js";

function makeJwt(payloadObj) {
  const b64url = (obj) =>
    Buffer.from(JSON.stringify(obj))
      .toString("base64")
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payloadObj)}.sig000000000000`;
}

test("detects hardcoded secrets while masking raw values", () => {
  const fakeStripeLive = ["sk", "live", "1".repeat(24)].join("_");
  const fakeAwsKey = ["AK", "IA", "9999ABCD8888EFGH"].join("");
  const fakePemHeader = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
  const fakeServiceJwt = makeJwt({ role: "service_role", iss: "supabase" });

  const content = [
    `const s1 = "${fakeStripeLive}";`,
    `const a1 = "${fakeAwsKey}";`,
    fakePemHeader,
    `SUPABASE_SERVICE_ROLE_KEY=${fakeServiceJwt}`,
    `STRIPE_SECRET_KEY=${["sk", "live", "abc1234567890xyz99"].join("_")}`
  ].join("\n");

  const findings = scanSecretsInFile("src/config.ts", content);
  const ruleIds = findings.map((f) => f.ruleId);

  assert.ok(ruleIds.includes("secret/stripe-live-key"));
  assert.ok(ruleIds.includes("secret/aws-access-key"));
  assert.ok(ruleIds.includes("secret/private-key"));
  assert.ok(ruleIds.includes("secret/supabase-service-role-jwt"));
  assert.ok(findings.every((f) => f.severity === "critical"));
  // Ensure raw secret never leaks into message
  assert.ok(findings.every((f) => !f.message.includes(fakeStripeLive)));
  assert.ok(findings.every((f) => !f.message.includes(fakeServiceJwt)));
});

test("allows anon Supabase JWT and skips .env.example placeholders", () => {
  const anonJwt = makeJwt({ role: "anon", iss: "supabase" });
  const envExample = [
    "NEXT_PUBLIC_SUPABASE_URL=https://demo.supabase.co",
    `NEXT_PUBLIC_SUPABASE_ANON_KEY=${anonJwt}`,
    "SUPABASE_SERVICE_ROLE_KEY=your_key_here",
    "STRIPE_SECRET_KEY=changeme",
    "AWS_SECRET_ACCESS_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  ].join("\n");

  const findings = scanSecretsInFile(".env.example", envExample);
  assert.equal(findings.length, 0);
});

test("flags dangerous client-exposed env variables and allows safe public vars", () => {
  const envLocal = [
    "NEXT_PUBLIC_SUPABASE_ANON_KEY=public_anon_key_value",
    "VITE_STRIPE_PUBLISHABLE_KEY=pk_test_12345",
    "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY=some_value_123",
    "VITE_STRIPE_WEBHOOK_SECRET=some_secret_123",
    "EXPO_PUBLIC_DATABASE_URL=postgres://user:pass@example.com/db"
  ].join("\n");

  const findings = scanSecretsInFile(".env.local", envLocal);
  assert.equal(findings.length, 3);
  assert.ok(findings.every((f) => f.ruleId === "secret/client-exposed-env"));
  assert.ok(findings.every((f) => f.severity === "critical"));
});

test("detects commented-out real secrets while skipping commented env refs and assignments", () => {
  const fakeStripe = ["sk", "live", "9876543210abcdefghij"].join("_");
  const fakeWhsec = ["wh" + "sec", "1234567890abcdefghij12"].join("_");
  const fakeGho = ["gh" + "o", "A".repeat(32)].join("_");
  const fakeGhu = ["gh" + "u", "B".repeat(32)].join("_");
  const fakeGhs = ["gh" + "s", "C".repeat(32)].join("_");
  const fakeGhr = ["gh" + "r", "D".repeat(32)].join("_");
  const fakeJwt = makeJwt({ role: "service_role", iss: "supabase" });
  const commentedEnvRef = `// process.env.${["NEXT", "PUBLIC", "STRIPE", "SECRET"].join("_")}`;
  const commentedAssign = `// ${["SUPABASE", "SERVICE", "ROLE", "KEY"].join("_")}=abcdefghijklmnopqrstuv`;

  const content = [
    `// const oldKey = "${fakeStripe}";`,
    `# ${fakeWhsec}`,
    `* ${fakeGho}`,
    `// ${fakeGhu}`,
    `// ${fakeGhs}`,
    `// ${fakeGhr}`,
    `// ${fakeJwt}`,
    commentedEnvRef,
    commentedAssign
  ].join("\n");

  const findings = scanSecretsInFile("src/legacy.ts", content);
  const ruleIds = findings.map((f) => f.ruleId);

  assert.equal(findings.length, 7);
  assert.ok(ruleIds.includes("secret/stripe-live-key"));
  assert.ok(ruleIds.includes("secret/stripe-webhook-secret"));
  assert.equal(ruleIds.filter((r) => r === "secret/github-token").length, 4);
  assert.ok(ruleIds.includes("secret/supabase-service-role-jwt"));
  assert.ok(!ruleIds.includes("secret/client-exposed-env"));
  assert.ok(!ruleIds.includes("secret/supabase-service-role-key"));
});

test("maskSecret redacts short values completely and exposes only first 4 chars for >=20 chars", () => {
  const secret24 = ["sk", "live", "1234567890123456"].join("_"); // length 24 (>= 20)
  const tail = secret24.slice(-4);
  const findings = scanSecretsInFile("src/keys.ts", `const k = "${secret24}";`);
  assert.equal(findings.length, 1);
  assert.ok(findings[0].message.includes("sk_l***"));
  assert.ok(!findings[0].message.includes(tail));

  const shortAssign = "abcdefghijklmnop"; // length 16 (< 20)
  const assignFindings = scanSecretsInFile(
    ".env",
    `${["STRIPE", "SECRET", "KEY"].join("_")}=${shortAssign}`
  );
  assert.equal(assignFindings.length, 1);
  assert.ok(assignFindings[0].message.includes("***REDACTED***"));
  assert.ok(!assignFindings[0].message.includes(shortAssign.slice(0, 4)));
});

test("detects standalone remote PostgreSQL URLs, bracket env access, and destructuring", () => {
  const remoteUrl = ["postgresql:/", "/appuser:VeryStr0ngP@ss99@prod-db.example.com:5432/main"].join("");
  const localUrl = ["postgres:/", "/appuser:VeryStr0ngP@ss99@localhost:5432/dev"].join("");
  const dummyUrl = ["postgres:/", "/appuser:password@prod-db.example.com:5432/main"].join("");
  const v1 = ["NEXT", "PUBLIC", "STRIPE", "SECRET"].join("_");
  const v2 = ["VITE", "PRIVATE", "KEY"].join("_");
  const v3 = ["NEXT", "PUBLIC", "DATABASE", "URL"].join("_");
  const v4 = ["NEXT", "PUBLIC", "ANON", "KEY"].join("_");

  const content = [
    `const db = "${remoteUrl}";`,
    `const local = "${localUrl}";`,
    `const dummy = "${dummyUrl}";`,
    `const s1 = process.env["${v1}"];`,
    `const s2 = import.meta.env['${v2}'];`,
    `const { ${v3}, ${v4} } = process.env;`
  ].join("\n");

  const findings = scanSecretsInFile("src/client.ts", content);
  const dbFindings = findings.filter((f) => f.ruleId === "secret/database-url-credentials");
  const envFindings = findings.filter((f) => f.ruleId === "secret/client-exposed-env");

  assert.equal(dbFindings.length, 1);
  assert.match(dbFindings[0].message, /prod-db\.example\.com/);

  assert.equal(envFindings.length, 3);
  assert.deepEqual(
    envFindings.map((f) => f.title),
    [
      `Client-exposed sensitive env reference: ${v1}`,
      `Client-exposed sensitive env reference: ${v2}`,
      `Client-exposed sensitive env reference: ${v3}`
    ]
  );

  // Deduplicates DATABASE_URL=postgres://... on a single line
  const envLine = scanSecretsInFile(
    ".env",
    `${["DATABASE", "URL"].join("_")}=${["postgres:/", "/appuser:RealPass9988@db.remote.io:5432/prod"].join("")}`
  );
  assert.equal(envLine.filter((f) => f.ruleId === "secret/database-url-credentials").length, 1);
});

test("client-exposed env regex runs in linear time on adversarial long identifiers", () => {
  const longIdent = `process.env.${["NEXT", "PUBLIC", "A".repeat(30000)].join("_")}`;
  const start = performance.now();
  const findings = scanSecretsInFile("src/perf.ts", longIdent);
  const elapsedMs = performance.now() - start;

  assert.equal(findings.length, 0);
  assert.ok(elapsedMs < 200, `Expected linear runtime, took ${elapsedMs}ms`);
});
