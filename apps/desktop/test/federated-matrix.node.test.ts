import assert from "node:assert/strict";
import { test, vi } from "vitest";
import {
  canSendMatrixText, contactAccepted, matchesPriorContactInvite, MATRIX_CONTACT_AGENT_PREVIEW, organizeMatrixContactRooms,
  readContactAgentPreview, readMatrixCommand, readMatrixHome,
} from "../src/shared/federated-matrix";
import { isFriendshipAgentEnvelope, readAgentDeviceEnvelope, wireAgentDirectory, wireFriendAgentDirectory } from "../src/shared/matrix-agent-device";
import { readEnabledGroupAgent } from "../src/shared/matrix-agent-authority";
import { mayCancelMatrixApproval, type MatrixRoomSummary } from "../../personal/src/matrix-contract";
import { chatWebLink } from "../../personal/src/chat-web-link";
import { beginMatrixSend, matrixAgentMentionAt, updateMatrixDraft } from "../../personal/src/matrix-draft";

const alice = "@alice:a.example";
const bob = "@bob:b.example";
const carol = "@carol:b.example";
const roomId = "!contact";

test("the chat opens only standalone web links without credentials or control characters", () => {
  assert.equal(chatWebLink(" https://example.org:8443/report?q=2026#chart ")?.href,
    "https://example.org:8443/report?q=2026#chart");
  assert.equal(chatWebLink("http://example.org")?.href, "http://example.org/");
  for (const text of ["look https://example.org", "https://example.org\nhttps://other.test",
    "https://trusted.test@other.test", "https://example.org/\u202Etxt", "https://example.org/\\path",
    "file:///etc/hosts", "javascript:alert(1)"]) assert.equal(chatWebLink(text), undefined, text);
});

test("Agent mentions accept multi-word queries and identify only the active token", () => {
  const draft = "试试＠Travel Research 这位助手";
  assert.deepEqual(matrixAgentMentionAt(draft, "试试＠Travel Research".length), {
    query: "Travel Research", start: "试试".length, end: "试试＠Travel Research".length,
  });
  assert.deepEqual(matrixAgentMentionAt("@", 1), { query: "", start: 0, end: 1 });
  assert.equal(matrixAgentMentionAt("alice@example.org", 17), undefined);
  assert.deepEqual(matrixAgentMentionAt("@Travel ", 8), { query: "Travel ", start: 0, end: 8 });
  assert.equal(matrixAgentMentionAt("@Travel\n", 8), undefined);
  assert.equal(matrixAgentMentionAt("@Travel\nResearch", 16), undefined);
  assert.equal(matrixAgentMentionAt("@Travel", 4), undefined);
});

