// wanderer: the Wanderer CLI. Zero runtime dependencies, Node >= 22.18, macOS and Linux.
import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { hostname, homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { client, CONNECT_URL, PRODUCTION, TOKEN_PATTERN, WandererError } from './lib/client.mjs';
import { coverInput, fileInput, tools, instructions } from './lib/catalog.mjs';
import { serve, tripResolver } from './lib/stdio.mjs';
import { readDocument, toImportItem } from './lib/documents/index.mjs';
import { has, hasSips, resolveFileArgs } from './lib/files.mjs';
import { human, safe } from './lib/format.mjs';
import { INSTALL_HINT } from './lib/documents/extract.mjs';
import version from './release/version.json' with { type: 'json' };

const spelling = tool => tool.name.replaceAll('_', ' ');
const OUTPUTS = new Set(['trips_export', 'files_get']);
const isFileObject = spec => spec === fileInput;
const isFileArray = spec => spec?.type === 'array' && isFileObject(spec.items);
const usageError = message => new WandererError(message, { exit: 2 });
const toolNamed = name => tools.find(tool => tool.name === name);

// ---------------------------------------------------------------------------
// Tool flags: help and parsing both come from the catalog
// ---------------------------------------------------------------------------

function flagsOf(tool) {
  const { properties, required } = tool.inputSchema;
  const flags = [];
  for (const [key, spec] of Object.entries(properties)) {
    let flag;
    if (spec === coverInput) flag = '--cover PATH|URL|JSON';
    else if (isFileArray(spec)) flag = '--file PATH ...';
    else if (isFileObject(spec)) flag = '--file PATH';
    else if (spec.type === 'boolean') flag = '--' + key;
    else if (spec.type === 'array') flag = `--${key} VALUE ...`;
    else if (spec.type === 'object') flag = `--${key} JSON`;
    else flag = `--${key} ${key === 'trip' ? 'TRIP' : 'VALUE'}`;
    flags.push({ key, flag, required: required.includes(key) && !(key === 'trip'), spec });
  }
  if (OUTPUTS.has(tool.name)) flags.push({ key: 'out', flag: '--out PATH', required: false, spec: { description: 'Write the result to a file.' } });
  return flags;
}

function usage(tool) {
  return 'wanderer ' + [spelling(tool), ...flagsOf(tool).map(f => (f.required ? f.flag : '[' + f.flag + ']'))].join(' ');
}

const flagLine = (flag, description) => `  ${flag.padEnd(22)} ${description ?? ''}`;

function toolHelp(tool) {
  const lines = [usage(tool), '', tool.description, ''];
  for (const f of flagsOf(tool)) lines.push(flagLine(f.flag, (f.spec.description ?? '') + (f.spec.enum ? ` One of: ${f.spec.enum.join(', ')}.` : '')));
  if (tool.annotations.destructiveHint) lines.push('', 'Destructive: shows a preview. Add --yes to apply (the CLI confirms against the preview revision).');
  if (tool.inputSchema.properties.trip) lines.push('', '--trip defaults to `wanderer use` or WANDERER_TRIP. Names, id prefixes and "next" work.');
  const watch = SESSION.find(command => command.tool === tool.name);
  if (watch) lines.push('', 'Also: ' + watch.usage, ...flagLines(WATCH_OPTIONS), '');
  lines.push('Any command: --json for JSON output, --json-input FILE|- to pass arguments as JSON.');
  return lines.join('\n');
}

/** parseArgs options for a tool's flags. */
function toolOptions(tool) {
  const { properties } = tool.inputSchema;
  const options = { 'json-input': { type: 'string' } };
  const fileFlag = Object.entries(properties).find(([, spec]) => isFileArray(spec) || isFileObject(spec));
  for (const [key, spec] of Object.entries(properties)) {
    if (fileFlag && key === fileFlag[0] && isFileArray(spec)) continue;
    options[key] = spec.type === 'boolean' ? { type: 'boolean' } : spec.type === 'array' ? { type: 'string', multiple: true } : { type: 'string' };
  }
  if (fileFlag) options.file = { type: 'string', multiple: isFileArray(fileFlag[1]) };
  if (OUTPUTS.has(tool.name)) options.out = { type: 'string' };
  return options;
}

/** Parsed flag values -> tool arguments ({path} files, numbers, JSON, lists). */
async function toolArguments(tool, values) {
  const { properties } = tool.inputSchema;
  const fileFlag = Object.entries(properties).find(([, spec]) => isFileArray(spec) || isFileObject(spec));
  const { 'json-input': jsonInput, out, ...rest } = values;
  const args = jsonInput ? await jsonValue(jsonInput === '-' ? '-' : await readFile(jsonInput, 'utf8').catch(() => { throw usageError('Cannot read ' + jsonInput); }), '--json-input') : {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw usageError('--json-input must be a JSON object of arguments.');

  for (const [key, value] of Object.entries(rest)) {
    if (key === 'file' && fileFlag) {
      const [target, spec] = fileFlag;
      const one = async v => (v.trim().startsWith('{') ? jsonValue(v, '--file') : { path: v });
      if (isFileArray(spec)) {
        const list = [];
        for (const v of value) {
          if (v.trim().startsWith('[')) list.push(...await jsonValue(v, '--file'));
          else list.push(await one(v));
        }
        args[target] = list;
      } else args[target] = await one(value);
      continue;
    }
    const spec = properties[key];
    if (spec === coverInput && !value.trim().startsWith('{')) {
      args[key] = /^https?:\/\//i.test(value) ? { url: value } : { path: value };
    } else if (spec.type === 'boolean') args[key] = value;
    else if (spec.type === 'number' || spec.type === 'integer') {
      const n = Number(String(value).replace(/,/g, ''));
      if (!Number.isFinite(n)) throw usageError(`--${key} must be a number.`);
      args[key] = n;
    } else if (spec.type === 'object') {
      args[key] = await jsonValue(value, '--' + key);
    } else if (spec.type === 'array') {
      const itemType = spec.items?.type;
      if (value.length === 1 && (value[0].trim().startsWith('[') || value[0] === '-')) {
        args[key] = await jsonValue(value[0], '--' + key);
      } else if (itemType === 'object') {
        args[key] = await Promise.all(value.map(v => jsonValue(v, '--' + key)));
      } else if (itemType === 'number') {
        args[key] = value.flatMap(v => v.split(',')).map(v => {
          const n = Number(v);
          if (!Number.isFinite(n)) throw usageError(`--${key} takes numbers.`);
          return n;
        });
      } else args[key] = value;
      if (!Array.isArray(args[key])) throw usageError(`--${key} must be a list.`);
    } else args[key] = value;
  }
  return { args, out };
}

function strictParse(argv, options, allowPositionals, helpHint) {
  try { return parseArgs({ args: argv, options, allowNegative: true, allowPositionals, strict: true }); }
  catch (error) { throw usageError(error.message.replace(/\. To specify.*$/s, '.') + ` Run: ${helpHint} --help`); }
}

export async function parseToolArgs(tool, argv) {
  const { values } = strictParse(argv, toolOptions(tool), false, 'wanderer ' + spelling(tool));
  return toolArguments(tool, values);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function makePrinter(asJSON) {
  return value => {
    if (value === undefined) return;
    if (asJSON) process.stdout.write(JSON.stringify(value, null, process.stdout.isTTY ? 2 : undefined) + '\n');
    else process.stdout.write(human(value) + '\n');
  };
}

async function readStdinText() {
  if (process.stdin.isTTY) throw usageError('Expected input on stdin (pipe it in); wanderer never prompts.');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function jsonValue(raw, label) {
  const text = raw === '-' ? await readStdinText() : raw;
  try { return JSON.parse(text); } catch { throw usageError(`${label} must be JSON${raw === '-' ? ' on stdin' : ''}.`); }
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

async function runTool(c, tool, args) {
  return c.request('/v1/cli', { json: { name: tool.name, arguments: args }, write: !tool.annotations.readOnlyHint });
}

/** Fills trip, uploads local files, and handles the destructive preview/--yes dance. Paths here were typed by a person. */
async function callTool(c, tool, args, { quietPreview = false } = {}) {
  if (tool.inputSchema.properties.trip && args.trip === undefined && c.defaultTrip) args.trip = c.defaultTrip;
  const missing = tool.inputSchema.required.filter(key => args[key] === undefined);
  if (missing.length) throw usageError(`Missing ${missing.map(key => '--' + (key === 'files' ? 'file' : key)).join(', ')}.${missing.includes('trip') ? ' Or set a default with `wanderer use TRIP`.' : ''} See: wanderer ${spelling(tool)} --help`);
  args = await resolveFileArgs(c, tool.name, args, ref => tripResolver(c, ref), { trusted: true });
  if (tool.annotations.destructiveHint && args.yes && !args.revision && !args.dry_run) {
    const preview = await runTool(c, tool, { ...args, yes: false });
    if (!quietPreview) process.stderr.write('Preview: ' + safe(preview.action ?? JSON.stringify(preview)) + '\n');
    args.revision = preview.revision;
  }
  return runTool(c, tool, args);
}

// ---------------------------------------------------------------------------
// Session and setup commands
// ---------------------------------------------------------------------------

function openBrowser(url) {
  if (process.platform !== 'darwin' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  if (!has(command)) return false;
  const child = spawn(command, [url], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
  return true;
}

async function login({ c, values }) {
  if (values['token-stdin']) {
    const token = (await readStdinText()).trim();
    if (!TOKEN_PATTERN.test(token)) throw usageError('stdin does not hold a Wanderer token (wnd_…).');
    const probe = await client({ ...process.env, WANDERER_TOKEN: token, WANDERER_API_URL: c.origin });
    const status = await probe.request('/v1/device/status');
    await c.save(token);
    return { signed_in: true, origin: c.origin, saved_to: c.credentialsFile, name: status.name, scope: status.scope, kind: status.kind };
  }
  const scope = values['read-only'] ? 'read' : 'write';
  const pending = await c.request('/v1/device/start', { json: { name: values.name || hostname(), scope }, auth: false, write: false });
  process.stderr.write([
    `Approve this computer with code ${pending.code}${scope === 'read' ? ' (read-only)' : ''}:`,
    `  Web:    ${CONNECT_URL}`,
    '  iPhone: Wanderer → Profile → Connected computers & AI',
    `Waiting up to ${Math.round(pending.expires_in / 60)} minutes…`, '',
  ].join('\n'));
  if (!values['no-open'] && process.stderr.isTTY) openBrowser(CONNECT_URL);
  const end = Date.now() + pending.expires_in * 1000;
  while (Date.now() < end) {
    await sleep(Math.max(1, pending.interval) * 1000);
    const result = await c.request('/v1/device/poll', { json: { device: pending.device }, auth: false, write: false });
    if (result?.status === 'pending') continue;
    await c.save(result.token);
    return { signed_in: true, origin: c.origin, name: values.name || hostname(), scope };
  }
  throw new WandererError('The code expired before it was approved. Run wanderer login again.');
}

async function authStatus({ c }) {
  if (!c.signedIn) throw new WandererError('Not signed in. Run `wanderer login` or set WANDERER_TOKEN.', { exit: 3 });
  const status = await c.request('/v1/device/status');
  return { signed_in: true, origin: c.origin, source: c.tokenSource, ...status };
}

async function logout({ c, values }) {
  if (!c.signedIn) return { signed_in: false };
  if (!values.yes) return { preview: true, action: 'Revoke this token on the server and forget it here', origin: c.origin, source: c.tokenSource, next: 'wanderer logout --yes' };
  try { await c.request('/v1/device/logout', { method: 'POST', json: {} }); }
  catch (error) { if (error.status !== 401) throw error; }
  const forgotten = await c.forget();
  return { signed_in: false, revoked: true, forgot_file: forgotten, ...(c.tokenSource === 'WANDERER_TOKEN' ? { note: 'Unset WANDERER_TOKEN too.' } : {}) };
}

const TOKEN_ACTIONS = {
  list: 'Your computers and bot tokens are listed there.',
  create: 'Create a bot token there; it is shown once.',
  revoke: 'Revoke a computer or bot token there; it stops working at once.',
};

function tokens({ values, positionals }) {
  if (positionals.length > 1 || (positionals[0] && !TOKEN_ACTIONS[positionals[0]])) throw usageError('Usage: wanderer tokens [list|create|revoke] [--no-open]');
  if (!values['no-open'] && process.stderr.isTTY) openBrowser(CONNECT_URL);
  return {
    url: CONNECT_URL,
    ...(positionals[0] ? { action: positionals[0], next: TOKEN_ACTIONS[positionals[0]] } : {}),
    note: 'Listing, creating and revoking tokens needs a signed-in browser or iPhone session (a token can never mint or revoke tokens). Bot tokens are shown once there.',
  };
}

async function useTrip({ c, values, positionals }) {
  if (values.clear) { await c.saveSettings({ origin: c.origin, trip: undefined, trip_title: undefined }); return { default_trip: null }; }
  if (!positionals.length) return { default_trip: c.defaultTrip ?? null, title: c.settings.trip_title ?? null, source: process.env.WANDERER_TRIP ? 'WANDERER_TRIP' : c.defaultTrip ? c.settingsFile : null };
  const trip = await c.request('/v1/cli', { json: { name: 'trips_show', arguments: { trip: positionals.join(' ') } }, write: false });
  await c.saveSettings({ origin: c.origin, trip: trip.id, trip_title: trip.title });
  return { default_trip: trip.id, title: trip.title };
}

function binaryPath() {
  return realpathSync(fileURLToPath(new URL('./bin/wanderer', import.meta.url)));
}

async function mcpInstall({ values }) {
  const bin = binaryPath();
  const server = { command: process.execPath, args: [bin, 'mcp'] };
  const remote = { url: `${PRODUCTION}/mcp`, headers: { Authorization: 'Bearer wnd_…' } };
  const home = homedir();
  const targets = {
    claude: platform() === 'darwin' ? join(home, 'Library/Application Support/Claude/claude_desktop_config.json') : join(home, '.config/Claude/claude_desktop_config.json'),
    cursor: join(home, '.cursor/mcp.json'),
    codex: join(home, '.codex/config.toml'),
  };
  if (!['claude', 'claude-code', 'cursor', 'codex'].includes(values.client)) throw usageError('Choose --client claude, claude-code, cursor or codex.');
  if (values.client === 'claude-code') {
    return { command: `claude mcp add wanderer -- ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)} mcp`, note: 'Run this command; Claude Code stores the server itself.' };
  }
  const file = targets[values.client];
  if (values.client === 'codex') {
    const snippet = `[mcp_servers.wanderer]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(bin)}, "mcp"]\n`;
    if (!values.write) return { file, snippet, next: 'Add this to the file, or rerun with --write.' };
    const current = existsSync(file) ? await readFile(file, 'utf8') : '';
    if (current.includes('[mcp_servers.wanderer]')) return { file, unchanged: true, note: 'A wanderer server is already configured; edit it by hand.' };
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, (current && !current.endsWith('\n') ? current + '\n' : current) + '\n' + snippet);
    return { file, written: true };
  }
  const config = { mcpServers: { wanderer: server } };
  if (!values.write) return { file, config, remote_alternative: { mcpServers: { wanderer: remote } }, next: 'Merge this into the file, or rerun with --write.' };
  let current = {};
  if (existsSync(file)) {
    try { current = JSON.parse(await readFile(file, 'utf8')); } catch { throw new WandererError(file + ' is not valid JSON; fix it or edit by hand.'); }
  }
  current.mcpServers = { ...(current.mcpServers ?? {}), wanderer: server };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(current, null, 2) + '\n');
  return { file, written: true, note: 'Restart the app to load Wanderer.' };
}

async function doctor({ asJSON }) {
  const checks = [];
  const add = (name, ok, detail, hint, required = true) => checks.push({ name, ok, required, detail, ...(ok ? {} : hint ? { hint } : {}) });
  const [major, minor] = process.versions.node.split('.').map(Number);
  add('node', major > 22 || (major === 22 && minor >= 18), process.versions.node, 'Install Node 22.18 or newer.');
  let c;
  try { c = await client(); add('config', true, c.origin); } catch (error) { add('config', false, error.message); }
  if (c) {
    add('credentials', c.signedIn, c.tokenSource ?? 'none', 'Run `wanderer login`, `wanderer login --token-stdin`, or set WANDERER_TOKEN.');
    try { const health = await c.request('/health', { auth: false, write: false }); add('api', health?.ok === true, c.origin + '/health'); }
    catch (error) { add('api', false, error.message, 'Check the network or WANDERER_API_URL.'); }
    if (c.signedIn) {
      try { const s = await c.request('/v1/device/status'); add('token', true, `${s.name ?? 'session'} (${s.scope})`); }
      catch (error) { add('token', false, error.message, 'Sign in again: `wanderer login`.'); }
    }
    add('default_trip', Boolean(c.defaultTrip), c.defaultTrip ?? 'none', 'Optional: `wanderer use "Trip"`.', false);
  }
  add('pdftotext', has('pdftotext'), has('pdftotext') ? 'found' : 'missing', 'Needed for PDF documents. ' + INSTALL_HINT.pdftotext, false);
  if (process.platform === 'darwin') add('sips', hasSips(), hasSips() ? 'found' : 'missing', 'Optional: converts HEIC photos to JPEG.', false);
  const notifier = process.platform === 'darwin' ? 'osascript' : 'notify-send';
  add(notifier, has(notifier), has(notifier) ? 'found' : 'missing', 'Optional: desktop notifications for `updates --watch --notify`.', false);
  const ok = checks.every(check => check.ok || !check.required);
  if (!ok) process.exitCode = 1;
  return asJSON ? { ok, checks } : checks.map(({ name, ok: passed, required, detail, hint }) => ({ check: name, status: passed ? 'ok' : required ? 'MISSING' : 'optional', detail, hint }));
}

async function documentsParse({ values, positionals }) {
  if (!positionals.length) throw usageError('Usage: wanderer documents parse FILE... [--text]');
  const results = [];
  for (const path of positionals) results.push(await readDocument(path, { trusted: true }));
  if (values.text) { process.stdout.write(results.map(r => r.text).join('\n\n') + '\n'); return undefined; }
  return results.length === 1 ? results[0] : results;
}

async function documentsImport({ c, values, positionals }) {
  if (!positionals.length) throw usageError('Usage: wanderer documents import FILE... [--trip TRIP] [--yes]');
  if (values.items && positionals.length > 1) throw usageError('--items replaces the parsed candidates of one file; import one file at a time.');
  const tool = toolNamed('reservations_import');
  const results = [];
  for (const path of positionals) {
    const parsed = await readDocument(path, { trusted: true });
    const candidates = parsed.candidates.filter(cand => values['include-low'] || cand.confidence !== 'low');
    const items = values.items ? await jsonValue(values.items, '--items') : candidates.map(toImportItem);
    const skippedLow = parsed.candidates.length - candidates.length;
    if (!Array.isArray(items) || !items.length) {
      results.push({ file: path, error: parsed.needs_reader ? 'Images are not read locally. Pass --items with the booking fields.' : 'No bookings found. Pass --items (JSON), or --include-low.', low_confidence_skipped: skippedLow || undefined });
      process.exitCode = 1;
      continue;
    }
    const args = { trip: values.trip, items, file: { path }, kind: values.kind, yes: values.yes };
    for (const key of Object.keys(args)) if (args[key] === undefined) delete args[key];
    try {
      results.push({ file: path, ...(await callTool(c, tool, args)), low_confidence_skipped: skippedLow || undefined });
    } catch (error) {
      results.push({ file: path, error: error.message, candidates: error.details?.candidates });
      process.exitCode = error.exit ?? 1;
    }
  }
  return results.length === 1 ? results[0] : results;
}

function notify(title, message) {
  if (process.platform === 'darwin' && has('osascript')) {
    spawnSync('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`], { stdio: 'ignore' });
  } else if (has('notify-send')) {
    spawnSync('notify-send', [title, message], { stdio: 'ignore' });
  }
}

const WATCH_OPTIONS = {
  watch: { type: 'boolean', description: 'Keep polling and print each new update once.' },
  notify: { type: 'boolean', description: 'Also show a desktop notification (osascript on macOS, notify-send on Linux).' },
  interval: { type: 'string', value: 'MINUTES', description: 'Minutes between polls. Defaults to 5.' },
};

async function watchUpdates({ c, values, asJSON }) {
  const { watch: _watch, notify: wantsNotify, interval, ...toolValues } = values;
  const minutes = Number(interval ?? 5);
  if (!Number.isFinite(minutes) || minutes < 1) throw usageError('--interval is a number of minutes, 1 or more.');
  const tool = toolNamed('updates');
  const { args } = await toolArguments(tool, toolValues);
  for (;;) {
    const result = await runTool(c, tool, args);
    for (const update of [...result.updates].reverse()) {
      if (asJSON) process.stdout.write(JSON.stringify(update) + '\n');
      else process.stdout.write(safe(`${update.created_at.slice(0, 16).replace('T', ' ')}  ${update.trip_title ?? ''}  ${update.summary ?? update.title}`) + '\n');
      if (wantsNotify) notify(update.trip_title ?? 'Wanderer', update.summary ?? update.title);
    }
    if (result.cursor) args.since = result.cursor;
    // A full page means more are waiting: fetch them now, not in five minutes.
    if (!result.has_more) await sleep(minutes * 60_000);
  }
}

/**
 * Commands that are not catalog tools, each defined once: the usage line,
 * flags (parsing and help come from them), whether it needs the API client,
 * and what it runs. `tool` marks a mode of a catalog tool (`updates --watch`).
 */
const SESSION = [
  { words: ['login'], usage: 'wanderer login [--name NAME] [--read-only] [--no-open] [--token-stdin]', summary: 'Sign this computer in: shows a code to approve on the web or iPhone.',
    options: {
      name: { type: 'string', value: 'NAME', description: 'Name shown for this computer. Defaults to the host name.' },
      'read-only': { type: 'boolean', description: 'Ask for a read-only token.' },
      'no-open': { type: 'boolean', description: 'Do not open the approval page in a browser.' },
      'token-stdin': { type: 'boolean', description: 'Save a token piped on stdin (a bot token) instead.' },
    }, client: true, run: login },
  { words: ['auth', 'status'], usage: 'wanderer auth status', summary: 'Which account and token this computer uses.', client: true, run: authStatus },
  { words: ['logout'], usage: 'wanderer logout [--yes]', summary: 'Revoke this computer\'s token and forget it.',
    options: { yes: { type: 'boolean', description: 'Do it (without it you get a preview).' } }, client: true, run: logout },
  { words: ['tokens'], usage: 'wanderer tokens [list|create|revoke] [--no-open]', summary: 'Opens the page that lists, creates and revokes tokens (they need a browser session).',
    options: { 'no-open': { type: 'boolean', description: 'Print the address only.' } }, positionals: true, run: tokens },
  { words: ['use'], usage: 'wanderer use [TRIP] [--clear]', summary: 'Show or set the default trip.',
    options: { clear: { type: 'boolean', description: 'Forget the default trip.' } }, positionals: true, client: true, run: useTrip },
  { words: ['mcp', 'install'], usage: 'wanderer mcp install --client claude|claude-code|cursor|codex [--write]', summary: 'Print (or write) the MCP config for a desktop assistant.',
    options: {
      client: { type: 'string', value: 'CLIENT', description: 'claude, claude-code, cursor or codex.' },
      write: { type: 'boolean', description: 'Write it into the client\'s config file.' },
    }, run: mcpInstall },
  { words: ['mcp'], usage: 'wanderer mcp', summary: 'stdio MCP server for local assistants.', client: true, output: false, run: ({ c }) => serve(c) },
  { words: ['doctor'], usage: 'wanderer doctor [--json]', summary: 'Check Node, sign-in, the API and optional tools.', run: doctor },
  { words: ['guide'], usage: 'wanderer guide', summary: 'How to use Wanderer, for people and assistants.', output: false, run: () => process.stdout.write(guideText() + '\n') },
  { words: ['documents', 'parse'], usage: 'wanderer documents parse FILE... [--text]', summary: 'Read booking documents on this computer (offline).',
    options: { text: { type: 'boolean', description: 'Print only the extracted text.' } }, positionals: true, run: documentsParse },
  { words: ['documents', 'import'], usage: 'wanderer documents import FILE... [--trip TRIP] [--yes] [--kind KIND] [--items JSON|-] [--include-low]', summary: 'File the bookings found in documents (preview first).',
    options: {
      trip: { type: 'string', value: 'TRIP', description: 'Trip to file them on. Defaults to `wanderer use`.' },
      yes: { type: 'boolean', description: 'Create the bookings (without it you get a preview).' },
      kind: { type: 'string', value: 'KIND', description: 'Kind for the uploaded file. Defaults to confirmation.' },
      items: { type: 'string', value: 'JSON|-', description: 'Bookings to file instead of the parsed candidates (one file).' },
      'include-low': { type: 'boolean', description: 'Also file low-confidence candidates.' },
    }, positionals: true, client: true, run: documentsImport },
  { words: ['updates'], tool: 'updates', usage: 'wanderer updates --watch [--notify] [--interval MINUTES] [--since CURSOR] [--trip TRIP] [--limit N]', summary: 'Keep printing new updates.',
    client: true, output: false, run: watchUpdates },
];

/** Flags of a session command; `updates --watch` also takes every `updates` flag. */
const optionsOf = command => (command.tool ? { ...toolOptions(toolNamed(command.tool)), ...WATCH_OPTIONS } : command.options ?? {});

const flagLines = options => Object.entries(options).map(([key, spec]) => flagLine(`--${key}${spec.value ? ' ' + spec.value : ''}`, spec.description));

function sessionHelp(command) {
  const lines = [command.usage, '', command.summary];
  const flags = flagLines(command.tool ? WATCH_OPTIONS : command.options ?? {});
  if (flags.length) lines.push('', ...flags);
  if (command.tool) lines.push('', `Plus every flag of \`wanderer ${spelling(toolNamed(command.tool))}\` (see its --help).`);
  return lines.join('\n');
}

/** The session command these words name (longest match); `updates` only in watch mode. */
function findSession(words, argv) {
  let best = null;
  for (const command of SESSION) {
    if (command.tool && !argv.includes('--watch')) continue;
    if (command.words.every((word, i) => words[i] === word) && (!best || command.words.length > best.words.length)) best = command;
  }
  return best;
}

async function runSession(command, argv, asJSON) {
  const options = Object.fromEntries(Object.entries(optionsOf(command)).map(([key, { type, multiple }]) => [key, { type, ...(multiple ? { multiple } : {}) }]));
  const { values, positionals } = strictParse(argv, options, Boolean(command.positionals), 'wanderer ' + command.words.join(' '));
  const c = command.client ? await client() : undefined;
  return command.run({ c, values, positionals, asJSON });
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function globalHelp() {
  const groups = new Map();
  for (const tool of tools) {
    const group = tool.name.split('_')[0];
    groups.set(group, [...(groups.get(group) ?? []), '  wanderer ' + spelling(tool)]);
  }
  return [
    'Wanderer by Yoink Labs: plan trips from the terminal or an AI assistant.',
    'Usage: wanderer [--json] COMMAND [flags]', '',
    'Session and setup (wanderer COMMAND --help for flags):', ...SESSION.map(command => `  ${command.usage}\n      ${command.summary}`), '',
    'Tools (wanderer COMMAND --help for flags):', ...[...groups.values()].flat(), '',
    'Output is a table on a terminal and JSON when piped or with --json. Exit codes: 0 ok, 1 error, 2 usage, 3 not signed in.',
    'WANDERER_TOKEN supplies a token (no file written). WANDERER_API_URL picks a server. WANDERER_TRIP sets the default trip.',
    'Docs: https://github.com/yoink-labs/Wanderer/tree/main/cli',
  ].join('\n');
}

function guideText() {
  return [
    'How to use Wanderer (for people and assistants)', '',
    instructions, '',
    'Workflow',
    '  1. wanderer trips list                 then  wanderer use "Trip name"',
    '  2. wanderer trips context              everything about the trip in one call',
    '  3. edit with names, not ids:           wanderer places add --name "Senso-ji" --day 2 --time 09:30',
    '  4. bookings from a document:           wanderer documents parse booking.pdf   (local, offline)',
    '                                         wanderer documents import booking.pdf --yes',
    '  5. receipts:                           wanderer expenses add --title Dinner --amount 84.20 --file receipt.jpg',
    '  6. many steps at once:                 wanderer apply --json-input steps.json',
    '  7. stay informed:                      wanderer updates --watch   (or poll `wanderer updates --since CURSOR --json`)', '',
    'Rules: destructive commands preview first and need --yes; any write takes --dry_run; nothing ever prompts.',
    'Errors: exit 1 with a message on stderr; exit 2 usage; exit 3 not signed in; an ambiguous name lists candidates.', '',
    'Commands', ...SESSION.map(command => '  ' + command.usage), ...tools.map(tool => '  ' + usage(tool)),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function findTool(words) {
  let best = null;
  for (const tool of tools) {
    const parts = spelling(tool).split(' ');
    if (parts.every((part, i) => words[i] === part) && (!best || parts.length > spelling(best).split(' ').length)) best = tool;
  }
  return best;
}

export async function main(argv = process.argv.slice(2)) {
  const asJSON = argv.includes('--json') || !process.stdout.isTTY;
  const wantsHelp = argv.includes('--help') || argv.includes('-h');
  const args = argv.filter(x => x !== '--json' && x !== '--help' && x !== '-h');
  const print = makePrinter(asJSON);
  try {
    if (args[0] === '--version' || args[0] === 'version') return argv.includes('--json') ? print({ version }) : process.stdout.write('wanderer ' + version + '\n');
    const words = [];
    for (const arg of args) { if (arg.startsWith('-')) break; words.push(arg); }
    if (!args.length || args[0] === 'help' || wantsHelp) {
      const target = args[0] === 'help' ? args.slice(1) : args;
      const targetWords = args[0] === 'help' ? target : words;
      const command = findSession(targetWords, target);
      const tool = findTool(targetWords);
      const text = command && command.words.length >= (tool ? spelling(tool).split(' ').length : 0) ? sessionHelp(command) : tool ? toolHelp(tool) : globalHelp();
      return argv.includes('--json') ? print({ help: text, ...(tool && !command ? { tool } : {}) }) : process.stdout.write(text + '\n');
    }
    const command = findSession(words, args);
    if (command) {
      const result = await runSession(command, args.slice(command.words.length), asJSON);
      return command.output === false ? undefined : print(result);
    }

    const tool = findTool(words);
    if (!tool) throw usageError(`Unknown command "${words.join(' ')}". Run: wanderer --help`);
    const c = await client();
    if (tool.local) {
      const { args: toolArgs } = await parseToolArgs(tool, args.slice(spelling(tool).split(' ').length));
      return print(await readDocument(toolArgs.path ?? '', { trusted: true }));
    }

    const { args: toolArgs, out } = await parseToolArgs(tool, args.slice(spelling(tool).split(' ').length));
    const result = await callTool(c, tool, toolArgs);
    if (tool.name === 'trips_export' && !argv.includes('--json')) {
      if (out) { await writeFile(out, result.content); return print({ wrote: out, bytes: Buffer.byteLength(result.content) }); }
      return process.stdout.write(result.content);
    }
    if (tool.name === 'files_get' && out) {
      const bytes = result.data_base64 ? Buffer.from(result.data_base64, 'base64') : await c.download(result.url);
      await writeFile(out, bytes);
      return print({ wrote: out, bytes: bytes.length, name: result.name });
    }
    if (tool.name === 'files_get' && result.data_base64) delete result.data_base64;
    return print(result);
  } catch (error) {
    const usage = String(error?.code ?? '').startsWith('ERR_PARSE_ARGS');
    const exit = error instanceof WandererError ? error.exit : usage ? 2 : 1;
    const message = error instanceof WandererError || usage ? error.message : 'Unexpected error: ' + (error?.message ?? String(error));
    if (asJSON) process.stderr.write(JSON.stringify({ error: { code: error.code ?? 'error', message, ...(error.details ?? {}) } }) + '\n');
    else {
      process.stderr.write('wanderer: ' + safe(message) + '\n');
      for (const candidate of error.details?.candidates ?? []) process.stderr.write(safe(`  ${candidate.id}  ${candidate.title}`) + '\n');
    }
    process.exitCode = exit;
  }
}
