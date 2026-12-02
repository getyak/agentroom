import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Image, KeyboardAvoidingView, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, ErrorText } from "../components/ui";
import { FriendsMobileClient, type FriendsProvider, type MobileFriendsState, type ProviderProof } from "../lib/friends";
import { makeStyles, useColors } from "../lib/theme";

const appMark = require("@agentstudio/brand/assets/agentroom-favicon.png");
const providerMarks = {
  apple: require("@agentstudio/brand/assets/sign-in-apple.png"),
  google: require("@agentstudio/brand/assets/sign-in-google.png"),
};
const providerLabels = { apple: "通过 Apple 继续", google: "通过 Google 继续" };

export function FriendsScreen({ openMatrix, matrixLabel }: { openMatrix: () => void; matrixLabel: string }) {
  const s = useStyles();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [client] = useState(() => new FriendsMobileClient());
  const [state, setState] = useState<MobileFriendsState>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const pending = useRef(false);
  const initialized = useRef(false);
  const [providerProof, setProviderProof] = useState<ProviderProof>();
  const [showEmail, setShowEmail] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState("");

  async function run(work: () => Promise<void>, refresh = false) {
    if (pending.current) return;
    pending.current = true;
    if (refresh) setRefreshing(true);
    else setBusy(true);
    setError(null);
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "暂时无法完成，请重试。"); }
    finally {
      pending.current = false;
      setBusy(false);
      setRefreshing(false);
    }
  }

  async function refresh() {
    const next = await (initialized.current ? client.refresh() : client.restore());
    initialized.current = true;
    setState(next);
  }

  useEffect(() => {
    void run(refresh, true);
    const subscription = AppState.addEventListener("change", value => {
      if (value === "active") void run(refresh, true);
    });
    return () => subscription.remove();
  }, [client]);

  const send = () => run(async () => {
    const result = await client.startEmail(email.trim());
    setChallenge(result.challengeId);
    setCode("");
  });
  const verify = () => run(async () => {
    setState(await client.verifyEmail(challenge, code, providerProof));
    setProviderProof(undefined);
    setChallenge("");
    setCode("");
  });
  const providerSignIn = (provider: FriendsProvider) => run(async () => {
    setProviderProof(undefined);
    const result = await client.signIn(provider);
    if (result === "email-required" || result && "providerReceipt" in result) {
      if (typeof result === "object") setProviderProof(result);
      setShowEmail(true);
      setError(!state?.auth?.available ? "此地址需要邮箱验证。当前服务暂未开启验证码登录。"
        : typeof result === "object" ? "请用验证码确认所选邮箱，下次即可直接登录。" : "请使用邮箱验证码登录。");
    } else if (result) {
      setState(result);
      setChallenge("");
      setCode("");
    }
  });

  const signedIn = state?.auth?.signedIn && state.profile;
  const accepted = state?.relationships.filter(item => item.state === "accepted") ?? [];
  const allowed = state?.auth?.providers ?? [];
  // The iOS account screen offers an equivalent Apple option whenever it offers Google.
  const providers: FriendsProvider[] = allowed.includes("apple") ? ["apple", ...allowed.filter(provider => provider === "google")] : [];
  const showMethods = !challenge && !!providers.length;
  const showEmailForm = !!state?.auth?.available && (showEmail || !showMethods);
  return <KeyboardAvoidingView style={s.root} behavior="padding">
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[s.scroll, { paddingTop: insets.top + 34, paddingBottom: insets.bottom + 28 }]}
      refreshControl={signedIn ? <RefreshControl refreshing={refreshing} onRefresh={() => void run(refresh, true)} /> : undefined}>
      <View style={s.content}>
        <View style={s.header}>
          <Image source={appMark} style={s.mark} accessible={false} />
          <Text accessibilityRole="header" style={s.title}>{signedIn ? "联系人" : "登录 AgentRoom"}</Text>
          <Text style={s.subtitle}>{signedIn ? "登录同一账号的设备会同步这里的好友。" : "使用同一邮箱，在 iPhone 和 Mac 上找回好友与名片。"}</Text>
        </View>
        {signedIn ? <>
          <View style={s.identity} testID="friends-mobile-account">
            <Text style={s.identityName}>{signedIn.name}</Text>
            <Text style={s.code} selectable>{signedIn.code}</Text>
          </View>
          <View style={s.list} testID="friends-mobile-contacts">
            {accepted.length ? accepted.map(({ person }) => <View key={person.code} style={s.contact} testID={`friends-mobile-contact-${person.code}`}>
              <View style={s.avatar}><Text style={s.avatarText}>{Array.from(person.name.trim()).slice(0, 1)}</Text></View>
              <View style={s.contactInfo}><Text style={s.contactName}>{person.name}</Text><Text style={s.code}>{person.code}</Text></View>
            </View>) : <Text style={s.empty}>还没有已添加的好友。</Text>}
          </View>
          <Button title="退出此设备的登录" variant="link" testID="friends-mobile-logout" disabled={busy || refreshing}
            onPress={() => void run(async () => {
              setState(await client.logout());
              setEmail("");
              setCode("");
              setChallenge("");
              setShowEmail(false);
            })} />
        </> : !state && refreshing ? <ActivityIndicator color={c.accent} /> : !state ?
          <Button title="重试" testID="friends-mobile-retry" disabled={busy || refreshing} onPress={() => void run(refresh, true)} /> :
          <View style={s.form} testID="friends-mobile-login">
            {showMethods && <>
              {providers.map(provider => <Pressable key={provider} accessibilityRole="button"
                accessibilityState={{ disabled: busy || refreshing }}
                style={({ pressed }) => [s.provider, pressed && s.pressed, (busy || refreshing) && s.dimmed]}
                disabled={busy || refreshing} testID={`friends-mobile-${provider}`} onPress={() => void providerSignIn(provider)}>
                <Image accessible={false} source={providerMarks[provider]} style={provider === "apple" ? s.appleLogo : s.googleLogo} />
                <Text style={provider === "apple" ? s.appleTitle : s.googleTitle}>{providerLabels[provider]}</Text>
              </Pressable>)}
              <Text style={s.hint}>已有账号？用 Apple 登录时，请共享原账号的邮箱。</Text>
              {state.auth?.available && !showEmail && <Button title="使用邮箱验证码" variant="link"
                disabled={busy || refreshing} testID="friends-mobile-email-option" onPress={() => setShowEmail(true)} />}
            </>}
            {providerProof && state.auth?.available && <Button title="继续用邮箱登录" variant="link"
              disabled={busy || refreshing} onPress={() => { setProviderProof(undefined); setError(null); }} />}
            {showEmailForm && (challenge ? <>
              <Text style={s.hint}>验证码已发到 {email}，10 分钟内有效。</Text>
              <TextInput testID="friends-mobile-code" accessibilityLabel="邮箱验证码" placeholder="6 位验证码" placeholderTextColor={c.muted}
                autoComplete="one-time-code" textContentType="oneTimeCode" inputMode="numeric" maxLength={6} style={s.input}
                value={code} onChangeText={value => setCode(value.replace(/\D/g, ""))} editable={!busy} autoFocus />
              <Button title="登录" tone="door" testID="friends-mobile-verify" busy={busy} disabled={refreshing || code.length !== 6} onPress={() => void verify()} />
              <Button title="重发验证码" variant="link" disabled={busy || refreshing} onPress={() => void send()} />
              <Button title="更换邮箱" variant="link" disabled={busy || refreshing} onPress={() => { setChallenge(""); setCode(""); setError(null); }} />
            </> : <>
              <TextInput testID="friends-mobile-email" accessibilityLabel="邮箱" autoCapitalize="none" autoCorrect={false}
                placeholder="邮箱地址" placeholderTextColor={c.muted} style={s.input} autoComplete="email" inputMode="email" maxLength={254}
                value={email} onChangeText={setEmail} editable={!busy} onSubmitEditing={() => { if (email.trim()) void send(); }} />
              <Button title="获取验证码" tone="door" testID="friends-mobile-send" busy={busy} disabled={refreshing || !email.trim()} onPress={() => void send()} />
            </>)}
            {!state.auth?.available && !providers.length && <Text style={s.empty}>当前好友服务暂未开放登录。</Text>}
          </View>}
        <ErrorText text={error} testID="friends-mobile-error" />
        <Button title={matrixLabel} variant="link" testID="friends-mobile-matrix" onPress={openMatrix} disabled={busy} />
      </View>
    </ScrollView>
  </KeyboardAvoidingView>;
}

