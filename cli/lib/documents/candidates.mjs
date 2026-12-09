// Reservation candidates from extracted documents: structured data first
// (schema.org JSON-LD, ICS events, boarding passes), then text heuristics.
// Each candidate carries a confidence and the evidence it came from, so a
// person or their assistant can check it before importing.
import { icsDate } from './extract.mjs';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const NOT_AIRPORTS = new Set(['THE', 'AND', 'FOR', 'YOU', 'PNR', 'REF', 'USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'MXN', 'BRL', 'SEK', 'NOK', 'DKK', 'TAX', 'VAT', 'FEE', 'NON', 'ALL', 'ONE', 'WAY', 'SEAT', 'ROW', 'GATE', 'DEP', 'ARR', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN', 'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'NEW', 'BAG', 'KG', 'CAR', 'ID', 'TEL', 'FAX', 'PDF', 'NOT', 'ARE', 'HAS', 'OUR', 'ANY', 'ADT', 'CHD', 'INF', 'ETA', 'ETD', 'UTC', 'GMT', 'CET', 'EST', 'PST', 'BST']);
const SYMBOLS = { '$': 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY' };

const monthOf = word => {
  const lower = word.toLowerCase();
  const month = MONTHS[lower.slice(0, 4)] ?? MONTHS[lower.slice(0, 3)];
  // Only real month words: "Dec", "December", "Sept" - not "decision".
  return month && /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*$/.test(lower) && (lower.length <= 4 || 'january february march april may june july august september october november december'.includes(lower)) ? month : undefined;
};
const pad = n => String(n).padStart(2, '0');
const str = value => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : undefined) || undefined;
const name = value => (Array.isArray(value) ? name(value[0]) : typeof value === 'string' ? value : value && typeof value === 'object' ? str(value.name) ?? str(value.iataCode) : undefined);
const types = item => [].concat(item?.['@type'] ?? []).map(String);
const clean = row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)));

/** A schema.org / free-text date-time -> ISO with offset, or local "YYYY-MM-DDTHH:mm", or a date. */
export function normalizeTime(value) {
  const text = str(value);
  if (!text) return undefined;
  const iso = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (iso) {
    if (!iso[2]) return iso[1];
    return iso[3] ? `${iso[1]}T${iso[2]}:00${iso[3] === 'Z' ? 'Z' : iso[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}` : `${iso[1]}T${iso[2]}`;
  }
  const date = parseDate(text);
  const time = parseClock(text);
  return date ? (time ? `${date}T${time}` : date) : undefined;
}

