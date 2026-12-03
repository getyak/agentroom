import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Standalone experiment. All issuer and admin effects are synthetic local functions.
const home = 'https://matrix.example.test';
const owner = '@fixture-owner:example.test';
const scope = 'fixture-browser-scope-a';
const reservation = (device = 'ARWEB_fixture') => ({
  id: randomUUID(), reservationId: randomUUID(), scope, home, mxid: owner, device, expires: 180_000,
});
const authorized = (now = 1000, overrides = {}) => ({ scope, now, enabled: true, ...overrides });
const opaqueToken = () => randomBytes(32).toString('base64url');
const target = row => [row.home, row.mxid, row.device];
const tokenFor = row => ({ home: row.home, mxid: row.mxid, device: row.device, token: opaqueToken() });

test('one durable compare-and-swap survives two contenders and a lost delivery receipt', t => {
  const lab = fixture(t);
  const worker = lab.open(), competitor = lab.open();
  const row = reservation();
  assert.equal(worker.accept(row), true);
  assert.equal(competitor.accept(row), true);
  assert.equal(competitor.accept({ ...row, device: 'unexpected' }), false);
  const dispatch = worker.claim(row.id, authorized());
  assert.ok(dispatch);
  assert.equal(competitor.claim(row.id, authorized()), undefined);
  const grant = tokenFor(row);
  assert.equal(worker.seal(row.id, dispatch, grant, authorized()), true);
  assert.equal(readFileSync(lab.path).includes(Buffer.from(grant.token)), false);
  worker.close();
  competitor.close();

  const restarted = lab.open();
  assert.equal(restarted.claim(row.id, authorized()), undefined);
  assert.equal(restarted.replay(row.id, authorized()), grant.token);
  assert.equal(restarted.replay(row.id, authorized()), grant.token);
  assert.equal(restarted.ack(row.id, authorized()), true);
  assert.equal(restarted.ack(row.id, authorized()), true);
  assert.equal(restarted.replay(row.id, authorized()), undefined);
  assert.equal(restarted.lookup(row.id).receipt, null);
});

test('wrong scope, wrong device and a transplanted ciphertext cannot be delivered', t => {
  const lab = fixture(t), worker = lab.open();
  const first = reservation(), second = reservation('ARWEB_other');
  worker.accept(first);
  worker.accept(second);
  const firstDispatch = worker.claim(first.id, authorized());
  const secondDispatch = worker.claim(second.id, authorized());
  assert.equal(worker.seal(first.id, firstDispatch, tokenFor(second), authorized()), false);
  assert.equal(worker.seal(first.id, secondDispatch, tokenFor(first), authorized()), false);
  assert.equal(worker.seal(first.id, firstDispatch, tokenFor(first), authorized()), true);
  assert.equal(worker.seal(second.id, secondDispatch, tokenFor(second), authorized()), true);
  const foreign = authorized(1000, { scope: 'fixture-browser-scope-b' });
  assert.equal(worker.replay(first.id, foreign), undefined);
  assert.equal(worker.ack(first.id, foreign), false);

  worker.db.prepare('UPDATE issuance SET receipt=? WHERE id=?').run(worker.lookup(first.id).receipt, second.id);
  assert.equal(worker.replay(second.id, authorized()), undefined);
  assert.equal(worker.lookup(second.id).phase, 'retiring');
  assert.equal(worker.lookup(second.id).receipt, null);
});

test('receipt lease is short, and a retained old key can replay only until expiry', t => {
  const lab = fixture(t), worker = lab.open();
  const row = reservation(), grant = tokenFor(row);
  worker.accept(row);
  assert.equal(worker.seal(row.id, worker.claim(row.id, authorized()), grant, authorized()), true);
  const lostKey = reservation('ARWEB_lost_key');
  worker.accept(lostKey);
  assert.equal(worker.seal(lostKey.id, worker.claim(lostKey.id, authorized()), tokenFor(lostKey), authorized()), true);
  worker.close();
  lab.rotate();

  const restarted = lab.open();
  assert.equal(restarted.replay(row.id, authorized(60_999)), grant.token);
  assert.equal(restarted.replay(row.id, authorized(61_000)), undefined);
  assert.equal(restarted.lookup(row.id).phase, 'retiring');
  lab.dropKey('first');
  assert.equal(restarted.replay(lostKey.id, authorized(20_000)), undefined);
  assert.equal(restarted.lookup(lostKey.id).phase, 'retiring');

  const short = { ...reservation('ARWEB_short'), expires: 1010 };
  restarted.accept(short);
  assert.equal(restarted.seal(short.id, restarted.claim(short.id, authorized()), tokenFor(short), authorized()), true);
  assert.equal(JSON.parse(restarted.lookup(short.id).receipt).until, 1010);
  assert.equal(restarted.replay(short.id, authorized(1010)), undefined);
});

