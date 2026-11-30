import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api/index";
import { VerificationPhase } from "matrix-js-sdk/lib/crypto-api/verification";
import { MatrixVerification } from "../src/renderer/matrix/verification";

const roomId = "!contact";
const owner = "@owner:example.org";
const peer = "@peer:other.example";

function fixture(getUserVerificationStatus = async (_mxid: string) => ({ isCrossSigningVerified: () => false })) {
  const events = new EventEmitter();
  const client = Object.assign(events, {
    getUserId: () => owner,
    getCrypto: () => ({ getUserVerificationStatus }),
  });
  return { events, verification: new MatrixVerification(client as unknown as MatrixClient, id => id === roomId ? peer : undefined, () => {}) };
}

function request(numbers: [number, number, number]) {
  const sas = { decimal: numbers };
  const confirm = vi.fn(async () => {});
  const verifier = Object.assign(new EventEmitter(), {
    verify: async () => {},
    getShowSasCallbacks: () => ({ sas, confirm, mismatch: () => {} }),
  });
  return Object.assign(new EventEmitter(), {
    roomId, otherUserId: peer, isSelfVerification: false, initiatedByMe: false,
    phase: VerificationPhase.Started, pending: true, verifier, sas, confirm,
  });
}

describe("federated contact verification", () => {
  it("bootstraps a new identity without an existing contact and coalesces concurrent setup", async () => {
    const master = "first-master";
    const keys = { master_keys: { [owner]: { keys: { [`ed25519:${master}`]: master } } } };
    const authedRequest = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(keys);
    const bootstrapCrossSigning = vi.fn(async () => {});
    const client = Object.assign(new EventEmitter(), {
      getSafeUserId: () => owner,
      getCrypto: () => ({
        isCrossSigningReady: async () => false,
        bootstrapCrossSigning,
        getCrossSigningKeyId: async () => master,
      }),
      http: { authedRequest },
    }) as unknown as MatrixClient;
    const verification = new MatrixVerification(client, () => undefined, () => {});
    await Promise.all([verification.bootstrap(), verification.bootstrap()]);
    expect(bootstrapCrossSigning).toHaveBeenCalledOnce();
    expect(authedRequest).toHaveBeenCalledTimes(2);
  });

  it("leaves an existing identity untouched when this device needs to recover it", async () => {
    const bootstrapCrossSigning = vi.fn(async () => {});
    const client = Object.assign(new EventEmitter(), {
      getSafeUserId: () => owner,
      getCrypto: () => ({ isCrossSigningReady: async () => false, bootstrapCrossSigning }),
      http: { authedRequest: async () => ({ master_keys: { [owner]: {} } }) },
    }) as unknown as MatrixClient;
    const verification = new MatrixVerification(client, () => undefined, () => {});
    await expect(verification.bootstrap()).rejects.toThrow("已有 Matrix 设备");
    expect(bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it("never confirms a replacement verifier or a new SAS from an old comparison", async () => {
    const { events, verification } = fixture();
    const original = request([1, 2, 3]);
    events.emit(CryptoEvent.VerificationRequestReceived, original);
    const displayed = verification.view(roomId, peer);
    if (displayed?.phase !== "compare") throw new Error("Expected the comparison to be displayed");
    const incoming = request([4, 5, 6]);
    events.emit(CryptoEvent.VerificationRequestReceived, incoming);
    expect(verification.view(roomId, peer)).toEqual(displayed);
    original.sas.decimal = [7, 8, 9];
    await expect(verification.reply(roomId, displayed.flowId, displayed.comparisonId, true)).rejects.toThrow("验证码已变化");
    expect(original.confirm).not.toHaveBeenCalled();
    expect(incoming.confirm).not.toHaveBeenCalled();
    const updated = verification.view(roomId, peer);
    if (updated?.phase !== "compare") throw new Error("Expected the changed comparison to be displayed");
    await verification.reply(roomId, updated.flowId, updated.comparisonId, true);
    expect(original.confirm).toHaveBeenCalledOnce();
  });

  it("invalidates a previously verified peer when own signing keys change", async () => {
    const verificationLookup = vi.fn(async (_mxid: string) => ({ isCrossSigningVerified: () => true }));
    const { events, verification } = fixture(verificationLookup);
    expect(verification.view(roomId, peer)).toBeUndefined();
    await Promise.resolve();
    expect(verification.view(roomId, peer)?.phase).toBe("verified");
    events.emit(CryptoEvent.KeysChanged);
    expect(verification.view(roomId, peer)).toBeUndefined();
    expect(verificationLookup).toHaveBeenCalledTimes(2);
  });
});
