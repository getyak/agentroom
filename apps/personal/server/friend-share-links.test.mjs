import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  desktopFriendShareUrl, friendShareUrl, readDesktopFriendShareUrl, readFriendShareHash, readFriendShareUrl,
} from '../src/friend-share-links.ts';

const origin = 'https://friends.example.test';
const friend = { kind: 'friend', token: 'a'.repeat(43) };
const agent = {
  kind: 'agent',
  groupId: 'fg_11223344-f5b9-4107-9b2e-1c9cf4860fb3',
  agentId: 'bcaac4ea-2f2d-4018-a17d-f7a1c828aa83',
};
const card = { kind: 'card', token: 'b'.repeat(43) };
const contact = { kind: 'contact', code: 'AR-12AB-34CD-56EF' };
const handoff = 'c'.repeat(43);

test('browser, desktop and pasted links preserve the same recipient target', () => {
  assert.equal(friendShareUrl(origin, friend), `${origin}/friends#invite=${friend.token}`);
  for (const target of [friend, agent, card, { ...card, handoff }, { ...card, handoff, openReadVersion: 3 }, contact]) {
    const web = friendShareUrl(origin, target);
    const desktop = desktopFriendShareUrl(origin, target);
    assert.deepEqual(readFriendShareHash(new URL(web).hash), target);
    assert.deepEqual(readFriendShareUrl(web, origin), target);
    assert.deepEqual(readDesktopFriendShareUrl(desktop, origin + '/'), target);
    assert.equal(new URL(web).search, '');
    assert.equal(new URL(desktop).searchParams.get('origin'), origin);
  }
});

test('malformed, mixed or cross-origin shares cannot select a desktop recipient target', () => {
  const web = friendShareUrl(origin, friend);
  const desktop = desktopFriendShareUrl(origin, friend);
  assert.equal(readFriendShareUrl(web.replace('/friends#', '/elsewhere#'), origin), null);
  assert.equal(readFriendShareUrl(web.replace('/friends#', '/friends?next=elsewhere#'), origin), null);
  assert.equal(readFriendShareUrl(web.replace('https://', 'https://user@'), origin), null);
  assert.equal(readFriendShareUrl(web, 'https://other.example.test'), null);
  assert.equal(readDesktopFriendShareUrl(desktop, 'https://other.example.test'), null);
  assert.equal(readDesktopFriendShareUrl(desktop, origin + '/private'), null);
  assert.equal(readDesktopFriendShareUrl(desktop, ''), null);
  assert.equal(readDesktopFriendShareUrl(desktop.replace('://friends', '://other'), origin), null);
  assert.equal(readDesktopFriendShareUrl(desktop.replace('#', '&next=elsewhere#'), origin), null);
  assert.equal(readDesktopFriendShareUrl(desktop.replace('#', `&origin=${encodeURIComponent(origin)}#`), origin), null);
  assert.equal(readFriendShareHash(new URL(web).hash + '&invite=' + friend.token), null);
  assert.equal(readFriendShareHash(new URL(web).hash + '&agent=' + agent.agentId), null);
  assert.equal(readFriendShareHash('#invite=short'), null);
  assert.equal(readFriendShareHash('#contact=AR-1234'), null);
  assert.equal(readFriendShareHash('#contact=' + contact.code + '&invite=' + friend.token), null);
  assert.equal(readFriendShareHash('#group=other&agent=' + agent.agentId), null);
  assert.equal(readFriendShareHash(`#card=${card.token}&invite=${friend.token}`), null);
  assert.equal(readFriendShareHash(`#card=${card.token}&card=${card.token}`), null);
  assert.equal(readFriendShareHash(`#card=${card.token}&handoff=short`), null);
  assert.equal(readFriendShareHash(`#handoff=${handoff}`), null);
  assert.equal(readFriendShareHash(`#card=${card.token}&handoff=${handoff}&handoff=${handoff}`), null);
  assert.equal(readFriendShareHash(`#card=${card.token}&openReadVersion=3`), null);
  assert.equal(readFriendShareHash(`#card=${card.token}&handoff=${handoff}&openReadVersion=0`), null);
});

test('native invitations accept the configured local development service', () => {
  const loopback = 'http://127.0.0.1:18753';
  assert.deepEqual(readDesktopFriendShareUrl(desktopFriendShareUrl(loopback, friend), loopback), friend);
  const insecure = 'http://friends.example.test';
  assert.equal(readDesktopFriendShareUrl(desktopFriendShareUrl(insecure, friend), insecure), null);
});
