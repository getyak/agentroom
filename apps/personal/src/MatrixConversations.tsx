import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import * as Popover from "@radix-ui/react-popover";
import { ArrowDown, ArrowLeft, ChevronRight, Copy, Ellipsis, LockKeyhole, MessageCircle, Reply, Sparkles, Users } from "lucide-react";
import { isMatrixInvitation, isMatrixOutgoingRequest, matrixAgentCardBody, matrixContactCardBody, matrixReactionEmoji, type MatrixCommand, type MatrixMessage, type MatrixReactionEmoji, type MatrixRoomSummary, type MatrixSnapshot } from "./matrix-contract";
import type { PersonalDesktopBridge } from "./desktop-contract";
import { MatrixAgents, MatrixFriendAgentProfile, MatrixGroupAgentPanel, type MatrixAgentTarget } from "./MatrixAgents";
import { Avatar } from "./ContactAvatar";
import { ChatBubble, CopyMessageButton } from "./ChatMessage";
import { ContactSummary, ConversationIdentity } from "./MessengerIdentity";
import { Modal } from "./ConversationPanels";
import { ChatWebLink } from "./ChatWebLink";
import { GroupInvitationMessage } from "./GroupInvitationMessage";
import { MatrixMediaMessage, type MatrixMediaDrafts } from "./MatrixMedia";
import { MatrixChatComposer, type MatrixMentionPerson } from "./MatrixChatComposer";
import { MatrixAgentCard, MatrixSharedContactCard } from "./MatrixAgentCard";
import { MessageReactionChips, MessageReactionPicker } from "./MessageReactions";
import { matrixDraftKey, updateMatrixDraft, useMatrixDraft } from "./matrix-draft";
import { FederatedAgentSelector } from "./FederatedAgentCards";
import { defaultFederatedAgentSelections, type FederatedAgentCandidate, type FederatedAgentConversation, type FederatedAgentSelection, type FederatedApproval } from "./federated-agent-contract";
import type { Contact } from "./types";
import "./friends.css";
import "./peer-message.css";
import "./matrix-chat.css";
import "./matrix-contact-card.css";
import { MatrixContactPreferences } from "./MatrixContactPreferences";

export type MatrixAction = (command: MatrixCommand) => Promise<MatrixSnapshot>;

export function useMatrix(bridge?: PersonalDesktopBridge) {
  const [snapshot, setSnapshot] = useState<MatrixSnapshot>();
  const latest = useRef<MatrixSnapshot | undefined>(undefined);
  const identityEpoch = useRef(0);
  const [agentInbox, setAgentInbox] = useState<{ mxid: string; rows: FederatedAgentConversation[] }>();
  const [agentApprovals, setAgentApprovals] = useState<{ mxid: string; rows: FederatedApproval[] }>();
  const [agentProfile, setAgentProfile] = useState<{ mxid: string; rows: NonNullable<MatrixSnapshot["profileAgents"]> }>();
  const publish = useCallback((next: MatrixSnapshot) => {
    latest.current = next;
    setSnapshot(next);
  }, []);
  const act = useCallback(async (command: MatrixCommand) => {
    if (!bridge?.matrix) throw new Error("此设备没有 Matrix 连接");
    const epoch = identityEpoch.current;
    const result = await bridge.matrix(command);
    if (epoch !== identityEpoch.current) throw new Error("Pile In 账号已变化，请重试");
    if (command.action === "media-preview" || command.action === "media-save" || command.action === "friend-preview" || result.ownAgentSendRejection) return result;
    publish(result);
    if (!result.account) setAgentApprovals(undefined);
    else if (result.agentApprovals) setAgentApprovals({ mxid: result.account.mxid, rows: result.agentApprovals });
    if (!result.account) setAgentInbox(undefined);
    else if (result.agentConversations) setAgentInbox({ mxid: result.account.mxid, rows: result.agentConversations });
    if (!result.account) setAgentProfile(undefined);
    else if (result.profileAgents) setAgentProfile({ mxid: result.account.mxid, rows: result.profileAgents });
    else if (command.action === "status" && result.state === "ready") setAgentProfile(undefined);
    return result;
  }, [bridge, publish]);
  const signedIn = Boolean(snapshot?.account);
  useEffect(() => {
    if (!bridge?.matrix) return;
    let inFlight = false;
    let queued = false;
    let disposed = false;
    const reconnecting: MatrixSnapshot = { state: "offline", rooms: [], notice: "正在重连 Matrix" };
    const forgetManaged = () => {
      identityEpoch.current++;
      publish(reconnecting);
      setAgentApprovals(undefined);
      setAgentInbox(undefined);
      setAgentProfile(undefined);
    };
    const refresh = async () => {
      if (inFlight) { queued = true; return; }
      inFlight = true;
      const epoch = identityEpoch.current;
      try { await act({ action: "status" }); }
      catch {
        if (!disposed && epoch === identityEpoch.current) {
          if (latest.current?.account?.managed) forgetManaged();
          else publish({ ...latest.current, ...reconnecting,
            rooms: latest.current?.rooms.map(({ peerPresence: _stale, ...room }) => room) ?? [] });
        }
      } finally {
        inFlight = false;
        if (queued && !disposed) { queued = false; void refresh(); }
      }
    };
    const update = () => void refresh();
    if (!signedIn) update();
    const unsubscribe = bridge.onMatrixChanged?.(update);
    const unsubscribeFriends = bridge.onChanged(change => {
      const account = latest.current?.account;
      if (!change?.friendsAccountChanged || account && !account.managed) return;
      forgetManaged();
      update();
    });
    const timer = signedIn ? window.setInterval(() => { if (!document.hidden) update(); }, 10000) : undefined;
    return () => { disposed = true; unsubscribe?.(); unsubscribeFriends?.(); window.clearInterval(timer); };
  }, [act, bridge, publish, signedIn]);
  return { enabled: Boolean(bridge?.matrix), snapshot, act,
    profileAgents: agentProfile && agentProfile.mxid === snapshot?.account?.mxid ? agentProfile.rows : undefined,
    agentApprovals: agentApprovals && agentApprovals.mxid === snapshot?.account?.mxid ? agentApprovals.rows : [],
    agentConversations: agentInbox && agentInbox.mxid === snapshot?.account?.mxid ? agentInbox.rows : [] };
}

export function useManagedMatrix(act: MatrixAction, profileCode: string | undefined, autoConnect: boolean) {
  const attempted = useRef<string | undefined>(undefined);
  const connecting = useRef<Promise<void> | undefined>(undefined);
  const [progress, setProgress] = useState<"idle" | "connecting" | "failed">("idle");
  const connect = useCallback(() => {
    if (connecting.current) return connecting.current;
    setProgress("connecting");
    const request = act({ action: "connect-managed" }).then(() => setProgress("idle"), failure => {
      setProgress("failed");
      throw failure;
    }).finally(() => { connecting.current = undefined; });
    connecting.current = request;
    return request;
  }, [act]);
  const pauseAutoConnect = () => { attempted.current = profileCode; };
  useEffect(() => {
    if (!profileCode) { attempted.current = undefined; return; }
    if (!autoConnect || progress === "connecting" || attempted.current === profileCode) return;
    attempted.current = profileCode;
    void connect().catch(() => { /* The Friends panel offers a retry. */ });
  }, [autoConnect, connect, profileCode, progress]);
  return { connect, progress, pauseAutoConnect };
}

