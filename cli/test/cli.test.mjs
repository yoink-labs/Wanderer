import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { tools } from '../lib/catalog.mjs';
import version from '../release/version.json' with { type: 'json' };
import { findTool, parseToolArgs } from '../wanderer.mjs';

const launcher = fileURLToPath(new URL('../bin/wanderer', import.meta.url));
const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));
const TOKEN = 'wnd_' + '11111111-1111-4111-8111-111111111111' + '22222222-2222-4222-8222-222222222222';
const tool = name => tools.find(t => t.name === name);

function run(args, { env = {}, input } = {}) {
  return new Promise(resolve => {
    const child = spawn(launcher, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** A fake Worker that records requests and answers per route. */
async function fakeServer(t, answer) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const json = req.headers['content-type'] === 'application/json' ? JSON.parse(raw.toString('utf8') || 'null') : undefined;
    const entry = { method: req.method, url: req.url, headers: req.headers, json, bytes: raw.length };
    requests.push(entry);
    const [status, body] = await answer(entry);
    res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const dir = await mkdtemp(join(tmpdir(), 'wanderer-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { requests, env: { WANDERER_API_URL: 'http://127.0.0.1:' + server.address().port, WANDERER_TOKEN: TOKEN, XDG_CONFIG_HOME: dir }, dir };
}

test('flags: repeatable lists, numbers, JSON, negation and stdin JSON', async () => {
  const suggestions = [{ name: 'Cafe', category: 'food', tags: ['coffee', 'chess'] }];
  assert.deepEqual((await parseToolArgs(tool('suggestions_add'), ['--suggestions', JSON.stringify(suggestions), '--dry_run'])).args,
    { suggestions, dry_run: true });
  assert.deepEqual((await parseToolArgs(tool('places_update'), ['--tags', '[]', '--lookup'])).args, { tags: [], lookup: true });
  const expenses = tool('expenses_add');
  const { args } = await parseToolArgs(expenses, ['--title', 'Dinner', '--amount', '84.20', '--with', 'maya', '--with', 'alex', '--values', '2,1', '--split', 'shares', '--file', 'a.jpg', '--file', 'b.pdf']);
  assert.deepEqual(args, { title: 'Dinner', amount: 84.2, with: ['maya', 'alex'], values: [2, 1], split: 'shares', files: [{ path: 'a.jpg' }, { path: 'b.pdf' }] });
  assert.deepEqual((await parseToolArgs(expenses, ['--with', '["a","b"]'])).args.with, ['a', 'b']);
  const payers = [{ payer: 'me', amount: 106.6 }, { external_payer: 'Club', amount: 200 }];
  assert.deepEqual((await parseToolArgs(expenses, ['--payers', JSON.stringify(payers), '--subcategory', 'flights', '--reservation_ids', '["out","back"]'])).args,
    { payers, subcategory: 'flights', reservation_ids: ['out', 'back'] });
  assert.deepEqual((await parseToolArgs(tool('reservations_update'), ['--expense_ids', '[]'])).args, { expense_ids: [] });
  assert.deepEqual((await parseToolArgs(tool('receipts_add'), ['--expense_ids', 'Fare', '--expense_ids', 'Bag', '--file', 'receipt.pdf'])).args,
    { expense_ids: ['Fare', 'Bag'], files: [{ path: 'receipt.pdf' }] });
  assert.equal((await parseToolArgs(tool('places_visit'), ['--place', 'x', '--no-visited'])).args.visited, false);
  assert.deepEqual((await parseToolArgs(tool('reservations_add'), ['--metadata', '{"seat":"3A"}'])).args.metadata, { seat: '3A' });
  assert.deepEqual((await parseToolArgs(tool('files_add'), ['--file', 'x.pdf'])).args.file, { path: 'x.pdf' });
  assert.equal((await parseToolArgs(tool('files_get'), ['--file', 'receipt', '--out', 'r.jpg'])).out, 'r.jpg');
  await assert.rejects(parseToolArgs(expenses, ['--amount', 'lots']), /must be a number/);
  await assert.rejects(parseToolArgs(expenses, ['--bogus']), /Unknown option/);
  assert.equal(findTool(['settle', 'up', 'x']).name, 'settle_up');
  assert.equal(findTool(['reservations', 'import']).name, 'reservations_import');
  assert.equal(findTool(['nope']), null);
});

test('help, version, guide and exit codes work offline', async () => {
  assert.equal((await run(['--version'])).stdout.trim(), `wanderer ${version}`);
  const help = (await run(['--help'])).stdout;
  for (const command of ['trips context', 'reservations import', 'receipts add', 'flights track', 'documents parse', 'mcp install']) assert.match(help, new RegExp(command));
  assert.match((await run(['reservations', 'add', '--help'])).stdout, /--file PATH \.\.\./);
  const guide = (await run(['guide'])).stdout;
  assert.match(guide, /trips_context/);
  assert.match(guide, /wanderer expenses add/);
  const usage = await run(['trips', 'list', '--bogus']);
  assert.equal(usage.status, 2);
  assert.equal((await run(['nonsense'])).status, 2);
  const dir = await mkdtemp(join(tmpdir(), 'wanderer-cli-'));
  const signedOut = await run(['trips', 'list', '--json'], { env: { XDG_CONFIG_HOME: dir } });
  assert.equal(signedOut.status, 3);
  assert.match(JSON.parse(signedOut.stderr).error.message, /Not signed in/);
  await rm(dir, { recursive: true, force: true });
});

test('session commands have their own help and flags; tokens sub-words are checked', async () => {
  const login = (await run(['login', '--help'])).stdout;
  assert.match(login, /^wanderer login \[--name NAME\]/);
  assert.match(login, /--token-stdin/);
  assert.doesNotMatch(login, /Tools \(wanderer COMMAND/);
  const updates = (await run(['updates', '--help'])).stdout;
  assert.match(updates, /^wanderer updates \[--since VALUE\]/);
  assert.match(updates, /--limit VALUE +Most updates to return/);
  assert.match(updates, /--interval MINUTES/);
  assert.match((await run(['updates', '--watch', '--help'])).stdout, /^wanderer updates --watch/);
  assert.match((await run(['help', 'mcp', 'install'])).stdout, /^wanderer mcp install --client/);
  assert.match((await run(['visited', 'add', '--help'])).stdout, /--year VALUE +Year of the visit/);
  assert.equal(JSON.parse((await run(['tokens', 'create', '--no-open', '--json'])).stdout).action, 'create');
  assert.equal((await run(['tokens', 'mint'])).status, 2);
  assert.equal((await run(['login', '--bogus'])).status, 2);
  assert.equal((await run(['mcp', 'extra'])).status, 2);
});

test('updates --watch takes the updates flags and pages through has_more at once', async t => {
  const { requests, env } = await fakeServer(t, ({ json }) => {
    const first = !json.arguments.since;
    return [200, {
      updates: [{ id: first ? 'u1' : 'u2', created_at: '2026-12-08T10:00:00.000Z', summary: first ? 'one' : 'two\u001b[2J' }],
      cursor: first ? 'c1' : 'c2',
      has_more: first,
    }];
  });
  const child = spawn(launcher, ['updates', '--watch', '--limit', '5', '--trip', 'Kyoto'], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
  let stdout = '';
  child.stdout.on('data', d => { stdout += d; });
  t.after(() => child.kill());
  for (let i = 0; i < 100 && stdout.split('\n').length < 3; i += 1) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(requests.map(r => r.json.arguments), [{ limit: 5, trip: 'Kyoto' }, { limit: 5, trip: 'Kyoto', since: 'c1' }]);
  assert.match(stdout, /one/);
  assert.doesNotMatch(stdout, /\u001b/);
});

test('terminal output drops control characters from server values', async () => {
  const { human } = await import('../lib/format.mjs');
  const text = human({ title: 'Trip\u001b]0;pwned\u0007', items: [{ name: 'a\u001b[31mb', note: 'x\u202ey' }] });
  assert.doesNotMatch(text, /[\u001b\u0007\u202e]/);
  assert.match(text, /Trip\]0;pwned/);
});

test('tool calls fill the default trip, upload local files first and send an Idempotency-Key on writes', async t => {
  const { requests, env } = await fakeServer(t, ({ url, json }) => {
    if (url === '/v1/cli' && json.name === 'trips_show') return [200, { id: 'trip-1', title: 'Kyoto' }];
    if (url === '/v1/trips/trip-1/attachments') return [201, { id: 'att-1', name: 'receipt.jpg' }];
    if (url === '/v1/cli') return [200, { ok: true, echo: json }];
    return [404, { error: { code: 'not_found', message: 'No such route.' } }];
  });
  const result = await run(['expenses', 'add', '--title', 'Dinner', '--amount', '84.20', '--file', fixture('receipt.jpg'), '--json'], { env: { ...env, WANDERER_TRIP: 'Kyoto' } });
  assert.equal(result.status, 0, result.stderr);
  const upload = requests.find(r => r.url === '/v1/trips/trip-1/attachments');
  assert.equal(upload.headers['content-type'], 'image/jpeg');
  assert.equal(upload.headers['x-file-name'], 'receipt.jpg');
  const call = requests.at(-1);
  assert.deepEqual(call.json, { name: 'expenses_add', arguments: { title: 'Dinner', amount: 84.2, files: [{ attachment_id: 'att-1' }], trip: 'Kyoto' } });
  assert.match(call.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
  assert.equal(call.headers.authorization, 'Bearer ' + TOKEN);
  // Reads carry no key.
  await run(['trips', 'list', '--json'], { env });
  assert.equal(requests.at(-1).headers['idempotency-key'], undefined);
});

test('trips update accepts a cover URL, attachment or local image without adding a trip file', async t => {
  const update = tool('trips_update');
  const url = 'https://images.example/terranea.jpg';
  assert.deepEqual((await parseToolArgs(update, ['--cover', url])).args.cover, { url });
  assert.deepEqual((await parseToolArgs(update, ['--cover', '{"attachment_id":"photo"}'])).args.cover, { attachment_id: 'photo' });
  const { requests, env } = await fakeServer(t, () => [200, { id: 'trip-1' }]);
  const path = fixture('receipt.jpg');
  const args = ['trips', 'update', '--trip', 'Terranea', '--cover', path];
  const preview = await run([...args, '--dry_run'], { env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(requests.at(-1).json.arguments.cover.content_base64, undefined);
  const result = await run(args, { env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(requests.every(r => r.url === '/v1/cli' && !JSON.stringify(r.json).includes(path)));
  assert.deepEqual(requests.at(-1).json.arguments, {
    trip: 'trip-1', cover: { mime_type: 'image/jpeg', content_base64: (await readFile(path)).toString('base64') },
  });
});

test('--yes on a destructive tool confirms against the preview revision; ambiguity lists candidates', async t => {
  const { requests, env } = await fakeServer(t, ({ json }) => {
    if (json.arguments.place === 'senso') return [409, { error: { code: 'ambiguous', message: '"senso" matches 2 stops.', candidates: [{ id: 'p1', title: 'Senso-ji' }, { id: 'p2', title: 'Senso-ji shop' }] } }];
    if (!json.arguments.yes) return [200, { preview: true, action: 'Delete the stop "Lello"', revision: 'rev-123' }];
    return [200, { applied: true }];
  });
  const done = await run(['places', 'remove', '--trip', 'Porto', '--place', 'Lello', '--yes', '--json'], { env });
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), { applied: true });
  assert.equal(requests[0].json.arguments.yes, false);
  assert.equal(requests[1].json.arguments.revision, 'rev-123');
  const deletion = await run(['suggestions', 'comment', 'delete', '--trip', 'Porto', '--place', 'Lello', '--comment', 'abc123', '--yes', '--json'], { env });
  assert.equal(deletion.status, 0, deletion.stderr);
  assert.equal(requests[2].json.name, 'suggestions_comment_delete');
  assert.equal(requests[2].json.arguments.yes, false);
  assert.equal(requests[3].json.arguments.revision, 'rev-123');
  const ambiguous = await run(['places', 'remove', '--trip', 'Porto', '--place', 'senso'], { env });
  assert.equal(ambiguous.status, 1);
  assert.deepEqual(JSON.parse(ambiguous.stderr).error.candidates.map(c => c.id), ['p1', 'p2']);
});

test('documents import previews without uploading, then uploads with --yes', async t => {
  let alreadyImported = false;
  const { requests, env } = await fakeServer(t, ({ url, json }) => {
    if (url === '/v1/cli' && json.name === 'trips_show') return [200, { id: 'trip-9' }];
    if (json?.arguments?.dry_run) return [200, { dry_run: true, result: { would_create: alreadyImported ? [] : json.arguments.items } }];
    if (url.endsWith('/attachments')) return [201, { id: 'att-9', name: 'trip.ics' }];
    return [200, json.arguments.yes ? { created: [{ id: 'r1' }], skipped: [] } : { preview: true, would_create: json.arguments.items }];
  });
  const preview = JSON.parse((await run(['documents', 'import', fixture('trip.ics'), '--trip', 'Spain', '--json'], { env })).stdout);
  assert.equal(preview.preview, true);
  assert.equal(preview.would_create[0].title, 'Flight XY 789 OPO to MAD');
  assert.equal(requests.some(r => r.url.endsWith('/attachments')), false);
  const done = JSON.parse((await run(['documents', 'import', fixture('trip.ics'), '--trip', 'Spain', '--yes', '--json'], { env })).stdout);
  assert.deepEqual(done.created, [{ id: 'r1' }]);
  assert.deepEqual(requests.at(-1).json.arguments.file, { attachment_id: 'att-9' });
  alreadyImported = true;
  const repeat = await run(['documents', 'import', fixture('trip.ics'), '--trip', 'Spain', '--yes', '--json'], { env });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(requests.filter(r => r.url.endsWith('/attachments')).length, 1, 'a duplicate must not upload another copy');
  assert.equal(requests.at(-1).json.arguments.file, undefined);
});

test('login --token-stdin saves a verified token without it touching argv', async t => {
  const { requests, env, dir } = await fakeServer(t, ({ url }) => (url === '/v1/device/status' ? [200, { name: 'bot', scope: 'read', kind: 'bot' }] : [404, {}]));
  const { WANDERER_TOKEN, ...noToken } = env;
  const result = await run(['login', '--token-stdin', '--json'], { env: noToken, input: TOKEN + '\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).scope, 'read');
  assert.equal(requests[0].headers.authorization, 'Bearer ' + WANDERER_TOKEN);
  assert.equal(JSON.parse(await readFile(join(dir, 'wanderer', 'credentials.json'), 'utf8')).token, TOKEN);
  assert.equal((await run(['login', '--token-stdin'], { env: noToken, input: 'nope' })).status, 2);
});

test('the stdio bridge adds documents_read, answers it locally and uploads {path} files', async t => {
  const { requests, env, dir } = await fakeServer(t, ({ url, json }) => {
    if (url === '/v1/cli') return [200, { id: 'trip-5' }];
    if (url.endsWith('/attachments')) return [201, { id: 'att-5' }];
    if (json.method === 'tools/list') return [200, { jsonrpc: '2.0', id: json.id, result: { tools: [{ name: 'trips_list' }] } }];
    if (json.method === 'notifications/initialized') return [202, undefined];
    return [200, { jsonrpc: '2.0', id: json.id, result: { content: [{ type: 'text', text: JSON.stringify(json.params.arguments) }] } }];
  });
  // Paths from an assistant: an ordinary folder works; hidden folders, the
  // CLI's own settings folder and non-document files are refused.
  const files = join(dir, 'Documents');
  await mkdir(join(files, '.secret'), { recursive: true });
  await mkdir(join(dir, 'wanderer'), { recursive: true });
  const hotel = join(files, 'hotel-confirmation.txt');
  await copyFile(fixture('hotel-confirmation.txt'), hotel);
  const photo = join(files, 'Terranea.jpg');
  await copyFile(fixture('receipt.jpg'), photo);
  await copyFile(fixture('hotel-confirmation.txt'), join(files, '.secret', 'hotel.txt'));
  await copyFile(fixture('hotel-confirmation.txt'), join(dir, 'wanderer', 'notes.txt'));
  await writeFile(join(files, 'credentials.json'), '{}');
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    call(2, 'documents_read', { path: hotel }),
    call(3, 'files_add', { trip: 'Lisbon', file: { path: hotel } }),
    call(4, 'documents_read', { path: join(files, '.secret', 'hotel.txt') }),
    call(5, 'documents_read', { path: join(dir, 'wanderer', 'notes.txt') }),
    call(6, 'files_add', { trip: 'Lisbon', file: { path: join(files, 'credentials.json') } }),
    call(7, 'files_add', { trip: 'Lisbon', file: { path: '-' } }),
    call(8, 'trips_update', { trip: 'Lisbon', cover: { path: photo } }),
  ].map(line => JSON.stringify(line)).join('\n') + '\n';
  const result = await run(['mcp'], { env, input: lines });
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 8, result.stderr);
  const cover = JSON.parse(replies[7].result.content[0].text).cover;
  assert.deepEqual(cover, { mime_type: 'image/jpeg', content_base64: (await readFile(photo)).toString('base64') });
  assert.deepEqual(replies[0].result.tools.map(t => t.name), ['trips_list', 'documents_read']);
  assert.equal(replies[1].result.structuredContent.candidates[0].confirmation_code, 'HS48213');
  assert.deepEqual(JSON.parse(replies[2].result.content[0].text), { trip: 'Lisbon', file: { attachment_id: 'att-5' } });
  assert.ok(requests.find(r => r.url === '/mcp' && r.json.params?.name === 'files_add').headers['idempotency-key']);
  for (const [reply, pattern] of [[replies[3], /Hidden/], [replies[4], /settings folder/], [replies[5], /Only documents and images/], [replies[6], /Only a person/]]) {
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, pattern);
  }
  assert.equal(requests.filter(r => r.url.endsWith('/attachments')).length, 1);
});

test('mcp install prints configs with absolute paths', async () => {
  const cursor = JSON.parse((await run(['mcp', 'install', '--client', 'cursor', '--json'])).stdout);
  assert.equal(cursor.config.mcpServers.wanderer.args[1], 'mcp');
  assert.ok(cursor.config.mcpServers.wanderer.args[0].endsWith('/bin/wanderer'));
  assert.equal(cursor.remote_alternative.mcpServers.wanderer.url, 'https://wanderer-api.yoinklabs.dev/mcp');
  assert.match(JSON.parse((await run(['mcp', 'install', '--client', 'claude-code', '--json'])).stdout).command, /^claude mcp add wanderer -- /);
  assert.equal((await run(['mcp', 'install', '--client', 'nope'])).status, 2);
});

test('the npm package ships every module the CLI imports, at the released version', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, JSON.parse(await readFile(join(root, 'release/version.json'), 'utf8')));
  assert.deepEqual(pkg.dependencies ?? {}, {});
  const packed = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
  const files = JSON.parse(packed.stdout)[0].files.map(f => f.path);
  for (const dir of ['lib', 'lib/documents']) {
    for (const file of (await readdir(join(root, dir))).filter(f => f.endsWith('.mjs'))) assert.ok(files.includes(`${dir}/${file}`), `${dir}/${file} missing from the package`);
  }
  for (const file of ['bin/wanderer', 'wanderer.mjs', 'release/version.json', 'install.sh', 'README.md']) assert.ok(files.includes(file), file);
  assert.ok(!files.some(f => f.startsWith('test/')), 'tests stay out of the package');
});

test('local Google sources attach bytes and keep access opt-in for MCP', async t => {
  const { googleFile } = await import('../lib/googleFiles.mjs');
  const { requests, env, dir } = await fakeServer(t, ({ url, json }) => {
    if (json?.name === 'trips_show') return [200, { id: 't' }];
    return url.endsWith('/attachments') ? [201, { id: 'file' }] : [200, { ok: true }];
  });
  await writeFile(join(dir, 'gws'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const params = JSON.parse(args[args.indexOf('--params') + 1]);
if (params.format === 'raw') console.log(JSON.stringify({raw: Buffer.from('Subject: Test').toString('base64url')}));
else if (params.alt === 'media') require('node:fs').writeFileSync(args[args.indexOf('--output') + 1], '%PDF');
else if (params.messageId) console.log(JSON.stringify({data: 'JVBERg'}));
else console.log(JSON.stringify({name: 'receipt.pdf', size: '4', mimeType: 'application/pdf'}));`, { mode: 0o700 });
  const googleEnv = { ...env, TMPDIR: dir, PATH: dir + ':' + process.env.PATH };
  const privateBooking = await run(['reservations', 'add', '--trip', 'T', '--title', 'Private', '--private', '--file', 'gmail:msg1'], { env: googleEnv });
  assert.match(privateBooking.stderr, /shared bookings only/);
  assert.equal(requests.length, 0, 'a private booking must never upload a file to the trip');
  const args = ['receipts', 'add', '--trip', 'T', '--expense', 'X', '--file', 'drive:doc1', '--file', 'gmail:msg1',
    '--file', '{"path":"gmail:msg1:att","name":"ticket.pdf"}'];
  const result = await run(args, { env: googleEnv });
  assert.equal(result.status, 0, result.stderr);
  const uploads = requests.filter(r => r.url.endsWith('/attachments'));
  assert.deepEqual(uploads.map(r => [r.headers['x-file-name'], r.bytes]).sort(), [['message.eml', 13], ['receipt.pdf', 4], ['ticket.pdf', 4]]);
  assert.deepEqual(requests.at(-1).json.arguments.files, Array(3).fill({ attachment_id: 'file' }));
  if (process.env.WANDERER_MCP_GOOGLE_FILES !== '1') {
    await assert.rejects(googleFile('gmail:msg1', '', 100, { trusted: false, preview: true }), /disabled/);
  }
});