test("retrying a card send after reload preserves a separate selection of the same Agent", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  try {
    const key = "card-draft-retry";
    const card = { name: "Travel Researcher" };
    updateMatrixDraft(key, { text: "First caption", agentCard: card, cardContactId: "travel", cardSelectionId: crypto.randomUUID() });
    const original = beginMatrixSend(key, "DEVICE");
    assert.ok(original);
    updateMatrixDraft(key, { agentCard: undefined, cardContactId: undefined, cardSelectionId: undefined });
    updateMatrixDraft(key, { text: "Second caption", agentCard: card, cardContactId: "travel", cardSelectionId: crypto.randomUUID() });
    vi.resetModules();
    const reopened = await import("../../personal/src/matrix-draft");
    const retry = reopened.beginMatrixSend(key, "DEVICE");
    assert.ok(retry);
    assert.equal(retry.transactionId, original.transactionId);
    reopened.finishMatrixSend(key, retry);
    const next = reopened.beginMatrixSend(key, "DEVICE");
    assert.equal(next?.text, "Second caption");
    assert.deepEqual(next?.agentCard, card);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a definite Agent rejection preserves both the original attempt and any newer draft", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  try {
    const key = "rejected-agent-draft";
    updateMatrixDraft(key, { text: "Original question", agentId: "agent_codex", includeHistory: true });
    const first = beginMatrixSend(key, "DEVICE");
    assert.ok(first);
    updateMatrixDraft(key, { text: "Edited question", agentId: undefined });
    vi.resetModules();
    const reopened = await import("../../personal/src/matrix-draft");
    assert.deepEqual(reopened.beginMatrixSend(key, "DEVICE"), first);
    assert.equal(reopened.rejectMatrixSend(key, first), true);
    assert.deepEqual(reopened.beginMatrixSend(key, "DEVICE"), first);
    assert.equal(reopened.discardMatrixAttempt(key), true);
    const next = reopened.beginMatrixSend(key, "DEVICE");
    assert.ok(next);
    assert.notEqual(next.transactionId, first.transactionId);
    assert.equal(next.text, "Edited question");
    assert.equal(next.agentId, undefined);
    assert.equal(next.includeHistory, false);
    assert.equal(reopened.rejectMatrixSend(key, first), true);
    assert.deepEqual(reopened.beginMatrixSend(key, "DEVICE"), next);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("simultaneous Matrix invitations converge on the same contact while both rooms remain available", () => {
  const base = { title: "Friend", kind: "contact", membership: "join", encrypted: true, accepted: true, peerMxid: bob } as const;
  const first: MatrixRoomSummary = { ...base, id: "!a:alpha", updatedAt: 2 };
  const other: MatrixRoomSummary = { ...base, id: "!z:beta", updatedAt: 4 };
  const group: MatrixRoomSummary = { ...base, kind: "group", id: "!group:beta", updatedAt: 3 };
  for (const peers of [[other, first, group], [first, other, group].map(room => ({ ...room, peerMxid: alice, updatedAt: 10 - room.updatedAt }))]) {
    const rooms = organizeMatrixContactRooms(peers);
    assert.deepEqual(rooms.map(room => room.id), peers.map(room => room.id));
    assert.equal(rooms.find(room => room.id === other.id)?.primaryContactRoomId, first.id);
    assert.equal(rooms.find(room => room.id === first.id)?.primaryContactRoomId, undefined);
    assert.equal(rooms.find(room => room.id === group.id)?.primaryContactRoomId, undefined);
  }
  const pending = { ...first, membership: "invite", accepted: false } as const;
  assert.deepEqual(organizeMatrixContactRooms([pending]), [pending]);
  assert.equal(organizeMatrixContactRooms([pending, other])[0]?.primaryContactRoomId, other.id);
});

test("the Matrix bridge accepts only configured homeserver origins and fixed commands", () => {
  assert.equal(readMatrixHome(" https://a.example/ "), "https://a.example");
  assert.equal(readMatrixHome("http://127.0.0.1:18008"), "http://127.0.0.1:18008");
  for (const url of ["http://a.example", "https://a.example@b.example", "https://a.example/?x=1", "file:///tmp"]) {
    assert.throws(() => readMatrixHome(url));
  }
  assert.deepEqual(readMatrixCommand({ action: "friend-request", mxid: bob }), { action: "friend-request", mxid: bob });
  assert.deepEqual(readMatrixCommand({ action: "friend-preview", mxid: bob }), { action: "friend-preview", mxid: bob });
  assert.throws(() => readMatrixCommand({ action: "friend-preview", mxid: bob, homeserver: "https://example.org" }));
  assert.throws(() => readMatrixCommand({ action: "friend-request", mxid: bob, url: "https://example.org" }));
  assert.throws(() => readMatrixCommand({ action: "send", roomId: "../../account", text: "hi", transactionId: "once" }));
  assert.throws(() => readMatrixCommand({ action: "send", roomId, text: "hi", transactionId: "bad/path" }));
  assert.throws(() => readMatrixCommand({ action: "group-create", title: "Test", members: [bob, bob] }));
  assert.throws(() => readMatrixCommand({ action: "agent-authority" }));
  assert.throws(() => readMatrixCommand({ action: "agent-device-send", roomId }));
  assert.throws(() => readMatrixCommand({ action: "agent-decide", roomId, requestKey: "request", version: 1, decision: "once", owner: alice }));
  assert.deepEqual(readMatrixCommand({ action: "register", homeserver: "https://b.example/", username: "bob", password: "fixture" }),
    { action: "register", homeserver: "https://b.example", username: "bob", password: "fixture" });
  assert.throws(() => readMatrixCommand({ action: "register", homeserver: "https://b.example", username: bob, password: "fixture" }));
});

test("Matrix profile names and private contact remarks use separate, bounded actions", () => {
  assert.deepEqual(readMatrixCommand({ action: "profile-name-set", name: " 小林 " }), { action: "profile-name-set", name: "小林" });
  assert.deepEqual(readMatrixCommand({ action: "profile-name-set", name: "名".repeat(80) }), { action: "profile-name-set", name: "名".repeat(80) });
  assert.throws(() => readMatrixCommand({ action: "profile-name-set", name: "a".repeat(81) }));
  assert.deepEqual(readMatrixCommand({ action: "contact-alias-set", roomId, name: "" }), { action: "contact-alias-set", roomId, name: "" });
  assert.throws(() => readMatrixCommand({ action: "profile-name-set", name: "one\ntwo" }));
  assert.throws(() => readMatrixCommand({ action: "contact-alias-set", roomId, name: "小林", mxid: bob }));
});

test("the reaction command only accepts a room, a confirmed target and a supported emoji or removal", () => {
  const command = { action: "react", roomId, eventId: "$signed-id:alpha.example", emoji: "❤️" };
  assert.deepEqual(readMatrixCommand(command), command);
  assert.deepEqual(readMatrixCommand({ ...command, emoji: null }), { ...command, emoji: null });
  for (const invalid of [{ eventId: "~local-id" }, { eventId: "$bad/path" }, { emoji: "plain text" },
    { emoji: undefined }, { redactEventId: "$other-reaction" }, { sender: bob }]) {
    assert.throws(() => readMatrixCommand({ ...command, ...invalid }));
  }
});

test("a friend card accepts an optional caption and cannot carry invocation settings", () => {
  const command = { action: "send", roomId, text: "", transactionId: "one-card", agentCard: { name: "Research" } };
  assert.deepEqual(readMatrixCommand(command), command);
  assert.throws(() => readMatrixCommand({ ...command, agentCard: undefined }));
  assert.throws(() => readMatrixCommand({ ...command, agentCard: { name: "Research", instructions: "private" } }));
  assert.throws(() => readMatrixCommand({ ...command, agentCard: { name: "Research", publicationId: "https://example.org" } }));
  assert.throws(() => readMatrixCommand({ ...command, text: "字".repeat(10922) }));
});

test("contact cards accept an exact Matrix account and reject extra identity metadata", () => {
  const send = { action: "send", roomId, text: "", transactionId: "send-contact",
    contactCard: { name: "Carol", mxid: carol } };
  assert.deepEqual(readMatrixCommand(send), send);
  const codeCard = { ...send, contactCard: { name: "Carol", friendCode: "AR-1234-5678-9ABC" } };
  assert.deepEqual(readMatrixCommand(codeCard), codeCard);
  assert.throws(() => readMatrixCommand({ ...codeCard, contactCard: { ...codeCard.contactCard, mxid: carol } }), /联系人名片/);
  assert.throws(() => readMatrixCommand({ ...send, contactCard: { ...send.contactCard, email: "hidden@example.org" } }), /联系人名片/);
  assert.throws(() => readMatrixCommand({ ...send, agentCard: { name: "Agent" } }), /Agent 名片/);
});

test("pre-verification Agent sharing can advertise selected names without granting files or tools", () => {
  const entry = { agentId: "agent_codex", name: "谜题馆长", visibilityVersion: 2 };
  const command = { action: "contact-preview-share", roomId, entries: [entry] };
  assert.deepEqual(readMatrixCommand(command), command);
  assert.throws(() => readMatrixCommand({ ...command, entries: [entry, entry] }));
  assert.throws(() => readMatrixCommand({ ...command, entries: [{ ...entry, identityFiles: [{ path: "IDENTITY.md", revision: 1 }] }] }));
  assert.throws(() => readMatrixCommand({ ...command, entries: [{ ...entry, name: "bad\nname" }] }));
  const relation = { rel_type: MATRIX_CONTACT_AGENT_PREVIEW, event_id: "$current-receipt" };
  const content = { version: 1, names: ["谜题馆长", "谜题馆长"], addressedTo: bob, receiptId: "$current-receipt", "m.relates_to": relation };
  assert.deepEqual(readContactAgentPreview(content, "$current-receipt", bob), ["谜题馆长"]);
  assert.deepEqual(readContactAgentPreview({ ...content, names: [] }, "$current-receipt", bob), []);
  assert.equal(readContactAgentPreview(content, "$current-receipt", alice), undefined);
  assert.equal(readContactAgentPreview({ ...content, "m.relates_to": { ...relation, event_id: "$new-receipt" } }, "$new-receipt", bob), undefined);
  assert.equal(readContactAgentPreview({ ...content, names: ["hello\nworld"] }, "$current-receipt", bob), undefined);
});

test("Agent device packets bind the room and request and forbid bodies on control receipts", () => {
  const now = 1_800_000_200_000;
  const base = { version: 1, kind: "call", transactionId: "transaction-ID-012345", addressedTo: bob, createdAt: now,
    roomId, channelGeneration: "$accept-confirmed", membershipGeneration: "a".repeat(64) };
  const call = { ...base, requestId: "request-ID-0123456789", publicationId: "published-agent", purpose: "First line\nsecond line" };
  assert.deepEqual(readAgentDeviceEnvelope(call, now), call);
  const group = { roomId: "!group:beta.test", ownerJoinEventId: "$owner-join", requesterJoinEventId: "$requester-join", enableEventId: "$enabled" };
  const groupCall = { ...call, kind: "group-call", group };
  assert.deepEqual(readAgentDeviceEnvelope(groupCall, now), groupCall);
  assert.equal(readAgentDeviceEnvelope({ ...call, group }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...groupCall, group: { ...group, roomId } }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...groupCall, group: { ...group, requesterJoinEventId: "profile" } }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...call, channelGeneration: "no-membership-proof" }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...call, createdAt: now - 90_000_000 }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...base, kind: "receipt", event: { version: 1, requestId: call.requestId, publicationId: call.publicationId,
    requestVersion: 2, state: "denied", result: "Sensitive output" } }, now), undefined);
  const receipt = { ...base, kind: "receipt", event: { version: 1, requestId: call.requestId, publicationId: call.publicationId,
    requestVersion: 4, state: "revoked", reason: "scope-changed" } };
  assert.deepEqual(readAgentDeviceEnvelope(receipt, now), receipt);
  assert.equal(readAgentDeviceEnvelope({ ...receipt, event: { ...receipt.event, state: "pending" } }, now), undefined);
});

