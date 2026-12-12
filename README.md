# Kiraya Register — Netlify (credit-safe conversion)

Static frontend (`public/`) + Netlify Functions (`/api/*`, `/health`) +
Netlify Database (managed Postgres). Conversion of
`~/workspace/kiraya-register` (original untouched, still runnable on a
PC). Same proven pattern as Salary/Mehngai Netlify packages.

**Read [CREDIT-MATH.md](CREDIT-MATH.md) before deploying.** Verdict:
safe-with-limits — ~45 credits/month at 5 light users, ~90 at 20,
on the shared 300/month free plan; sustained heavy chatting by many
users or unbatched deploys can still pause every site.

## What changed vs the original

- **Chat polling redesigned for credits:** 5s only during active
  conversation, exponential backoff 5s→60s when idle, zero requests
  while the tab is hidden, full stop after 30 idle minutes (tap/type
  resumes). One batched cursor request returns messages + tick updates
  + unread counts (no separate badge loop; no typing/presence loop —
  none existed). Empty polls are ETag 304s. Initial load = latest 50
  messages + "load older". The chat page states this refresh behaviour
  honestly in the UI. No held long-poll (compute credits — see
  CREDIT-MATH.md).
- **Photos in Postgres** (`bytea`), downscaled in the browser to
  ≤1280px JPEG before upload; server cap 1.5MB (was 5MB). Served only
  to the linked pair / owning owner, `Cache-Control: private` + ETag.
  No separate object store, nothing lost on redeploy.
- **Throttling is DB-backed** (register, login failures, link-code
  attempts, uploads, chat sends, master-code guessing) so it survives
  serverless instances. Only salted HMAC hashes of IPs are stored.
- **Sessions:** random 32-byte token, SHA-256 hash at rest,
  `HttpOnly; Secure; SameSite=Lax` cookie, 24h. No `SESSION_SECRET`
  needed (the token itself is the secret).
- **Bill dates use Asia/Karachi time**, not the server's UTC clock.
- Everything else is the original behaviour: owner/tenant roles, house
  link codes, approval, rent/utility schedules with lazy backfill
  (never inventing past bills or utility amounts), payment proofs,
  receipts `RCP-<tenancy>-<seq>`, ledger CSV, notifications, master
  panel (metadata only — never chat bodies, never full CNICs).

## Environment variables (names only — values set in Netlify, never in code/chat)

| Name | Who sets it | Notes |
|---|---|---|
| `KIRAYA_CNIC_KEY` | **Hashir only**, in Netlify env vars | **Required.** 64 hex chars (32 bytes). Tenant CNICs are AES-256-GCM encrypted under this key. **Fail-closed:** without a valid key every `/api/*` route returns 503 — nothing is stored or served unprotected. |
| `ADMIN_CODE` | **Hashir only** | Master panel code, ≥16 chars. Unset/short → master routes 503, rest of app works. No default exists. |
| `THROTTLE_SALT` | Optional | Extra salt for IP hashing. |
| `UPLOAD_LIMIT_PER_HOUR` | Optional | Default 30/account/hour. |
| `NETLIFY_DB_URL` | Netlify automatically | Do not set manually. `@netlify/database` in package.json triggers provisioning. |

### Generating `KIRAYA_CNIC_KEY` (Hashir does this himself)

Generate it on your own PC/phone, paste it **only** into Netlify's env
var field, and back it up separately (password manager) — **never send
it in chat, never commit it, never put it in a file in this repo.**
This package deliberately contains no real key.

- With a terminal: `openssl rand -hex 32` (prints 64 hex characters).
- Or use a password manager's generator set to 64 hexadecimal
  characters.

**Losing the key = stored CNICs are unreadable by design** (that is
the protection working). Changing the key later also makes existing
CNICs unreadable — set it once, back it up, leave it.

## Local test (no Netlify account needed)

```
npm install
npm test        # real migration + handler end-to-end on pg-mem (78 checks)
npm run build   # file/syntax/secret/credit-guard verification (Netlify build command)
```