function matrixNickname(name?: string, mxid?: string) {
  const cleanName = name?.trim();
  if (cleanName && !/^@[^\s:]+:\S+$/.test(cleanName)) {
    return cleanName.replace(/\s+\(@[^\s:]+:\S+\)$/, "");
  }
  return /^@([^\s:]+):/.exec(mxid ?? cleanName ?? "")?.[1];
}

export function matrixRoomName(room: MatrixRoomSummary, useAlias = true) {
  if (room.kind === "group") return room.title;
  if (useAlias && room.alias) return room.alias;
  return matrixNickname(room.title, room.peerMxid) || "好友";
}

export function isEstablishedMatrixContact(room: MatrixRoomSummary): room is MatrixRoomSummary & { peerMxid: string } {
  return room.kind === "contact" && Boolean(room.peerMxid && room.encrypted && room.membership === "join" &&
    room.accepted && !room.primaryContactRoomId && room.peerMembership !== "leave");
}

const matrixPresenceLabels = { online: "在线", offline: "离线", unavailable: "暂离" };

export function matrixPeer(room: MatrixRoomSummary) {
  const state = room.peerPresence;
  const presence = state === "online" || state === "offline" ? { state, deviceName: "" } : undefined;
  return { id: room.peerMxid ?? room.id, name: matrixRoomName(room), kind: "human" as const, color: "teal", presence };
}

function MatrixPresenceText({ room }: { room: MatrixRoomSummary }) {
  return room.peerPresence && <small className="matrix-contact-presence" data-testid="matrix-contact-presence"
    data-state={room.peerPresence}>{matrixPresenceLabels[room.peerPresence]}</small>;
}

export function MatrixRoomRow({ room, selected, onOpen, contactRow = false }: {
  room: MatrixRoomSummary; selected?: boolean; onOpen(): void; contactRow?: boolean;
}) {
  const isGroup = room.kind === "group";
  const name = matrixRoomName(room);
  const displayName = contactRow && room.alias ? matrixRoomName(room, false) : undefined;
  return <button type="button" className={`im-chat-row ${contactRow ? "matrix-directory-row" : ""} ${selected ? "selected" : ""}`}
    data-testid={contactRow ? "matrix-contact-row" : "matrix-room-row"} aria-current={selected || undefined} onClick={onOpen}>
    {isGroup ? <span className="im-avatar im-avatar-group" aria-hidden="true"><Users size={20} /></span> :
      <Avatar contact={matrixPeer(room)} />}
    <span className="im-row-copy">
      <strong dir="auto">{name}</strong>
      {isGroup ? <small>Matrix 群聊</small> : displayName && displayName !== name ? <small dir="auto">{displayName}</small>
        : !contactRow && room.lastMessage && <small>{room.lastMessage}</small>}
      {contactRow && <MatrixPresenceText room={room} />}
    </span>
    {isGroup && <LockKeyhole size={14} className="im-muted" aria-label="端到端加密" />}
    {(isGroup || contactRow) && <ChevronRight size={15} className="im-muted" aria-hidden="true" />}
  </button>;
}