/** "20 Dec 2026", "Dec 20, 2026", "2026-12-20", "20/12/2026", "Sunday, 20 December 2026". */
export function parseDate(text) {
  let m = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  for (const found of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})\b/g)) {
    const month = monthOf(found[2]);
    if (month) return `${found[3]}-${pad(month)}-${pad(found[1])}`;
  }
  for (const found of text.matchAll(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/g)) {
    const month = monthOf(found[1]);
    if (month) return `${found[3]}-${pad(month)}-${pad(found[2])}`;
  }
  m = text.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/);
  if (m) {
    let [day, month] = [Number(m[1]), Number(m[2])];
    if (month > 12 && day <= 12) [day, month] = [month, day];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${m[3]}-${pad(month)}-${pad(day)}`;
  }
  return undefined;
}

export function parseClock(text) {
  const m = text.match(/\b(\d{1,2})[:.h](\d{2})\s*([AaPp]\.?[Mm]\.?)?(?!\d)/);
  if (!m) return undefined;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  if (m[3]) {
    const pm = m[3][0].toLowerCase() === 'p';
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  return hour < 24 && minute < 60 ? `${pad(hour)}:${pad(minute)}` : undefined;
}

function money(item) {
  const price = item.totalPrice ?? item.price;
  const spec = price && typeof price === 'object' ? price : null;
  const value = Number(String(spec?.price ?? spec?.value ?? price ?? '').replace(/[^\d.]/g, ''));
  const currency = str(spec?.priceCurrency ?? item.priceCurrency);
  return Number.isFinite(value) && value > 0 ? { cost: value, currency } : {};
}

function place(value) {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  const code = str(value.iataCode);
  const label = str(value.name);
  const address = typeof value.address === 'string' ? value.address
    : value.address ? [value.address.streetAddress, value.address.addressLocality, value.address.addressCountry?.name ?? value.address.addressCountry].filter(x => typeof x === 'string').join(', ') : undefined;
  if (code && label) return `${label} (${code})`;
  return code ?? label ?? address;
}

// --- Structured sources -----------------------------------------------------------

export function fromJsonLd(items) {
  const out = [];
  for (const item of items) {
    const kind = types(item).find(t => /Reservation$/.test(t));
    if (!kind) continue;
    const target = item.reservationFor ?? {};
    const confirmation = str(item.reservationNumber) ?? str(item.reservationId);
    const evidence = `JSON-LD ${kind}`;
    const base = { confirmation_code: confirmation, ...money(item), confidence: 'high', evidence };
    if (kind === 'FlightReservation') {
      const airline = target.airline ?? {};
      const code = str(airline.iataCode) ?? '';
      const number = str(target.flightNumber) ?? '';
      const flight = (number.startsWith(code) ? number : code + number).replace(/\s/g, '').toUpperCase();
      const from = target.departureAirport ?? {};
      const to = target.arrivalAirport ?? {};
      const start = normalizeTime(target.departureTime);
      out.push(clean({
        ...base, type: 'flight',
        title: `${flight || 'Flight'}${from.iataCode && to.iataCode ? ` ${from.iataCode} → ${to.iataCode}` : ''}`,
        provider: name(airline), start_at: start, end_at: normalizeTime(target.arrivalTime),
        start_location: place(from), end_location: place(to),
        metadata: clean({
          flight_number: flight || undefined, flight_date: start?.slice(0, 10), airline: name(airline),
          seat: str(item.reservedTicket?.ticketedSeat?.seatNumber) ?? str(item.airplaneSeat), passengers: item.underName ? [name(item.underName)].filter(Boolean) : undefined,
          terminal: str(target.departureTerminal), gate: str(target.departureGate), booking_url: str(item.url ?? item.modifyReservationUrl),
        }),
      }));
    } else if (kind === 'LodgingReservation') {
      out.push(clean({
        ...base, type: 'lodging', title: name(target) ?? 'Stay', provider: name(item.provider ?? item.broker),
        start_at: normalizeTime(item.checkinTime ?? item.checkinDate), end_at: normalizeTime(item.checkoutTime ?? item.checkoutDate),
        start_location: place({ address: target.address }) ?? place(target),
        metadata: clean({ address: place({ address: target.address }), phone: str(target.telephone), booking_url: str(item.url) }),
      }));
    } else if (kind === 'RentalCarReservation') {
      out.push(clean({
        ...base, type: 'car', title: name(target) ?? `${name(item.provider) ?? 'Rental'} car`, provider: name(item.provider ?? target.rentalCompany),
        start_at: normalizeTime(item.pickupTime), end_at: normalizeTime(item.dropoffTime),
        start_location: place(item.pickupLocation), end_location: place(item.dropoffLocation),
      }));
    } else if (kind === 'TrainReservation' || kind === 'BusReservation' || kind === 'BoatReservation') {
      const number = str(target.trainNumber ?? target.busNumber);
      const from = target.departureStation ?? target.departureBusStop ?? target.departureBoatTerminal;
      const to = target.arrivalStation ?? target.arrivalBusStop ?? target.arrivalBoatTerminal;
      out.push(clean({
        ...base, type: kind === 'TrainReservation' ? 'train' : 'other',
        title: [str(target.trainName ?? target.busName) ?? name(item.provider), number].filter(Boolean).join(' ') || (kind === 'TrainReservation' ? 'Train' : 'Trip'),
        provider: name(item.provider ?? target.provider),
        start_at: normalizeTime(target.departureTime), end_at: normalizeTime(target.arrivalTime),
        start_location: place(from), end_location: place(to),
        metadata: clean({ subtype: kind === 'BusReservation' ? 'bus' : kind === 'BoatReservation' ? 'ferry' : undefined, seat: str(item.reservedTicket?.ticketedSeat?.seatNumber) }),
      }));
    } else if (kind === 'FoodEstablishmentReservation') {
      out.push(clean({
        ...base, type: 'restaurant', title: name(target) ?? 'Restaurant', start_at: normalizeTime(item.startTime), end_at: normalizeTime(item.endTime),
        start_location: place({ address: target.address }), metadata: clean({ party_size: item.partySize, phone: str(target.telephone) }),
      }));
    } else if (kind === 'EventReservation') {
      out.push(clean({
        ...base, type: 'other', title: name(target) ?? 'Event', start_at: normalizeTime(target.startDate), end_at: normalizeTime(target.endDate),
        start_location: place(target.location), metadata: { subtype: 'event' },
      }));
    }
  }
  return out;
}

export function fromIcs(events) {
  return events.map(event => {
    const summary = event.SUMMARY ?? 'Event';
    const flight = summary.match(/\b([A-Z]{2}|[A-Z]\d|\d[A-Z])\s?(\d{1,4})\b/);
    const airports = [...summary.matchAll(/\b([A-Z]{3})\b/g)].map(m => m[1]).filter(code => !NOT_AIRPORTS.has(code));
    const lodging = /hotel|check[- ]?in|stay|lodging|inn\b|hostel|apartment|airbnb/i.test(summary);
    const type = flight && airports.length >= 1 ? 'flight' : lodging ? 'lodging' : 'other';
    const start = icsDate(event.DTSTART);
    return clean({
      type, title: summary, start_at: start, end_at: icsDate(event.DTEND), start_location: event.LOCATION,
      notes: event.DESCRIPTION?.slice(0, 500),
      metadata: type === 'flight' ? clean({ flight_number: (flight[1] + flight[2]).toUpperCase(), flight_date: start?.slice(0, 10) }) : undefined,
      confidence: 'medium',
      evidence: `ICS VEVENT "${summary}"${event.DTSTART_TZID ? ` (times in ${event.DTSTART_TZID})` : ''}`,
    });
  });
}

export function fromPass(pass) {
  const groups = Object.values(pass).filter(v => v && typeof v === 'object' && !Array.isArray(v));
  const fields = groups.flatMap(g => ['headerFields', 'primaryFields', 'secondaryFields', 'auxiliaryFields', 'backFields'].flatMap(k => g[k] ?? []));
  const find = (...patterns) => fields.find(f => patterns.some(p => p.test(`${f.key} ${f.label ?? ''}`)))?.value;
  if (!pass.boardingPass) {
    return [clean({ type: 'other', title: pass.description ?? pass.organizationName ?? 'Pass', provider: pass.organizationName, start_at: normalizeTime(pass.relevantDate), confidence: 'low', evidence: 'pkpass (not a boarding pass)' })];
  }
  const primary = pass.boardingPass.primaryFields ?? [];
  const flight = String(find(/flight/i) ?? '').replace(/\s/g, '').toUpperCase();
  const start = normalizeTime(pass.relevantDate ?? find(/depart|boarding/i));
  const from = str(primary[0]?.value);
  const to = str(primary[1]?.value);
  const isFlight = (pass.boardingPass.transitType ?? 'PKTransitTypeAir') === 'PKTransitTypeAir';
  return [clean({
    type: isFlight ? 'flight' : pass.boardingPass.transitType === 'PKTransitTypeTrain' ? 'train' : 'other',
    title: `${flight || pass.description || 'Boarding pass'}${from && to ? ` ${from} → ${to}` : ''}`,
    provider: pass.organizationName, confirmation_code: str(find(/conf|pnr|booking|record/i)),
    start_at: start, start_location: from, end_location: to,
    metadata: clean({ flight_number: isFlight ? flight || undefined : undefined, flight_date: start?.slice(0, 10), seat: str(find(/seat/i)), gate: str(find(/gate/i)), terminal: str(find(/terminal/i)), passengers: find(/passenger|name/i) ? [String(find(/passenger|name/i))] : undefined }),
    confidence: flight && start ? 'high' : 'medium',
    evidence: 'pkpass boarding pass',
  })];
}

// --- Text heuristics -------------------------------------------------------------------

export function confirmationCode(text) {
  for (const m of text.matchAll(/(?:confirmation|booking|reservation|record locator|PNR)[ \t]*(?:number|code|no\.?|#|ref(?:erence)?|ID)?[ \t]*[:#]?[ \t]*\b([A-Z0-9]{5,10})\b/gi)) {
    if (/\d/.test(m[1]) && m[1] === m[1].toUpperCase()) return m[1];
  }
  return undefined;
}

export function totalAmount(text) {
  const m = text.match(/\b(?:grand total|total(?: price| amount| paid| due| charged)?|amount (?:paid|charged))\b[^\d\n$€£¥]{0,20}?([A-Z]{3}|[$€£¥])?\s?([\d.,']+\d)\s?([A-Z]{3})?/i);
  if (!m) return {};
  let digits = m[2].replace(/'/g, '');
  // "1.234,56" or "1,234.56" or "84,20"
  if (/,\d{2}$/.test(digits)) digits = digits.replace(/\./g, '').replace(',', '.');
  else digits = digits.replace(/,/g, '');
  const cost = Number(digits);
  const symbol = [m[1], m[3]].find(value => value && (SYMBOLS[value] || /^[A-Z]{3}$/.test(value)));
  return Number.isFinite(cost) && cost > 0 ? { cost, currency: SYMBOLS[symbol] ?? (symbol && /^[A-Z]{3}$/.test(symbol) ? symbol : undefined) } : {};
}

export function fromText(text, hints = {}) {
  const out = [];
  const lines = text.split(/\r?\n/);
  const code = confirmationCode(text);
  const total = totalAmount(text);
  const seen = new Set();

  // Flights: a flight number with airport codes and a date close by.
  lines.forEach((line, index) => {
    for (const m of line.matchAll(/\b(?:flight\s*(?:no\.?|number)?\s*:?\s*)?((?:[A-Z]{2}|[A-Z]\d|\d[A-Z]))\s?(\d{1,4})\b/g)) {
      const flight = (m[1] + m[2]).toUpperCase();
      if (seen.has(flight) || /^\d+$/.test(m[1]) || !/flight|depart|arriv|→|->|\b[A-Z]{3}\b/i.test(line + lines[index + 1])) continue;
      const window = lines.slice(Math.max(0, index - 2), index + 4).join('\n');
      const airports = [...new Set([...window.matchAll(/\b([A-Z]{3})\b/g)].map(x => x[1]).filter(c => !NOT_AIRPORTS.has(c) && !flight.startsWith(c)))];
      const date = parseDate(window);
      if (!airports.length && !date) continue;
      seen.add(flight);
      const times = [...window.matchAll(/\b(\d{1,2}[:.h]\d{2}\s*(?:[AaPp]\.?[Mm]\.?)?)(?!\d)/g)].map(x => parseClock(x[1])).filter(Boolean);
      const [from, to] = airports;
      out.push(clean({
        type: 'flight', title: `${flight}${from && to ? ` ${from} → ${to}` : ''}`, confirmation_code: code,
        start_at: date ? (times[0] ? `${date}T${times[0]}` : date) : undefined,
        end_at: date && times[1] ? `${date}T${times[1]}` : undefined,
        start_location: from, end_location: to,
        metadata: clean({ flight_number: flight, flight_date: date, time_note: times[0] ? 'times are local to each airport' : undefined }),
        confidence: from && to && date ? 'medium' : 'low',
        evidence: window.split('\n').filter(l => l.trim()).slice(0, 4).join(' | ').slice(0, 300),
      }));
    }
  });

  // Stays: a check-in / check-out pair.
  const checkIn = text.match(/check[- ]?in\b[^\n]{0,60}/i);
  const checkOut = text.match(/check[- ]?out\b[^\n]{0,60}/i);
  if (checkIn && checkOut && parseDate(checkIn[0]) && parseDate(checkOut[0])) {
    const hotel = text.match(/^.*\b(hotel|hostel|inn|resort|ryokan|apartments?|suites|lodge|guest ?house|B&B)\b.*$/im)?.[0]?.trim();
    const inTime = parseClock(checkIn[0].replace(parseDate(checkIn[0]) ?? '', ''));
    const outTime = parseClock(checkOut[0].replace(parseDate(checkOut[0]) ?? '', ''));
    out.push(clean({
      type: 'lodging', title: (hotel ?? hints.subject ?? 'Stay').slice(0, 120), confirmation_code: code,
      start_at: parseDate(checkIn[0]) + (inTime ? `T${inTime}` : ''), end_at: parseDate(checkOut[0]) + (outTime ? `T${outTime}` : ''),
      ...total, confidence: hotel ? 'medium' : 'low', evidence: `${checkIn[0].trim()} | ${checkOut[0].trim()}`.slice(0, 300),
    }));
  }

  // Cars: a pick-up / drop-off pair.
  const pickUp = text.match(/pick[- ]?up\b[^\n]{0,80}/i);
  const dropOff = text.match(/(?:drop[- ]?off|return)\b[^\n]{0,80}/i);
  if (pickUp && dropOff && parseDate(pickUp[0]) && parseDate(dropOff[0])) {
    const company = text.match(/\b(Hertz|Avis|Europcar|Sixt|Enterprise|Budget|Alamo|National|Thrifty|Dollar|Toyota Rent a Car|Times Car)\b/i)?.[1];
    out.push(clean({
      type: 'car', title: `${company ?? 'Rental'} car`, provider: company, confirmation_code: code,
      start_at: normalizeTime(pickUp[0]), end_at: normalizeTime(dropOff[0]), ...total,
      confidence: company ? 'medium' : 'low', evidence: `${pickUp[0].trim()} | ${dropOff[0].trim()}`.slice(0, 300),
    }));
  }

  // One total on a single-booking document belongs to it.
  if (out.length === 1 && total.cost && out[0].cost === undefined) Object.assign(out[0], total);
  return out;
}

/** Structured candidates win; heuristics fill in only when there are none. */
export function candidatesFor(extracted) {
  const { structured = {}, text = '' } = extracted;
  const structuredCandidates = [
    ...fromJsonLd(structured.jsonld ?? []),
    ...(structured.ics ? fromIcs(structured.ics) : []),
    ...(structured.pass ? fromPass(structured.pass) : []),
  ];
  if (structuredCandidates.length) return structuredCandidates;
  return fromText(text, { subject: structured.email?.subject });
}
