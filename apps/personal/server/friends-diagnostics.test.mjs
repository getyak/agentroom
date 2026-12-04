import assert from 'node:assert/strict';
import test from 'node:test';
import * as diagnostics from '../src/friends-diagnostics.ts';

test('an HTML gateway error retains HTTP status and safe correlation IDs', async () => {
  const response = new Response('<html>operator-only details</html>', {
    status: 502,
    headers: { 'content-type': 'text/html', 'cf-ray': 'a6491311bee99f86-SIN' },
  });
  await assert.rejects(() => diagnostics.readFriendsResponse(response), error => {
    assert.equal(error.status, 502);
    assert.equal(error.code, 'friends_service_unavailable');
    assert.equal(error.rayId, 'a6491311bee99f86-SIN');
    assert.doesNotMatch(error.message, /operator-only|JSON/);
    const report = diagnostics.friendsDiagnostic(error, '查找名片', 'https://user:pass@example.org/friends?email=personal#card=secret');
    assert.match(report, /HTTP 502/);
    assert.match(report, /https:\/\/example\.org/);
    assert.doesNotMatch(report, /user:pass|email=|secret|operator-only/);
    return true;
  });
});

test('a transient read retries once, while business errors and obsolete reads do not', async () => {
  let attempts = 0;
  const busy = new diagnostics.RequestError('稍后再试', 'friends_service_unavailable', 503);
  const result = await diagnostics.retryFriendsRead(async () => {
    if (++attempts === 1) throw busy;
    return 'ready';
  });
  assert.equal(result, 'ready');
  assert.equal(attempts, 2);
  const limited = new diagnostics.RequestError('操作频繁', 'friends_busy', 429);
  await assert.rejects(() => diagnostics.retryFriendsRead(async () => {
    attempts++;
    throw limited;
  }), limited);
  assert.equal(attempts, 3);
  await assert.rejects(() => diagnostics.retryFriendsRead(async () => {
    attempts++;
    throw busy;
  }, () => false), busy);
  assert.equal(attempts, 4);
});

test('a lost send response is reconciled without reissuing the write', async () => {
  const error = new diagnostics.RequestError('超时', 'friends_timeout', 0);
  let writes = 0;
  const write = async () => { writes++; throw error; };
  const receipt = { state: 'pending', direction: 'outgoing' };
  assert.deepEqual(await diagnostics.sendFriendRequestWithReadback(write, async () => receipt), receipt);
  assert.equal(writes, 1);
  await assert.rejects(() => diagnostics.sendFriendRequestWithReadback(write, async () => null),
    { code: 'friends_request_not_observed' });
  await assert.rejects(() => diagnostics.sendFriendRequestWithReadback(write, async () => undefined),
    { code: 'friends_request_unconfirmed' });
  assert.equal(writes, 3);
});

test('a lost request followed by a withdrawal requires a new explicit decision', () => {
  assert.throws(() => diagnostics.friendRequestReceipt({ state: 'withdrawn', version: 2 }, 0),
    { code: 'friends_request_changed' });
  assert.equal(diagnostics.friendRequestReceipt({ state: 'withdrawn', version: 2 }, 2), null);
  const received = { state: 'pending', version: 1 };
  assert.equal(diagnostics.friendRequestReceipt(received, 0), received);
});

test('JSON 503 application errors retain typed login failure details', async () => {
  const response = Response.json({ error: { code: 'friend_login_unavailable', message: '暂时无法发送验证码' } },
    { status: 503, headers: { 'x-request-id': 'login-test-request' } });
  await assert.rejects(() => diagnostics.readFriendsResponse(response), {
    code: 'friend_login_unavailable', status: 503, message: '暂时无法发送验证码', requestId: 'login-test-request',
  });
});
