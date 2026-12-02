import assert from 'node:assert/strict';
import test from 'node:test';
import { MatrixHistoryWindow } from '../src/history.ts';

const events = (first, count) => Array.from({ length: count }, (_, index) => ({ id: first + index }));
const timeline = (rows, token = null) => ({
  rows, token, previous: null,
  getEvents() { return this.rows; },
  getNeighbouringTimeline() { return this.previous; },
  getPaginationToken() { return this.token; },
});
const ids = window => window.visible().map(event => event.id);

test('a fetched page stays concealed until its exact request is authorized', () => {
  const live = timeline(events(100, 20), 'back');
  const window = new MatrixHistoryWindow(live);
  assert.equal(window.view().state, 'ready');
  const first = window.begin();
  assert.equal(first.target, live);
  assert.equal(window.begin(), undefined);
  live.rows.unshift(...events(80, 20));
  live.rows.push(...events(120, 2));
  assert.deepEqual(ids(window), events(100, 22).map(event => event.id));
  assert.equal(window.finish(first.request, false), true);
  assert.equal(window.view().state, 'retry');
  assert.equal(ids(window)[0], 100);
  const retry = window.begin();
  assert.equal(retry.target, undefined);
  assert.equal(window.finish(first.request, true), false);
  assert.equal(window.finish(retry.request, true), true);
  assert.equal(ids(window)[0], 80);
  assert.equal(window.view().revision, 1);
});

test('a closed scope aborts its page and cannot reveal rows through a late receipt', () => {
  const live = timeline(events(100, 10), 'back');
  const window = new MatrixHistoryWindow(live);
  const pending = window.begin();
  window.close();
  assert.equal(pending.request.signal.aborted, true);
  live.rows.unshift(...events(80, 20));
  assert.equal(window.finish(pending.request, true), false);
  assert.equal(ids(window)[0], 100);
});

test('joined SDK history segments expand in order and are bounded', () => {
  const live = timeline(events(250, 150));
  const earlier = timeline(events(50, 200), 'more');
  live.previous = earlier;
  const window = new MatrixHistoryWindow(live);
  assert.equal(ids(window)[0], 250);
  for (let page = 0; page < 4; page++) {
    const pending = window.begin();
    assert.equal(pending.target, undefined);
    assert.equal(window.finish(pending.request, true), true);
  }
  assert.equal(ids(window).length, 300);
  assert.equal(ids(window)[0], 100);
  assert.equal(window.view().state, 'limit');
  assert.equal(window.begin(), undefined);
});

test('no initial events remain concealed during the first authorized backfill', () => {
  const live = timeline([], 'back');
  const window = new MatrixHistoryWindow(live);
  const pending = window.begin();
  assert.equal(pending.target, live);
  live.rows.push(...events(0, 3));
  live.token = null;
  assert.deepEqual(ids(window), []);
  assert.equal(window.finish(pending.request, false), true);
  assert.deepEqual(ids(window), []);
  const retry = window.begin();
  assert.equal(retry.target, undefined);
  assert.equal(window.finish(retry.request, true), true);
  assert.deepEqual(ids(window), [0, 1, 2]);
  assert.equal(window.view().state, 'start');
});

test('returning to the same SDK timeline keeps the original recent frontier', () => {
  const live = timeline(events(100, 20), 'back');
  const frontier = { first: live.rows[0], paged: false };
  const original = new MatrixHistoryWindow(live, frontier);
  const pending = original.begin();
  live.rows.unshift(...events(80, 20));
  original.close();
  const returned = new MatrixHistoryWindow(live, frontier);
  assert.equal(ids(returned)[0], 100);
  assert.equal(original.finish(pending.request, true), false);
  const explicit = returned.begin();
  assert.equal(returned.finish(explicit.request, true), true);
  assert.equal(ids(returned)[0], 80);
});
