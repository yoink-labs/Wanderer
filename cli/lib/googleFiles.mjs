// Resolve only the requested file with the user's local Google Workspace CLI.
// No Google credentials or source identifiers are sent to Wanderer.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WandererError } from './client.mjs';
import { mimeFor } from './mime.mjs';

const fail = message => new WandererError(message, { exit: 2 });

function google(resource, params, cwd) {
  const args = [...resource.split(' '), '--params', JSON.stringify(params)];
  if (cwd) args.push('--output', 'download');
  const result = spawnSync('gws', args, {
    cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 14_000_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw fail('Google import failed. Check gws sign-in and file access.');
  if (cwd) return;
  try { return JSON.parse(result.stdout); }
  catch { throw fail('Could not read the Google Workspace response.'); }
}

export async function googleFile(path, nameHint, limit, { trusted, preview }) {
  if (!trusted && process.env.WANDERER_MCP_GOOGLE_FILES !== '1') {
    throw fail('Google imports are disabled for local MCP. Use the CLI or enable WANDERER_MCP_GOOGLE_FILES.');
  }
  const match = /^(gmail|drive):([a-zA-Z0-9_-]+)(?::([a-zA-Z0-9_-]+))?$/.exec(path);
  if (!match || (match[1] === 'drive' && match[3])) throw fail('Use drive:FILE_ID or gmail:MESSAGE_ID[:ATTACHMENT_ID].');
  const [, service, id, attachment] = match;
  if (attachment && !nameHint) throw fail('Provide the attachment filename including its extension.');
  if (preview) return { name: nameHint || 'preview', bytes: Buffer.from('preview'), type: 'application/octet-stream' };
  const checkSize = size => {
    if (!Number.isSafeInteger(size) || size < 1 || size > limit) throw fail(`Choose a nonempty file up to ${limit / 1_000_000} MB.`);
  };

  if (service === 'gmail') {
    const message = attachment
      ? google('gmail users messages attachments get', { userId: 'me', messageId: id, id: attachment })
      : google('gmail users messages get', { userId: 'me', id, format: 'raw', fields: 'raw' });
    const data = attachment ? message.data : message.raw;
    if (typeof data !== 'string') throw fail('Gmail returned no file.');
    const bytes = Buffer.from(data, 'base64url');
    checkSize(bytes.length);
    return { bytes, name: nameHint || 'message.eml', type: attachment ? mimeFor(nameHint) : 'message/rfc822' };
  }

  const file = google('drive files get', { fileId: id, fields: 'name,size,mimeType', supportsAllDrives: true });
  const exportPdf = /^application\/vnd\.google-apps\.(document|spreadsheet|presentation)$/.test(file.mimeType);
  if (!exportPdf) checkSize(Number(file.size));
  const dir = await mkdtemp(join(tmpdir(), 'wanderer-drive-'));
  try {
    if (exportPdf) google('drive files export', { fileId: id, mimeType: 'application/pdf' }, dir);
    else google('drive files get', { fileId: id, alt: 'media', supportsAllDrives: true }, dir);
    const output = join(dir, 'download');
    checkSize((await stat(output)).size);
    const name = nameHint || file.name + (exportPdf ? '.pdf' : '');
    return { bytes: await readFile(output), name, type: exportPdf ? 'application/pdf' : file.mimeType || mimeFor(name) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
