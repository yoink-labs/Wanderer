// wanderer: the Wanderer CLI. Zero runtime dependencies, Node >= 22.18, macOS and Linux.
import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { hostname, homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { client, CONNECT_URL, WandererError } from './lib/client.mjs';
import { tools, instructions } from './lib/catalog.mjs';
import { serve, tripResolver } from './lib/stdio.mjs';
import { readDocument, toImportItem } from './lib/documents/index.mjs';
import { has, resolveFileArgs } from './lib/files.mjs';
import { human } from './lib/format.mjs';
import { INSTALL_HINT } from './lib/documents/extract.mjs';
import version from './release/version.json' with { type: 'json' };

export { version };

const spelling = tool => tool.name.replaceAll('_', ' ');
const OUTPUTS = new Set(['trips_export', 'files_get']);
const isFileObject = spec => Boolean(spec?.type === 'object' && spec.properties?.path && spec.properties?.content_base64);
const isFileArray = spec => spec?.type === 'array' && isFileObject(spec.items);
const usageError = message => new WandererError(message, { exit: 2 });

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function flagsOf(tool) {
  const { properties, required } = tool.inputSchema;
  const flags = [];
  for (const [key, spec] of Object.entries(properties)) {
    let flag;
    if (isFileArray(spec)) flag = '--file PATH ...';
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

function toolHelp(tool) {
  const lines = [usage(tool), '', tool.description, ''];
  for (const f of flagsOf(tool)) {
    const extra = f.spec.enum ? ` One of: ${f.spec.enum.join(', ')}.` : '';
    lines.push(`  ${f.flag.padEnd(22)} ${f.spec.description ?? ''}${extra}`);
  }
  if (tool.annotations.destructiveHint) lines.push('', 'Destructive: shows a preview. Add --yes to apply (the CLI confirms against the preview revision).');
  if (tool.inputSchema.properties.trip) lines.push('', '--trip defaults to `wanderer use` or WANDERER_TRIP. Names, id prefixes and "next" work.');
  lines.push('Any command: --json for JSON output, --json-input FILE|- to pass arguments as JSON.');
  return lines.join('\n');
}

const SESSION_COMMANDS = [
  'wanderer login [--name NAME] [--read-only] [--no-open] [--token-stdin]',
  'wanderer auth status',
  'wanderer logout [--yes]',
  'wanderer tokens list|create|revoke          (opens the web page; tokens need a browser session)',
  'wanderer use [TRIP] [--clear]               set the default trip',
  'wanderer mcp                                stdio MCP server for local assistants',
  'wanderer mcp install --client claude|claude-code|cursor|codex [--write]',
  'wanderer doctor [--json]',
  'wanderer guide',
  'wanderer documents parse FILE... [--text]',
  'wanderer documents import FILE... [--trip TRIP] [--yes] [--kind KIND] [--items JSON|-] [--include-low]',
  'wanderer updates --watch [--notify] [--interval MINUTES]',
];

function globalHelp() {
  const groups = new Map();
  for (const tool of tools) {
    const group = tool.name.split('_')[0];
    groups.set(group, [...(groups.get(group) ?? []), '  wanderer ' + spelling(tool)]);
  }
  return [
    'Wanderer by Yoink Labs: plan trips from the terminal or an AI assistant.',
    'Usage: wanderer [--json] COMMAND [flags]', '',
    'Session and setup:', ...SESSION_COMMANDS.map(line => '  ' + line), '',
    'Tools (wanderer COMMAND --help for flags):', ...[...groups.values()].flat(), '',
    'Output is a table on a terminal and JSON when piped or with --json. Exit codes: 0 ok, 1 error, 2 usage, 3 not signed in.',
    'WANDERER_TOKEN supplies a token (no file written). WANDERER_API_URL picks a server. WANDERER_TRIP sets the default trip.',
    'Docs: https://github.com/yoink-labs/Wanderer/tree/main/cli',
  ].join('\n');
}

export function guideText() {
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
    'Commands', ...SESSION_COMMANDS.map(line => '  ' + line), ...tools.map(tool => '  ' + usage(tool)),
  ].join('\n');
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
// Tool flags -> arguments
// ---------------------------------------------------------------------------

export async function parseToolArgs(tool, argv) {
  const { properties } = tool.inputSchema;
  const options = { 'json-input': { type: 'string' } };
  const fileFlag = Object.entries(properties).find(([, spec]) => isFileArray(spec) || isFileObject(spec));
  for (const [key, spec] of Object.entries(properties)) {
    if (fileFlag && key === fileFlag[0] && isFileArray(spec)) continue;
    options[key] = spec.type === 'boolean' ? { type: 'boolean' } : spec.type === 'array' ? { type: 'string', multiple: true } : { type: 'string' };
  }
  if (fileFlag) options.file = { type: 'string', multiple: isFileArray(fileFlag[1]) };
  if (OUTPUTS.has(tool.name)) options.out = { type: 'string' };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, allowNegative: true, allowPositionals: false, strict: true }); }
  catch (error) { throw usageError(error.message.replace(/\. To specify.*$/s, '.') + ` Run: wanderer ${spelling(tool)} --help`); }
  const { 'json-input': jsonInput, out, ...values } = parsed.values;
  const args = jsonInput ? await jsonValue(jsonInput === '-' ? '-' : await readFile(jsonInput, 'utf8').catch(() => { throw usageError('Cannot read ' + jsonInput); }), '--json-input') : {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw usageError('--json-input must be a JSON object of arguments.');

  for (const [key, value] of Object.entries(values)) {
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
    if (spec.type === 'boolean') args[key] = value;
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

// ---------------------------------------------------------------------------
// Commands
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

async function login(c, argv) {
  const { values } = parseArgs({ args: argv, options: { name: { type: 'string' }, 'read-only': { type: 'boolean' }, 'no-open': { type: 'boolean' }, 'token-stdin': { type: 'boolean' } }, strict: true });
  if (values['token-stdin']) {
    const token = (await readStdinText()).trim();
    if (!/^wnd_[0-9a-f-]{72}$/.test(token)) throw usageError('stdin does not hold a Wanderer token (wnd_…).');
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

async function authStatus(c) {
  if (!c.signedIn) throw new WandererError('Not signed in. Run `wanderer login` or set WANDERER_TOKEN.', { exit: 3 });
  const status = await c.request('/v1/device/status');
  return { signed_in: true, origin: c.origin, source: c.tokenSource, ...status };
}

async function logout(c, argv) {
  const { values } = parseArgs({ args: argv, options: { yes: { type: 'boolean' } }, strict: true });
  if (!c.signedIn) return { signed_in: false };
  if (!values.yes) return { preview: true, action: 'Revoke this token on the server and forget it here', origin: c.origin, source: c.tokenSource, next: 'wanderer logout --yes' };
  try { await c.request('/v1/device/logout', { method: 'POST', json: {} }); }
  catch (error) { if (error.status !== 401) throw error; }
  const forgotten = await c.forget();
  return { signed_in: false, revoked: true, forgot_file: forgotten, ...(c.tokenSource === 'WANDERER_TOKEN' ? { note: 'Unset WANDERER_TOKEN too.' } : {}) };
}

function tokens(argv) {
  const { values } = parseArgs({ args: argv, options: { 'no-open': { type: 'boolean' } }, allowPositionals: true, strict: true });
  if (!values['no-open'] && process.stderr.isTTY) openBrowser(CONNECT_URL);
  return { url: CONNECT_URL, note: 'Listing, creating and revoking tokens needs a signed-in browser or iPhone session (a token can never mint or revoke tokens). Bot tokens are shown once there.' };
}

async function useTrip(c, argv) {
  const { values, positionals } = parseArgs({ args: argv, options: { clear: { type: 'boolean' } }, allowPositionals: true, strict: true });
  if (values.clear) { await c.saveSettings({ origin: c.origin, trip: undefined, trip_title: undefined }); return { default_trip: null }; }
  if (!positionals.length) return { default_trip: c.defaultTrip ?? null, title: c.settings.trip_title ?? null, source: process.env.WANDERER_TRIP ? 'WANDERER_TRIP' : c.defaultTrip ? c.settingsFile : null };
  const trip = await c.request('/v1/cli', { json: { name: 'trips_show', arguments: { trip: positionals.join(' ') } }, write: false });
  await c.saveSettings({ origin: c.origin, trip: trip.id, trip_title: trip.title });
  return { default_trip: trip.id, title: trip.title };
}

function binaryPath() {
  return realpathSync(fileURLToPath(new URL('./bin/wanderer', import.meta.url)));
}

async function mcpInstall(argv) {
  const { values } = parseArgs({ args: argv, options: { client: { type: 'string' }, write: { type: 'boolean' } }, strict: true });
  const bin = binaryPath();
  const server = { command: process.execPath, args: [bin, 'mcp'] };
  const remote = { url: 'https://wanderer-api.yoinklabs.dev/mcp', headers: { Authorization: 'Bearer wnd_…' } };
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

async function doctor(env = process.env) {
  const checks = [];
  const add = (name, ok, detail, hint, required = true) => checks.push({ name, ok, required, detail, ...(ok ? {} : hint ? { hint } : {}) });
  const [major, minor] = process.versions.node.split('.').map(Number);
  add('node', major > 22 || (major === 22 && minor >= 18), process.versions.node, 'Install Node 22.18 or newer.');
  let c;
  try { c = await client(env); add('config', true, c.origin); } catch (error) { add('config', false, error.message); }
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
  if (process.platform === 'darwin') add('sips', has('sips'), has('sips') ? 'found' : 'missing', 'Optional: converts HEIC photos to JPEG.', false);
  const notifier = process.platform === 'darwin' ? 'osascript' : 'notify-send';
  add(notifier, has(notifier), has(notifier) ? 'found' : 'missing', 'Optional: desktop notifications for `updates --watch --notify`.', false);
  return { ok: checks.every(check => check.ok || !check.required), checks };
}

async function runTool(c, tool, args) {
  return c.request('/v1/cli', { json: { name: tool.name, arguments: args }, write: !tool.annotations.readOnlyHint });
}

/** Fills trip, uploads local files, and handles the destructive preview/--yes dance. */
async function callTool(c, tool, args, { quietPreview = false } = {}) {
  if (tool.inputSchema.properties.trip && args.trip === undefined && c.defaultTrip) args.trip = c.defaultTrip;
  const missing = tool.inputSchema.required.filter(key => args[key] === undefined);
  if (missing.length) throw usageError(`Missing ${missing.map(key => '--' + (key === 'files' ? 'file' : key)).join(', ')}.${missing.includes('trip') ? ' Or set a default with `wanderer use TRIP`.' : ''} See: wanderer ${spelling(tool)} --help`);
  args = await resolveFileArgs(c, tool.name, args, ref => tripResolver(c, ref));
  if (tool.annotations.destructiveHint && args.yes && !args.revision && !args.dry_run) {
    const preview = await runTool(c, tool, { ...args, yes: false });
    if (!quietPreview) process.stderr.write('Preview: ' + (preview.action ?? JSON.stringify(preview)) + '\n');
    args.revision = preview.revision;
  }
  return runTool(c, tool, args);
}

async function documents(c, argv, print) {
  const [sub, ...rest] = argv;
  if (sub === 'parse') {
    const { values, positionals } = parseArgs({ args: rest, options: { text: { type: 'boolean' } }, allowPositionals: true, strict: true });
    if (!positionals.length) throw usageError('Usage: wanderer documents parse FILE... [--text]');
    const results = [];
    for (const path of positionals) results.push(await readDocument(path));
    if (values.text) { process.stdout.write(results.map(r => r.text).join('\n\n') + '\n'); return undefined; }
    return results.length === 1 ? results[0] : results;
  }
  if (sub === 'import') {
    const { values, positionals } = parseArgs({ args: rest, options: { trip: { type: 'string' }, yes: { type: 'boolean' }, kind: { type: 'string' }, items: { type: 'string' }, 'include-low': { type: 'boolean' } }, allowPositionals: true, strict: true });
    if (!positionals.length) throw usageError('Usage: wanderer documents import FILE... [--trip TRIP] [--yes]');
    if (values.items && positionals.length > 1) throw usageError('--items replaces the parsed candidates of one file; import one file at a time.');
    const tool = tools.find(t => t.name === 'reservations_import');
    const results = [];
    for (const path of positionals) {
      const parsed = await readDocument(path);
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
  throw usageError('Usage: wanderer documents parse|import FILE...');
}

function notify(title, message) {
  if (process.platform === 'darwin' && has('osascript')) {
    spawnSync('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`], { stdio: 'ignore' });
  } else if (has('notify-send')) {
    spawnSync('notify-send', [title, message], { stdio: 'ignore' });
  }
}

async function watchUpdates(c, argv, asJSON) {
  const { values } = parseArgs({ args: argv, options: { watch: { type: 'boolean' }, notify: { type: 'boolean' }, interval: { type: 'string' }, trip: { type: 'string' }, since: { type: 'string' } }, strict: true });
  const minutes = Math.max(1, Number(values.interval ?? 5));
  const tool = tools.find(t => t.name === 'updates');
  let since = values.since;
  for (;;) {
    const result = await runTool(c, tool, { ...(since ? { since } : {}), ...(values.trip ? { trip: values.trip } : {}) });
    for (const update of [...result.updates].reverse()) {
      if (asJSON) process.stdout.write(JSON.stringify(update) + '\n');
      else process.stdout.write(`${update.created_at.slice(0, 16).replace('T', ' ')}  ${update.trip_title ?? ''}  ${update.summary ?? update.title}\n`);
      if (values.notify) notify(update.trip_title ?? 'Wanderer', update.summary ?? update.title);
    }
    since = result.cursor ?? since;
    await sleep(minutes * 60_000);
  }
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
    const tool = findTool(words);
    if (!args.length || args[0] === 'help' || (wantsHelp && !tool)) {
      const text = args[0] === 'help' && findTool(args.slice(1)) ? toolHelp(findTool(args.slice(1))) : globalHelp();
      return asJSON && argv.includes('--json') ? print({ help: text }) : process.stdout.write(text + '\n');
    }
    if (wantsHelp) return argv.includes('--json') ? print({ help: toolHelp(tool), tool }) : process.stdout.write(toolHelp(tool) + '\n');
    if (args[0] === 'guide') return process.stdout.write(guideText() + '\n');
    if (args[0] === 'doctor') {
      const report = await doctor();
      if (!report.ok) process.exitCode = 1;
      return print(asJSON ? report : report.checks.map(({ name, ok, required, detail, hint }) => ({ check: name, status: ok ? 'ok' : required ? 'MISSING' : 'optional', detail, hint })));
    }
    if (args[0] === 'tokens') return print(tokens(args.slice(1)));
    if (args[0] === 'mcp' && args[1] === 'install') return print(await mcpInstall(args.slice(2)));

    const c = await client();
    if (args[0] === 'mcp' && args.length === 1) return await serve(c);
    if (args[0] === 'login') return print(await login(c, args.slice(1)));
    if (args[0] === 'logout') return print(await logout(c, args.slice(1)));
    if (args[0] === 'auth' && args[1] === 'status') return print(await authStatus(c));
    if (args[0] === 'use') return print(await useTrip(c, args.slice(1)));
    if (args[0] === 'documents') return print(await documents(c, args.slice(1), print));
    if (args[0] === 'updates' && args.includes('--watch')) return await watchUpdates(c, args.slice(1), asJSON);
    if (!tool) throw usageError(`Unknown command "${words.join(' ')}". Run: wanderer --help`);
    if (tool.local) {
      const { args: toolArgs } = await parseToolArgs(tool, args.slice(spelling(tool).split(' ').length));
      return print(await readDocument(toolArgs.path ?? ''));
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
      process.stderr.write('wanderer: ' + message + '\n');
      for (const candidate of error.details?.candidates ?? []) process.stderr.write(`  ${candidate.id}  ${candidate.title}\n`);
    }
    process.exitCode = exit;
  }
}

