# Wanderer

A trip planner for iOS. Build a day-by-day itinerary, pin every stop on the
map, keep flights, stays, notes and files together, split the costs, and share
the plan.

AI features are intentionally out of scope.

## Stack

| Layer | Choice | Cost |
| --- | --- | --- |
| App | SwiftUI, iOS 18+, XcodeGen | free |
| Backend | Cloudflare Worker + D1 + R2 (`worker/`) | free tier |
| Auth | Clerk production (same Yoink Labs account as yoinklabs.dev): Apple, Google, email codes | free tier |
| Maps & place search | MapKit / MKLocalSearch | free |
| Weather | Open-Meteo | free, no key |
| FX rates | Frankfurter | free, no key |
| Photos | Curated CDN + user uploads | free |
| Email | Resend (invites) | free tier |
| Tips | StoreKit 2 consumables, no third-party SDK | Apple's commission only |

The backend lives at `https://api.yoinklabs.dev` on the Yoink Labs Cloudflare
account.

## What is built

Trip members, including viewers, can vote and comment on suggestions, sort by
top votes, and delete their own comments. Owners can moderate all comments.
Guest discussions are stored locally and copied with the trip at import. Adding a suggestion to the plan hides
its discussion and preserves it if the place returns to Suggestions.

- **iPhone Duo / iPad** — the same SwiftUI app adapts by available width: the
  tab bar becomes a sidebar on a regular-width canvas, Home becomes a grid, and
  the planner puts the itinerary and map side by side. Large accessibility text
  falls back to the single-column map + sheet layout rather than squeezing two
  columns. No device-specific branches.
- **Live flight status** — AeroDataBox through RapidAPI, shared-cached per
  flight and date with a monthly unit budget, attribution, gate/terminal/delay
  chips on booking tickets, and local alerts when a tracked flight changes.
- **Personal layer** — any member can hide a shared stop or booking, save their
  own version of it, or add private stops and bookings that only they see. The
  group plan is never changed. "Only you" in the trip tools lists and restores
  everything.
- **Exports** — native PDF, a calendar `.ics` of timed stops and bookings, and
  per-day Google Maps route links.
- **Fast-enough sync** — the planner re-reads the collaborative rows every 30
  seconds and supports pull-to-refresh, so a tripmate's edit appears without
  reopening the trip.
- **Web app** — `web/`: the same product as a responsive three-pane workspace
  (day rail, itinerary, map) with a single-column phone layout, guest plans,
  offline read cache, private layer, live flight status, budgets, checklist,
  notes, sharing, print, calendar and Google Maps export. Live at
  `https://wanderer.yoinklabs.dev` (Cloudflare Workers static assets).
- **Auth** — Clerk (same Yoink Labs account as yoinklabs.dev): native Sign in
  with Apple, Google (Clerk OAuth, returns to `com.wanderer.ios://callback`),
  or a six-digit emailed code. Team `64PUT29XZ8`, Sign in with Apple entitlement
  in `Wanderer/Resources/Wanderer.entitlements`.
- **Onboarding** — language picker, persisted locale.
- **Home** — smart ordering (in progress / recently opened / up next), combined
  trip-and-guide search, covers, guide carousel, Booking.com stay search,
  travel stats, loading skeletons and a recoverable load error.
