import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Cable, Link2, RotateCw, ShieldCheck } from "lucide-react";
import { api, key, RequestError } from "./api";
import { AgentShareGuideEditor, shareGuideSnapshot, type AgentShareGuide, type AgentShareGuideDraft } from "./AgentShareOnboarding";
import { AgentCardIdentity, ownedAgentCardPortrait } from "./SharedAgentProfile";
import { contactDescription } from "./contact-presence";
import type { FriendsProvider } from "./friends-provider";
import { FriendsSignIn } from "./FriendsSignIn";
import { ShareField } from "./FriendShare";
import { desktopBridge } from "./native";
import { agentShareDate, AgentShareStatusDetails, type AgentShareManagement } from "./AgentShareStatus";
import type { Contact } from "./types";

type Audience = "friend" | "email" | "public";
type Card = { id: string; localAgentId: string; name: string; audience: Audience; recipient?: string; onboarding?: AgentShareGuide; url: string; expiresAt?: number; expired?: boolean; requiresApproval?: boolean; management?: AgentShareManagement; renewable?: true };
type Account = { enabled: boolean; origin?: string; profile?: { code: string } | null; cardProfiles?: boolean; cardNameLimit?: number; cardShareExpiration?: boolean; cardShareApproval?: boolean; cardShareOnboarding?: boolean; cardOwnedShares?: boolean; cardShareRenewal?: boolean; auth?: { available: boolean; signedIn: boolean; providers?: FriendsProvider[] }; relationships: { person: { code: string; name: string }; state: string }[] };
const renewalDays = { "1d": 1, "7d": 7, "30d": 30 } as const;
const emptyGuide = (): AgentShareGuideDraft => ({ welcome: "", starters: ["", "", ""], motion: {} });
type RenewalDraft = { cardId: string; expectedExpiresAt: number; shareDuration: keyof typeof renewalDays; clientId: string };
export type VisitorRequest = { id: string; requestId: string; cardId: string; agentName: string; localAgentId: string; nickname: string; text: string; status: string; expiresAt?: number; requestedAt?: number; decision?: Decision | null };
type Decision = "once" | "1d" | "7d" | "30d" | "deny";

