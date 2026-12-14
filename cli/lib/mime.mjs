// File types Wanderer accepts, and header-safe names. Shared by the CLI and the Worker.

/** Extension (lower case, no dot) -> content type. */
export const MIME_TYPES = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif',
  webp: 'image/webp', gif: 'image/gif', txt: 'text/plain', md: 'text/plain', html: 'text/html', htm: 'text/html',
  ics: 'text/calendar', eml: 'message/rfc822', pkpass: 'application/vnd.apple.pkpass', json: 'application/json',
};

/** Document and image extensions a local file may have (the CLI and `wanderer mcp` refuse anything else). */
export const LOCAL_FILE_EXTENSIONS = ['pdf', 'jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif', 'txt', 'md', 'html', 'htm', 'ics', 'eml', 'pkpass'];

export function extensionOf(name) {
  const base = String(name).split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export const mimeFor = name => MIME_TYPES[extensionOf(name)] ?? 'application/octet-stream';

/** A file name as printable ASCII, safe for an HTTP header (accents folded, the rest replaced). */
export const asciiHeader = value =>
  String(value).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '_').trim().slice(0, 180) || 'file';

/**
 * `x-note` carries the note as UTF-8 percent-encoded with encodeURIComponent.
 * The Worker decodes it, and takes a value that is not valid percent-encoding
 * as plain text (older clients sent ASCII).
 */
export const encodeNote = note => encodeURIComponent(String(note));

/** Recognize the raster formats served inline before publishing a cover. */
export function coverImageType(bytes) {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a/.test(header)) return 'image/gif';
  if (/^ftyp(heic|heix|hevc|hevx)$/.test(header.slice(4))) return 'image/heic';
  if (/^ftyp(mif1|msf1)$/.test(header.slice(4))) return 'image/heif';
  return null;
}
