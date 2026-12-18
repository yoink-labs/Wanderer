// THE tool catalog. CLI help, CLI flag parsing, MCP tools/list and the
// Worker's argument validation all read these definitions, so they cannot drift.

const text = (description, maxLength = 200) => ({ type: 'string', description, minLength: 1, maxLength });
const clearable = (description, maxLength = 2000) => ({ type: 'string', description: description + ' Send "" to clear.', maxLength });
const enumeration = (description, values) => ({ type: 'string', description, enum: values });
const number = (description, extra = {}) => ({ type: 'number', description, ...extra });
const flag = description => ({ type: 'boolean', description });
const strings = (description, item = text('Value.'), max = 50) => ({ type: 'array', description, items: item, minItems: 1, maxItems: max });

const ref = (what, extra = '') => text(`${what}: full id, a unique id prefix (6+ characters), or a unique case-insensitive name.${extra}`);
const trip = ref('Trip', ' ledgerly:ID looks up an exact Ledgerly ID. "next" picks your soonest upcoming or current trip. The CLI fills this from `wanderer use`.');
const day = ref('Day', ' Also a 1-based day number or a YYYY-MM-DD date.');
const place = ref('Stop (place)');
const reservation = ref('Booking (reservation)');
const expense = ref('Expense');
const expense_ids = { ...strings('Expense references. On update, replace this record’s expense links. Use [] to unlink all.', expense, 100), minItems: 0 };
const member = ref('Trip member or expense guest', ' Also "me", a display name or an email.');
const list = ref('List');
const fileRef = ref('File (attachment)', ' Matches the file name.');
const time = (description, zone = 'trip timezone') => text(description + ' "2026-12-20T14:30" uses the ' + zone + '. An ISO time with Z or an offset is used as is.', 40);
const date = description => ({ ...text(description + ' YYYY-MM-DD.', 10), pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const currency = { ...text('Three-letter currency code, e.g. EUR. Defaults to the trip currency.', 3), pattern: '^[A-Za-z]{3}$' };
const amount = number('Amount in major units, e.g. 84.20.', { minimum: 0, maximum: 100_000_000 });

// The one source for these lists: the tools below and the Worker's REST validation both use them.
export const RESERVATION_TYPES = ['flight', 'lodging', 'car', 'restaurant', 'train', 'other'];
export const PLACE_CATEGORIES = ['sight', 'food', 'lodging', 'activity', 'transport', 'shopping', 'note'];
export const EXPENSE_CATEGORIES = ['food', 'lodging', 'transport', 'flights', 'activities', 'shopping', 'other'];
export const SPLIT_MODES = ['equal', 'exact', 'percent', 'shares'];
export const ATTACHMENT_KINDS = ['receipt', 'confirmation', 'ticket', 'boarding_pass', 'insurance', 'id', 'document'];
/** Largest file sent inline as content_base64 (decoded), kept separate from the image response limit. */
export const INLINE_FILE_BYTES = 5_000_000;
export const INLINE_IMAGE_BYTES = 1024 * 1024;

/** A file to upload. Exactly one source. `path` only works through the local CLI or `wanderer mcp`. */
export const fileInput = {
  type: 'object',
  description: 'A file: {"path":"~/x.pdf"} (local CLI/`wanderer mcp` only), {"content_base64":"...","name":"x.pdf"} (≤ 5 MB), {"url":"https://..."} (public https, fetched by Wanderer), or {"attachment_id":"..."} for a file already on the trip.',
  properties: {
    path: text('Local path, drive:FILE_ID or gmail:MESSAGE_ID[:ATTACHMENT_ID]. Google requires local gws and explicit opt-in for stdio MCP.', 4096),
    content_base64: { type: 'string', description: 'Base64 file contents, at most 5 MB decoded. Larger files: url, or a path through the CLI.', minLength: 4, maxLength: Math.ceil(INLINE_FILE_BYTES / 3) * 4 },
    url: { ...text('Public https URL to fetch.', 2000), pattern: '^https://' },
    attachment_id: text('A file already uploaded to this trip.', 80),
    name: text('File name, e.g. booking.pdf.', 180),
    mime_type: text('Content type, e.g. application/pdf.', 100),
  },
  additionalProperties: false,
};
export const coverInput = {
  ...fileInput,
  description: 'Public trip image. Choose one source, e.g. {"url":"https://..."}, {"content_base64":"..."} (up to 5 MB), {"attachment_id":"..."} from this trip, or {"path":"photo.jpg"} through the local CLI or stdio MCP. Anyone with the cover URL can view the copy.',
  properties: {
    ...fileInput.properties,
    name: text('Optional image file name, e.g. Terranea.jpg.', 180),
    mime_type: text('Optional image content type, e.g. image/jpeg.', 100),
    attachment_id: text('Exact image attachment ID from files_list on this trip.', 80),
    content_base64: { ...fileInput.properties.content_base64, description: 'Image bytes in base64, up to 5 MB decoded.' },
  },
  oneOf: ['url', 'content_base64', 'attachment_id', 'path'].map(key => ({ required: [key] })),
};
const files = description => ({ type: 'array', description, items: fileInput, minItems: 1, maxItems: 10 });

const dryRun = { dry_run: flag('Validate and show the requests that would be made, without changing anything.') };
const confirm = {
  yes: flag('Apply the change. Without it you get a preview and a revision.'),
  revision: text('Revision from the preview. Required with yes.', 64),
};

const lookup = flag('Fill missing address and coordinates using the name, address and trip location. Skipped on dry runs.');
const placeFields = {
  name: text('Stop name.', 200),
  day,
  time: text('Start time: "14:30" on the stop\'s day, or a full local/ISO time.', 40),
  end_time: text('End time, same formats as time.', 40),
  category: enumeration('Category.', PLACE_CATEGORIES),
  notes: clearable('Notes.'),
  address: clearable('Address.', 500),
  lat: number('Latitude.', { minimum: -90, maximum: 90 }),
  lng: number('Longitude.', { minimum: -180, maximum: 180 }),
  website: clearable('Website.', 500),
  phone: clearable('Phone.', 60),
  list,
};

const tags = { ...strings('Activity tags.', text('Tag', 64), 20), minItems: 0 };
const provenance = { tags, source: clearable('Recommendation source.'), recommended_by: clearable('Recommended by.', 200) };
export const PLACE_STATUSES = ['planned', 'suggested', 'maybe', 'dismissed'];
const statusFilter = enumeration('Place status.', [...PLACE_STATUSES, 'all']);
const { day: _day, time: _time, end_time: _end, ...suggestionFields } = placeFields;

const reservationFields = {
  departure_timezone: text('IANA zone for start, e.g. America/New_York. Defaults to the flight airport zone when known, otherwise the trip zone.', 64),
  arrival_timezone: text('IANA zone for end, e.g. America/Los_Angeles. Defaults to the flight airport zone when known, otherwise the trip zone.', 64),
  important_note: clearable('Short note visible on the ticket. Other notes stay in details.', 180),
  type: enumeration('Booking type. Finer kinds (bus, ferry, tour, event, insurance) go in metadata.subtype.', RESERVATION_TYPES),
  title: text('Title, e.g. "BA 123 London → Lisbon" or the hotel name.', 200),
  provider: clearable('Airline, hotel, company.', 200),
  confirmation: clearable('Confirmation / PNR code.', 100),
  start: time('Start (departure, check-in, pick-up).', 'departure zone'),
  end: time('End (arrival, check-out, drop-off).', 'arrival zone'),
  from: clearable('Start location (airport, address).', 500),
  to: clearable('End location.', 500),
  cost: number('Cost.', { minimum: 0, maximum: 100_000_000 }),
  currency,
  notes: clearable('Notes.'),
  metadata: {
    type: 'object',
    description: 'Extra fields: flight_number, flight_date, airline, seat, cabin, terminal, gate, passengers[], address, phone, booking_url, subtype. Merged on update. Set a key to null to remove it.',
    maxProperties: 40,
  },
};

const expenseFields = {
  title: text('What it was for.', 200),
  amount,
  currency,
  category: enumeration('Category. Flights is shorthand for transport with subcategory flights.', EXPENSE_CATEGORIES),
  subcategory: enumeration('Flights sets the transport category. Use none to clear the subcategory.', ['flights', 'none']),
  payer: member,
  external_payer: text('Outside payer name. Covers the full amount unless external_payer_amount is supplied.', 100),
  external_payer_amount: number('Part paid by external_payer. The member in payer (default me) pays the rest.', { exclusiveMinimum: 0 }),
  payers: {
    type: 'array', minItems: 1, maxItems: 50,
    description: 'Replace payments with exact contributions totaling amount. Each entry has amount and either payer (member or guest) or external_payer (name), plus optional payment_method. Only the member-funded amount is shared using split, with and values.',
    items: { type: 'object', properties: { payer: member, external_payer: text('Outside payer.', 100), payment_method: clearable('How this contribution was paid, e.g. paycheck deduction or Visa 1234. Never enter a full card number.', 100), amount },
      required: ['amount'], oneOf: [{ required: ['payer'] }, { required: ['external_payer'] }], additionalProperties: false },
  },
  card_label: clearable('Card nickname or last four only. Shared with trip members.', 100),
  reimbursement: enumeration('Full outside reimbursement. Pending and reimbursed charges do not create member debt.', ['none', 'pending', 'reimbursed']),
  reservation: text('Shared booking reference, or "none" to unlink. Payments replace the planned cost.', 200),
  reservation_ids: { ...strings('All shared bookings for this expense, e.g. both legs of a return ticket. Send [] to unlink all.', reservation, 100), minItems: 0 },
  passenger: clearable('Passenger name.', 100),
  ticket_number: clearable('Ticket number, including leading zeros.', 100),
  exchanged_ticket_number: clearable('Previous ticket exchanged for this one.', 100),
  credit_reference: clearable('Airline eCredit reference.', 100),
  credit_applied: number('Credit used. Enter only the new cash charge in amount.', { minimum: 0 }),
  credit_issued: number('Credit issued for later use. Does not change cash paid.', { minimum: 0 }),
  date: text('When: YYYY-MM-DD or a time (trip timezone).', 40),
  split: enumeration('Defaults to equal. With as_paid, each payer covers their own payment and nobody owes a balance.', [...SPLIT_MODES, 'as_paid']),
  with: strings('Who shares it (member references). Defaults to every member and expense guest.', member),
  values: { type: 'array', description: 'One number per `with` member: amounts for exact, percentages for percent, weights for shares.', items: { type: 'number', minimum: 0 }, minItems: 1, maxItems: 50 },
  notes: clearable('Notes.'),
  place,
};

/** readOnly: R in the spec. destructive: preview -> yes + revision. local: runs in the CLI, never sent to the Worker. */
function op(name, description, properties = {}, required = [], { readOnly = false, destructive = false, local = false, openWorld = false } = {}) {
  const props = readOnly ? properties : { ...properties, ...(destructive ? confirm : {}), ...dryRun };
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: props, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: readOnly, openWorldHint: openWorld },
    ...(local ? { local: true } : {}),
  };
}
const R = { readOnly: true };
const D = { destructive: true };

