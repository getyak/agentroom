import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose';
import { FriendsClient } from './friends-client.mjs';
import { openFriendsService } from './friends-service.mjs';
import { PersonalStore } from './store.mjs';

const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const origin = 'https://friends.example.test';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agentroom-provider-'));
  const google = 'https://accounts.google.com';
  const apple = 'https://appleid.apple.com';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const signingKey = await generateKeyPair('ES256', { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: 'provider-signing-key', alg: 'RS256' };
  const outbox = new Map();
  const grants = new Map();
  const providers = {
    apple: { clientId: 'com.example.friends', teamId: 'TESTTEAM12', keyId: 'TESTKEY123', privateKey: await exportPKCS8(signingKey.privateKey) },
    google: { clientId: 'test.apps.googleusercontent.com', clientSecret: 'synthetic-secret' },
  };
  let now = Date.now();
  const service = await openFriendsService({
    dataDir: join(root, 'friends'), origin, providers, clock: () => now,
    sendCode: (email, code) => outbox.set(email, code),
    providerFetch: async (url, init) => {
      const href = String(url);
      if (href.endsWith('/keys') || href.endsWith('/certs')) return Response.json({ keys: [jwk] });
      assert.ok(['https://oauth2.googleapis.com/token', apple + '/auth/token'].includes(href));
      const form = init.body;
      const grant = grants.get(form.get('code'));
      assert.equal(form.get('redirect_uri'), origin + '/auth/friends/callback/' + grant.provider);
      if (grant.provider === 'google') assert.equal(hash(form.get('code_verifier')), grant.auth.get('code_challenge'));
      const issuer = grant.provider === 'apple' ? apple : google;
      const jwt = await new SignJWT({ nonce: grant.auth.get('nonce'), ...grant.claims })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer).setSubject(grant.subject || 'provider-subject')
        .setAudience(grant.audience || providers[grant.provider].clientId).setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({ id_token: jwt });
    },
  });
  const listener = `http://127.0.0.1:${service.port}`;
  const store = new PersonalStore(join(root, 'mac'));
  const desktop = new FriendsClient(store, { origin, fetch: (_url, options) => fetch(listener + '/api/friends', options) });
  t.after(async () => { store.close(); await service.close(); await rm(root, { recursive: true, force: true }); });
  const request = async (action, fields, auth = {}) => {
    const reply = await fetch(listener + '/api/friends', {
      ...(action && { method: 'POST', body: JSON.stringify({ action, ...fields }) }),
      headers: { Origin: origin, 'Content-Type': 'application/json', ...auth },
    });
    return { status: reply.status, body: await reply.json(), cookie: reply.headers.get('set-cookie') };
  };
  return {
    request, desktop, outbox, advance: ms => { now += ms; },
    async authorize(started, provider, claims, options = {}) {
      const begin = await fetch(listener + new URL(started.url).pathname, { redirect: 'manual' });
      assert.equal(begin.status, 302);
      const auth = new URL(begin.headers.get('location')).searchParams;
      assert.equal(auth.get('state'), started.state);
      const code = token();
      grants.set(code, { provider, claims, auth, audience: options.audience, subject: options.subject });
      const params = new URLSearchParams({ state: started.state, ...(options.cancel ? { error: 'access_denied' } : { code }) });
      const path = listener + '/auth/friends/callback/' + provider;
      const callback = async () => provider === 'apple'
        ? fetch(path, { method: 'POST', body: params, headers: { 'sec-fetch-site': 'cross-site' } })
        : fetch(path + '?' + params);
      const reply = await callback();
      const html = await reply.text();
      const handoff = html.match(/href="(?:agentstudio|agentroom):\/\/friends-auth\?([^"]+)"/)?.[1];
      if (handoff) return { result: Object.fromEntries(new URLSearchParams(handoff.replaceAll('&amp;', '&'))), callback };
      return { result: JSON.parse(html.match(/const result=(\{[^\n]+\});/)[1]), callback };
    },
  };
}

test('the Mac can send to the selected Google email without accepting a replacement address', async t => {
  const f = await fixture(t);
  const email = 'selected@example.test';
  const verifier = token();
  const started = await f.desktop.act({ action: 'auth-provider-start', provider: 'google', client: 'mac', verifierHash: hash(verifier) });
  const { result } = await f.authorize(started, 'google', { email, email_verified: true });
  assert.deepEqual(Object.keys(result).sort(), ['receipt', 'state', 'status']);
  assert.equal(result.status, 'email-required');
  assert.equal(f.outbox.size, 0, 'authorization alone does not send a code');
  const binding = { providerReceipt: result.receipt, providerVerifier: verifier };
  f.advance(9 * 60_000);
  const challenge = await f.desktop.act({ action: 'auth-start', ...binding });
  assert.equal(challenge.email, email);
  assert.ok(Date.parse(challenge.expiresAt) <= Date.parse(challenge.retryAt));
  assert.deepEqual([...f.outbox.keys()], [email]);
  const verified = await f.desktop.act({ action: 'auth-verify', challengeId: challenge.challengeId, code: f.outbox.get(email), ...binding });
  assert.equal(verified.auth.signedIn, true);
  assert.equal((await f.desktop.state()).profile.code, verified.profile.code);

  const device = { Authorization: 'Bearer ' + token() };
  const expiry = await f.request('auth-provider-start', { provider: 'google', client: 'ios', verifierHash: hash(verifier) }, device);
  const { result: pending } = await f.authorize(expiry.body, 'google', { email: 'expired@example.test', email_verified: true });
  f.advance(10 * 60_000);
  assert.equal((await f.request('auth-start', { ...binding, providerReceipt: pending.receipt }, device)).status, 422);
  assert.equal(f.outbox.has('expired@example.test'), false);
});

