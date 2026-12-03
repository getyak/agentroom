import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexConversationTransport } from './codex-isolation.mjs';

test('isolated Codex accepts local preferences while rejecting custom transport', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agentroom-codex-config-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, '.codex');
  await mkdir(directory);
  const path = join(directory, 'config.toml');
  const settings = `
model = "fixture-model"
personality = "pragmatic"
service_tier = "fast"

[notice]
hide_full_access_warning = true

[notice.model_migrations]
old = "new"

[hooks]
SessionStart = []

[shell_environment_policy]
inherit = "none"
`;
  const deps = { home, env: {} };
  await writeFile(path, settings);
  assert.deepEqual(await codexConversationTransport(deps), { serviceTier: 'fast' });
  assert.equal(await codexConversationTransport({ ...deps, env: { OPENAI_API_BASE: 'https://custom.example' } }), null);
  for (const [key, config] of [
    ['base URL', 'openai_base_url = "https://custom.example"\n' + settings],
    ['profile', 'profile = "work"\n' + settings],
    ['custom provider', settings + '[model_providers.custom]\nbase_url = "https://custom.example"\n'],
    ['unknown table', settings + '[future_transport]\n'],
  ]) {
    await writeFile(path, config);
    assert.equal(await codexConversationTransport(deps), null, key);
  }
});
