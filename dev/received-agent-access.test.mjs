import assert from 'node:assert/strict';
import test from 'node:test';
import { nextReceivedAgentExpiry, receivedAgentAccess } from '../apps/personal/src/received-agent-access.ts';

const invitation = { status: 'accepted', expiresAt: 10_000, conversationId: 'owned-conversation', url: 'local-card' };

test('received Agent presentation distinguishes a live chat from a permission check at expiry', () => {
  assert.deepEqual(receivedAgentAccess(invitation, 9999), { status: 'accepted', action: 'chat', expiresAt: 10_000 });
  assert.deepEqual(receivedAgentAccess(invitation, 10_000), { status: 'expired', action: 'access' });
  assert.deepEqual(receivedAgentAccess({ ...invitation, expiresAt: undefined }, 10_000), { status: 'accepted', action: 'chat' });
  assert.deepEqual(receivedAgentAccess({ ...invitation, expiresAt: Number.MAX_VALUE }, 10_000), { status: 'accepted', action: 'chat' });
});

test('routing requires an exact existing conversation and leaves unsupported statuses inert', () => {
  for (const status of ['awaiting_approval', 'denied', 'expired']) {
    assert.deepEqual(receivedAgentAccess({ ...invitation, status }, 1000), { status, action: 'access' });
    assert.equal(receivedAgentAccess({ ...invitation, status, conversationId: undefined }, 1000).action, undefined);
  }
  for (const status of ['pending', 'declined']) {
    assert.deepEqual(receivedAgentAccess({ ...invitation, status }, 1000), { status });
  }
  assert.deepEqual(receivedAgentAccess({ ...invitation, url: undefined }, 1000), { status: 'accepted', expiresAt: 10_000 });
  assert.equal(nextReceivedAgentExpiry([invitation, { ...invitation, expiresAt: 5000 },
    { ...invitation, status: 'denied', expiresAt: 3000 }], 1000), 5000);
  assert.equal(nextReceivedAgentExpiry([invitation], 10_000), undefined);
});

test('an owner-set share deadline can expire before an otherwise valid conversation grant', () => {
  const earlierLink = { ...invitation, shareExpiresAt: 8000 };
  assert.deepEqual(receivedAgentAccess(earlierLink, 1000), { status: 'accepted', action: 'chat', expiresAt: 8000 });
  assert.deepEqual(receivedAgentAccess(earlierLink, 8000), { status: 'expired', action: 'access', shareExpired: true });
  assert.deepEqual(receivedAgentAccess({ status: 'pending', shareExpiresAt: 8000 }, 8000), { status: 'expired', shareExpired: true });
  assert.deepEqual(receivedAgentAccess({ ...invitation, shareExpiresAt: 20_000 }, 10_000), { status: 'expired', action: 'access' });
  assert.equal(nextReceivedAgentExpiry([earlierLink, { status: 'pending', shareExpiresAt: 5000 }], 1000), 5000);
});


test('the Friends service can confirm publication expiry ahead of a client clock', () => {
  const earlierLink = { ...invitation, status: 'expired', shareExpiresAt: 8000, shareExpired: true };
  assert.deepEqual(receivedAgentAccess(earlierLink, 1000), { status: 'expired', action: 'access', shareExpired: true });
  assert.equal(nextReceivedAgentExpiry([earlierLink], 1000), undefined);
});

test('an accepted invitation requiring a first approval opens the conversation without a grant deadline', () => {
  const secured = { ...invitation, requiresApproval: true, expiresAt: null, shareExpiresAt: 8000 };
  assert.deepEqual(receivedAgentAccess(secured, 1000), { status: 'accepted', action: 'chat', waitsForFirstApproval: true });
  assert.deepEqual(receivedAgentAccess({ ...secured, expiresAt: 6000 }, 1000), { status: 'accepted', action: 'chat', expiresAt: 6000 });
});
