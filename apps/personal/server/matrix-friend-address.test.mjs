import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixFriendAddress, matrixFriendLink } from '../src/matrix-friend-address.ts';

test('accepts full Matrix IDs and the user links shared from the Friends panel', () => {
  const id = '@example:matrix.example.org:8448';
  assert.equal(matrixFriendAddress(`  ${id}  `), id);
  assert.equal(matrixFriendAddress(matrixFriendLink(id)), id);
  assert.equal(matrixFriendAddress(`https://matrix.to/#/${id}`), id);
});

test('keeps legacy invitations, room links, credential URLs and lookalike hosts out of Matrix routing', () => {
  for (const value of [
    'AR123456789ABC', 'https://friends.example.org/friends#invite=secret',
    'https://matrix.to/#/!room:example.org', 'https://matrix.to.attacker.example/#/@u:example.org',
    'https://wrong@matrix.to/#/@u:example.org', '@u:example.org/path', '@name',
  ]) assert.equal(matrixFriendAddress(value), null, value);
});
