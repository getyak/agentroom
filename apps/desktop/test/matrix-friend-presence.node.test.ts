import assert from "node:assert/strict";
import { test, vi } from "vitest";
import type { MatrixRoomSummary } from "../../personal/src/matrix-contract";
import { readMatrixCommand } from "../src/shared/federated-matrix";
import { MatrixFriendPresence, matrixPresenceRequest } from "../src/renderer/matrix/friend-presence";

const bob = "@bob:other.example";
const room: MatrixRoomSummary = { id: "!friend:test.example", title: "Bob", kind: "contact", membership: "join", encrypted: true,
  accepted: true, peerMxid: bob, peerMembership: "join", updatedAt: 100 };

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(complete => { resolve = complete; });
  return { promise, resolve };
}

test("only an explicit device opt-in changes the SDK's private sync request", () => {
  const url = new URL("https://test.example/_matrix/client/v3/sync?set_presence=offline&since=abc");
  assert.equal(matrixPresenceRequest(url, false), url);
  assert.equal(matrixPresenceRequest(url, true).searchParams.get("set_presence"), "online");
  assert.equal(matrixPresenceRequest(url, true).searchParams.get("since"), "abc");
  assert.equal(url.searchParams.get("set_presence"), "offline");
  const profile = new URL("https://test.example/_matrix/client/v3/profile/@bob:other.example");
  assert.equal(matrixPresenceRequest(profile, true), profile);
  assert.deepEqual(readMatrixCommand({ action: "presence-share-set", enabled: true }), { action: "presence-share-set", enabled: true });
  assert.throws(() => readMatrixCommand({ action: "presence-share-set", enabled: "true" }));
});

test("seed belongs to joined, accepted contacts and live updates win over a late status response", async () => {
  const pending = deferred();
  const read = vi.fn(() => pending.promise);
  const update = vi.fn();
  const presence = new MatrixFriendPresence(read, update);
  const ineligible: MatrixRoomSummary[] = [
    { ...room, accepted: false }, { ...room, kind: "group" }, { ...room, peerMembership: "invite" },
    { ...room, peerMembership: "leave" }, { ...room, contactRemovalPending: true },
  ];
  for (const other of ineligible) assert.equal(presence.project([other])[0], other);
  assert.equal(read.mock.calls.length, 0);
  assert.equal(presence.project([room])[0]?.peerPresence, undefined);
  assert.deepEqual(read.mock.calls, [[bob]]);
  presence.observe("@stranger:example.org", { presence: "online" });
  presence.observe(bob, { presence: "surprise" });
  assert.equal(update.mock.calls.length, 0);
  presence.observe(bob, { presence: "online", status_msg: "private", last_active_ago: 20 });
  assert.deepEqual(presence.project([room])[0], { ...room, peerPresence: "online" });
  const duplicate = { ...room, id: "!second", primaryContactRoomId: room.id };
  assert.deepEqual(presence.project([room, duplicate]).map(item => item.peerPresence), ["online", "online"]);
  assert.equal(read.mock.calls.length, 1);
  pending.resolve({ presence: "offline" });
  await pending.promise;
  assert.equal(presence.project([room])[0]?.peerPresence, "online");
  presence.observe(bob, { presence: "unavailable" });
  assert.equal(presence.project([room])[0]?.peerPresence, "unavailable");
  presence.observe(bob, { presence: "offline" });
  assert.equal(presence.project([room])[0]?.peerPresence, "offline");
  assert.equal(presence.project([{ ...room, accepted: false }])[0]?.peerPresence, undefined);
});

test("hidden methods, a disconnected viewer, and late reads do not produce a status", async () => {
  const old = deferred(), current = deferred();
  const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const presence = new MatrixFriendPresence(read, () => {});
  presence.project([room]);
  presence.clear();
  presence.project([room]);
  old.resolve({ presence: "online" });
  await old.promise;
  assert.equal(presence.project([room])[0]?.peerPresence, undefined);
  current.resolve({ presence: "offline" });
  await current.promise;
  // A default offline response without a previous activity is ambiguous on Synapse.
  assert.equal(presence.project([room])[0]?.peerPresence, undefined);
  const forbidden = new MatrixFriendPresence(async () => { throw new Error("M_FORBIDDEN"); }, () => {});
  assert.equal(forbidden.project([room])[0]?.peerPresence, undefined);
  await Promise.resolve();
  assert.equal(forbidden.project([room])[0]?.peerPresence, undefined);
});
