import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addReaction } from './im-participation.mjs';

test('selecting another reaction replaces only that participant’s previous response', () => {
  const message = {};
  const owner = { contactId: 'self', emoji: '👍', createdAt: 1 };
  const partner = { contactId: 'guest', emoji: '👍', createdAt: 2 };
  const replacement = { contactId: 'self', emoji: '❤️', createdAt: 3 };
  addReaction(message, owner);
  addReaction(message, partner);
  addReaction(message, replacement);
  assert.deepEqual(message.reactions, [partner, replacement]);
});

test('retrying a reaction preserves the original record and collapses stale same-actor choices', () => {
  const original = { contactId: 'self', emoji: '❤️', createdAt: 1 };
  const stale = { contactId: 'self', emoji: '👍', createdAt: 2 };
  const message = { reactions: [original, stale] };
  addReaction(message, { ...original, createdAt: 3 });
  assert.deepEqual(message.reactions, [original]);
});
