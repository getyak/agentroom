import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ChevronRight, LockKeyhole, UserRound, Users } from "lucide-react";
import { isMatrixInvitation, isMatrixOutgoingRequest, type MatrixCommand, type MatrixMessage, type MatrixRoomSummary, type MatrixSnapshot } from "./matrix-contract";
import type { PersonalDesktopBridge } from "./desktop-contract";
import { MatrixAgents, MatrixGroupAgentPanel, type MatrixAgentTarget } from "./MatrixAgents";
import { Avatar } from "./ContactAvatar";
import { FederatedAgentSelector } from "./FederatedAgentCards";
import { defaultFederatedAgentSelections, type FederatedAgentCandidate, type FederatedAgentConversation, type FederatedAgentSelection, type FederatedApproval } from "./federated-agent-contract";
import type { Contact } from "./types";
import "./friends.css";

export type MatrixAction = (command: MatrixCommand) => Promise<MatrixSnapshot>;

export function useMatrix(bridge?: PersonalDesktopBridge) {
  const [snapshot, setSnapshot] = useState<MatrixSnapshot>();
  const [agentInbox, setAgentInbox] = useState<{ mxid: string; rows: FederatedAgentConversation[] }>();
  const [agentApprovals, setAgentApprovals] = useState<{ mxid: string; rows: FederatedApproval[] }>();
  const act = useCallback(async (command: MatrixCommand) => {
    if (!bridge?.matrix) throw new Error("此设备没有 Matrix 连接");
    const result = await bridge.matrix(command);
    setSnapshot(result);
    if (!result.account) setAgentApprovals(undefined);
    else if (result.agentApprovals) setAgentApprovals({ mxid: result.account.mxid, rows: result.agentApprovals });
    if (!result.account) setAgentInbox(undefined);
    else if (result.agentConversations) setAgentInbox({ mxid: result.account.mxid, rows: result.agentConversations });
    return result;
  }, [bridge]);
  const signedIn = Boolean(snapshot?.account);
  useEffect(() => {
    if (!bridge?.matrix) return;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try { await act({ action: "status" }); }
      catch { setSnapshot({ state: "offline", rooms: [], notice: "无法恢复 Matrix 连接" }); }
      finally { inFlight = false; }
    };
    const update = () => void refresh();
    if (!signedIn) update();
    const unsubscribe = bridge.onMatrixChanged?.(update);
    const timer = signedIn ? window.setInterval(() => { if (!document.hidden) update(); }, 10000) : undefined;
    return () => { unsubscribe?.(); window.clearInterval(timer); };
  }, [act, bridge, signedIn]);
  return { enabled: Boolean(bridge?.matrix), snapshot, act,
    agentApprovals: agentApprovals && agentApprovals.mxid === snapshot?.account?.mxid ? agentApprovals.rows : [],
    agentConversations: agentInbox && agentInbox.mxid === snapshot?.account?.mxid ? agentInbox.rows : [] };
}

export function MatrixRoomRow({ room, selected, onOpen }: { room: MatrixRoomSummary; selected?: boolean; onOpen(): void }) {
  return <button type="button" className={`im-chat-row ${selected ? "selected" : ""}`} data-testid="matrix-room-row" onClick={onOpen}>
    <span className="im-avatar im-avatar-group" aria-hidden="true">{room.kind === "group" ? <Users size={20} /> : <UserRound size={20} />}</span>
    <span className="im-row-copy"><strong>{room.title}</strong><small>{room.peerMxid || (room.kind === "group" ? "Matrix 群聊" : "Matrix 私聊")}</small></span>
    <LockKeyhole size={14} className="im-muted" aria-label="端到端加密" />
    <ChevronRight size={16} className="im-muted" aria-hidden="true" />
  </button>;
}

