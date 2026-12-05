export const MATRIX_WELCOME_ACCOUNT_DATA = "com.agentstudio.welcome.attempt.v1";
export const welcomeContactCaption = "刚到「来都来了」，来打个招呼 👋";
export type OfficialWelcomeRoom = { roomId: string; via: string[] };

export function welcomeMembershipQuery(roomId: string) {
  const members = ["m.room.member"];
  const filter = JSON.stringify({ presence: { types: [] }, account_data: { types: [] },
    room: { rooms: [roomId], include_leave: true, timeline: { types: members, limit: 1 },
      state: { types: members, lazy_load_members: true }, account_data: { types: [] }, ephemeral: { types: [] } } });
  // Synapse caches initial sync by the raw filter string, including across a membership change.
  // Vary only JSON whitespace so each admission check asks for fresh server state.
  const padding = crypto.randomUUID().replaceAll("-", "").replace(/./g, digit => " ".repeat(parseInt(digit, 16)) + "\t");
  return { timeout: 0, filter: `{${padding}${filter.slice(1)}`, full_state: true };
}

export function readOfficialWelcomeRoom(id: string, servers: string): OfficialWelcomeRoom | undefined {
  const roomId = id.trim();
  const via = [...new Set(servers.split(",").map(server => server.trim()).filter(Boolean))];
  if (roomId.length > 255 || !/^![A-Za-z0-9._~-]+(?::[A-Za-z0-9.-]+(?::[0-9]+)?)?$/.test(roomId) ||
      !via.length || via.length > 3 || via.some(server => {
        if (!/^(?:[a-z\d.-]+|\[[a-f\d:]+\])(?::\d{1,5})?$/i.test(server)) return true;
        try { return !new URL(`https://${server}`).hostname; }
        catch { return true; }
      })) return;
  return { roomId, via };
}

export type WelcomeMembership = "none" | "join" | "invite" | "left";
interface WelcomeTransport {
  readMembership(): Promise<WelcomeMembership>;
  hasAttempted(): Promise<boolean>;
  markAttempted(): Promise<void>;
  join(): Promise<void>;
  waitForMember(): Promise<void>;
  assertCurrent(): void;
}

export async function enrollOfficialWelcome(transport: WelcomeTransport, retry = false) {
  let membership = await transport.readMembership();
  transport.assertCurrent();
  const attempted = await transport.hasAttempted();
  transport.assertCurrent();
  if (!attempted) await transport.markAttempted();
  if (membership === "left") return "left";
  if (membership !== "join") {
    if (attempted && !retry) return "retry";
    membership = await transport.readMembership();
    transport.assertCurrent();
    if (membership === "left") return "left";
    if (membership !== "join") await transport.join();
  }
  await transport.waitForMember();
  transport.assertCurrent();
  return "joined";
}