## Deploy — credit discipline first

Free plan: **300 credits/month shared across the whole team**.
Production deploy = 15; previews free. Never auto-deploy on push.
Batch changes, preview first, then ONE production deploy.

If this folder goes into the `kiraya-register` repo as `netlify-app/`,
the repo-root `netlify.toml` must set `[build] base = "netlify-app"`;
this folder's own `netlify.toml` then supplies command
(`npm run build`), publish (`public`), functions, Node 22, clean-URL
rewrites and cache headers. As a standalone site root it works as-is.

Exact steps:

1. Push the package (parent/Hashir decision — not done by this build).
2. Netlify dashboard → team `mhkh-stock's team` → Add new site →
   import the repo (or CLI `netlify sites:create` + `netlify link`).
   Set base directory `netlify-app` if applicable. **Turn OFF
   automatic production deploys** (Site configuration → Build &
   deploy → Continuous deployment) before the first production deploy.
3. Hashir sets env vars himself (Site configuration → Environment
   variables): `KIRAYA_CNIC_KEY` (generated as above) and
   `ADMIN_CODE` (his own, 16+ chars). Values never in chat/code.
   The site is safe to preview before this — API stays 503
   fail-closed until the CNIC key exists, master stays 503 until
   `ADMIN_CODE` exists.
4. **Preview deploy (free)** — `netlify deploy --build` or dashboard
   deploy preview. Migrations apply to a preview DB branch. Verify on
   the draft URL, phone + desktop:
   - `/health` → `{"ok":true,"cnic_configured":true,"admin_configured":true}`
   - Register owner + tenant (tenant CNIC required), create house,
     link with code, approve, bills appear (backfill from start month)
   - Upload payment proof photo (shrinks client-side), owner approves,
     receipt number shows, ledger CSV downloads
   - Chat both ways: message appears ~5s while active, ticks go
     ✓ → ✓✓ → blue ✓✓; hide the tab a minute, return — catches up
   - Wrong master code → 403; correct code → users list shows CNIC
     last-4 only
5. Record the team credit balance. **ONE production deploy**
   (`netlify deploy --build --prod`, 15 credits). Re-run the checks
   on the production URL. Record balance after.
6. Watch credit burn for the first week vs CREDIT-MATH.md prediction.

## Database / data notes

- Migrations in `netlify/database/migrations/` apply on deploy
  (preview branch first; a failed production migration blocks
  publishing). Never edit an applied migration — add a new one.
- Preview DB branches fork production data — treat previews as real
  user data.
- **No seed data.** Zero users/houses. The original app's local SQLite
  data is **not** migrated by this package (it was never live). If
  Hashir has local data he wants kept, that needs a separate,
  deliberate migration — and the CNIC key used there must be the one
  set in Netlify, or CNICs will not decrypt.
- Photos live in the database, so DB backups include photos; DB size
  grows ~150KB per photo. There is no automatic backup/export in this
  package — Netlify Database snapshot/restore is the owner's lever.

## Honest limits (also stated in the app)

- Record + chat + approval tool — not a legal agreement, not a payment
  system, no money moves in the app. A proof screenshot proves the
  tenant *showed* a payment; only the owner checking his own account
  knows money arrived.
- No push/SMS/WhatsApp notifications when the app is closed; the bell
  is in-app only. Chat refresh slows when idle/hidden (stated in UI).
- Identity/ownership are never verified by the app; legal lines are
  general information, not legal advice.

## Rollback

Code: Netlify → Deploys → previous deploy → Publish deploy.
Data: migrations are forward-only; a bad data change needs a new
corrective migration. Snapshot restore overwrites data — last resort,
owner decision.

## Unproven until first preview deploy

Real Netlify Database provisioning/credit burn, function routing and
preview-branch behaviour, and real-phone rendering are only proven by
the preview deploy above. Local tests prove handler logic, SQL,
migration, CNIC crypto, chat cursor/ETag and throttling on pg-mem
(pg-mem ≠ real Postgres).
