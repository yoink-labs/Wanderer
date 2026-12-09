// Local file -> REST upload -> attachment id. Used by the CLI and `wanderer mcp`.
// Works on Linux and macOS. `sips` (macOS) is optional: it converts HEIC to
// JPEG and shrinks very large photos; without it files are uploaded as they are.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { WandererError } from './client.mjs';

export const UPLOAD_LIMIT = 10_000_000;
const INLINE_LIMIT = 4 * 1024 * 1024;
const TYPES = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.heic': 'image/heic', '.heif': 'image/heif',
  '.webp': 'image/webp', '.gif': 'image/gif', '.txt': 'text/plain', '.md': 'text/plain', '.html': 'text/html', '.htm': 'text/html',
  '.ics': 'text/calendar', '.eml': 'message/rfc822', '.pkpass': 'application/vnd.apple.pkpass', '.json': 'application/json',
};

export const expand = path => (path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
export const mimeFor = name => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
export const has = command => spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore' }).status === 0;
const ascii = value => value.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '_').trim().slice(0, 180) || 'file';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Bytes, name and type for a path ("-" = stdin). HEIC/oversized photos go through sips when present. */
export async function readLocalFile(path, nameHint) {
  if (path === '-') {
    const bytes = await readStdin();
    const name = nameHint || 'stdin';
    return { bytes, name, type: mimeFor(name) };
  }
  const full = expand(path);
  let info;
  try { info = await stat(full); } catch { throw new WandererError('File not found: ' + path, { exit: 2 }); }
  if (!info.isFile()) throw new WandererError('Not a file: ' + path, { exit: 2 });
  const name = nameHint || basename(full);
  const type = mimeFor(name);
  const isHeic = type === 'image/heic' || type === 'image/heif';
  if ((isHeic || (type.startsWith('image/') && info.size > UPLOAD_LIMIT)) && process.platform === 'darwin' && has('sips')) {
    const dir = await mkdtemp(join(tmpdir(), 'wanderer-photo-'));
    try {
      const out = join(dir, 'photo.jpg');
      for (const [size, quality] of [[4000, 85], [3000, 80], [2400, 75], [1600, 70]]) {
        const result = spawnSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), '-Z', String(size), full, '--out', out], { stdio: 'ignore' });
        if (result.status !== 0) break;
        const bytes = await readFile(out);
        if (bytes.length <= UPLOAD_LIMIT) return { bytes, name: name.replace(/\.[^.]+$/, '') + '.jpg', type: 'image/jpeg' };
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  if (info.size > UPLOAD_LIMIT) throw new WandererError(path + ' is larger than 10 MB. Shrink or split it first.', { exit: 2 });
  return { bytes: await readFile(full), name, type };
}

/** Uploads through POST /v1/trips/:id/attachments and returns the attachment row. */
export async function uploadPath(c, tripId, path, { name, kind, note } = {}) {
  const file = await readLocalFile(path, name);
  const headers = { 'content-type': file.type, 'x-file-name': ascii(file.name) };
  if (kind) headers['x-kind'] = kind;
  if (note) headers['x-note'] = ascii(note);
  return c.request('/v1/trips/' + encodeURIComponent(tripId) + '/attachments', { method: 'POST', raw: file.bytes, headers });
}

const isLocal = value => value && typeof value === 'object' && typeof value.path === 'string';

/** True when the tool call carries local {path} files. */
export function hasLocalFiles(args) {
  return isLocal(args?.file) || (Array.isArray(args?.files) && args.files.some(isLocal));
}

/**
 * Replaces {path} file arguments with uploaded attachment ids. Previews and
 * dry runs upload nothing: small files go inline as base64 so the server can
 * still validate the call, and nothing is stored.
 */
export async function resolveFileArgs(c, name, args, resolveTrip) {
  if (!hasLocalFiles(args)) return args;
  const preview = args.dry_run === true || (name === 'reservations_import' && args.yes !== true);
  const tripId = preview ? null : await resolveTrip(args.trip);
  const convert = async file => {
    if (!isLocal(file)) return file;
    if (preview) {
      if (name === 'reservations_import') return { name: file.name ?? basename(file.path), content_base64: 'cHJldmlldw==' };
      const local = await readLocalFile(file.path, file.name);
      if (local.bytes.length > INLINE_LIMIT) return { name: local.name, content_base64: 'cHJldmlldw==' };
      return { name: local.name, mime_type: local.type, content_base64: local.bytes.toString('base64') };
    }
    const row = await uploadPath(c, tripId, file.path, { name: file.name });
    return { attachment_id: row.id };
  };
  const next = { ...args };
  if (args.file !== undefined) next.file = await convert(args.file);
  if (Array.isArray(args.files)) next.files = await Promise.all(args.files.map(convert));
  return next;
}