test("local approval accepts exact workspace references and rejects payload overrides", () => {
  const approval = { action: "agent-decide", roomId, requestKey: "request", version: 1, decision: "week" };
  const file = { path: "docs/brief.md", revision: 1 };
  const command = { ...approval, workspaceFiles: [file] };
  assert.deepEqual(readMatrixCommand(command), command);
  assert.throws(() => readMatrixCommand({ ...command, decision: "deny" }));
  assert.throws(() => readMatrixCommand({ ...command, workspaceFiles: [file, { ...file, revision: 2 }] }));
  assert.throws(() => readMatrixCommand({ ...command, workspaceFiles: [{ ...file, text: "injected-in-approval" }] }));
});

test("ordinary Matrix join and wrong-origin events never activate an AgentRoom contact", () => {
  const membership = { initiatorJoin: "$alice", recipientJoin: "$bob", invitation: "$invite" };
  const room = { roomId, initiator: alice, recipient: bob, joined: [alice, bob], membership };
  const ack = { roomId, sender: bob, initiator: alice, recipient: bob, encrypted: true, membership };
  assert.equal(contactAccepted(room, undefined), false);
  assert.equal(contactAccepted(room, { ...ack, encrypted: false }), false);
  assert.equal(contactAccepted(room, { ...ack, sender: alice }), false);
  assert.equal(contactAccepted(room, { ...ack, roomId: "!another" }), false);
  assert.equal(contactAccepted({ ...room, joined: [alice, bob, carol] }, ack), false);
  assert.equal(contactAccepted({ ...room, joined: [alice] }, ack), false);
  assert.equal(contactAccepted({ ...room, membership: { ...membership, recipientJoin: "$bob-rejoined" } }, ack), false);
  assert.equal(contactAccepted({ ...room, membership: { ...membership, invitation: "$another-invite" } }, ack), false);
  assert.equal(contactAccepted(room, ack), true);
});

