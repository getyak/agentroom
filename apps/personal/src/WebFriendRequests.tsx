import { useEffect, useRef, useState } from "react";
import { SentAgentRequests } from "./SentAgentRequests";
import { RequestError } from "./api";
import { friendAction, friendError, readFriendDecision, type FriendDecisionReply } from "./friend-api";
import { useFriendsAccount } from "./FriendsAccount";
import { applyFriendDecision } from "./friends-account-state";
import { ReceivedAgentInvitations } from "./ReceivedAgentInvitations";
import { WebOwnedApprovalPreviews } from "./WebOwnedApprovalPreviews";
import { WebAgentAccessRequests } from "./WebAgentAccessRequests";

type Decision =
  | { action: "respond"; code: string; version: number; decision: "accept" | "decline" }
  | { action: "group-answer"; groupId: string; decision: "join" | "decline" };

const friendKey = (code: string, version: number) => `friend:${code}:${version}`;
const groupKey = (id: string) => `group:${id}`;

export function WebFriendRequests({ actorCode, onSessionChanged }: {
  actorCode: string; onSessionChanged: () => void;
}) {
  const { state, error: accountError, getSnapshot, setState, refresh } = useFriendsAccount();
  const [busy, setBusy] = useState(false);
  const [decisionError, setDecisionError] = useState("");
  const [notice, setNotice] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);
  const [committed, setCommitted] = useState<ReadonlySet<string>>(() => new Set());
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => { void refresh(); }, [refresh]);

  const matchesAccount = () => {
    const current = getSnapshot().state;
    return current?.auth?.signedIn === true && current.profile?.code === actorCode;
  };

  const decide = async (decision: Decision) => {
    if (busy || !matchesAccount() || getSnapshot().state?.requestActors !== true) return;
    const key = decision.action === "respond" ? friendKey(decision.code, decision.version) : groupKey(decision.groupId);
    if (committed.has(key)) return;
    const { action, ...fields } = decision;
    setBusy(true);
    setDecisionError("");
    setNotice("");
    try {
      const reply = await friendAction<FriendDecisionReply>(action, { ...fields, actorCode });
      if (!matchesAccount()) return;
      const result = fields.decision === "decline" ? "已拒绝请求。" : "已接受请求。";
      if (decision.action === "respond") {
        const receipt = readFriendDecision(reply, decision.code, decision.version, decision.decision);
        setState(current => applyFriendDecision(current, actorCode, receipt));
        setNotice(result);
        void refresh({ fresh: true });
      } else {
        setCommitted(current => new Set(current).add(key));
        const fresh = await refresh({ fresh: true });
        if (!matchesAccount()) return;
        setNotice(fresh ? result : `${result} 列表将重新同步。`);
      }
      heading.current?.focus();
    } catch (error) {
      if (!matchesAccount()) return;
      if (error instanceof RequestError && (error.status === 401 || error.code === "friend_login_changed")) {
        onSessionChanged();
        return;
      }
      setDecisionError(friendError(error));
      await refresh({ fresh: true });
      if (matchesAccount()) heading.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  if (!state || state.profile?.code !== actorCode || state.auth?.signedIn !== true) return null;

  const requests = state.relationships.filter(item => item.state === "pending" && item.direction === "incoming" &&
    !committed.has(friendKey(item.person.code, item.version)));
  const invitations = (state.rooms ?? []).filter(room => room.membership === "invited" && !committed.has(groupKey(room.id)));
  const canDecide = state.requestActors === true;

  return <main className="web-page web-requests" data-testid="web-requests">
    <div className="web-page-inner">
      <header className="web-page-header web-requests-header">
        <h1 ref={heading} tabIndex={-1}>请求</h1>
        <button type="button" className="web-button" data-testid="web-requests-refresh" disabled={busy} onClick={() => {
          setDecisionError("");
          setNotice("");
          setReloadVersion(current => current + 1);
          void refresh({ fresh: true });
        }}>刷新</button>
      </header>
      <div className="friends-panel">
        {(decisionError || accountError) && <p role="alert" className="friends-error">{decisionError || accountError}</p>}
        {(notice || busy) && <p role="status" className="friends-notice">{busy ? "正在处理请求…" : notice}</p>}
        {!requests.length && !invitations.length && !accountError &&
          <p className="friends-card friends-muted" data-testid="web-requests-empty">没有待处理的好友申请或群聊邀请。</p>}
        {requests.length > 0 && <section className="friends-list" aria-labelledby="web-friend-requests-title">
          <h2 id="web-friend-requests-title">好友申请</h2>
          {requests.map(item => <div className="friends-row" key={item.person.code}
            data-testid={`web-friend-request-${item.person.code}`}>
            <span><strong>{item.person.name}</strong><small>{item.person.code}</small></span>
            {canDecide ? <div className="friends-actions">
              <button type="button" className="friends-button primary" disabled={busy} aria-label={`接受 ${item.person.name} 的好友申请`}
                data-testid="web-friend-request-accept"
                onClick={() => void decide({ action: "respond", code: item.person.code, version: item.version, decision: "accept" })}>接受</button>
              <button type="button" className="friends-button" disabled={busy} aria-label={`拒绝 ${item.person.name} 的好友申请`}
                data-testid="web-friend-request-decline"
                onClick={() => void decide({ action: "respond", code: item.person.code, version: item.version, decision: "decline" })}>拒绝</button>
            </div> : <a className="web-button" href="/app?view=contacts">在联系人中处理</a>}
          </div>)}
        </section>}
        {invitations.length > 0 && <section className="friends-list" aria-labelledby="web-group-invitations-title">
          <h2 id="web-group-invitations-title">群聊邀请</h2>
          {invitations.map(room => {
            const inviter = state.relationships.find(item => item.person.code === room.owner)?.person.name ?? room.owner;
            return <div className="friends-row" key={room.id} data-testid={`web-group-invitation-${room.id}`}>
              <span><strong>{room.title}</strong><small>{inviter} 邀请你加入</small></span>
              {canDecide ? <div className="friends-actions">
                <button type="button" className="friends-button primary" disabled={busy} aria-label={`加入 ${room.title}`}
                  data-testid="web-group-invitation-join"
                  onClick={() => void decide({ action: "group-answer", groupId: room.id, decision: "join" })}>加入</button>
                <button type="button" className="friends-button" disabled={busy} aria-label={`拒绝 ${room.title} 的邀请`}
                  data-testid="web-group-invitation-decline"
                  onClick={() => void decide({ action: "group-answer", groupId: room.id, decision: "decline" })}>拒绝</button>
              </div> : <a className="web-button" href={`/app?group=${encodeURIComponent(room.id)}`}>打开邀请</a>}
            </div>;
          })}
        </section>}
        <ReceivedAgentInvitations actorCode={actorCode} revision={state.revision} scope="pending" reloadVersion={reloadVersion} onSessionChanged={onSessionChanged} />
        {state.cardAccessApprovals && <WebAgentAccessRequests key={`access:${actorCode}`} actorCode={actorCode}
          revision={state.revision} reloadVersion={reloadVersion} onSessionChanged={onSessionChanged} />}
        {state.cardSentRequests && <SentAgentRequests key={`sent:${actorCode}`} actorCode={actorCode} revision={state.revision}
          reloadVersion={reloadVersion} onSessionChanged={onSessionChanged} />}
        <WebOwnedApprovalPreviews key={actorCode} actorCode={actorCode} reloadVersion={reloadVersion} onSessionChanged={onSessionChanged} />
      </div>
    </div>
  </main>;
}
