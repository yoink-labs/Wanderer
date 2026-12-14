// Local file -> REST upload -> attachment id. Used by the CLI and `wanderer mcp`.
// Works on Linux and macOS. `sips` (macOS) is optional: it converts HEIC to
// JPEG and shrinks very large photos; without it files are uploaded as they are.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { coverInput, fileInput, INLINE_FILE_BYTES, INLINE_IMAGE_BYTES, tools } from './catalog.mjs';
import { googleFile } from './googleFiles.mjs';
import { configDir, WandererError } from './client.mjs';
import { LOCAL_FILE_EXTENSIONS, asciiHeader, coverImageType, extensionOf, mimeFor } from './mime.mjs';

const UPLOAD_LIMIT = 10_000_000;
/** macOS's own image tool, by absolute path so nothing on PATH can stand in for it. */
const SIPS = '/usr/bin/sips';

const expand = path => (path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
export const has = command => spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore' }).status === 0;
export const hasSips = () => process.platform === 'darwin' && existsSync(SIPS);

const refuse = message => new WandererError(message, { exit: 2 });
const hidden = path => path.split(sep).some(part => part.startsWith('.') && part !== '.' && part !== '..');
const inside = (path, dir) => path === dir || path.startsWith(dir + sep);

/**
 * Checks a local path before anything reads it, and returns the path to read.
 * Every path must be a document or image (LOCAL_FILE_EXTENSIONS). A path an
 * assistant chose (`trusted: false`, e.g. through `wanderer mcp`) must also
 * not be hidden or inside a hidden directory, nor in the CLI config directory,
 * checked on the real path after symlinks. A path a person typed (`--file`,
 * `documents parse`) skips those two checks.
 */
export async function checkLocalPath(path, { trusted = false } = {}) {
  const full = resolve(expand(String(path)));
  const allowed = LOCAL_FILE_EXTENSIONS.map(ext => '.' + ext).join(' ');
  if (!LOCAL_FILE_EXTENSIONS.includes(extensionOf(full))) throw refuse(`Only documents and images can be read (${allowed}): ${path}`);
  if (trusted) return full;
  let real;
  try { real = await realpath(full); } catch { throw refuse('File not found: ' + path); }
  if (!LOCAL_FILE_EXTENSIONS.includes(extensionOf(real))) throw refuse(`Only documents and images can be read (${allowed}): ${path}`);
  const config = resolve(configDir());
  const configs = [config, await realpath(config).catch(() => config)];
  for (const candidate of [full, real]) {
    if (hidden(candidate)) throw refuse('Hidden files and folders are not shared with assistants: ' + path);
    if (configs.some(dir => inside(candidate, dir))) throw refuse('The Wanderer settings folder is not shared with assistants: ' + path);
  }
  return real;
}

async function readStdin(limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > limit) throw refuse(`Piped files are limited to ${limit / 1_000_000} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Bytes, name and type for a path ("-" = stdin). HEIC/oversized photos go through sips when present. */
async function readLocalFile(path, nameHint, { trusted, limit = UPLOAD_LIMIT }) {
  if (path === '-') {
    if (!trusted) throw refuse('Only a person can pipe a file in.');
    const bytes = await readStdin(limit);
    const name = nameHint || 'stdin';
    return { bytes, name, type: mimeFor(name) };
  }
  const full = await checkLocalPath(path, { trusted });
  let info;
  try { info = await stat(full); } catch { throw refuse('File not found: ' + path); }
  if (!info.isFile()) throw refuse('Not a file: ' + path);
  const name = nameHint || basename(full);
  const type = mimeFor(name);
  const isHeic = type === 'image/heic' || type === 'image/heif';
  if ((isHeic || (type.startsWith('image/') && info.size > limit)) && hasSips()) {
    const dir = await mkdtemp(join(tmpdir(), 'wanderer-photo-'));
    try {
      const out = join(dir, 'photo.jpg');
      for (const [size, quality] of [[4000, 85], [3000, 80], [2400, 75], [1600, 70]]) {
        const result = spawnSync(SIPS, ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), '-Z', String(size), full, '--out', out], { stdio: 'ignore' });
        if (result.status !== 0) break;
        const bytes = await readFile(out);
        if (bytes.length <= limit) return { bytes, name: name.replace(/\.[^.]+$/, '') + '.jpg', type: 'image/jpeg' };
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  if (info.size > limit) throw refuse(path + ' is larger than ' + limit / 1_000_000 + ' MB. Shrink or split it first.');
  return { bytes: await readFile(full), name, type };
}

/** Uploads through POST /v1/trips/:id/attachments and returns the attachment row. */
async function uploadFile(c, tripId, file) {
  const headers = { 'content-type': file.type, 'x-file-name': asciiHeader(file.name) };
  return c.request('/v1/trips/' + encodeURIComponent(tripId) + '/attachments', { method: 'POST', raw: file.bytes, headers });
}

const isLocal = value => value && typeof value === 'object' && typeof value.path === 'string';

/** True when the tool call carries local {path} files. */
export function hasLocalFiles(args) {
  return isLocal(args?.cover) || isLocal(args?.file) || (Array.isArray(args?.files) && args.files.some(isLocal));
}

/**
 * Replaces {path} file arguments with uploaded attachment ids. Previews and
 * dry runs upload nothing: small files go inline as base64 so the server can
 * still validate the call, and nothing is stored. `trusted` is true only for
 * paths a person typed (see checkLocalPath).
 */
export async function resolveFileArgs(c, name, args, resolveTrip, { trusted = false } = {}) {
  if (!hasLocalFiles(args)) return args;
  const fields = tools.find(tool => tool.name === name)?.inputSchema.properties;
  if ((isLocal(args.cover) && fields?.cover !== coverInput) ||
      (isLocal(args.file) && fields?.file !== fileInput) ||
      (Array.isArray(args.files) && args.files.some(isLocal) && fields?.files?.items !== fileInput)) {
    throw refuse('This tool does not accept a file upload.');
  }
  if (args.private) throw refuse('Files can be attached to shared bookings only.');
  const preview = args.dry_run === true || (name === 'reservations_import' && args.yes !== true);
  const tripId = preview ? null : await resolveTrip(args.trip);
  const coverPreview = { path: '(local image)' };
  // Resolve booking duplicates and shared links before any local bytes are
  // read or uploaded. Never pass local paths or Google IDs in the dry run.
  if (!preview) {
    const placeholder = file => isLocal(file) ? { name: 'preview.txt', content_base64: 'cHJldmlldw==' } : file;
    const check = { ...args, trip: tripId, dry_run: true };
    if (isLocal(args.cover)) check.cover = coverPreview;
    if (args.file) check.file = placeholder(args.file);
    if (Array.isArray(args.files)) check.files = args.files.map(placeholder);
    const plan = await c.request('/v1/cli', { json: { name, arguments: check }, write: true });
    if (name === 'reservations_import' && plan?.result?.would_create?.length === 0) {
      const { file, ...withoutFile } = args;
      return withoutFile;
    }
  }
  // Send the image inline so changing a cover never adds a shared trip file.
  if (isLocal(args.cover)) {
    const { path, name: hint, ...extra } = args.cover;
    if (Object.keys(extra).some(key => key !== 'mime_type')) throw refuse('Give the cover exactly one source.');
    const google = /^(gmail|drive):/.test(path);
    const source = google
      ? await googleFile(path, hint, INLINE_FILE_BYTES, { trusted, preview })
      : await readLocalFile(path, hint, { trusted, limit: INLINE_FILE_BYTES });
    if (google && preview) return { ...args, cover: coverPreview };
    const type = coverImageType(source.bytes);
    if (!type) throw refuse('Choose a JPEG, PNG, WebP, GIF or HEIC/HEIF cover image.');
    if (source.bytes.length > INLINE_FILE_BYTES) throw refuse('Cover uploads are limited to 5 MB.');
    if (preview) return { ...args, cover: coverPreview };
    return { ...args, trip: tripId, cover: { mime_type: type, content_base64: source.bytes.toString('base64') } };
  }
  const convert = async file => {
    if (!isLocal(file)) return file;
    if (/^(gmail|drive):/.test(file.path)) {
      const source = await googleFile(file.path, file.name, UPLOAD_LIMIT, { trusted, preview });
      if (preview) return { name: source.name, content_base64: source.bytes.toString('base64') };
      const row = await uploadFile(c, tripId, source);
      return { attachment_id: row.id };
    }
    if (preview) {
      if (name === 'reservations_import') {
        await checkLocalPath(file.path, { trusted });
        return { name: file.name ?? basename(file.path), content_base64: 'cHJldmlldw==' };
      }
      const local = await readLocalFile(file.path, file.name, { trusted });
      if (local.bytes.length > INLINE_IMAGE_BYTES) return { name: local.name, content_base64: 'cHJldmlldw==' };
      return { name: local.name, mime_type: local.type, content_base64: local.bytes.toString('base64') };
    }
    const row = await uploadFile(c, tripId, await readLocalFile(file.path, file.name, { trusted }));
    return { attachment_id: row.id };
  };
  const next = { ...args };
  if (args.file !== undefined) next.file = await convert(args.file);
  if (Array.isArray(args.files)) next.files = await Promise.all(args.files.map(convert));
  return next;
}
