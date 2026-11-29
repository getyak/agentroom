import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { EventStatus, EventType, MatrixEvent, MsgType, Room, createClient } from "matrix-js-sdk";
import { readEncryptedMatrixMessages, sendMatrixText } from "../src/renderer/matrix/messages";

const own = "@alice:alpha.example";
const roomId = "!example:alpha.example";
const transactionId = "same-send";
const text = "An encrypted message";

function encryptedEvent(id: string, sender = own) {
  const message = new MatrixEvent({ event_id: id, sender, room_id: roomId, type: EventType.RoomMessage,
    content: { msgtype: MsgType.Text, body: text }, unsigned: { transaction_id: transactionId }, origin_server_ts: 42 });
  message.makeEncrypted(EventType.RoomMessageEncrypted, { ciphertext: "fixture" }, "sender-key", "signing-key");
  return message;
}

function fixture() {
  const client = createClient({ baseUrl: "https://alpha.example", userId: own });
  return { client, room: new Room(roomId, client, own) };
}

test("an acknowledged send uses its existing sync echo", async () => {
  const { client, room } = fixture();
  const confirmed = encryptedEvent("$confirmed");
  confirmed.makeReplaced(new MatrixEvent({ event_id: "$edit", sender: own, type: EventType.RoomMessage,
    content: { "m.new_content": { msgtype: MsgType.Text, body: "edited by the sender" } } }));
  assert.equal(confirmed.getContent().body, "edited by the sender");
  vi.spyOn(room.getLiveTimeline(), "getEvents").mockReturnValue([confirmed]);
  const send = vi.spyOn(client, "sendMessage");
  await sendMatrixText(client, room, text, transactionId);
  await assert.rejects(sendMatrixText(client, room, "other text", transactionId), /发送标识/);
  assert.equal(send.mock.calls.length, 0);
});

test("an undecryptable prior record leaves the retry unresolved without sending new content", async () => {
  const { client, room } = fixture();
  const opaque = new MatrixEvent({ event_id: "$confirmed", sender: own, room_id: roomId, type: EventType.RoomMessageEncrypted,
    content: { ciphertext: "fixture" }, unsigned: { transaction_id: transactionId } });
  vi.spyOn(room.getLiveTimeline(), "getEvents").mockReturnValue([opaque]);
  const send = vi.spyOn(client, "sendMessage");
  await assert.rejects(sendMatrixText(client, room, text, transactionId), /等待原消息解密/);
  assert.equal(send.mock.calls.length, 0);
});

test("concurrent retransmissions share the send and failures resend the same SDK event", async () => {
  const { client, room } = fixture();
  let acknowledge!: (response: { event_id: string }) => void;
  const sent = new Promise<{ event_id: string }>(resolve => { acknowledge = resolve; });
  const send = vi.spyOn(client, "sendMessage").mockReturnValue(sent);
  const first = sendMatrixText(client, room, text, transactionId);
  const duplicate = sendMatrixText(client, room, text, transactionId);
  assert.equal(send.mock.calls.length, 1);
  acknowledge({ event_id: "$confirmed" });
  await Promise.all([first, duplicate]);

  const pending = encryptedEvent("~local");
  pending.setTxnId(transactionId);
  pending.setStatus(EventStatus.NOT_SENT);
  vi.spyOn(room, "getEventForTxnId").mockReturnValue(pending);
  const resend = vi.spyOn(client, "resendEvent").mockResolvedValue({ event_id: "$confirmed" });
  await sendMatrixText(client, room, text, transactionId);
  assert.deepEqual(resend.mock.calls, [[pending, room]]);
  assert.equal(send.mock.calls.length, 1);
});

test("two echoes of one event display once alongside distinct messages with the same text", () => {
  const first = encryptedEvent("$first");
  const duplicate = encryptedEvent("$first");
  const next = encryptedEvent("$next");
  const clear = new MatrixEvent({ event_id: "$clear", sender: own, type: EventType.RoomMessage,
    content: { msgtype: MsgType.Text, body: "unencrypted" } });
  assert.deepEqual(readEncryptedMatrixMessages([first, duplicate, next, clear]).map(message => [message.id, message.text]),
    [["$first", text], ["$next", text]]);
});
