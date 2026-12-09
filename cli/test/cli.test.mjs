import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { tools } from '../lib/catalog.mjs';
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
  const expenses = tool('expenses_add');
  const { args } = await parseToolArgs(expenses, ['--title', 'Dinner', '--amount', '84.20', '--with', 'maya', '--with', 'alex', '--values', '2,1', '--split', 'shares', '--file', 'a.jpg', '--file', 'b.pdf']);
  assert.deepEqual(args, { title: 'Dinner', amount: 84.2, with: ['maya', 'alex'], values: [2, 1], split: 'shares', files: [{ path: 'a.jpg' }, { path: 'b.pdf' }] });
  assert.deepEqual((await parseToolArgs(expenses, ['--with', '["a","b"]'])).args.with, ['a', 'b']);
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
  assert.equal((await run(['--version'])).stdout.trim(), 'wanderer 0.1.0');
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
  const ambiguous = await run(['places', 'remove', '--trip', 'Porto', '--place', 'senso'], { env });
  assert.equal(ambiguous.status, 1);
  assert.deepEqual(JSON.parse(ambiguous.stderr).error.candidates.map(c => c.id), ['p1', 'p2']);
});

test('documents import previews without uploading, then uploads with --yes', async t => {
  const { requests, env } = await fakeServer(t, ({ url, json }) => {
    if (url === '/v1/cli' && json.name === 'trips_show') return [200, { id: 'trip-9' }];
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
  const { requests, env } = await fakeServer(t, ({ url, json }) => {
    if (url === '/v1/cli') return [200, { id: 'trip-5' }];
    if (url.endsWith('/attachments')) return [201, { id: 'att-5' }];
    if (json.method === 'tools/list') return [200, { jsonrpc: '2.0', id: json.id, result: { tools: [{ name: 'trips_list' }] } }];
    if (json.method === 'notifications/initialized') return [202, undefined];
    return [200, { jsonrpc: '2.0', id: json.id, result: { content: [{ type: 'text', text: JSON.stringify(json.params.arguments) }] } }];
  });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'documents_read', arguments: { path: fixture('hotel-confirmation.txt') } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'files_add', arguments: { trip: 'Lisbon', file: { path: fixture('hotel-confirmation.txt') } } } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n';
  const result = await run(['mcp'], { env, input: lines });
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 3, result.stderr);
  assert.deepEqual(replies[0].result.tools.map(t => t.name), ['trips_list', 'documents_read']);
  assert.equal(replies[1].result.structuredContent.candidates[0].confirmation_code, 'HS48213');
  assert.deepEqual(JSON.parse(replies[2].result.content[0].text), { trip: 'Lisbon', file: { attachment_id: 'att-5' } });
  assert.ok(requests.find(r => r.url === '/mcp' && r.json.params?.name === 'files_add').headers['idempotency-key']);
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
