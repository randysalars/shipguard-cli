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
