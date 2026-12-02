import { useEffect, useRef, useState } from "react";
import { api, RequestError } from "./api";
import { webSessionChanged } from "./web-agent-api";

type Session = { id: string; platform: "browser" | "desktop"; current: boolean; createdAt?: string; expiresAt: string };
type SessionList = { sessions: Session[] };
const formatDate = (value: string) => new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const errorText = (error: unknown) => error instanceof RequestError ? error.message : "暂时无法管理登录设备，请重试。";

export function WebAccountSessions({ actorCode, onSessionChanged }: { actorCode: string; onSessionChanged: () => void }) {
  const [sessions, setSessions] = useState<Session[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const currentRead = useRef<AbortController>(null);
  const revoking = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    currentRead.current = controller;
    void api<SessionList>("/friends", { action: "auth-sessions", actorCode }, "POST", controller.signal).then(({ sessions }) => {
      if (!controller.signal.aborted) setSessions(sessions);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (webSessionChanged(error)) { setSessions(undefined); onSessionChanged(); }
      setError(errorText(error));
    });
    return () => controller.abort();
  }, [actorCode, onSessionChanged, revision]);

  async function revoke(sessionId: string) {
    if (revoking.current) return;
    revoking.current = true;
    currentRead.current?.abort();
    setBusy(true);
    setError("");
    try {
      const { sessions } = await api<SessionList>("/friends", { action: "auth-revoke-session", actorCode, sessionId });
      setSessions(sessions);
      setConfirm(undefined);
    } catch (error) {
      if (webSessionChanged(error)) { setSessions(undefined); onSessionChanged(); }
      setError(errorText(error));
    } finally {
      revoking.current = false;
      setBusy(false);
    }
  }

  return <section className="web-session-list" aria-label="登录设备" data-testid="web-sessions">
    <header><h2>登录设备</h2><button type="button" className="web-button" disabled={busy} onClick={() => { setError(""); setRevision(value => value + 1); }}>刷新</button></header>
    {error && <p className="web-action-error" role="alert">{error}</p>}
    {!error && !sessions && <p role="status">正在读取登录设备…</p>}
    {sessions && !sessions.length && <p>当前没有登录记录。</p>}
    {!!sessions?.length && <ul>{sessions.map(session => <li key={session.id} data-testid="web-session" data-current={session.current ? "true" : undefined}>
      <div className="web-session-name">
        <strong>{session.current ? "当前浏览器" : session.platform === "desktop" ? "桌面应用" : "浏览器"}</strong>
        {session.createdAt && <small>登录于 <time dateTime={session.createdAt}>{formatDate(session.createdAt)}</time></small>}
        <small>有效至 <time dateTime={session.expiresAt}>{formatDate(session.expiresAt)}</time></small>
      </div>
      {!session.current && (confirm === session.id ? <div className="web-session-actions">
        <button type="button" className="web-button" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
        <button type="button" className="web-button web-session-revoke" disabled={busy} data-testid="web-session-revoke-confirm" onClick={() => void revoke(session.id)}>确认退出</button>
      </div> : <button type="button" className="web-button" disabled={busy} data-testid="web-session-revoke" onClick={() => setConfirm(session.id)}>退出该设备</button>)}
    </li>)}</ul>}
  </section>;
}
