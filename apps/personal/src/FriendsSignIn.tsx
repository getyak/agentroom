import { useEffect, useState } from "react";
import { RequestError } from "./api";
import { friendAction, friendError } from "./friend-api";

type Challenge = { challengeId: string; retryAt?: string; expiresAt?: string };
const expiryLabel = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function focusFriendsInput(input: HTMLInputElement | null) {
  if (!input) return;
  // Defer until the surrounding dialog has opened and chosen its default focus.
  queueMicrotask(() => { if (input.isConnected) input.focus({ preventScroll: true }); });
}

export function FriendsSignIn<T>({ available, ownerName, focusOnMount, onSignedIn }: {
  available: boolean;
  ownerName: string;
  focusOnMount?: boolean;
  onSignedIn: (state: T) => void;
}) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState(ownerName);
  const [challenge, setChallenge] = useState<Challenge>();
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [linkConflict, setLinkConflict] = useState(false);

  useEffect(() => {
    if (retryAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  const retrySeconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const expiresAt = Date.parse(challenge?.expiresAt ?? "");

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setLinkConflict(false);
    try { await work(); }
    catch (error) {
      setError(friendError(error));
      setLinkConflict(error instanceof RequestError && error.code === "friend_login_link_conflict");
    }
    finally { setBusy(false); }
  };
  const send = () => run(async () => {
    const response = await friendAction<Challenge>("auth-start", { email: email.trim() });
    const current = Date.now();
    const retryTime = Date.parse(response.retryAt ?? "");
    setNow(current);
    setRetryAt(Number.isFinite(retryTime) ? Math.min(retryTime, current + 60_000) : 0);
    setCode("");
    setChallenge(response);
  });
  const verify = (useExisting = false) => run(async () => {
    if (!challenge) return;
    onSignedIn(await friendAction<T>("auth-verify", { challengeId: challenge.challengeId, code, ...(name.trim() && { name: name.trim() }), ...(useExisting && { useExisting }) }));
  });

  return <form className="friends-card" data-testid="friends-account-login" onSubmit={event => {
    event.preventDefault();
    void (challenge ? verify() : send());
  }}>
    <h3>登录 AgentRoom</h3>
    {!available && !challenge && <p className="friends-muted" role="status">暂时无法发送验证码，请稍后再试。</p>}
    {error && <p className="friends-error" role="alert" data-testid="friends-account-error">{error}</p>}
    {challenge ? <>
      <small role="status">验证码已发到 {email}，{Number.isFinite(expiresAt) ? <>有效至 <time dateTime={challenge.expiresAt}>{expiryLabel.format(expiresAt)}</time></> : "10 分钟内有效"}。</small>
      <label className="friends-field">邮箱验证码<input key="code" ref={focusOnMount ? focusFriendsInput : undefined} required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6}
        value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ""))} data-testid="friends-account-code" /></label>
      <label className="friends-field">首次登录的名片昵称（选填）<input value={name} maxLength={64} autoComplete="nickname"
        onChange={event => setName(event.target.value)} data-testid="friends-account-name" /></label>
      <div className="friends-actions">
        {linkConflict ?
          <button type="button" className="friends-button primary" disabled={busy || code.length !== 6} onClick={() => void verify(true)} data-testid="friends-account-use-existing">登录已绑定账号，保留旧名片</button> :
          <button type="submit" className="friends-button primary" disabled={busy || code.length !== 6} data-testid="friends-account-verify">登录</button>}
        <button type="button" className="friends-text" disabled={busy || !available || retrySeconds > 0} onClick={() => void send()} data-testid="friends-account-resend">
          {retrySeconds > 0 ? `${retrySeconds} 秒后可重发` : "重发验证码"}
        </button>
        <button type="button" className="friends-text" disabled={busy} onClick={() => { setChallenge(undefined); setRetryAt(0); setCode(""); setError(""); setLinkConflict(false); }}>更换邮箱</button>
      </div>
    </> : <>
      <label className="friends-field">邮箱<input key="email" ref={focusOnMount ? focusFriendsInput : undefined} type="email" required maxLength={254} autoComplete="email" value={email}
        onChange={event => setEmail(event.target.value)} data-testid="friends-account-email" /></label>
      <button type="submit" className="friends-button primary" disabled={busy || !available || !email.trim()} data-testid="friends-account-start">获取验证码</button>
    </>}
  </form>;
}
