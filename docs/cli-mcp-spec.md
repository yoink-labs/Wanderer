# Wanderer CLI + MCP spec

Goal: complete terminal and MCP control of Wanderer, so a person or an
assistant (Claude, Codex, Cursor, a Grok bot) can run a whole trip: itinerary,
reservations, reservation files, receipts, expenses, flights and updates.

Reference implementation: `../split` (`cli/`, `worker/src/cli/`,
`worker/migrations/0010_cli_devices.sql`, `worker/test/cli.test.ts`,
`.github/workflows/split-cli-release.yml`). Mirror its shape; apply the
improvements in §2.

Hard rules (from `AGENTS.md` and `.agents/skills/yoink-labs/SKILL.md`):

- Zero cost. No paid API, no cloud AI on our bill. Document parsing runs on the
  user's computer; "reading" a photo is done by the user's own assistant.
- The Worker is the security boundary. Every tool goes through the same
  `requireTrip` checks as the REST routes.
- Do not deploy, do not apply remote D1 migrations, do not touch
  `MARKETING_VERSION` or the build number, do not open Simulator.app.

## 1. Architecture

```
cli/                     Node >= 22.18, zero runtime dependencies
  bin/wanderer           launcher
  wanderer.mjs           argv parsing, login, output
  lib/catalog.mjs        THE tool catalog: name, description, JSON Schema, annotations
  lib/client.mjs         credentials file, HTTPS requests (send writes exactly once)
  lib/stdio.mjs          `wanderer mcp`: stdio <-> POST /mcp bridge
  lib/files.mjs          local file -> upload (REST) -> attachment id
  lib/documents/*.mjs    local document text extraction + reservation candidates
  lib/format.mjs         human tables
  test/*.test.mjs        node --test
  release/               version.json, package.sh, publish-asset.sh, wanderer.rb.in
worker/src/cli/
  devices.ts             device-code login, tokens, revoke (as split)
  routes.ts              POST /v1/cli and POST /mcp (Streamable HTTP, stateless JSON)
  operations.ts          registry: tool name -> handler
  resolve.ts             name/prefix -> id resolution (§2.1)
worker/src/flightWatch.ts  cron poller + change events (§5)
```

One catalog drives CLI help, CLI flag parsing, MCP `tools/list` and Worker
validation (`@modelcontextprotocol/sdk` + `CfWorkerJsonSchemaValidator`, as
split). The Worker imports `../../../cli/lib/catalog.mjs`.

Handlers call the existing route handlers in-process (build a `Request`, run
it through the router as the authenticated user) rather than duplicating SQL,
so REST and tools cannot drift. New behaviour gets a REST route first, then a
tool on top of it.

## 2. Improvements over split

1. **Names, not UUIDs.** Every reference argument (`trip`, `day`,
   `reservation`, `expense`, `place`, `member`, `file`, `list`) accepts: full
   id, unique id prefix (>= 6 chars), or a case-insensitive title match that
   is unique. `day` also accepts a 1-based number or `YYYY-MM-DD`; `member`
   accepts `me`, a name or an email. Resolution is server-side
   (`resolve.ts`) so MCP gets it too. Ambiguous -> 409 listing candidates
   (`id`, title) so an agent can retry.
2. **Default trip.** `wanderer use "Japan"` saves a default trip in the config
   file; `WANDERER_TRIP` overrides. The CLI fills `trip` when omitted. MCP
   stays stateless: `trip` may be `"next"` (soonest upcoming or in-progress
   trip) there and in the CLI.
3. **Repeatable flags instead of quoted JSON.** Array-of-string properties
   take `--with maya --with alex`. JSON is still accepted. `--file -` and
   `--json-input -` read stdin.
4. **Readable output.** On a TTY, print aligned tables / key-value blocks.
   When stdout is not a TTY or `--json` is set, print JSON. Errors go to
   stderr; exit codes: 0 ok, 1 error, 2 usage, 3 not signed in.