test("a group Agent enable event binds the host account, source device and state key", () => {
  const content = { version: 1, enabled: true, agentId: "agent_codex", sourceDeviceId: "BOB-DEVICE" };
  const event = { id: "$enabled", sender: bob, stateKey: JSON.stringify([bob, content.agentId]), content };
  assert.deepEqual(readEnabledGroupAgent(event), { ownerMxid: bob, eventId: "$enabled", agentId: content.agentId, sourceDeviceId: "BOB-DEVICE" });
  assert.equal(readEnabledGroupAgent({ ...event, sender: carol }), undefined);
  assert.equal(readEnabledGroupAgent({ ...event, content: { ...content, enabled: false } }), undefined);
  assert.equal(readEnabledGroupAgent({ ...event, content: { ...content, purpose: "private" } }), undefined);
});

test("identity messages bind the proposed version and carry body-free decision receipts", () => {
  const now = 1_800_000_200_000;
  const base = { version: 1, transactionId: "transaction-ID-012345", addressedTo: bob, createdAt: now,
    roomId, channelGeneration: "$accept-confirmed", membershipGeneration: "a".repeat(64) };
  const proposal = { id: "request-ID-0123456789", publicationId: "published-agent", path: "IDENTITY.md", shareId: "identity-share-1234", expectedRevision: 2, text: " First line\n" };
  assert.deepEqual(readAgentDeviceEnvelope({ ...base, kind: "identity-proposal", proposal }, now), { ...base, kind: "identity-proposal", proposal });
  assert.equal(readAgentDeviceEnvelope({ ...base, kind: "identity-proposal", proposal: { ...proposal, path: "MEMORY.md" } }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...base, kind: "identity-proposal", proposal: { ...proposal, text: "你".repeat(700) } }, now), undefined);
  const event = { kind: "identity", version: 1, requestId: proposal.id, publicationId: proposal.publicationId, requestVersion: 2, state: "approved" };
  assert.deepEqual(readAgentDeviceEnvelope({ ...base, kind: "identity-receipt", event }, now), { ...base, kind: "identity-receipt", event });
  assert.equal(readAgentDeviceEnvelope({ ...base, kind: "identity-receipt", event: { ...event, text: "private" } }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...base, kind: "identity-receipt", event: { ...event, requestVersion: 1 } }, now), undefined);
});

