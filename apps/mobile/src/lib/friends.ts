import { fetch } from "expo/fetch";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { openAuthSessionAsync } from "expo-web-browser";

export type ProviderProof = { providerReceipt: string; providerVerifier: string };
export type FriendsProvider = "apple" | "google";
type Person = { name: string; code: string };
export type MobileFriendsState = {
  auth?: { available: boolean; required: boolean; signedIn: boolean; providers?: FriendsProvider[] };
  profile: Person | null;
  relationships: { person: Person; state: string; direction: "incoming" | "outgoing" }[];
};
type SignInResult = MobileFriendsState & { sessionToken: string };
type Session = { origin: string; token: string };
const sessionKey = "agentroom.friends.session";
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const callbackURL = "agentstudio://friends-auth";
const defaultOrigin = "https://agentroom-friends.roamorrow.com";

function configuredOrigin() {
  const value = process.env.EXPO_PUBLIC_AGENTROOM_FRIENDS_URL?.trim();
  if (!value) return defaultOrigin;
  const match = /^(https:\/\/[^\s/?#@]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)\/?$/.exec(value);
  if (!match) return null;
  try { return new URL(value).origin; } catch { return null; }
}

const urlSafe = (value: string) => value.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
async function randomToken() {
  const bytes = await Crypto.getRandomBytesAsync(32);
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    result += alphabet[a >> 2]! + alphabet[((a & 3) << 4) | (b >> 4)]!;
    if (i + 1 < bytes.length) result += alphabet[((b & 15) << 2) | (c >> 6)]!;
    if (i + 2 < bytes.length) result += alphabet[c & 63]!;
  }
  return result;
}

export class FriendsMobileClient {
  private readonly origin = configuredOrigin();
  private device?: Promise<string>;
  private session?: string;

  private async request<T>(action?: string, fields?: Record<string, unknown>): Promise<T> {
    if (!this.origin) throw new Error("好友服务地址无效，请检查 App 配置。");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const credential = this.session ?? await (this.device ??= randomToken());
      const response = await fetch(this.origin + "/api/friends", {
        method: action ? "POST" : "GET",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
        headers: { Authorization: `Bearer ${credential}`, ...(action && { "Content-Type": "application/json" }) },
        ...(action && { body: JSON.stringify({ action, ...fields }) }),
      }).catch(() => { throw new Error("暂时无法连接好友服务，请重试。"); });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) {
        throw new Error(result?.error?.message || "好友服务暂时不可用，请重试。");
      }
      return result as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  async restore() {
    const saved = await SecureStore.getItemAsync(sessionKey);
    if (saved) {
      let value: Session | undefined;
      try { value = JSON.parse(saved); } catch { /* Clear an unreadable session. */ }
      if (value?.origin === this.origin && tokenPattern.test(value.token)) this.session = value.token;
      else await SecureStore.deleteItemAsync(sessionKey);
    }
    return this.refresh();
  }

  async refresh() {
    const state = await this.request<MobileFriendsState>();
    if (this.session && !state.auth?.signedIn) {
      await SecureStore.deleteItemAsync(sessionKey);
      this.session = undefined;
      this.device = undefined;
    }
    return state;
  }

  startEmail(email: string) {
    return this.request<{ challengeId: string }>("auth-start", { email });
  }

  async verifyEmail(challengeId: string, code: string, providerProof?: ProviderProof) {
    return this.save(await this.request<SignInResult>("auth-verify", { challengeId, code, ...providerProof }));
  }

  async signIn(provider: FriendsProvider) {
    const verifier = await randomToken();
    const verifierHash = urlSafe(await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier,
      { encoding: Crypto.CryptoEncoding.BASE64 }));
    const { state, url } = await this.request<{ state: string; url: string }>("auth-provider-start", { provider, client: "ios", verifierHash });
    if (!tokenPattern.test(state) || url !== `${this.origin}/auth/friends/start/${state}` || !url.startsWith("https:")) {
      throw new Error("无法打开 AgentRoom 登录页面。");
    }
    const result = await openAuthSessionAsync(url, callbackURL);
    if (result.type !== "success") return null;
    if (!result.url.startsWith(callbackURL + "?")) throw new Error("登录验证未完成，请重试。");
    const params = new URLSearchParams(result.url.slice(callbackURL.length + 1));
    if (params.get("state") !== state) throw new Error("登录验证未完成，请重试。");
    const status = params.get("status");
    if (status === "cancelled") return null;
    const receipt = params.get("receipt");
    if (status === "email-required") {
      return receipt && tokenPattern.test(receipt) ? { providerReceipt: receipt, providerVerifier: verifier } : status;
    }
    if (!receipt || !tokenPattern.test(receipt) || status) throw new Error("登录验证未完成，请重试。");
    return this.save(await this.request<SignInResult>("auth-provider-finish", { receipt, verifier }));
  }

  async logout() {
    const state = await this.request<MobileFriendsState>("auth-logout");
    await SecureStore.deleteItemAsync(sessionKey);
    this.session = undefined;
    this.device = undefined;
    return state;
  }

  private async save({ sessionToken, ...state }: SignInResult) {
    if (!this.origin || !state.auth?.signedIn || !state.profile || !tokenPattern.test(sessionToken)) {
      throw new Error("未收到有效的登录会话，请重试。");
    }
    await SecureStore.setItemAsync(sessionKey, JSON.stringify({ origin: this.origin, token: sessionToken }), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
    this.session = sessionToken;
    return state;
  }
}
