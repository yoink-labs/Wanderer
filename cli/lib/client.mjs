// Credentials, settings and HTTP for the wanderer CLI. Zero dependencies.
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export const PRODUCTION = 'https://wanderer-api.yoinklabs.dev';
export const CONNECT_URL = 'https://wanderer.yoinklabs.dev/ai';
/** A Wanderer token: wnd_ and two UUIDs. */
export const TOKEN_PATTERN = /^wnd_[0-9a-f-]{72}$/;

export class WandererError extends Error {
  constructor(message, { status, code, exit, details } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    // 0 ok, 1 error, 2 usage, 3 not signed in
    this.exit = exit ?? (status === 401 ? 3 : 1);
  }
}

export function apiOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new WandererError('WANDERER_API_URL must be a URL.', { exit: 2 }); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new WandererError('WANDERER_API_URL must be an HTTPS origin (or HTTP on localhost).', { exit: 2 });
  }
  return url.origin;
}

export function configDir(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'wanderer');
}

async function readJSON(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new WandererError('Cannot read ' + file + '. Fix or delete it.');
  }
}

/** Atomic, private write: temp file (0600) then rename. */
async function writePrivate(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function client(env = process.env) {
  const dir = configDir(env);
  const credentialsFile = join(dir, 'credentials.json');
  const settingsFile = join(dir, 'config.json');
  const saved = await readJSON(credentialsFile);
  const settings = (await readJSON(settingsFile)) ?? {};
  const origin = apiOrigin(env.WANDERER_API_URL || (env.WANDERER_TOKEN ? PRODUCTION : saved?.origin) || PRODUCTION);
  // Credentials are bound to the origin that issued them.
  const token = env.WANDERER_TOKEN || (saved?.origin === origin ? saved.token : undefined);
  const tokenSource = env.WANDERER_TOKEN ? 'WANDERER_TOKEN' : token ? credentialsFile : null;

  function once(target, { method, headers, body }) {
    const transport = target.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      // agent:false and no automatic retry: a write is sent exactly once per attempt.
      const req = transport.request(target, { method, agent: false, headers, signal: AbortSignal.timeout(60_000) }, async response => {
        const chunks = [];
        try { for await (const chunk of response) chunks.push(chunk); } catch (error) { return reject(error); }
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  /**
   * request(path, {method, json, raw, headers, auth=true, write}) -> parsed JSON.
   * Writes carry an Idempotency-Key; a dropped connection is retried once with
   * the same key, which the Worker replays instead of applying twice.
   */
  async function request(path, options = {}) {
    const { json, raw, auth = true } = options;
    const method = options.method ?? (json === undefined && raw === undefined ? 'GET' : 'POST');
    if (auth && !token) throw new WandererError('Not signed in. Run `wanderer login`, or set WANDERER_TOKEN.', { exit: 3 });
    const headers = { accept: 'application/json', 'user-agent': 'wanderer-cli', ...options.headers };
    if (json !== undefined) headers['content-type'] = 'application/json';
    if (auth) headers.authorization = 'Bearer ' + token;
    const write = options.write ?? method !== 'GET';
    if (write && auth && !headers['idempotency-key']) headers['idempotency-key'] = randomUUID();
    const body = json !== undefined ? JSON.stringify(json) : raw;
    const target = new URL(path, origin);
    let response;
    for (let attempt = 0; ; attempt += 1) {
      try { response = await once(target, { method, headers, body }); break; }
      catch (error) {
        const retryable = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(error.code);
        if (attempt === 0 && retryable && (!write || headers['idempotency-key'])) continue;
        throw new WandererError('Could not reach ' + origin + ' (' + (error.code ?? error.message) + ').');
      }
    }
    const text = response.body.toString('utf8');
    let value;
    try { value = text ? JSON.parse(text) : undefined; }
    catch {
      if (response.status >= 200 && response.status < 300) return text;
      throw new WandererError('Wanderer returned an unexpected response (HTTP ' + response.status + ').', { status: response.status });
    }
    if (response.status < 200 || response.status >= 300) {
      const error = value?.error;
      const message = typeof error === 'string' ? error : error?.message ?? 'Request failed (HTTP ' + response.status + ').';
      const { code, message: _, ...details } = typeof error === 'object' && error ? error : {};
      throw new WandererError(message, { status: response.status, code, details });
    }
    return value;
  }

  /** Raw download (signed media links). */
  async function download(url) {
    const target = new URL(url);
    const response = await once(target, { method: 'GET', headers: { 'user-agent': 'wanderer-cli' } });
    if (response.status !== 200) throw new WandererError('Download failed (HTTP ' + response.status + ').');
    return response.body;
  }

  async function save(newToken) {
    if (typeof newToken !== 'string' || !TOKEN_PATTERN.test(newToken)) throw new WandererError('That is not a Wanderer token (wnd_…).', { exit: 2 });
    await writePrivate(credentialsFile, { origin, token: newToken });
  }

  async function forget() {
    if (saved?.origin !== origin || saved?.token !== token) return false;
    // Another login may have replaced this credential while revocation was in flight.
    const current = await readJSON(credentialsFile);
    if (current?.token === token && current?.origin === origin) { await unlink(credentialsFile); return true; }
    return false;
  }

  async function saveSettings(next) {
    await writePrivate(settingsFile, { ...settings, ...next });
  }

  const defaultTrip = env.WANDERER_TRIP || (settings.origin === origin ? settings.trip : undefined);
  return { origin, token, tokenSource, signedIn: Boolean(token), request, download, save, forget, settings, saveSettings, defaultTrip, credentialsFile, settingsFile };
}
