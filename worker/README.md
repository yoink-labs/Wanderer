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
- Idempotency keys for POST (never for `/v1/device/*`, whose responses carry
  tokens), bounded request bodies (1 MB JSON, 10 MB upload, 7 MB per tool
  call; a declared size over the limit is refused before reading and the body
  is cut off while streaming), rate limits for invite email, uploads, URL
  fetches and device-code reviews.
- Access rules see the same path the router matches: empty segments are
  dropped first, so `/v1/me/` and `//v1/me` are `/v1/me` everywhere.
- R2 for covers/avatars (public) and attachments (private, HMAC-signed,
  expiring links). Images (JPEG, PNG, WebP, GIF, HEIC) and PDFs are served
  inline; anything else (HTML, SVG, …) is served as a download with
  `content-security-policy: sandbox`; always `x-content-type-options: nosniff`.

## Routes

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/health` | readiness |
| GET/PATCH/DELETE | `/v1/me` | profile; DELETE needs `{"confirm":"delete"}` |
| POST | `/v1/me/avatar` | raw image bytes |
| GET/POST | `/v1/trips` | list / create (creates days from the date range) |
| GET/PATCH/DELETE | `/v1/trips/:tripId` | Only owners can delete. PATCH accepts `travelers` (names without access) and optional `expected_travelers` to reject a stale list with 409. |
| POST | `/v1/trips/:tripId/cover` | raw image bytes |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/days` | |
| POST | `/v1/trips/:tripId/days/insert` | `{index, title?, notes?}`; later days and the trip end date move a day later (one D1 batch) |
| POST | `/v1/trips/:tripId/days/:id/remove` | stops become unscheduled; later days and the end date move a day earlier (one D1 batch) |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/places` | bulk POST supported (one D1 batch) |
| POST | `/v1/trips/:tripId/places/reorder`, `/v1/trips/:tripId/personal/places/reorder` | `{day_id, ids}`: puts the stops on that day in that order |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/reservations` | `metadata` replaces the object, omitting top-level keys set to null. `expense_ids` replaces just this booking's expense links. |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/expenses` | body may include `splits` `[{user_id, amount, weight?}]`, each checked (trip member, finite amount ≥ 0) before anything is written; on PATCH, `splits` replaces the split rows in the same batch as the update |
| GET | `/v1/trips/:tripId/expense-splits` | |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/settlements` | |
| GET/POST/PATCH/DELETE | `/v1/trips/:tripId/checklist` | `is_checked` is a JSON boolean |
| GET | `/v1/trips/:tripId/members` | Each member has a user ID, role and optional `profiles` object. |
| DELETE | `/v1/trips/:tripId/members/:id` | Only the owner can remove another user by ID. Also revokes pending invites for that identity on this trip. Keeps expense history and the public link. |
| GET/POST | `/v1/trips/:tripId/invites` | POST sends email via Resend when configured and rejects active members with 409. |
| DELETE | `/v1/trips/:tripId/invites/:id` | Owners and editors can withdraw a pending invitation. An accepted or missing invitation returns 409. |
| POST | `/v1/invites/:token/accept`, `/v1/invites/claim` | matched against the Clerk-verified sign-in email (`identities.email`); `PATCH /v1/me` ignores `email` |
| GET/POST/DELETE | `/v1/trips/:tripId/attachments` | Raw bytes, `x-file-name` header (printable ASCII). Optional `x-reservation-id`, `x-place-id`, `x-expense-id` or comma-separated `x-expense-ids`, `x-kind`, `x-note` (UTF-8 percent-encoded with `encodeURIComponent`, invalid encoding kept as sent). GET filters `?reservation_id=&expense_id=&place_id=&kind=` match any link. |
| PATCH | `/v1/trips/:tripId/attachments/:id` | `{reservation_id?, place_id?, expense_id?, expense_ids?, kind?, note?, name?}`. Use `null` for a single link or `[]` for a list to unlink. |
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
| GET | `/v1/updates?since=&trip=&limit=` | flight change events + bookings starting within 24h + check-outs today, for rows the caller can see; `{updates, cursor, has_more}`: without `since`, the newest `limit` updates of the last 7 days (`cursor` = the newest, or now when empty); with `since`, the oldest `limit` updates after it; newest first either way; pass `cursor` back as `since` (it resumes exactly after the last update returned) and call again at once while `has_more` |
| GET | `/v1/agenda?days=&trip=` | upcoming flights (cached status), check-ins/outs, bookings and timed stops across the caller's trips |
| GET | `/device` | public page: where to enter a terminal code |
| POST | `/v1/device/start`, `/v1/device/poll` | public; device-code login; at most 15 pending per IPv4 address or IPv6 /64, and at 10,000 pending the oldest unapproved make room |
| GET | `/v1/device/status` | any caller |
| POST | `/v1/device/logout` | `wnd_` token revokes itself |
| POST | `/v1/device/review`, `/v1/device/approve` | Clerk session only; 20 a minute per person |
| GET/POST | `/v1/device/tokens` | Clerk only; POST mints a bot token `{name, scope}` shown once (max 10) |
| POST | `/v1/device/revoke` | Clerk only |
| POST | `/v1/cli` | `{name, arguments}` -> tool result (the CLI) |
| POST | `/mcp` | MCP Streamable HTTP, stateless, JSON responses; an `Origin` other than the API, the web app's default origins or `WEB_ORIGINS` is refused |
| GET | `/media/*` | public objects, or signed private objects |

## CLI, MCP and bot tokens

`wnd_` tokens (device login or bot tokens) are accepted anywhere a Clerk JWT
is, with two limits: a `read` token can only `GET` (and call read-only tools),
and no token can approve computers, list/create/revoke tokens or delete the
account. Tokens are stored as SHA-256 hashes, checked for revocation on every
request, and `last_used` is updated at most once a minute.

Tools (`src/cli/operations.ts` with handlers by domain in `src/cli/handlers/`,
catalog in `../cli/lib/catalog.mjs`) never touch D1 directly for writes: each
one dispatches the matching REST route in-process as the caller (`dispatcher`
in `src/index.ts`), so `requireTrip`, validation and token scope apply exactly
as for REST. Names resolve server-side (`src/cli/resolve.ts`); an ambiguous
name is a 409 with `candidates`. The enum lists (booking types, stop and
expense categories, split modes, file kinds) come from the catalog, so the
tools and the REST validation cannot drift.

Workers Free allows 50 D1 queries per invocation, so multi-row writes are one
`DB.batch` (bulk POST, reservation import, day insert/remove, stop reordering,
an expense with its splits), the bundle is one batch, and `apply` shares the
loaded trip list and bundle across its steps (reloading the bundle only after
a write). A 10-step `apply` uses about 33 queries; inserting a day into a
20-day trip about 7.

Inline files (`content_base64`) are at most 5 MB decoded, and `files_get`
returns image content only for images up to 1 MiB (larger ones as the signed
link). Larger files go by `url` (public https, up to 10 MB, capped while
streaming) or by path through the CLI.

## Flight watch (cron)

`triggers.crons` runs `scheduled()` every 30 minutes (free). It refreshes,
through `fetchFlightStatus` (so the cache TTL tiers, the negative cache and
the monthly budget still apply), at most five due flights per run, soonest
departure first, under its own conservative policy:

- only flights departing between 6 h ago and 24 h from now;
- per flight, one upstream attempt at most every 6 h while departure is more
  than 6 h away and every 2 h after that (failed attempts count,
  `flight_cache.attempted_at`);
- the cron stops at 60% of the monthly unit and request caps, so on-demand
  lookups keep the other 40%.

Worst case per tracked flight: 10 lookups (departure −24, −18, −12, −6, −4,
−2, 0, +2, +4, +6 h) = 20 units; landed, cancelled or diverted flights stop
early (7-day cache), and an unknown flight number costs at most 3 lookups
(6 units) because "not found" is remembered for 12 h. With 228 of the 380
units the cron can follow about 11 flights a month end to end.

Every refresh (cron or on demand) diffs the old and new payload and writes
`flight_events` (two refreshes that see the same change record it once);
events older than 30 days are deleted. A booking whose `metadata` is not JSON
cannot break the cron's query.

## Shared booking costs

Apply migrations through `0014_suggestion_comments_votes.sql` before deploying the API.

A name-only traveler can be linked through the optional `traveler` field on
an invitation or transferred to an existing member via
`POST /v1/trips/:tripId/attribution`. Only an owner can transfer and remove
an account member. Expense guests use distinct profile IDs. Sharing a name
with a traveler never transfers an expense guest’s balance.
Old expenses keep their amounts, payer and links. An expense can link to
multiple shared bookings via `reservation_ids`, and a receipt to multiple
expenses via `expense_ids`. Links must belong to the same trip. Lists replace
all links of that type on the edited record. Singular fields return the first
link and still accept a single replacement. Omit links to keep them unchanged.

Trip editors can POST `{"name":"Mom"}` to `/v1/trips/:tripId/guests`.
The bundle returns these participants in `guests`. Use their trip-specific
`user_id` for payments, splits and settlements. Guests have no identity,
membership or access. Editing `travelers` does not change balances.

Send `payers` with up to 50 distinct contributions, each containing an
`amount` and either a member or guest `user_id` or an `external_payer` name.
Each entry accepts an optional `payment_method` label (up to 100 characters).
Omit it to preserve the same payer's label or send `""` to clear it. Amounts
must be positive, have at most two decimal places and sum to the expense.
Alternatively supply `paid_by`, `external_payer` and `external_payer_amount`.
Only member and guest contributions enter `splits`. Full outside coverage or
reimbursement clears group splits. The expense counts once in the budget.

`category: "flights"` and `subcategory: "flights"` both store transport with
a flights subcategory. Use `subcategory: null` to clear it. See the
[CLI examples](../cli/README.md#shared-expenses-and-return-tickets).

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
| `WEB_ORIGINS` | optional comma list of browser origins allowed by CORS |
| `FLIGHT_MONTHLY_UNIT_CAP` | optional; defaults to 380 (Basic plan is 400 units) |

The Worker serves both `api.yoinklabs.dev` (apps, web, share links) and
`wanderer-api.yoinklabs.dev` (CLI and MCP); the second custom domain is
created on the next deploy.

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
- a failed lookup is remembered (a `flight_cache` row with payload
  `{"unavailable": CODE}`): 12 h for an unknown flight, 30 min for an upstream
  error; it reads as "no data" (an unknown flight stays a 404);
- a trip page refresh spends at most three upstream lookups, one per flight
  however many bookings share it.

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

## Trip suggestions

Migration `0013_place_suggestions.sql` adds status, tags and provenance to
shared places. Under `/v1/trips/:tripId`, `GET /places` defaults to planned
stops and Ideas. Filter with `status=planned|suggested|maybe|dismissed|all`,
`category`, `list`, `tags=coffee,chess` and `tags_mode=any|all`. The bundle
returns non-planned rows in `suggestions`. `GET /tags` gives totals and counts
by status. Members can read, owners and editors can write.

POST or PATCH accepts `status`, `source`, `recommended_by` and `tags` (up to
20 strings of 1–64 characters, trimmed, lowercased and deduplicated). PATCH
replaces the tag set. Source is limited to 2,000 characters and recommended_by
to 200. Only planned places may have a day. Changing to a non-planned status
clears the day and times. Dismiss or restore by changing status. DELETE
permanently removes the place and tags. Promote with `status: "planned"` and
a day ID or null for Ideas.