test('an expired receipt observation cannot retire a dispatch already acknowledged on another handle', t => {
  const lab = fixture(t), staleReader = lab.open(), consumer = lab.open();
  const row = reservation();
  assert.equal(consumer.accept(row), true);
  const dispatch = consumer.claim(row.id, authorized());
  assert.equal(consumer.seal(row.id, dispatch, tokenFor(row), authorized()), true);

  const lookup = staleReader.lookup.bind(staleReader);
  t.mock.method(staleReader, 'lookup', id => {
    const observed = lookup(id);
    assert.equal(observed.phase, 'resumable');
    assert.equal(consumer.ack(id, authorized(60_999)), true);
    return observed;
  }, { times: 1 });

  assert.equal(staleReader.replay(row.id, authorized(61_000)), undefined);
  assert.equal(consumer.lookup(row.id).phase, 'delivered');
  assert.equal(consumer.lookup(row.id).receipt, null);
  assert.equal(consumer.ack(row.id, authorized(61_000)), true);
});

test('unknown dispatched work can close only after the exact admin target is fenced', t => {
  const lab = fixture(t), worker = lab.open();
  const row = reservation(), sibling = { ...row, device: 'fixture-native' };
  const other = { ...row, mxid: '@another-fixture:example.test' };
  const sink = syntheticAuthority(sibling, other);
  worker.accept(row);
  const dispatch = worker.claim(row.id, authorized());
  sink.dispatched(dispatch, row);
  worker.close(); // The simulated upstream write has occurred. Its token was never received here.

  const restarted = lab.open();
  restarted.markInterrupted();
  assert.equal(restarted.lookup(row.id).phase, 'unknown');
  assert.equal(restarted.claim(row.id, authorized()), undefined);
  assert.equal(restarted.replay(row.id, authorized()), undefined);
  restarted.requestRetirement(row.id);
  assert.equal(restarted.retire({ id: row.id, ...sibling }, sink), false);
  assert.equal(restarted.retire(row.id, sink), false);
  assert.equal(sink.removals.length, 0);
  sink.fenced.add(dispatch);
  assert.equal(restarted.retire(row.id, sink), true);
  assert.deepEqual(sink.removals, [target(row)]);
  assert.equal(sink.has(row), false);
  assert.equal(sink.has(sibling), true);
  assert.equal(sink.has(other), true);
  assert.equal(restarted.lookup(row.id).phase, 'retired');
});

test('disable and session revocation clear resumable and delivered devices without issuing again', t => {
  const lab = fixture(t), worker = lab.open();
  const ready = reservation(), delivered = reservation('ARWEB_delivered'), unused = reservation('ARWEB_unused');
  const sink = syntheticAuthority();
  for (const row of [ready, delivered]) {
    worker.accept(row);
    const dispatch = worker.claim(row.id, authorized());
    sink.dispatched(dispatch, row);
    sink.fenced.add(dispatch);
    assert.equal(worker.seal(row.id, dispatch, tokenFor(row), authorized()), true);
  }
  assert.equal(worker.ack(delivered.id, authorized()), true);
  worker.accept(unused);
  worker.close();

  const restarted = lab.open();
  const disabled = authorized(1000, { enabled: false });
  assert.equal(restarted.claim(unused.id, disabled), undefined);
  assert.equal(restarted.replay(ready.id, disabled), undefined);
  assert.ok(restarted.replay(ready.id, authorized()));
  lab.dropKey('first');
  restarted.revoke(scope);
  for (const row of [ready, delivered]) {
    assert.equal(restarted.lookup(row.id).receipt, null);
    assert.equal(restarted.seal(row.id, restarted.lookup(row.id).dispatch, tokenFor(row), authorized()), false);
    assert.equal(restarted.retire(row.id, sink), true);
  }
  assert.equal(restarted.lookup(unused.id).phase, 'retired');
  assert.equal(sink.dispatchCount, 2);
  assert.deepEqual(sink.removals, [target(ready), target(delivered)]);
});