- **Planner** — day and whole-trip MapKit views with numbered pins, dotted
  trails and animated flight paths using offline [OurAirports coordinates](https://ourairports.com/data/),
  a draggable sheet, day chips, place rows, booking strips, editable day notes,
  add-place search, place detail, manual arrange, route optimize, pin↔row
  selection sync, travel connectors, pin spreading and a fit-day control.
  Trip map → Stops and locations lists itinerary stops and booking endpoints.
  Tap a location to zoom or choose Locate to match a missing pin with Apple
  Maps or coordinates. These personal pins last while the trip is open.
- **Named lists** — unscheduled places group by list; create/delete in the tray
  and assign from the place sheet.
- **Day management** — insert a day after another or delete one; later days and
  dates shift and the trip end date follows. Deleting a day unschedules its
  places.
- **Visited & cost** — mark a stop visited (swipe or context menu) and record
  what it cost; the row shows both.
- **Trip journal** — a per-trip map and date-grouped timeline of visited stops.
- **Export** — native PDF of the itinerary, bookings and spend, shared with the
  system sheet.
- **Bookings** — flights, lodging, rental cars, trains and other reservations
  with times, confirmation codes, costs and notes, rendered in the trip's
  timezone.
- **Money** — Splitwise-style balances with equal / exact / percentage / share
  splits, settle-up payments, fewest-payments suggestion, budget, per-trip and
  per-person totals, category breakdown and currency conversion. One expense
  can cover several bookings and include payments by members and outside payers.
- **Checklist** — packing/task list with progress and toggles.
- **Share** — owners and editors can invite people by email as editors or
  viewers, withdraw pending invitations, or add travelers by name without
  giving them access. Guest trips also support names. Link a placeholder to an
  existing member or an email invitation. The latter links on verified acceptance.
  Review passengers, payers, shares and settlements before removal. Owners
  can preserve history, transfer entries or leave them unassigned. The read-only public
  link stays active until the owner resets it. Invites use Resend with a Mail
  fallback when email is unconfigured.
- **Nearby ideas** — MapKit local search around the selected day.
- **Files** — private R2 attachments with short-lived signed links. A file
  can be linked to a booking, multiple expenses (receipts) or a stop, and has a kind
  (receipt, confirmation, ticket, boarding pass, insurance, ID, document).
- **CLI and MCP** — `cli/`: the `wanderer` command line and an MCP server
  (local `wanderer mcp`, remote `https://wanderer-api.yoinklabs.dev/mcp`) so a
  person, a script or their own assistant (Claude, Codex, Cursor, a Grok bot)
  can run a whole trip: itinerary, bookings and their files, receipts and
  expenses, flights and an updates feed. Sign-in is a device code approved in
  the app, or a named read-only / read-write bot token. Booking documents
  (PDF, email, HTML, ICS, Wallet passes) are parsed locally and offline. See
  [cli/README.md](cli/README.md).
- **Flight updates** — a free 30-minute Cron Trigger refreshes flights
  departing in the next two days inside the AeroDataBox budget and records
  delays, gate/terminal changes, cancellations, diversions and landings for
  `/v1/updates`.
- **Guides** — searchable public guides and one-tap copy into a trip.
- **Profile** — avatar, stats, language, currency, units, appearance
  (System/Light/Dark), visited countries/cities, sign out, delete account.
- **Travel history** — open History to log dated country, city and region visits,
  review suggested visits from photo metadata, see visited countries on an
  interactive world map, filter by year, and share a map image. The month
  calendar and country totals deduplicate overlapping days. Existing
  account-synced visited places appear on the map alongside new dated visits
  stored locally on the device. The atlas and photo matching work offline.
- **Destination research** — browse country facts, check capital-city weather,
  keep saved countries in custom lists, and save passport issuing countries.
  Entry checks open the IATA Travel Centre.
- **Travel friends** — signed-in travelers connect with one-use invite codes
  and choose whether to share visited-country totals, current country, or planned
  country stays. Friend profiles highlight published stays that overlap. The
  feature needs D1 migration `0006_travel_friends.sql` and the matching API.
- **Tip jar** — the pink "Tip the devs" button on Home and the "Tip the
  devs" row on Profile (guests too): three optional
  consumable tips through StoreKit 2. Prices are whatever the App Store
  returns for the user's storefront. A thank-you card after a tip; cancel
  returns quietly; Ask to Buy shows a pending note and thanks on approval;
  failures show an inline message. Tips unlock nothing. See
  [Tip jar](#tip-jar) for the App Store Connect setup.
- **Guest trips** — created before sign-in, persisted on device, copied into the
  account once and then cleared.
- **Accessibility** — Dynamic Type (including AX sizes), dark mode, VoiceOver
  labels and 44pt targets on the main flows.

## On-device AI (iOS 26 and Apple Intelligence)

Two features run on Apple's Foundation Models framework, entirely on the
phone — nothing is sent anywhere, and both disappear cleanly when the model
is unavailable (older iOS, an ineligible device, or Apple Intelligence off):

- **Plan my day** — Day options → "Plan my day with AI". The model orders the
  stops already on that day plus anything unscheduled, sets start times, and
  explains each pick. It may only use place names it was given, so it cannot
  invent a venue; tapping Apply writes the times back.
- **Suggest a packing list** — in the checklist. Generated items land as normal
  checklist rows you can edit or delete.

Availability is checked at runtime (`SystemLanguageModel.default.availability`)
and the manual planner is never blocked.

## Deliberately not built

- Paywalls, a Pro tier or subscriptions. Wanderer is free; the only
  monetization is the optional tip jar.

- Cloud or third-party AI on our side: no chat assistant, no trip generation
  from a blank prompt, no server-side email or document reading. The
  on-device features above are the only AI Wanderer runs. The CLI parses
  booking documents with local rules on the user's computer; when an assistant
  reads a document or photo through MCP, it is the user's own assistant on
  their own account.
- Server push notifications and email alerts — flight alerts are local
  notifications raised when the app refreshes a tracked flight; the app and
  bots read `/v1/updates`. APNs push and email alerts are follow-ups.
- Hotel/flight price feeds — the AeroDataBox free plan has no commercial-use
  licence; hotel search remains a Booking.com deep link.
- Google Maps / Google Places — MapKit and OpenStreetMap are free; Google Maps
  is used only as an outbound directions link.

## Repo layout

```
Wanderer/                     SwiftUI app (Cloudflare + Clerk only)
  App/                        entry point, root flow, tabs
  Core/Design/                theme, components, haptics
  Core/Models/                Trip, records, language options
  Core/Cloud/                 API client, Clerk session bridge, trip backing
  Core/Stores/                API-backed stores
  Core/Services/              MapKit search, weather, FX, PDF export
  Features/…                  Onboarding, Auth, Trips, Planner, TripTools,
                              TripSettings, Explore, Profile
  Resources/                  asset catalog, app icon
worker/                       Cloudflare Worker + D1 migrations + tests
  src/cli/                    device login, tokens, /v1/cli, /mcp, tool handlers
cli/                          `wanderer` CLI + stdio MCP bridge (zero dependencies)
web/                          Vite + React web app (see web/README.md)
supabase/                     legacy schema and edge function (reference only)
Archive/Supabase/             frozen pre-migration Swift stores (not compiled)
Config/                       App.xcconfig (public API/Clerk values)
project.yml                   XcodeGen source of truth
```

Supabase is **not** linked or used at runtime. Its schema, the edge function
and frozen store copies are kept for reference; the hosted project was left
untouched. The one-off importer remains at `worker/scripts/import-supabase.ts`
and is not part of the app.

## Local setup

```bash
asdf install
xcodegen generate
open Wanderer.xcodeproj
```

`Config/App.xcconfig` already points at the production Worker and the Clerk
publishable key. Copy `Config/App.local.example.xcconfig` to
`Config/App.local.xcconfig` only to target a different backend.

Run tests:

```bash
xcodebuild test -project Wanderer.xcodeproj -scheme Wanderer \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'

cd worker && npm test
```

`WandererTests` covers split/settle-up math, Home search and ordering, planner
geometry, API client shaping/decoding, PDF and calendar export, guest-trip
persistence, and the tip jar's purchase states and StoreKit configuration.

The web app builds independently:

```bash
cd web
npm install
npm run build          # tsc --noEmit + vite build
npm run dev            # http://localhost:5173
```

`web/README.md` covers the local Worker, test auth and production env.

## Travel history data

`scripts/build-travel-atlas.py` builds the offline atlas from the public-domain
[Natural Earth v5.1.2 GeoJSON exports](https://github.com/nvkelso/natural-earth-vector/tree/v5.1.2/geojson).
Pass `ne_50m_admin_0_countries.geojson` and
`ne_10m_populated_places.geojson` to regenerate the bundled resources.

Photo suggestions are approximate. A photo is matched to a country boundary
and, where available, a mapped town within 10 km. Users review the suggestions
before saving. Photo locations and contents are never sent to the Worker.

## Tip jar

`Wanderer/Core/Services/TipJar.swift` (StoreKit 2) and
`Wanderer/Features/Profile/TipJarView.swift`. Two entry points open the same
"Tip the devs" screen, for guests and signed-in users: the pink heart
**Tip the devs** button in the Home top bar, and the **Tip the devs** row on
Profile. Tips are optional and unlock nothing.

The products exist in App Store Connect (consumable, en-US, all territories):

| Product id | Display name | Description | Price |
| --- | --- | --- | --- |
| `dev.yoinklabs.wanderer.tip.small` | Small tip | A small thank-you to the devs. | $0.99 |
| `dev.yoinklabs.wanderer.tip.medium` | Medium tip | Buys the devs a coffee. | $2.99 |
| `dev.yoinklabs.wanderer.tip.large` | Large tip | A big thank-you to the devs. | $4.99 |

The app never hard-codes a price; it shows whatever StoreKit returns for the
user's storefront. **Still to do by a human:** add a review screenshot to each
product and submit them with the first App Store version (in-app purchases
can't be reviewed on their own before the app's first release). Until Apple
returns the products, the screen says "Tips aren't available yet" and the rest
of the app is unaffected. In TestFlight, Apple runs test purchases, so testers
aren't charged; the tip screen says so. If an id changes, update
`TipTier.productID` and `Wanderer/Resources/Wanderer.storekit` together (unit
tests check the ids, names, descriptions and prices match the table above).

Local testing: the Wanderer scheme points at `Wanderer/Resources/Wanderer.storekit`,
so **Run from Xcode** gives working tips in the simulator, with purchases
listed under Debug → StoreKit → Manage Transactions. The prices in that file
exist only for local testing. Launches outside Xcode (simctl, ADE) don't apply
a StoreKit configuration; in Debug builds pass `-uiTipJar config` (and
optionally `-uiTipOutcome thanks|pending|failed|cancel`) to serve the tips
from that file instead, e.g. with `-uiTab profile -uiRoute tipJar` for
screenshots, or `-uiRoute tipSheet` to open the sheet from Home. Release
builds ignore these flags.

## TestFlight

One command archives the app and uploads it to App Store Connect:

```bash
scripts/testflight.sh              # next build number (project.yml + 1)
scripts/testflight.sh 9            # a specific build number
scripts/testflight.sh --skip-tests # skip the simulator unit tests
scripts/testflight.sh --no-upload  # archive and export an .ipa locally only
```

It sets `CURRENT_PROJECT_VERSION` in `project.yml`, runs `xcodegen`, runs the
unit tests (no upload if they fail), archives Release for
`generic/platform=iOS` with automatic signing, then exports with
`scripts/ExportOptions.plist` (`app-store-connect`, `destination: upload`),
which uploads straight to App Store Connect. Commit the `project.yml` and
`Wanderer.xcodeproj` bump afterwards. Logs, the archive and DerivedData go
to `~/Library/Developer/Wanderer-TestFlight/` (outside this folder, whose
File Provider xattrs break codesign).

Signing uses an App Store Connect API key, read from the environment:

| Variable | Default |
| --- | --- |
| `ASC_KEY_ID` | `2VGQN75FV5` |
| `ASC_KEY_PATH` | `~/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8` |
| `ASC_ISSUER_ID` | none: required (Undrift LLC team issuer, from App Store Connect → Users and Access → Integrations) |
| `ASC_ENV_FILE` | `~/.appstoreconnect/asc.env`, sourced if present; put `ASC_ISSUER_ID=…` there once |
| `TEST_DESTINATION` | `platform=iOS Simulator,name=iPhone 17 Pro` |

The key must have cloud signing permission (Admin): with
`23TY3H4W7Z` the export fails with "Cloud signing permission error". No key
material or issuer id is committed. Apple processes an upload for roughly
5–30 minutes before it shows in TestFlight.

## Backend

See `worker/README.md` for routes, local development, deployment and secrets.
Schema changes go in `worker/migrations/` and are applied with:

```bash
cd worker
npx wrangler d1 migrations apply wanderer --remote
npx wrangler deploy
```
