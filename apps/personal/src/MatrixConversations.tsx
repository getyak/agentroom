import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ChevronRight, LockKeyhole, UserRound, Users } from "lucide-react";
import type { MatrixCommand, MatrixMessage, MatrixRoomSummary, MatrixSnapshot } from "./matrix-contract";
import type { PersonalDesktopBridge } from "./desktop-contract";
import "./friends.css";

export type MatrixAction = (command: MatrixCommand) => Promise<MatrixSnapshot>;

export function useMatrix(bridge?: PersonalDesktopBridge) {
  const [snapshot, setSnapshot] = useState<MatrixSnapshot>();
  const act = useCallback(async (command: MatrixCommand) => {
    if (!bridge?.matrix) throw new Error("此设备没有 Matrix 连接");
    const result = await bridge.matrix(command);
    setSnapshot(result);
    return result;
  }, [bridge]);
  useEffect(() => {
    if (!bridge?.matrix) return;
    const refresh = () => void act({ action: "status" }).catch(() => {
      setSnapshot({ state: "offline", rooms: [], notice: "无法恢复 Matrix 连接" });
    });
    refresh();
    return bridge.onMatrixChanged?.(refresh);
  }, [act, bridge]);
  return { enabled: Boolean(bridge?.matrix), snapshot, act };
}

export function MatrixRoomRow({ room, selected, onOpen }: { room: MatrixRoomSummary; selected?: boolean; onOpen(): void }) {
  return <button type="button" className={`im-chat-row ${selected ? "selected" : ""}`} data-testid="matrix-room-row" onClick={onOpen}>
    <span className="im-avatar im-avatar-group" aria-hidden="true">{room.kind === "group" ? <Users size={20} /> : <UserRound size={20} />}</span>
    <span className="im-row-copy"><strong>{room.title}</strong><small>{room.peerMxid || (room.kind === "group" ? "Matrix 群聊" : "Matrix 私聊")}</small></span>
    <LockKeyhole size={14} className="im-muted" aria-label="端到端加密" />
    <ChevronRight size={16} className="im-muted" aria-hidden="true" />
  </button>;
}