test("friend roster packets expose bounded status without call or workspace fields", () => {
  const now = 1_800_000_200_000;
  const agent = { id: "a".repeat(32), name: "Offline Researcher", status: "offline", avatar: null };
  const frame = { version: 1, transactionId: "transaction-ID-012345", addressedTo: bob, createdAt: now,
    roomId, channelGeneration: "$accept-confirmed", membershipGeneration: "a".repeat(64), kind: "profile-roster",
    profileEpoch: "valid-profile-epoch", profileRevision: 1, agents: [agent] };
  assert.deepEqual(readAgentDeviceEnvelope(frame, now), frame);
  assert.equal(readAgentDeviceEnvelope({ ...frame, agents: [agent, agent] }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...frame, agents: [{ ...agent, publicationId: "unapproved" }] }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...frame, agents: [{ ...agent, status: "invented" }] }, now), undefined);
});

test("identity snapshots leave the version-one card directory readable to older devices", () => {
  const now = 1_800_000_200_000;
  const card = { agentId: "agent", name: "Agent", avatar: null, capability: "conversation" as const, availability: "ready" as const,
    publicationId: "published-agent", publicationVersion: 1, skills: [] };
  const file = { path: "IDENTITY.md" as const, revision: 1, shareId: "identity-share-1234", text: "Shared name" };
  const directory = { version: 1 as const, revision: 9, cards: [{ ...card, identityFiles: [file] }] };
  const wire = wireAgentDirectory(directory);
  assert.deepEqual(wire.directory, { ...directory, cards: [card] });
  assert.deepEqual(wire.identityFiles, [[file]]);
  const frame = { version: 1, transactionId: "transaction-ID-012345", addressedTo: bob, createdAt: now,
    roomId, channelGeneration: "$accept-confirmed", membershipGeneration: "a".repeat(64), kind: "directory", ...wire };
  assert.deepEqual(readAgentDeviceEnvelope(frame, now), frame);
  assert.equal(readAgentDeviceEnvelope({ ...frame, identityFiles: { path: file.path } }, now), undefined);
  const withTemplate = wireAgentDirectory({ ...directory, cards: [{ ...directory.cards[0]!, allowTemplateImport: true }] });
  assert.deepEqual(withTemplate.directory, wire.directory);
  assert.deepEqual(withTemplate.templateImports, [true]);
  assert.deepEqual(readAgentDeviceEnvelope({ ...frame, ...withTemplate }, now), { ...frame, ...withTemplate });
  assert.equal(readAgentDeviceEnvelope({ ...frame, templateImports: ["true"] }, now), undefined);
  const baseDirectory = wireFriendAgentDirectory({ ...directory, cards: [{ ...directory.cards[0]!, skills: ["Workspace skill"], allowTemplateImport: true }] });
  const { identityFiles: _oldFiles, ...header } = frame;
  const baseFrame = { ...header, ...baseDirectory };
  const accepted = readAgentDeviceEnvelope(baseFrame, now)!;
  assert.equal(accepted.kind, "friend-directory");
  assert.equal(isFriendshipAgentEnvelope(accepted), true);
  assert.equal(isFriendshipAgentEnvelope(readAgentDeviceEnvelope(frame, now)!), false);
  const richDirectory = { ...directory, cards: [{ ...card, skills: ["Advanced"] }] };
  assert.equal(readAgentDeviceEnvelope({ ...baseFrame, directory: richDirectory }, now), undefined);
  const skillsOnly = readAgentDeviceEnvelope({ ...header, directory: richDirectory }, now)!;
  assert.equal(isFriendshipAgentEnvelope(skillsOnly), false);
});

