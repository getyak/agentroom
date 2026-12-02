import { useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { RequestError } from "./api";
import { friendError } from "./friend-api";
import { readFriendShareUrl } from "./friend-share-links";
import { useFriendsAccount } from "./FriendsAccount";
import { SyncedFriendContactPreferences } from "./FriendContactPreferences";
import { contactLabelNameKey } from "./ContactLabels";
import { answerReceivedAgent, receivedAgents, type ReceivedAgentInvitation, type ReceivedAgentPage, type ReceivedAgentStatus } from "./received-agent-api";
import "./received-agent-invitations.css";

type Props = {
  actorCode: string;
  revision?: number;
  owner?: ReceivedAgentInvitation["owner"];
  onOpen?: (url: string, invitation: ReceivedAgentInvitation) => void | Promise<void>;
};
const statusLabel: Record<ReceivedAgentStatus, string> = {
  pending: "待接受", accepted: "可对话", declined: "已拒绝",
  awaiting_approval: "等主人批准", denied: "未获授权", expired: "授权到期",
};

export function ReceivedAgentInvitations(props: Props) {
  return <AccountInvitations key={JSON.stringify([props.actorCode, props.owner?.code])} {...props} />;
}

function AccountInvitations({ actorCode, revision, owner, onOpen }: Props) {
  const { state } = useFriendsAccount();
  const [page, setPage] = useState<ReceivedAgentPage>();
  const [error, setError] = useState("");
  const [available, setAvailable] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState("");
  const [editingOwner, setEditingOwner] = useState<string>();
  const [showHidden, setShowHidden] = useState(false);
  const [label, setLabel] = useState("");
  const operation = useRef(false);
  const requestVersion = useRef(0);
  const loadedPages = useRef(1);
  const refresh = () => setAttempt(value => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    const version = ++requestVersion.current;
    const refreshWindow = async () => {
      let next = await receivedAgents(actorCode, undefined, controller.signal);
      for (let depth = 1; depth < loadedPages.current && next.nextCursor; depth++) {
        const following = await receivedAgents(actorCode, next.nextCursor, controller.signal);
        if (following.revision !== next.revision) return;
        next = { ...following, invitations: [...next.invitations, ...following.invitations] };
      }
      if (controller.signal.aborted || requestVersion.current !== version) return;
      setPage(next);
      setAvailable(true);
      setError("");
    };
    void refreshWindow().catch(error => {
      if (controller.signal.aborted || requestVersion.current !== version) return;
      if (error instanceof RequestError && error.code === "invalid_input") { setAvailable(false); return; }
      if (error instanceof RequestError && [401, 409].includes(error.status)) setPage(undefined);
      setError(friendError(error));
    });
    return () => controller.abort();
  }, [actorCode, attempt, revision]);

  useEffect(() => {
    const reconcile = () => {
      if (!document.hidden && !operation.current) setAttempt(current => current + 1);
    };
    const timer = window.setInterval(reconcile, 60_000);
    window.addEventListener("focus", reconcile);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", reconcile);
    };
  }, []);

  const run = async (id: string, work: () => Promise<void>) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(id);
    setError("");
    try { await work(); }
    catch (error) {
      if (error instanceof RequestError && [401, 409].includes(error.status)) {
        setPage(undefined);
        refresh();
      }
      setError(friendError(error));
    } finally {
      operation.current = false;
      setBusy("");
    }
  };
  const respond = (id: string, decision: "accept" | "decline") => run(id, async () => {
    const { invitation } = await answerReceivedAgent(actorCode, id, decision);
    requestVersion.current++;
    setPage(current => current && { ...current, invitations: current.invitations.map(item => item.id === id ? invitation : item) });
    refresh();
  });
  const loadMore = () => run("more", async () => {
    if (!page?.nextCursor) return;
    const version = requestVersion.current;
    const next = await receivedAgents(actorCode, page.nextCursor);
    if (requestVersion.current !== version) return;
    if (next.revision !== page.revision) { refresh(); return; }
    loadedPages.current++;
    setPage({ ...next, invitations: [...page.invitations, ...next.invitations] });
  });

  const invitations = (page?.invitations ?? []).filter(item => !owner || item.owner.code === owner.code);
  const owners = new Map<string, { person: ReceivedAgentInvitation["owner"]; invitations: ReceivedAgentInvitation[] }>();
  for (const invitation of invitations) {
    const group = owners.get(invitation.owner.code);
    if (group) group.invitations.push(invitation);
    else owners.set(invitation.owner.code, { person: invitation.owner, invitations: [invitation] });
  }
  const preferences = new Map(state?.profile?.code === actorCode ? state.contactPreferences?.map(item => [item.code, item]) : []);
  const groups = [...owners.values()].sort((left, right) =>
    Number(Boolean(preferences.get(right.person.code)?.favorite)) - Number(Boolean(preferences.get(left.person.code)?.favorite)));
  const labels = new Map(groups.flatMap(group => preferences.get(group.person.code)?.labels ?? [])
    .map(name => [contactLabelNameKey(name), name]));
  const activeLabel = labels.has(label) ? label : "";
  const filtered = groups.filter(group => {
    const preference = preferences.get(group.person.code);
    return owner || ((showHidden || !preference?.hidden || editingOwner === group.person.code) &&
      (!activeLabel || preference?.labels.some(name => contactLabelNameKey(name) === activeLabel)));
  });

  if (!available || owner && page && !invitations.length && !page.nextCursor && !error) return null;
  return <section className="friends-list received-agent-invitations" aria-label="Agent 邀请" data-testid="received-agent-invitations">
    <h3>{owner ? "分享给我的 Agent" : "Agent 邀请"}</h3>
    {error && <div className="friends-actions"><p className="friends-error" role="alert">{error}</p>
      <button type="button" className="friends-text" onClick={refresh}>重试</button></div>}
    {!page && !error && <p className="friends-muted" role="status">正在读取邀请…</p>}
    {page && !invitations.length && !page.nextCursor && <p className="friends-muted">还没有收到 Agent 邀请。</p>}
    {!owner && (labels.size > 0 || groups.some(group => preferences.get(group.person.code)?.hidden)) && <div className="friends-actions">
      {labels.size > 0 && <label>标签 <select value={activeLabel} onChange={event => setLabel(event.target.value)}
        data-testid="received-agent-contact-filter"><option value="">全部</option>
        {[...labels].map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
      {groups.some(group => preferences.get(group.person.code)?.hidden) && <button type="button" className="friends-text"
        aria-pressed={showHidden} onClick={() => setShowHidden(value => !value)}
        data-testid="received-agent-show-hidden">{showHidden ? "收起隐藏联系人" : "显示隐藏联系人"}</button>}
    </div>}
    {filtered.map(group => <div key={group.person.code} data-testid="received-agent-owner" data-owner-code={group.person.code}>
      {!owner && <div className="friends-row">
        <div><h4>{preferences.get(group.person.code)?.alias || group.person.name}</h4>
          {preferences.get(group.person.code)?.labels.map(tag => <small className="friends-contact-label" key={tag}>{tag}</small>)}
        </div>
        {state?.profile?.code === actorCode && state.contactPreferences && <button type="button" className="friends-text"
          aria-expanded={editingOwner === group.person.code} data-testid="received-agent-owner-preferences"
          onClick={() => setEditingOwner(value => value === group.person.code ? undefined : group.person.code)}>联系人设置</button>}
      </div>}
      {editingOwner === group.person.code && <SyncedFriendContactPreferences actorCode={actorCode} code={group.person.code} />}
      {group.invitations.map(invitation => {
        const { id, agent, status, url } = invitation;
        const sameOriginLink = url && !onOpen && readFriendShareUrl(url, location.origin)?.kind === "card" ? url : undefined;
        return <div className="friends-row received-agent-row" key={id}
          data-testid="received-agent-row" data-invitation-id={id} data-status={status}>
          <div className="received-agent-identity">
            <span className="received-agent-icon" aria-hidden="true"><Bot size={18} /></span>
            <span><strong>{agent.name}</strong>{agent.description && <small>{agent.description}</small>}
              <small>{statusLabel[status]}</small></span>
          </div>
          {status === "pending" ? <div className="friends-actions">
            <button type="button" className="friends-button primary" disabled={Boolean(busy)} data-testid="received-agent-accept"
              onClick={() => void respond(id, "accept")}>接受</button>
            <button type="button" className="friends-text" disabled={Boolean(busy)} data-testid="received-agent-decline"
              onClick={() => void respond(id, "decline")}>拒绝</button>
          </div> : sameOriginLink ? <a className="friends-button" href={sameOriginLink} data-testid="received-agent-open">打开对话</a>
            : url && onOpen && <button type="button" className="friends-button" disabled={Boolean(busy)} data-testid="received-agent-open"
              onClick={() => void run(id, async () => { await onOpen(url, invitation); })}>打开对话</button>}
        </div>;
      })}
    </div>)}
    {page?.nextCursor && <button type="button" className="friends-button" disabled={Boolean(busy)} data-testid="received-agent-more"
      onClick={() => void loadMore()}>{busy === "more" ? "正在加载…" : "查看更多"}</button>}
  </section>;
}