function displayError(error: unknown) {
  const message = error instanceof Error ? error.message : "暂时无法完成操作";
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export function MatrixAccount({ snapshot, act, open }: { snapshot?: MatrixSnapshot; act: MatrixAction; open(roomId: string): void }) {
  const [homeserver, setHomeserver] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [friend, setFriend] = useState("");
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const rooms = snapshot?.rooms ?? [];
  const invitations = rooms.filter(room => room.membership === "invite" || (room.acceptancePending && !room.accepted && room.peerMembership !== "leave"));
  const outgoing = rooms.filter(room => room.membership === "join" && room.kind === "contact" && !room.accepted &&
    !room.acceptancePending && room.peerMembership !== "leave");
  const friends = rooms.filter(room => room.membership === "join" && room.kind === "contact" && room.accepted && room.peerMxid);
  async function run(command: MatrixCommand, complete?: (receipt: MatrixSnapshot) => void) {
    setPending(true); setError("");
    try { const receipt = await act(command); complete?.(receipt); }
    catch (failure) { setError(displayError(failure)); }
    finally { setPending(false); }
  }

  if (!snapshot?.account) return <form className="friends-panel" data-testid="matrix-login" onSubmit={event => {
    event.preventDefault();
    void run({ action: "login", homeserver, username, password }, () => setPassword(""));
  }}>
    <label className="friends-field">Matrix 服务器<input type="url" data-testid="matrix-homeserver" required value={homeserver} onChange={event => setHomeserver(event.target.value)} placeholder="https://matrix.example.org" /></label>
    <label className="friends-field">账号<input data-testid="matrix-username" autoComplete="username" required value={username} onChange={event => setUsername(event.target.value)} /></label>
    <label className="friends-field">密码<input type="password" data-testid="matrix-password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} /></label>
    {error && <p className="friends-error" role="alert">{error}</p>}
    {snapshot?.notice && <p className="friends-notice" role="status">{snapshot.notice}</p>}
    <div className="friends-actions"><button className="friends-button primary" data-testid="matrix-login-submit" disabled={pending}>连接 Matrix</button>
      {snapshot?.state === "offline" && <button type="button" className="friends-text" data-testid="matrix-forget-session" disabled={pending} onClick={() => void run({ action: "logout" })}>退出本机账号</button>}
    </div>
  </form>;

  return <div className="friends-panel" data-testid="matrix-account">
    <div className="friends-row">
      <span><strong>{snapshot.account.mxid}</strong><small>{snapshot.state === "ready" ? "已连接" : snapshot.state === "offline" ? "正在重连" : "正在同步"}</small></span>
      <button className="friends-button" type="button" data-testid="matrix-logout" disabled={pending} onClick={() => void run({ action: "logout" })}>退出</button>
    </div>
    {error && <p className="friends-error" role="alert">{error}</p>}
    <form className="friends-field" onSubmit={event => { event.preventDefault(); void run({ action: "friend-request", mxid: friend }, () => setFriend("")); }}>
      <label className="friends-field">添加好友<input value={friend} onChange={event => setFriend(event.target.value)} placeholder="@朋友:服务器" data-testid="matrix-friend-input" required /></label>
      <div className="friends-actions"><button className="friends-button primary" data-testid="matrix-friend-send" disabled={pending}>发送好友申请</button></div>
    </form>
    {invitations.length > 0 && <section className="friends-list" data-testid="matrix-invitations"><h3>收到的申请</h3>
      {invitations.map(room => <div className="friends-row" data-testid="matrix-invitation" key={room.id}>
        <span><strong>{room.title}</strong><small>{room.kind === "contact" ? "好友申请" : "聊天邀请"} · {room.inviterMxid || room.peerMxid}</small>
          {room.invitationNote && <small>{room.invitationNote}</small>}{!room.encrypted && <small>等待确认加密状态</small>}
        </span>
        <div className="friends-actions">
          <button className="friends-button primary" type="button" data-testid="matrix-accept" disabled={pending || !room.encrypted}
            onClick={() => void run({ action: "accept", roomId: room.id }, () => open(room.id))}>{room.acceptancePending ? "继续确认" : "接受"}</button>
          <button className="friends-text" type="button" data-testid="matrix-reject" disabled={pending}
            onClick={() => void run({ action: "reject", roomId: room.id })}>拒绝</button>
        </div>
      </div>)}
    </section>}
    {outgoing.length > 0 && <section className="friends-list" data-testid="matrix-outgoing"><h3>待确认</h3>{outgoing.map(room => <div key={room.id} className="friends-row">
      <span><strong>{room.title}</strong><small>{room.peerMxid}</small></span>
      <button type="button" className="friends-text" disabled={pending} onClick={() => void run({ action: "leave", roomId: room.id })}>撤回</button>
    </div>)}</section>}
    {friends.length > 0 && <>
      <section className="friends-list"><h3>好友</h3>{friends.map(room => <div className="friends-row" key={room.id}>
        <MatrixRoomRow room={room} onOpen={() => open(room.id)} />
        <button type="button" className="friends-text" data-testid="matrix-friend-remove" disabled={pending}
          onClick={() => void run({ action: "leave", roomId: room.id })}>移除</button>
      </div>)}</section>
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
  </div>;
}

export function MatrixChat({ roomId, room, mxid, act, onBack, bridge }: {
  roomId: string; room?: MatrixRoomSummary; mxid?: string; act: MatrixAction; onBack(): void; bridge?: PersonalDesktopBridge;
}) {
  const [messages, setMessages] = useState<MatrixMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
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
  return <>
    <header className="im-header im-conversation-header">
      <button className="im-icon" type="button" aria-label="返回聊天列表" data-testid="matrix-chat-back" onClick={onBack}><ArrowLeft size={20} /></button>
      <span className="im-header-copy"><strong>{room?.title || "正在同步会话"}</strong><small>{room?.peerMxid || (room?.encrypted ? "端到端加密" : "Matrix")}</small></span>
    </header>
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
