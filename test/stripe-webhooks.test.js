import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkStripeWebhooks } from "../src/checks/stripe-webhooks.js";

test("raw request.text() + constructEvent passes cleanly", () => {
  const findings = checkStripeWebhooks([
    {
      path: "app/api/webhooks/stripe/route.ts",
      content: `
        import Stripe from "stripe";
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
        export async function POST(request: Request) {
          const rawBody = await request.text();
          const sig = request.headers.get("stripe-signature")!;
          const event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET!);
          return new Response("ok");
        }
      `
    }
  ]);

  assert.equal(findings.length, 0);
});

test("constructEvent inside directly imported local helper passes cleanly", () => {
  const findings = checkStripeWebhooks([
    {
      path: "app/api/stripe/webhook/route.ts",
      content: `
        import { verifyStripeEvent } from "./verify";
        export async function POST(request: Request) {
          const rawBody = await request.text();
          const event = verifyStripeEvent(rawBody, request.headers.get("stripe-signature"));
          return Response.json({ received: true, id: event.id });
        }
      `
    },
    {
      path: "app/api/stripe/webhook/verify.ts",
      content: `
        import Stripe from "stripe";
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
        export function verifyStripeEvent(body: string, sig: string | null) {
          return stripe.webhooks.constructEvent(body, sig!, process.env.STRIPE_WEBHOOK_SECRET!);
        }
      `
    }
  ]);

  assert.equal(findings.length, 0);
});

test("request.json() without constructEvent emits medium warning (never critical/high)", () => {
  const findings = checkStripeWebhooks([
    {
      path: "app/api/webhooks/stripe/route.ts",
      content: `
        import Stripe from "stripe";
        export async function POST(request: Request) {
          const payload = await request.json();
          return Response.json({ ok: true, id: payload.id });
        }
      `
    }
  ]);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "medium");
  assert.equal(findings[0].ruleId, "stripe/webhook-json-before-verify");
});

test("missing constructEvent without json() emits medium warning", () => {
  const findings = checkStripeWebhooks([
    {
      path: "pages/api/stripe-webhook.ts",
      content: `
        import Stripe from "stripe";
        export default async function handler(req: any, res: any) {
          const sig = req.headers["stripe-signature"];
          res.status(200).json({ ok: Boolean(sig) });
        }
      `
    }
  ]);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "medium");
  assert.equal(findings[0].ruleId, "stripe/webhook-missing-construct-event");
});

test("rejects symlinked helper files in resolveHelperContent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipguard-stripe-sym-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "shipguard-stripe-out-"));
  try {
    const webhookDir = path.join(dir, "app", "api", "webhook");
    fs.mkdirSync(webhookDir, { recursive: true });

    const outsideVerify = path.join(outside, "verify.ts");
    fs.writeFileSync(
      outsideVerify,
      `
        import Stripe from "stripe";
        export function verify(b: string, s: string) {
          return new Stripe("k").webhooks.constructEvent(b, s, "w");
        }
      `
    );

    const symlinkVerify = path.join(webhookDir, "verify.ts");
    fs.symlinkSync(outsideVerify, symlinkVerify);

    const routeContent = `
      import Stripe from "stripe";
      import { verify } from "./verify";
      export async function POST(request: Request) {
        const raw = await request.text();
        return Response.json({ ok: Boolean(verify(raw, "")) });
      }
    `;

    const findings = checkStripeWebhooks(
      [{ path: "app/api/webhook/route.ts", content: routeContent }],
      dir
    );
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, "stripe/webhook-missing-construct-event");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("commented-out local import does not suppress missing constructEvent warning and runs linearly", () => {
  const findings = checkStripeWebhooks([
    {
      path: "app/api/stripe/webhook/route.ts",
      content: `
        // import { verifyStripeEvent } from "./verify";
        /* import { verifyStripeEvent } from "./verify"; */
        import Stripe from "stripe";
        export async function POST(request: Request) {
          const rawBody = await request.text();
          return Response.json({ len: rawBody.length });
        }
      `
    },
    {
      path: "app/api/stripe/webhook/verify.ts",
      content: `
        import Stripe from "stripe";
        export function verifyStripeEvent(body: string, sig: string) {
          return new Stripe("k").webhooks.constructEvent(body, sig, "w");
        }
      `
    }
  ]);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, "stripe/webhook-missing-construct-event");

  // ReDoS linear timing check
  const adversarial = `import Stripe from "stripe";\nexport async function POST(request: Request) {\n  const raw = await request.text();\n${"import x ".repeat(2000)}\n}`;
  const start = performance.now();
  checkStripeWebhooks([{ path: "app/api/webhook/route.ts", content: adversarial }]);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 200, `Expected linear runtime, took ${elapsedMs}ms`);
});