export const tools = [
  // Session
  op('whoami', 'Who this token belongs to: user id, email, display name, token name and scope.', {}, [], R),
  op('profile_show', 'Your profile: name, email, home currency, units, language.', {}, [], R),
  op('profile_update', 'Change your display name, home currency, units or language.', {
    display_name: text('Display name.', 80), currency, units: enumeration('Units.', ['metric', 'imperial']), locale: text('Language code, e.g. en.', 10),
  }),

  // Trips
  op('trips_list', 'List your trips with dates, destination and your role. Use trips_context for one trip in depth.', {
    when: enumeration('Filter by time. Defaults to all.', ['upcoming', 'current', 'past', 'all']),
  }, [], R),
  op('trips_show', 'One trip\'s fields (dates, destination, currency, timezone, budget, share link) and its days.', { trip }, ['trip'], R),
  op('trips_context', 'Everything about one trip in one compact call: days with stops, bookings with files and live flight status, money summary, checklist, members and your private layer. Start here before editing a trip.', { trip }, ['trip'], R),
  op('trips_create', 'Create a trip. Days are created from the start and end dates.', {
    title: text('Trip title.', 200), destination: text('Destination.', 200), start: date('First day.'), end: date('Last day.'),
    ledgerly_id: clearable('Ledgerly trip ID.', 120),
    travelers: { type: 'array', description: 'Replace the list of non-account traveler names. Use guests_add separately for balances. No invitations or account access.', items: text('Traveler name.', 100), maxItems: 100 },
    currency, timezone: text('IANA timezone, e.g. Europe/Lisbon. Defaults to UTC.', 64), notes: text('Trip notes.', 20000), budget: number('Spending target in the trip currency.', { minimum: 0 }),
  }, ['title']),
  op('trips_update', 'Change a trip\'s title, destination, dates (days follow), currency, timezone, notes, budget or cover photo.', {
    trip, cover: coverInput, title: text('Trip title.', 200), destination: clearable('Destination.', 200), start: date('First day.'), end: date('Last day.'),
    ledgerly_id: clearable('Ledgerly trip ID.', 120),
    travelers: { type: 'array', description: 'Replace the list of non-account traveler names. Use guests_add separately for balances. No invitations or account access.', items: text('Traveler name.', 100), maxItems: 100 },
    currency, timezone: text('IANA timezone.', 64), notes: clearable('Trip notes.', 20000), budget: number('Spending target, 0 to clear.', { minimum: 0 }),
  }, ['trip'], { openWorld: true }),
  op('trips_delete', 'Delete a trip and everything in it (owner only). Returns a preview first.', { trip }, ['trip'], D),
  op('trips_export', 'Export a trip as json (the full bundle), ics (calendar of bookings and timed stops) or markdown (readable itinerary). Returns {filename, mime_type, content}.', {
    trip, format: enumeration('Defaults to markdown.', ['json', 'ics', 'markdown']),
  }, ['trip'], R),

  // Days
  op('days_list', 'List a trip\'s days with number, date, title, notes and stop count.', { trip }, ['trip'], R),
  op('days_add', 'Insert a day after another (default: at the end). Later days shift by one and the trip end date follows.', {
    trip, after: day, title: text('Day title.', 200), notes: text('Day notes.', 20000),
  }, ['trip']),
  op('days_update', 'Set a day\'s title or notes.', { trip, day, title: clearable('Day title.', 200), notes: clearable('Day notes.', 20000) }, ['trip', 'day']),
  op('days_remove', 'Remove a day. Its stops become unscheduled, later days shift back and the end date follows.', { trip, day }, ['trip', 'day'], D),

  // Places
  op('places_search', 'Search OpenStreetMap for a place. With trip, the search is biased to the trip destination. Returns name, address, lat, lng to pass to places_add.', {
    query: text('What to look for.', 180), trip,
  }, ['query'], { readOnly: true, openWorld: true }),
  op('places_list', 'List stops, in order, optionally for one day, one list, or unscheduled only. Includes your private stops.', {
    trip, day, list, status: statusFilter, category: placeFields.category, tags,
    tags_mode: enumeration('Match any (default) or all tags.', ['any', 'all']), unscheduled: flag('Only stops not on a day.'),
  }, ['trip'], R),
  op('places_add', 'Add a stop to a day (or unscheduled). Set lookup to fill the address and coordinates from a place search. private stops are only visible to you.', {
    trip, ...placeFields, ...provenance, status: enumeration('Defaults to planned.', ['planned', 'suggested']), lookup, private: flag('Only you see this stop.'),
  }, ['trip', 'name']),
  op('places_update', 'Change a stop\'s fields. Works on suggestions, shared stops and your private stops.', { trip, place, lookup, ...placeFields, ...provenance, status: enumeration('Place status.', PLACE_STATUSES), add_tags: tags, remove_tags: tags }, ['trip', 'place']),
  op('suggestions_add', 'Load recommendations, skipping existing names in any status.', {
    trip, list, lookup,
    suggestions: { type: 'array', minItems: 1, maxItems: 25, items: {
      type: 'object', properties: { ...suggestionFields, ...provenance }, required: ['name'], additionalProperties: false,
    } },
  }, ['trip', 'suggestions']),
  op('suggestions_vote', 'Set or clear your vote on a suggestion.', {
    trip, place, vote: enumeration('Your vote.', ['up', 'down', 'clear']),
  }, ['trip', 'place', 'vote']),
  op('suggestions_comments_list', 'Read suggestion comments oldest first.', { trip, place }, ['trip', 'place'], R),
  op('suggestions_comment_add', 'Comment on a suggestion.', {
    trip, place, body: text('Comment text.', 2000),
  }, ['trip', 'place', 'body']),
  op('suggestions_comment_delete', 'Delete your comment, or any comment as trip owner.', {
    trip, place, comment: text('Comment id or unique prefix (6+ characters).'),
  }, ['trip', 'place', 'comment'], D),
  op('suggestions_promote', 'Add a suggestion to a day or omit day to save to Ideas.', {
    trip, place, day, time: placeFields.time,
  }, ['trip', 'place']),
  op('suggestions_dismiss', 'Hide a suggestion or restore it.', {
    trip, place, restore: flag('Restore to suggested.'),
  }, ['trip', 'place']),
  op('tags_list', 'Count tags across all places or one status.', { trip, status: statusFilter }, ['trip'], R),
  op('places_move', 'Move a stop to another day (or "none" to unschedule) and/or position (1 = first).', {
    trip, place, day: text('Target day (number, date, name or id), or "none".', 200), position: { type: 'integer', minimum: 1, maximum: 1000, description: '1-based position on the day.' },
  }, ['trip', 'place']),
  op('places_visit', 'Mark a stop visited (or not). With cost, also records an expense linked to the stop.', {
    trip, place, visited: flag('Defaults to true. false clears it.'), cost: amount, currency, payer: member,
  }, ['trip', 'place']),
  op('places_remove', 'Permanently delete a shared stop, private stop or suggestion. Use suggestions_dismiss to hide instead.', { trip, place }, ['trip', 'place'], D),

  // Lists
  op('lists_list', 'List the trip\'s named lists with planned stop and suggestion counts.', { trip }, ['trip'], R),
  op('lists_create', 'Create a named list for unscheduled stops.', { trip, title: text('List title.', 200) }, ['trip', 'title']),
  op('lists_delete', 'Delete a list. Its stops stay on the trip without a list.', { trip, list }, ['trip', 'list'], D),

  // Reservations
  op('reservations_list', 'List bookings in time order, with local departure and arrival times and file counts. Includes your private bookings.', {
    trip, type: enumeration('Only this type.', RESERVATION_TYPES),
  }, ['trip'], R),
  op('reservations_show', 'One booking in full: fields, metadata, linked files and live flight status (cached).', { trip, reservation }, ['trip', 'reservation'], R),
  op('reservations_add', 'Add a booking. Attach confirmation files with files. For a flight, set metadata.flight_number and flight_date (or use flights_track). To file a booking document you have read, prefer reservations_import (dedupes).', {
    trip, ...reservationFields, expense_ids, allow_duplicate: flag('Confirm a possible duplicate.'), private: flag('Only you see this booking.'), files: files('Confirmation, ticket or boarding pass files to attach.'),
  }, ['trip', 'title']),
  op('reservations_update', 'Edit a booking. Set expense_ids on shared bookings without changing links to other bookings.', { trip, reservation, ...reservationFields, expense_ids }, ['trip', 'reservation']),
  op('reservations_remove', 'Delete a booking (shared or private).', { trip, reservation }, ['trip', 'reservation'], D),
  op('reservations_import', 'File bookings read from a confirmation document. Returns a preview (would create / duplicates) unless yes is set. Duplicates (same confirmation code, flight + date, or title + start) are skipped. Pass the document as file to keep it with the booking.', {
    trip,
    items: { type: 'array', minItems: 1, maxItems: 50, description: 'Bookings: [{type, title, provider, confirmation, start, end, from, to, cost, currency, notes, metadata}]. Times as in reservations_add.', items: { type: 'object', properties: reservationFields, required: ['title'], additionalProperties: false } },
    file: fileInput,
    kind: enumeration('Kind for the uploaded file. Defaults to confirmation.', ATTACHMENT_KINDS),
    yes: flag('Create the bookings. Without it you get a preview.'),
  }, ['trip', 'items']),

  // Flights
  op('flights_status', 'Live status of one flight (AeroDataBox, shared cache; may be stale when the free monthly budget is used up). Times are UTC.', {
    number: { ...text('Flight number, e.g. BA123.', 10), pattern: '^[A-Za-z0-9 -]{3,10}$' }, date: date('Departure date (local).'),
  }, ['number', 'date'], { readOnly: true, openWorld: true }),
  op('flights_list', 'Live status for every flight booking on a trip.', { trip }, ['trip'], { readOnly: true, openWorld: true }),
  op('flights_track', 'Add a flight booking from just a number and date: looks the flight up and fills airports, times, terminal and airline.', {
    trip, number: { ...text('Flight number, e.g. BA123.', 10), pattern: '^[A-Za-z0-9 -]{3,10}$' }, date: date('Departure date (local).'),
    allow_duplicate: flag('Confirm a possible duplicate.'),
    confirmation: clearable('Confirmation / PNR code.', 100), seat: text('Seat.', 10), private: flag('Only you see this booking.'),
  }, ['trip', 'number', 'date'], { openWorld: true }),

  // Money
  op('expenses_list', 'List expenses, newest first, with payer name, split and receipt count.', {
    trip, category: enumeration('Only this category.', EXPENSE_CATEGORIES), payer: member, external_payer: expenseFields.external_payer,
  }, ['trip'], R),
  op('expenses_show', 'One expense with per-person shares and receipts.', { trip, expense }, ['trip', 'expense'], R),
  op('expenses_add', 'Record an expense and how it is split. Attach receipt photos or PDFs with files.', {
    trip, ...expenseFields, files: files('Receipts to attach.'),
  }, ['trip', 'title', 'amount']),
  op('expenses_update', 'Change an expense. Changing the amount of a multi-payer expense requires new payments. Shares are calculated on member contributions.', { trip, expense, ...expenseFields }, ['trip', 'expense']),
  op('expenses_remove', 'Delete an expense. Its receipts stay on the trip and keep any other links.', { trip, expense }, ['trip', 'expense'], D),
  op('balances', 'Net balance per member (positive = is owed) and the fewest payments that settle everyone up. Amounts in the trip currency as recorded.', { trip }, ['trip'], R),
  op('settle_up', 'Record a payment from one member to another.', {
    trip, from: member, to: member, amount, currency, note: text('Note.', 500), date: text('When (default now).', 40),
  }, ['trip', 'from', 'to', 'amount']),
  op('settlements_list', 'List recorded payments between members.', { trip }, ['trip'], R),
  op('budget_show', 'The trip budget, total spent (converted to the trip currency) and what is left.', { trip }, ['trip'], R),
  op('budget_set', 'Set the trip\'s spending target in the trip currency. 0 clears it.', { trip, amount }, ['trip', 'amount']),
  op('spend_summary', 'Spending grouped by category, day, person or payer, converted to the trip currency (free FX rates from Frankfurter).', {
    trip, by: enumeration('Defaults to category.', ['category', 'day', 'person', 'payer']),
  }, ['trip'], { readOnly: true, openWorld: true }),

  // Files
  op('files_list', 'List the trip\'s files with kind, size and what each is linked to.', {
    trip, kind: enumeration('Only this kind.', ATTACHMENT_KINDS), reservation, expense, place,
  }, ['trip'], R),
  op('files_add', 'Upload a file to the trip and optionally link it to a booking, expense or stop.', {
    trip, file: fileInput, kind: enumeration('What it is. Defaults to document.', ATTACHMENT_KINDS), reservation, expense, expense_ids, place, note: text('Note.', 2000), name: text('File name.', 180),
  }, ['trip', 'file']),
  op('files_update', 'Relink, rename or re-kind a file. "none" unlinks.', {
    trip, file: fileRef, kind: enumeration('Kind.', ATTACHMENT_KINDS),
    expense_ids, reservation: text('Booking reference, or "none".', 200), expense: text('Expense reference, or "none".', 200), place: text('Stop reference, or "none".', 200),
    note: clearable('Note.'), name: text('File name.', 180),
  }, ['trip', 'file']),
  op('files_get', 'Get a file: images up to 1 MiB come back as image content; other files and larger images as a signed link valid for one hour. CLI: --out PATH saves it.', { trip, file: fileRef }, ['trip', 'file'], R),
  op('files_remove', 'Delete a file.', { trip, file: fileRef }, ['trip', 'file'], D),

  // Receipts
  op('receipts_add', 'Attach receipts to expense or expense_ids. Reusing an attachment keeps its other links.', { trip, expense, expense_ids, files: files('Receipts.') }, ['trip', 'files']),
  op('receipts_list', 'List receipts, for one expense or the whole trip.', { trip, expense }, ['trip'], R),

  // Checklist
  op('checklist_list', 'List checklist items with done state.', { trip }, ['trip'], R),
  op('checklist_add', 'Add one or more checklist items.', { trip, titles: strings('Item titles.', text('Item.', 300)) }, ['trip', 'titles']),
  op('checklist_check', 'Tick or untick an item.', { trip, item: ref('Checklist item'), done: flag('Defaults to true.') }, ['trip', 'item']),
  op('checklist_remove', 'Delete a checklist item.', { trip, item: ref('Checklist item') }, ['trip', 'item'], D),

  // Notes
  op('notes_show', 'Trip notes, or one day\'s notes.', { trip, day }, ['trip'], R),
  op('notes_set', 'Replace (or append to) the trip notes or a day\'s notes.', {
    trip, day, text: { type: 'string', description: 'Notes text. "" clears.', maxLength: 20000 }, append: flag('Append on a new line instead of replacing.'),
  }, ['trip', 'text']),

  // People
  op('guests_add', 'Add a guest by name for expense splits and settlements. No account, invitation or trip access. Separate from travelers.', { trip, name: text('Guest name.', 100) }, ['trip', 'name']),
  op('members_list', 'List trip members and expense guests with their roles.', { trip }, ['trip'], R),
  op('invites_list', 'List invitations sent for the trip.', { trip }, ['trip'], R),
  op('invites_create', 'Invite someone by email (editor or viewer). Sends an email when email is configured; returns the link either way.', {
    trip, email: text('Email.', 254), role: enumeration('Defaults to editor.', ['editor', 'viewer']),
  }, ['trip', 'email']),
  op('invites_revoke', 'Revoke an invitation by id or email.', { trip, invite: text('Invite id or email.', 254) }, ['trip', 'invite'], D),
  op('share_link', 'The trip\'s public read-only link. rotate turns the old link off and makes a new one (owner only).', { trip, rotate: flag('Make a new link.') }, ['trip']),

  // Only you
  op('personal_list', 'Your private layer on a trip: hidden items, your own versions of shared items, private stops and bookings.', { trip }, ['trip'], R),
  op('personal_hide', 'Hide a shared stop or booking for you only (the group plan is unchanged).', { trip, place, reservation, hidden: flag('Defaults to true. false unhides.') }, ['trip']),
  op('personal_override', 'Keep your own version of a shared stop or booking (only you see it).', {
    trip, place, reservation, fields: { type: 'object', description: 'Replacement fields, e.g. {"notes":"my seat 14C"} or {"start_time":"..."}.', minProperties: 1, maxProperties: 30 },
  }, ['trip', 'fields']),
  op('personal_restore', 'Drop your hide/override on a shared stop or booking.', { trip, place, reservation }, ['trip']),

  // Guides
  op('guides_search', 'Search public Wanderer guides.', { query: text('Search text.', 100) }, [], R),
  op('guides_show', 'One guide and its places.', { guide: ref('Guide') }, ['guide'], R),
  op('guides_copy', 'Copy a guide\'s places into a trip, onto a day or into a new list named after the guide.', { guide: ref('Guide'), trip, day }, ['guide', 'trip']),

  // History
  op('visited_list', 'Countries and cities you have marked visited.', {}, [], R),
  op('visited_add', 'Mark a country (and optionally a city, year) visited.', {
    country: { ...text('Two-letter country code, e.g. PT.', 2), pattern: '^[A-Za-z]{2}$' }, city: text('City.', 100), year: { type: 'integer', minimum: 1900, maximum: 2100, description: 'Year of the visit.' },
  }, ['country']),
  op('visited_remove', 'Remove a visited entry by id, or by country code (+ city).', { visited: text('Entry id or country code.', 80), city: text('City.', 100) }, ['visited'], D),

  // Feed
  op('updates', 'What changed: flight changes (delay, gate, terminal, cancellation, landed), bookings starting within 24h, check-outs today, newest first. Without since: the newest updates of the last 7 days. Pass the returned cursor as since next time to get only newer ones; when has_more is true, call again right away.', {
    since: text('The cursor from the previous call (or an ISO time); only newer updates.', 120), trip, limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Most updates to return. Defaults to 50; has_more says there are more.' },
  }, [], R),
  op('agenda', 'Upcoming items across your trips in time order: flights (with cached status), check-ins/outs, other bookings and timed stops, in local and UTC time.', {
    days: { type: 'integer', minimum: 1, maximum: 90, description: 'How far ahead. Defaults to 14.' }, trip,
  }, [], R),

  // Batch
  op('apply', 'Run up to 25 tool calls in order in one request; stops at the first error and returns per-step results. A later step can use an earlier result with "$1.id" (step 1\'s id) or "$2.created.0.id".', {
    steps: {
      type: 'array', minItems: 1, maxItems: 25, description: 'Steps: [{"tool":"places_add","arguments":{...}}].',
      items: { type: 'object', properties: { tool: text('Tool name.', 60), arguments: { type: 'object' } }, required: ['tool'], additionalProperties: false },
    },
  }, ['steps']),

  // Local only: runs in the CLI or `wanderer mcp`, never on the server.
  op('documents_read', 'Read a local booking document (PDF, .eml, .html, .ics, .pkpass, .txt) on this computer: returns its text and candidate bookings with confidence and evidence. Correct the candidates, then call reservations_import with items and file {"path": ...}. Images return needs_reader: look at the image yourself.', {
    path: text('Local file path.', 4096),
  }, ['path'], { readOnly: true, local: true }),
];

export const serverTools = tools.filter(tool => !tool.local);

/** MCP `initialize` instructions and the start of `wanderer guide`. Keep under ~1200 characters. */
export const instructions = [
  'Wanderer plans trips: days with stops, bookings and their files, expenses and receipts, flights and updates.',
  'Use suggestions_add for recommendations. All members can use suggestions_vote, suggestions_comments_list and suggestions_comment_add. places_list defaults to planned stops including Ideas. Filter by status and tags, use tags_list for counts, suggestions_promote to plan, suggestions_dismiss to hide or restore.',
  'Start with trips_list, then trips_context for the trip you work on.',
  'References accept names: trips, days (number or date), stops, bookings, expenses, members ("me", name, email) and files can be given by title, id or id prefix; an ambiguous name returns candidates to choose from.',
  'Bookings use endpoint zones inferred from flight airports or set explicitly. Other times use the trip zone. Z and offsets take precedence.',
  'Use apply for multi-step edits; a later step can use "$1.id".',
  'Destructive tools return a preview: show it, then resend with yes and the revision. Any write accepts dry_run.',
  'To file a booking document, read it (documents_read when local), then call reservations_import with items and the file.',
  'Poll updates with the returned cursor to keep someone informed about flight changes.',
].join(' ');
