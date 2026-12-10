# Hardening Sprint and Remediation Guide (`shipguard-cli`)

This guide maps `shipguard scan` findings to practical remediation steps and optional fixed-scope Pull Request hardening sprints.

## 1. Check Modules and Exit Codes

`shipguard scan` runs offline by default (`zero network calls` unless `--check-registry` is passed) and exits `0` cleanly, `1` when `critical` or `high` findings exist (unless `--no-fail` is set), or `2` on invalid flags or target paths.

| Check Module | Target Surface | Typical Remediation |
|---|---|---|
| `src/checks/key-exposure.js` | Hardcoded keys, JWTs, `NEXT_PUBLIC_` / `VITE_` / `EXPO_PUBLIC_` secrets | Rotate exposed credentials, move server keys out of client bundles, keep `.env.example` placeholders cleanly sanitized. |
| `src/checks/sql-rls.js` | Chronological `.sql` migrations missing RLS, permissive writes, unsafe `SECURITY DEFINER` | Add `ENABLE ROW LEVEL SECURITY`, scope `INSERT`/`UPDATE`/`DELETE` `USING` and `WITH CHECK` clauses, and lock `SET search_path = ''` or `SET search_path = public` (never include `pg_temp` or `$user`). |
| `src/checks/stripe-webhooks.js` | Stripe webhook handlers parsing JSON before `constructEvent` | Read raw request bytes (`await req.text()`), verify signatures with `stripe.webhooks.constructEvent`, and keep handler writes idempotent. |
| `src/checks/jsx-static.js` | JSX/TSX/HTML `<img>` tags missing `alt`, `width`, or `height` | Add descriptive `alt` text (`alt=""` for decorative art) and explicit dimensions to reduce CLS regressions. |
| `src/checks/registry.js` | Opt-in `--check-registry` lockfile & npm metadata audit | Replace `404` or brand-new (`< 14` days) package names and commit a deterministic lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, or `bun.lock`). |

## 2. Fixed-Scope PR Hardening Sprint Boundaries

When shipping fixes cleanly as a standalone Pull Request sprint (`$399` Starter Sprint or `$1,500` Full Multi-Surface Sprint):

1. **Zero production credentials:** Work strictly on a GitHub repository branch or fork using synthetic test fixtures.
2. **Scoped verification:** Pair every patch with failing-then-passing regression assertions and an offline `shipguard scan --format html` before/after scorecard.
3. **Clear billing rules:** Bill fixed service engagements upfront or 50/50 milestone-based via Stripe Payment Links or Contra, never Polar.sh.
4. **Exclusion boundary:** Full UI redesigns, database migrations on live production clusters, and ongoing 24/7 support retainers fall outside a single hardening sprint.
