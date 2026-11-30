import {test} from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,writeFile,rm,symlink} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {agentBindingIdentity} from './agent-binding-identity.mjs';
test('binding identity detects a changed account or selected transport without exposing credential material',async t=>{const dir=await mkdtemp(join(tmpdir(),'binding-id-'));t.after(()=>rm(dir,{recursive:true,force:true}));await writeFile(join(dir,'config.toml'),'model="fixture"');await writeFile(join(dir,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:'owner-a',id_token:'synthetic'}}));const deps={env:{CODEX_HOME:dir}};const a=await agentBindingIdentity('codex',deps);assert.equal(a.length,64);await writeFile(join(dir,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:'owner-b',id_token:'synthetic'}}));assert.notEqual(await agentBindingIdentity('codex',deps),a);await assert.rejects(()=>agentBindingIdentity('codex',{env:{CODEX_HOME:dir,OPENAI_BASE_URL:'https://synthetic.invalid'}}),/没有切换账号|端点/);await writeFile(join(dir,'settings.json'),'{}');await writeFile(join(dir,'models.json'),'{"baseUrl":"https://first.invalid"}');const piDeps={env:{PI_CODING_AGENT_DIR:dir}};const first=await agentBindingIdentity('pi',piDeps);await writeFile(join(dir,'models.json'),'{"baseUrl":"https://second.invalid"}');assert.notEqual(await agentBindingIdentity('pi',piDeps),first);});

test('a logged-in Codex with the built-in defaults has a binding even without config.toml', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'binding-defaults-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deps = { env: { CODEX_HOME: dir } };
  await assert.rejects(agentBindingIdentity('codex', deps), { code: 'binding_identity_unknown' });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'fixture', id_token: 'synthetic' } }));
  const builtin = await agentBindingIdentity('codex', deps);
  assert.match(builtin, /^[a-f0-9]{64}$/);
  const config = join(dir, 'config.toml');
  await writeFile(config, '');
  assert.equal(await agentBindingIdentity('codex', deps), builtin);
  await writeFile(config, 'model="selected-model"');
  assert.notEqual(await agentBindingIdentity('codex', deps), builtin);
  await rm(config);
  if (process.platform !== 'win32') {
    await symlink(join(dir, 'missing.toml'), config);
    await assert.rejects(agentBindingIdentity('codex', deps), { code: 'binding_identity_unknown' });
  }
});