test("template import accepts local runtime and version references without caller-supplied file contents", () => {
  const input = { requestId: "request-ID-0123456789", publicationId: "publication", targetKey: "a".repeat(64), templateKey: "b".repeat(64), name: "My Agent",
    localAgentId: "codex", files: [{ path: "SOUL.md", revision: 2, shareId: "identity-share-1234" }] };
  assert.deepEqual(readMatrixCommand({ action: "agent-template-import", roomId, input }), { action: "agent-template-import", roomId, input });
  assert.throws(() => readMatrixCommand({ action: "agent-template-import", roomId, input: { ...input, localAgentId: "remote" } }));
  assert.throws(() => readMatrixCommand({ action: "agent-template-import", roomId, input: { ...input, files: [{ ...input.files[0], text: "Injected" }] } }));
  assert.throws(() => readMatrixCommand({ action: "agent-template-import", roomId, input: { ...input, files: [...input.files, ...input.files] } }));
});

test("friend acceptance carries local selections without accepting a claimed inviter or sharing receipt", () => {
  const agentSelections = [{ agentId: "agent_codex", skillIds: [], visibilityVersion: 2 }];
  assert.deepEqual(readMatrixCommand({ action: "accept", roomId, agentSelections }), { action: "accept", roomId, agentSelections });
  assert.deepEqual(readMatrixCommand({ action: "accept", roomId, agentSelections: [] }), { action: "accept", roomId, agentSelections: [] });
  assert.throws(() => readMatrixCommand({ action: "accept", roomId, agentSelections: [{ agentId: "agent_codex", skillIds: [] }] }));
  assert.throws(() => readMatrixCommand({ action: "accept", roomId, agentSelections, peerMxid: bob }));
  assert.throws(() => readMatrixCommand({ action: "accept", roomId, agentSelections, receiptId: "$stolen" }));
});

test("the normal message action requires encryption and the existing join or contact state", () => {
  const group = { kind: "group" as const, encrypted: true, membership: "join" as const };
  assert.equal(canSendMatrixText(group), true);
  assert.equal(canSendMatrixText({ ...group, encrypted: false }), false);
  assert.equal(canSendMatrixText({ ...group, membership: "invite" }), false);
  assert.equal(canSendMatrixText({ ...group, kind: "contact", accepted: false }), false);
  assert.equal(canSendMatrixText({ ...group, kind: "contact", accepted: true }), true);
});

test("verification IPC binds the action to one room and accepts only a comparison choice", () => {
  assert.deepEqual(readMatrixCommand({ action: "verify-reply", roomId, flowId: "flow-1", comparisonId: "sas-1", matches: false }), {
    action: "verify-reply", roomId, flowId: "flow-1", comparisonId: "sas-1", matches: false,
  });
  assert.throws(() => readMatrixCommand({ action: "verify-reply", roomId, flowId: "flow-1", matches: true }));
  assert.throws(() => readMatrixCommand({ action: "verify-cancel", roomId }));
  assert.throws(() => readMatrixCommand({ action: "verify-reply", roomId, matches: "true" }));
  assert.throws(() => readMatrixCommand({ action: "verify-start", roomId, peer: bob }));
  assert.throws(() => readMatrixCommand({ action: "verify-start", roomId: "https://a.example" }));
});


