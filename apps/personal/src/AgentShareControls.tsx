import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link2, ShieldCheck } from "lucide-react";
import { api, key, RequestError } from "./api";
import { FriendsSignIn } from "./FriendsSignIn";
import { ShareField } from "./FriendShare";
import { desktopBridge } from "./native";
import type { Contact } from "./types";

type Audience = "friend" | "email" | "public";
type Card = { id: string; localAgentId: string; name: string; audience: Audience; recipient?: string; url: string };
type Account = { enabled: boolean; cardProfiles?: boolean; auth?: { available: boolean; signedIn: boolean }; relationships: { person: { code: string; name: string }; state: string }[] };
export type VisitorRequest = { id: string; requestId: string; cardId: string; agentName: string; localAgentId: string; nickname: string; text: string; status: string; expiresAt?: number };
type Decision = "once" | "1d" | "7d" | "30d" | "deny";

const action = <T,>(name: string, fields = {}) => api<T>("/friends", { action: name, ...fields });
const describe = (error: unknown) => error instanceof Error ? error.message : "暂时无法连接，请重试。";
const audiences: Record<Audience, string> = { friend: "指定好友", email: "指定邮箱", public: "持链接的访客" };
const choices: { value: Decision; label: string }[] = [
  { value: "once", label: "允许本次对话" }, { value: "1d", label: "允许 1 天" }, { value: "7d", label: "允许 7 天" },
  { value: "30d", label: "允许 30 天" }, { value: "deny", label: "不允许" },
];

export function canOpenAgentSharing(contact: Contact | undefined): contact is Contact {
  return Boolean(contact?.kind === "agent" && contact.binding?.type === "local" &&
    ["codex", "pi"].includes(contact.binding.localAgentId) && contact.added !== false &&
    !contact.systemRole && !contact.externalGuest && !contact.groupLegacy);
}

export function AgentShareControls({ contact, openConfiguration }: { contact: Contact; openConfiguration: () => void }) {
  const [account, setAccount] = useState<Account>();
  const [cards, setCards] = useState<Card[]>([]);
  const [audience, setAudience] = useState<Audience>("friend");
  const [friend, setFriend] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState(contact.name);
  const [description, setDescription] = useState("");
  const [includeModel, setIncludeModel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmation, setConfirmation] = useState<string>();
  const pending = useRef<{ fingerprint: string; clientId: string }>(null);
  const busyRef = useRef(false);
  const loadCards = useCallback(async () => {
    const result = await action<{ cards: Card[] }>("card-list");
    setCards(result.cards.filter(card => card.localAgentId === contact.id));
  }, [contact.id]);

  useEffect(() => {
    let live = true;
    void api<Account>("/friends").then(result => {
      if (!live) return;
      setAccount(result);
      if (result.auth?.signedIn) return loadCards();
    }).catch(error => { if (live) setError(describe(error)); });
    return () => { live = false; };
  }, [loadCards]);

  const run = async (perform: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try { await perform(); }
    catch (error) { setError(describe(error)); }
    finally { busyRef.current = false; setBusy(false); }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const recipient = audience === "friend" ? friend : audience === "email" ? email.trim() : undefined;
      const fields = { localAgentId: contact.id, name: name.trim(), description: description.trim(), audience,
        ...(recipient && { recipient }), ...(account?.cardProfiles && { includeModel }) };
      const fingerprint = JSON.stringify(fields);
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, clientId: key() };
      const { card, url } = await action<{ card: Card; url: string }>("card-create", { ...fields, clientId: pending.current.clientId });
      pending.current = null;
      setCards(current => [{ ...card, url }, ...current.filter(item => item.id !== card.id)]);
      setNotice("分享链接已准备好");
    });
  };
  const ready = contact.availability === "ready" && contact.execution?.runtime?.protocol !== "acp";
  const friends = account?.relationships.filter(relationship => relationship.state === "accepted") || [];
  return <div className="friends-panel im-agent-sharing" data-testid="im-agent-sharing">
    <div className="im-agent-sharing-lede"><Link2 size={18} /><p>朋友打开名片后可以在网页或 Mac 和 {contact.name} 聊天。</p></div>
    {error && <p className="friends-error" role="alert" data-testid="im-agent-sharing-error">{error}</p>}
    {!account && !error && <p role="status">正在读取分享设置…</p>}
    {!ready && <div className="im-callout" data-testid="im-agent-sharing-setup">
      <p>{contact.configurationError || "请先在本机配置可用于分享对话的模型。"}</p>
      <button type="button" className="im-secondary" onClick={openConfiguration}>打开模型设置</button>
    </div>}
    {account?.enabled === false && <p>请先连接 AgentRoom 好友服务。</p>}
    {account?.enabled && !account.auth?.signedIn && <FriendsSignIn<Account> ownerName="" available={Boolean(account.auth?.available)} onSignedIn={state => {
      setAccount(state);
      void loadCards().catch(error => setError(describe(error)));
    }} />}
    {account?.auth?.signedIn && ready && <form className="friends-form im-agent-sharing-form" onSubmit={submit}>
      <fieldset><legend>谁可以打开</legend>
        {(Object.keys(audiences) as Audience[]).map(value => <label key={value}>
          <input type="radio" name="agent-share-audience" checked={audience === value} onChange={() => setAudience(value)} data-testid={`im-agent-sharing-${value}`} />
          {audiences[value]}
        </label>)}
      </fieldset>
      {audience === "friend" && <label className="friends-field">好友<select value={friend} required onChange={event => setFriend(event.target.value)} data-testid="im-agent-sharing-friend-select">
        <option value="">{friends.length ? "选择一位好友" : "暂无好友，可改用邮箱邀请"}</option>
        {friends.map(({ person }) => <option key={person.code} value={person.code}>{person.name}</option>)}
      </select></label>}
      {audience === "email" && <label className="friends-field">朋友的邮箱<input type="email" value={email} required maxLength={254} onChange={event => setEmail(event.target.value)} data-testid="im-agent-sharing-email-input" /></label>}
      <label className="friends-field">名片名称<input value={name} required maxLength={64} onChange={event => setName(event.target.value)} data-testid="im-agent-sharing-name" /></label>
      <label className="friends-field">名片简介（选填）<textarea value={description} maxLength={300} rows={2} placeholder="朋友可以找它聊些什么？" onChange={event => setDescription(event.target.value)} data-testid="im-agent-sharing-description" /></label>
      {account.cardProfiles && <fieldset><legend>名片资料</legend>
        <p className="friends-muted">头像、接入方式和公开简介会显示在名片上。</p>
        <label><input type="checkbox" checked={includeModel} onChange={event => setIncludeModel(event.target.checked)} data-testid="im-agent-sharing-model" />显示当前模型和思考深度</label>
      </fieldset>}
      <p className="friends-muted">{audience === "public" ? "访客无需登录。第一次发消息时，你会在「审批」里收到请求。" : "朋友验证受邀账号后可以直接开始聊天。"}</p>
      <button type="submit" className="im-primary" disabled={busy || !name.trim() || audience === "friend" && !friend || audience === "email" && !email.trim()} data-testid="im-agent-sharing-create">创建分享链接</button>
    </form>}
    {cards.length > 0 && <section className="im-agent-sharing-links">
      <h3>已分享的链接</h3>
      {cards.map(card => <div key={card.id} className="friends-card">
        <ShareField label={`${card.name} · ${audiences[card.audience]}`} value={card.url} testId={`im-agent-sharing-link-${card.id}`} onCopied={setNotice} />
        {confirmation === card.id ? <div className="friends-actions"><p>撤销后，访客无法继续通过这条链接聊天。</p>
          <button type="button" className="friends-button" disabled={busy} onClick={() => void run(async () => {
            await action("card-revoke", { cardId: card.id });
            setCards(current => current.filter(item => item.id !== card.id));
            setConfirmation(undefined);
          })} data-testid="im-agent-sharing-revoke-confirm">确认撤销</button>
          <button type="button" className="friends-text" onClick={() => setConfirmation(undefined)}>取消</button>
        </div> : <button type="button" className="friends-text" onClick={() => setConfirmation(card.id)} data-testid="im-agent-sharing-revoke">撤销链接</button>}
      </div>)}
    </section>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}

