import assert from 'node:assert/strict';
import test from 'node:test';
import { editAccountDraft, observeAccountDraft, saveAccountDraft, pendingAccountDraft,
  useOtherAccountDraft, keepLocalAccountDraft } from '../src/account-draft-state.ts';

test('restores a remote draft without replacing a conflicting local draft', () => {
  const clean = observeAccountDraft({ text: '', dirty: false }, { version: 2, text: 'From the phone' });
  assert.deepEqual(clean, { text: 'From the phone', version: 2, dirty: false });
  const local = editAccountDraft(clean, 'Still editing here');
  const conflict = observeAccountDraft(local, { version: 3, text: 'Edited on the Mac' });
  assert.equal(conflict.text, 'Still editing here');
  assert.equal(pendingAccountDraft(conflict), undefined);
  assert.deepEqual(useOtherAccountDraft(conflict), { text: 'Edited on the Mac', version: 3, dirty: false });
  assert.deepEqual(pendingAccountDraft(keepLocalAccountDraft(conflict)), { version: 3, text: 'Still editing here' });
  assert.deepEqual(observeAccountDraft(conflict, { version: 1, text: 'An old result' }), conflict);
});

test('a late save preserves the next edit and makes it eligible for the next write', () => {
  const first = observeAccountDraft({ text: '', dirty: false }, { version: 0, text: '' });
  const send = editAccountDraft(first, 'first edit');
  const next = editAccountDraft(send, 'first edit and more');
  const done = saveAccountDraft(next, { version: 1, text: 'first edit' });
  assert.deepEqual(pendingAccountDraft(done), { version: 1, text: 'first edit and more' });
  assert.deepEqual(saveAccountDraft(done, { version: 2, text: 'first edit and more' }),
    { version: 2, text: 'first edit and more', dirty: false });
});

test('offline draft and a remote clear retain the last known version when reconnecting', () => {
  const local = editAccountDraft({ text: '', dirty: false }, 'Type while offline');
  const first = observeAccountDraft(local, { version: 0, text: '' });
  assert.deepEqual(pendingAccountDraft(first), { version: 0, text: 'Type while offline' });
  const saved = saveAccountDraft(first, { version: 1, text: 'Type while offline' });
  const clear = observeAccountDraft(saved, { version: 2, text: '' });
  assert.deepEqual(clear, { version: 2, text: '', dirty: false });
  const concurrent = observeAccountDraft(editAccountDraft(saved, 'Keep these new words'), { version: 2, text: '' });
  assert.equal(concurrent.text, 'Keep these new words');
  assert.deepEqual(concurrent.conflict, { version: 2, text: '' });
});
