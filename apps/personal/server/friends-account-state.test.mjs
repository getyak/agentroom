import assert from 'node:assert/strict';
import test from 'node:test';
import { contactPreferenceRequest, createFriendsAccountState, hasSyncedContactLabels } from '../src/friends-account-state.ts';

const origin = 'https://friends.example';
const signedOut = { enabled: true, profile: null, relationships: [], invitation: null, auth: { required: true, available: true, signedIn: false } };
const signedIn = code => ({ ...signedOut, origin, profile: { code, name: code }, auth: { ...signedOut.auth, signedIn: true } });
const clearedContact = { code: 'Bob', version: 2, alias: '', note: '', labels: [], labelsSet: true, favorite: false, hidden: false };
function deferred() {
  let resolve;
  const promise = new Promise(accept => { resolve = accept; });
  return { promise, resolve };
}

test('explicitly cleared contact labels survive both account response shapes', () => {
  const state = signedIn('Alice');
  const { labelsSet, ...compatibleRecord } = clearedContact;
  assert.equal(hasSyncedContactLabels(clearedContact, state.contactLabelsSet?.includes('Bob')), true);
  const current = { ...state, contactLabelsSet: ['Bob'] };
  assert.equal(hasSyncedContactLabels(compatibleRecord, current.contactLabelsSet.includes('Bob')), true);
  assert.equal(hasSyncedContactLabels(clearedContact, false), false);
  assert.equal(hasSyncedContactLabels({ ...compatibleRecord, labels: ['Synced tag'] }), true);
});

test('saving with an older service omits unsupported metadata and local tags', () => {
  const draft = { ...clearedContact, labels: ['Local Mac tag'] };
  const state = { ...signedIn('Alice'), contactPreferences: [{ ...clearedContact, labels: ['Synced tag'] }] };
  const legacy = contactPreferenceRequest(draft, false, state);
  assert.equal(Object.hasOwn(legacy, 'labelsSet'), false);
  assert.deepEqual(legacy.labels, ['Synced tag']);
  const current = { ...state, contactLabelOverrides: true };
  assert.deepEqual(contactPreferenceRequest(draft, false, current), { ...clearedContact, labelsSet: false });
  assert.deepEqual(contactPreferenceRequest(clearedContact, true, current), clearedContact);
});

test('shares a single in-flight account read and exposes it in the snapshot', async () => {
  const read = deferred();
  let count = 0;
  const account = createFriendsAccountState(() => { count++; return read.promise; });
  const main = account.refresh();
  const settings = account.refresh();
  assert.equal(main, settings);
  read.resolve(signedIn('Alice'));
  assert.equal((await main).profile.code, 'Alice');
  assert.equal(account.getSnapshot().state.profile.code, 'Alice');
  assert.equal(count, 1);
});

test('retains the account after a transport failure and accepts a confirmed sign-out', async () => {
  const account = createFriendsAccountState(async () => { throw new Error('暂时无法连接'); });
  account.setState(signedIn('Alice'));
  assert.equal(await account.refresh(), null);
  assert.equal(account.getSnapshot().state.profile.code, 'Alice');
  assert.equal(account.getSnapshot().error, '暂时无法连接');
  account.setState(signedOut);
  assert.equal(account.getSnapshot().state.profile, null);
  assert.equal(account.getSnapshot().error, '');
});

test('a late anonymous bootstrap read cannot undo a verified account', async () => {
  const oldRead = deferred();
  const account = createFriendsAccountState(() => oldRead.promise);
  const oldRefresh = account.refresh();
  account.setState(signedIn('Alice'));
  oldRead.resolve(signedOut);
  assert.equal(await oldRefresh, null);
  assert.equal(account.getSnapshot().state.profile.code, 'Alice');
});

test('a fresh post-change read cannot be overwritten by an earlier private response', async () => {
  const older = deferred();
  const newer = deferred();
  const reads = [older, newer];
  const account = createFriendsAccountState(() => reads.shift().promise);
  const oldRefresh = account.refresh();
  const switchedRefresh = account.refresh({ fresh: true });
  newer.resolve(signedIn('Bob'));
  assert.equal((await switchedRefresh).profile.code, 'Bob');
  older.resolve(signedIn('Alice'));
  assert.equal(await oldRefresh, null);
  assert.equal(account.getSnapshot().state.profile.code, 'Bob');
});

test('a peer browser authentication transition clears private state and defers older results until settled', async () => {
  const previous = deferred();
  const following = deferred();
  const reads = [previous, following];
  const account = createFriendsAccountState(() => reads.shift().promise);
  account.setState(signedIn('Alice'));
  const initialEpoch = account.getSnapshot().browserAuthEpoch;
  const earlier = account.refresh();
  account.setBrowserAuthPending(true);
  assert.equal(account.getSnapshot().state, null);
  assert.equal(account.getSnapshot().browserAuthPending, true);
  account.setState(signedIn('Alice'));
  assert.equal(await account.refresh({ fresh: true }), null);
  previous.resolve(signedIn('Alice'));
  assert.equal(await earlier, null);
  assert.equal(account.getSnapshot().state, null);
  account.setBrowserAuthPending(false);
  const settled = account.refresh({ fresh: true });
  following.resolve(signedIn('Bob'));
  assert.equal((await settled).profile.code, 'Bob');
  assert.equal(account.getSnapshot().browserAuthPending, false);
  account.setState(signedIn('Alice'), initialEpoch);
  assert.equal(account.getSnapshot().state.profile.code, 'Bob');
  assert.equal(reads.length, 0);
});

test('successful account reads refresh the open conversation even when its revision stays the same', async () => {
  const state = { ...signedIn('Alice'), revision: 5 };
  let unavailable = false;
  const account = createFriendsAccountState(async () => {
    if (unavailable) throw new Error('Connection interrupted');
    return state;
  });
  await account.refresh();
  assert.equal(account.getSnapshot().refreshCount, 1);
  await account.refresh({ fresh: true });
  assert.equal(account.getSnapshot().refreshCount, 2);
  unavailable = true;
  await account.refresh({ fresh: true });
  assert.equal(account.getSnapshot().refreshCount, 2);
  assert.equal(account.getSnapshot().state, state);
});
