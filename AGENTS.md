# AGENTS.md — shipguard-cli

## Architecture & Constraints
- **Runtime**: Node.js `>=20` using native ESM (`"type": "module"`).
- **Zero External Dependencies**: Do not add runtime or dev npm dependencies. Keep `npx` and offline runs instant with standard Node.js built-ins (`node:fs`, `node:path`, `node:test`, `node:assert/strict`).
- **Offline by Default**: Never make network requests during `scan` unless `--check-registry` is explicitly passed.
- **Zero Literal Secret Strings**: Never commit literal secret patterns (e.g. `sk_live_...`, `AKIA...`, real JWTs) in source, `web/index.html`, or tests. Always assemble synthetic secret patterns and test fixtures dynamically via string concatenation.

## Key Modules
- `bin/shipguard.js` — CLI entrypoint (`scan`, `--format`, `--out`, `--check-registry`, `--booking-url`, `--no-fail`, `--help`, `--version`).
- `src/scanner.js` — Safe directory walker, check orchestrator, scoring (0-100) and grading (A-F).
- `src/checks/key-exposure.js` — Secret detection & client-exposed env var rules with placeholder filtering.
- `src/checks/sql-rls.js` — Chronological multi-migration SQL state analyzer for RLS, permissive write policies, and `SECURITY DEFINER` `search_path`.
- `src/checks/stripe-webhooks.js` — Medium-severity Stripe webhook signature & raw-body checks.
- `src/checks/jsx-static.js` — Static JSX/TSX/HTML `<img>` `alt` and `width`/`height` checks.
- `src/checks/registry.js` — Opt-in (`--check-registry`) npm registry & lockfile verification.
- `src/reporters/{terminal,json,html}.js` — Terminal ANSI, CI JSON, and self-contained HTML scorecard reporters.
- `web/index.html` — Zero-upload, 100% client-side browser tool for Cloudflare Pages.

## Verification
Run:
```bash
npm test
node bin/shipguard.js scan . --format terminal
```
