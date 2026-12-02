import { useEffect, useRef, useState } from "react";
import { Mail } from "lucide-react";
import mark from "@agentstudio/brand/assets/agentroom-favicon.png";
import apple from "@agentstudio/brand/assets/sign-in-apple.png";
import google from "@agentstudio/brand/assets/sign-in-google.png";
import { authenticateFriends, friendsProviderLabels, type FriendsProvider, type ProviderProof } from "./friends-provider";
import { desktopBridge } from "./native";
import { RequestError } from "./api";
import { friendAction, friendError } from "./friend-api";

type Challenge = { challengeId: string; retryAt?: string; expiresAt?: string };
const expiryLabel = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function focusFriendsInput(input: HTMLInputElement | null) {
  if (!input) return;
  // Defer until the surrounding dialog has opened and chosen its default focus.
  queueMicrotask(() => { if (input.isConnected) input.focus({ preventScroll: true }); });
}

export function FriendsSignIn<T>({ available, providers, origin, ownerName, focusOnMount, onSignedIn }: {
  available: boolean;
  providers?: FriendsProvider[];
  origin?: string;
  ownerName: string;
  focusOnMount?: boolean;
  onSignedIn: (state: T) => void;
}) {
  const desktop = desktopBridge();
  const browserProviders = !desktop && (!origin || origin === location.origin) && !navigator.userAgent.includes("AgentRoomCardWindow/1");
  const methods = desktop?.openFriendsSignIn || browserProviders
    ? (["apple", "google"] as const).filter(provider => providers?.includes(provider)) : [];
  const [showEmail, setShowEmail] = useState(false);
  const [waiting, setWaiting] = useState<FriendsProvider>();
  const [linkProof, setLinkProof] = useState<ProviderProof>();
  const [proof, setProof] = useState<ProviderProof>();
  const flow = useRef<AbortController>(null);
  useEffect(() => () => flow.current?.abort(), []);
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
    setProof(undefined);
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
    onSignedIn(await friendAction<T>("auth-verify", { challengeId: challenge.challengeId, code, ...(name.trim() && { name: name.trim() }), ...(useExisting && { useExisting }),
      ...(linkProof && { providerReceipt: linkProof.receipt, providerVerifier: linkProof.verifier }) }));
  });

  const finishProvider = async (value: ProviderProof, useExisting = false) => {
    onSignedIn(await friendAction<T>("auth-provider-finish", { ...value, ...(name.trim() && { name: name.trim() }), ...(useExisting && { useExisting }) }));
  };
  const startProvider = (provider: FriendsProvider) => run(async () => {
    const controller = new AbortController();
    flow.current = controller;
    setProof(undefined);
    setLinkProof(undefined);
    setWaiting(provider);
    try {
      const result = await authenticateFriends(provider, controller.signal);
      setWaiting(undefined);
      if (result === "email-required" || result?.needsEmail) {
        if (typeof result === "object") setLinkProof({ receipt: result.receipt, verifier: result.verifier });
        setShowEmail(true);
        setError(!available ? "此地址需要邮箱验证。当前服务暂未开启验证码登录。"
          : typeof result === "object" ? "请用验证码确认所选邮箱，下次即可直接登录。" : "请使用邮箱验证码登录。");
      } else if (result) {
        const { receipt, verifier } = result;
        setProof({ receipt, verifier });
        await finishProvider({ receipt, verifier });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      flow.current = null;
      setWaiting(undefined);
    }
  });

  const showMethods = methods.length > 0 && !challenge;
  const emailVisible = Boolean(challenge) || showEmail || !methods.length;
  return <form className="friends-card friends-sign-in" data-testid="friends-account-login" onSubmit={event => {
    event.preventDefault();
    if (emailVisible) void (challenge ? verify() : send());
  }}>
    <header className="friends-sign-in-header">
      <img src={mark} alt="" width="42" height="42" />
      <div><h3>登录 AgentRoom</h3><p>使用同一邮箱，在不同设备上找回好友和名片。</p></div>
    </header>
    {error && <p className="friends-error" role="alert" data-testid="friends-account-error">{error}</p>}
    {linkConflict && proof && <button type="button" className="friends-button primary friends-sign-in-submit" disabled={busy}
      onClick={() => void run(() => finishProvider(proof, true))} data-testid="friends-account-use-existing">登录已绑定账号，保留旧名片</button>}
    {showMethods && <div className="friends-sign-in-methods">
      {methods.map(provider => <button key={provider} type="button" className={`friends-provider-button ${provider}`}
        onClick={() => void startProvider(provider)} disabled={busy} data-testid={`friends-account-${provider}`}>
        <img src={provider === "apple" ? apple : google} alt="" />
        {friendsProviderLabels[provider]}
      </button>)}
      {waiting && <div className="friends-row"><small role="status">请在浏览器完成验证</small>
        <button type="button" className="friends-text" onClick={() => flow.current?.abort()}>取消</button></div>}
      {methods.includes("apple") && <small>已有账号？用 Apple 登录时，请共享原账号的邮箱。</small>}
    </div>}
    {available && showMethods && !showEmail &&
      <button type="button" className="friends-text friends-sign-in-email-option" onClick={() => setShowEmail(true)}
        disabled={busy} data-testid="friends-account-email-option"><Mail size={16} />使用邮箱验证码</button>}
    {linkProof && available && <button type="button" className="friends-text friends-sign-in-email-option"
      disabled={busy} onClick={() => { setLinkProof(undefined); setError(""); }}>继续用邮箱登录</button>}
    {!available && !methods.length && !challenge && <p className="friends-muted" role="status">暂时无法发送验证码，请稍后再试。</p>}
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
    </> : emailVisible && (available || !methods.length) && <>
      <label className="friends-field">邮箱<input key="email" ref={focusOnMount || showEmail ? focusFriendsInput : undefined} type="email" required maxLength={254} autoComplete="email" value={email}
        onChange={event => setEmail(event.target.value)} data-testid="friends-account-email" /></label>
      <button type="submit" className="friends-button primary friends-sign-in-submit" disabled={busy || !available || !email.trim()} data-testid="friends-account-start">获取验证码</button>
    </>}
  </form>;
}
