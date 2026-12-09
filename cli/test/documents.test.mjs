import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readDocument, toImportItem } from '../lib/documents/index.mjs';
import { extract } from '../lib/documents/extract.mjs';
import { parseDate, totalAmount, confirmationCode } from '../lib/documents/candidates.mjs';

const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));
const hasPdftotext = spawnSync('pdftotext', ['-v'], { stdio: 'ignore' }).error === undefined;

test('email: JSON-LD flight from a quoted-printable HTML part beats text heuristics', async () => {
  const result = await readDocument(fixture('flight-confirmation.eml'), { trusted: true });
  assert.equal(result.kind, 'eml');
  assert.match(result.text, /Subject: Your booking ZZQ7XK – London to Lisbon/);
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.candidates[0], {
    confirmation_code: 'ZZQ7XK', cost: 184.2, currency: 'EUR', confidence: 'high', evidence: 'JSON-LD FlightReservation',
    type: 'flight', title: 'XY123 LHR → LIS', provider: 'Example Air', start_at: '2026-12-20T09:00:00+00:00', end_at: '2026-12-20T11:35:00+00:00',
    start_location: 'London Heathrow (LHR)', end_location: 'Lisbon (LIS)',
    metadata: { flight_number: 'XY123', flight_date: '2026-12-20', airline: 'Example Air', seat: '14C', passengers: ['Test Traveler'] },
  });
  const item = toImportItem(result.candidates[0]);
  assert.equal(item.confirmation, 'ZZQ7XK');
  assert.equal(item.start, '2026-12-20T09:00:00+00:00');
  assert.equal(item.metadata.source, 'cli-import');
  assert.equal(item.confidence, undefined);
});

test('html JSON-LD @graph lodging, ICS events and pkpass boarding passes', async () => {
  const html = await readDocument(fixture('hotel-page.html'), { trusted: true });
  assert.equal(html.candidates[0].type, 'lodging');
  assert.equal(html.candidates[0].title, 'Casa Synthetic Porto');
  assert.equal(html.candidates[0].confirmation_code, 'LR55120');
  assert.match(html.text, /See you soon & safe travels/);

  const ics = await readDocument(fixture('trip.ics'), { trusted: true });
  assert.equal(ics.candidates[0].type, 'flight');
  assert.equal(ics.candidates[0].start_at, '2026-12-26T08:15:00Z');
  assert.equal(ics.candidates[0].metadata.flight_number, 'XY789');

  const pass = await readDocument(fixture('boarding.pkpass'), { trusted: true });
  assert.equal(pass.candidates[0].title, 'XY789 OPO → MAD');
  assert.equal(pass.candidates[0].metadata.seat, '3A');
  assert.equal(pass.candidates[0].confidence, 'high');
});

test('text heuristics find flights, stays, codes and totals', async () => {
  const flight = await readDocument(fixture('flight-itinerary.txt'), { trusted: true });
  assert.equal(flight.candidates.length, 1);
  assert.equal(flight.candidates[0].title, 'XY456 LIS → OPO');
  assert.equal(flight.candidates[0].start_at, '2026-12-23T14:10');
  assert.equal(flight.candidates[0].confirmation_code, 'QX9TST');
  const hotel = await readDocument(fixture('hotel-confirmation.txt'), { trusted: true });
  assert.deepEqual(
    { ...hotel.candidates[0], evidence: undefined },
    { type: 'lodging', title: 'Hotel Synthetic Lisboa', confirmation_code: 'HS48213', start_at: '2026-12-20T15:00', end_at: '2026-12-23T11:00', cost: 360, currency: 'EUR', confidence: 'medium', evidence: undefined },
  );
  assert.equal(parseDate('Sunday, December 20, 2026'), '2026-12-20');
  assert.equal(parseDate('20/12/2026'), '2026-12-20');
  assert.equal(parseDate('a decision on 5 2026'), undefined);
  assert.deepEqual(totalAmount('Grand total: 1.234,56 EUR'), { cost: 1234.56, currency: 'EUR' });
  assert.deepEqual(totalAmount('Total $84.20'), { cost: 84.2, currency: 'USD' });
  assert.equal(confirmationCode('Booking confirmed. Confirmation code: AB12CD'), 'AB12CD');
});

test('images need a reader; PDFs use pdftotext with a clear hint when it is missing', { skip: !hasPdftotext && 'pdftotext not installed' }, async () => {
  const image = await readDocument(fixture('receipt.jpg'), { trusted: true });
  assert.equal(image.needs_reader, true);
  const pdf = await readDocument(fixture('hotel-booking.pdf'), { trusted: true });
  assert.equal(pdf.candidates[0].confirmation_code, 'RL7781Z');
  assert.equal(pdf.candidates[0].title, 'Hotel Synthetic Madrid');
});

test('a missing pdftotext names the install command', async () => {
  const run = () => ({ error: Object.assign(new Error('nope'), { code: 'ENOENT' }) });
  await assert.rejects(extract(fixture('hotel-booking.pdf'), { run }), /apt-get install -y poppler-utils/);
});
