// Local, offline text extraction. No network, no cloud AI.
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { WandererError } from '../client.mjs';

export const INSTALL_HINT = {
  pdftotext: 'Install poppler: `brew install poppler` (macOS) or `sudo apt-get install -y poppler-utils` (Debian/Ubuntu).',
};

const PASS_JSON_LIMIT = 1_000_000;
const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.gif', '.tif', '.tiff']);

function kindOf(path) {
  const ext = extname(path).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.eml') return 'eml';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.ics') return 'ics';
  if (ext === '.pkpass') return 'pkpass';
  if (IMAGE.has(ext)) return 'image';
  return 'text';
}

// --- HTML ----------------------------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', euro: '€', pound: '£', yen: '¥', rarr: '→' };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function jsonLd(html) {
  const out = [];
  for (const match of html.matchAll(/<script[^>]+type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const value = JSON.parse(match[1].trim());
      const stack = Array.isArray(value) ? [...value] : [value];
      while (stack.length) {
        const item = stack.shift();
        if (!item || typeof item !== 'object') continue;
        if (Array.isArray(item['@graph'])) stack.push(...item['@graph']);
        if (item['@type']) out.push(item);
      }
    } catch { /* a broken block is skipped */ }
  }
  return out;
}

function htmlText(html) {
  return decodeEntities(html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' \t ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- Email (MIME) ------------------------------------------------------------------

function splitHeaders(raw) {
  const index = raw.search(/\r?\n\r?\n/);
  const head = index === -1 ? raw : raw.slice(0, index);
  const body = index === -1 ? '' : raw.slice(index).replace(/^\r?\n\r?\n/, '');
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { headers, body };
}

function param(header = '', name) {
  const match = header.match(new RegExp(name + '\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))', 'i'));
  return match ? match[1] ?? match[2] : undefined;
}

function decodeQuotedPrintable(text) {
  const bytes = [];
  const source = text.replace(/=\r?\n/g, '');
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '=' && /^[0-9A-F]{2}$/i.test(source.slice(i + 1, i + 3))) {
      bytes.push(parseInt(source.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(source[i], 'utf8'));
    }
  }
  return Buffer.from(bytes);
}

function decodeBody(body, headers) {
  const encoding = (headers['content-transfer-encoding'] ?? '').toLowerCase();
  if (encoding !== 'base64' && encoding !== 'quoted-printable') return body;
  const bytes = encoding === 'base64' ? Buffer.from(body.replace(/\s/g, ''), 'base64')
    : encoding === 'quoted-printable' ? decodeQuotedPrintable(body) : Buffer.from(body, 'binary');
  const charset = (param(headers['content-type'], 'charset') ?? 'utf-8').toLowerCase();
  try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString('utf8'); }
}

/** Encoded-word subjects: =?utf-8?Q?...?= / =?utf-8?B?...?= */
function decodeWords(value = '') {
  return value.replace(/=\?([^?]+)\?([QB])\?([^?]*)\?=/gi, (_, charset, mode, text) => {
    const bytes = mode.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : decodeQuotedPrintable(text.replace(/_/g, ' '));
    try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString('utf8'); }
  });
}

function parseEmail(raw) {
  const html = [];
  const plain = [];
  const walk = (part, depth = 0) => {
    const { headers, body } = splitHeaders(part);
    const type = (headers['content-type'] ?? 'text/plain').toLowerCase();
    const boundary = param(headers['content-type'], 'boundary');
    if (type.startsWith('multipart/') && boundary && depth < 10) {
      for (const piece of body.split('--' + boundary).slice(1)) {
        if (piece.startsWith('--')) break;
        walk(piece.replace(/^\r?\n/, ''), depth + 1);
      }
      return;
    }
    if ((headers['content-disposition'] ?? '').toLowerCase().startsWith('attachment')) return;
    if (type.startsWith('text/html')) html.push(decodeBody(body, headers));
    else if (type.startsWith('text/plain')) plain.push(decodeBody(body, headers));
  };
  walk(raw.replace(/^﻿/, ''));
  const { headers } = splitHeaders(raw);
  return { subject: decodeWords(headers.subject), from: decodeWords(headers.from), date: headers.date, html, plain };
}

// --- Calendar ------------------------------------------------------------------------