const action = <T,>(name: string, fields = {}) => api<T>("/friends", { action: name, ...fields });
const describe = (error: unknown) => error instanceof Error ? error.message : "暂时无法连接，请重试。";
const audiences: Record<Audience, string> = { friend: "指定好友", email: "指定邮箱", public: "持链接的访客" };
const connectionLabels = { checking: "正在连接", connected: "已连接", unconfigured: "未配置", failed: "连接失败" };
const friendsSetup = "https://github.com/getyak/agentroom/blob/main/docs/personal/friends.md#启动服务";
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
  const [connectionError, setConnectionError] = useState("");
  const [connectionCheck, setConnectionCheck] = useState(0);
  const [cards, setCards] = useState<Card[]>([]);
  const [linksPending, setLinksPending] = useState(false);
  const [audience, setAudience] = useState<Audience>("friend");
  const [friend, setFriend] = useState("");
  const [email, setEmail] = useState("");
  const name = contact.name.trim();
  const originalDescription = contact.card?.description ?? contactDescription(contact).trim();
  const [editedDescription, setEditedDescription] = useState<string>();
  const [guide, setGuide] = useState(emptyGuide);
  const description = (account?.cardShareOnboarding ? editedDescription ?? originalDescription : originalDescription).trim();
  const onboarding = account?.cardShareOnboarding ? shareGuideSnapshot(guide) : undefined;
  const starters = onboarding?.starters ?? [];
  const repeatedStarters = new Set(starters).size !== starters.length;
  const [includeModel, setIncludeModel] = useState(false);
  const [shareDuration, setShareDuration] = useState("");
  const [requireApproval, setRequireApproval] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [createdId, setCreatedId] = useState<string>();
  const [confirmation, setConfirmation] = useState<string>();
  const [renewal, setRenewal] = useState<RenewalDraft>();
  const createdLink = useRef<HTMLDivElement>(null);
  const pending = useRef<{ fingerprint: string; clientId: string }>(null);
  const busyRef = useRef(false);
  const accountGeneration = useRef(0);
  const loadCards = useCallback(async (current: Account) => {
    const result = await action<{ cards: Card[] }>("card-list", current.cardOwnedShares ? {
      management: true, ...(current.profile?.code && { expectedProfileCode: current.profile.code }),
    } : {});
    return result.cards.filter(card => card.localAgentId === contact.id);
  }, [contact.id]);

  const recheck = useCallback(() => {
    accountGeneration.current++;
    pending.current = null;
    busyRef.current = false;
    setBusy(false);
    setLinksPending(false);
    setConnectionError("");
    setError("");
    setNotice("");
    setConfirmation(undefined);
    setRenewal(undefined);
    setCreatedId(undefined);
    setAccount(undefined);
    setCards([]);
    setFriend("");
    setEmail("");
    setEditedDescription(undefined);
    setGuide(emptyGuide());
    setConnectionCheck(current => current + 1);
  }, []);

  useEffect(() => {
    const unsubscribe = desktopBridge()?.onChanged(event => {
      if (event?.friendsAccountChanged) recheck();
    });
    return () => { accountGeneration.current++; unsubscribe?.(); };
  }, [recheck]);

  useEffect(() => {
    const generation = accountGeneration.current;
    let mounted = true;
    const live = () => mounted && generation === accountGeneration.current;
    void api<Account>("/friends").then(async result => {
      if (!live()) return;
      setAccount(result);
      if (result.auth?.signedIn) {
        setLinksPending(true);
        try {
          const saved = await loadCards(result);
          if (live()) setCards(saved);
        } catch (error) { if (live()) setError(describe(error)); }
        finally { if (live()) setLinksPending(false); }
      }
    }, error => { if (live()) setConnectionError(describe(error)); });
    return () => { mounted = false; };
  }, [connectionCheck, loadCards, recheck]);

  useEffect(() => {
    if (createdId) createdLink.current?.scrollIntoView({ block: "nearest" });
  }, [createdId]);

  const run = async (perform: (live: () => boolean) => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const generation = accountGeneration.current;
    const live = () => generation === accountGeneration.current;
    try { await perform(live); }
    catch (error) { if (live()) setError(describe(error)); }
    finally { if (live()) { busyRef.current = false; setBusy(false); } }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (repeatedStarters) return;
    void run(async live => {
      const recipient = audience === "friend" ? friend : audience === "email" ? email.trim() : undefined;
      const fields = { localAgentId: contact.id, name, description, audience,
        ...(recipient && { recipient }), ...(account?.cardProfiles && { includeModel }),
        ...(onboarding && { onboarding }),
        ...(account?.cardShareExpiration && shareDuration && { shareDuration }),
        ...(account?.cardShareApproval && audience !== "public" && requireApproval && { requireApproval: true }) };
      const fingerprint = JSON.stringify(fields);
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, clientId: key() };
      const { card, url } = await action<{ card: Card; url: string }>("card-create", { ...fields, clientId: pending.current.clientId });
      if (!live()) return;
      if (fields.requireApproval && !card.requiresApproval) throw new Error("暂时无法确认这条分享的审批规则，请重试。");
      if (onboarding && JSON.stringify(onboarding) !== JSON.stringify(card.onboarding)) {
        throw new Error("暂时无法确认名片引导已保存，请重试。");
      }
      pending.current = null;
      setCards(current => [{ ...card, url }, ...current.filter(item => item.id !== card.id)]);
      setCreatedId(card.id);
      setNotice("链接已创建");
      if (account?.cardOwnedShares) {
        const saved = await loadCards(account).catch(() => undefined);
        if (saved && live()) setCards(saved);
      }
    });
  };
  const confirmRenewal = (draft: RenewalDraft) => {
    const expectedProfileCode = account?.profile?.code;
    if (!account || !expectedProfileCode) return;
    void run(async live => {
      let applied: { cardId: string; expiresAt: number; previousExpiresAt: number };
      try {
        ({ renewal: applied } = await action<{ renewal: typeof applied }>("card-renew", {
          ...draft, localAgentId: contact.id, expectedProfileCode,
        }));
      } catch (error) {
        if (!live()) return;
        if (error instanceof RequestError && error.status === 409) {
          const saved = await loadCards(account).catch(() => undefined);
          if (live() && saved) {
            setCards(saved);
            setRenewal(undefined);
          }
        }
        throw error;
      }
      if (!live()) return;
      if (applied.cardId !== draft.cardId || applied.previousExpiresAt !== draft.expectedExpiresAt ||
          applied.expiresAt !== draft.expectedExpiresAt + renewalDays[draft.shareDuration] * 86_400_000) {
        throw new Error("暂时无法确认续期回执，请重试。");
      }
      const saved = await loadCards(account).catch(() => undefined);
      if (!live()) return;
      if (saved) setCards(saved);
      else setCards(current => current.map(card => card.id === draft.cardId && card.expiresAt === draft.expectedExpiresAt
        ? { ...card, expiresAt: applied.expiresAt, expired: applied.expiresAt <= Date.now() } : card));
      setRenewal(undefined);
      setNotice(`链接已延长至 ${agentShareDate(applied.expiresAt)}`);
    });
  };
  const ready = contact.availability === "ready" && contact.execution?.runtime?.protocol !== "acp";
  const nameTooLong = name.length > (account?.cardNameLimit ?? 64);
  const friends = account?.relationships.filter(relationship => relationship.state === "accepted") || [];
  const connection = connectionError ? "failed" : !account ? "checking" : account.enabled ? "connected" : "unconfigured";
  return <div className="friends-panel im-agent-sharing" data-testid="im-agent-sharing">
    <div className="im-agent-sharing-lede">
      <AgentCardIdentity contact={ownedAgentCardPortrait(contact)} description={description} />
    </div>
    <div className="im-agent-sharing-service">
      <div className="im-agent-sharing-connection" role="status" data-testid="im-agent-sharing-connection" data-state={connection}>
        <Cable size={17} aria-hidden="true" />
        <div><strong>好友服务</strong>{account?.origin && <span title={account.origin}>{account.origin.replace(/^https?:\/\//, "")}</span>}</div>
        <span className="im-agent-sharing-state">{connectionLabels[connection]}</span>
      </div>
      {(connection === "failed" || connection === "unconfigured") && <div className="im-agent-sharing-service-actions">
        <p>{connectionError || "暂时无法连接好友服务，请重试。"}</p>
        <div className="friends-actions">
          <button type="button" className="friends-button" data-testid="im-agent-sharing-retry" onClick={recheck}><RotateCw size={14} aria-hidden="true" />重新检查</button>
          {connection === "unconfigured" && <a href={friendsSetup} target="_blank" rel="noopener noreferrer" data-testid="im-agent-sharing-connection-help">连接说明<ArrowUpRight size={13} aria-hidden="true" /></a>}
        </div>
      </div>}
    </div>
    {error && <p className="friends-error" role="alert" data-testid="im-agent-sharing-error">{error}</p>}
    {!ready && <div className="im-callout" data-testid="im-agent-sharing-setup">
      <p>{contact.configurationError || "请先在本机配置可用于分享对话的模型。"}</p>
      <button type="button" className="im-secondary" onClick={openConfiguration}>打开模型设置</button>
    </div>}
    {account?.enabled && !account.auth?.signedIn && <FriendsSignIn<Account> available={Boolean(account.auth?.available)} providers={account.auth?.providers} origin={account.origin} onSignedIn={recheck} />}
    {account?.enabled && account.auth?.signedIn && ready && <form className="friends-form im-agent-sharing-form" onSubmit={submit}>
      <fieldset className="im-agent-sharing-audience"><legend>谁可以打开</legend>
        {(Object.keys(audiences) as Audience[]).map(value => <label key={value} data-selected={audience === value}>
          <input type="radio" name="agent-share-audience" checked={audience === value} onChange={() => setAudience(value)} data-testid={`im-agent-sharing-${value}`} />
          {audiences[value]}
        </label>)}
      </fieldset>
      {audience === "friend" && <label className="friends-field">好友<select value={friend} required onChange={event => setFriend(event.target.value)} data-testid="im-agent-sharing-friend-select">
        <option value="">{friends.length ? "选择一位好友" : "暂无好友，可改用邮箱邀请"}</option>
        {friends.map(({ person }) => <option key={person.code} value={person.code}>{person.name}</option>)}
      </select></label>}
      {audience === "email" && <label className="friends-field">朋友的邮箱<input type="email" value={email} required maxLength={254} onChange={event => setEmail(event.target.value)} data-testid="im-agent-sharing-email-input" /></label>}
      {account.cardShareExpiration && <label className="friends-field">链接有效期
        <select value={shareDuration} onChange={event => setShareDuration(event.target.value)} data-testid="im-agent-share-duration">
          <option value="">不限</option><option value="1d">1 天</option><option value="7d">7 天</option><option value="30d">30 天</option>
        </select>
      </label>}
      {account.cardProfiles && <fieldset><legend className="sr-only">名片资料</legend>
        <label><input type="checkbox" checked={includeModel} onChange={event => setIncludeModel(event.target.checked)} data-testid="im-agent-sharing-model" />显示当前模型和思考深度</label>
      </fieldset>}
      {account.cardShareApproval && audience !== "public" && <label className="friends-field">
        <span><input type="checkbox" checked={requireApproval} onChange={event => setRequireApproval(event.target.checked)}
          data-testid="im-agent-share-require-approval" /> 首问需要我审批</span>
      </label>}
      <p className="friends-muted">{audience === "public" ? "访客无需登录。第一次发消息时，你会在「审批」里收到请求。"
        : account.cardShareApproval && requireApproval ? "受邀者可以打开对话。你批准首问后，Agent 才会开始处理。"
        : "朋友验证受邀账号后可以直接开始聊天。"}</p>
      {account.cardShareOnboarding && <fieldset className="share-onboarding-editor" disabled={busy}>
        <legend>基础配置</legend>
        <label className="friends-field">用途说明
          <textarea value={editedDescription ?? originalDescription} rows={2} maxLength={400}
            data-testid="im-agent-share-description" onChange={event => setEditedDescription(event.target.value)} />
        </label>
        {description.length > 400 && <p className="friends-error" role="alert">用途说明最多 400 字。</p>}
        <p className="friends-muted">{audience === "public" ? "持链接者可见用途说明、欢迎语和开场问题。"
          : "持链接者可见用途说明。只有受邀者能看到欢迎语和开场问题。"}</p>
        <AgentShareGuideEditor guide={guide} onChange={setGuide} invalid={repeatedStarters}
          preview={<AgentCardIdentity contact={ownedAgentCardPortrait(contact)} description={description} preview />} />
      </fieldset>}
      {nameTooLong && <p className="friends-muted">请更新好友服务，以使用这个 Agent 的完整名称。</p>}
      <button type="submit" className="im-primary" disabled={busy || linksPending || !name || nameTooLong || repeatedStarters || description.length > 400 || audience === "friend" && !friend || audience === "email" && !email.trim()} data-testid="im-agent-sharing-create"><Link2 size={15} aria-hidden="true" />创建分享链接</button>
    </form>}
    {cards.length > 0 && <section className="im-agent-sharing-links">
      <div className="im-agent-sharing-links-heading"><h3>分享链接</h3>{notice && <p role="status">{notice}</p>}
        {account?.cardOwnedShares && <button type="button" className="friends-text" disabled={busy} data-testid="im-agent-sharing-refresh"
          onClick={() => void run(async live => {
            const saved = await loadCards(account);
            if (live()) setCards(saved);
          })}>刷新状态</button>}
      </div>
      {cards.map(card => <div key={card.id} className="friends-card" ref={card.id === createdId ? createdLink : undefined} data-recent={card.id === createdId}
        data-testid="im-agent-share-card" data-share-id={card.id}>
        {card.expired ? <strong>{card.name} · {audiences[card.audience]}</strong>
          : <ShareField label={`${card.name} · ${audiences[card.audience]}`} value={card.url} testId={`im-agent-sharing-link-${card.id}`} onCopied={setNotice} />}
        {card.expiresAt && <p className="friends-muted" data-testid="im-agent-share-expiration">
          {card.expired ? "已到期" : "到期时间"} · {new Date(card.expiresAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}
        </p>}
        {card.requiresApproval && <p className="friends-muted" data-testid="im-agent-share-approval-policy">首问需要审批</p>}
        {card.management && <div data-testid="im-agent-sharing-management">
          {(card.management.recipientName || card.management.recipientHint) &&
            <small>{card.management.recipientName || card.management.recipientHint}</small>}
          <AgentShareStatusDetails management={card.management} />
        </div>}
        {confirmation === card.id ? <div className="friends-actions"><p>撤销后，访客无法继续通过这条链接聊天。</p>
          <button type="button" className="friends-button" disabled={busy} onClick={() => void run(async live => {
            await action("card-revoke", { cardId: card.id, ...(account?.cardOwnedShares && account.profile?.code &&
              { expectedProfileCode: account.profile.code }) });
            if (!live()) return;
            setCards(current => current.filter(item => item.id !== card.id));
            setConfirmation(undefined);
          })} data-testid="im-agent-sharing-revoke-confirm">确认撤销</button>
          <button type="button" className="friends-text" onClick={() => setConfirmation(undefined)}>取消</button>
        </div> : renewal?.cardId === card.id ? <div className="friends-card">
          <label className="friends-field">从当前截止时间顺延
            <select value={renewal.shareDuration} disabled={busy} data-testid="im-agent-share-renew-duration"
              onChange={event => setRenewal({ ...renewal, shareDuration: event.target.value as RenewalDraft["shareDuration"], clientId: key() })}>
              <option value="1d">1 天</option><option value="7d">7 天</option><option value="30d">30 天</option>
            </select>
          </label>
          <p className="friends-muted">续期至 {agentShareDate(renewal.expectedExpiresAt + renewalDays[renewal.shareDuration] * 86_400_000)}。已有对话按各自的授权期限检查。</p>
          <div className="friends-actions">
            <button type="button" className="friends-button" disabled={busy} onClick={() => confirmRenewal(renewal)}
              data-testid="im-agent-share-renew-confirm">确认续期</button>
            <button type="button" className="friends-text" disabled={busy} onClick={() => setRenewal(undefined)}>取消</button>
          </div>
        </div> : <div className="friends-actions">
          {account?.cardShareRenewal && card.renewable && card.expiresAt !== undefined && <button type="button" className="friends-text" disabled={busy}
            onClick={() => {
              if (card.expiresAt !== undefined) setRenewal({ cardId: card.id, expectedExpiresAt: card.expiresAt, shareDuration: "7d", clientId: key() });
            }} data-testid="im-agent-share-renew">续期</button>}
          <button type="button" className="friends-text" disabled={busy} onClick={() => { setRenewal(undefined); setConfirmation(card.id); }}
            data-testid="im-agent-sharing-revoke">撤销链接</button>
        </div>}
      </div>)}
    </section>}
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

export function VisitorApproval({ request, refresh, onResolved }: { request: VisitorRequest; refresh: () => Promise<void>; onResolved?: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const decide = async (decision: Decision) => {
    setBusy(true);
    setError("");
    try {
      await action("card-decide", { conversationId: request.id, requestId: request.requestId, decision });
      onResolved?.(decision !== "deny" ? "已允许访客对话" : request.status === "allowed" ? "已撤销访客授权" : "已拒绝访客申请");
      await refresh();
    } catch (error) {
      setError(describe(error));
      if (error instanceof RequestError && error.code === "card_request_changed") await refresh();
    } finally { setBusy(false); }
  };
  return <section className="friends-panel friends-card im-visitor-approval" data-testid="im-agent-visitor-approval">
    <h3><ShieldCheck size={18} />访客请求与 {request.agentName} 对话</h3>
    <p className="friends-muted">{request.nickname}</p>
    <blockquote>{request.text}</blockquote>
    {request.requestedAt && <p className="friends-muted">申请时间 · <time dateTime={new Date(request.requestedAt).toISOString()}>{new Date(request.requestedAt).toLocaleString()}</time></p>}
    {request.status === "pending" && <><p className="friends-muted">本次对话最多持续 1 小时。</p>
      <div className="friends-actions">{choices.map(choice => <button type="button" key={choice.value} disabled={busy}
        className={choice.value === "once" ? "im-primary" : "im-secondary"} onClick={() => void decide(choice.value)}
        data-testid={`im-agent-visitor-${choice.value}`}>{choice.label}</button>)}</div></>}
    {request.status === "allowed" && <div className="friends-actions">
      <p role="status">已允许{request.expiresAt ? `，至 ${new Date(request.expiresAt).toLocaleString()}` : ""}</p>
      <button type="button" className="im-secondary" disabled={busy} onClick={() => void decide("deny")} data-testid="im-agent-visitor-withdraw">撤销允许</button>
    </div>}
    {request.status === "expired" && <p role="status">授权已到期{request.expiresAt ? ` · ${new Date(request.expiresAt).toLocaleString()}` : ""}</p>}
    {request.decision && request.decision !== "deny" && <p className="friends-muted">原授权 · {choices.find(choice => choice.value === request.decision)?.label}</p>}
    {request.status === "denied" && <p role="status">当前不允许</p>}
    {error && <p className="friends-error" role="alert">{error}</p>}
  </section>;
}
