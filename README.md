# shipguard-cli

Offline-first, zero-dependency security and production readiness auditor for Next.js, Supabase, and Stripe codebases.

- **Live Zero-Upload Browser Tool:** https://shipguard-audit.randy-232.workers.dev (served on Cloudflare Workers Static Assets with `CSP: connect-src 'none'` so your browser blocks all network uploads)
- **Run Immediately via GitHub (pinned tag):** `npx git+https://github.com/randysalars/shipguard-cli.git#v0.1.1 scan .`

## Privacy & Offline Guarantees

- **100% Offline by Default:** `shipguard scan` makes **zero network requests** unless you explicitly pass `--check-registry`. Your code, `.env` files, and SQL migrations never leave your machine.
- **Zero Runtime Dependencies:** Pure Node.js ESM (`>=20`). Runs instantly via `npx` with no `node_modules` bloat.
- **Zero-Upload Browser Tool:** [`web/index.html`](web/index.html) and [`web/app.js`](web/app.js) run SQL RLS and secret checks 100% client-side in your browser with zero external CDN scripts and zero network uploads.

## Installation & Quick Start

> **Note on npm package name:** The unscoped `shipguard-cli` name on npm is held by an unrelated third party. Do not run `npx shipguard-cli` or `npm install -g shipguard-cli`. Always run directly from the pinned GitHub repository tag or a local clone:

```bash
npx git+https://github.com/randysalars/shipguard-cli.git#v0.1.1 scan .
```

Or clone and install locally:

```bash
git clone https://github.com/randysalars/shipguard-cli.git
cd shipguard-cli
npm link
shipguard scan /path/to/your-app
```

## CLI Usage

```text
shipguard scan [targetDir] [options]
shipguard --help
shipguard --version
```

### Options

| Flag | Description |
| :--- | :--- |
| `--format <terminal\|json\|html>` | Output format (`terminal` by default) |
| `--out <file>` | Write output to a file instead of stdout |
| `--check-registry` | Opt-in check querying `registry.npmjs.org` for direct dependencies |
| `--booking-url <url>` | Customize the CTA link inside HTML scorecards |
| `--no-fail` | Exit `0` even when `critical` or `high` findings exist |

### Exit Codes

- `0` — No `critical` or `high` findings (or `--no-fail` passed).
- `1` — One or more `critical` or `high` findings detected (standard CI gate).
- `2` — Invalid CLI arguments or target directory error.

### Examples

```bash
# Terminal summary (offline)
shipguard scan ./my-app

# CI JSON output
shipguard scan ./my-app --format json --out shipguard.json

# Self-contained printable HTML executive scorecard
shipguard scan ./my-app --format html --out shipguard-report.html

# Opt-in npm registry slopsquatting & lockfile check
shipguard scan ./my-app --check-registry
```

## Checks Included

1. **Secrets & Client-Exposed Env Vars (`src/checks/key-exposure.js`)**
   - Detects hardcoded `SUPABASE_SERVICE_ROLE_KEY`, decoded `service_role` JWTs, `STRIPE_SECRET_KEY`, live Stripe keys, AWS keys, GitHub tokens, remote database URLs, and PEM private key headers.
   - Flags dangerous browser-exposed env variables (`NEXT_PUBLIC_`, `VITE_`, `EXPO_PUBLIC_`) containing `SECRET`, `SERVICE_ROLE`, `PRIVATE_KEY`, `WEBHOOK_SECRET`, or `DATABASE_URL`.
   - Ignores `.env.example` placeholder values (`your_key_here`, `changeme`, `xxx`).
2. **Chronological SQL Migration & RLS Analyzer (`src/checks/sql-rls.js`)**
   - Strips `--` and `/* ... */` comments, splits statements across `'...'` strings and `$$...$$` dollar-quoted blocks, sorts `.sql` migrations chronologically, and tracks the **final** schema state.
   - Flags non-temporary tables missing `ENABLE ROW LEVEL SECURITY` (or disabled later).
   - Flags permissive write policies (`INSERT`, `UPDATE`, `DELETE`, `ALL`) using `USING (true)` or `WITH CHECK (true)`, while treating `FOR SELECT USING (true)` on public tables as `info` rather than a failure.
   - Flags `SECURITY DEFINER` functions missing `SET search_path`.
3. **Stripe Webhook Verification (`src/checks/stripe-webhooks.js`)**
   - Inspects Stripe webhook handlers (including directly imported local helpers) for `constructEvent` usage and `req.json()`/`request.json()` calls before signature verification.
   - Emits `medium` warnings only so custom verification middleware never causes hard CI failures.
4. **Static JSX / TSX / HTML Checks (`src/checks/jsx-static.js`)**
   - Flags `<img>` tags missing `alt`, `width`, or `height` attributes without needing a headless browser.
5. **Opt-In Dependency & Lockfile Check (`src/checks/registry.js`)**
   - Runs **only** with `--check-registry`.
   - Queries `https://registry.npmjs.org/<pkg>` (concurrency-limited, 5s timeout) to flag `404` missing/slopsquat candidates and brand-new packages (`< 14` days old with `<= 2` versions), and detects `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, and `bun.lock`.

## Deploy Free Zero-Upload Browser Tool to Cloudflare Workers Static Assets (`web/`)

`web/` is a zero-build static site (`web/index.html`, `web/app.js`, and `web/_headers`) configured via [`wrangler.jsonc`](wrangler.jsonc) that runs SQL RLS and secret checks 100% client-side.

### Option 1: Deploy with Wrangler CLI

```bash
npx wrangler deploy
```

### Option 2: Deploy via Cloudflare Dashboard (Git)

1. Connect this repository in **Workers & Pages -> Create -> Workers -> Import a repository**.
2. Keep **Build command** empty so Cloudflare reads [`wrangler.jsonc`](wrangler.jsonc) (`"directory": "./web"`, `"not_found_handling": "404-page"`).
3. Before deploying commercially, update `BOOKING_URL` / `BOOKING_URLS` at the top of [`web/app.js`](web/app.js) and the package links in [`web/index.html`](web/index.html) to your Stripe Payment Links.

### Browser-Enforced `connect-src 'none'` Guarantee

Cloudflare Workers Static Assets serves [`web/_headers`](web/_headers) with:

- `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`

Because `connect-src 'none'` and `form-action 'none'` are enforced by the browser engine itself, the page cannot send `fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, or form POST requests anywhere on the network. Markdown exports (`shipguard-scorecard.md`) and PDF prints happen strictly offline in browser memory.

## Remediation & Sprint Guide

See [`docs/hardening-sprint-guide.md`](docs/hardening-sprint-guide.md) for module-by-module remediation steps and fixed-scope PR hardening sprint boundaries.

## License

MIT
