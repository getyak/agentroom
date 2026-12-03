import { api } from "./api";
import type { FriendsProviderResult } from "./desktop-contract";
import { desktopBridge } from "./native";

export type FriendsProvider = "apple" | "google";
export const friendsProviderLabels = { apple: "通过 Apple 继续", google: "通过 Google 继续" };
export type ProviderProof = { receipt: string; verifier: string };

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function browserReturn(state: string, popup: Window, url: string, signal: AbortSignal) {
  return new Promise<FriendsProviderResult | null>(resolve => {
    const channel = new BroadcastChannel(`agentroom-friends-${state}`);
    const finish = (result: FriendsProviderResult | null) => {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      channel.close();
      popup.close();
      resolve(result);
    };
    const cancel = () => finish(null);
    const timeout = window.setTimeout(cancel, 10 * 60_000);
    signal.addEventListener("abort", cancel, { once: true });
    channel.onmessage = ({ data }) => { if (data?.state === state) finish(data); };
    try { popup.location.replace(url); } catch { finish(null); }
  });
}

export async function authenticateFriends(provider: FriendsProvider, signal: AbortSignal): Promise<(ProviderProof & { needsEmail: boolean; providerEmailCode: boolean }) | "email-required" | null> {
  const desktop = desktopBridge();
  const popup = desktop ? null : window.open("about:blank", "_blank", "popup,width=520,height=690");
  if (!desktop && !popup) throw new Error("请允许打开登录窗口后重试。");
  if (popup) popup.opener = null;
  try {
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const verifierHash = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const { state, url, providerEmailCode } = await api<{ state: string; url: string; providerEmailCode?: boolean }>("/friends", {
      action: "auth-provider-start", client: desktop ? "mac" : "web", provider, verifierHash,
    }, "POST", signal);
    if (signal.aborted) return null;
    const cancel = () => { void desktop?.cancelFriendsSignIn?.(state).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    let result;
    try {
      if (desktop) result = await desktop.openFriendsSignIn?.(state);
      else if (popup && tokenPattern.test(state) && url === `${location.origin}/auth/friends/start/${state}`) {
        result = await browserReturn(state, popup, url, signal);
      } else throw new Error("无法打开 AgentRoom 登录页面。");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (signal.aborted || !result || result.state !== state) return null;
    if ("receipt" in result && tokenPattern.test(result.receipt)) return {
      receipt: result.receipt, verifier, needsEmail: result.status === "email-required", providerEmailCode: providerEmailCode === true,
    };
    if ("status" in result && result.status === "email-required") return "email-required";
    if ("status" in result && result.status === "cancelled") return null;
    throw new Error("登录验证未完成，请重试。");
  } finally { popup?.close(); }
}