export function useVisitorApprovals(enabled: boolean, viewingInbox: boolean) {
  const [requests, setRequests] = useState<VisitorRequest[]>([]);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    if (!enabled) { setRequests([]); return; }
    try {
      const result = await action<{ requests: VisitorRequest[] }>("card-inbox");
      if (version === generation.current) setRequests(Array.isArray(result?.requests) ? result.requests : []);
    } catch (error) {
      if (version === generation.current && error instanceof RequestError && [401, 403].includes(error.status)) setRequests([]);
    }
  }, [enabled]);

  const invalidate = useCallback((accountChanged = false) => {
    if (accountChanged) {
      generation.current++;
      setRequests([]);
    }
    void refresh();
  }, [refresh]);

  useEffect(() => {
    void refresh();
    if (!enabled) return;
    const desktop = desktopBridge();
    const unsubscribe = desktop?.onChanged(event => { if (event?.agentCardInbox) invalidate(event.friendsAccountChanged); });
    const visible = () => { if (!document.hidden) void refresh(); };
    const timer = desktop && !viewingInbox ? undefined : window.setInterval(visible, 8000);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      generation.current++;
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [enabled, invalidate, refresh, viewingInbox]);

  return { requests: enabled ? requests : [], refresh, invalidate };
}

export function VisitorApproval({ request, refresh }: { request: VisitorRequest; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const decide = async (decision: Decision) => {
    setBusy(true);
    setError("");
    try {
      await action("card-decide", { conversationId: request.id, requestId: request.requestId, decision });
      await refresh();
    } catch (error) { setError(describe(error)); }
    finally { setBusy(false); }
  };
  return <section className="friends-panel friends-card im-visitor-approval" data-testid="im-agent-visitor-approval">
    <h3><ShieldCheck size={18} />访客请求与 {request.agentName} 对话</h3>
    <p className="friends-muted">{request.nickname}</p>
    <blockquote>{request.text}</blockquote>
    {request.status === "pending" && <><p className="friends-muted">本次对话最多持续 1 小时。</p>
      <div className="friends-actions">{choices.map(choice => <button type="button" key={choice.value} disabled={busy}
        className={choice.value === "once" ? "im-primary" : "im-secondary"} onClick={() => void decide(choice.value)}
        data-testid={`im-agent-visitor-${choice.value}`}>{choice.label}</button>)}</div></>}
    {request.status === "allowed" && <div className="friends-actions">
      <p role="status">已允许{request.expiresAt ? `，至 ${new Date(request.expiresAt).toLocaleString()}` : ""}</p>
      <button type="button" className="im-secondary" disabled={busy} onClick={() => void decide("deny")} data-testid="im-agent-visitor-withdraw">撤销允许</button>
    </div>}
    {request.status === "denied" && <p role="status">已拒绝</p>}
    {error && <p className="friends-error" role="alert">{error}</p>}
  </section>;
}