function parseIcs(text) {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events = [];
  let current = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') current = {};
    else if (line === 'END:VEVENT') { if (current) events.push(current); current = null; }
    else if (current) {
      const at = line.indexOf(':');
      if (at < 0) continue;
      const [name, ...params] = line.slice(0, at).split(';');
      const value = line.slice(at + 1).replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
      current[name.toUpperCase()] = value;
      const tzid = params.find(p => p.toUpperCase().startsWith('TZID='));
      if (tzid) current[name.toUpperCase() + '_TZID'] = tzid.slice(5);
    }
  }
  return events;
}

/** ICS date -> ISO (UTC "Z" when given) or local "YYYY-MM-DDTHH:mm". */
export function icsDate(value) {
  const match = value?.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!match) return null;
  const [, y, m, d, h, mi, , z] = match;
  if (!h) return `${y}-${m}-${d}`;
  return z ? `${y}-${m}-${d}T${h}:${mi}:00Z` : `${y}-${m}-${d}T${h}:${mi}`;
}

// --- Zip (pkpass) without unzip ----------------------------------------------------------

function unzipEntry(buffer, wanted) {
  // Find the end-of-central-directory record.
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new WandererError('This .pkpass is not a valid zip file.');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extra = buffer.readUInt16LE(offset + 30);
    const comment = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name === wanted) {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      if (method === 0) return data;
      // A pass.json is small; refuse a zip bomb instead of inflating it.
      if (method === 8) {
        try { return inflateRawSync(data, { maxOutputLength: PASS_JSON_LIMIT }); }
        catch { throw new WandererError('This .pkpass is damaged or its pass.json is too large.'); }
      }
      throw new WandererError('This .pkpass uses an unsupported compression method.');
    }
    offset += 46 + nameLength + extra + comment;
  }
  return null;
}

// --- Entry point ------------------------------------------------------------------------

/** {kind, text, structured: {jsonld, ics, pass, email}} */
export async function extract(path, { run = spawnSync } = {}) {
  const kind = kindOf(path);
  if (kind === 'image') return { kind, text: '', structured: {}, needs_reader: true };
  if (kind === 'pdf') {
    const result = run('pdftotext', ['-layout', '-enc', 'UTF-8', path, '-'], { encoding: 'utf8', maxBuffer: 50_000_000 });
    if (result.error?.code === 'ENOENT') throw new WandererError('pdftotext is not installed. ' + INSTALL_HINT.pdftotext);
    if (result.status !== 0) throw new WandererError('pdftotext could not read ' + path + '.');
    return { kind, text: result.stdout.trim(), structured: {} };
  }
  if (kind === 'pkpass') {
    const raw = unzipEntry(await readFile(path), 'pass.json');
    if (!raw) throw new WandererError('This .pkpass has no pass.json.');
    const pass = JSON.parse(raw.toString('utf8').replace(/^﻿/, ''));
    const fields = ['headerFields', 'primaryFields', 'secondaryFields', 'auxiliaryFields', 'backFields']
      .flatMap(group => Object.values(pass).filter(v => v && typeof v === 'object' && Array.isArray(v[group])).flatMap(v => v[group]));
    const text = [pass.organizationName, pass.description, ...fields.map(f => `${f.label ?? f.key}: ${f.value}`)].filter(Boolean).join('\n');
    return { kind, text, structured: { pass } };
  }
  const raw = await readFile(path, 'utf8');
  if (kind === 'ics') return { kind, text: raw.trim(), structured: { ics: parseIcs(raw) } };
  if (kind === 'html') return { kind, text: htmlText(raw), structured: { jsonld: jsonLd(raw) } };
  if (kind === 'eml') {
    const email = parseEmail(raw);
    const jsonld = email.html.flatMap(jsonLd);
    const body = email.plain.length ? email.plain.join('\n\n') : email.html.map(htmlText).join('\n\n');
    const header = [email.subject && 'Subject: ' + email.subject, email.from && 'From: ' + email.from, email.date && 'Date: ' + email.date].filter(Boolean).join('\n');
    return { kind, text: (header + '\n\n' + body).trim(), structured: { jsonld, email: { subject: email.subject, from: email.from, date: email.date } } };
  }
  return { kind, text: raw.trim(), structured: {} };
}
