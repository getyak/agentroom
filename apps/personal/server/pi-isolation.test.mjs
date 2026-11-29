import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { guestPiSession, piGuestBindings } from './pi-isolation.mjs';

test('Pi guest keeps the selected transport and credential in a private home', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentroom-pi-guest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = join(root, 'owner'), work = join(root, 'work');
  await mkdir(owner, { mode: 0o700 }); await mkdir(work, { mode: 0o700 });
  const credential = { type: 'api_key', key: 'synthetic-owner-token' };
  const route = { api: 'openai-completions', baseUrl: 'https://api.fixture.test/v1', models: [{ id: 'selected' }] };
  const write = (name, value) => writeFile(join(owner, name), JSON.stringify(value), { mode: 0o600 });
  await write('auth.json', { selected: credential, unrelated: { type: 'api_key', key: 'synthetic-other-token' } });
  await write('models.json', { providers: { selected: route, unrelated: { apiKey: 'synthetic-catalog-token' } } });
  await write('settings.json', { packages: ['untrusted-plugin'], theme: 'private-theme' });
  const deps = { env: { PI_CODING_AGENT_DIR: owner, PATH: '/usr/bin', PI_CODING_AGENT_SESSION_DIR: '/private/history', OWNER_SECRET: 'synthetic-secret' } };
  const proof = (await piGuestBindings(deps)).get('selected');
  assert.match(proof, /^[a-f0-9]{64}$/);
  const session = await guestPiSession(work, deps, { provider: 'selected', model: 'selected', thinking: 'low' }, proof);
  const read = async name => JSON.parse(await readFile(join(session.deps.home, name), 'utf8'));
  assert.deepEqual(await read('auth.json'), { selected: credential });
  assert.deepEqual(await read('models.json'), { providers: { selected: route } });
  assert.deepEqual(await read('settings.json'), { defaultProvider: 'selected', defaultModel: 'selected', defaultThinkingLevel: 'low' });
  assert.equal((await stat(join(session.deps.home, 'auth.json'))).mode & 0o777, 0o600);
  assert.equal(session.deps.env.OWNER_SECRET, undefined);
  assert.equal(session.deps.env.PI_CODING_AGENT_SESSION_DIR, join(session.deps.home, 'sessions'));
  await session.close();
  await assert.rejects(stat(session.deps.home), { code: 'ENOENT' });
  await write('models.json', { providers: { selected: { ...route, baseUrl: 'https://changed.fixture.test/v1' } } });
  await assert.rejects(guestPiSession(work, deps, { provider: 'selected', model: 'selected' }, proof));
});

test('Pi guest requires declarative credentials and endpoint configuration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentroom-pi-guest-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'auth.json'), JSON.stringify({ commands: { type: 'api_key', key: '!hidden' },
    override: { type: 'api_key', key: 'synthetic' } }), { mode: 0o600 });
  await writeFile(join(root, 'models.json'), JSON.stringify({ providers: {
    commands: { apiKey: 'would-be-fallback' }, override: { headers: { Authorization: '$ENV' } },
    nested: { apiKey: 'synthetic', models: [{ id: 'nested', baseUrl: 'file:///not-an-api' }] },
    sampling: { apiKey: 'synthetic', modelOverrides: { model: { samplingParams: { tools: ['undeclared'] } } } },
    unknown: { apiKey: 'synthetic-literal' },
    declarative: { apiKey: 'synthetic-literal', api: 'openai-completions', baseUrl: 'https://public.fixture.test/v1', models: [{ id: 'test' }] },
  } }), { mode: 0o600 });
  const bindings = await piGuestBindings({ env: { PI_CODING_AGENT_DIR: root } });
  assert.deepEqual([...bindings.keys()], ['declarative']);
});
