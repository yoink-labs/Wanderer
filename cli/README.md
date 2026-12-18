# Wanderer CLI and MCP

Run a whole Wanderer trip from a terminal or an AI assistant: itinerary,
bookings and their files, receipts and expenses, flights and updates. The same
tools are available three ways:

- `wanderer …` commands (people and scripts)
- `wanderer mcp`, a local stdio MCP server (Claude Desktop, Claude Code, Cursor, Codex)
- the remote MCP endpoint `https://wanderer-api.yoinklabs.dev/mcp` (any MCP client
  that can send a bearer token, including a Grok bot)

The CLI has zero npm dependencies and needs Node 22.18+ on macOS or Linux.
Documents are parsed on your computer; nothing is sent to an AI service by
Wanderer.

## Install

```sh
brew install yoink-labs/tap/wanderer
# or, anywhere with Node:
npm install -g https://github.com/yoink-labs/Wanderer/releases/latest/download/wanderer-cli.tgz
# or, without sudo (installs to ~/.local, verifies the SHA-256):
curl -fsSL https://raw.githubusercontent.com/yoink-labs/Wanderer/main/cli/install.sh | sh
```

`WANDERER_VERSION=0.1.0` pins a version for `install.sh`. Optional tools:
`pdftotext` (PDF documents: `brew install poppler` or
`apt-get install -y poppler-utils`); on macOS `sips` converts HEIC photos and
`osascript` shows notifications. `wanderer doctor` reports what is missing.

## Sign in

```sh
wanderer login                # shows a code; approve it at wanderer.yoinklabs.dev/ai or in the iPhone app
wanderer login --read-only    # this computer can only read
wanderer login --no-open      # do not open a browser (SSH, servers)
wanderer auth status
wanderer logout --yes         # revokes the token on the server too
```

Bots use a **bot token** made in the app (web `/ai` or iPhone → Profile →
Connected computers & AI → Create bot token). It is shown once. Pass it as
`WANDERER_TOKEN=wnd_…` (nothing is written to disk) or save it with
`wanderer login --token-stdin` (it is read from stdin, never from a flag, so it
stays out of shell history and process lists). A token can be read-only or
read/write. No token can approve computers, create or revoke tokens, or delete
the account; `wanderer tokens` opens the web page for that.

Credentials live in `~/.config/wanderer/credentials.json` (mode 0600, bound to
the server that issued them). `WANDERER_API_URL` points at another server
(default `https://wanderer-api.yoinklabs.dev`).

## Run it from a bot's VM

Headless, no browser, no Homebrew, no prompts:

```sh
# 1. Node 22.18+ (example for Debian/Ubuntu; any method works)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
# optional: PDFs
sudo apt-get install -y poppler-utils

# 2. Install the CLI for this user
curl -fsSL https://raw.githubusercontent.com/yoink-labs/Wanderer/main/cli/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"

# 3. Give it the bot token the owner created at wanderer.yoinklabs.dev/ai
export WANDERER_TOKEN=wnd_...            # or: printf %s "$TOKEN" | wanderer login --token-stdin

# 4. Check and learn
wanderer doctor --json
wanderer guide
wanderer trips list --json
```

Every command prints JSON when stdout is not a terminal (or with `--json`),
writes errors to stderr and exits 0 ok, 1 error, 2 usage, 3 not signed in.
Destructive commands return a preview and need `--yes`; any write accepts
`--dry_run`. An ambiguous name exits 1 with `candidates` in the JSON error.

## Everyday use

```sh
wanderer trips list --when upcoming
wanderer use "Japan"                       # default trip (WANDERER_TRIP overrides)
wanderer trips context                     # days, stops, bookings, money, checklist in one call
wanderer places add --name "Senso-ji" --day 2 --time 09:30 --lookup
wanderer places move --place "Senso-ji" --day 3 --position 1
wanderer reservations add --type lodging --title "Hotel Gion" --start 2026-12-01T15:00 --end 2026-12-04T11:00 --file booking.pdf
wanderer flights track --number JL123 --date 2026-12-01
wanderer expenses add --title Dinner --amount 84.20 --with me --with maya --file receipt.heic
wanderer balances
wanderer settle up --from maya --to me --amount 42.10
wanderer trips export --format ics --out japan.ics
wanderer places remove --place "Senso-ji" --yes
```

References take names: trips (title, id prefix or `next`), days (`2`, `day 2`,
`2026-12-02` or the day title), stops, bookings (title, confirmation code or
flight number), expenses, files, lists, and members (`me`, a name or an email).
Times like `2026-12-20T14:30` are in the trip's timezone; an ISO time with `Z`
or an offset is used as is. Results show both `start_at` (UTC) and
`start_local`.

