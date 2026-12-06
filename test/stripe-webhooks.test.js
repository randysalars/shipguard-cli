import test from "node:test";
import assert from "node:assert/strict";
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