5. **Batch tool.** `apply` runs up to 25 tool calls in order in one request,
   stops at the first error, returns per-step results. Later steps may refer
   to an earlier result with `"$1.id"`. An assistant can build a whole trip in
   one round trip.
6. **One-call context.** `trips_context` returns a compact, agent-shaped view
   of the whole trip (days with stops, reservations with files and live flight
   status, money summary, checklist, members, your private layer).
7. **Bot tokens and scopes.** Besides device-code login, a signed-in user can
   mint a named token (web / iOS / `wanderer tokens create`) shown once, for
   headless bots. Tokens carry `scope`: `read` or `write`. A `read` token can
   only call tools with `readOnlyHint` and REST `GET`s. Device tokens can
   never: manage devices/tokens, delete the account.
8. **Safe retries.** The CLI and bridge send an `Idempotency-Key` on every
   write (the Worker already replays them). `/v1/cli` and `/mcp` honour it.
9. **Files without base64 limits.** Local callers pass a path; the CLI/bridge
   uploads through the REST attachment route and passes the attachment id.
   Remote MCP callers may send `content_base64` (up to 5 MB decoded,
   with a 7 MB request limit) or a public
   `https` `url` the Worker fetches (10 MB cap enforced while streaming,
   content-type allowlist, no private/loopback hosts, rate-limited like
   uploads). `files_get` returns image content for images up to 1 MiB and the
   signed link for anything larger.
   `trips_update.cover` accepts exactly one of `url`, `content_base64`,
   `attachment_id` (exact ID on this trip), or local `path`. Local covers go
   inline (5 MB) to avoid creating an attachment. The Worker publishes an
   independent public copy and returns the updated trip with `cover_url`.
10. **Typed results.** Each tool declares `outputSchema` where practical and
    returns `structuredContent` plus a text block. `files_get` returns image
    content for images, a signed URL for everything else.
11. **Setup helpers.** `wanderer mcp install --client claude|claude-code|cursor|codex`
    writes/prints the client config with the absolute binary path;
    `wanderer doctor` checks Node, credentials, API reachability, `pdftotext`.
12. **Server instructions.** The MCP `initialize` result carries
    `instructions` (§7) so any model knows the workflow without a README.
13. **Destructive writes** keep split's preview -> `yes` + `revision` flow, and
    every write also accepts `dry_run: true`.

## 3. Auth

Migration `0007_cli_and_trip_records.sql` (next free number; check first):

```sql
CREATE TABLE cli_requests (            -- as split
  device_hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, source_hash TEXT NOT NULL,
  name TEXT NOT NULL, expires_at INTEGER NOT NULL, approved_by TEXT,
  scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read','write')));
CREATE TABLE cli_tokens (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device','bot')),
  scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read','write')),
  created_at INTEGER NOT NULL, last_used INTEGER, revoked_at INTEGER);
```

Tokens are `wnd_` + two UUIDs; only the SHA-256 is stored; revocation is
checked on every request; `last_used` updates at most once a minute.