const useStyles = makeStyles(c => ({
  root: { flex: 1 },
  scroll: { flexGrow: 1, paddingHorizontal: 24 },
  content: { width: "100%", maxWidth: 440, alignSelf: "center", gap: 18 },
  header: { alignItems: "flex-start", gap: 9, marginBottom: 6 },
  mark: { width: 48, height: 48, borderRadius: 12, marginBottom: 7 },
  title: { color: c.text, fontSize: 32, fontWeight: "700", letterSpacing: -0.7 },
  subtitle: { color: c.muted, fontSize: 15, lineHeight: 23, maxWidth: 320 },
  form: { gap: 10, borderRadius: 20, borderWidth: 1, borderColor: c.border, backgroundColor: c.glass, padding: 16 },
  provider: { minHeight: 46, overflow: "hidden", paddingVertical: 6, paddingHorizontal: 42, justifyContent: "center", alignItems: "center",
    backgroundColor: "#FFFFFF", borderColor: "#747775", borderWidth: 1, borderRadius: 9 },
  appleLogo: { position: "absolute", left: 0, width: 44, height: 44, resizeMode: "contain", borderRadius: 9 },
  googleLogo: { position: "absolute", left: 16, width: 18, height: 18, resizeMode: "contain" },
  appleTitle: { textAlign: "center", fontSize: 19, color: "#121212", fontWeight: "500" },
  googleTitle: { textAlign: "center", fontSize: 15, color: "#1F1F1F", fontWeight: "600" },
  pressed: { backgroundColor: "#F3F4F4" },
  dimmed: { opacity: 0.65 },
  hint: { color: c.muted, fontSize: 13, lineHeight: 20 },
  input: { color: c.text, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, borderRadius: 10,
    minHeight: 46, paddingVertical: 10, paddingHorizontal: 12, fontSize: 16 },
  identity: { padding: 15, gap: 4, backgroundColor: c.glass, borderColor: c.border, borderWidth: 1, borderRadius: 15 },
  identityName: { fontSize: 18, fontWeight: "700", color: c.text },
  list: { paddingHorizontal: 12, borderRadius: 15, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface },
  contact: { flexDirection: "row", alignItems: "center", paddingVertical: 11, gap: 11 },
  avatar: { width: 36, height: 36, alignItems: "center", justifyContent: "center", backgroundColor: c.accentSoft, borderRadius: 12 },
  avatarText: { color: c.accent, fontWeight: "700", fontSize: 15 },
  contactInfo: { flex: 1, gap: 3 },
  contactName: { color: c.text, fontSize: 16, fontWeight: "600" },
  code: { color: c.muted, fontSize: 13, fontVariant: ["tabular-nums"] },
  empty: { color: c.muted, paddingVertical: 13, lineHeight: 22 },
}));
