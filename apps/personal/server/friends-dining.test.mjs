import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';

async function fixture(t, catalogLifetime = 3600_000) {
  const root = await mkdtemp(join(tmpdir(), 'friends-dining-'));
  const codes = new Map();
  let now = Date.now();
  const diningCatalogFile = join(root, 'trusted-catalog.json');
  await writeFile(diningCatalogFile, JSON.stringify({ version: 1, validUntil: new Date(now + catalogLifetime).toISOString(),
    areas: [{ publicArea: 'Osaka', currency: 'JPY', venues }] }), { mode: 0o600 });
  const start = () => openFriendsService({ dataDir: root, diningCatalogFile, clock: () => now, sendCode: (email, code) => codes.set(email, code) });
  let server = await start();
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  async function call(token, action, input) {
    const reply = await fetch(server.origin + '/api/friends', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...input }),
    });
    return { ...await reply.json(), status: reply.status };
  }
  async function login(name) {
    const device = randomBytes(32).toString('base64url');
    const email = name + '@example.test';
    const { challengeId } = await call(device, 'auth-start', { email });
    const reply = await call(device, 'auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(reply.status, 200);
    return { code: reply.profile.code, send: (action, input) => call(reply.sessionToken, action, input) };
  }
  const [a, b, c, outsider] = await Promise.all(['host', 'guest-b', 'guest-c', 'outsider'].map(login));
  for (const peer of [b, c]) {
    const { relationship } = await a.send('request', { code: peer.code, version: 0 });
    assert.equal((await peer.send('respond', { code: a.code, version: relationship.version, decision: 'accept' })).status, 200);
  }
  const { room } = await a.send('group-create', { title: 'Dinner fixture', people: [b.code, c.code], clientId: randomUUID() });
  const groupId = room.id, agentId = randomUUID();
  for (const peer of [b, c]) assert.equal((await peer.send('group-answer', { groupId, decision: 'join' })).status, 200);
  assert.equal((await a.send('group-agent-add', { groupId, agentId, name: 'Public restaurant research' })).status, 200);
  const view = member => member.send('group-view', { groupId });
  const create = { groupId, actorCode: a.code, agentId, publicArea: 'Osaka', currency: 'JPY', clientId: randomUUID() };
  const begin = async () => {
    const result = await a.send('dining-start', create);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.dining;
  };
  const restart = async () => { await server.close(); server = await start(); };
  const query = (sql) => {
    const db = new DatabaseSync(join(root, 'friends.sqlite'), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  return { a, b, c, outsider, groupId, view, begin, create, restart, query, advance: ms => { now += ms; } };
}

const conditions = [
  { budget: 4500, diets: ['vegetarian'], origin: { precision: 'precise', latitude: 34.67123454321, longitude: 135.50123454321 }, maxDistanceKm: 5 },
  { budget: 3000, diets: ['halal'], origin: { precision: 'area', latitude: 34.68, longitude: 135.5 }, maxDistanceKm: 6 },
  { budget: 5200, diets: ['gluten-free'], origin: { precision: 'area', latitude: 34.66, longitude: 135.52 }, maxDistanceKm: 6 },
];
function submit(f, member, planId, value) {
  return member.send('dining-submit', { groupId: f.groupId, actorCode: member.code, planId, input: value });
}
const privateText = /34\.67123454321|135\.50123454321|vegetarian|halal|gluten-free|HIDDEN_DIET_LABEL/i;
const privateBudgets = new Set(conditions.map(({ budget }) => budget));
const budgetInText = new RegExp(`(?<![0-9])(?:${[...privateBudgets].join('|')})(?![0-9])`);
const opaqueReference = /^(?:(?:fg_)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|AR(?:-[a-f0-9]{4}){3})$/i;

function assertNoPrivateDiningInputs(value) {
  const json = JSON.stringify(value, (key, field) => {
    if (typeof field === 'number') assert.equal(privateBudgets.has(field), false, `Private budget in ${key}`);
    if (typeof field === 'string' && !opaqueReference.test(field) &&
        !(key === 'shareAudience' && /^[a-f0-9]{64}$/.test(field))) {
      assert.doesNotMatch(field, budgetInText);
    }
    return field;
  });
  assert.doesNotMatch(json, privateText);
}

test('the Dining privacy check distinguishes private inputs from opaque references', () => {
  const shareAudience = '27b76520034a'.padEnd(64, 'a');
  assert.match(shareAudience, /5200/);
  assertNoPrivateDiningInputs({ shareAudience, room: { id: 'fg_00000000-5200-4000-8000-000000000000', owner: 'AR-4500-ABCD-1234' } });
  for (const budget of privateBudgets) {
    assert.throws(() => assertNoPrivateDiningInputs({ messages: [{ budget }] }), /Private budget/);
    assert.throws(() => assertNoPrivateDiningInputs({ summary: `Budget ¥${budget}` }), { operator: 'doesNotMatch' });
  }
  const { latitude, longitude } = conditions[0].origin;
  for (const summary of ['vegetarian', 'halal', 'gluten-free', 'HIDDEN_DIET_LABEL', latitude, longitude]) {
    assert.throws(() => assertNoPrivateDiningInputs({ summary }), { operator: 'doesNotMatch' });
  }
});
const knownVenue = { name: 'Shared Table', latitude: 34.675, longitude: 135.505, maxPrice: 2900,
  diets: ['vegetarian', 'halal', 'gluten-free'], source: 'https://menu.example/shared-table' };
const venues = [
  { ...knownVenue, name: 'Missing Observer 1 diet', diets: ['halal', 'gluten-free'] },
  { ...knownVenue, name: 'Missing Observer 2 diet', diets: ['vegetarian', 'gluten-free'] },
  { ...knownVenue, name: 'Missing Observer 3 diet', diets: ['vegetarian', 'halal'] },
  { ...knownVenue, name: 'Over the small budget', maxPrice: 3200 },
  { ...knownVenue, name: 'Too far', latitude: 34.8 },
  { ...knownVenue, name: 'Price not supplied', maxPrice: null },
  knownVenue,
];

test('three verified friends submit privately, and one public-only Agent search ranks all requirements after restart', async t => {
  const f = await fixture(t);
  const { id: planId } = await f.begin();
  assert.equal((await f.begin()).id, planId);
  assert.equal((await submit(f, f.outsider, planId, conditions[0])).status, 403);
  assert.equal((await submit(f, f.b, planId, { ...conditions[1], label: 'HIDDEN_DIET_LABEL' })).status, 400);
  for (const [i, member] of [f.a, f.b].entries()) {
    const result = await submit(f, member, planId, conditions[i]);
    assert.equal(result.status, 200);
    assert.equal(result.dining.received, i + 1);
  }
  assert.deepEqual((await f.a.send('group-work', {})).jobs, []);
  assertNoPrivateDiningInputs(await f.view(f.c));
  await f.restart();
  assert.equal((await f.view(f.c)).dining.received, 2);
  const result = await submit(f, f.c, planId, conditions[2]);
  assert.equal(result.dining.state, 'searching');
  assert.equal((await submit(f, f.c, planId, conditions[2])).status, 200);
  const jobs = (await f.a.send('group-work', {})).jobs;
  assert.equal(jobs.length, 1);
  const jobId = jobs[0].id, claim = randomBytes(32).toString('base64url');
  const work = await f.a.send('group-claim', { jobId, claim });
  assert.equal(work.status, 200);
  assert.deepEqual(work.context.dining, { publicArea: 'Osaka', currency: 'JPY' });
  assert.deepEqual(work.context.messages, []);
  assertNoPrivateDiningInputs(work);
  // Check sealed storage without searching the random encoding for budget digits.
  const sealedInputs = f.query('SELECT payload FROM friend_dining_inputs');
  assert.equal(sealedInputs.length, conditions.length);
  for (const { payload } of sealedInputs) {
    const bytes = Buffer.from(payload, 'base64url');
    assert.equal(bytes.toString('base64url'), payload);
    assert.ok(bytes.length > 28);
    assert.throws(() => JSON.parse(bytes.toString('utf8')), SyntaxError);
  }
  const completion = { jobId, claim };
  assert.equal((await f.a.send('group-finish', { ...completion, failed: false, text: 'Invented dietary promises' })).status, 400);
  assert.equal((await f.b.send('group-dining-search', completion)).status, 403);
  const receipt = await f.a.send('group-dining-search', completion);
  assert.equal(receipt.status, 200);
  assert.deepEqual(await f.a.send('group-dining-search', completion), receipt);
  for (const member of [f.a, f.b, f.c]) {
    const view = await f.view(member);
    assert.equal(view.dining.state, 'finished');
    assert.equal(view.messages.filter(m => m.id === receipt.replyId).length, 1);
    assert.match(view.messages.at(-1).text, /Shared Table.*menu\.example/s);
    assert.doesNotMatch(JSON.stringify(view), /Missing Observer|Over the small budget|Too far|Price not supplied|Invented dietary promises/);
    assertNoPrivateDiningInputs(view);
  }
  assert.deepEqual(f.query('SELECT payload FROM friend_dining_inputs'), []);
});

test('withdrawal cancels the claimed search and clears private inputs before late delivery', async t => {
  const f = await fixture(t);
  const { id: planId } = await f.begin();
  for (const [i, member] of [f.a, f.b, f.c].entries()) assert.equal((await submit(f, member, planId, conditions[i])).status, 200);
  const [{ id: jobId }] = (await f.a.send('group-work', {})).jobs;
  const claim = randomBytes(32).toString('base64url');
  assert.equal((await f.a.send('group-claim', { jobId, claim })).status, 200);
  assert.equal((await f.b.send('dining-withdraw', { groupId: f.groupId, actorCode: f.b.code, planId })).status, 200);
  assert.equal((await f.a.send('group-dining-search', { jobId, claim })).status, 409);
  assert.equal((await f.view(f.a)).dining.state, 'cancelled');
  assert.deepEqual(f.query('SELECT payload FROM friend_dining_inputs'), []);
  assert.doesNotMatch(JSON.stringify(await f.view(f.c)), /Shared Table/);
});

test('a member may decline location and stale public work displays failure as soon as its lease ends', async t => {
  const f = await fixture(t);
  const { id: planId } = await f.begin();
  assert.equal((await submit(f, f.c, planId, { ...conditions[2], origin: null, maxDistanceKm: null })).status, 200);
  for (const [i, member] of [f.a, f.b].entries()) assert.equal((await submit(f, member, planId, conditions[i])).status, 200);
  const [{ id: jobId }] = (await f.a.send('group-work', {})).jobs;
  const claim = randomBytes(32).toString('base64url');
  assert.equal((await f.a.send('group-claim', { jobId, claim })).status, 200);
  f.advance(136_000);
  assert.equal((await f.view(f.a)).dining.state, 'failed');
  assert.equal((await f.a.send('group-dining-search', { jobId, claim })).status, 409);
  assert.equal((await f.a.send('dining-start', { ...f.create, clientId: randomUUID() })).dining.state, 'collecting');
  assert.deepEqual(f.query('SELECT payload FROM friend_dining_inputs'), []);
});

test('catalog expiry before ranking publishes a lookup failure and clears the private inputs', async t => {
  const f = await fixture(t, 5_000);
  const { id: planId } = await f.begin();
  for (const [i, member] of [f.a, f.b, f.c].entries()) assert.equal((await submit(f, member, planId, conditions[i])).status, 200);
  const [{ id: jobId }] = (await f.a.send('group-work', {})).jobs;
  const claim = randomBytes(32).toString('base64url');
  assert.equal((await f.a.send('group-claim', { jobId, claim })).status, 200);
  f.advance(5_001);
  const result = await f.a.send('group-dining-search', { jobId, claim });
  assert.equal(result.state, 'failed');
  const group = await f.view(f.a);
  assert.equal(group.dining.state, 'failed');
  assert.deepEqual(group.diningAreas, []);
  assert.match(group.messages.at(-1).text, /未能取回/);
  assert.doesNotMatch(JSON.stringify(group), /Shared Table/);
  assert.deepEqual(f.query('SELECT payload FROM friend_dining_inputs'), []);
});

test('an expired catalog closes intake and discards already submitted conditions on restart', async t => {
  const f = await fixture(t, 5_000);
  const { id: planId } = await f.begin();
  assert.equal((await submit(f, f.a, planId, conditions[0])).status, 200);
  f.advance(5_001);
  assert.equal((await f.view(f.b)).dining.state, 'failed');
  assert.equal((await submit(f, f.b, planId, conditions[1])).status, 409);
  await f.restart();
  assert.equal((await f.view(f.a)).dining.state, 'failed');
  assert.deepEqual(f.query('SELECT payload FROM friend_dining_inputs'), []);
  assert.deepEqual((await f.a.send('group-work', {})).jobs, []);
});
