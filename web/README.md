# Wanderer for the web

The trip sidebar links to each section and itinerary day. On smaller screens,
use the section picker and the itinerary day picker. Day and booking links
open the matching entry directly, including after a refresh.

Overview shows the trip cover, up to four booking previews, travelers, trip
notes and named saved-place lists. Open a preview to see its full ticket.
Overview and Itinerary both offer a map. Wide screens show it automatically
for trips with pins or flights. Whole trip includes unscheduled stops. A day
with no pins or mapped flights falls back to the whole trip. Flight paths
use offline [OurAirports coordinates](https://ourairports.com/data/) and
illustrate the route. Reduce Motion holds the plane still.

Suggestions has its own map that follows the current status, search and filters.
Choose an address or Show on map to focus a pin. Editors can save missing
locations or change them for the whole trip. Saved photos take priority.
When a selected search result identifies a Wikimedia Commons image file,
the suggestion can use that image and link to its source. Otherwise a category
icon fills the space. Nearby pins on all planner maps group into counts as
you zoom out. Select a count to see the individual locations.

Stops and locations lists each stop and booking endpoint. Whole trip numbers
stops across days. Day views use the itinerary’s day numbers. Select a location
to zoom to it. Locate accepts coordinates or a place search and keeps your
choice in this tab only. Exact saved addresses can supply a booking pin
when they match one unambiguous location.

Select any stop or pin to open its details and edit notes. Times use the
trip timezone for stops and each airport's timezone for flight reservations.
Dotted lines connect stops in itinerary order. Travel labels
estimate walking at 4.5 km/h from great-circle distances and say so explicitly.
Missing coordinates, photos, hours, or addresses stay absent.

Place search is user-triggered through the Worker, with a shared 1.1-second
upstream lease and seven-day D1 cache. Nominatim is a free, donated service with
no autocomplete; see its [usage policy](https://operations.osmfoundation.org/policies/nominatim/).
`PLACE_SEARCH_URL` can switch the upstream endpoint. Photos retain their source,
author and license in optional place fields. Existing iOS clients ignore these
additional fields and keep using the same records and endpoints.

Stack: Vite, React, TypeScript, React Router, Clerk, Leaflet with
OpenStreetMap tiles. No Tailwind, no UI kit — one CSS token sheet.

## Bookings, budget and files

Bookings, Budget and Files use the full workspace. Recognized IATA codes
supply flight time zones offline. Each endpoint can be overridden. Other
locations default to the trip zone. Only the important note is shown on
the ticket. Open Details for routine notes and linked payments.

A shared booking contributes its planned cost until a payment is linked.
Choose Record payment on the booking, or expand an existing expense in
Budget, select Edit expense and choose the bookings. A return ticket can
cover both flights. It counts once and replaces both estimates, even for
a partial payment. For an exchange, enter
the new cash charge and record any eCredit separately. The original
payment stays in the ledger.

In Share, owners and editors can invite an editor or viewer by email,
withdraw a pending invitation, or add travelers by name for tickets and
payments. Name-only travelers have no trip access and also work on guest
trips. Link a placeholder to an existing member or select it when sending
an invitation. The link takes effect on verified acceptance. Review affected
entries when removing someone. Keep history unchanged, transfer it or leave
it unassigned. Only owners can remove account members. Reset the public link separately if needed.

Under Paid by, choose Add payer for each additional contribution. Choose
a trip member or Someone else for a named outside payer. The first payer
covers the remainder. Split only the portion paid by members. Choose
As paid if each person already paid their own share.
Trip settings links to Share and lets you edit the Ledgerly ID. A pending reimbursement
remains out of pocket until marked reimbursed. Both reimbursement states
and external payments are excluded from group settlement. The web budget
flags amounts it excludes in other currencies.

Link one receipt to several expenses in Files or choose an existing
receipt on an expense. Unlinking one keeps the other links intact.
The eye button opens PDFs, common images, email text, plain text and
calendar files in the workspace. Scroll continuously through numbered
PDF pages. Only nearby pages render as you read. The original file can be downloaded
from the preview. Uploads support up to 10 MB. For Gmail and Drive
imports, see [Google receipts](../cli/README.md#google-receipts).

## Run locally

```bash
cd worker
npm install
npx wrangler d1 migrations apply wanderer --local
npx wrangler dev --ip 127.0.0.1 --port 8787 --infer-origin-from-routes=false \
  --var ENVIRONMENT:test --var ALLOW_TEST_AUTH:true
```

In another terminal:

```bash
cd web
npm install
cp .env.example .env.local   # or use the values below
npm run dev
```

`web/.env.local` for the local Worker:

```dotenv
VITE_USE_TEST_AUTH=1
VITE_API_URL=http://127.0.0.1:8787
VITE_WANDERER_TEST_TOKEN=test:webuser|web@example.com
```

The Worker accepts `test:` tokens only when it is running with
`ENVIRONMENT=test` and `ALLOW_TEST_AUTH=true`. Production builds must leave
`VITE_USE_TEST_AUTH` unset and use Clerk.

## Production

Live at **https://wanderer.yoinklabs.dev** (and
`https://wanderer-trips.yoinklabs.workers.dev`). Both are Cloudflare Workers
static assets, configured in `web/wrangler.jsonc`.

```dotenv
VITE_API_URL=https://api.yoinklabs.dev
VITE_CLERK_PUBLISHABLE_KEY=pk_live_Y2xlcmsueW9pbmtsYWJzLmRldiQ
```

Clerk must allow the deployed origin before sign-in works (Clerk dashboard →
Domains / allowed origins). Guest planning works without it. The Worker's
`WEB_ORIGINS` already lists the live origins for CORS.

Build with `npm run build`; deploy with `npx wrangler deploy` from `web/`.

## What is here

- Sign-in through Clerk, plus guest trips kept in `localStorage`.
- Home with search, trip covers, countdowns and guides.
- Trip workspace: days, places, route map, day notes, drag-free reordering,
  private stops and per-person overrides, bookings with live AeroDataBox
  status, budgets and splits, checklist, notes and sharing.
- Offline read cache of the last bundle per trip; writes resume on retry.
- Print stylesheet, `.ics` download and Google Maps route links.

`npm run build` runs `tsc --noEmit` first, so a type error fails the build.

## Sign-in UI

`/sign-in/*` and `/sign-up/*` embed Clerk in Wanderer's photo/form layout.
The provider's `appearance` and `localization` props set the theme and app
name in code; Apple, Google, email, verification and recovery stay with Clerk.
The required free-plan Clerk attribution remains visible. Theme changes follow
the site's light/dark toggle and system preference.

Run `npm test` (Node 22.18+ for native TypeScript loading) for the auth return
path checks and `npm run build` for TypeScript and the production bundle. Check
the forms at 390px and desktop widths in both themes. The production Clerk key
rejects localhost origins; test the real flows on the deployed origin.