function MatrixNameEditor({ name, label, fieldLabel = label, hint, testId, optional, icon, save }: {
  name: string; label: string; fieldLabel?: string; hint: string; testId: string; optional?: boolean;
  icon?: ReactNode; save(name: string): Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setEditing(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  if (!editing) return <button ref={trigger} type="button" className="friends-text matrix-edit-name" data-testid={testId} onClick={() => {
    setDraft(name); setError(""); setEditing(true);
  }}>{icon}{label}</button>;
  return <form className="friends-field matrix-name-editor" data-testid={`${testId}-form`} onSubmit={async event => {
    event.preventDefault();
    setPending(true); setError("");
    try { await save(draft.trim()); close(); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }}>
    <label className="friends-field">{fieldLabel}<input autoFocus data-testid={`${testId}-input`} maxLength={80}
      required={!optional} value={draft} onChange={event => setDraft(event.target.value)} disabled={pending} /></label>
    <small>{hint}</small>
    {error && <p className="friends-error" role="alert">{error}</p>}
    <div className="friends-actions">
      <button className="friends-button primary" data-testid={`${testId}-save`} disabled={pending || (!optional && !draft.trim())}>保存</button>
      <button type="button" className="friends-text" data-testid={`${testId}-cancel`} disabled={pending} onClick={close}>取消</button>
    </div>
  </form>;
}

function MatrixPreviewNames({ names, open }: { names: string[]; open?(): void }) {
  if (!names.length) return null;
  return <section className="matrix-agent-preview" data-testid="matrix-contact-agent-preview" aria-label="分享给你的 Agent">
    <div className="matrix-agent-preview-header"><Sparkles size={16} aria-hidden="true" /><strong>分享给你的 Agent</strong>
      {open && <button type="button" className="friends-text" data-testid="matrix-contact-agent-preview-open" onClick={open}>查看 Agent</button>}</div>
    <ul>{names.map(name => <li key={name} dir="auto">{name}</li>)}</ul>
  </section>;
}

export function MatrixContactCard({ room, account, deviceId, act, bridge, onChat, onAgents, onOpenAgent, onImported }: {
  room: MatrixRoomSummary; account?: string; deviceId?: string; act: MatrixAction; bridge?: PersonalDesktopBridge;
  onChat(): void; onAgents(): void; onOpenAgent(target: MatrixAgentTarget): void; onImported(contactId: string): void;
}) {
  useEffect(() => { void act({ action: "contact-preview-view", roomId: room.id }).catch(() => {}); }, [act, room.id]);
  const contact = matrixPeer(room);
  const displayName = room.alias ? matrixRoomName(room, false) : undefined;
  const server = room.peerMxid?.slice(room.peerMxid.indexOf(":") + 1);
  const [moreOpen, setMoreOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  async function copyAccount() {
    if (!room.peerMxid) return;
    try {
      if (bridge?.copyMatrixAccount) await bridge.copyMatrixAccount(room.peerMxid);
      else await navigator.clipboard.writeText(room.peerMxid);
      setCopyStatus("已复制 Matrix 账号");
    } catch { setCopyStatus("暂时无法复制，请选中账号文本复制"); }
  }
  return <article className="matrix-contact-card profile-card-surface" data-testid="matrix-contact-card">
    <header className="matrix-profile-hero matrix-person-profile profile-card-header">
      <ContactSummary contact={contact}>
        <MatrixPresenceText room={room} />
      </ContactSummary>
      <div className="matrix-person-actions">
        <button className="im-primary" type="button" data-testid="matrix-contact-send" onClick={onChat}><MessageCircle size={16} aria-hidden="true" />发消息</button>
        <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
          <Popover.Trigger className="im-icon" aria-label="更多资料" title="更多资料" data-testid="matrix-contact-account-toggle">
            <Ellipsis size={18} aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Content className="matrix-contact-settings" align="end" sideOffset={6} collisionPadding={12} aria-label="更多资料"
            data-testid="matrix-contact-account" onEscapeKeyDown={event => { event.preventDefault(); setMoreOpen(false); }}
            onCloseAutoFocus={() => setCopyStatus("")}>
            <dl className="matrix-contact-facts">
              {displayName && displayName !== contact.name && <><dt>原名</dt><dd dir="auto">{displayName}</dd></>}
              {room.peerMxid && <><dt>Matrix ID</dt><dd className="matrix-account-copy">
                <bdi dir="ltr" data-testid="matrix-contact-mxid">{room.peerMxid}</bdi>
                <button type="button" className="im-icon" data-testid="matrix-contact-copy" aria-label="复制完整 Matrix 账号" title="复制完整 Matrix 账号"
                  onClick={() => void copyAccount()}><Copy size={14} aria-hidden="true" /></button>
              </dd></>}
              {server && <><dt>服务器</dt><dd><bdi dir="ltr" data-testid="matrix-contact-server">{server}</bdi></dd></>}
            </dl>
            {copyStatus && <p className="matrix-copy-status" role="status" data-testid="matrix-contact-copy-status">{copyStatus}</p>}
            <MatrixContactPreferences key={JSON.stringify([account, deviceId, room.peerMxid, room.id])}
              room={room} account={account} deviceId={deviceId} act={act} />
            <button className="matrix-contact-agent-link" type="button" data-testid="matrix-contact-agent-directory"
              onClick={() => { setMoreOpen(false); onAgents(); }}>
              <Sparkles size={15} aria-hidden="true" />共享与加密设置<ChevronRight size={15} aria-hidden="true" />
            </button>
          </Popover.Content>
        </Popover.Root>
      </div>
    </header>
    <MatrixAgents roomId={room.id} act={act} bridge={bridge} onImported={onImported} directoryOnly legacyPreviewNames={room.agentPreview}
      onOpenAgent={card => onOpenAgent({ roomId: room.id, publicationId: card.publicationId, targetKey: card.targetKey, name: card.name, avatar: card.avatar })} />
  </article>;
}

function displayError(error: unknown) {
  const message = error instanceof Error ? error.message : "暂时无法完成操作";
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function MatrixKeyFiles({ act, disabled }: { act: MatrixAction; disabled: boolean }) {
  const [mode, setMode] = useState<"keys-export" | "keys-import">("keys-export");
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const exporting = mode === "keys-export";
  const clear = () => { setPassphrase(""); setConfirmation(""); };
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || disabled) return;
    if (exporting && passphrase !== confirmation) { setError("两次输入的密码不同"); return; }
    const command = { action: mode, passphrase };
    clear();
    setError(""); setNotice(""); setPending(true);
    try { setNotice((await act(command)).notice ?? ""); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }
  return <details className="friends-card" onToggle={event => { if (!event.currentTarget.open) clear(); }}>
    <summary data-testid="matrix-keys-open">恢复加密历史</summary>
    <form className="friends-field" onSubmit={event => void submit(event)}>
      <label className="friends-field">房间密钥
        <select data-testid="matrix-keys-mode" disabled={pending || disabled} value={mode}
          onChange={event => { setMode(event.target.value === "keys-import" ? "keys-import" : "keys-export"); clear(); setError(""); setNotice(""); }}>
          <option value="keys-export">从这台设备导出</option>
          <option value="keys-import">导入到这台设备</option>
        </select>
      </label>
      <small>{exporting ? "把本机的房间密钥保存为加密文件。请妥善保管文件和密码。" : "使用此账号的密钥文件和导出密码。已启用服务器密钥备份时，导入的密钥也可加入该备份。"}</small>
      <label className="friends-field">密钥文件密码
        <input type="password" autoComplete="off" data-testid="matrix-keys-password" value={passphrase} required
          onChange={event => setPassphrase(event.target.value)} minLength={exporting ? 12 : undefined} disabled={pending || disabled} />
      </label>
      {exporting && <label className="friends-field">再次输入密码
        <input type="password" autoComplete="off" data-testid="matrix-keys-confirm" value={confirmation} required
          onChange={event => setConfirmation(event.target.value)} disabled={pending || disabled} />
      </label>}
      <div className="friends-actions"><button type="submit" className="friends-button" data-testid="matrix-keys-submit" disabled={pending || disabled}>
        {exporting ? "保存密钥文件" : "选择文件并导入"}
      </button></div>
      {error && <p className="friends-error" role="alert" data-testid="matrix-keys-error">{error}</p>}
      {notice && <small role="status" data-testid="matrix-keys-result">{notice}</small>}
    </form>
  </details>;
}

function invitationCandidates(localContacts: readonly Contact[]): FederatedAgentCandidate[] {
  return localContacts.filter(contact => contact.kind === "agent" && contact.added !== false &&
    contact.binding?.type === "local" && ["codex", "pi"].includes(contact.binding.localAgentId) && !contact.externalGuest && !contact.groupLegacy &&
    !contact.systemRole && contact.federatedVisibility !== "private")
    .slice(0, 30).map(contact => ({ agentId: contact.id, name: contact.name, avatar: contact.avatar ?? null, capability: "conversation",
      visibilityVersion: contact.federatedVisibilityVersion ?? 1,
      availability: contact.availability === "ready" ? "ready" : "unavailable", skills: [] }));
}

export function MatrixInvitationCard({ room, contacts, pending, respond, showIdentity = true }: {
  room: MatrixRoomSummary; contacts: readonly Contact[]; pending: boolean; showIdentity?: boolean; respond(command: MatrixCommand): void;
}) {
  const [edited, setEdited] = useState<FederatedAgentSelection[]>();
  const candidates = room.kind === "contact" ? invitationCandidates(contacts) : [];
  const selections = edited ?? room.invitationAgentSelections ?? defaultFederatedAgentSelections(candidates);
  return <div className="friends-card" data-testid="matrix-invitation">
    {showIdentity && <span className="friends-field"><strong>{room.title}</strong>
      <small>{room.kind === "contact" ? "好友申请" : "聊天邀请"} · {room.inviterMxid || room.peerMxid}</small>
    </span>}
    {room.invitationNote && <p>{room.invitationNote}</p>}
    {!room.encrypted && <small>等待确认加密状态</small>}
    {room.kind === "contact" && <small>接受后，好友可以查看你已添加且设为可见的 Agent。首次对话需要你批准。</small>}
    {candidates.length > 0 && <FederatedAgentSelector candidates={candidates} selections={selections}
      onChange={setEdited} disabled={pending} legend="好友可以申请对话的 Agent" />}
    <div className="friends-actions">
      <button className="friends-button primary" type="button" data-testid="matrix-accept" disabled={pending || !room.encrypted}
        onClick={() => respond({ action: "accept", roomId: room.id, ...(edited ? {
          agentSelections: selections.flatMap(selection => {
            const candidate = candidates.find(agent => agent.agentId === selection.agentId);
            return candidate ? [{ ...selection, visibilityVersion: candidate.visibilityVersion }] : [];
          }), agentSelectionsEdited: true
        } : {}) })}>{room.acceptancePending ? "继续确认" : room.kind === "group" ? "加入群聊" : "接受"}</button>
      <button className="friends-text" type="button" data-testid="matrix-reject" disabled={pending}
        onClick={() => respond({ action: "reject", roomId: room.id, approvalMembership: room.membership === "join" ? "join" : "invite" })}>拒绝</button>
    </div>
  </div>;
}

export function MatrixConnectionSettings({ snapshot, act, managedAvailable, connectManaged }: {
  snapshot?: MatrixSnapshot; act: MatrixAction; managedAvailable: boolean; connectManaged: () => Promise<void>;
}) {
  const [homeserver, setHomeserver] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [registering, setRegistering] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function run(work: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    setError("");
    try { await work(); setPassword(""); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }

  const account = snapshot?.account;
  return <div className="friends-panel matrix-connection-settings">
    {account && <MatrixKeyFiles key={account.mxid} act={act} disabled={pending} />}
    {account?.deviceId && <div className="friends-options">
      <label><input type="checkbox" data-testid="matrix-share-presence" checked={account.sharePresence === true}
        disabled={pending} aria-describedby="matrix-share-presence-hint" onChange={event => {
          const enabled = event.currentTarget.checked;
          void run(() => act({ action: "presence-share-set", enabled, expectedAccount: account.mxid, expectedDeviceId: account.deviceId }));
        }} /> 共享 Matrix 在线状态</label>
      <small id="matrix-share-presence-hint">仅控制此设备。Matrix 服务器可能向同房间的成员公开你的在线状态。</small>
    </div>}
    {error && <p className="friends-error" role="alert">{error}</p>}
    <details className="friends-card">
      <summary data-testid="matrix-advanced">高级 · Matrix 服务器</summary>
      {snapshot?.account ? <div className="friends-field" data-testid="matrix-connection">
        <strong>{snapshot.account.managed ? "Pile In 托管服务器" : "已连接的 Matrix 服务器"}</strong>
        <small>{snapshot.account.mxid}</small>
        <small>{snapshot.account.homeserver}</small>
        <div className="friends-actions">
          <button type="button" className="friends-button" data-testid="matrix-logout" disabled={pending}
            onClick={() => void run(() => act({ action: "logout" }))}>退出 Matrix 账号</button>
        </div>
      </div> : <form className="friends-field" data-testid="matrix-login" onSubmit={event => {
        event.preventDefault();
        void run(() => act({ action: registering ? "register" : "login", homeserver, username, password }));
      }}>
        <label className="friends-field">Matrix 服务器<input type="url" data-testid="matrix-homeserver" required value={homeserver} onChange={event => setHomeserver(event.target.value)} placeholder="https://matrix.example.org" /></label>
        <label className="friends-field">{registering ? "用户名" : "账号"}<input data-testid="matrix-username" autoComplete="username" required value={username} onChange={event => setUsername(event.target.value)} /></label>
        <label className="friends-field">密码<input type="password" data-testid="matrix-password" autoComplete={registering ? "new-password" : "current-password"} required value={password} onChange={event => setPassword(event.target.value)} /></label>
        <div className="friends-actions">
          <button type="submit" className="friends-button primary" data-testid="matrix-login-submit" disabled={pending}>{registering ? "注册" : "连接已有服务器"}</button>
          <button type="button" className="friends-text" data-testid="matrix-register-toggle" disabled={pending}
            onClick={() => { setRegistering(!registering); setPassword(""); setError(""); }}>{registering ? "已有账号" : "创建账号"}</button>
          {managedAvailable && <button type="button" className="friends-text" data-testid="matrix-use-managed" disabled={pending}
            onClick={() => void run(connectManaged)}>使用 Pile In 托管服务器</button>}
          {snapshot?.state === "offline" && <button type="button" className="friends-text" data-testid="matrix-forget-session" disabled={pending}
            onClick={() => void run(() => act({ action: "logout" }))}>退出本机账号</button>}
        </div>
      </form>}
      {snapshot?.notice && <p className="friends-notice" role="status">{snapshot.notice}</p>}
    </details>
  </div>;
}

export function MatrixFriends({ snapshot, act, open, localContacts, bridge }: {
  snapshot?: MatrixSnapshot; act: MatrixAction; open(roomId: string): void; localContacts: readonly Contact[]; bridge?: PersonalDesktopBridge;
}) {
  const rooms = snapshot?.rooms ?? [];
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [openingInvitation, setOpeningInvitation] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [showArchived, setShowArchived] = useState(false);
  useEffect(() => {
    const joined = snapshot?.rooms.find(room => room.id === openingInvitation && room.membership === "join" &&
      (room.kind !== "contact" || room.accepted));
    if (joined) {
      setOpeningInvitation(undefined);
      open(joined.primaryContactRoomId ?? joined.id);
    }
  }, [openingInvitation, open, snapshot?.rooms]);
  const invitations = rooms.filter(isMatrixInvitation);
  const outgoing = rooms.filter(isMatrixOutgoingRequest);
  const friends = rooms.filter(isEstablishedMatrixContact).sort((a, b) =>
    Number(Boolean(b.contactPreferences?.pinned)) - Number(Boolean(a.contactPreferences?.pinned)));
  const activeFriends = friends.filter(room => showArchived || !room.contactPreferences?.archived);
  const departedChats = rooms.filter(room => room.contactHistoryAvailable && !room.primaryContactRoomId);
  const unfinishedRemovals = [...new Map(rooms.filter(room => room.contactRemovalPending).map(room => [room.peerMxid, room])).values()];
  async function run(command: MatrixCommand, complete?: (receipt: MatrixSnapshot) => void) {
    setPending(true); setError("");
    try { const receipt = await act(command); complete?.(receipt); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }

  const account = snapshot?.account;
  if (!account) return null;
  const accountName = matrixNickname(undefined, account.mxid);
  return <div className="friends-panel matrix-friends-directory" data-testid="matrix-account">
    {error && <p className="friends-error" role="alert">{error}</p>}
    <div className="friends-row">
      <span><strong>{account.displayName || accountName}</strong><small>{account.mxid}</small></span>
      <MatrixNameEditor key={account.mxid} name={account.displayName || ""}
        label={account.displayName && account.displayName !== accountName ? "修改显示名" : "设置显示名"}
        hint="这个名字会显示在好友的联系人和聊天里。" testId="matrix-display-name"
        save={name => act({ action: "profile-name-set", name, expectedAccount: account.mxid })} />
    </div>
    {invitations.length > 0 && <section className="friends-list" data-testid="matrix-invitations"><h3>收到的申请</h3>
      {invitations.map(room => <MatrixInvitationCard key={room.id} room={room} contacts={localContacts} pending={pending} respond={command => {
        if (command.action === "accept") setOpeningInvitation(room.id);
        void run(command);
      }} />)}
    </section>}
    {outgoing.length > 0 && <section className="friends-list" data-testid="matrix-outgoing"><h3>待确认</h3>{outgoing.map(room => <div key={room.id} className="friends-row">
      <span><strong>{room.title}</strong><small>{room.peerMxid}</small></span>
      <button type="button" className="friends-text" disabled={pending} onClick={() => void run({ action: "leave", roomId: room.id, approvalMembership: "join" })}>撤回</button>
    </div>)}</section>}
    {unfinishedRemovals.length > 0 && <section className="friends-list"><h3>尚未退出的会话</h3>{unfinishedRemovals.map(room => <div className="friends-row" key={room.id}>
      <span>{room.title}</span><button type="button" className="friends-text" data-testid="matrix-friend-removal-retry" disabled={pending}
        onClick={() => void run({ action: "friend-remove", roomId: room.id })}>重试退出</button>
    </div>)}</section>}
    {friends.length > 0 && <>
      <section className="friends-list"><h3>好友</h3>{activeFriends.map(room => {
        const otherChats = rooms.filter(item => item.primaryContactRoomId === room.id && (item.accepted || item.contactHistoryAvailable) && item.membership === "join");
        return <div key={room.id}>
          <div className="friends-row matrix-friend-row">
            <MatrixRoomRow room={room} onOpen={() => open(room.id)} />
            {removing === room.id ? <div className="friends-actions">
              <button type="button" className="friends-text" disabled={pending} onClick={() => setRemoving(undefined)}>取消</button>
              <button type="button" className="friends-button" data-testid="matrix-friend-remove-confirm" disabled={pending}
                onClick={() => void run({ action: "friend-remove", roomId: room.id, expectedAccount: account.mxid,
                  expectedDeviceId: account.deviceId }, () => setRemoving(undefined))}>确认移除</button>
            </div> : <button type="button" className="friends-text" data-testid="matrix-friend-remove" disabled={pending}
              onClick={() => setRemoving(room.id)}>移除</button>}
          </div>
          <MatrixFriendAgentProfile roomId={room.id} act={act} bridge={bridge} legacyPreviewNames={room.agentPreview} />
          {otherChats.length > 0 && <details className="friends-card">
            <summary data-testid="matrix-contact-history-open">其他会话</summary>
            {otherChats.map(item => <button type="button" className="friends-text" key={item.id} data-testid="matrix-contact-history"
              onClick={() => open(item.id)}>{new Date(item.updatedAt).toLocaleString()} 的会话</button>)}
          </details>}
        </div>;
      })}
        {friends.some(room => room.contactPreferences?.archived) && <button type="button" className="friends-text"
          data-testid="matrix-archived-friends-toggle" aria-expanded={showArchived}
          onClick={() => setShowArchived(value => !value)}>{showArchived ? "收起已归档联系人" : "显示已归档联系人"}</button>}
      </section>
      <details className="friends-card"><summary data-testid="matrix-group-open">建立加密群聊</summary><form className="friends-field" onSubmit={event => {
        event.preventDefault(); void run({ action: "group-create", title, members }, receipt => { if (receipt.activeRoomId) open(receipt.activeRoomId); });
      }}><label className="friends-field">群名称<input data-testid="matrix-group-title" required value={title} onChange={event => setTitle(event.target.value)} /></label>
        <fieldset className="friends-options"><legend>邀请好友</legend>{friends.map(room => <label key={room.id}>
          <input type="checkbox" data-testid="matrix-group-member" checked={members.includes(room.peerMxid!)}
            onChange={event => setMembers(old => event.target.checked ? [...old, room.peerMxid!] : old.filter(member => member !== room.peerMxid))} />
          <span>{matrixRoomName(room)}</span>
        </label>)}</fieldset>
        <div className="friends-actions"><button className="friends-button primary" data-testid="matrix-group-create" disabled={pending || !members.length}>建立加密群聊</button></div>
      </form></details>
    </>}
    {departedChats.length > 0 && <details className="friends-card">
      <summary data-testid="matrix-contact-history-open">过去的会话</summary>
      {departedChats.map(room => <button type="button" className="friends-text" key={room.id} data-testid="matrix-contact-history"
        onClick={() => open(room.id)}>{room.title} · {new Date(room.updatedAt).toLocaleString()}</button>)}
    </details>}
  </div>;
}

function MatrixContactDetails({ room, account, act, bridge, onClose, onOpenAgent, onImported, localAgents, identityReady }: {
  room: MatrixRoomSummary; account?: string; act: MatrixAction; bridge?: PersonalDesktopBridge; onClose(): void;
  onOpenAgent(target: MatrixAgentTarget): void; onImported(contactId: string): void;
  localAgents: readonly Contact[]; identityReady?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [verificationOpen, setVerificationOpen] = useState(false);
  const [previewSelection, setPreviewSelection] = useState<FederatedAgentSelection[]>();
  const roomId = room.id;
  const verification = room.verification;
  const verify = async (command: MatrixCommand) => {
    if (pending) return;
    setPending(true); setError("");
    try { await act(command); return true; }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  };
  const active = verification?.phase === "offer" || verification?.phase === "compare" || verification?.phase === "waiting";
  const verified = verification?.phase === "verified";
  const candidates = invitationCandidates(localAgents);
  return <Modal title={matrixRoomName(room)} className="im-dialog matrix-contact-sheet" onClose={onClose}>
    <div className="friends-panel matrix-chat-details" data-testid="matrix-chat-details-panel">
      <MatrixAgents roomId={roomId} act={act} bridge={bridge} onImported={onImported} legacyPreviewNames={room.agentPreview}
        onOpenAgent={card => onOpenAgent({ roomId, publicationId: card.publicationId, targetKey: card.targetKey, name: card.name, avatar: card.avatar })} />
      {!verified && candidates.length > 0 && <details className="friends-card matrix-agent-start" data-testid="matrix-agent-start">
        <summary>兼容旧版 Agent 预览</summary>
        {previewSelection ? <>
          <FederatedAgentSelector candidates={candidates} selections={previewSelection} onChange={setPreviewSelection} disabled={pending} />
          <div className="friends-actions">
            <button type="button" className="friends-button primary" disabled={pending} data-testid="matrix-preview-share-save" onClick={async () => {
              const entries = candidates.filter(candidate => previewSelection.some(selection => selection.agentId === candidate.agentId))
                .map(({ agentId, name, visibilityVersion }) => ({ agentId, name, visibilityVersion }));
              if (await verify({ action: "contact-preview-share", roomId, entries, expectedAccount: account })) setPreviewSelection(undefined);
            }}>分享预览</button>
            <button type="button" className="friends-text" disabled={pending} onClick={() => setPreviewSelection(undefined)}>取消</button>
          </div>
        </> : <button type="button" className="friends-button" data-testid="matrix-preview-share-edit" disabled={pending}
          onClick={() => setPreviewSelection(room.previewSelections ?? [])}>{room.previewSelections?.length ? "管理已选 Agent" : "分享我的 Agent"}</button>}
      </details>}
      <details className="friends-card" data-testid="matrix-verification" open={active || verificationOpen}
        onToggle={event => { if (!active) setVerificationOpen(event.currentTarget.open); }}>
        <summary data-testid="matrix-verify-open">{verification?.phase === "verified" ? "加密身份已验证" :
          verification?.phase === "offer" ? "收到核验请求" : verification?.phase === "compare" ? "核对验证码" : "额外核验加密身份"}</summary>
        {verification?.phase === "compare" && <div className="friends-field">
          <strong>和对方核对验证码</strong>
          {verification.emoji && <p aria-label="表情验证码">{verification.emoji.map(([emoji]) => emoji).join(" ")}</p>}
          {verification.decimal && <p aria-label="数字验证码">{verification.decimal.join("　")}</p>}
          <div className="friends-actions">
            <button className="friends-button primary" type="button" data-testid="matrix-verify-match" disabled={pending}
              onClick={() => void verify({ action: "verify-reply", roomId, flowId: verification.flowId, comparisonId: verification.comparisonId, matches: true })}>一致</button>
            <button className="friends-text" type="button" data-testid="matrix-verify-mismatch" disabled={pending}
              onClick={() => void verify({ action: "verify-reply", roomId, flowId: verification.flowId, comparisonId: verification.comparisonId, matches: false })}>不一致</button>
          </div>
        </div>}
        {verification?.phase === "verified" && <small>此会话中的好友身份已核验。</small>}
        {verification?.phase !== "verified" && verification?.phase !== "compare" && <div className="friends-field">
          {verification?.phase === "waiting" && <p>等待对方完成核验</p>}
          <div className="friends-actions">
            {verification?.phase !== "waiting" && <button className="friends-button" type="button" disabled={pending}
              data-testid={verification?.phase === "offer" ? "matrix-verify-accept" : "matrix-verify-start"}
              onClick={() => void verify(verification?.phase === "offer"
                ? { action: "verify-accept", roomId, flowId: verification.flowId } : { action: "verify-start", roomId })}>
              {verification?.phase === "offer" ? "接受核验" : "发起核验"}
            </button>}
            {(verification?.phase === "offer" || verification?.phase === "waiting") && <button className="friends-text" type="button" disabled={pending}
              data-testid="matrix-verify-cancel" onClick={() => void verify({ action: "verify-cancel", roomId, flowId: verification.flowId })}>取消</button>}
            {!identityReady && <button className="friends-button" type="button" data-testid="matrix-verify-setup" disabled={pending}
              onClick={() => void verify({ action: "verify-setup", roomId })}>启用加密身份</button>}
          </div>
        </div>}
      </details>
      {error && <p className="friends-error" role="alert">{error}</p>}

    </div>
  </Modal>;
}

const matrixChatDay = new Intl.DateTimeFormat("zh-CN", { dateStyle: "long" });
const matrixChatTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const emptyMatrixTimeline: readonly MatrixMessage[] = [];

function continuesMatrixMessage(message: MatrixMessage, previous: MatrixMessage | undefined, startsDay: boolean) {
  if (!previous || startsDay || message.replyTo || message.sender !== previous.sender || message.agent || previous.agent || message.agentCard || previous.agentCard ||
      message.text === null || previous.text === null) return false;
  const elapsed = message.sentAt - previous.sentAt;
  return elapsed >= 0 && elapsed <= 2 * 60_000;
}

function MatrixChatMessage({ message, room, mxid, ownName, continued, failedAgent, reacting, original, mediaScope, act, onReact, onReply, onCopyStatus, onJump, onOpenContact, onOpenSharedAgent, sharedContact }: {
  message: MatrixMessage; room?: MatrixRoomSummary; mxid?: string; ownName?: string; continued: boolean; failedAgent?: string; reacting: boolean;
  original?: MatrixMessage; mediaScope?: Parameters<typeof MatrixMediaMessage>[0]["scope"]; act: MatrixAction; onReact?(emoji: MatrixReactionEmoji | null): void; onReply?(): void;
  onCopyStatus(message: string): void; onJump?(id: string): void; onOpenContact?(trigger: HTMLButtonElement): void;
  onOpenSharedAgent?(signal: AbortSignal): Promise<void>;
  sharedContact?: ReactNode;
}) {
  const mine = message.sender === mxid;
  const isGroup = room?.kind === "group";
  const reactions = message.reactions ?? [];
  const ownReactions = new Set(reactions.filter(reaction => reaction.sender === mxid).map(reaction => reaction.emoji));
  const chooseReaction = (value: string) => {
    const emoji = matrixReactionEmoji(value);
    if (emoji) onReact?.(ownReactions.size === 1 && ownReactions.has(emoji) ? null : emoji);
  };
  const chips = <MessageReactionChips scope="matrix" messageId={message.id} disabled={reacting}
    actors={reactions.map(reaction => ({ emoji: reaction.emoji, name: reaction.senderName, own: reaction.sender === mxid }))}
    onSelect={onReact && chooseReaction} />;
  const controls = message.text !== null && <div className="im-peer-message-controls">
    {onReply && <button type="button" className="im-icon matrix-reply-action" data-testid="matrix-reply" title="回复这条消息"
      aria-label="回复这条消息" onClick={onReply}><Reply size={15} aria-hidden="true" /></button>}
    {onReact && <MessageReactionPicker scope="matrix" messageId={message.id} disabled={reacting}
      selected={emoji => ownReactions.has(emoji)} onSelect={chooseReaction} />}
    <CopyMessageButton text={message.text} onError={onCopyStatus} onCopied={() => onCopyStatus("已复制消息")} />
  </div>;
  const senderName = mine ? ownName || "我" : room?.peerMxid === message.sender ? matrixRoomName(room) :
    matrixNickname(message.senderName, message.sender) ?? "好友";
  const { agent, agentCard, contactCard } = message;
  const messageTime = new Date(message.sentAt);
  const sentAt = Number.isFinite(messageTime.getTime()) ? messageTime : undefined;
  const portrait = agent ? {
    id: `${message.sender}/${agent.name}`, kind: "agent" as const, name: agent.name, color: "teal",
    avatarAgent: agent.runtime, avatar: null,
  } : { id: message.sender, kind: "human" as const, name: senderName, color: "teal" };
  const byline = agent ? <span className="matrix-chat-agent-byline">
    <strong>{agent.name}</strong><small>{mine ? "我的 Agent" : `${senderName} 的 Agent`}</small>
  </span> : <strong className="matrix-chat-sender">{senderName}</strong>;
  const cardLabel = agentCard ? matrixAgentCardBody(agentCard) : contactCard ? matrixContactCardBody(contactCard) : undefined;
  const caption = message.text === cardLabel ? undefined :
    cardLabel && message.text?.startsWith(`${cardLabel}\n\n`) ? message.text.slice(cardLabel.length + 2) : message.text;
  const bubble = message.unsupportedAttachment
    ? <p className="im-peer-bubble" data-testid="matrix-unsupported-attachment">加密附件 · 无法预览</p>
    : message.media ? <MatrixMediaMessage key={mediaScope?.expectedDeviceId ?? "unavailable"}
    media={message.media} eventId={message.id} scope={mediaScope} act={act} /> :
    (agentCard || sharedContact) ? <div className="matrix-agent-card-message">
      {caption && <p className="im-peer-bubble" dir="auto" data-testid="matrix-message-text">{caption}</p>}
      {agentCard ? <MatrixAgentCard card={agentCard} onOpen={onOpenSharedAgent} /> : sharedContact}
    </div> :
    <ChatWebLink text={message.text} testId="matrix-web-link-card">
      <p className="im-peer-bubble" dir="auto" data-testid="matrix-message-text" title={!isGroup && sentAt ? matrixChatTime.format(sentAt) : undefined}>{message.text === null ? "正在等待解密密钥" : isGroup ? message.text : <GroupInvitationMessage text={message.text} />}</p>
    </ChatWebLink>;
  return <article className={`im-peer-message ${isGroup ? "matrix-group-message" : "matrix-direct-message"} ${mine ? "mine" : ""} ${continued ? "continued" : ""}`}
    data-testid="matrix-message" data-message-id={message.id} tabIndex={-1}>
    {continued ? <span className="matrix-avatar-spacer" aria-hidden="true" /> : !mine && !agent && onOpenContact ?
      <button type="button" className="im-peer-message-contact" data-testid="matrix-message-contact"
        aria-label={`${senderName}的联系人信息`} aria-haspopup="dialog" onClick={event => onOpenContact(event.currentTarget)}><Avatar contact={portrait} size="small" /></button> :
      <Avatar contact={portrait} size="small" />}
    <div className="im-peer-message-body" data-testid={agent ? "matrix-agent-message" : undefined}>
      {isGroup && (agent || !mine) ? <details className="matrix-group-sender">
        <summary data-testid="matrix-group-message-sender-toggle">{byline}<ChevronRight size={12} aria-hidden="true" /></summary>
        <p dir="ltr" data-testid="matrix-group-message-sender-id">{message.sender}</p>
      </details> : agent && byline}
      {message.replyTo && (original?.text != null ? <button type="button" className="im-reply-quote matrix-reply-quote"
        data-testid="matrix-message-quote" data-reply-to={message.replyTo} onClick={() => onJump?.(original.id)}>
        <span>{original.agent?.name || original.senderName || "原消息"}</span>{original.text.slice(0, 120)}
      </button> : <div className="im-reply-quote" data-testid="matrix-message-quote-unavailable">原消息当前不可见</div>)}
      {isGroup ? <>
        {bubble}
        <div className="matrix-group-message-meta">
          {sentAt &&
            <time className="matrix-chat-time" dateTime={sentAt.toISOString()}>{matrixChatTime.format(sentAt)}</time>}
          {controls}
        </div>
      </> : <>
        <div className="im-peer-message-line">{bubble}{controls}</div>
      </>}
      {chips}
      {mine && !agent && failedAgent && <small className="matrix-chat-agent-failure" data-testid="matrix-own-agent-failure">{failedAgent} 未回复</small>}
    </div>
  </article>;
}

export function MatrixChat({ roomId, room, mxid, deviceId, ownName, ownAgents, shareAgents, shareContacts, contactRooms, act, onBack, onOpenAgent, onOpenRoom, onOpenContactRequest, friendsCardAction, onImported, onOpenContact, contactMxids, bridge, identityReady, contactDetailsOpen, setContactDetailsOpen, composerRef, mediaDrafts, toolbar }: {
  contactDetailsOpen: "chat" | "agents" | null; setContactDetailsOpen(value: "chat" | "agents" | null): void;
  composerRef: RefObject<HTMLTextAreaElement | null>; mediaDrafts: MatrixMediaDrafts;
  toolbar: ReactNode;
  roomId: string; room?: MatrixRoomSummary; mxid?: string; deviceId?: string; ownName?: string; ownAgents: readonly Contact[]; act: MatrixAction; onBack(): void;
  shareAgents: readonly Contact[]; shareContacts: readonly MatrixMentionPerson[]; contactRooms: readonly MatrixRoomSummary[];
  onOpenAgent(target: MatrixAgentTarget): void; onOpenRoom(roomId: string): void; onOpenContactRequest(roomId: string): void;
  friendsCardAction?(code: string): { label: string; run: () => void } | undefined;
  onImported(contactId: string): void; onOpenContact?(peer: string, trigger: HTMLButtonElement): void; contactMxids: ReadonlySet<string>; bridge?: PersonalDesktopBridge; identityReady?: boolean;
}) {
  const [chatTimeline, setChatTimeline] = useState<Pick<MatrixSnapshot, "messages" | "ownAgentFailures">>({});
  const messages = chatTimeline.messages ?? emptyMatrixTimeline;
  const messagesById = new Map(messages.map(message => [message.id, message]));
  const draftKey = mxid ? matrixDraftKey(mxid, roomId) : undefined;
  const draft = useMatrixDraft(draftKey);
  const sendAttempt = draft.attempt?.deviceId === deviceId ? draft.attempt : undefined;
  const outgoing = sendAttempt && !messages.some(message => message.ownTransactionId === sendAttempt.transactionId)
    ? sendAttempt : undefined;
  const failures = new Map(chatTimeline.ownAgentFailures?.map(({ requestId, name }) => [requestId, name]));
  const [groupAgentsOpen, setGroupAgentsOpen] = useState(false);
  const reactionRequests = useRef(new Set<string>());
  const [reacting, setReacting] = useState(new Set<string>());
  const [reactionError, setReactionError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const timeline = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previousMessages = useRef<readonly MatrixMessage[]>(emptyMatrixTimeline);
  const [historyStatus, setHistoryStatus] = useState<"latest" | "history" | "new">("latest");
  const timelineRequest = useRef(0);
  const loadTimeline = useCallback(async () => {
    const request = ++timelineRequest.current;
    try {
      const result = await act({ action: "timeline", roomId });
      if (request === timelineRequest.current) setChatTimeline({ messages: result.messages, ownAgentFailures: result.ownAgentFailures });
    } catch { /* Wait for the next Matrix change after reconnecting. */ }
  }, [act, roomId]);
  useEffect(() => {
    void loadTimeline();
    const unsubscribe = bridge?.onMatrixChanged?.(loadTimeline);
    return () => { timelineRequest.current++; unsubscribe?.(); };
  }, [bridge, loadTimeline]);
  useLayoutEffect(() => {
    const previous = previousMessages.current;
    previousMessages.current = messages;
    const area = timeline.current;
    if (!area) return;
    if (following.current) {
      area.scrollTop = area.scrollHeight;
    } else {
      const latest = messages.at(-1);
      if (latest && !previous.some(message => message.id === latest.id)) setHistoryStatus("new");
    }
  }, [messages, outgoing?.transactionId]);

  function updateScrollPosition(area: HTMLDivElement) {
    const atEnd = area.scrollHeight - area.clientHeight - area.scrollTop <= 48;
    following.current = atEnd;
    setHistoryStatus(status => atEnd ? "latest" : status === "latest" ? "history" : status);
  }

  function jumpToLatest() {
    const area = timeline.current;
    if (!area) return;
    area.scrollTop = area.scrollHeight;
    updateScrollPosition(area);
  }

  const jumpTo = (id: string) => {
    const area = timeline.current;
    const row = area?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (!area || !row) return;
    row.dataset.replyFocus = "";
    row.addEventListener("blur", () => delete row.dataset.replyFocus, { once: true });
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
    updateScrollPosition(area);
  };
  const canSend = room?.membership === "join" && room.encrypted && (room.kind !== "contact" || room.accepted);
  const react = async (eventId: string, emoji: MatrixReactionEmoji | null) => {
    if (!canSend || !mxid || reactionRequests.current.has(eventId)) return;
    reactionRequests.current.add(eventId);
    setReacting(new Set(reactionRequests.current));
    setReactionError("");
    try { await act({ action: "react", roomId, eventId, emoji, expectedAccount: mxid }); }
    catch (error) { setReactionError(error instanceof Error ? error.message : "回应失败，请重试"); }
    finally {
      await loadTimeline();
      reactionRequests.current.delete(eventId);
      setReacting(new Set(reactionRequests.current));
    }
  };
  const isGroup = room?.kind === "group";
  const mediaScope = mxid && deviceId && (canSend || room?.contactHistoryAvailable)
    ? { roomId, expectedAccount: mxid, expectedDeviceId: deviceId } : undefined;
  const verificationRequest = room?.verification?.phase === "offer" ? "收到核验请求" :
    room?.verification?.phase === "compare" ? "核对验证码" : undefined;
  const contact = canSend && room?.kind === "contact" ? room : undefined;
  const contactCardRoom = room && isEstablishedMatrixContact(room) && room.peerMembership === "join";
  const cardSharing = contactCardRoom || Boolean(isGroup && canSend);
  const contactRelationships = new Map(contactRooms.filter(candidate => isEstablishedMatrixContact(candidate) ||
    candidate.kind === "contact" && (isMatrixOutgoingRequest(candidate) || isMatrixInvitation(candidate)))
    .map(candidate => [candidate.peerMxid ?? candidate.inviterMxid, candidate]));
  const name = room ? matrixRoomName(room) : "正在同步会话";
  const peer = room?.peerMxid;
  async function openSharedAgent(publicationId: string, signal: AbortSignal) {
    const result = await act({ action: "agent-view", roomId, expectedAccount: mxid, expectedDeviceId: deviceId });
    if (signal.aborted || !timeline.current) return;
    const card = result.agents?.cards.find(candidate => candidate.publicationId === publicationId);
    if (!card) throw new Error("该 Agent 暂不可用，可能仍在同步或已取消共享。");
    onOpenAgent({ roomId, publicationId, targetKey: card.targetKey, name: card.name, avatar: card.avatar });
  }
  return <>
    <header className="im-header im-conversation-header">
      <button className="im-icon" type="button" aria-label="返回聊天列表" data-testid="matrix-chat-back" onClick={onBack}><ArrowLeft size={20} /></button>
      {toolbar}
      {room && !isGroup && peer && contactMxids.has(peer) && onOpenContact ?
        <ConversationIdentity name={name} portrait={<Avatar contact={matrixPeer(room)} size="small" />}
          status={room.peerPresence && matrixPresenceLabels[room.peerPresence]} testId="matrix-chat-contact"
          className="im-chat-contact-trigger" onOpen={trigger => onOpenContact(peer, trigger)} /> :
        <>
          {room && !isGroup && <Avatar contact={matrixPeer(room)} size="small" />}
          <span className="im-header-copy"><strong>{name}</strong>{isGroup && <small>{room.encrypted ? "端到端加密" : "Matrix"}</small>}</span>
        </>}
      {contact && <div className="im-header-actions">
        <button className="im-text-button matrix-chat-agents-trigger" type="button" data-testid="matrix-contact-agents-open" aria-haspopup="dialog"
          onClick={() => setContactDetailsOpen("agents")}><Sparkles size={15} aria-hidden="true" />Agent</button>
        {verificationRequest && <button className="im-text-button matrix-chat-verify-request" type="button" aria-haspopup="dialog" data-testid="matrix-verify-request"
          onClick={() => setContactDetailsOpen("chat")}>{verificationRequest}</button>}
        <button className="im-icon" type="button" aria-label="聊天详情" title="聊天详情" aria-haspopup="dialog"
          data-testid="matrix-chat-details" onClick={() => setContactDetailsOpen("chat")}><Ellipsis size={21} /></button>
      </div>}
      {canSend && isGroup && <div className="im-header-actions">
        <button className="im-text-button matrix-chat-agents-trigger" type="button" aria-haspopup="dialog" data-testid="matrix-group-agent-open"
          onClick={() => setGroupAgentsOpen(true)}><Sparkles size={15} aria-hidden="true" />群 Agent</button>
      </div>}
    </header>
    {contact && <MatrixPreviewNames names={contact.agentPreview ?? []} open={() => setContactDetailsOpen("agents")} />}
    {contact && contactDetailsOpen && <MatrixContactDetails room={contact} account={mxid} act={act} bridge={bridge} onClose={() => setContactDetailsOpen(null)}
      onOpenAgent={onOpenAgent} onImported={onImported} localAgents={ownAgents} identityReady={identityReady} />}
    {canSend && room?.kind === "group" && groupAgentsOpen && <MatrixGroupAgentPanel roomId={roomId} act={act} bridge={bridge}
      onClose={() => setGroupAgentsOpen(false)} onOpenAgent={onOpenAgent} onOpenRoom={onOpenRoom} />}
    <div className="matrix-chat-history">
      <div className="im-timeline matrix-chat-timeline" ref={timeline} data-testid="matrix-timeline" aria-live="polite" role="region" aria-label="聊天记录" tabIndex={0}
        onScroll={event => updateScrollPosition(event.currentTarget)}>
        {messages.map((message, index) => {
          const previous = messages[index - 1];
          const day = new Date(message.sentAt);
          const startsDay = !isGroup && Number.isFinite(day.getTime()) && day.toDateString() !== new Date(previous?.sentAt ?? NaN).toDateString();
          const canReact = canSend && mxid && !message.welcomeContact && message.text !== null && message.id.startsWith("$");
          const publicationId = contactCardRoom && peer === message.sender ? message.agentCard?.publicationId : undefined;
          const card = message.contactCard;
          const contactMxid = card?.mxid;
          const relationship = contactMxid ? contactRelationships.get(contactMxid) : undefined;
          const existing = relationship && isEstablishedMatrixContact(relationship);
          const incoming = relationship && isMatrixInvitation(relationship);
          const contactAction = relationship && (existing || incoming) ?
            { label: existing ? "打开聊天" : "查看好友申请", run: () => (existing ? onOpenRoom : onOpenContactRequest)(relationship.id) } : card?.friendCode ? friendsCardAction?.(card.friendCode) : undefined;
          const contactStatus = contactMxid && contactMxid === mxid ? "这是你的名片" : relationship && isMatrixOutgoingRequest(relationship) ? "好友申请已发送" : undefined;
          return <Fragment key={message.id}>
            {startsDay && <div className="im-date matrix-chat-date" data-testid="matrix-chat-date"><span>{matrixChatDay.format(day)}</span></div>}
            <MatrixChatMessage message={message} room={room} mxid={mxid} ownName={ownName} mediaScope={mediaScope} act={act} continued={!isGroup && continuesMatrixMessage(message, previous, startsDay)}
              onOpenSharedAgent={publicationId ? signal => openSharedAgent(publicationId, signal) : undefined}
              sharedContact={card && <MatrixSharedContactCard card={card} action={contactAction} status={contactStatus}
                onAdd={contactMxid && mxid && deviceId && !contactAction && !contactStatus ? async () => {
                  await act({ action: "friend-request", mxid: contactMxid, expectedAccount: mxid, expectedDeviceId: deviceId });
                } : undefined} />}
              onOpenContact={onOpenContact && contactMxids.has(message.sender) ? trigger => onOpenContact(message.sender, trigger) : undefined}
              original={message.replyTo ? messagesById.get(message.replyTo) : undefined} onJump={jumpTo}
               onCopyStatus={setCopyStatus}
              onReply={canReact && draftKey ? () => { updateMatrixDraft(draftKey, { replyTo: message.id }); composerRef.current?.focus({ preventScroll: true }); } : undefined}
              reacting={reacting.has(message.id)} onReact={canReact ? emoji => void react(message.id, emoji) : undefined}
              failedAgent={message.ownTransactionId ? failures.get(message.ownTransactionId) : undefined} />
          </Fragment>;
        })}
        {canSend && outgoing && <ChatBubble incoming={false} label="待发消息" testId="matrix-pending-message">
          <p className="im-pending-chat-text">{outgoing.agentCard ? matrixAgentCardBody(outgoing.agentCard, outgoing.text)
            : outgoing.contactCard ? matrixContactCardBody(outgoing.contactCard, outgoing.text) : outgoing.text}</p>
          <p className="im-message-notice" role="status">等待发送确认</p>
        </ChatBubble>}
      </div>
      {historyStatus !== "latest" && <button type="button" className="im-new-messages matrix-jump-to-latest" data-testid="matrix-jump-to-latest" onClick={event => {
        jumpToLatest();
        if (document.activeElement === event.currentTarget) timeline.current?.focus({ preventScroll: true });
      }}><ArrowDown size={15} aria-hidden="true" />{historyStatus === "new" ? "有新消息" : "回到最新"}</button>}
    </div>
    {reactionError && <p className="im-composer-hint friends-error" role="alert" data-testid="matrix-reaction-error">{reactionError}</p>}
    {copyStatus && <p className="im-composer-hint" role="status" data-testid="matrix-copy-status">{copyStatus}</p>}
    {canSend && mxid && deviceId && draftKey ? <MatrixChatComposer key={deviceId} inputRef={composerRef} roomId={roomId} mxid={mxid} deviceId={deviceId}
      agents={contact ? ownAgents : undefined} shareAgents={cardSharing ? shareAgents : undefined}
      shareContacts={cardSharing ? shareContacts : undefined} contactRoom={Boolean(contactCardRoom)}
      act={act} draft={draft} draftKey={draftKey} mediaDrafts={mediaDrafts}
      original={draft.replyTo ? messagesById.get(draft.replyTo) : undefined}
      onSent={result => {
        jumpToLatest();
        if (result.messages) setChatTimeline(current => ({ messages: result.messages, ownAgentFailures: result.ownAgentFailures ?? current.ownAgentFailures }));
        void loadTimeline();
      }} />
      : <p className="im-composer-hint">{room?.kind === "contact" ? room.peerMembership === "leave" ? "好友会话已结束" : "等待好友确认" : "等待加密会话就绪"}</p>}
  </>;
}
