import { EventType, MatrixEvent } from "matrix-js-sdk";
import { describe, expect, it, vi } from "vitest";
import { readMatrixCommand } from "../src/shared/federated-matrix";
import { enrollOfficialWelcome, readOfficialWelcomeRoom, welcomeContactCaption, type WelcomeMembership } from "../src/shared/official-welcome";
import { mergeWelcomeContacts, officialWelcomeCard } from "../src/renderer/matrix/welcome-contact";

const roomId = "!welcome:homeserver.example";
const mxid = "@amu:visitors.example";

function fixture(initialMembership: WelcomeMembership = "none", initialAttempt = false) {
  let membership = initialMembership, attempted = initialAttempt;
  return {
    readMembership: vi.fn(async () => membership),
    hasAttempted: vi.fn(async () => attempted),
    markAttempted: vi.fn(async () => { attempted = true; }),
    join: vi.fn(async () => { membership = "join"; }),
    waitForMember: vi.fn(async () => {}),
    assertCurrent: vi.fn(),
  };
}

function joinEvent(overrides: Partial<ConstructorParameters<typeof MatrixEvent>[0]> = {}) {
  return new MatrixEvent({
    event_id: "$welcome", room_id: roomId, sender: mxid, state_key: mxid, type: EventType.RoomMember,
    origin_server_ts: 1, content: { membership: "join", reason: welcomeContactCaption, displayname: "阿沐" }, ...overrides,
  });
}

describe("official Matrix welcome room", () => {
  it("uses a pinned room ID and federation hints owned by the desktop process", () => {
    expect(readOfficialWelcomeRoom(roomId, "homeserver.example, peer.example:8448")).toEqual({
      roomId, via: ["homeserver.example", "peer.example:8448"],
    });
    expect(readOfficialWelcomeRoom("#welcome:homeserver.example", "homeserver.example")).toBeUndefined();
    expect(readOfficialWelcomeRoom(roomId, "https://homeserver.example")).toBeUndefined();
    expect(() => readMatrixCommand({ action: "welcome-join", roomId })).toThrow();
    expect(readMatrixCommand({ action: "welcome-join", retry: true })).toEqual({ action: "welcome-join", retry: true });
  });

  it("records the attempt, waits for confirmed membership, and does not join again on another device", async () => {
    const transport = fixture();
    expect(await enrollOfficialWelcome(transport)).toBe("joined");
    expect(transport.markAttempted.mock.invocationCallOrder[0]).toBeLessThan(transport.join.mock.invocationCallOrder[0]!);
    expect(transport.join.mock.invocationCallOrder[0]).toBeLessThan(transport.waitForMember.mock.invocationCallOrder[0]!);
    expect(await enrollOfficialWelcome(transport)).toBe("joined");
    expect(transport.join).toHaveBeenCalledOnce();
  });

  it("does not automatically rejoin after leaving or forgetting a room", async () => {
    const left = fixture("left", true);
    expect(await enrollOfficialWelcome(left)).toBe("left");
    expect(await enrollOfficialWelcome(left, true)).toBe("left");
    expect(left.join).not.toHaveBeenCalled();
    const forgotten = fixture("none", true);
    expect(await enrollOfficialWelcome(forgotten)).toBe("retry");
    expect(forgotten.join).not.toHaveBeenCalled();
  });

  it("remembers a previously observed manual membership if the user later forgets the room", async () => {
    for (const initial of ["join", "left"] as const) {
      const transport = fixture(initial);
      expect(await enrollOfficialWelcome(transport)).toBe(initial === "join" ? "joined" : "left");
      expect(transport.markAttempted).toHaveBeenCalledOnce();
      transport.readMembership.mockResolvedValue("none");
      expect(await enrollOfficialWelcome(transport)).toBe("retry");
      expect(transport.join).not.toHaveBeenCalled();
    }
  });

  it("lets Roo retry a lost outcome without blindly resending on restart", async () => {
    const transport = fixture();
    transport.join.mockRejectedValueOnce(new Error("join outcome unknown"));
    await expect(enrollOfficialWelcome(transport)).rejects.toThrow("join outcome unknown");
    expect(await enrollOfficialWelcome(transport)).toBe("retry");
    expect(await enrollOfficialWelcome(transport, true)).toBe("joined");
    expect(transport.markAttempted).toHaveBeenCalledOnce();
  });

  it("does not send a join when membership changes to left during the operation", async () => {
    const transport = fixture();
    transport.readMembership.mockResolvedValueOnce("none").mockResolvedValueOnce("left");
    expect(await enrollOfficialWelcome(transport)).toBe("left");
    expect(transport.join).not.toHaveBeenCalled();
  });

  it("projects the federated member's authenticated name and full identity as their own card", () => {
    expect(officialWelcomeCard(joinEvent(), roomId)).toMatchObject({
      id: "$welcome", sender: mxid, welcomeContact: true, contactCard: { name: "阿沐", mxid },
    });
    expect(officialWelcomeCard(joinEvent({ state_key: "@someone:visitors.example" }), roomId)).toBeUndefined();
    expect(officialWelcomeCard(joinEvent({ room_id: "!other:homeserver.example" }), roomId)).toBeUndefined();
    expect(officialWelcomeCard(joinEvent({ content: { membership: "join", displayname: "阿沐" } }), roomId)).toBeUndefined();
    expect(officialWelcomeCard(joinEvent({ unsigned: { prev_content: { membership: "join" } } }), roomId)).toBeUndefined();
    expect(officialWelcomeCard(joinEvent({ content: { membership: "join", reason: welcomeContactCaption } }), roomId)?.contactCard)
      .toEqual({ mxid, name: "amu" });
  });

  it("shows one welcome card when the same account joins from two devices", () => {
    const first = joinEvent(), duplicate = joinEvent({ event_id: "$duplicate" });
    const text = new MatrixEvent({ event_id: "$reply", type: EventType.RoomMessage });
    const message = { id: "$reply", sender: "@roo:homeserver.example", senderName: "Roo", sentAt: 2, text: "欢迎" };
    expect(mergeWelcomeContacts([first, duplicate, text], [message], roomId).map(item => item.id))
      .toEqual(["$welcome", "$reply"]);
  });
});