export function MatrixAgentRow({ conversation, peer, selected, onOpen }: {
  conversation: FederatedAgentConversation; peer?: string; selected: boolean; onOpen(): void;
}) {
  const { name, publicationId, avatar } = conversation;
  return <button type="button" className={`im-chat-row ${selected ? "selected" : ""}`} data-testid="matrix-agent-chat-row" onClick={onOpen}>
    <Avatar contact={{ id: publicationId, kind: "agent", name, color: avatar?.palette ?? "teal", avatar }} size="small" />
    <span className="im-row-copy"><strong>{name}</strong><small>{peer || "好友的 Agent"}</small></span>
    <ChevronRight size={16} className="im-muted" aria-hidden="true" />
  </button>;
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
    {candidates.length > 0 && <>
      <FederatedAgentSelector candidates={candidates} selections={selections} onChange={setEdited} disabled={pending} />
      <small>核验身份后展示选中的 Agent。实际调用权限需要另行确认。</small>
    </>}
    <div className="friends-actions">
      <button className="friends-button primary" type="button" data-testid="matrix-accept" disabled={pending || !room.encrypted}
        onClick={() => respond({ action: "accept", roomId: room.id, ...(candidates.length ? {
          agentSelections: selections.flatMap(selection => {
            const candidate = candidates.find(agent => agent.agentId === selection.agentId);
            return candidate ? [{ ...selection, visibilityVersion: candidate.visibilityVersion }] : [];
          }), ...(edited ? { agentSelectionsEdited: true } : {})
        } : {}) })}>{room.acceptancePending ? "继续确认" : room.kind === "group" ? "加入群聊" : "接受"}</button>
      <button className="friends-text" type="button" data-testid="matrix-reject" disabled={pending}
        onClick={() => respond({ action: "reject", roomId: room.id, approvalMembership: room.membership === "join" ? "join" : "invite" })}>拒绝</button>
    </div>
  </div>;
}