test('email OTP on Mac and Apple or Google on iOS restore the same profile and friendships', async t => {
  const f = await fixture(t);
  const email = 'shared@gmail.com';
  const { challengeId } = await f.desktop.act({ action: 'auth-start', email });
  const mac = await f.desktop.act({ action: 'auth-verify', challengeId, code: f.outbox.get(email), name: 'Shared' });
  const bobAuth = { Authorization: 'Bearer ' + token() };
  const bobStart = await f.request('auth-start', { email: 'bob@example.test' }, bobAuth);
  const bob = await f.request('auth-verify', { challengeId: bobStart.body.challengeId, code: f.outbox.get('bob@example.test'), name: 'Bob' }, bobAuth);
  const opened = await f.desktop.act({ action: 'request', code: bob.body.profile.code, version: 0 });
  assert.equal((await f.request('respond', { code: mac.profile.code, version: opened.relationship.version, decision: 'accept' },
    { Authorization: 'Bearer ' + bob.body.sessionToken })).status, 200);
  for (const provider of ['google', 'apple']) {
    const verifier = token();
    const device = { Authorization: 'Bearer ' + token() };
    const { body: started } = await f.request('auth-provider-start', { provider, client: 'ios', verifierHash: hash(verifier) }, device);
    const { result, callback } = await f.authorize(started, provider, { email: 'Shared@GMAIL.COM', email_verified: provider === 'apple' ? 'true' : true });
    assert.equal((await callback()).status, 400, 'the provider callback is single-use');
    const finish = { receipt: result.receipt, verifier };
    assert.equal((await f.request('auth-provider-finish', { ...finish, verifier: token() }, device)).status, 422);
    assert.equal((await f.request('auth-provider-finish', finish, bobAuth)).status, 422);
    let mobile;
    if (provider === 'apple') {
      assert.equal(result.status, 'email-required');
      assert.equal((await f.request('auth-provider-finish', finish, device)).status, 422);
      f.advance(61_000);
      assert.equal(started.providerEmailCode, true);
      const selectedEmail = { providerReceipt: result.receipt, providerVerifier: verifier };
      assert.equal((await f.request('auth-start', { ...selectedEmail, providerVerifier: token() }, device)).status, 422);
      assert.equal((await f.request('auth-start', selectedEmail, bobAuth)).status, 422);
      assert.equal((await f.request('auth-start', { ...selectedEmail, email: 'bob@example.test' }, device)).status, 400);
      const sent = await f.request('auth-start', selectedEmail, device);
      assert.equal(sent.status, 200);
      assert.equal(sent.body.email, email);
      assert.equal((await f.request('auth-start', selectedEmail, device)).status, 429);
      const fields = { challengeId: sent.body.challengeId, code: f.outbox.get(email), ...selectedEmail };
      mobile = await f.request('auth-verify', fields, device);
      assert.equal(mobile.status, 200);
      f.advance(61_000);
      const { body: freshOtp } = await f.request('auth-start', { email }, device);
      const replay = await f.request('auth-verify', { ...fields, challengeId: freshOtp.challengeId, code: f.outbox.get(email) }, device);
      assert.equal(replay.body.error.code, 'friend_provider_invalid');
      const next = await f.request('auth-provider-start', { provider, client: 'ios', verifierHash: hash(verifier) }, device);
      const linked = await f.authorize(next.body, provider, { email, email_verified: true });
      assert.equal(linked.result.status, undefined, 'the same Apple subject can now sign in with no code');
      mobile = await f.request('auth-provider-finish', { ...finish, receipt: linked.result.receipt }, device);
      const changed = await f.request('auth-provider-start', { provider, client: 'ios', verifierHash: hash(verifier) }, device);
      const otherSubject = await f.authorize(changed.body, provider, { email, email_verified: true }, { subject: 'other-subject' });
      assert.equal(otherSubject.result.status, 'email-required');
    } else {
      mobile = await f.request('auth-provider-finish', finish, device);
    }
    assert.equal(mobile.status, 200);
    assert.deepEqual(mobile.body.profile, mac.profile);
    assert.equal(mobile.body.relationships[0].person.code, bob.body.profile.code);
    const restored = await f.request(null, null, { Authorization: 'Bearer ' + mobile.body.sessionToken });
    assert.deepEqual(restored.body.relationships, mobile.body.relationships);
    assert.equal((await f.request('auth-provider-finish', finish, device)).status, 422);
  }
});

