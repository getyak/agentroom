import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, constants, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { liveActivityPushFromEnv, mobilePushFromEnv } from './friends-mobile-push.mjs';

async function appleEnvironment(t) {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-activity-push-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureKey = join(directory, 'test-apns-key.pem');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  await writeFile(fixtureKey, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return { AGENTROOM_APNS_KEY_PATH: fixtureKey, AGENTROOM_APNS_KEY_ID: 'A012345678',
    AGENTROOM_APNS_TEAM_ID: 'B012345678', AGENTROOM_APNS_ENV: 'sandbox', AGENTROOM_APNS_TOPIC: 'com.example.AgentRoom' };
}

test('a deployment that requires production push rejects missing and sandbox configuration', async t => {
  const required = { AGENTROOM_APNS_REQUIRED_ENV: 'production' };
  assert.equal(mobilePushFromEnv({}), undefined);
  assert.throws(() => mobilePushFromEnv(required), /AGENTROOM_APNS_REQUIRED_ENV/);

  const sandbox = await appleEnvironment(t);
  assert.throws(() => mobilePushFromEnv({ ...sandbox, ...required }), /AGENTROOM_APNS_REQUIRED_ENV/);
  assert.equal(typeof mobilePushFromEnv({ ...sandbox, ...required, AGENTROOM_APNS_ENV: 'production' }), 'function');
});

test('ActivityKit writes use their own APNs topic and expose only the current phase', async t => {
  const env = await appleEnvironment(t);
  assert.equal(liveActivityPushFromEnv(env), undefined);
  assert.throws(() => liveActivityPushFromEnv({ AGENTROOM_APNS_LIVE_ACTIVITIES: '1' }), /APNs configuration/);

  const captures = [], seconds = 1_800_000_000;
  let answer = { status: 200, chunks: [] };
  const options = { clock: () => seconds * 1000, openSession(endpoint) {
    const stream = new EventEmitter();
    stream.setTimeout = () => {};
    stream.close = () => {};
    stream.request = headers => {
      const request = new EventEmitter();
      request.resume = () => {};
      request.end = body => {
        captures.push({ endpoint, headers, body: JSON.parse(body) });
        queueMicrotask(() => {
          request.emit('response', { ':status': answer.status });
          for (const chunk of answer.chunks) request.emit('data', Buffer.from(chunk));
          request.emit('end');
          request.emit('close');
        });
      };
      return request;
    };
    return stream;
  } };
  const token = 'ab'.repeat(32);
  const relay = liveActivityPushFromEnv({ ...env, AGENTROOM_APNS_LIVE_ACTIVITIES: '1' }, options);
  assert.equal(relay.environment, 'sandbox');
  const update = { token, phase: 'waiting_for_input', event: 'update', timestamp: seconds, staleDate: seconds + 75 };
  assert.deepEqual(await relay.send(update), { status: 200 });
  assert.deepEqual(await relay.send({ token, phase: 'completed', event: 'end', timestamp: seconds + 1 }), { status: 200 });
  assert.throws(() => relay.send({ ...update, event: 'start' }), { status: 400 });
  assert.throws(() => relay.send({ ...update, staleDate: seconds }), { status: 400 });
  assert.throws(() => relay.send({ ...update, phase: 'Private command' }), { status: 400 });
  const alertBody = { aps: { alert: 'Generic notification' } };
  const collapseId = '12'.repeat(32);
  assert.equal(await mobilePushFromEnv(env, options)(token, alertBody, collapseId), 200);

  for (const sample of captures) {
    assert.equal(sample.endpoint, 'https://api.sandbox.push.apple.com');
    assert.equal(sample.headers[':path'], `/3/device/${token}`);
  }
  const [updating, ending, alert] = captures;
  assert.equal(updating.headers['apns-topic'], 'com.example.AgentRoom.push-type.liveactivity');
  assert.equal(updating.headers['apns-push-type'], 'liveactivity');
  assert.equal(updating.headers['apns-collapse-id'], undefined);
  assert.equal(updating.headers['apns-priority'], '5');
  assert.equal(updating.headers['apns-expiration'], '0');
  assert.deepEqual(updating.body, { aps: { timestamp: seconds, event: 'update',
    'content-state': { phase: 'waiting_for_input' }, 'stale-date': seconds + 75 } });
  assert.equal(ending.headers['apns-priority'], '10');
  assert.deepEqual(ending.body, { aps: { timestamp: seconds + 1, event: 'end',
    'content-state': { phase: 'completed' }, 'dismissal-date': seconds } });
  assert.equal(alert.headers['apns-topic'], 'com.example.AgentRoom');
  assert.equal(alert.headers['apns-push-type'], 'alert');
  assert.equal(alert.headers['apns-expiration'], String(seconds + 3600));
  assert.equal(alert.headers['apns-collapse-id'], collapseId);
  assert.deepEqual(alert.body, alertBody);

  answer = { status: 400, chunks: ['{"reason":"BadDevice', 'Token","extra":"private"}'] };
  assert.deepEqual(await relay.send(update), { status: 400, reason: 'BadDeviceToken' });
  answer = { status: 400, chunks: ['{"reason":"DeviceTokenNotForTopic"}'] };
  assert.deepEqual(await relay.send(update), { status: 400, reason: 'DeviceTokenNotForTopic' });
  answer = { status: 403, chunks: ['{"reason":"ExpiredProviderToken"}'] };
  assert.deepEqual(await relay.send(update), { status: 403 });
  answer = { status: 400, chunks: ['{"reason":"BadDeviceToken","padding":"', 'x'.repeat(1024), '"}'] };
  assert.deepEqual(await relay.send(update), { status: 400 });
  answer = { status: 400, chunks: ['not JSON'] };
  assert.deepEqual(await relay.send(update), { status: 400 });
  assert.equal(await mobilePushFromEnv(env, options)(token, alertBody), 400);
  assert.equal(captures.at(-1).headers['apns-collapse-id'], undefined);
});

test('ordinary APNs alerts settle when an HTTP/2 stream closes without response headers', async t => {
  const env = await appleEnvironment(t);
  const provider = createServer();
  const paths = [];
  provider.on('stream', (stream, headers) => {
    paths.push(headers[':path']);
    stream.on('end', () => {
      if (paths.length === 1) stream.close(constants.NGHTTP2_NO_ERROR);
      else {
        stream.respond({ ':status': 200 });
        stream.end();
      }
    });
    stream.resume();
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const push = mobilePushFromEnv(env, { openSession: () => connect(`http://127.0.0.1:${provider.address().port}`) });
  const first = 'ab'.repeat(32), second = 'cd'.repeat(32);
  const payload = { aps: { alert: 'Synthetic notification' } };
  const closed = push(first, payload).then(status => ({ status }), error => ({ failure: error.message }));
  assert.deepEqual(await Promise.race([closed, wait(1000, { pending: true }, { ref: false })]),
    { failure: 'APNs request closed before the response completed' });
  assert.equal(await push(second, payload), 200);
  assert.deepEqual(paths, [`/3/device/${first}`, `/3/device/${second}`]);
});
