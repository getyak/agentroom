import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Mail } from "lucide-react";
import mark from "@agentstudio/brand/assets/agentroom-favicon.png";
import apple from "@agentstudio/brand/assets/sign-in-apple.png";
import google from "@agentstudio/brand/assets/sign-in-google.png";
import { authenticateFriends, friendsProviderLabels, type FriendsProvider, type ProviderProof } from "./friends-provider";
import { desktopBridge } from "./native";
import { RequestError } from "./api";
import { friendAction, friendError } from "./friend-api";
import { FriendsFailure } from "./FriendsFailure";

type Challenge = { challengeId: string; retryAt?: string; expiresAt?: string; email?: string };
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
  const [providerAddress, setProviderAddress] = useState(false);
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
  const [failure, setFailure] = useState<unknown>();
  const [emailNotice, setEmailNotice] = useState("");
  const methodButtons = useRef<Partial<Record<FriendsProvider, HTMLButtonElement>>>({});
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
    setFailure(undefined);
    setLinkConflict(false);
    try { await work(); }
    catch (error) {
      setFailure(error);
      setLinkConflict(error instanceof RequestError && error.code === "friend_login_link_conflict");
    }
    finally { setBusy(false); }
  };
  const send = () => run(async () => {
    setProof(undefined);
    const response = await friendAction<Challenge>("auth-start", providerAddress && linkProof
      ? { providerReceipt: linkProof.receipt, providerVerifier: linkProof.verifier } : { email: email.trim() });
    const current = Date.now();
    const retryTime = Date.parse(response.retryAt ?? "");
    setNow(current);
    setRetryAt(Number.isFinite(retryTime) ? Math.min(retryTime, current + 60_000) : 0);
    setCode("");
    setChallenge(response);
  });
  const verify = (useExisting = false) => run(async () => {
    if (!challenge || !/^[0-9]{6}$/.test(code)) return;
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
    setProviderAddress(false);
    setEmailNotice("");
    setWaiting(provider);
    let cancelled = false;
    try {
      const result = await authenticateFriends(provider, controller.signal);
      setWaiting(undefined);
      if (result === "email-required" || result?.needsEmail) {
        if (typeof result === "object") {
          setLinkProof({ receipt: result.receipt, verifier: result.verifier });
          setProviderAddress(result.providerEmailCode);
        }
        setShowEmail(true);
        if (!available) setFailure(new Error("此地址需要邮箱验证。当前服务暂未开启验证码登录。"));
        else setEmailNotice(typeof result === "object" ? "请验证这次登录使用的邮箱。" : "请使用邮箱验证码登录。");
      } else if (result) {
        const { receipt, verifier } = result;
        setProof({ receipt, verifier });
        await finishProvider({ receipt, verifier });
      } else {
        cancelled = true;
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      cancelled = true;
    } finally {
      flow.current = null;
      setWaiting(undefined);
      if (cancelled) window.requestAnimationFrame(() => methodButtons.current[provider]?.focus());
    }
  });

  const emailVisible = Boolean(challenge) || available && (showEmail || !methods.length);
  const clearProvider = () => {
    setLinkProof(undefined);
    setProviderAddress(false);
    setEmailNotice("");
  };
  const chooseMethod = () => {
    setShowEmail(false);
    clearProvider();
    setChallenge(undefined);
    setCode("");
    setRetryAt(0);
    setFailure(undefined);
    setLinkConflict(false);
    window.requestAnimationFrame(() => methods[0] && methodButtons.current[methods[0]]?.focus());
  };
  const changeEmail = () => {
    if (linkProof) {
      clearProvider();
      setEmail("");
    }
    setChallenge(undefined);
    setRetryAt(0);
    setCode("");
    setFailure(undefined);
    setLinkConflict(false);
    setShowEmail(true);
  };
  const title = challenge ? "输入验证码" : emailVisible && linkProof ? "验证邮箱" : emailVisible && showEmail ? "邮箱登录" : "登录 AgentRoom";
  return <form className="friends-card friends-sign-in" data-testid="friends-account-login" onSubmit={event => {
    event.preventDefault();
    if (emailVisible && !linkConflict) void (challenge ? verify() : send());
  }}>
    <header className="friends-sign-in-header">
      <img src={mark} alt="" width="52" height="52" />
      <div>
        <h3>{title}</h3>
        {challenge ?
          <p role="status">验证码已发送至 <strong>{challenge.email ?? email}</strong>，{Number.isFinite(expiresAt)
            ? <>有效至 <time dateTime={challenge.expiresAt}>{expiryLabel.format(expiresAt)}</time></> : "10 分钟内有效"}。</p> :
          <p>{emailVisible ? providerAddress ? "将验证码发送到刚才选的邮箱。" : emailNotice || "我们会向这个地址发送一次性验证码。" : "使用同一邮箱，在各设备上找回好友和名片。"}</p>}
      </div>
    </header>
    {failure != null && <FriendsFailure message={friendError(failure)} error={failure} step="登录好友服务"
      origin={origin || (!desktop ? location.origin : undefined)} testId="friends-account-error" />}
    {linkConflict && proof && <button type="button" className="friends-button primary friends-sign-in-submit" disabled={busy}
      onClick={() => void run(() => finishProvider(proof, true))} data-testid="friends-account-use-existing">登录已绑定账号，保留旧名片</button>}
    {!emailVisible && methods.length > 0 && <>
      <div className="friends-sign-in-methods">
        {methods.map(provider => <button key={provider} type="button" className={`friends-provider-button ${provider}`}
          ref={button => { methodButtons.current[provider] = button ?? undefined; }}
          onClick={() => void startProvider(provider)} disabled={busy}
          data-testid={`friends-account-${provider}`}>
          <img src={provider === "apple" ? apple : google} alt="" />
          {friendsProviderLabels[provider]}
        </button>)}
        {waiting && <div className="friends-row friends-sign-in-wait">
          <small role="status">请在浏览器完成登录</small>
          <button type="button" className="friends-text" onClick={() => flow.current?.abort()} data-testid="friends-account-cancel">取消</button>
        </div>}
      </div>
      {available && <button type="button" className="friends-text friends-sign-in-alternative" onClick={() => {
        setShowEmail(true);
        setProof(undefined);
        setFailure(undefined);
        setLinkConflict(false);
      }} disabled={busy} data-testid="friends-account-email-option"><Mail size={17} />使用邮箱验证码</button>}
      {methods.includes("apple") && <p className="friends-sign-in-hint">已有账号？通过 Apple 登录时，请选择原账号的邮箱。</p>}
    </>}
    {!available && !methods.length && !challenge && <p className="friends-muted" role="status">当前服务没有可用的登录方式。</p>}
    {challenge ? <>
      <label className="friends-field">邮箱验证码<input key="code" ref={focusFriendsInput} required inputMode="numeric" autoComplete="one-time-code"
        pattern="[0-9]{6}" maxLength={6} value={code} readOnly={busy}
        onChange={event => setCode(event.target.value.replace(/\D/g, ""))} data-testid="friends-account-code" /></label>
      <label className="friends-field">名片昵称（首次登录选填）<input value={name} maxLength={64} autoComplete="nickname" readOnly={busy}
        onChange={event => setName(event.target.value)} data-testid="friends-account-name" /></label>
      {linkConflict ? <button type="button" className="friends-button primary friends-sign-in-submit" disabled={busy || code.length !== 6}
        onClick={() => void verify(true)} data-testid="friends-account-use-existing">登录已绑定账号，保留旧名片</button> :
        <button type="submit" className="friends-button primary friends-sign-in-submit" disabled={busy || code.length !== 6}
          data-testid="friends-account-verify">{busy ? "正在验证…" : "登录"}</button>}
      <div className="friends-actions friends-sign-in-actions">
        <button type="button" className="friends-text" disabled={busy || !available || retrySeconds > 0} onClick={() => void send()} data-testid="friends-account-resend">
          {retrySeconds > 0 ? `${retrySeconds} 秒后可重发` : "重发验证码"}
        </button>
        <button type="button" className="friends-text" disabled={busy} onClick={changeEmail} data-testid="friends-account-change-email">更换邮箱</button>
        {linkProof && methods.length > 0 && <button type="button" className="friends-text" disabled={busy}
          onClick={chooseMethod} data-testid="friends-account-methods">其他登录方式</button>}
      </div>
    </> : emailVisible && <>
      {!providerAddress && <label className="friends-field">邮箱<input key="email" ref={focusOnMount || showEmail ? focusFriendsInput : undefined} type="email" required maxLength={254}
        autoComplete="email" value={email} readOnly={busy} onChange={event => setEmail(event.target.value)} data-testid="friends-account-email" /></label>}
      <button type="submit" className="friends-button primary friends-sign-in-submit" disabled={busy || !providerAddress && !email.trim()} data-testid="friends-account-start">
        {busy ? "正在发送…" : "发送验证码"}
      </button>
      {(methods.length > 0 || linkProof) && <div className="friends-actions friends-sign-in-actions">
        {methods.length > 0 && <button type="button" className="friends-text friends-sign-in-back" disabled={busy}
          onClick={chooseMethod} data-testid="friends-account-methods"><ArrowLeft size={16} />其他登录方式</button>}
        {providerAddress && <button type="button" className="friends-text" disabled={busy} onClick={() => {
          setProviderAddress(false);
          setFailure(undefined);
        }} data-testid="friends-account-enter-email">手动填写邮箱</button>}
        {!providerAddress && linkProof && <button type="button" className="friends-text" disabled={busy} onClick={() => {
          clearProvider();
          setFailure(undefined);
        }}>继续用邮箱登录</button>}
      </div>}
    </>}
  </form>;
}