export function MatrixAccount({ snapshot, act, open, localContacts }: {
  snapshot?: MatrixSnapshot; act: MatrixAction; open(roomId: string): void; localContacts: readonly Contact[];
}) {
  const [homeserver, setHomeserver] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [registering, setRegistering] = useState(false);
  const [friend, setFriend] = useState("");
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [openingInvitation, setOpeningInvitation] = useState<string>();
  const rooms = snapshot?.rooms ?? [];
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
  const friends = rooms.filter(room => room.membership === "join" && room.kind === "contact" && room.accepted && room.peerMxid && !room.primaryContactRoomId);
  const departedChats = rooms.filter(room => room.contactHistoryAvailable && !room.primaryContactRoomId);
  const unfinishedRemovals = [...new Map(rooms.filter(room => room.contactRemovalPending).map(room => [room.peerMxid, room])).values()];
  async function run(command: MatrixCommand, complete?: (receipt: MatrixSnapshot) => void) {
    setPending(true); setError("");
    try { const receipt = await act(command); complete?.(receipt); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }

  if (!snapshot?.account) return <form className="friends-panel" data-testid="matrix-login" onSubmit={event => {
    event.preventDefault();
    void run({ action: registering ? "register" : "login", homeserver, username, password }, () => setPassword(""));
  }}>
    <label className="friends-field">Matrix 服务器<input type="url" data-testid="matrix-homeserver" required value={homeserver} onChange={event => setHomeserver(event.target.value)} placeholder="https://matrix.example.org" /></label>
    <label className="friends-field">{registering ? "用户名" : "账号"}<input data-testid="matrix-username" autoComplete="username" required value={username} onChange={event => setUsername(event.target.value)} /></label>
    <label className="friends-field">密码<input type="password" data-testid="matrix-password" autoComplete={registering ? "new-password" : "current-password"} required value={password} onChange={event => setPassword(event.target.value)} /></label>
    {error && <p className="friends-error" role="alert">{error}</p>}
    {snapshot?.notice && <p className="friends-notice" role="status">{snapshot.notice}</p>}
    <div className="friends-actions"><button className="friends-button primary" data-testid="matrix-login-submit" disabled={pending}>{registering ? "注册" : "连接 Matrix"}</button>
      <button type="button" className="friends-text" data-testid="matrix-register-toggle" disabled={pending}
        onClick={() => { setRegistering(!registering); setPassword(""); setError(""); }}>{registering ? "已有账号" : "创建账号"}</button>
      {snapshot?.state === "offline" && <button type="button" className="friends-text" data-testid="matrix-forget-session" disabled={pending} onClick={() => void run({ action: "logout" })}>退出本机账号</button>}
    </div>
  </form>;

  return <div className="friends-panel" data-testid="matrix-account">
    <div className="friends-row">
      <span><strong>{snapshot.account.mxid}</strong><small>{snapshot.state === "ready" ? "已连接" : snapshot.state === "offline" ? "正在重连" : "正在同步"}</small></span>
      <button className="friends-button" type="button" data-testid="matrix-logout" disabled={pending} onClick={() => void run({ action: "logout" })}>退出</button>
    </div>
    <MatrixKeyFiles key={snapshot.account.mxid} act={act} disabled={pending} />
    {error && <p className="friends-error" role="alert">{error}</p>}
    <form className="friends-field" onSubmit={event => { event.preventDefault(); void run({ action: "friend-request", mxid: friend }, () => setFriend("")); }}>
      <label className="friends-field">添加好友<input value={friend} onChange={event => setFriend(event.target.value)} placeholder="@朋友:服务器" data-testid="matrix-friend-input" required /></label>
      <div className="friends-actions"><button className="friends-button primary" data-testid="matrix-friend-send" disabled={pending}>发送好友申请</button></div>
    </form>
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
      <section className="friends-list"><h3>好友</h3>{friends.map(room => {
        const otherChats = rooms.filter(item => item.primaryContactRoomId === room.id && (item.accepted || item.contactHistoryAvailable) && item.membership === "join");
        return <div key={room.id}>
          <div className="friends-row">
            <MatrixRoomRow room={room} onOpen={() => open(room.id)} />
            <button type="button" className="friends-text" data-testid="matrix-friend-remove" disabled={pending}
              onClick={() => void run({ action: "friend-remove", roomId: room.id })}>移除</button>
          </div>
          {otherChats.length > 0 && <details className="friends-card">
            <summary data-testid="matrix-contact-history-open">其他会话</summary>
            {otherChats.map(item => <button type="button" className="friends-text" key={item.id} data-testid="matrix-contact-history"
              onClick={() => open(item.id)}>{new Date(item.updatedAt).toLocaleString()} 的会话</button>)}
          </details>}
        </div>;
      })}</section>
      <details className="friends-card"><summary>建立群聊</summary><form className="friends-field" onSubmit={event => {
        event.preventDefault(); void run({ action: "group-create", title, members }, receipt => { if (receipt.activeRoomId) open(receipt.activeRoomId); });
      }}><label className="friends-field">群名称<input data-testid="matrix-group-title" required value={title} onChange={event => setTitle(event.target.value)} /></label>
        <fieldset className="friends-options"><legend>邀请好友</legend>{friends.map(room => <label key={room.id}>
          <input type="checkbox" data-testid="matrix-group-member" checked={members.includes(room.peerMxid!)}
            onChange={event => setMembers(old => event.target.checked ? [...old, room.peerMxid!] : old.filter(member => member !== room.peerMxid))} />
          {room.title}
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

export function MatrixChat({ roomId, room, mxid, act, onBack, onOpenAgent, onOpenRoom, onImported, bridge }: {
  roomId: string; room?: MatrixRoomSummary; mxid?: string; act: MatrixAction; onBack(): void;
  onOpenAgent(target: MatrixAgentTarget): void; onOpenRoom(roomId: string): void; onImported(contactId: string): void; bridge?: PersonalDesktopBridge;
}) {
  const [messages, setMessages] = useState<MatrixMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [groupAgentsOpen, setGroupAgentsOpen] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ text: string; transactionId: string } | undefined>(undefined);
  const timeline = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    const load = () => void act({ action: "timeline", roomId }).then(result => {
      if (active) setMessages(result.messages ?? []);
    }, () => {});
    load();
    const unsubscribe = bridge?.onMatrixChanged?.(load);
    return () => { active = false; unsubscribe?.(); };
  }, [act, bridge, roomId]);
  useEffect(() => { if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight; }, [messages.at(-1)?.id]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!draft.trim() || pending) return;
    const request = attempt.current?.text === draft ? attempt.current : { text: draft, transactionId: crypto.randomUUID() };
    attempt.current = request;
    setPending(true); setError("");
    try {
      const result = await act({ action: "send", roomId, ...request });
      setMessages(result.messages ?? []);
      setDraft(current => current === request.text ? "" : current);
      attempt.current = undefined;
    } catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }

  const canSend = room?.membership === "join" && room.encrypted && (room.kind !== "contact" || room.accepted);
  const verification = room?.verification;
  const verify = async (command: MatrixCommand) => {
    setError("");
    try { await act(command); }
    catch (failure) { setError(displayError(failure)); }
  };
  return <>
    <header className="im-header im-conversation-header">
      <button className="im-icon" type="button" aria-label="返回聊天列表" data-testid="matrix-chat-back" onClick={onBack}><ArrowLeft size={20} /></button>
      <span className="im-header-copy"><strong>{room?.title || "正在同步会话"}</strong><small>{room?.peerMxid || (room?.encrypted ? "端到端加密" : "Matrix")}</small></span>
      {canSend && room?.kind === "group" && <div className="im-header-actions">
        <button className="im-text-button" type="button" aria-haspopup="dialog" data-testid="matrix-group-agent-open" onClick={() => setGroupAgentsOpen(true)}>群 Agent</button>
      </div>}
    </header>
    {canSend && room?.kind === "contact" && <div className="friends-panel matrix-verification" data-testid="matrix-verification">
      {verification?.phase === "verified" ? <small>加密身份已验证</small> :
        verification?.phase === "compare" ? <section className="friends-card">
          <strong>和对方核对验证码</strong>
          {verification.emoji && <p aria-label="表情验证码">{verification.emoji.map(([emoji]) => emoji).join(" ")}</p>}
          {verification.decimal && <p aria-label="数字验证码">{verification.decimal.join("　")}</p>}
          <div className="friends-actions">
            <button className="friends-button primary" type="button" data-testid="matrix-verify-match" onClick={() => void verify({ action: "verify-reply", roomId, flowId: verification.flowId, comparisonId: verification.comparisonId, matches: true })}>一致</button>
            <button className="friends-text" type="button" data-testid="matrix-verify-mismatch" onClick={() => void verify({ action: "verify-reply", roomId, flowId: verification.flowId, comparisonId: verification.comparisonId, matches: false })}>不一致</button>
          </div>
        </section> : <details>
          <summary data-testid="matrix-verify-open">{verification?.phase === "offer" ? "收到核验请求" : "核验加密身份"}</summary>
          {verification?.phase === "waiting" ? <p>等待对方完成核验</p> :
            <button className="friends-button" type="button" data-testid={verification?.phase === "offer" ? "matrix-verify-accept" : "matrix-verify-start"}
              onClick={() => void verify(verification?.phase === "offer"
                ? { action: "verify-accept", roomId, flowId: verification.flowId } : { action: "verify-start", roomId })}>
              {verification?.phase === "offer" ? "接受核验" : "发起核验"}
            </button>}
          {(verification?.phase === "offer" || verification?.phase === "waiting") && <button className="friends-text" type="button"
            data-testid="matrix-verify-cancel" onClick={() => void verify({ action: "verify-cancel", roomId, flowId: verification.flowId })}>取消</button>}
          <div className="friends-actions"><button className="friends-button" type="button" data-testid="matrix-verify-setup"
            onClick={() => void verify({ action: "verify-setup", roomId })}>启用加密身份</button></div>
        </details>}
    </div>}
    {canSend && room?.kind === "contact" && verification?.phase === "verified" && <MatrixAgents roomId={roomId} act={act} bridge={bridge} onImported={onImported}
      onOpenAgent={card => onOpenAgent({ roomId, publicationId: card.publicationId, targetKey: card.targetKey, name: card.name, avatar: card.avatar })} />}
    {canSend && room?.kind === "group" && groupAgentsOpen && <MatrixGroupAgentPanel roomId={roomId} act={act} bridge={bridge}
      onClose={() => setGroupAgentsOpen(false)} onOpenAgent={onOpenAgent} onOpenRoom={onOpenRoom} />}
    <div className="im-timeline friends-messages" ref={timeline} data-testid="matrix-timeline" aria-live="polite">
      {messages.map(message => <article key={message.id} className={`friends-message ${message.sender === mxid ? "mine" : ""}`} data-testid="matrix-message">
        <small>{message.sender}</small>
        <span>{message.text ?? "正在等待解密密钥"}</span>
        <time dateTime={new Date(message.sentAt).toISOString()}>{new Date(message.sentAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
      </article>)}
    </div>
    {error && <p className="im-error" role="alert">{error}</p>}
    {canSend ? <form className="im-composer" onSubmit={event => void send(event)}>
      <textarea aria-label="消息" data-testid="matrix-composer" value={draft} onChange={event => setDraft(event.target.value)} rows={2} />
      <button className="im-primary" data-testid="matrix-send" disabled={pending || !draft.trim()}>发送</button>
    </form> : <p className="im-composer-hint">{room?.kind === "contact" ? room.peerMembership === "leave" ? "好友会话已结束" : "等待好友确认" : "等待加密会话就绪"}</p>}
  </>;
}