test('Google external emails, unverified claims, mismatched nonce or audience and cancellation do not create sessions', async t => {
  const f = await fixture(t);
  const device = { Authorization: 'Bearer ' + token() };
  const verifier = token();
  for (const [claims, options, status] of [
    [{ email: 'owner@example.test', email_verified: true }, {}, 'email-required'],
    [{ email: 'owner@gmail.com', email_verified: false }, {}, 'email-required'],
    [{ email: 'owner@gmail.com', email_verified: true, nonce: token() }, {}, 'failed'],
    [{ email: 'owner@gmail.com', email_verified: true }, { audience: 'other-app' }, 'failed'],
    [{}, { cancel: true }, 'cancelled'],
  ]) {
    const { body } = await f.request('auth-provider-start', { provider: 'google', client: 'ios', verifierHash: hash(verifier) }, device);
    const { result } = await f.authorize(body, 'google', claims, options);
    assert.equal(result.status, status);
    if (claims.email === 'owner@example.test') {
      assert.equal((await f.request('auth-provider-finish', { receipt: result.receipt, verifier }, device)).status, 422);
      const { body: otp } = await f.request('auth-start', { email: 'other@example.test' }, device);
      const wrongMailbox = await f.request('auth-verify', { challengeId: otp.challengeId, code: f.outbox.get('other@example.test'),
        providerReceipt: result.receipt, providerVerifier: verifier }, device);
      assert.equal(wrongMailbox.body.error.code, 'friend_provider_email_mismatch');
    } else assert.equal(result.receipt, undefined);
  }
  assert.equal((await f.request(null, null, device)).body.auth.signedIn, false);
});

test('an expired or mismatched provider binding leaves the current email code usable', async t => {
  const f = await fixture(t);
  const email = 'external@example.test';
  const device = { Authorization: 'Bearer ' + token() };
  const verifier = token();
  const start = await f.request('auth-provider-start', { provider: 'apple', client: 'ios', verifierHash: hash(verifier) }, device);
  const { result } = await f.authorize(start.body, 'apple', { email, email_verified: true });
  assert.equal(result.status, 'email-required');
  f.advance(9 * 60_000);
  const { body: otp } = await f.request('auth-start', { email }, device);
  const emailProof = { challengeId: otp.challengeId, code: f.outbox.get(email) };
  const providerProof = { providerReceipt: result.receipt, providerVerifier: verifier };
  const verify = (fields, auth = device) => f.request('auth-verify', { ...emailProof, ...fields }, auth);
  assert.equal((await verify({ ...providerProof, providerVerifier: token() })).body.error.code, 'friend_provider_invalid');
  assert.equal((await verify(providerProof, { Authorization: 'Bearer ' + token() })).status, 422);
  f.advance(2 * 60_000);
  assert.equal((await verify(providerProof)).body.error.code, 'friend_provider_invalid');
  assert.equal((await verify({})).body.auth.signedIn, true);
  const another = await f.request('auth-provider-start', { provider: 'apple', client: 'ios', verifierHash: hash(verifier) }, device);
  const retry = await f.authorize(another.body, 'apple', { email, email_verified: true });
  assert.equal(retry.result.status, 'email-required');
});

test('browser gets only a cookie while Mac keeps its independent vault session', async t => {
  const f = await fixture(t);
  const verifier = token();
  const browser = await f.request('auth-provider-start', { provider: 'apple', client: 'web', verifierHash: hash(verifier) });
  const { result: web } = await f.authorize(browser.body, 'apple', { email: 'example@privaterelay.appleid.com', email_verified: 'true' });
  const signedIn = await f.request('auth-provider-finish', { receipt: web.receipt, verifier });
  assert.match(signedIn.cookie, /^__Host-agentroom_account=.+HttpOnly; SameSite=Strict; Secure/);
  assert.equal(signedIn.body.sessionToken, undefined);
  const started = await f.desktop.act({ action: 'auth-provider-start', provider: 'apple', client: 'mac', verifierHash: hash(verifier) });
  const { result: mac } = await f.authorize(started, 'apple', { email: 'example@privaterelay.appleid.com', email_verified: 'true' });
  const state = await f.desktop.act({ action: 'auth-provider-finish', receipt: mac.receipt, verifier });
  assert.deepEqual(state.profile, signedIn.body.profile);
  assert.equal(state.sessionToken, undefined);
  assert.equal((await f.desktop.state()).auth.signedIn, true);
});