test('revocation fences delayed private acceptance across handles and reopen', t => {
  const lab = fixture(t), first = lab.open(), second = lab.open();
  const emptyScope = 'fixture-revoked-without-operation';
  const accepted = reservation(), delayed = reservation('ARWEB_delayed');
  const unseen = { ...reservation('ARWEB_unseen'), scope: emptyScope };
  assert.equal(first.accept(accepted), true);

  first.revoke(scope);
  first.revoke(emptyScope);
  assert.equal(second.lookup(accepted.id).phase, 'retired');
  assert.equal(second.accept(accepted), false, 'a repeated command cannot revive an existing revoked operation');
  assert.equal(second.accept(delayed), false, 'a delayed command on another handle must see the revocation');
  assert.equal(second.lookup(delayed.id), undefined);
  first.close();
  second.close();

  const restarted = lab.open();
  assert.equal(restarted.accept(unseen), false, 'revocation without an existing operation survives reopen');
  assert.equal(restarted.lookup(unseen.id), undefined);
  assert.equal(restarted.claim(unseen.id, authorized(1000, { scope: emptyScope })), undefined);
  const otherScope = { ...reservation('ARWEB_current'), scope: 'fixture-new-session' };
  assert.equal(restarted.accept(otherScope), true);
  assert.ok(restarted.claim(otherScope.id, authorized(1000, { scope: otherScope.scope })));
});

test('one exact Matrix device can belong to only one private operation', t => {
  const lab = fixture(t), first = lab.open(), second = lab.open();
  const original = reservation();
  const duplicate = { ...reservation(), scope: 'fixture-new-session' };
  assert.equal(first.accept(original), true);
  assert.equal(second.accept(duplicate), false);
  assert.equal(second.lookup(duplicate.id), undefined);
  assert.equal(second.accept(original), true);

  const otherUser = { ...duplicate, mxid: '@fixture-other:example.test' };
  assert.equal(second.accept(otherUser), true, 'the same device ID is independent on another Matrix account');
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'matrix-managed-issuance-lab-'));
  const path = join(directory, 'ledger.sqlite');
  const live = new Set();
  const keys = { current: 'first', entries: new Map([['first', randomBytes(32)]]) };
  t.after(() => {
    for (const ledger of live) ledger.close();
    for (const key of keys.entries.values()) key.fill(0);
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    path,
    open() {
      const ledger = new Ledger(path, keys, () => live.delete(ledger));
      live.add(ledger);
      return ledger;
    },
    rotate() { keys.current = 'second'; keys.entries.set('second', randomBytes(32)); },
    dropKey(id) { keys.entries.get(id)?.fill(0); keys.entries.delete(id); },
  };
}

const receiptDomain = 'agentroom.matrix-web-private-issuance.receipt-v1';
const envelopeBinding = (row, { kid, until }) => Buffer.from(JSON.stringify([
  receiptDomain, kid, row.id, row.reservationId, row.dispatch, row.scope, ...target(row), until,
]));
const deriveKey = (root, salt) => Buffer.from(hkdfSync('sha256', root, salt, receiptDomain, 32));

function sealToken(root, row, kid, until, token) {
  const salt = randomBytes(16), nonce = randomBytes(12);
  const key = deriveKey(root, salt), plaintext = Buffer.from(token);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(envelopeBinding(row, { kid, until }));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return JSON.stringify({ kid, until, salt, nonce, tag: cipher.getAuthTag(), ciphertext });
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

function unsealToken(root, row, receipt) {
  const key = deriveKey(root, Buffer.from(receipt.salt.data));
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(receipt.nonce.data));
    cipher.setAAD(envelopeBinding(row, receipt));
    cipher.setAuthTag(Buffer.from(receipt.tag.data));
    const plaintext = Buffer.concat([cipher.update(Buffer.from(receipt.ciphertext.data)), cipher.final()]);
    try { return plaintext.toString('utf8'); }
    finally { plaintext.fill(0); }
  } finally { key.fill(0); }
}

function current(row, claim) {
  return Boolean(row && claim.enabled && row.scope === claim.scope && claim.now < row.expires);
}

