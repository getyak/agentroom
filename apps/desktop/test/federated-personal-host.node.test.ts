import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { UtilityProcess } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { PersonalHost, type FederatedReceipt, type FederatedSourceOwner } from "../src/main/personal-host";

const owner: FederatedSourceOwner = { ownerMxid: "@owner:beta.test", sourceDeviceId: "SOURCE", sourceGeneration: "verified-generation" };
const receipt: FederatedReceipt = { transactionId: "a".repeat(64), owner, ownerMxid: owner.ownerMxid, recipientMxid: "@peer:alpha.test",
  recipientIdentityKey: "verified-peer", roomId: "!channel:beta.test", channelRoomId: "!channel:beta.test", channelGeneration: "accepted-1",
  membershipGeneration: "member-1", publicationVersion: 1, event: { version: 1, requestId: "remote-request", publicationId: "pub-1", requestVersion: 8, state: "succeeded", result: "reply" } };

type Frame = { type: string; ownerId?: string; requestId?: string; dataDir?: string; ack?: unknown; command?: unknown; deviceId?: string };
class OwnedUtility extends EventEmitter {
  pid = 999;
  ownerId?: string;
  readonly frames: Frame[] = [];
  postMessage(value: Frame) {
    this.frames.push(value);
    if (value.type === "start") {
      this.ownerId = value.ownerId;
      queueMicrotask(() => this.emit("message", { type: "ready", ownerId: this.ownerId, workspace: value.dataDir, port: 12345 }));
    }
    if (value.type === "stop") queueMicrotask(() => this.emit("exit", 0));
    this.emit("frame", value);
  }
  kill() { this.emit("exit", 0); return true; }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(publishFederatedAgentReceipt?: (input: FederatedReceipt, signal: AbortSignal) => Promise<{ transactionId: string; eventId: string }>) {
  const dataDir = await mkdtemp(join(tmpdir(), "agentroom-federated-host-"));
  const children: OwnedUtility[] = [];
  const host = new PersonalHost({ dataDir, workerPath: join(dataDir, "worker.mjs"), staticDir: dataDir, chooseSavePath: async () => null,
    onChanged: () => {}, publishFederatedAgentReceipt, fork: () => {
      const child = new OwnedUtility(); children.push(child); return child as unknown as UtilityProcess;
    } });
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }), () => host.stop());
  await host.start();
  return { host, children, child: children[0]! };
}

function frame(child: OwnedUtility, type: string): Promise<Frame> {
  return new Promise(resolve => {
    const received = (value: Frame) => {
      if (value.type !== type) return;
      child.removeListener("frame", received); resolve(value);
    };
    child.on("frame", received);
  });
}

it("resolves a federated command only for the active utility owner and exact request", async () => {
  const { host, child } = await fixture();
  const command = { action: "candidates", owner } as const;
  const outbound = frame(child, "federated-agent-command");
  const response = host.federated(command);
  const request = await outbound;
  expect(request.command).toEqual(command);
  expect(request.ownerId).toBe(child.ownerId);
  child.emit("message", { type: "federated-agent-reply", ownerId: "different-owner", requestId: request.requestId, result: ["forged"] });
  child.emit("message", { type: "federated-agent-reply", ownerId: child.ownerId, requestId: randomUUID(), result: ["forged"] });
  child.emit("message", { type: "federated-agent-reply", ownerId: child.ownerId, requestId: request.requestId, result: [] });
  await expect(response).resolves.toEqual([]);
});

it("resolves managed Matrix credentials only for the active utility owner and exact request", async () => {
  const { host, child } = await fixture();
  const deviceId = "A".repeat(32);
  const outbound = frame(child, "managed-matrix-command");
  const response = host.managedMatrix(deviceId);
  const request = await outbound;
  expect(request).toMatchObject({ ownerId: child.ownerId, deviceId });
  const result = { accountKey: "a".repeat(64), homeserver: "https://matrix.fixture.test", userId: "@owner:fixture.test", deviceId, accessToken: "fixture-secret" };
  const matching = { type: "managed-matrix-reply", ownerId: child.ownerId, requestId: request.requestId };
  child.emit("message", { ...matching, ownerId: randomUUID(), result: { ...result, accessToken: "wrong-owner" } });
  child.emit("message", { ...matching, requestId: randomUUID(), result: { ...result, accessToken: "wrong-request" } });
  child.emit("message", { ...matching, result });
  await expect(response).resolves.toEqual(result);
});

it("opens a received Agent chat only with the handoff from its exact utility request", async () => {
  const { host, child } = await fixture();
  const input = { actorCode: "AR-ABCD-1234-FFFF", conversationId: randomUUID(), token: "T".repeat(43) };
  const outbound = frame(child, "received-agent-card-command");
  const response = host.receivedAgentCardHandoff(input);
  const request = await outbound;
  expect(request).toMatchObject({ ownerId: child.ownerId, input });
  const matching = { type: "received-agent-card-reply", ownerId: child.ownerId, requestId: request.requestId };
  child.emit("message", { ...matching, ownerId: randomUUID(), handoff: "A".repeat(43) });
  child.emit("message", { ...matching, requestId: randomUUID(), handoff: "B".repeat(43) });
  child.emit("message", { ...matching, handoff: "C".repeat(43) });
  await expect(response).resolves.toBe("C".repeat(43));
});

it("acks only a confirmed transaction and never forwards a receipt for another owner", async () => {
  const publish = vi.fn(async ({ transactionId }: FederatedReceipt) => ({ transactionId, eventId: "$durably-sent" }));
  const { child } = await fixture(publish);
  const requestId = randomUUID();
  const ack = frame(child, "federated-agent-receipt-ack");
  child.emit("message", { type: "federated-agent-receipt", ownerId: "different-owner", requestId, receipt });
  child.emit("message", { type: "federated-agent-receipt", ownerId: child.ownerId, requestId, receipt });
  expect(await ack).toMatchObject({ ownerId: child.ownerId, requestId, ack: { transactionId: receipt.transactionId, eventId: "$durably-sent" } });
  expect(publish).toHaveBeenCalledTimes(1);
  publish.mockResolvedValueOnce({ transactionId: "wrong", eventId: "$ignored" });
  const unmatched = frame(child, "federated-agent-receipt-ack");
  child.emit("message", { type: "federated-agent-receipt", ownerId: child.ownerId, requestId: randomUUID(), receipt });
  expect((await unmatched).ack).toBeUndefined();
});

it.each(["receipt-cancel", "exit"])("aborts an in-flight receipt on utility %s", async reason => {
  let begin!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { begin = resolve; });
  let finish!: (ack: { transactionId: string; eventId: string }) => void;
  const completed = new Promise<{ transactionId: string; eventId: string }>(resolve => { finish = resolve; });
  const { child } = await fixture(async (_receipt, signal) => {
    begin(signal);
    return completed;
  });
  const requestId = randomUUID();
  child.emit("message", { type: "federated-agent-receipt", ownerId: child.ownerId, requestId, receipt });
  const signal = await started;
  if (reason === "exit") child.emit("exit", 1);
  else child.emit("message", { type: "federated-agent-receipt-cancel", ownerId: child.ownerId, requestId });
  expect(signal.aborted).toBe(true);
  finish({ transactionId: receipt.transactionId, eventId: "$stale" });
  await completed;
  expect(child.frames).not.toContainEqual(expect.objectContaining({ type: "federated-agent-receipt-ack", requestId }));
});
