const operationID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type AuthEvent = { phase: "changing" | "settled"; id: string };
type LegacyAuthEvent = "changing" | "changed";

function documentChannel(name: string) {
  let channel: BroadcastChannel | undefined;
  return () => {
    try { return channel ??= new BroadcastChannel(name); }
    catch { return undefined; }
  };
}

// Sending and listening use the same object, so an auth form never handles its own message.
const transitionChannel = documentChannel("agentroom-friends-browser-auth-v2");
const legacyChannel = documentChannel("agentroom-friends-browser-auth-v1");

function post(channel: BroadcastChannel | undefined, message: LegacyAuthEvent | AuthEvent) {
  try { channel?.postMessage(message); }
  catch { /* The current browser session remains the authority. */ }
}

export function beginBrowserFriendsAuth() {
  const id = globalThis.crypto?.randomUUID?.();
  const legacy = legacyChannel();
  post(legacy, "changing");
  const channel = id && transitionChannel();
  if (channel) post(channel, { phase: "changing", id });
  return () => {
    if (channel) post(channel, { phase: "settled", id });
    post(legacy, "changed");
  };
}

export function subscribeBrowserFriendsAuth(receive: (event: AuthEvent) => void) {
  const channel = transitionChannel();
  if (!channel) return;
  const message = ({ data }: MessageEvent) => {
    if (!data || (data.phase !== "changing" && data.phase !== "settled") || typeof data.id !== "string" ||
        !operationID.test(data.id)) return;
    receive({ phase: data.phase, id: data.id });
  };
  channel.addEventListener("message", message);
  return () => channel.removeEventListener("message", message);
}

export function subscribeLegacyBrowserFriendsAuth(receive: (event: LegacyAuthEvent) => void) {
  const channel = legacyChannel();
  if (!channel) return;
  const message = ({ data }: MessageEvent) => { if (data === "changing" || data === "changed") receive(data); };
  channel.addEventListener("message", message);
  return () => channel.removeEventListener("message", message);
}
