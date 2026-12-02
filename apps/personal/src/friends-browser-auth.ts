const channelName = "agentroom-friends-browser-auth-v1";
const operationID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type AuthEvent = { phase: "changing" | "settled"; id: string };

function openChannel() {
  try { return new BroadcastChannel(channelName); }
  catch { return undefined; }
}

export function beginBrowserFriendsAuth() {
  const id = globalThis.crypto?.randomUUID?.();
  const channel = id && openChannel();
  if (!channel) return;
  const post = (phase: AuthEvent["phase"]) => {
    try { channel.postMessage({ phase, id }); }
    catch { /* Cross-tab signaling is advisory. */ }
  };
  post("changing");
  return () => {
    post("settled");
    channel.close();
  };
}

export function subscribeBrowserFriendsAuth(receive: (event: AuthEvent) => void) {
  const channel = openChannel();
  if (!channel) return;
  channel.onmessage = ({ data }) => {
    if (!data || (data.phase !== "changing" && data.phase !== "settled") || typeof data.id !== "string" ||
        !operationID.test(data.id)) return;
    receive({ phase: data.phase, id: data.id });
  };
  return () => channel.close();
}