test("explicit own Agent asks accept only the selected local id and message fields", () => {
  const command = {action: "own-agent-ask", roomId: "!room:test", agentId: "agent_codex", text: "question", transactionId: "selected-agent-request-1"};
  assert.deepEqual(readMatrixCommand(command), command);
  assert.throws(() => readMatrixCommand({...command, ownerMxid: "@other:test"}));
  assert.throws(() => readMatrixCommand({...command, text: "问".repeat(3000)}));
  assert.throws(() => readMatrixCommand({...command, transactionId: "short"}));
});

test("a stale approval cannot leave an accepted friendship or a joined group", () => {
  const group: MatrixRoomSummary = { id: "!approval:fixture.test", title: "Group", encrypted: true, membership: "invite", kind: "group", updatedAt: 1 };
  assert.equal(mayCancelMatrixApproval(group, "reject", "invite"), true);
  assert.equal(mayCancelMatrixApproval({ ...group, membership: "join" }, "reject", "invite"), false);
  const outgoing: MatrixRoomSummary = { ...group, membership: "join", kind: "contact", peerMembership: "invite" };
  assert.equal(mayCancelMatrixApproval(outgoing, "leave", "join"), true);
  assert.equal(mayCancelMatrixApproval({ ...outgoing, peerMembership: "join" }, "leave", "join"), false);
  assert.equal(mayCancelMatrixApproval({ ...outgoing, accepted: true }, "leave", "join"), false);
});


test("a hidden prior invite may be matched using the recipient join's exact preceding state", () => {
  const unsigned = { replaces_state: "$invite", prev_sender: alice, prev_content: { membership: "invite" } };
  assert.equal(matchesPriorContactInvite(unsigned, "$invite", alice), true);
  assert.equal(matchesPriorContactInvite(unsigned, "$other", alice), false);
  assert.equal(matchesPriorContactInvite({ ...unsigned, prev_sender: carol }, "$invite", alice), false);
  assert.equal(matchesPriorContactInvite({ ...unsigned, prev_sender: undefined }, "$invite", alice), false);
  assert.equal(matchesPriorContactInvite({ ...unsigned, prev_content: { membership: "leave" } }, "$invite", alice), false);
});

test("a caller project save accepts opaque conversation and result identifiers only", () => {
  const command = { action: "agent-project-save", roomId, requestId: "project-request-0001", targetKey: "a".repeat(64) };
  assert.deepEqual(readMatrixCommand(command), command);
  for (const field of [{ directory: "/tmp/injected" }, { text: "injected text" }, { owner: alice }, { groupRoomId: roomId }]) {
    assert.throws(() => readMatrixCommand({ ...command, ...field }));
  }
});

test("shared call is a separate direct frame and the activity bridge accepts only scoped identifiers", () => {
  const now = 1_800_000_200_000;
  const scope = { version: 1, transactionId: "transaction-ID-012345", addressedTo: bob, createdAt: now,
    roomId, channelGeneration: "$accepted", membershipGeneration: "a".repeat(64) };
  const call = { ...scope, kind: "shared-call", requestId: "request-ID-0123456789", publicationId: "published-agent", purpose: "Shared text" };
  assert.deepEqual(readAgentDeviceEnvelope(call, now), call);
  assert.equal(readAgentDeviceEnvelope({ ...call, group: {} }, now), undefined);
  assert.equal(readAgentDeviceEnvelope({ ...scope, kind: "directory", directory: { version: 1, revision: 1, cards: [] }, ownerReadable: true }, now)?.kind, "directory");
  const input = { action: "agent-call", roomId, requestId: call.requestId, publicationId: call.publicationId,
    purpose: call.purpose, targetKey: "b".repeat(64), ownerReadable: true };
  assert.deepEqual(readMatrixCommand(input), input);
  assert.throws(() => readMatrixCommand({ ...input, groupRoomId: "!group:example.test" }));
  assert.throws(() => readMatrixCommand({ ...input, ownerReadable: false }));
  const cursor = { action: "owner-agent-activity", conversationId: "c".repeat(64), beforeId: "d".repeat(64) };
  assert.deepEqual(readMatrixCommand(cursor), cursor);
  assert.throws(() => readMatrixCommand({ action: cursor.action, beforeId: cursor.beforeId }));
  const share = { action: "agent-share-one", roomId, agentId: "agent_codex", expectedVersion: 12, enabled: true };
  assert.deepEqual(readMatrixCommand(share), share);
  assert.throws(() => readMatrixCommand({ ...share, peerMxid: bob }));
});