Flags: repeat list flags (`--with maya --with alex`, `--file a.jpg --file b.pdf`)
or pass JSON (`--with '["maya","alex"]'`). `--json-input FILE` (or `-` for
stdin) passes all arguments as one JSON object. `--file -` reads a file from
stdin. Local files must be documents or images: `.pdf .jpg .jpeg .png .heic
.heif .webp .gif .txt .md .html .htm .ics .eml .pkpass`.

### Trip covers

Owners and editors can set the cover from a local image, a direct public
HTTPS URL, or the exact ID of an image returned by `wanderer files list`.

```sh
wanderer trips update --trip California --cover ./Terranea.jpg
wanderer trips update --trip California --cover https://images.example/terranea.jpg
wanderer trips update --trip California --cover '{"attachment_id":"FILE_ID"}'
```

For MCP, pass one source in `trips_update.cover`, such as
`{"url":"https://images.example/terranea.jpg"}`, `{"content_base64":"…"}`,
`{"attachment_id":"FILE_ID"}`, or `{"path":"./Terranea.jpg"}` (local bridge only).
Local and base64 uploads allow 5 MB. URLs and trip files allow 10 MB.
Wanderer accepts JPEG, PNG, WebP, GIF and HEIC/HEIF images.

**Anyone with the cover URL can see the image.** Wanderer publishes a
separate copy, so deleting the original attachment leaves the cover intact.
The update returns `cover_url`. Use `--dry_run` to preview without publishing.

### Command groups

Run `wanderer --help` for the full list and `wanderer COMMAND --help` for flags.

