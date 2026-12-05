import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import {
  matrixContactPreferenceEventType, matrixContactPreferenceKey, readMatrixContactPreferenceData,
} from "../../personal/src/matrix-contact-preference";
import { readMatrixCommand } from "../src/shared/federated-matrix";

const peerMxid = "@Lin:beta.example";
const roomId = "!contact";

test("Matrix contact preferences address the exact UTF-8 MXID and an independent field", async () => {
  const hash = createHash("sha256").update(peerMxid, "utf8").digest("hex");
  const key = await matrixContactPreferenceKey(peerMxid);
  assert.equal(matrixContactPreferenceEventType(key, "alias"), `com.agentstudio.contact.preferences.v1.${hash}.alias`);
  assert.notEqual(key, await matrixContactPreferenceKey("@lin:beta.example"));
  assert.notEqual(key, await matrixContactPreferenceKey("@Lin:alpha.example"));
  assert.notEqual(matrixContactPreferenceEventType(key, "pinned"), matrixContactPreferenceEventType(key, "archived"));
});

test("Matrix contact preference reads distinguish cleared values and absent records", () => {
  assert.equal(readMatrixContactPreferenceData("alias", {}), undefined);
  assert.deepEqual(readMatrixContactPreferenceData("alias", { value: null }), { field: "alias", value: null });
  assert.deepEqual(readMatrixContactPreferenceData("note", { value: "" }), { field: "note", value: null });
  assert.deepEqual(readMatrixContactPreferenceData("labels", { value: [] }), { field: "labels", value: [] });
  assert.deepEqual(readMatrixContactPreferenceData("pinned", { value: false }), { field: "pinned", value: false });
  assert.equal(readMatrixContactPreferenceData("archived", { value: "false" }), undefined);
});

test("the IPC only accepts a single supported preference field for a specific room and peer", () => {
  const command = { action: "contact-preference-set", roomId, peerMxid, change: { field: "note", value: "hello\r\nworld" } };
  assert.deepEqual(readMatrixCommand(command), { ...command, change: { field: "note", value: "hello\nworld" } });
  assert.deepEqual(readMatrixCommand({ ...command, change: { field: "labels", value: [" Ｔｅａｍ "] } }),
    { ...command, change: { field: "labels", value: ["Team"] } });
  for (const invalid of [
    { homeserver: "https://beta.example" }, { peerMxid: "@Lin" },
    { change: { field: "alias", value: "name", pinned: true } },
    { change: { field: "labels", value: ["Ｔｅａｍ", "team"] } },
    { change: { field: "labels", value: new Array(1) } },
    { change: { field: "note", value: "a\u0000b" } },
    { change: { field: "pinned", value: 1 } },
  ]) assert.throws(() => readMatrixCommand({ ...command, ...invalid }));
});
