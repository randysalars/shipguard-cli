# shipguard-cli

Offline-first, zero-dependency security and production readiness auditor for Next.js, Supabase, and Stripe codebases.

- **Live Zero-Upload Browser Tool:** https://shipguard-audit.randy-232.workers.dev (served on Cloudflare with `CSP: connect-src 'none'` so your browser blocks all network uploads)
- **Run Immediately via GitHub:** `npx git+https://github.com/randysalars/shipguard-cli.git scan .`

## Privacy & Offline Guarantees

- **100% Offline by Default:** `shipguard scan` makes **zero network requests** unless you explicitly pass `--check-registry`. Your code, `.env` files, and SQL migrations never leave your machine.
- **Zero Runtime Dependencies:** Pure Node.js ESM (`>=20`). Runs instantly via `npx` with no `node_modules` bloat.
- **Zero-Upload Browser Tool:** [`web/index.html`](web/index.html) runs SQL RLS and secret checks 100% client-side in your browser with zero external CDN scripts and zero network uploads.

## Installation & Quick Start

Run directly via GitHub (works immediately with Node `>=20`):

```bash
npx git+https://github.com/randysalars/shipguard-cli.git scan .
```

Or once published to npm:

```bash
npx shipguard-cli scan .
```

Or install globally:

```bash
npm install -g shipguard-cli
shipguard scan .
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

## Deploy Free Zero-Upload Browser Tool to Cloudflare Pages (`web/`)

`web/` is a zero-build static site (`web/index.html` + `web/_headers`) that runs SQL RLS and secret checks 100% client-side.

### Option 1: Deploy with Wrangler CLI

```bash
npx wrangler pages deploy web --project-name shipguard-web
```

### Option 2: Deploy via Cloudflare Dashboard (Git)

1. Connect this repository in **Workers & Pages -> Create -> Pages -> Connect to Git**.
2. Set **Framework preset** to `None`.
3. Leave **Build command** empty.
4. Set **Build output directory** to `web`.
5. Before deploying commercially, update `BOOKING_URL` at the top of the `<script>` block in [`web/index.html`](web/index.html) to your Stripe Payment Link or Contra profile URL.

### Browser-Enforced `connect-src 'none'` Guarantee

Cloudflare Pages automatically serves [`web/_headers`](web/_headers) with:

- `Content-Security-Policy: default-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`

Because `connect-src 'none'` and `form-action 'none'` are enforced by the browser engine itself, the page cannot send `fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, or form POST requests anywhere on the network. Markdown exports (`shipguard-scorecard.md`) and PDF prints happen strictly offline in browser memory.

## License

MIT