| Group | Commands |
| --- | --- |
| Session | `whoami`, `profile show`, `profile update` |
| Trips | `trips list/show/context/create/update/delete/export` |
| Days | `days list/add/update/remove` |
| Stops | `places search/list/add/update/move/visit/remove`, `lists list/create/delete` |
| Bookings | `reservations list/show/add/update/remove/import` |
| Flights | `flights status/list/track` |
| Money | `expenses list/show/add/update/remove`, `balances`, `settle up`, `settlements list`, `budget show/set`, `spend summary` |
| Files | `files list/add/update/get/remove`, `receipts add/list` |
| Checklist, notes | `checklist list/add/check/remove`, `notes show/set` |
| People | `members list`, `guests add`, `invites list/create/revoke`, `share link` |
| Only you | `personal list/hide/override/restore` |
| Guides, history | `guides search/show/copy`, `visited list/add/remove` |
| Feed | `updates`, `updates --watch [--notify]`, `agenda` |
| Batch | `apply` (up to 25 steps; `"$1.id"` refers to step 1's result) |
| Local | `documents parse`, `documents import`, `documents read` |

## Booking documents

```sh
wanderer documents parse confirmation.eml           # text + candidate bookings with confidence and evidence
wanderer documents parse booking.pdf --text         # only the text, to pipe to a model
wanderer documents import confirmation.eml          # preview: what would be created, what is a duplicate
wanderer documents import confirmation.eml --yes    # upload the file and create the bookings
wanderer documents import scan.jpg --items '[{"type":"lodging","title":"Hotel Gion","start":"2026-12-01T15:00"}]' --yes
```

Parsing is local and offline. Supported: PDF (`pdftotext`), `.eml` (JSON-LD
first, then text), `.html`, `.ics`, Apple Wallet `.pkpass`, `.txt`/`.md`.
schema.org reservations (flight, lodging, car, train, restaurant, event) are
read exactly; otherwise heuristics find flight numbers near airport codes and
dates, confirmation codes, check-in/out and pick-up/drop-off pairs, and
totals. Low-confidence candidates are shown but only imported with
`--include-low`. Images are not OCRed: an assistant that can see the photo
fills in `--items`. Duplicates (same confirmation code, same flight and date,
or same title and start) are skipped.

## Tickets and payments

```sh
wanderer trips update --trip California --ledgerly_id LD-93 --travelers Sam
wanderer use ledgerly:LD-93
wanderer reservations add --title "RDU to LAX" --type flight --confirmation ABC123 --cost 500 \
  --start 2026-12-20T19:07 --departure_timezone America/New_York \
  --end 2026-12-20T22:12 --arrival_timezone America/Los_Angeles --important_note "Seat 14C"
wanderer expenses add --title Airfare --reservation ABC123 --amount 500 --external_payer Work \
  --category flights --passenger Sam --ticket_number 001
wanderer expenses add --title Exchange --reservation ABC123 --amount 61.19 --payer me \
  --category flights --passenger Sam --ticket_number 002 --exchanged_ticket_number 001 \
  --credit_applied 500 --card_label "Visa 1234" --reimbursement pending
wanderer spend summary --by payer
```

`trip_total` includes shared booking estimates until linked expenses replace
them. `spent` in the budget and `total` in spending summaries count cash
payments only. Record just the new charge on an exchange, including zero
for a fully credited fare. Use `credit_issued` and `credit_reference` for
a future eCredit. Outside coverage creates no settlement debt. A full
reimbursement reduces out-of-pocket spend when set to `reimbursed`.
Trip members can read all payment details. Use only a card nickname or last
four. `travelers` replaces the list of names and grants no access.

### Shared expenses and return tickets

```sh
wanderer expenses add --title Fare --amount 306.60 --subcategory flights \
  --reservation_ids '["Outbound","Return"]' \
  --payers '[{"payer":"me","amount":80},{"payer":"Maya","amount":26.60},{"external_payer":"Club","amount":200}]' \
  --with me --with Maya
wanderer reservations update --reservation Return --expense_ids '["Fare","Bag"]'
wanderer reservations update --reservation Return --metadata '{"seat":null}'
wanderer receipts add --expense_ids '["Fare","Bag"]' --file receipt.pdf
wanderer receipts add --expense Upgrade --file '{"attachment_id":"RECEIPT_ID"}'
```

`payers` records who paid. Use a trip member reference in `payer` or a name
in `external_payer` for each contribution. Enter each payer once, with a
positive amount in the expense currency. The amounts must add up to the
total. Send the full list again when changing that total. For one member
and one outside payer, `--payer me --external_payer Club --external_payer_amount 200`
assigns the remainder to the member and returns the same `payers` format.

`with`, `split` and `values` control who owes the member-funded portion.
In the example the fare counts once at $306.60. The members share $106.60
equally, so Maya owes you $26.70. If everyone already paid their own share,
use `--split as_paid` without `--with` or `--values` to record the expense
without creating a debt. Use `spend summary --by payer` for payments
and `--by person` for shares.

Add `payment_method` to any contribution to show how that person paid.
Only use labels safe to share with the trip. When editing the list, omitting
the field keeps the same payer's method. Send `""` to clear it.

```sh
wanderer expenses add --title Airfare --amount 306.60 --with me \
  --payers '[{"payer":"me","amount":56.60,"payment_method":"Paycheck deduction"},{"external_payer":"Work","amount":250,"payment_method":"Corporate card"}]'
```

### Guests and balances

`travelers` is a list of names. Add each person whose balance you want to
track once per trip. Guests receive no invitation or access. New expenses
default to splitting among all members and guests. Use `--with` to select
a subset. Existing expenses keep their original splits.

```sh
wanderer guests add --name Mom
wanderer members list
wanderer expenses add --title Taxi --amount 40 --payer Mom --with Mom --with me
wanderer balances
wanderer settle up --from me --to Mom --amount 20
```

### Booking and receipt links

- `--subcategory flights` sets `transport` with subcategory `flights`.
  `--category flights` is shorthand. Use `--subcategory none` to clear it.
- `reservation_ids` replaces the shared bookings for one expense. On
  `reservations_update`, `expense_ids` replaces just that booking's expenses.
  Linking a fare to both legs replaces both estimates.
- Booking metadata updates merge top-level keys. A JSON `null` removes the
  key and leaves the other keys alone.
- `receipts_add` accepts `expense` or `expense_ids`. Reusing an attachment
  adds links. `files_update --expense_ids` replaces its expense links.
  Pass `[]` to a link list on update to clear those links.

## Google receipts

With the Google Workspace CLI (`gws`) installed and signed in locally with
read access, use the source ID wherever a tool accepts `--file`.

```sh
wanderer receipts add --expense Airfare --file drive:FILE_ID
wanderer files add --reservation ABC123 --file gmail:MESSAGE_ID
wanderer receipts add --expense Exchange --file '{"path":"gmail:MESSAGE_ID:ATTACHMENT_ID","name":"receipt.pdf"}'
```

A message uploads the full original email, including its attachments, to
everyone on the trip. Use the attachment form for just one file. Drive
Docs, Sheets and Slides export as PDFs. The 10 MB attachment limit applies.
Dry runs skip Google. The local MCP bridge accepts the same path syntax
only when launched with `WANDERER_MCP_GOOGLE_FILES=1`. Enable it only for
a trusted assistant as it can copy files the local Google account can read
to a shared trip. Remote MCP has no access to local Google sign-in.

## MCP

### Local (stdio)

```sh
wanderer mcp install --client claude        # prints the Claude Desktop config; --write merges it
wanderer mcp install --client claude-code   # prints the `claude mcp add` command
wanderer mcp install --client cursor --write
wanderer mcp install --client codex --write
```

The local server adds `documents_read` (parse a file on this computer) and
accepts `{"path": "..."}` for any file argument. Covers go inline with the
update. Other files upload through the API first. Assistants can only send
documents and images with the extensions above. The bridge blocks hidden
files and folders and the CLI's own settings folder, even through symlinks.
Paths you type (`--file`, `--cover`, `documents parse`) only need an allowed
extension.

### Remote

Server URL `https://wanderer-api.yoinklabs.dev/mcp`, header
`Authorization: Bearer wnd_…` (a bot token). Streamable HTTP, stateless, JSON
responses. Files are passed as `{"content_base64": …, "name": …}` (up to 5 MB decoded, 7 MB per call)
or `{"url": "https://…"}` (public https only, up to 10 MB, PDF/images/text
types).

Grok (xAI API, remote MCP tool; field names per
[docs.grok.com → Remote MCP tools](https://docs.grok.com/docs/guides/tools/remote-mcp-tools),
checked December 2026). `authorization` becomes the Authorization header;
Wanderer accepts the token with or without `Bearer `:

```json
{
  "type": "mcp",
  "server_url": "https://wanderer-api.yoinklabs.dev/mcp",
  "server_label": "wanderer",
  "server_description": "The user's Wanderer trips: itinerary, bookings, files, expenses, flights and updates",
  "authorization": "wnd_…"
}
```

A JSON-config client:

```json
{ "mcpServers": { "wanderer": { "url": "https://wanderer-api.yoinklabs.dev/mcp", "headers": { "Authorization": "Bearer wnd_…" } } } }
```

The server's `initialize` result carries short instructions, so a model knows
the workflow: start with `trips_list` / `trips_context`, use names, use
`apply` for multi-step edits, confirm destructive previews with `yes` +
`revision`, file booking documents with `reservations_import`, and poll
`updates` with the returned cursor.

## Keeping someone up to date

The API checks flights departing in the next two days every 30 minutes (within
the free AeroDataBox budget) and records changes: delays, gate and terminal
changes, cancellations, diversions and landings. `wanderer updates` (or the
`updates` tool) returns them with bookings starting within 24 hours and
check-outs today. `wanderer updates --watch --notify` polls every five minutes
(`--interval`, and every `updates` flag such as `--limit` or `--trip`, work
with it). The first call (no `since`) returns the newest updates of the last
week, newest first. A bot then polls `updates` with `since` = the last
`cursor`, and calls again straight away while `has_more` is true. Server push (APNs) and
email alerts are not built yet.

## Develop

```sh
node --test cli/test/*.test.mjs
WANDERER_API_URL=http://127.0.0.1:8787 cli/bin/wanderer --help
```

Releases: bump `cli/release/version.json` and `cli/package.json` together and
merge to `main`; `.github/workflows/wanderer-cli-release.yml` tags
`wanderer-cli-vX.Y.Z`, publishes `wanderer-cli-X.Y.Z.tgz`, `wanderer-cli.tgz`
and their `.sha256` files on the Wanderer release, and updates the
`yoink-labs/tap/wanderer` formula (needs the `HOMEBREW_TAP_TOKEN` repo secret).

## Trip suggestions

Load up to 25 recommendations per call. Existing names, including dismissed
places, are skipped case-insensitively. Use `--lookup` to fill missing addresses
and coordinates. Lookup tries the name with the trip destination, the supplied
address, simpler names and addresses, then the name alone. Dry runs skip
searches. Each suggestion gets a turn before the next round of fallbacks.
For hard-to-find places, split requests into groups of 5–7 to allow more
fallbacks within the 50-second search budget. Check `unresolved` for misses
or items that ran out of time.
Retry an existing suggestion or stop with `wanderer places update --trip Lisbon
--place "Garden cafe" --lookup`. A miss returns `lookup_unresolved: true`.

```sh
wanderer suggestions add --trip Lisbon --suggestions '[{"name":"Garden cafe","category":"food","tags":["coffee","chess"]}]' --dry_run
wanderer places list --trip Lisbon --status suggested --tags coffee --tags chess --tags_mode all
wanderer tags list --trip Lisbon --status suggested
wanderer suggestions vote --trip Lisbon --place "Garden cafe" --vote up
wanderer suggestions comment add --trip Lisbon --place "Garden cafe" --body "Open late"
wanderer suggestions comments list --trip Lisbon --place "Garden cafe"
wanderer suggestions comment delete --trip Lisbon --place "Garden cafe" --comment abc123 --dry_run
wanderer suggestions promote --trip Lisbon --place "Garden cafe" --day 2 --time 10:00
```

Remove `--dry_run` to save. Omit the day and time to save to Ideas.
All members including viewers can vote (`up`, `down`, `clear`) and comment on suggestions.
Writes require a write token and support `--dry_run`. Only the author or trip owner
can delete a comment by id or unique prefix. Preview the deletion first, then
repeat with `--yes` instead of `--dry_run` to confirm. MCP callers send `yes: true`
and the preview's `revision`. List suggestions to see vote totals,
score, your vote and the comment count.

Use `places update --status maybe`, `suggestions dismiss` or
`suggestions dismiss --restore` with a trip and place. The default places
list and exports include only planned stops and Ideas.