class Ledger {
  constructor(path, keys, onClose) {
    this.keys = keys;
    this.onClose = onClose;
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS issuance (
      id TEXT PRIMARY KEY, reservationId TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
      home TEXT NOT NULL, mxid TEXT NOT NULL, device TEXT NOT NULL, expires INTEGER NOT NULL,
      phase TEXT NOT NULL, dispatch TEXT, receipt TEXT,
      UNIQUE(home, mxid, device)
    );
    CREATE TABLE IF NOT EXISTS revoked_scope (scope TEXT PRIMARY KEY NOT NULL)`);
  }

  close() { this.db.close(); this.onClose(); }
  lookup(id) { return this.db.prepare('SELECT * FROM issuance WHERE id=?').get(id); }

  accept(row) {
    this.db.prepare(`INSERT INTO issuance (id,reservationId,scope,home,mxid,device,expires,phase)
      SELECT ?,?,?,?,?,?,?,'accepted' WHERE NOT EXISTS (SELECT 1 FROM revoked_scope WHERE scope=?)
      ON CONFLICT DO NOTHING`).run(row.id, row.reservationId, row.scope, ...target(row), row.expires, row.scope);
    const stored = this.db.prepare(`SELECT * FROM issuance WHERE id=?
      AND NOT EXISTS (SELECT 1 FROM revoked_scope WHERE scope=issuance.scope)`).get(row.id);
    return Boolean(stored && Object.entries(row).every(([name, value]) => stored[name] === value));
  }

  claim(id, claim) {
    if (!claim.enabled) return;
    const dispatch = randomUUID();
    const result = this.db.prepare(`UPDATE issuance SET phase='dispatching', dispatch=?
      WHERE id=? AND scope=? AND phase='accepted' AND expires>?`).run(dispatch, id, claim.scope, claim.now);
    if (result.changes === 1) return dispatch;
  }

  seal(id, dispatch, grant, claim) {
    const row = this.lookup(id);
    if (!current(row, claim) || row.phase !== 'dispatching' || row.dispatch !== dispatch ||
        !target(row).every((value, index) => value === target(grant)[index]) ||
        !/^[A-Za-z0-9_-]{1,4096}$/.test(grant.token)) return false;
    const kid = this.keys.current;
    const sealed = sealToken(this.keys.entries.get(kid), row, kid, Math.min(row.expires, claim.now + 60_000), grant.token);
    return this.db.prepare(`UPDATE issuance SET phase='resumable', receipt=?
      WHERE id=? AND phase='dispatching' AND dispatch=?`).run(sealed, id, dispatch).changes === 1;
  }

  replay(id, claim) {
    const row = this.lookup(id);
    if (!row || !claim.enabled || row.scope !== claim.scope || row.phase !== 'resumable') return;
    try {
      const receipt = JSON.parse(row.receipt);
      const root = this.keys.entries.get(receipt.kid);
      if (root && current(row, claim) && claim.now < receipt.until) return unsealToken(root, row, receipt);
    } catch { /* Treat failed authentication as unusable receipt. */ }
    this.db.prepare(`UPDATE issuance SET phase='retiring', receipt=NULL
      WHERE id=? AND phase='resumable' AND dispatch=?`).run(row.id, row.dispatch);
  }

  ack(id, claim) {
    const row = this.lookup(id);
    if (!current(row, claim)) return false;
    if (row.phase === 'delivered') return true;
    if (!this.replay(id, claim)) return false;
    return this.db.prepare(`UPDATE issuance SET phase='delivered', receipt=NULL
      WHERE id=? AND phase='resumable' AND dispatch=?`).run(id, row.dispatch).changes === 1;
  }

  markInterrupted() {
    this.db.exec("UPDATE issuance SET phase='unknown' WHERE phase='dispatching'");
  }

  requestRetirement(id) {
    this.db.prepare(`UPDATE issuance SET phase=CASE WHEN dispatch IS NULL THEN 'retired' ELSE 'retiring' END, receipt=NULL
      WHERE id=? AND phase<>'retired'`).run(id);
  }

  revoke(scope) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR IGNORE INTO revoked_scope (scope) VALUES (?)').run(scope);
      this.db.prepare(`UPDATE issuance SET phase=CASE WHEN dispatch IS NULL THEN 'retired' ELSE 'retiring' END, receipt=NULL
        WHERE scope=? AND phase<>'retired'`).run(scope);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  retire(id, authority) {
    if (typeof id !== 'string') return false;
    const row = this.lookup(id);
    if (row?.phase !== 'retiring' || !authority.fenced.has(row.dispatch) || !authority.deleteExact(target(row))) return false;
    return this.db.prepare(`UPDATE issuance SET phase='retired', receipt=NULL
      WHERE id=? AND phase='retiring'`).run(id).changes === 1;
  }
}

function syntheticAuthority(...controls) {
  const devices = new Set(controls.map(row => JSON.stringify(target(row))));
  const dispatches = new Set(), fenced = new Set(), removals = [];
  return {
    fenced, removals,
    get dispatchCount() { return dispatches.size; },
    has(row) { return devices.has(JSON.stringify(target(row))); },
    dispatched(id, row) {
      assert.notEqual(id, undefined);
      assert.equal(dispatches.has(id), false);
      dispatches.add(id);
      devices.add(JSON.stringify(target(row)));
    },
    deleteExact(identity) { removals.push(identity); devices.delete(JSON.stringify(identity)); return true; },
  };
}
