import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apiOrigin, client, PRODUCTION } from '../lib/client.mjs';

const TOKEN = 'wnd_' + '11111111-1111-4111-8111-111111111111' + '22222222-2222-4222-8222-222222222222';

test('credentials are private, origin-bound and forgotten independently of env overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wanderer-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: dir };
  assert.equal((await client(env)).origin, 'https://wanderer-api.yoinklabs.dev');
  assert.equal(PRODUCTION, 'https://wanderer-api.yoinklabs.dev');
  const first = await client({ ...env, WANDERER_API_URL: 'https://example.test' });
  await assert.rejects(first.save('spl_nope'), /not a Wanderer token/);
  await first.save(TOKEN);
  const file = join(dir, 'wanderer', 'credentials.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await client(env)).origin, 'https://example.test');
  assert.equal((await client(env)).tokenSource, file);
  assert.equal((await client({ ...env, WANDERER_API_URL: 'https://other.test' })).signedIn, false);
  const fromEnv = await client({ ...env, WANDERER_TOKEN: 'wnd_env' });
  assert.equal(fromEnv.tokenSource, 'WANDERER_TOKEN');
  assert.equal(fromEnv.origin, 'https://wanderer-api.yoinklabs.dev');
  await fromEnv.forget();
  assert.equal((await client(env)).signedIn, true);
  await (await client(env)).forget();
  assert.equal((await client(env)).signedIn, false);
});

test('the default trip is saved per origin and WANDERER_TRIP overrides it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wanderer-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: dir, WANDERER_API_URL: 'https://example.test' };
  await (await client(env)).saveSettings({ origin: 'https://example.test', trip: 'trip-1', trip_title: 'Japan' });
  assert.equal((await client(env)).defaultTrip, 'trip-1');
  assert.equal((await client({ ...env, WANDERER_TRIP: 'Porto' })).defaultTrip, 'Porto');
  assert.equal((await client({ ...env, WANDERER_API_URL: 'https://other.test' })).defaultTrip, undefined);
  assert.equal(JSON.parse(await readFile(join(dir, 'wanderer', 'config.json'), 'utf8')).trip_title, 'Japan');
});

test('API origins must be https (http only on localhost)', () => {
  assert.throws(() => apiOrigin('http://example.test'));
  assert.throws(() => apiOrigin('https://user@example.test'));
  assert.throws(() => apiOrigin('https://example.test/path'));
  assert.equal(apiOrigin('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
});
