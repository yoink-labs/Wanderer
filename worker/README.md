# Wanderer API (Cloudflare Worker)

The Wanderer backend: Cloudflare Worker + D1 + R2, with Clerk for identity and
Resend for transactional email. It replaces the Supabase Postgres/RLS/Storage
surface while keeping the same row shapes, so the Swift app decodes the same
JSON it always did.

## What it does

- Verifies Clerk session JWTs (RS256, JWKS) itself — no Clerk server SDK.
- Maps Clerk `sub` to an internal UUID in `identities`, so no data key changes
  when the identity provider does.
- Enforces trip membership in every query. D1 has no row-level security, so the
  Worker is the security boundary: reads need membership, writes need owner or
  editor, viewer is read-only, and a missing trip and a foreign trip both
  answer `404`.
- Idempotency keys for POST, bounded request bodies (1 MB JSON, 10 MB upload),
  rate limits for invite email and uploads.
- R2 for covers/avatars (public) and attachments (private, HMAC-signed,
  expiring links).

## Routes

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/health` | readiness |
| GET/PATCH/DELETE | `/v1/me` | profile; DELETE needs `{"confirm":"delete"}` |
| POST | `/v1/me/avatar` | raw image bytes |
| GET/POST | `/v1/trips` | list / create (creates days from the date range) |
| GET/PATCH/DELETE | `/v1/trips/:tripId` | owner-only delete |
| POST | `/v1/trips/:tripId/cover` | raw image bytes |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/days` | |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/places` | bulk POST supported |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/reservations` | |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/expenses` | body may include `splits`; on PATCH, `splits` replaces the split rows |
| GET | `/v1/trips/:tripId/expense-splits` | |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/settlements` | |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/checklist` | `is_checked` is a JSON boolean |
| GET | `/v1/trips/:tripId/members` | includes a small `profiles` object |
| GET/POST/DELETE | `/v1/trips/:tripId/invites` | POST sends resend email when configured |
| POST | `/v1/invites/:token/accept` | invite email must match the profile email |
| GET/POST/DELETE | `/v1/trips/:tripId/attachments` | raw bytes, `x-file-name` header; optional `x-reservation-id`, `x-place-id`, `x-expense-id`, `x-kind`, `x-note` (links must be in the trip); GET filters `?reservation_id=&expense_id=&place_id=&kind=` |
| PATCH | `/v1/trips/:tripId/attachments/:id` | `{reservation_id?, place_id?, expense_id?, kind?, note?, name?}`; `null` unlinks |
| POST | `/v1/trips/:tripId/reservations/import` | `{items, attachment_id?, dry_run?}` -> `{created, skipped:[{item, reason:"duplicate", existing_id}]}` |
| GET | `/v1/trips/:tripId/attachments/:id/url` | signed, 1 hour |
| GET | `/v1/guides`, `/v1/guides/:id`, `/v1/guides/:id/places` | public |
| GET | `/v1/trips/:tripId/bundle` | one read for the whole trip + the caller's personal layer + `attachments` |
| GET | `/v1/trips/:tripId/personal` | overrides, private places and private bookings for the caller |
| PUT/DELETE | `/v1/trips/:tripId/personal/overrides/:itemType/:itemId` | hide or replace a shared row for one member |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/personal/places` | places only the caller sees |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/personal/reservations` | bookings only the caller sees |
| GET | `/v1/trips/:tripId/flights` | live status for the trip's flight reservations |
| GET | `/v1/flights/:flightNumber/:date` | one flight, shared-cached |
| GET/POST/DELETE | `/v1/visited` | |
| GET | `/v1/updates?since=&trip=&limit=` | flight change events + bookings starting within 24h + check-outs today, for rows the caller can see; `{updates, cursor}` |
| GET | `/v1/agenda?days=&trip=` | upcoming flights (cached status), check-ins/outs, bookings and timed stops across the caller's trips |
| GET | `/device` | public page: where to enter a terminal code |
| POST | `/v1/device/start`, `/v1/device/poll` | public, rate-limited per IP hash; device-code login |
| GET | `/v1/device/status` | any caller |
| POST | `/v1/device/logout` | `wnd_` token revokes itself |
| POST | `/v1/device/review`, `/v1/device/approve` | Clerk session only |
| GET/POST | `/v1/device/tokens` | Clerk only; POST mints a bot token `{name, scope}` shown once (max 10) |
| POST | `/v1/device/revoke` | Clerk only |
| POST | `/v1/cli` | `{name, arguments}` -> tool result (the CLI) |
| POST | `/mcp` | MCP Streamable HTTP, stateless, JSON responses; foreign `Origin` refused |
| GET | `/media/*` | public objects, or signed private objects |

## CLI, MCP and bot tokens

`wnd_` tokens (device login or bot tokens) are accepted anywhere a Clerk JWT
is, with two limits: a `read` token can only `GET` (and call read-only tools),
and no token can approve computers, list/create/revoke tokens or delete the
account. Tokens are stored as SHA-256 hashes, checked for revocation on every
request, and `last_used` is updated at most once a minute.

Tools (`src/cli/operations.ts`, catalog in `../cli/lib/catalog.mjs`) never
touch D1 directly for writes: each one dispatches the matching REST route
in-process as the caller (`dispatcher` in `src/index.ts`), so `requireTrip`,
validation and token scope apply exactly as for REST. Names resolve
server-side (`src/cli/resolve.ts`); an ambiguous name is a 409 with
`candidates`.

## Flight watch (cron)

`triggers.crons` runs `scheduled()` every 30 minutes (free). It refreshes at
most five flights departing between now−6h and now+48h whose cache expired,
through `fetchFlightStatus`, so the cache TTL tiers and the monthly budget
still apply; with no budget left it does nothing. Every refresh (cron or on
demand) diffs the old and new payload and writes `flight_events`; events older
than 30 days are deleted.

## Local development

```bash
cd worker
npm install
npx wrangler d1 migrations apply wanderer --local
npm test
npm run dev
```

`npm test` runs the Worker inside workerd against a real local D1 and R2.

## Required configuration before deploy

Set these as Worker secrets/vars; never commit values:

| Name | Purpose |
| --- | --- |
| `CLERK_JWKS_URL` | `https://<clerk-frontend-api>/.well-known/jwks.json` |
| `CLERK_ISSUER` | `https://<clerk-frontend-api>` |
| `CLERK_AUTHORIZED_PARTIES` | comma-separated app callback / associated domains |
| `MEDIA_SIGNING_SECRET` | random 32+ byte secret for attachment links |
| `RESEND_API_KEY` | optional; invite email falls back to the Mail sheet |
| `RESEND_FROM_EMAIL` | verified sender on the Yoink domain |
| `RAPIDAPI_KEY` | AeroDataBox key from the RapidAPI marketplace |
| `RAPIDAPI_HOST` | optional; defaults to `aerodatabox.p.rapidapi.com` |

The Worker serves both `api.yoinklabs.dev` (apps, web, share links) and
`wanderer-api.yoinklabs.dev` (CLI and MCP); the second custom domain is
created on the next deploy.
| `WEB_ORIGINS` | optional comma list of browser origins allowed by CORS |
| `FLIGHT_MONTHLY_UNIT_CAP` | optional; defaults to 380 (Basic plan is 400 units) |

## Flight status budget

The AeroDataBox Basic plan allows 400 API units and 1,600 requests per month,
with a 7-day caching allowance. A flight-status lookup is Tier 2 (2 units), so
the Worker is built around a shared cache rather than per-user calls:

- one `flight_cache` row per flight number + local departure date serves every
  member tracking it;
- a refresh only happens when the cached copy has expired (20 min near
  departure, 2 h within three days, 12 h further out, 7 days once landed);
- `flight_usage` enforces the monthly unit and request caps before any upstream
  call; when the budget is spent the last known status is served with
  `budget_exhausted: true`;
- a trip page refresh spends at most three upstream lookups.

AeroDataBox requires attribution on the free plan. Every flight payload carries
`attribution` and both apps render "Flight data by AeroDataBox" linked to
`https://aerodatabox.com`. The Basic plan has no commercial-use license; check
the terms before charging for the app.

## Browser clients (CORS)

The iOS app needs no CORS. The web app is allowed by `WEB_ORIGINS` (defaults to
the two localhost ports and `wanderer.yoinklabs.dev`). Preflight is answered
before authentication and never allows credentials — the API expects a bearer
token.

Create the D1 database and R2 bucket, then replace the placeholder ids in
`wrangler.jsonc`:

```bash
npx wrangler d1 create wanderer
npx wrangler r2 bucket create wanderer-media
npx wrangler d1 migrations apply wanderer --remote
npx wrangler secret put MEDIA_SIGNING_SECRET
```

## Local end-to-end with the iOS app

The Worker accepts test subjects only in test mode, and the app only sends them
in Debug builds:

```bash
cd worker
npx wrangler d1 migrations apply wanderer --local
npx wrangler dev --port 8787 --var ENVIRONMENT:test --var ALLOW_TEST_AUTH:true
```

Then point `Config/Cloud.local.xcconfig` at `http://127.0.0.1:8787` and launch
with `SIMCTL_CHILD_WANDERER_TEST_TOKEN=test:<subject>` and
`-wanderer.backendMode cloud`. Release builds cannot produce the test header
and the Worker rejects it unless `ENVIRONMENT === "test"` and
`ALLOW_TEST_AUTH === "true"`.

## Test-only auth

`Authorization: Bearer test:<subject>` is accepted only when
`ENVIRONMENT === "test"` **and** `ALLOW_TEST_AUTH === "true"`. Production
configuration never sets the flag, and a test asserts that both conditions are
required.

## Importing existing Supabase data

Export each table to NDJSON (`<table>.ndjson`) from the Supabase table editor,
then:

```bash
npm run import:supabase -- --dir ./export --out ./import.sql --dry-run
npm run import:supabase -- --dir ./export --out ./import.sql
npx wrangler d1 execute wanderer --remote --file import.sql
```

Rows keep their original UUIDs and every statement is an upsert, so the import
is safe to run twice. UUIDs are lowercased because Swift sends uppercase and
D1 compares text exactly. Provide `identities.ndjson` (`{clerk_sub,
profile_id, email}`) to map old users to Clerk subjects; unmapped profiles
still import, they just cannot sign in yet.
