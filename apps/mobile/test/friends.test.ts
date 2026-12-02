import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FriendsMobileClient } from "../src/lib/friends";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openAuthSessionAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: mocks.openAuthSessionAsync }));
vi.mock("expo-secure-store", () => ({ ...mocks, AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "device-only" }));
vi.mock("expo-crypto", () => ({
  getRandomBytesAsync: async (length: number) => new Uint8Array(randomBytes(length)),
  digestStringAsync: async (_algorithm: string, value: string) => createHash("sha256").update(value).digest("base64"),
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  CryptoEncoding: { BASE64: "base64" },
}));

const origin = "https://friends.example.test";
const state = "A".repeat(43);
const receipt = "B".repeat(43);
const sessionToken = "C".repeat(43);
const roster = {
  auth: { available: true, required: true, signedIn: true, providers: ["apple", "google"] },
  profile: { code: "AR-1234-1234-1234", name: "Mac account" },
  relationships: [{ state: "accepted", person: { name: "Friend", code: "AR-ABCD-ABCD-ABCD" }, direction: "incoming" }],
};

describe("iOS Friends session", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("EXPO_PUBLIC_AGENTROOM_FRIENDS_URL", origin);
  });

  it("redeems a matching native callback and stores the Friends session for restart", async () => {
    const url = origin + "/auth/friends/start/" + state;
    mocks.fetch.mockResolvedValueOnce(Response.json({ state, url }));
    mocks.fetch.mockResolvedValueOnce(Response.json({ ...roster, sessionToken }));
    mocks.openAuthSessionAsync.mockResolvedValueOnce({
      type: "success", url: `agentstudio://friends-auth?state=${state}&receipt=${receipt}`,
    });

    const mobile = new FriendsMobileClient();
    expect(await mobile.signIn("apple")).toEqual(roster);
    expect(mocks.openAuthSessionAsync).toHaveBeenCalledWith(url, "agentstudio://friends-auth");
    const [, start] = mocks.fetch.mock.calls[0]!;
    const [, finish] = mocks.fetch.mock.calls[1]!;
    const startBody = JSON.parse(start.body);
    const finishBody = JSON.parse(finish.body);
    expect(startBody).toMatchObject({ action: "auth-provider-start", provider: "apple", client: "ios" });
    expect(finishBody).toMatchObject({ action: "auth-provider-finish", receipt });
    expect(startBody.verifierHash).toBe(createHash("sha256").update(finishBody.verifier).digest("base64url"));
    expect(start.headers.Authorization).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    expect(start.headers.Authorization).toBe(finish.headers.Authorization);
    const [, saved] = mocks.setItemAsync.mock.calls[0]!;
    mocks.getItemAsync.mockResolvedValueOnce(saved);
    mocks.fetch.mockResolvedValueOnce(Response.json(roster));
    expect(await new FriendsMobileClient().restore()).toEqual(roster);
    expect(mocks.fetch.mock.calls[2]![1].headers.Authorization).toBe("Bearer " + sessionToken);
  });

  it("drops a callback for a different authorization request", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ state, url: origin + "/auth/friends/start/" + state }));
    mocks.openAuthSessionAsync.mockResolvedValueOnce({
      type: "success", url: `agentstudio://friends-auth?state=${"D".repeat(43)}&receipt=${receipt}`,
    });
    await expect(new FriendsMobileClient().signIn("google")).rejects.toThrow("登录验证未完成");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.setItemAsync).not.toHaveBeenCalled();
  });

  it("clears a saved credential from a different Friends service before fetching", async () => {
    mocks.getItemAsync.mockResolvedValueOnce(JSON.stringify({ origin: "https://other.example.test", token: sessionToken }));
    mocks.fetch.mockResolvedValueOnce(Response.json({ auth: { signedIn: false }, profile: null, relationships: [] }));
    await new FriendsMobileClient().restore();
    expect(mocks.deleteItemAsync).toHaveBeenCalledOnce();
    const [url, init] = mocks.fetch.mock.calls[0]!;
    expect(url).toBe(origin + "/api/friends");
    expect(init.headers.Authorization).not.toBe("Bearer " + sessionToken);
  });
});
