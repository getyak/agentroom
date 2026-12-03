import { useCallback, useEffect, useRef, useState } from "react";
import { api, RequestError } from "./api";
import { useFriendsAccount } from "./FriendsAccount";
import { confirmsSessionRevocation, readAccountSessions, selectSessionRevocation, type AccountSession,
  type SessionRevocation } from "./web-account-sessions";
import { webSessionChanged } from "./web-agent-api";

const formatDate = (value: string) => new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const errorText = (error: unknown) => error instanceof RequestError ? error.message : "暂时无法管理登录设备，请重试。";
const deviceName = (session: AccountSession) => session.current ? "当前浏览器" : session.platform === "browser" ? "浏览器" : "AgentRoom App";

export function WebAccountSessions({ actorCode, boundSessionRevocation, onSessionChanged }: {
  actorCode: string; boundSessionRevocation?: true; onSessionChanged: () => void;
}) {
  const { browserAuthEpoch, getSnapshot } = useFriendsAccount();
  const [sessions, setSessions] = useState<AccountSession[]>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<"removed" | "unknown">();
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState<SessionRevocation>();
  const [busy, setBusy] = useState(false);
  const currentRead = useRef<AbortController>(null);
  const mutation = useRef<AbortController>(null);
  const currentId = useRef<string>(undefined);
  const selection = useRef<SessionRevocation>(undefined);

  const scopeIsCurrent = useCallback(() => {
    const snapshot = getSnapshot();
    return !snapshot.browserAuthPending && snapshot.browserAuthEpoch === browserAuthEpoch &&
      snapshot.state?.auth?.signedIn === true && snapshot.state.profile?.code === actorCode;
  }, [actorCode, browserAuthEpoch, getSnapshot]);

  const clearChangedSession = useCallback(() => {
    currentId.current = undefined;
    selection.current = undefined;
    setSessions(undefined);
    setConfirm(undefined);
    setNotice(undefined);
    setBusy(false);
    onSessionChanged();
  }, [onSessionChanged]);

  useEffect(() => () => mutation.current?.abort(), [actorCode, browserAuthEpoch]);

  useEffect(() => {
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && scopeIsCurrent();
    currentRead.current = controller;
    const expected = boundSessionRevocation ? currentId.current : undefined;
    void api<unknown>("/friends", { action: "auth-sessions", actorCode, expectedCurrentSessionId: expected }, "POST", controller.signal)
      .then(result => {
        if (!active()) return;
        const rows = readAccountSessions(result, expected);
        if (!rows) throw new Error("Invalid device list");
        currentId.current = rows.find(row => row.current)?.id;
        setSessions(rows);
      }).catch(error => {
        if (!active()) return;
        if (webSessionChanged(error)) { clearChangedSession(); return; }
        setError(errorText(error));
      });
    return () => controller.abort();
  }, [actorCode, boundSessionRevocation, clearChangedSession, revision, scopeIsCurrent]);

  function choose(attempt: SessionRevocation | undefined) {
    selection.current = attempt;
    setConfirm(attempt);
  }

  function refresh() {
    if (mutation.current) return;
    currentRead.current?.abort();
    choose(undefined);
    setSessions(undefined);
    setError("");
    setNotice(undefined);
    setRevision(value => value + 1);
  }

  async function revoke(attempt: SessionRevocation) {
    if (selection.current !== attempt || mutation.current || !scopeIsCurrent()) return;
    choose(undefined);
    if (attempt.currentId !== currentId.current || attempt.bound !== Boolean(boundSessionRevocation) ||
        !sessions?.some(session => session.id === attempt.target.id && !session.current)) return;
    const controller = new AbortController();
    mutation.current = controller;
    currentRead.current?.abort();
    setBusy(true);
    setError("");
    setNotice(undefined);
    const active = () => !controller.signal.aborted && mutation.current === controller && scopeIsCurrent();
    const changed = (failure: unknown) => {
      if (!webSessionChanged(failure)) return false;
      clearChangedSession();
      return true;
    };
    const expectedCurrentSessionId = attempt.bound ? attempt.currentId : undefined;
    try {
      try {
        const result = await api<unknown>("/friends", { action: "auth-revoke-session", actorCode, sessionId: attempt.target.id,
          expectedCurrentSessionId }, "POST", controller.signal);
        if (!active()) return;
        const rows = readAccountSessions(result, attempt.currentId);
        if (rows && confirmsSessionRevocation(rows, attempt, true)) {
          setSessions(rows);
          setNotice("removed");
          return;
        }
      } catch (failure) {
        if (!active() || changed(failure)) return;
        if (failure instanceof RequestError && [400, 403, 429].includes(failure.status)) {
          setError(errorText(failure));
          return;
        }
      }

      if (attempt.bound) {
        try {
          const result = await api<unknown>("/friends", { action: "auth-sessions", actorCode, expectedCurrentSessionId }, "POST", controller.signal);
          if (!active()) return;
          const rows = readAccountSessions(result, attempt.currentId);
          if (rows) {
            setSessions(rows);
            setNotice(confirmsSessionRevocation(rows, attempt, false) ? "removed" : "unknown");
            return;
          }
        } catch (failure) {
          if (!active() || changed(failure)) return;
        }
      }
      if (active()) setNotice("unknown");
    } finally {
      if (active()) setBusy(false);
      if (mutation.current === controller) mutation.current = null;
    }
  }

  return <section className="web-session-list" aria-label="登录设备" data-testid="web-sessions">
    <header><h2>登录设备</h2><button type="button" className="web-button" disabled={busy} onClick={refresh}>刷新</button></header>
    {error && <p className="web-action-error" role="alert">{error}</p>}
    {notice && <p role="status" data-testid="web-session-revoke-status">
      {notice === "removed" ? "所选设备已退出 Friends。" : "无法确认所选设备是否已退出。请刷新登录设备列表。"}</p>}
    {!error && !sessions && <p role="status">正在读取登录设备…</p>}
    {sessions && !sessions.length && <p>当前没有登录记录。</p>}
    {!!sessions?.length && <ul>{sessions.map(session => {
      const description = session.createdAt ? `${deviceName(session)}，登录于 ${formatDate(session.createdAt)}` : deviceName(session);
      return <li key={session.id} data-testid="web-session" data-current={session.current ? "true" : undefined}>
        <div className="web-session-name">
          <strong>{deviceName(session)}</strong>
          {session.createdAt && <small>登录于 <time dateTime={session.createdAt}>{formatDate(session.createdAt)}</time></small>}
          <small>有效至 <time dateTime={session.expiresAt}>{formatDate(session.expiresAt)}</time></small>
        </div>
        {!session.current && (confirm?.target.id === session.id ? <div className="web-session-actions">
          <button type="button" className="web-button" onClick={() => choose(undefined)}>取消</button>
          <button type="button" className="web-button web-session-revoke" data-testid="web-session-revoke-confirm"
            aria-label={`确认退出 ${description}`} onClick={() => void revoke(confirm)}>确认退出</button>
        </div> : <button type="button" className="web-button" disabled={busy || notice === "unknown"} data-testid="web-session-revoke"
          aria-label={`退出 ${description}`} onClick={() => choose(selectSessionRevocation(sessions, session.id, Boolean(boundSessionRevocation)))}>
          退出该设备</button>)}
      </li>;
    })}</ul>}
  </section>;
}