Routes (JSON; errors use the Worker's existing `{error:{code,message}}`):

| Route | Auth | Body -> result |
| --- | --- | --- |
| `GET /device` | none | static HTML: where to enter the code |
| `POST /v1/device/start` | none, rate-limited per IP hash | `{name, scope?}` -> `{device, code:"ABCD-EFGH", verification_uri, expires_in:600, interval:5}` |
| `POST /v1/device/poll` | none | `{device}` -> 202 `{status:"pending"}` or `{token}` |
| `GET /v1/device/status` | any | `{user_id, email, device_id, name, scope}` |
| `POST /v1/device/logout` | device token | `{revoked:true}` |
| `POST /v1/device/review` | Clerk only | `{code}` -> `{name, scope}` |
| `POST /v1/device/approve` | Clerk only | `{code}` -> `{name, scope}` |
| `GET /v1/device/tokens` | Clerk only | `[{id,name,kind,scope,created_at,last_used}]` |
| `POST /v1/device/tokens` | Clerk only | `{name, scope}` -> `{id,name,kind:"bot",scope,token}` (token shown once; max 10 active per user) |
| `POST /v1/device/revoke` | Clerk only | `{id}` -> `{revoked:true}` |
| `POST /v1/cli` | any | `{name, arguments}` -> tool result |
| `POST /mcp` | any | MCP Streamable HTTP, stateless, JSON responses |

`authenticate()` accepts a `wnd_` bearer anywhere a Clerk JWT is accepted,
then applies the scope and the "never" list from §2.7. `/mcp` rejects a
foreign `Origin`.

CLI: `wanderer login [--name N] [--read-only] [--no-open]`, `wanderer auth status`,
`wanderer logout [--yes]`, `wanderer tokens list|create|revoke` (create/revoke
need a browser session, so the CLI prints the web URL for them unless the
server allows it — it does not; these subcommands just open `https://wanderer.yoinklabs.dev/ai`).
Credentials: `~/.config/wanderer/credentials.json` (0600, origin-scoped), or
`WANDERER_TOKEN`; `WANDERER_API_URL` defaults to `https://wanderer-api.yoinklabs.dev`.

## 4. Data model additions (same migration)

```sql
ALTER TABLE attachments ADD COLUMN expense_id TEXT REFERENCES expenses (id) ON DELETE SET NULL;
ALTER TABLE attachments ADD COLUMN kind TEXT NOT NULL DEFAULT 'document';
  -- receipt | confirmation | ticket | boarding_pass | insurance | id | document (validated in the Worker)
ALTER TABLE attachments ADD COLUMN note TEXT;
CREATE INDEX attachments_expense_idx ON attachments (expense_id);
CREATE INDEX attachments_reservation_idx ON attachments (reservation_id);

CREATE TABLE flight_events (
  id TEXT PRIMARY KEY, cache_key TEXT NOT NULL,          -- "BA123:2026-12-20"
  flight_number TEXT NOT NULL, flight_date TEXT NOT NULL,
  kind TEXT NOT NULL,      -- status | delay | gate | terminal | time | cancelled | diverted | landed
  summary TEXT NOT NULL,   -- "BA123 to LHR now departs 14:55 (40 min late), gate B12"
  changes TEXT NOT NULL,   -- JSON [{field, from, to}]
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE INDEX flight_events_key_idx ON flight_events (cache_key, created_at);
```

Reservation `type` stays as is (the CHECK and the Swift enum are shared);
finer kinds (bus, ferry, tour, event, insurance) go in `metadata.subtype`.
Reservation `metadata` keys the tools read/write: `flight_number`,
`flight_date`, `airline`, `seat`, `cabin`, `terminal`, `gate`,
`passengers[]`, `address`, `phone`, `booking_url`, `subtype`, `source`
(`"cli-import"`), `source_file` (attachment id).

REST changes:

- `POST /v1/trips/:tripId/attachments` reads optional headers
  `x-reservation-id`, `x-place-id`, `x-expense-id`, `x-kind`, `x-note`
  (each validated to belong to the trip). `x-note` is the UTF-8 note
  percent-encoded with `encodeURIComponent`; a value that is not valid
  percent-encoding is taken as plain text (older ASCII clients).
- `PATCH /v1/trips/:tripId/attachments/:id` `{reservation_id?, place_id?, expense_id?, kind?, note?, name?}`.
- `GET /v1/trips/:tripId/attachments` returns the new columns and accepts
  `?reservation_id=&expense_id=&place_id=&kind=`.
- The bundle includes attachments (with the new columns) if it does not already.
- `POST /v1/trips/:tripId/reservations/import` `{items:[Reservation-shaped], attachment_id?, dry_run?}`
  -> `{created:[...], skipped:[{item, reason:"duplicate", existing_id}], }`.
  Duplicate = same `type` and (same non-empty `confirmation_code`, or same
  flight number + date, or same title + `start_at`).
- `GET /v1/updates?since=ISO&trip=ID&limit=50` -> `{updates:[...], cursor}` (§5).
- `GET /v1/agenda?days=14&trip=ID` -> time-ordered upcoming items across the
  user's trips: flights (with live status when cached), check-ins/outs,
  other reservations, timed stops; each with `trip_id`, `trip_title`,
  local time at the booking endpoint (trip zone for stops) and UTC.

## 5. Flights and "keep me up to date" (free)

Live status already exists (AeroDataBox free plan through RapidAPI, shared
cache, monthly unit budget in `flight_usage`). Add:

- **Cron** (`triggers.crons` in `wrangler.jsonc`, every 30 minutes; Cron
  Triggers are free). `scheduled()` selects distinct flight references from
  `reservations` and `private_reservations` departing between now-6h and
  now+24h whose cache has expired and whose last upstream attempt is at least
  6 h old (2 h once departure is under 6 h away), refreshes at most 5 per run,
  soonest departure first, through the existing `fetchFlightStatus` (so the
  cache TTL tiers and the monthly budget still apply and are never bypassed),
  and stops at 60% of the monthly caps so on-demand lookups keep the rest
  (worst case 10 lookups = 20 units per flight; an unknown flight number is
  remembered for 12 h), diffs old vs new normalized payload and
  writes `flight_events` for: status change, cancellation/diversion,
  departure or arrival estimate moving >= 10 minutes, gate or terminal
  change, landed. No budget left -> do nothing, write nothing.
- The on-demand refresh paths (`/v1/trips/:id/flights`, `/v1/flights/:n/:d`)
  write the same events through the same diff function.
- `GET /v1/updates` joins events to the flights the caller can see (shared
  reservations on their trips + their private reservations), plus
  non-flight updates that are cheap to derive: reservations starting in the
  next 24h, check-out today. Each update: `{id, type, trip_id, trip_title,
  reservation_id, title, summary, changes, created_at}`. Without `since` a
  call returns the newest `limit` updates of the last 7 days (newest first,
  `has_more: false`) and `cursor` is the newest one (`created_at|id`), or the
  current time when there are none. With `since` it returns the oldest `limit`
  updates after it (newest first); `cursor` marks the newest one returned, so
  passing it back as `since` resumes exactly after it, and `has_more` says
  another page is already waiting.
- Events older than 30 days are deleted by the cron.
- Tools: `flights_status`, `flights_list`, `flights_track`, `updates`,
  `agenda`. `wanderer updates --watch` polls every 5 minutes and prints new
  lines (also `--notify` on macOS via `osascript` display notification).

Delivery to the phone stays local notifications (existing `FlightAlerts`);
the app additionally reads `/v1/updates` on refresh and shows an Updates
list. A bot delivers by polling `updates`. Server push (APNs) and email
alerts are out of scope here; note them in the README as follow-ups.

## 6. Tool catalog

Names use underscores; the CLI spells them with spaces
(`reservations_add` -> `wanderer reservations add`). `R` read-only,
`D` destructive (preview, then `yes` + `revision`). All writes take `dry_run`.
Times accept `2026-12-20T14:30` or a full ISO instant. Local booking times use
the explicit endpoint zone, the inferred flight airport zone, then the trip
zone. Other times use the trip zone. Results carry both `*_at` (UTC) and
`*_local`. Use `allow_duplicate` when intentionally adding another copy
with `reservations_add` or `flights_track`.

| Area | Tools |
| --- | --- |
| Session | `whoami` R, `profile_show` R, `profile_update` |
| Trips | `trips_list` R (`when`: upcoming/current/past/all), `trips_show` R, `trips_context` R, `trips_create` (title, destination, start, end, currency, timezone; creates days), `trips_update`, `trips_delete` D, `trips_export` R (`json`/`ics`/`markdown`; CLI `--out`) |
| Days | `days_list` R, `days_add` (after), `days_update` (title, notes), `days_remove` D |
| Places | `places_search` R (query; biased to the trip destination), `places_list` R (day/list/unscheduled), `places_add` (name or search result, day, time, category, notes, `private`), `places_update`, `places_move` (day, position), `places_visit` (visited, cost), `places_remove` D |
| Lists | `lists_list` R, `lists_create`, `lists_delete` D |
| Reservations | `reservations_list` R (type), `reservations_show` R (with files + flight status), `reservations_add` (type, title, provider, confirmation, start, end, from, to, cost, currency, notes, metadata, `private`, `files[]`), `reservations_update` (expense_ids[] replaces ticket links for this booking, null metadata keys remove them), `reservations_remove` D, `reservations_import` (items[], `file`, dedupe; preview by default, `yes` to commit) |
| Flights | `flights_status` R (number, date), `flights_list` R (trip), `flights_track` (trip, number, date -> flight reservation filled from the lookup) |
| Money | `expenses_list` R, `expenses_show` R, `expenses_add` (title, amount, currency, category, subcategory, payer or payers[], reservation_ids[], date, split mode equal/exact/percent/shares/as_paid, with[], values[], notes, `files[]` receipts), `expenses_update`, `expenses_remove` D, `balances` R (net per member + fewest-payments suggestion), `settle_up`, `settlements_list` R, `budget_show` R, `budget_set`, `spend_summary` R (by category/day/person/payer, converted to trip currency) |
| Files | `files_list` R (kind, reservation, expense, place), `files_add` (file, kind, links, note), `files_update` (links, kind, note, name), `files_get` R (CLI `--out`), `files_remove` D |
| Receipts | `receipts_add` (expense or expense_ids[], files[]) adds links to new or existing receipts; `receipts_list` R |
| Checklist | `checklist_list` R, `checklist_add` (titles[]), `checklist_check` (item, done), `checklist_remove` D |
| Notes | `notes_show` R, `notes_set` (trip or day) |
| People | `members_list` R, `invites_list` R, `invites_create` (email, role), `invites_revoke` D, `share_link` (create/rotate) |
| Only you | `personal_list` R, `personal_hide`, `personal_override`, `personal_restore` |
| Guides | `guides_search` R, `guides_show` R, `guides_copy` (guide -> trip) |
| History | `visited_list` R, `visited_add`, `visited_remove` D |
| Feed | `updates` R (since), `agenda` R (days) |
| Batch | `apply` (steps[]) |
| Local only (CLI + stdio bridge, never sent to the Worker) | `documents_read` R (path -> text + candidates) |

Map each tool onto what the Worker really stores (budget, visited/cost on
places, split tables). If a concept has no backing column, add the smallest
REST route + migration for it rather than faking it in the tool layer. Drop a
tool only if the product truly has no such thing, and say so in the PR.

## 7. Documents -> reservations

`wanderer documents parse FILE...` (local, offline, no network):

1. Extract text: `.pdf` via `pdftotext -layout` (Homebrew formula depends on
   `poppler`; without it, a clear error naming the install command), `.eml`
   (MIME, quoted-printable/base64, prefer `text/html` JSON-LD then
   `text/plain`), `.html`, `.ics`, `.pkpass` (`unzip -p x.pkpass pass.json`),
   `.txt`/`.md`. Images: no local OCR -> `{needs_reader:true}`.
2. Structured sources first: schema.org JSON-LD (`FlightReservation`,
   `LodgingReservation`, `RentalCarReservation`, `TrainReservation`,
   `FoodEstablishmentReservation`, `EventReservation`), ICS `VEVENT`s, pkpass
   boarding-pass fields.
3. Then text heuristics: flight numbers (`[A-Z0-9]{2}\s?\d{1,4}` near IATA
   airport codes and a date), PNR/confirmation codes, check-in/check-out
   pairs, pick-up/drop-off, totals with currency.
4. Output `{file, kind, text, candidates:[{type, title, provider,
   confirmation_code, start_at, end_at, start_location, end_location, cost,
   currency, metadata, confidence: high|medium|low, evidence}]}`.
   `--text` prints only the extracted text (for piping to a model).

`wanderer documents import FILE... --trip T [--yes] [--kind confirmation]`:
parse, upload each file as an attachment, call `reservations_import` with the
candidates and the attachment id. Without `--yes` it prints the preview
(what would be created, what is a duplicate). `--items JSON` replaces the
parsed candidates (an assistant's corrected reading). Low-confidence
candidates are shown but only imported with `--include-low`.

Assistant path (works for a remote Grok bot with no local files): the model
reads the document itself, then calls `reservations_import` with `items` and
`file` (`content_base64` or `url`). Through the stdio bridge a local assistant
calls `documents_read` with a path, corrects the candidates, then
`reservations_import` with `file: {path}`. The bridge only reads document and
image extensions, and refuses hidden files, hidden folders and the CLI's
settings folder for paths an assistant sends.

Receipts: same idea. `wanderer expenses add --title Dinner --amount 84.20
--file receipt.heic` attaches the photo (HEIC/PNG -> JPEG via `sips` on
macOS, shrunk under the upload limit). An assistant that can see the photo
fills the fields.

## 8. MCP details

- Remote: `https://wanderer-api.yoinklabs.dev/mcp`, `Authorization: Bearer wnd_...`.
  This is what a Grok bot uses (xAI remote MCP tool: server URL + bearer) —
  verify the current xAI field names when writing the README example.
- Local: `wanderer mcp` (stdio bridge; resolves `{path}` file arguments, adds
  `documents_read`, forwards the rest).
- `instructions` returned by `initialize` (keep under ~1200 chars): start with
  `trips_list` or `trips_context`; references accept names; times are in the
  trip's timezone unless they carry an offset; use `apply` for multi-step
  edits; destructive tools return a preview — show it, then resend with
  `yes` and `revision`; to file a booking document call
  `reservations_import`; poll `updates` with the returned cursor.
- Tool errors are `isError` text the model can act on (never a stack trace).
- Descriptions say what the tool returns and when to prefer another tool.

## 9. App surfaces

Web (`web/`):
- `/ai` ("Connect AI & CLI", linked from the account menu/Profile):
  enter terminal code -> review name + scope -> approve; list + revoke
  computers and bot tokens; create bot token (name, read-only switch, value
  shown once with copy); copyable MCP configs.
- Bookings: attach/view/remove files on a reservation; file count on the row.
- Expenses: attach/view/remove receipts in the expense dialog; receipt marker
  on the row.
- Files view: kind filter, shows what each file is linked to, relink.
- Overview: "Updates" list from `/v1/updates`.

iOS (`Wanderer/`):
- Profile -> "Connected computers & AI": same flow as web `/ai`.
- Expense editor: add receipt from camera, photo library or Files; thumbnail
  on the row; tap to view.
- Reservation editor/ticket: attach and view files.
- Trip files: kind, linked item, relink, filter.
- Trip tools: Updates list from `/v1/updates`; existing local flight alerts
  keep working.
- Follow `docs/ios-design-language.md`; new Swift files must be in the
  XcodeGen project (`xcodegen generate`); build headless with `xcodebuild`.

## 10. Tests, docs, release

- `worker/test/cli.test.ts`: device flow, bot tokens, scope enforcement,
  the "never" list, name resolution + ambiguity, preview/revision, `apply`,
  `reservations_import` dedupe, attachment links, a non-member is refused by
  every trip tool (loop over the catalog).
- `worker/test/flightWatch.test.ts`: diff -> events, budget exhausted -> no
  call, `/v1/updates` visibility (another user's private flight never shows).
- `cli/test/*.test.mjs`: flag parsing (repeatable, stdin), credentials file,
  document parsers against small fixtures in `cli/test/fixtures/` (synthetic,
  no real PNRs or names).
- `cli/README.md` (install, login, every command group, documents, MCP
  clients incl. Grok, remote MCP), root `README.md` ("What is built",
  "Deliberately not built" stays truthful, repo layout), `worker/README.md`,
  `CHANGELOG.md` Unreleased.
- `.github/workflows/wanderer-cli-release.yml` + `cli/release/*` mirroring
  split; package `@yoinklabs/wanderer-cli`, binary `wanderer`, formula
  `yoink-labs/tap/wanderer` (depends on `node`, `poppler`). Needs the repo
  secret `HOMEBREW_TAP_TOKEN` — a human step; do not block on it.

## 11. Rollout order (after merge approval)

1. `wrangler d1 migrations apply wanderer --remote` (migration 0007).
2. Deploy the Worker (cron trigger included).
3. Web deploys; iOS ships on merge to `main` and tolerates the new routes
   being absent (404 -> hide the section).

## 12. Hosts (Split's convention)

| Piece | Split | Wanderer |
| --- | --- | --- |
| Web app, approve a computer | `split.yoinklabs.dev/ai` | `wanderer.yoinklabs.dev/ai` |
| API + MCP | `split-api.yoinklabs.dev` | `wanderer-api.yoinklabs.dev` |

`worker/wrangler.jsonc` gains a second custom-domain route,
`wanderer-api.yoinklabs.dev`, next to the existing `api.yoinklabs.dev`. Both
serve the same Worker. The CLI, the MCP docs and the setup snippets use
`wanderer-api.yoinklabs.dev`. `api.yoinklabs.dev` stays as a permanent alias:
installed iOS builds, the web app and existing share/invite links
(`APP_SHARE_BASE_URL`) point at it. Moving the iOS and web API base URL to the
new host is a follow-up after the new domain is live in production, never
before. `/device` on the Worker points people to `wanderer.yoinklabs.dev/ai`.

## 13. Headless install (a bot's own VM)

A bot such as the Grok bot must be able to install and run the CLI by itself
on a Linux VM, with no Homebrew, no browser and no person at the keyboard.

- **Platforms:** macOS and Linux, Node >= 22.18, zero npm dependencies. No
  code path may require a macOS tool. `sips` (HEIC/PNG -> JPEG) and
  `osascript` are optional: without them the CLI uploads the file as it is
  (the Worker accepts JPEG, PNG, HEIC, WebP and PDF) or reports a clear error.
  `pdftotext` and `unzip` are optional and named in the error when missing
  (`apt-get install -y poppler-utils unzip`).
- **Release asset** is an `npm pack` tarball of `cli/` (explicit `files`
  allowlist), published on the public `yoink-labs/Wanderer` release as
  `wanderer-cli-X.Y.Z.tgz` plus a stable copy `wanderer-cli.tgz`. Homebrew
  uses the same tarball.
- **Install, three ways:**
  - `brew install yoink-labs/tap/wanderer`
  - `npm install -g https://github.com/yoink-labs/Wanderer/releases/latest/download/wanderer-cli.tgz`
  - `curl -fsSL https://raw.githubusercontent.com/yoink-labs/Wanderer/main/cli/install.sh | sh`
    (checks Node, downloads the tarball, verifies the published SHA-256,
    installs under `~/.local/share/wanderer`, links `~/.local/bin/wanderer`;
    no sudo; `WANDERER_VERSION` pins a version).
- **Sign in without a browser:**
  - `WANDERER_TOKEN=wnd_...` in the environment (a bot token minted in the
    app at `/ai`), nothing written to disk; or
  - `wanderer login --token-stdin` saves a bot token read from stdin (never
    from a flag, so it stays out of shell history and process lists); or
  - `wanderer login --no-open` prints the code and waits while the owner
    approves it on their phone.
- **Agent ergonomics:** `wanderer guide` prints the same workflow text as the
  MCP `instructions` plus the command list, so a bot can learn the tool from
  the binary. Every command works non-interactively: no prompts, `--json`
  everywhere, stable exit codes, preview/`--yes` instead of confirmation
  questions. `wanderer doctor --json` reports what is missing.
- A CI job runs the CLI tests on `ubuntu-latest` as well as macOS.
