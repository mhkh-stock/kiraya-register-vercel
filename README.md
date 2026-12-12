# Kiraya Register — Vercel + Neon

Live: https://kiraya-register-vercel.vercel.app
Static frontend (`public/`) + one Vercel Function (`api/index.mjs`,
reached via the `/api/(.*)` rewrite in `vercel.json` — a plain
`api/[...path]` catch-all only matches a single segment on Vercel, so
multi-segment routes like `/api/auth/me` 404'd at the edge) + Neon
Postgres. Clean page URLs (`/login`, `/owner`, `/tenant`, `/tenancy`,
`/chat`, `/notifications`) are rewrites to the matching `.html` files.

## Environment variables (names only — values set in Vercel, never in code/chat)

| Name | Who sets it | Notes |
|---|---|---|
| `DATABASE_URL` | Vercel/Neon integration | Pooled Neon URL. `POSTGRES_URL` / `POSTGRES_PRISMA_URL` / `NEON_DATABASE_URL` are also accepted. |
| `KIRAYA_CNIC_KEY` | **Hashir only**, in Vercel env vars | **Required.** 64 hex chars (32 bytes). Tenant CNICs are AES-256-GCM encrypted under this key. **Fail-closed:** without a valid key every `/api/*` route returns 503 — nothing is stored or served unprotected. Generate it himself (e.g. `openssl rand -hex 32`), paste only into Vercel, back it up separately. Losing/changing it makes stored CNICs unreadable by design. |
| `ADMIN_CODE` | **Hashir only** | Master panel code, ≥16 chars. Unset/short → master routes 503, rest of app works. No default exists. |
| `THROTTLE_SALT` | Optional | Extra salt for IP hashing. |
| `UPLOAD_LIMIT_PER_HOUR` | Optional | Default 30/account/hour. |

Check state without secrets: `GET /health` →
`{"ok":true,"cnic_configured":...,"admin_configured":...}`.

## Database

Schema is ensured automatically on first DB use per cold start
(idempotent DDL in `lib/schema-sql.mjs`, generated from
`db/migrations/` by `scripts/gen-schema-sql.mjs`, advisory-locked).
No manual migration step; `scripts/migrate.mjs` remains a manual
repair path. **No seed data** — zero users/houses by design.
Photos live in Postgres `bytea` (browser downscales to ≤1280px JPEG,
server cap 1.5MB), served only to the linked pair / owning owner.

## Behaviour notes

- Owner/tenant roles, house link codes, approval, rent/utility
  schedules with lazy backfill (never inventing past bills or utility
  amounts), payment proofs, receipts `RCP-<tenancy>-<seq>`, ledger
  CSV, notifications, master panel (metadata only — never chat
  bodies, never full CNICs).
- Chat polling is adaptive: 5s during active conversation, backoff
  to 60s idle, zero requests while the tab is hidden, full stop after
  30 idle minutes. Empty polls are ETag 304s.
- Throttling is DB-backed (register, login failures, link-code
  attempts, uploads, chat sends, master-code guessing); only salted
  HMAC hashes of IPs are stored. Sessions: random 32-byte token,
  SHA-256 hash at rest, `HttpOnly; Secure; SameSite=Lax`, 24h.
- Bill dates use Asia/Karachi time.
- Public assets are text-only (`favicon.svg`, CSS gradient) so every
  referenced file is in the repo; the old binary `bg.jpg`/`favicon.ico`
  were never pushed and 404'd live.

## Local test

```
npm install
npm test        # real migration + handler end-to-end on pg-mem
npm run build   # file/syntax/secret/routing verification (Vercel build)
```

## Honest limits (also stated in the app)

- Record + chat + approval tool — not a legal agreement, not a payment
  system, no money moves in the app. A proof screenshot proves the
  tenant *showed* a payment; only the owner checking his own account
  knows money arrived.
- No push/SMS/WhatsApp notifications when the app is closed; the bell
  is in-app only.
- Identity/ownership are never verified by the app; legal lines are
  general information, not legal advice.

## Updates

This app checks for updates automatically: `public/update.js` compares its
`APP_VERSION` against `public/version.json` on load and every 30 minutes,
and shows an "Update now" banner when a newer version is live. A small
version chip in the bottom-right corner also lets users check manually.

On every push, bump the version in all three places so they stay in sync:

1. `public/version.json` — `version` (and `buildDate` / `notes`)
2. `public/update.js` — `APP_VERSION`
3. `package.json` — `version`

Pushing to GitHub (`main`) auto-deploys on Vercel; once the deploy is live,
users on the old version get the update banner and can update in one tap.
