import { AccountDraftConflict, useAccountConversationDraft } from "./account-conversation-draft";
import type { ConversationRead, ConversationReadHead } from "./conversation-reading";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Check, Ellipsis, Hand, ImagePlus, Link2, RefreshCw, UserPlus } from "lucide-react";
import { api, key, RequestError } from "./api";
import { FriendMessageReactions, FriendRoom, FriendRooms, type FriendReaction, type FriendRoomSummary, type SourceAgent } from "./FriendsGroups";
import { FriendReplyButton, FriendReplyPreview, FriendReplyQuote, jumpToFriendMessage, type FriendReplyTarget } from "./FriendReply";
import { Avatar, friendPersonPortrait } from "./ContactAvatar";
import { ConversationIdentity } from "./MessengerIdentity";
import { abandonFriendMedia, friendMediaNeedsReselection } from "./friend-media";
import { FriendMediaCards, FriendMediaDraftList, FriendMediaPicker, friendMediaParts, useFriendMediaDraft } from "./FriendMedia";
import { ChatComposer } from "./ChatComposer";
import { ChatSendButton } from "./ChatMessage";
import { ComposerEmojiButton, submitComposerOnEnter } from "./ComposerEmojiButton";
import { ChatWebLink } from "./ChatWebLink";
import { GroupInvitationMessage } from "./GroupInvitationMessage";
import { useFriendsAccount } from "./FriendsAccount";
import { FriendsFailure } from "./FriendsFailure";
import { friendRequestReceipt, friendsUnconfigured, retryFriendsRead, sendFriendRequestWithReadback } from "./friends-diagnostics";
import { ContactLabels, friendLabelTarget } from "./ContactLabels";
import { ContactAgentNames, ContactSharedAgents } from "./ContactSharedAgents";
import type { FriendsProvider } from "./friends-provider";
import { FriendsSignIn, focusFriendsInput } from "./FriendsSignIn";
import { FriendShareEntry, ShareField, SharedAgentIdentity } from "./FriendShare";
import { SyncedFriendContactPreferences } from "./FriendContactPreferences";
import { applyFriendDecision, type FriendContactPreference } from "./friends-account-state";
import { friendAction as act, friendError as errorText, readFriendDecision, type FriendDecision, type FriendDecisionReply } from "./friend-api";
import { confirmFriendDraftTarget, friendDraftRecipients, friendDraftScope, friendDraftTargetKey, readFriendDraftTarget } from "./friend-draft-handoff";
import { friendShareUrl, readFriendShareHash, readFriendShareUrl, type FriendShareTarget } from "./friend-share-links";
import { desktopBridge } from "./native";
import { ProfileHomeAccount } from "./ProfileHomeAccount";
import { ReceivedAgentInvitations } from "./ReceivedAgentInvitations";
import type { ReceivedAgentInvitation } from "./received-agent-api";
import { PairedRunnerPanel } from "./PairedRunnerPanel";
import { matrixFriendAddress, matrixFriendLink } from "./matrix-friend-address";
import type { MatrixFriendPreview, MatrixSnapshot } from "./matrix-contract";
import { ProfileActions, ProfileStats, SocialProfileCard, SocialProfileEditor, type Person, type SocialContact, type SocialProfile, type SocialProfileInput } from "./SocialProfile";
import type { Contact } from "./types";
import { useFriendReadPosition } from "./use-friend-read-position";
import type { ConversationPreference } from "./conversation-preferences";
import type { ReceivedAgentPage } from "./received-agent-api";
import type { OwnedThreadPage } from "./web-agent-api";
import { FriendImageDraft, FriendMessageImage, prepareFriendImage } from "./FriendImage";
import { FriendHistoryControl, useFriendHistory, type FriendHistoryPage } from "./FriendHistory";
import { confirmedFriendMessage, friendMessageDisplay, friendTextPayload, type FriendMessageBody, type FriendSendReceipt } from "./friend-message-content";
import { pendingChatRow, type ChatSend } from "./chat-outbox";
import { useFriendSendQueue } from "./use-friend-send-queue";
import { FriendPendingMessage } from "./FriendPendingMessage";
import type { FriendImageDescriptor } from "./friend-image-contract";
import { peerMessageDay, peerMessageTime, startsPeerMessageDay } from "./peer-message-time";
import "./friends.css";
import "./peer-message.css";

type Relationship = {
  person: Person;
  direction: "incoming" | "outgoing";
  state: "pending" | "accepted" | "declined" | "withdrawn" | "removed";
  source: "code" | "invite";
  version: number;
  updatedAt?: string;
};
type Invitation = { id: string; expiresAt: string; claims: number; revealable?: boolean };
type ProfileAgent = { id: string; name: string };
export type FriendsState = {
  cardSentRequests?: boolean;
  cardOwnedShares?: boolean;
  cardContactShares?: boolean;
  cardAccessApprovals?: boolean;
  enabled: boolean;
  profile: Person | null;
  relationships: Relationship[];
  invitation: Invitation | null;
  origin?: string;
  macDownloadUrl?: string;
  revision?: number;
  rooms?: FriendRoomSummary[];
  auth?: { required: boolean; available: boolean; signedIn: boolean; providers?: FriendsProvider[] };
  emailDiscovery?: boolean;
  profileAgents?: ProfileAgent[];
  localProfileAgents?: ProfileAgent[];
  otherProfileAgents?: ProfileAgent[];
  managedMatrix?: boolean;
  matrixWebOrigin?: string;
  sessionExpired?: boolean;
  profileNameEditing?: boolean;
  messageReactions?: boolean;
  messageReplies?: boolean;
  messageReceiptVersion?: number;
  friendMediaVersion?: number;
  readPositions?: boolean;
  conversationReads?: ConversationRead[];
  conversationReadHeads?: ConversationReadHead[];
  mobileSourceRetirement?: boolean;
  directImageWrites?: boolean;
  friendInbox?: { direct: { code: string; lastMessageAt: number; unread: boolean }[]; groupUnread: string[] };
  conversationPreferences?: ConversationPreference[];
  conversationMute?: boolean;
  conversationDrafts?: boolean;
  conversationPreferenceSources?: string[];
  receivedConversations?: ReceivedAgentPage;
  receivedAgentResume?: true;
  receivedAgentExcerpt?: true;
  boundSessionRevocation?: true;
  ownedAgentThreads?: OwnedThreadPage;
  localOwnedWorkspaceId?: string;
  requestActors?: boolean;
  friendJoinActor?: boolean;
  socialProfile?: SocialProfile;
  socialContacts?: SocialContact[];
  contactPreferences?: FriendContactPreference[];
  contactLabelOverrides?: boolean;
  contactLabelsSet?: string[];
};
type Invite = { id: string; url: string; expiresAt: string };
type FriendMessage = FriendMessageBody & { createdAt: string; reactions?: FriendReaction[]; replyTo?: string; image?: FriendImageDescriptor };
type Candidate = { person: Person; socialProfile?: SocialProfile; relationship?: Relationship | null; self?: boolean; token?: string; managedMatrixId?: string; foundByEmail?: boolean };


const timestamp = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const fullEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const accountKey = (state: FriendsState | null) => state?.profile ? JSON.stringify([state.origin || location.origin, state.profile.code]) : undefined;

function contactHost(origin: string | undefined) {
  if (!origin) return;
  try {
    const url = new URL(origin);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (origin === url.origin && (url.protocol === "https:" || (local && url.protocol === "http:"))) return url.hostname;
  } catch { /* An older service may omit its origin. */ }
}

function FriendProfile({ person, viewer, social, origin, serviceHost, relationship, friendVersion, revision, busy, labelTarget, receivedInvitations, sharedAgentNames = [], scopedAgentShares, editable, back, onFollow, onMessage }: {
  person: Person; viewer: Person; social: boolean; origin: string; revision?: number; busy: boolean; back: () => void;
  serviceHost?: string; relationship?: "好友" | "互相关注"; friendVersion?: number;
  labelTarget?: string; receivedInvitations?: (hasProfileAgentNames: boolean) => ReactNode;
  sharedAgentNames?: string[]; scopedAgentShares?: boolean; editable: boolean;
  onFollow: (following: boolean) => void; onMessage: () => void;
}) {
  const [agents, setAgents] = useState<{ items: { name: string }[]; friendVersion?: number }>();
  const [loaded, setCard] = useState<{ profile: SocialProfile; friendVersion?: number }>();
  const [error, setError] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  useEffect(() => {
    let current = true;
    let refreshing = false;
    const load = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        if (social) {
          const { socialProfile } = await act<{ socialProfile: SocialProfile }>("profile-view", { code: person.code, actorCode: viewer.code });
          if (socialProfile.person.code !== person.code) throw new Error("名片已变化，请重新打开。");
          if (current) setCard({ profile: socialProfile, friendVersion });
        } else {
          const result = await act<{ agents: { name: string }[] }>("profile-agents", { code: person.code });
          if (current) setAgents({ items: result.agents, friendVersion });
        }
        if (current) setError("");
      } catch (failure) {
        if (current) { setCard(undefined); setAgents(undefined); setError(errorText(failure)); }
      } finally { refreshing = false; }
    };
    void load();
    const timer = social ? window.setInterval(() => void load(), 15000) : undefined;
    return () => { current = false; window.clearInterval(timer); };
  }, [person.code, viewer.code, revision, social, friendVersion]);
  const card = useMemo(() => {
    if (!loaded) return;
    if (friendVersion !== undefined && loaded.friendVersion === friendVersion) return loaded.profile;
    return { ...loaded.profile, presence: undefined, friendAgents: undefined };
  }, [loaded, friendVersion]);
  const names = social ? card?.friendAgents
    : friendVersion !== undefined && agents?.friendVersion === friendVersion ? agents.items.map(agent => agent.name) : undefined;
  const canMessage = Boolean(relationship) && (card?.canMessage ?? true);
  const rosters = relationship && <div className="friends-profile-rosters">
    <section aria-label="对方共享给我" data-testid="friends-profile-agents-received">
      <h3>对方共享给我</h3>
      <ContactAgentNames names={names ?? []} testId="friends-peer-profile-agent" />
      {receivedInvitations?.(Boolean(names?.length) || friendVersion !== undefined && names === undefined)}
      {!scopedAgentShares && !names?.length && (names !== undefined || friendVersion === undefined) &&
        <p className="friends-muted" role="status">对方暂未共享 Agent。</p>}
    </section>
    <section aria-label="我共享给对方" data-testid="friends-profile-agents-shared">
      <h3>我共享给对方</h3>
      <ContactAgentNames names={sharedAgentNames} testId="friends-profile-shared-agent" />
      {scopedAgentShares ? <ContactSharedAgents actorCode={viewer.code} recipientCode={person.code} revision={revision}
        hasProfileAgentNames={sharedAgentNames.length > 0} /> : !sharedAgentNames.length &&
        <p className="friends-muted" role="status">你暂未向对方共享 Agent。</p>}
    </section>
  </div>;
  return <section className="friends-card friends-peer-profile" data-testid="friends-peer-profile">
    <div className="friends-peer-toolbar">
      <button type="button" className="friends-button social-profile-back"
        data-testid="friends-peer-profile-back" onClick={back} autoFocus><ArrowLeft size={16} aria-hidden="true" />返回</button>
      <details className="friends-peer-details">
        <summary aria-label="更多资料" title="更多资料" data-testid="friends-peer-more"><Ellipsis size={19} aria-hidden="true" /></summary>
        <div className="friends-contact-identity" data-testid="friends-peer-identity">
          <ShareField label="好友码" value={person.code} testId="friends-peer-code" onCopied={setCopyNotice} />
          {copyNotice && <small className={copyNotice === "已复制" ? "sr-only" : undefined} role="status">{copyNotice}</small>}
          {serviceHost && <dl className="friends-peer-service"><div><dt>好友服务</dt><dd><bdi>{serviceHost}</bdi></dd></div></dl>}
          {card && <ProfileStats counts={card.counts} />}
        </div>
      </details>
    </div>
    <SocialProfileCard profile={card} peer={{ person }} origin={origin} rosters={rosters}
      labels={<ContactLabels target={labelTarget} />}
      actions={viewer.code !== person.code && (canMessage || card) && <ProfileActions
        profile={{ following: card?.following ?? false, followsYou: card?.followsYou ?? false, canMessage }}
        busy={busy} showFollow={Boolean(card)} onFollow={onFollow} onMessage={onMessage} />} />
    {error ? <p role="alert" className="friends-error">{error}</p> : !card && !agents &&
      <p className="friends-muted" role="status">正在读取名片…</p>}
    {editable && <SyncedFriendContactPreferences actorCode={viewer.code} code={person.code} />}
  </section>;
}

function registrationKey(browser: boolean) {
  if (browser) {
    try {
      const existing = sessionStorage.getItem("agentroom.friends.registration");
      if (existing) return existing;
      const id = key();
      sessionStorage.setItem("agentroom.friends.registration", id);
      return id;
    } catch { /* The current screen can still create a profile. */ }
  }
  return key();
}

type FriendChatDraft = { text: string; canSend: () => boolean; clientId?: string; consumeAutomaticSend?: () => boolean; onDelivered?: () => void };
type FriendChatMedia = {
  relationshipVersion: number; canWrite: boolean; isCurrent: () => boolean;
  verifyAccess: (signal: AbortSignal) => Promise<boolean>;
};

type WorkspaceFriendChat = { toolbar: ReactNode; onBack: () => void; covered: boolean };

function FriendChat({ profile, friend, friendshipAt, workspace, social, revision, refreshCount, accountRefreshes, messageReactions, messageReplies, messageReceiptVersion, friendMediaVersion, readPositions, onBack, handoff, media, contact, onConversationReady }: {
  profile: Person; friend: Person; friendshipAt?: string; workspace?: WorkspaceFriendChat;
  social: boolean; revision?: number; refreshCount: number;
  accountRefreshes?: boolean; messageReactions?: boolean; messageReplies?: boolean; messageReceiptVersion?: number; friendMediaVersion?: number; readPositions?: boolean; onBack: () => void; handoff?: FriendChatDraft;
  media?: FriendChatMedia;
  onConversationReady?: (key: string) => void;
  contact?: { hidden: boolean; open: (trigger: HTMLButtonElement) => void; buttonRef: RefObject<HTMLButtonElement | null> };
}) {
  const draftSync = useAccountConversationDraft(profile.code, handoff ? undefined : `direct/${friend.code}`, handoff?.text);
  const { text: draft, edit: setDraft } = draftSync;
  const [replyTarget, setReplyTarget] = useState<FriendReplyTarget | null>(null);
  const [image, setImage] = useState<string>();
  const [imageEligible, setImageEligible] = useState(false);
  const [accessVerified, setAccessVerified] = useState(false);
  const [imageError, setImageError] = useState("");
  const [preparingImage, setPreparingImage] = useState(false);
  const fileTarget = { code: friend.code };
  const fileDraft = useFriendMediaDraft(profile.code, fileTarget);
  const [stagingFiles, setStagingFiles] = useState(false);
  const canAttachFiles = friendMediaVersion === 1 && Boolean(media) && !handoff;
  const actorCode = social || handoff || messageReplies ? profile.code : undefined;
  const tooLong = draft.trim().length > (image ? 3990 : 4000);
  const replyUnavailable = Boolean(replyTarget && !messageReplies);
  const canSendImage = Boolean(media?.canWrite && imageEligible);
  const imageUnavailable = Boolean(image && !canSendImage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const outboxScope = JSON.stringify([profile.code, "direct", friend.code, handoff?.clientId ?? null]);
  const outbox = useFriendSendQueue(outboxScope);
  const { queued, current: pending, remove: removePending } = outbox;
  const sending = useRef(false);
  const handoffDelivered = useRef(false);
  const lockedDraft = Boolean(handoff?.clientId && !handoffDelivered.current);
  const composerForm = useRef<HTMLFormElement>(null);
  const active = useRef(true);
  const upload = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const generation = useRef(0);
  const follow = useRef(true);
  const clearAccess = useCallback(() => {
    setAccessVerified(false);
    setImageEligible(false);
    setReplyTarget(null);
  }, []);
  const history = useFriendHistory<FriendMessage>(profile.code, { code: friend.code }, list, problem => {
    generation.current++;
    clearAccess();
    setError(errorText(problem));
  }, messageReceiptVersion === 1);
  const { messages, latest, clear } = history;
  const byMessageId = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages]);
  const last = messages.at(-1);
  const head = queued[0];
  const requiresReceipt = messageReceiptVersion === 1;
  const outgoing = queued.filter(send => pendingChatRow(messages, send, profile.code, requiresReceipt));
  useEffect(() => {
    if (busy || !head || pendingChatRow(messages, head, profile.code, requiresReceipt) || (handoff && !handoff.canSend())) return;
    if (removePending(head.clientId) && handoff && head.clientId === handoff.clientId && !handoffDelivered.current) {
      setDraft("");
      handoffDelivered.current = true;
      handoff.onDelivered?.();
    }
  }, [busy, handoff, head, messages, profile.code, removePending, requiresReceipt, setDraft]);
  const visibleForReading = !contact?.hidden && !workspace?.covered;
  useFriendReadPosition(readPositions && visibleForReading ? profile.code : undefined, { code: friend.code }, last?.id, list, refreshCount);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; upload.current?.abort(); };
  }, []);

  useEffect(() => {
    upload.current?.abort();

    setImage(undefined);
    setImageError("");
  }, [media?.relationshipVersion]);

  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const result = await act<FriendHistoryPage<FriendMessage> & { directImageEligible?: boolean }>("messages", { code: friend.code, ...(actorCode && { actorCode }), ...(readPositions && { includeOutgoingReceipts: true }) });
      if (version === generation.current) {
        setAccessVerified(true);
        latest(result); setImageEligible(result.directImageEligible === true); setError("");
        if (visibleForReading) onConversationReady?.(`direct/${friend.code}`);
      }
    } catch (error) {
      if (version === generation.current) {
        if (error instanceof RequestError && [401, 403, 409].includes(error.status)) {
          clear();
          clearAccess();
        }
        setError(errorText(error));
      }
    }
  }, [actorCode, clear, clearAccess, friend.code, latest, onConversationReady, readPositions, visibleForReading]);

  useEffect(() => {
    void refresh();
    const timer = revision === undefined && !accountRefreshes ? window.setInterval(() => void refresh(), 4000) : undefined;
    return () => { window.clearInterval(timer); generation.current++; };
  }, [accountRefreshes, refresh, revision, refreshCount]);

  useEffect(() => {
    if (!contact?.hidden && list.current && follow.current) list.current.scrollTop = list.current.scrollHeight;
  }, [contact?.hidden, last?.id, outgoing.at(-1)?.clientId]);

  const selectImage = async (file: File) => {
    if (preparingImage || busy || fileDraft.files.length || !canSendImage || !media?.isCurrent()) return;
    setPreparingImage(true);
    setImageError("");
    try {
      const base64 = await prepareFriendImage(file);
      if (active.current && media.isCurrent()) setImage(base64);
    } catch (error) {
      if (active.current && media.isCurrent()) setImageError(errorText(error));
    } finally { if (active.current) setPreparingImage(false); }
  };

  const transmit = async (submission: ChatSend) => {
    if (submission.mediaExpired || !accessVerified || sending.current || pending.current[0]?.clientId !== submission.clientId || !active.current || (handoff && !handoff.canSend())) return;
    const { clientId, text, replyTo, image, media: files } = submission;
    if (files?.length && (!canAttachFiles || !media?.isCurrent() || submission.relationshipVersion !== media.relationshipVersion) ||
        replyTo && !messageReplies || image && (!canSendImage || !media?.isCurrent() || submission.relationshipVersion !== media.relationshipVersion)) {
      setError("当前无法发送这条消息，请检查联系人权限。");
      return;
    }
    if (!outbox.markAttempted(submission)) { setError("无法更新待发送消息。"); return; }
    sending.current = true;
    setBusy(true);
    setError("");
    setImageError("");
    try {
      const target = { code: friend.code, clientId, ...(replyTo && { replyTo }),
        ...(messageReceiptVersion === 1 && { receiptVersion: 1 }) };
      let result: { message: FriendMessage; receipt?: FriendSendReceipt };
      if (image) {
        const controller = new AbortController();
        upload.current = controller;
        result = await api<typeof result>("/friends/direct-image", {
          ...target, action: "send-direct-image", actorCode: profile.code, caption: text, base64: image,
        }, "POST", controller.signal);
        if (controller.signal.aborted || !media?.isCurrent()) return;
      } else {
        result = await act<typeof result>("send", {
          ...target, ...friendTextPayload(text, messageReceiptVersion, files), ...(files?.length ? { actorCode: profile.code } : actorCode && { actorCode }),
          ...((handoff || desktopBridge()) && { expectedProfileCode: profile.code }),
        });
      }
      if (pending.current[0]?.clientId !== submission.clientId) return;
      const message = confirmedFriendMessage(result, clientId, profile.code, requiresReceipt);
      removePending(clientId);
      if (!active.current || (handoff && !handoff.canSend())) return;
      generation.current++;
      history.append(message);
      if (clientId === handoff?.clientId) {
        setDraft("");
        handoffDelivered.current = true;
        handoff.onDelivered?.();
      }
      void refresh();
    } catch (failure) {
      if (active.current && pending.current[0]?.clientId === submission.clientId && !upload.current?.signal.aborted) {
        if (friendMediaNeedsReselection(failure)) outbox.markMediaExpired(clientId);
        setError(errorText(failure));
      }
    } finally {
      upload.current = null;
      sending.current = false;
      if (active.current) setBusy(false);
    }
  };

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (stagingFiles || (!text && !image && !fileDraft.files.length) || tooLong || (handoff && pending.current.length > 0) || preparingImage || replyUnavailable || imageUnavailable) return;
    if (handoff && !handoff.canSend()) {
      setError("好友关系或账号已变化，请重新选择。");
      return;
    }
    if (image && !media?.isCurrent()) return;
    const handoffId = handoffDelivered.current ? undefined : handoff?.clientId;
    if (handoffId && (text !== handoff?.text.trim() || replyTarget || image)) {
      setError("请先核查这份草稿的发送回执。");
      return;
    }
    const delivery = draftSync.captureDelivery();
    const expectedVersion = media?.relationshipVersion;
    let staged: Awaited<ReturnType<typeof fileDraft.stage>> | undefined;
    if (fileDraft.files.length) {
      if (!canAttachFiles || image || !media?.isCurrent()) return;
      setStagingFiles(true);
      try {
        staged = await fileDraft.stage();
        if (!active.current || !media.isCurrent()) return;
      } catch { return; }
      finally { if (active.current) setStagingFiles(false); }
    }
    const submission = { text, image, media: staged, clientId: handoffId ?? key(), replyTo: messageReplies ? replyTarget?.id : undefined,
      createdAt: new Date().toISOString(), ...((image || staged?.length) && { relationshipVersion: expectedVersion }) };
    if (!outbox.enqueue(submission)) {
      setError("无法在此设备保存待发消息，草稿已保留。");
      return;
    }
    follow.current = true;
    draftSync.clearSent(delivery);
    setReplyTarget(null);
    setImage(undefined);
    fileDraft.clear();
  };
  useEffect(() => {
    if (accessVerified && head && !head.attempted && !busy && pendingChatRow(messages, head, profile.code, requiresReceipt)) void transmit(head);
  });
  const consumeAutomaticSend = handoff?.consumeAutomaticSend;
  useEffect(() => {
    if (consumeAutomaticSend?.()) composerForm.current?.requestSubmit();
  }, [consumeAutomaticSend]);

  const acceptedTime = Date.parse(friendshipAt ?? "");
  const welcomeInView = Number.isFinite(acceptedTime) &&
    (!history.hasMore || acceptedTime >= Date.parse(messages[0]?.createdAt ?? ""));
  const welcomeBefore = welcomeInView ? messages.findIndex(message => Date.parse(message.createdAt) >= acceptedTime) : -1;
  const welcome = welcomeInView && <div className="friends-friendship-notice" data-testid="friends-friendship-notice">
    <time dateTime={friendshipAt}>{new Date(acceptedTime).toLocaleString("zh-CN", {
      year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
    })}</time>
    <span><Hand size={15} aria-hidden="true" />你们成为好友啦，打个招呼吧！</span>
  </div>;
  const openContact = (trigger: HTMLButtonElement) => { history.cancelOlder(); contact?.open(trigger); };
  const portrait = <Avatar contact={friendPersonPortrait(friend.code, friend.name)} size="small" />;
  const ownPortrait = workspace ? <Avatar contact={friendPersonPortrait(profile.code, profile.name)} size="small" /> : undefined;
  const contactPortrait = contact ? <button type="button" className="friends-chat-avatar" ref={contact.buttonRef}
    data-testid="friends-chat-contact" aria-label="查看好友名片" title="查看好友名片" onClick={event => openContact(event.currentTarget)}>{portrait}</button> : portrait;

  return <section className={workspace ? "friends-chat friends-workspace-chat" : "friends-chat"} data-testid="friends-chat" hidden={contact?.hidden}>
    {workspace ? <header className="im-header im-conversation-header">
      <button type="button" className="im-icon" aria-label="返回聊天列表" data-testid="im-back" onClick={workspace.onBack}><ArrowLeft size={21} /></button>
      {workspace.toolbar}
      {contact ? <ConversationIdentity name={friend.name} portrait={portrait} status="私信" className="im-chat-contact-trigger"
        testId="friends-chat-contact" onOpen={openContact} buttonRef={contact.buttonRef} opensDialog={false} />
        : <>{portrait}<div className="im-header-copy"><strong dir="auto">{friend.name}</strong><small>私信</small></div></>}
    </header> : <header className="friends-row">
      <button type="button" className="friends-button" onClick={onBack} disabled={busy} data-testid="friends-chat-back"><ArrowLeft size={16} />好友</button>
      <div className="friends-portrait-label">{contactPortrait}<span><strong>{friend.name}</strong><small>{friend.code}</small></span></div>
    </header>}
    {lockedDraft && <p className="friends-muted" data-testid="friends-draft-confirmed-recipient">本次发送：{friend.name} · {friend.code}</p>}
    <div className={workspace ? "im-timeline friends-workspace-timeline" : "friends-messages"} role="log" aria-label="好友消息" ref={list} onScroll={event => {
      const node = event.currentTarget;
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
    }}>
      <FriendHistoryControl {...history} />
      {messages.map((message, index) => {
        const mine = message.from === profile.code;
        const sentAt = new Date(message.createdAt);
        const welcomeOnDay = index === welcomeBefore && sentAt.toDateString() === new Date(acceptedTime).toDateString();
        const startsDay = workspace && !welcomeOnDay && startsPeerMessageDay(sentAt, new Date(messages[index - 1]?.createdAt ?? NaN));
        const quote = message.replyTo && <FriendReplyQuote target={byMessageId.get(message.replyTo)}
          onJump={id => jumpToFriendMessage(list.current, id)} />;
        const body = <>
          <span dir="auto" data-friend-message-body>{message.image ? friendMessageDisplay(message, Boolean(media)) : <ChatWebLink text={friendMessageDisplay(message)}><GroupInvitationMessage text={message.text} ownMessage={mine} /></ChatWebLink>}</span>
          {message.image && media && <FriendMessageImage key={media.relationshipVersion} image={message.image} messageId={message.id} actorCode={profile.code}
            code={friend.code} isCurrent={media.isCurrent} verifyAccess={media.verifyAccess} />}
          {friendMediaParts(message).length > 0 && <FriendMediaCards files={friendMediaParts(message)}
            actorCode={profile.code} messageId={message.id} target={fileTarget} />}
        </>;
        const reply = messageReplies && <FriendReplyButton disabled={busy || lockedDraft} onReply={() => {
          setReplyTarget(message);
          composerInput.current?.focus();
        }} />;
        const layout = (picker?: ReactNode, details?: ReactNode) => <div className="im-peer-message-body">
          {quote}
          <div className="im-peer-message-line">
            <div className="im-peer-bubble">{body}</div>
            <div className="im-peer-message-controls">
              {reply}{picker}
              {Number.isFinite(sentAt.getTime()) && <time className="im-peer-message-time" dateTime={message.createdAt}>{peerMessageTime.format(sentAt)}</time>}
            </div>
          </div>
          {details}
        </div>;
        const reactions = messageReactions && <FriendMessageReactions message={message} profile={profile} name={() => friend.name}
          layout={workspace ? layout : undefined}
          submit={async (emoji, clientId) => {
            await act("react", { code: friend.code, actorCode: profile.code, messageId: message.id, emoji, clientId });
            history.react(message.id, emoji);
            await refresh();
          }} />;
        return <Fragment key={message.id}>
          {index === welcomeBefore && welcome}
          {startsDay && <div className="im-date im-peer-message-date" data-testid="friends-message-date"><span>{peerMessageDay.format(sentAt)}</span></div>}
          <article className={`${workspace ? "im-peer-message" : "friends-message"} ${mine ? "mine" : ""}`}
            data-testid="friends-message" data-friend-message-id={message.id} tabIndex={-1}>
            {workspace ? <>
              {mine ? ownPortrait : contact ? <button type="button" className="im-peer-message-contact"
                aria-label={`查看${friend.name}的好友名片`} data-testid="friends-message-contact" onClick={event => openContact(event.currentTarget)}>{portrait}</button> : portrait}
              {reactions || layout()}
            </> : <>
              {quote}{body}
              <time dateTime={message.createdAt}>{timestamp(message.createdAt)}</time>
              <div className="friends-message-tools">{reply}{reactions}</div>
            </>}
          </article>
        </Fragment>;
      })}
      {welcomeBefore === -1 && welcome}
      {messages.length === 0 && !welcomeInView && !outgoing.length && <p className="friends-muted">还没有消息。</p>}
      {outgoing.map(item => <FriendPendingMessage key={item.clientId} send={item} sending={busy && item === head} portrait={ownPortrait}
        reply={item.replyTo ? byMessageId.get(item.replyTo) : undefined} jump={id => jumpToFriendMessage(list.current, id)}
        retry={item === head && !item.mediaExpired ? () => void transmit(item) : undefined}
        recoverMedia={item.mediaExpired ? () => {
          const quote = item.replyTo ? byMessageId.get(item.replyTo) : undefined;
          if (draft.trim() || replyTarget || fileDraft.files.length || item.replyTo && !quote) {
            setError("当前输入框有草稿，或原引用暂不可见。请先处理当前草稿或载入原消息。");
            return;
          }
          if (!removePending(item.clientId)) return;
          abandonFriendMedia(profile.code, item.media);
          setDraft(item.text);
          setReplyTarget(quote ?? null);
          setError("草稿已恢复，请重新选择附件。");
        } : undefined}
        discard={() => {
          if (!removePending(item.clientId)) return;
          abandonFriendMedia(profile.code, item.media);
          setError("");
        }} />)}
    </div>
    {error && <p role="alert" className="friends-error">{error}</p>}
    {imageError && <p role="alert" className="friends-error">{imageError}</p>}
    {tooLong && <p role="status" className="friends-muted">{image ? "图片说明最多 3990 字。" : "好友消息最多 4000 字，请删减草稿后发送。"}</p>}
    {replyTarget && <FriendReplyPreview target={replyTarget} disabled={busy} onCancel={() => {
      setReplyTarget(null);
      composerInput.current?.focus();
    }} />}
    {replyUnavailable && <p role="status" className="friends-muted">当前服务无法发送引用。可等服务恢复，或取消引用后发送。</p>}
    {image && media && <FriendImageDraft base64={image} disabled={busy || preparingImage} onRemove={() => {
      setImage(undefined);
      setImageError("");
      composerInput.current?.focus();
    }} />}
    {preparingImage && <p role="status" className="friends-muted">正在准备图片…</p>}
    {imageUnavailable && media && <p role="status" className="friends-muted">当前服务暂停了图片发送。可保留图片，或移除图片后发送文字。</p>}
    <AccountDraftConflict draft={draftSync} />
    <form className={workspace ? "im-composer-area" : undefined} ref={composerForm} onSubmit={send}>
      <FriendMediaDraftList draft={fileDraft} disabled={stagingFiles} />
      <ChatComposer tools={<>
        {canAttachFiles && <FriendMediaPicker draft={fileDraft} disabled={stagingFiles || Boolean(image)} />}
        {canSendImage && <label className="im-icon im-file-button" title="选择好友图片">
          <ImagePlus size={18} aria-hidden="true" />
          <input type="file" aria-label="选择好友图片" accept="image/jpeg,image/png" data-testid="friends-image-input" disabled={busy || preparingImage}
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void selectImage(file);
            }} />
        </label>}
        <ComposerEmojiButton input={composerInput} onChange={setDraft} disabled={stagingFiles || lockedDraft} />
      </>} send={<ChatSendButton testId="friends-send" sending={busy || stagingFiles}
        disabled={stagingFiles || Boolean(handoff && head) || preparingImage || tooLong || replyUnavailable || imageUnavailable || (!image && !draft.trim() && !fileDraft.files.length)} />}>
        <textarea ref={composerInput} aria-label="给好友的消息" onKeyDown={submitComposerOnEnter} data-testid="friends-message-input"
          placeholder="发送消息…" rows={1} maxLength={4000} value={lockedDraft && head ? "" : draft} onChange={event => setDraft(event.target.value)} readOnly={lockedDraft} />
      </ChatComposer>
    </form>
  </section>;
}

export function FriendDraftHandoff({ scope, threadId, text, send, onClose, onDelivered }: {
  scope: string; threadId: string; text: string; send?: { recipientName: string; clientId: string }; onClose: () => void;
  onDelivered?: (name: string) => void;
}) {
  const { state, error, getSnapshot } = useFriendsAccount();
  const [selection, setSelection] = useState<{ code?: string; error?: string }>({});
  const automaticRecipient = useRef<string | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const profile = state?.profile;
  const current = !error && friendDraftScope(state) === scope;
  const targetKey = current && send ? friendDraftTargetKey(scope, threadId, send.clientId) : undefined;
  let confirmedCode: string | undefined;
  let targetError: string | undefined;
  try { if (targetKey) confirmedCode = readFriendDraftTarget(localStorage, targetKey); }
  catch { targetError = "无法核查原收件人，本次未发送。"; }
  const recipients = current ? friendDraftRecipients(state, confirmedCode ? undefined : send?.recipientName) : [];
  const recipientCode = confirmedCode ?? selection.code;
  const recipient = recipients.find(person => person.code === recipientCode);
  useLayoutEffect(() => {
    if (recipientCode && !recipient) automaticRecipient.current = undefined;
  }, [recipientCode, recipient]);
  const canUseRecipient = (code: string, recipientName?: string) => {
    const snapshot = getSnapshot();
    return !snapshot.error && friendDraftScope(snapshot.state) === scope &&
      friendDraftRecipients(snapshot.state, recipientName).some(person => person.code === code);
  };
  const chooseRecipient = async (code: string) => {
    if (!targetKey) {
      if (canUseRecipient(code)) setSelection({ code });
      return;
    }
    try {
      await navigator.locks.request(targetKey, () => {
        if (!mounted.current || !canUseRecipient(code, send?.recipientName)) return;
        const existing = readFriendDraftTarget(localStorage, targetKey);
        const original = existing ?? confirmFriendDraftTarget(localStorage, targetKey, code);
        if (!existing) automaticRecipient.current = original;
        setSelection({ code: original });
      });
    } catch {
      if (mounted.current) setSelection({ error: "无法保存收件人确认，本次未发送。" });
    }
  };
  const maySend = (code: string) => {
    if (!canUseRecipient(code)) return false;
    try { return !targetKey || readFriendDraftTarget(localStorage, targetKey) === code; }
    catch { return false; }
  };
  const consumeInitialSend = (code: string) => {
    const initial = automaticRecipient.current;
    automaticRecipient.current = undefined;
    return initial === code && maySend(code);
  };

  const invalid = !current || Boolean(!confirmedCode && recipientCode && !recipient);
  useEffect(() => {
    if (invalid) onClose();
  }, [invalid, onClose]);

  if (invalid || !profile) return null;
  if (targetError) return <p role="alert" className="friends-muted">{targetError}</p>;
  if (recipient) return <FriendChat key={JSON.stringify([accountKey(state), recipient.code, send?.clientId])} profile={profile} friend={recipient} social={Boolean(state?.socialProfile)}
    revision={state?.revision} refreshCount={0} onBack={onClose} messageReplies={state?.messageReplies} messageReceiptVersion={state?.messageReceiptVersion} readPositions={state?.readPositions}
    handoff={{ text, canSend: () => maySend(recipient.code), clientId: send?.clientId, consumeAutomaticSend: () => consumeInitialSend(recipient.code),
      onDelivered: () => onDelivered?.(recipient.name) }} />;
  if (confirmedCode) return <section className="friends-list" aria-label="原收件人">
    <p className="friends-draft-preview">{text.trim()}</p>
    <p role="status" className="friends-muted" data-testid="friends-draft-confirmed-recipient">原收件人 {confirmedCode} 目前无法收信。</p>
  </section>;
  return <section className="friends-list" aria-label="选择收件人" data-testid="friends-draft-recipients">
    {selection.error && <p role="alert" className="friends-muted">{selection.error}</p>}
    {send && <p className="friends-draft-preview" data-testid="friends-draft-preview">{text.trim()}</p>}
    {send && text.trim().length > 4000 && <p className="friends-muted">草稿超过好友消息的 4000 字上限，请缩短后再发送。</p>}
    {recipients.length ? recipients.map(person => <div className="friends-row" key={person.code}>
      <button type="button" className="friends-person" data-testid={`friends-draft-select-${person.code}`}
        disabled={Boolean(send && text.trim().length > 4000)} aria-label={send ? `发送给 ${person.name}，好友码 ${person.code}` : undefined}
        onClick={() => void chooseRecipient(person.code)}>
        <strong>{person.name}</strong><small>{person.code}</small>
      </button>
    </div>) : <p className="friends-muted">{send ? `没有找到可发私信的「${send.recipientName}」。` : "当前没有可以发私信的好友。"}</p>}
  </section>;
}

export function Friends({ browser = false, accountOnly = false, shareProfile = false, sourceAgents = [], shareTarget, shareAgentId, renderAgentList, matrix, initialChat, initialProfile, profileHome, focusAddFriend, initialLookupCode, webWorkspace, workspaceChat, onOpenChat, onConversationReady }: {
  browser?: boolean; accountOnly?: boolean; shareProfile?: boolean; sourceAgents?: SourceAgent[];
  shareTarget?: FriendShareTarget; shareAgentId?: string;
  initialChat?: { actorCode: string; person: Person };
  initialProfile?: { actorCode: string; person: Person };
  profileHome?: { owner: Contact; startSignIn?: boolean; hasMatrix?: boolean; onAddFriend: () => void };
  focusAddFriend?: boolean;
  initialLookupCode?: string;
  onConversationReady?: (key: string) => void;
  workspaceChat?: WorkspaceFriendChat;
  onOpenChat?: (person: Person) => void;
  webWorkspace?: { groupId?: string; onOpenChat?: (person: Person) => void; onOpenGroup?: (groupId: string) => void; onCloseChat?: () => void };
  renderAgentList?: (value: { publishedAgents?: ProfileAgent[]; otherAgents?: ProfileAgent[]; busy: boolean;
    onToggle: (contactId: string, visible: boolean) => void; onHide: (agentId: string) => void }) => ReactNode;
  matrix?: {
    mxid?: string; deviceId?: string; directory: ReactNode; preferManagedLookup?: boolean;
    preview?: (mxid: string) => Promise<MatrixFriendPreview | undefined>;
    request?: (mxid: string) => Promise<MatrixSnapshot>;
    open?: (roomId: string) => void;
  };
}) {
  const { state, error: accountError, failure: accountFailure, setState, refresh, getSnapshot, refreshCount: accountRefreshCount, unconfirmedRequests } = useFriendsAccount();
  const watchInWorkspace = Boolean(webWorkspace);
  const profileCode = state?.profile?.code;
  const activeAccountKey = accountKey(state);
  const supportsEmailDiscovery = state?.auth?.signedIn === true && typeof state.emailDiscovery === "boolean";
  const scopedProfile = supportsEmailDiscovery && profileCode
    ? { actorCode: profileCode, ...(desktopBridge() && { expectedProfileCode: profileCode }) }
    : {};
  const [account, setAccount] = useState({ key: activeAccountKey, lastKey: activeAccountKey });
  const onProfileHome = Boolean(profileHome);
  const offline = Boolean(accountError);
  const [localRefreshCount, setRefreshCount] = useState(0);
  const refreshCount = watchInWorkspace ? accountRefreshCount : localRefreshCount;
  const [name, setName] = useState("");
  const [query, setQuery] = useState(initialLookupCode ?? "");
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [matrixCandidate, setMatrixCandidate] = useState<{ scope: string; query: string; preview: MatrixFriendPreview }>();
  const [emailUnavailable, setEmailUnavailable] = useState(false);
  const [showCopyFallback, setShowCopyFallback] = useState(false);
  const [cardLink, setCardLink] = useState("");
  const [link, setLink] = useState<Invite | null>(null);
  const [selected, setSelected] = useState<Person | null>(() => initialChat?.actorCode === profileCode ? initialChat?.person ?? null : null);
  const [initialSelection, setInitialSelection] = useState(() => profileCode ? undefined : initialChat);
  const [viewedProfile, setViewedProfile] = useState<Person | null>(() => initialProfile?.actorCode === profileCode ? initialProfile?.person ?? null : null);
  const [profileFromChat, setProfileFromChat] = useState(false);
  const chatContactButton = useRef<HTMLButtonElement>(null);
  const chatContactTrigger = useRef<HTMLButtonElement>(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [openedRoom, setOpenedRoom] = useState<{ groupId: string; agentId?: string } | null>();
  const [continueInBrowser, setContinueInBrowser] = useState(false);
  const room = webWorkspace?.groupId ? { groupId: webWorkspace.groupId, agentId: undefined }
    : openedRoom === undefined && shareTarget?.kind === "agent" ? shareTarget : openedRoom;
  const groupInvite = webWorkspace?.groupId && state?.rooms?.find(item => item.id === webWorkspace.groupId && item.membership === "invited");
  const inviteToken = shareTarget?.kind === "friend" ? shareTarget.token : undefined;
  const sharedContactCode = shareTarget?.kind === "contact" ? shareTarget.code : undefined;
  const showShareEntry = browser && Boolean(shareTarget) && !sharedContactCode && !continueInBrowser;
  const [shareRetry, setShareRetry] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [responding, setResponding] = useState(false);
  const [showHiddenContacts, setShowHiddenContacts] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error: unknown; step: string; retryQuery?: string }>();
  const [notice, setNotice] = useState("");
  const registration = useRef<string>(null);
  const inviteKey = useRef<{ account: typeof account; key: string }>(null);
  const latestAccount = useRef(account);
  latestAccount.current = account;
  const latestQuery = useRef(query);
  latestQuery.current = query;
  const matrixScope = matrix?.mxid && matrix.deviceId ? JSON.stringify([matrix.mxid, matrix.deviceId]) : "";
  const latestMatrixScope = useRef(matrixScope);
  latestMatrixScope.current = matrixScope;
  const matrixResult = matrixCandidate?.scope === matrixScope && matrixCandidate.query === query.trim()
    ? matrixCandidate.preview : undefined;
  const isCurrentAccount = () => latestAccount.current === account && accountKey(getSnapshot().state) === account.key;

  if (account.key !== activeAccountKey) {
    setAccount({ key: activeAccountKey, lastKey: activeAccountKey ?? account.lastKey });
    setSelected(initialSelection?.actorCode === profileCode ? initialSelection?.person ?? null : null);
    if (profileCode) setInitialSelection(undefined);
    setViewedProfile(null);
    setProfileFromChat(false);
    setEditingProfile(false);
    setOpenedRoom(current => current?.agentId ? current : undefined);
    setLink(null);
    if (activeAccountKey && account.lastKey && activeAccountKey !== account.lastKey &&
        readFriendShareUrl(query.trim(), state?.origin || location.origin)?.kind !== "friend") {
      setQuery("");
    }
    setConfirmRemove(null);
    setShowHiddenContacts(false);
    setCandidate(current => current?.token ? { person: current.person, token: current.token, socialProfile: current.socialProfile } : null);
    setMatrixCandidate(undefined);
    setCardLink("");
    setEmailUnavailable(false);
    setShowCopyFallback(false);
    setNotice("");
    if (activeAccountKey) setFailure(undefined);
  }

  const lockAccount = useCallback((actor: string | undefined) => {
    setState(current => current && actor && accountKey(current) === actor ? {
      ...current, profile: null, relationships: [], invitation: null, rooms: [], revision: undefined,
      profileAgents: undefined, localProfileAgents: undefined, otherProfileAgents: undefined,
      socialProfile: undefined, socialContacts: undefined, contactPreferences: undefined, contactLabelOverrides: undefined,
      contactLabelsSet: undefined,
      messageReactions: undefined, emailDiscovery: undefined,
      auth: { ...current.auth, required: true, available: current.auth?.available ?? false, signedIn: false },
      sessionExpired: true,
    } : current);
  }, [setState]);

  const observed = useRef<number | undefined>(undefined);
  observed.current = state?.revision;
  const supportsWatch = state?.revision !== undefined;
  useEffect(() => {
    if (onProfileHome || focusAddFriend || accountOnly) void refresh();
  }, [accountOnly, focusAddFriend, onProfileHome, refresh]);

  useEffect(() => {
    if (watchInWorkspace || (accountOnly && !shareProfile) || showShareEntry || !profileCode) return;
    if (!supportsWatch) {
      const timer = window.setInterval(() => void refresh(), 5000);
      return () => window.clearInterval(timer);
    }
    let disposed = false;
    let timer: number | undefined;
    let releaseDelay: (() => void) | undefined;
    let revision = observed.current ?? 0;
    const delay = (ms: number) => new Promise<void>(resolve => {
      releaseDelay = resolve;
      timer = window.setTimeout(resolve, ms);
    });
    const watch = async () => {
      while (!disposed) {
        try {
          const next = browser ? await act<{ revision: number }>("watch", { revision })
            : await api<{ revision: number }>("/friends/watch", { revision });
          if (!disposed) {
            // Re-read on heartbeat as well as on delivery. A transient view or
            // state failure must not permanently consume the notification.
            const current = await refresh();
            if (!disposed && current?.revision !== undefined) {
              revision = current.revision;
              setRefreshCount(count => count + 1);
            } else if (!disposed) {
              await delay(1500);
            }
          }
          if (!Number.isSafeInteger(next.revision)) await delay(1500);
        } catch (error) {
          if (!disposed && error instanceof RequestError && error.code === "friend_login_required") {
            lockAccount(activeAccountKey);
            await refresh({ fresh: true });
            return;
          }
          if (!disposed && onProfileHome) await refresh();
          if (!disposed) await delay(1500);
        }
      }
    };
    void watch();
    return () => { disposed = true; window.clearTimeout(timer); releaseDelay?.(); };
  }, [accountOnly, activeAccountKey, browser, lockAccount, onProfileHome, profileCode, refresh, shareProfile, showShareEntry, supportsWatch, watchInWorkspace]);

  useEffect(() => {
    if (!inviteToken) return;
    let active = true;
    void retryFriendsRead(() => act<Pick<Candidate, "person" | "socialProfile">>("preview", { token: inviteToken }),
      () => active).then(result => {
      if (active) setCandidate({ ...result, token: inviteToken });
    }, error => {
      if (active) setFailure({ error, step: "预览好友邀请" });
    });
    return () => { active = false; };
  }, [inviteToken, shareRetry]);

  useEffect(() => {
    if (!sharedContactCode || !profileCode) return;
    let active = true;
    const current = () => active && accountKey(getSnapshot().state) === activeAccountKey;
    setFailure(undefined);
    setCandidate(null);
    const fields = !browser && state?.auth?.signedIn ? { expectedProfileCode: profileCode } : {};
    void retryFriendsRead(() => act<Candidate>("lookup", { code: sharedContactCode, ...fields }), current).then(result => {
      if (current()) setCandidate(result);
    }, error => {
      if (!current()) return;
      setFailure({ error, step: "查找联系人名片" });
      if (error instanceof RequestError && error.code === "friend_login_required") {
        lockAccount(activeAccountKey);
        void refresh({ fresh: true });
      }
    });
    return () => { active = false; };
  }, [sharedContactCode, profileCode, activeAccountKey, getSnapshot, browser, state?.auth?.signedIn, shareRetry, lockAccount, refresh]);

  const candidatePreviewToken = candidate?.socialProfile ? candidate.token : undefined;
  useEffect(() => {
    if (!candidatePreviewToken || !profileCode || showShareEntry) return;
    let current = true;
    void act<Pick<Candidate, "person" | "socialProfile">>("preview", { token: candidatePreviewToken }).then(result => {
      if (current) setCandidate(previous => previous?.token === candidatePreviewToken ? { ...previous, ...result } : previous);
    }, failure => {
      if (current && failure instanceof RequestError && failure.status === 404) {
        setCandidate(previous => previous?.token === candidatePreviewToken ? { person: previous.person } : previous);
        setFailure({ error: failure, step: "预览好友邀请" });
      }
    });
    return () => { current = false; };
  }, [candidatePreviewToken, profileCode, showShareEntry, state?.revision]);

  const run = async (work: () => Promise<void>, step = "操作好友服务", retryQuery?: string) => {
    if (busy) return false;
    setBusy(true);
    setFailure(undefined);
    setNotice("");
    try { await work(); return true; }
    catch (error) {
      if (!isCurrentAccount()) return false;
      setFailure({ error, step, retryQuery });
      if (error instanceof RequestError && error.code === "friend_login_required") lockAccount(account.key);
      if (error instanceof RequestError && ["friend_login_required", "friend_login_changed"].includes(error.code)) {
        await refresh({ fresh: true });
      }
      return false;
    }
    finally { setBusy(false); }
  };

  const updateAccount = (next: FriendsState) => {
    setState(current => accountKey(current) === account.key ? next : current);
  };

  const expectedProfileCode = !browser && state?.auth?.signedIn ? profileCode : undefined;
  const actAsProfile = <T,>(action: string, fields: Record<string, unknown> = {}) =>
    act<T>(action, { ...fields, ...(expectedProfileCode && { expectedProfileCode }) });

  const signOut = () => run(async () => {
    const next = await actAsProfile<FriendsState>("auth-logout", supportsEmailDiscovery ? { actorCode: profileCode } : {});
    if (!isCurrentAccount()) return;
    setQuery("");
    updateAccount(next);
  });
  const changeEmailDiscovery = (enabled: boolean) => void run(async () => {
    if (!supportsEmailDiscovery || !profileCode) return;
    const { emailDiscovery } = await act<{ emailDiscovery: boolean }>("set-email-discovery", { enabled, ...scopedProfile });
    if (!isCurrentAccount()) return;
    setState(current => current && accountKey(current) === account.key ? { ...current, emailDiscovery } : current);
  });
  const followPerson = (person: Person, following: boolean) => void run(async () => {
    const actorCode = profileCode;
    if (!actorCode) return;
    await act("follow", { code: person.code, actorCode, following });
    await refresh({ fresh: true });
  });
  const saveProfile = (input: SocialProfileInput) => run(async () => {
    const actorCode = profileCode;
    if (!actorCode) return;
    const { socialProfile } = await act<{ socialProfile: SocialProfile }>("profile-update", { actorCode, ...input });
    if (!isCurrentAccount()) return;
    setState(current => current && accountKey(current) === account.key ? { ...current, profile: socialProfile.person, socialProfile } : current);
    setEditingProfile(false);
    await refresh({ fresh: true });
  });
  const changeProfileAgent = (action: string, input: Record<string, string | boolean>) => void run(async () => {
    if (!profileCode || !state?.localProfileAgents) return;
    const next = await act<Pick<FriendsState, "localProfileAgents" | "otherProfileAgents">>(action, { ...input, profileCode });
    if (!isCurrentAccount()) return;
    setState(current => current && accountKey(current) === account.key ? { ...current, ...next } : current);
    if (state.socialProfile) await refresh({ fresh: true });
  });

  const sendMatrixRequest = async (mxid: string) => {
    if (!matrix?.request) throw new Error("加密聊天正在等待连接，请稍后重试");
    const result = await matrix.request(mxid);
    if (!isCurrentAccount() || latestMatrixScope.current !== matrixScope) return;
    setCandidate(null);
    setMatrixCandidate(undefined);
    setQuery(current => current === query ? "" : current);
    const room = result.rooms.find(room => room.id === result.activeRoomId && room.peerMxid === mxid);
    if (room?.accepted && matrix.open) matrix.open(room.id);
    else setNotice(room?.membership === "invite" ? "对方已发来好友申请，可在好友申请中处理" : "已发送好友申请，等待对方接受");
  };

  const search = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = query.trim();
    const mxid = matrix && matrixFriendAddress(value);
    await run(async () => {
      const currentSearch = () => isCurrentAccount() && latestQuery.current.trim() === value;
      setCandidate(null);
      setMatrixCandidate(undefined);
      setCardLink("");
      setEmailUnavailable(false);
      setShowCopyFallback(false);
      if (mxid) {
        if (!matrix?.preview || !matrixScope) throw new Error("请先连接加密聊天");
        const result = await matrix.preview(mxid);
        if (!currentSearch() || latestMatrixScope.current !== matrixScope) return;
        if (result?.mxid !== mxid) throw new Error("没有收到这位联系人的名片，请重试");
        setMatrixCandidate({ scope: matrixScope, query: value, preview: result });
        return;
      }
      if (matrix && !state?.profile) throw new Error("请输入完整的 Matrix ID 或 Matrix 邀请链接");
      if (/^https?:\/\//i.test(value)) {
        const origin = state?.origin || location.origin;
        const target = readFriendShareUrl(value, origin);
        if (!target) throw new Error("请粘贴同一 Pile In 好友服务生成的分享链接");
        if (target.kind === "agent") { setOpenedRoom(target); return; }
        if (target.kind === "card") { setCardLink(friendShareUrl(origin, target)); return; }
        if (target.kind === "contact") {
          const result = await retryFriendsRead(() => actAsProfile<Candidate>("lookup", { code: target.code }), currentSearch);
          if (currentSearch()) setCandidate(result);
          return;
        }
        const result = await retryFriendsRead(() => act<Pick<Candidate, "person" | "socialProfile">>("preview", { token: target.token }), currentSearch);
        if (currentSearch()) setCandidate({ ...result, token: target.token });
      } else if (supportsEmailDiscovery && profileCode && fullEmail.test(value)) {
        const result = await retryFriendsRead(() => act<{ person: Person | null; relationship?: Relationship | null }>(
          "lookup-email", { email: value, ...scopedProfile }), currentSearch);
        if (!currentSearch()) return;
        if (result.person) setCandidate({ person: result.person, relationship: result.relationship, foundByEmail: true });
        else setEmailUnavailable(true);
      } else {
        const result = await retryFriendsRead(() => actAsProfile<Candidate>("lookup", { code: value }), currentSearch);
        if (currentSearch()) setCandidate(result);
      }
    }, "查找好友", value);
  };

  const register = async (event: FormEvent) => {
    event.preventDefault();
    await run(async () => {
      registration.current ||= registrationKey(browser);
      const next = await act<FriendsState>("register", { name, clientId: registration.current });
      updateAccount(next);
      if (browser) { try { sessionStorage.removeItem("agentroom.friends.registration"); } catch { /* Storage can be disabled. */ } }
    });
  };

  const request = (person: Candidate) => run(async () => {
    if (matrix?.preferManagedLookup && !person.foundByEmail && person.managedMatrixId && !person.token && !person.relationship &&
        !state?.relationships.some(item => item.person.code === person.person.code)) {
      await sendMatrixRequest(person.managedMatrixId);
      return;
    }
    const epoch = getSnapshot().browserAuthEpoch;
    const current = () => isCurrentAccount() && getSnapshot().browserAuthEpoch === epoch;
    const target = person.person.code;
    const requestKey = JSON.stringify([account.key, epoch, target]);
    const previous = unconfirmedRequests.get(requestKey);
    const version = previous?.version ?? state?.relationships.find(item => item.person.code === target)?.version ?? person.relationship?.version ?? 0;
    const readback = async () => {
      if (!current()) return undefined;
      const latest = await refresh({ fresh: true });
      if (!latest?.enabled || !current()) return undefined;
      return friendRequestReceipt(latest.relationships.find(item => item.person.code === target), version);
    };
    const send = async () => {
      const result = person.token ? await actAsProfile<{ relationship: Relationship }>("join",
        { token: person.token, version, ...(state?.friendJoinActor && profileCode && { actorCode: profileCode }) })
        : await actAsProfile<{ relationship: Relationship }>("request",
          { code: target, version, ...scopedProfile, ...(state?.requestActors && profileCode && { actorCode: profileCode }) });
      if (!result.relationship) {
        throw new RequestError("未收到好友申请回执。", "friends_invalid_response", 200);
      }
      return result.relationship;
    };
    let receipt: Relationship;
    try {
      const previousReceipt = previous && await readback();
      if (!current()) return;
      if (previous && previousReceipt === undefined) {
        throw new RequestError("暂时无法检查好友申请状态，请稍后重试。",
          "friends_request_unconfirmed", previous.error.status, previous.error);
      }
      receipt = previousReceipt ?? await sendFriendRequestWithReadback(send, readback);
    } catch (error) {
      if (current() && error instanceof RequestError) {
        if (["friends_request_unconfirmed", "friends_request_not_observed"].includes(error.code)) {
          unconfirmedRequests.set(requestKey, { version, error });
        } else if (error.code === "friends_request_changed") {
          unconfirmedRequests.delete(requestKey);
          if (latestQuery.current === query) setCandidate(null);
        }
      }
      throw error;
    }
    if (!current()) return;
    unconfirmedRequests.delete(requestKey);
    const openedLink = browser && readFriendShareHash(location.hash);
    if (openedLink && openedLink.kind === "friend" && openedLink.token === person.token) history.replaceState(history.state, "", location.pathname + location.search);
    if (latestQuery.current === query) setCandidate({ person: person.person, relationship: receipt, foundByEmail: person.foundByEmail });
    setQuery(current => current === query ? "" : current);
    setNotice(receipt.state === "accepted" ? "你们已经是好友" :
      receipt.direction === "incoming" ? "对方也发过申请，可在收到的申请里接受" : "已发送好友申请，等待对方接受");
    await refresh({ fresh: true });
  }, "发送好友申请");

  const respond = (item: Relationship, decision: FriendDecision) => run(async () => {
    if (!profileCode) return;
    setResponding(true);
    try {
      const reply = await act<FriendDecisionReply>("respond", { code: item.person.code, version: item.version, decision,
        ...(!browser && expectedProfileCode && decision !== "remove" && { expectedProfileCode }),
        ...(state?.requestActors && { actorCode: profileCode }) });
      if (!isCurrentAccount()) return;
      const receipt = readFriendDecision(reply, item.person.code, item.version, decision);
      setState(current => applyFriendDecision(current, profileCode, receipt));
    } finally {
      setResponding(false);
      if (isCurrentAccount()) void refresh({ fresh: true });
    }
    if (!isCurrentAccount()) return;
    setNotice({ accept: "已添加好友", decline: "已拒绝申请", withdraw: "已撤回申请", remove: "已移除好友" }[decision]);
    setConfirmRemove(null);
    if (decision === "remove" && selected?.code === item.person.code) setSelected(null);
  });

  const copyInvitation = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      if (isCurrentAccount()) setNotice("已复制邀请链接");
    } catch {
      if (isCurrentAccount()) setShowCopyFallback(true);
    }
  };

  const createLink = (existing?: string, copy = false) => run(async () => {
    if (copy && activeLink) {
      await copyInvitation(activeLink.url);
      return;
    }
    if (!existing && inviteKey.current?.account !== account) inviteKey.current = { account, key: key() };
    const clientId = existing || inviteKey.current?.key;
    let result: { link: Invite };
    try { result = await actAsProfile("invite", { clientId, ...scopedProfile }); }
    catch (error) {
      if (isCurrentAccount() && !existing && error instanceof RequestError && error.code === "friend_state_changed") inviteKey.current = null;
      throw error;
    }
    if (!isCurrentAccount()) return;
    if (!existing) inviteKey.current = null;
    setLink(result.link);
    await refresh({ fresh: true });
    if (copy && isCurrentAccount() && getSnapshot().state?.invitation?.id === result.link.id) await copyInvitation(result.link.url);
  });

  const revoke = (current: Invitation) => run(async () => {
    await actAsProfile("revoke", { inviteId: current.id });
    if (!isCurrentAccount()) return;
    setLink(null);
    setNotice("邀请链接已撤销");
    await refresh({ fresh: true });
  });

  const accepted = state?.relationships.filter(item => item.state === "accepted") || [];
  const incoming = state?.relationships.filter(item => item.state === "pending" && item.direction === "incoming") || [];
  const outgoing = state?.relationships.filter(item => item.state === "pending" && item.direction === "outgoing") || [];
  const candidateState = candidate && (state?.relationships.find(item => item.person.code === candidate.person.code) || candidate.relationship);
  const canOpenCandidateProfile = !candidate?.foundByEmail || candidateState?.state === "accepted";
  const activeLink = link && state?.invitation?.id === link.id ? link : null;
  const socialContacts = state?.socialContacts ?? [];
  const preferences = new Map(state?.contactPreferences?.map(item => [item.code, item]));
  const contactVisible = (item: { person: Person }) => showHiddenContacts || !preferences.get(item.person.code)?.hidden;
  const favoriteFirst = (a: { person: Person }, b: { person: Person }) =>
    Number(Boolean(preferences.get(b.person.code)?.favorite)) - Number(Boolean(preferences.get(a.person.code)?.favorite));
  const listedFriends = accepted.filter(contactVisible).sort(favoriteFirst);
  const listedSocialContacts = socialContacts.filter(contactVisible).sort(favoriteFirst);
  const hasHiddenContacts = [...accepted, ...socialContacts].some(item => preferences.get(item.person.code)?.hidden);
  const contactName = (person: Person) => preferences.get(person.code)?.alias || person.name;
  const socialEnabled = Boolean(state?.socialProfile);
  const imageRelationship = accepted.find(item => item.person.code === selected?.code);
  const selectedFriend = imageRelationship?.person ??
    socialContacts.find(item => item.person.code === selected?.code && item.canMessage)?.person;
  useEffect(() => { if (selected && !selectedFriend) setSelected(null); }, [selected, selectedFriend]);
  const mayOpenImage = (snapshot: FriendsState | null) => Boolean(imageRelationship && snapshot?.auth?.signedIn &&
    accountKey(snapshot) === accountKey(state) && snapshot.relationships.some(item => item.person.code === imageRelationship.person.code &&
      item.state === "accepted" && item.version === imageRelationship.version));
  const profileRelationship = accepted.find(item => item.person.code === viewedProfile?.code);
  const profileSocialContact = socialContacts.find(item => item.person.code === viewedProfile?.code);
  const profileFriend = viewedProfile && (socialEnabled || profileRelationship)
    ? profileRelationship?.person ?? profileSocialContact?.person ?? viewedProfile : null;
  const profileRelation = profileRelationship ? "好友" : profileSocialContact?.canMessage ? "互相关注" : undefined;
  const scopedAgentShares = Boolean(!offline && profileRelationship && state?.auth?.signedIn && state.cardContactShares);
  const sharedAgentNames = !offline && profileRelationship
    ? (state?.profileAgents ?? [...(state?.localProfileAgents ?? []), ...(state?.otherProfileAgents ?? [])]).map(agent => agent.name)
    : [];
  const profileOverChat = Boolean(profileFromChat && profileFriend && profileFriend.code === selectedFriend?.code);
  const origin = state?.origin || location.origin;
  const receivedInvitations = (owner?: Person, hasProfileAgentNames?: boolean) => {
    if (!profileCode || offline || !state?.auth?.signedIn) return null;
    const open = desktopBridge()?.openReceivedAgentCard;
    if (!browser && !open) return null;
    const openConversation = open && ((url: string, invitation: ReceivedAgentInvitation) => {
      if (!invitation.conversationId) return Promise.reject(new Error("这次邀请尚未建立对话"));
      return open({ actorCode: profileCode, conversationId: invitation.conversationId, url });
    });
    return <ReceivedAgentInvitations actorCode={profileCode} revision={state.revision} owner={owner} onOpen={openConversation}
      profileRoster={Boolean(owner && scopedAgentShares)} hasProfileAgentNames={hasProfileAgentNames} />;
  };
  const openMessage = (person: Person) => {
    setViewedProfile(null);
    setProfileFromChat(false);
    const open = onOpenChat ?? webWorkspace?.onOpenChat;
    if (open) open(person);
    else setSelected(person);
  };
  const closeProfile = () => {
    const trigger = chatContactTrigger.current;
    chatContactTrigger.current = null;
    setViewedProfile(null);
    setProfileFromChat(false);
    if (profileOverChat) requestAnimationFrame(() => {
      if (isCurrentAccount()) (trigger?.isConnected ? trigger : chatContactButton.current)?.focus();
    });
  };
  const openGroup = webWorkspace?.onOpenGroup ?? (groupId => setOpenedRoom({ groupId }));
  const candidateSocial = candidate && (socialContacts.find(item => item.person.code === candidate.person.code) ?? {
    person: candidate.person, following: false, followsYou: false, canMessage: false,
  });
  const primaryFriendRequest = sharedContactCode ? !candidateSocial?.canMessage : !socialEnabled || !canOpenCandidateProfile;
  const supportsAgentProfiles = state?.profileAgents !== undefined || state?.localProfileAgents !== undefined;
  const signedInAccount = accountOnly && state?.auth?.signedIn;
  const agentToShare = shareAgentId ? sourceAgents.find(agent => agent.id === shareAgentId) : undefined;
  const matrixDirectory = matrix && !accountOnly && !room && !profileFriend && !selectedFriend;
  const friendsUnavailable = state?.enabled === false && !matrix?.mxid;
  const visibleError = failure ? errorText(failure.error) : accountError;
  const failureMessage = visibleError || (friendsUnavailable ? friendsUnconfigured.message : "");
  const retryShare = failure?.step === "查找联系人名片" || failure?.step === "预览好友邀请" ||
    Boolean((sharedContactCode || inviteToken) && failure?.error instanceof RequestError && failure.error.code === "friends_request_changed");
  const retrySearch = failure?.retryQuery === query.trim() && !busy;
  const retryFailure = () => {
    if (retrySearch) { void search(); return; }
    setFailure(undefined);
    if (retryShare) setShareRetry(attempt => attempt + 1);
    else void refresh({ fresh: true });
  };
  const errorPanel = failureMessage && <FriendsFailure message={failureMessage}
    error={failure?.error ?? accountFailure ?? friendsUnconfigured} step={failure?.step ?? "读取账号"}
    origin={state?.origin || (browser ? location.origin : undefined)} retry={retryFailure}
    retryLabel={!failure || retryShare || retrySearch ? "重试" : "刷新状态"}
    testId={visibleError ? "friends-error" : "friends-unconfigured"} />;
  const addFriend = <form className="friends-field" onSubmit={search}>
    <label htmlFor="friend-search">添加好友</label>
    <div className="friends-row">
      <input id="friend-search" ref={focusAddFriend ? focusFriendsInput : undefined} value={query} maxLength={500}
        placeholder={matrix ? "粘贴名片链接、好友码或完整账号" : supportsEmailDiscovery ? "输入完整邮箱、好友码或邀请链接" : "输入好友码或粘贴邀请链接"}
        onChange={event => {
          setQuery(event.target.value);
          setMatrixCandidate(undefined);
          setEmailUnavailable(false);
          setShowCopyFallback(false);
          if (candidate?.foundByEmail) setCandidate(null);
        }} data-testid="friends-search" />
      <button type="submit" className="friends-button primary" disabled={busy || !query.trim()} data-testid="friends-find">查找</button>
    </div>
  </form>;

  const inviteControls = <>
    {activeLink && <ShareField label="邀请链接" value={activeLink.url} testId="friends-invite-url" onCopied={setNotice} />}
    {state?.invitation && <small>邀请有效至 {timestamp(state.invitation.expiresAt)} · 已提交 {state.invitation.claims}/20 份申请</small>}
    <div className="friends-actions">
      {!state?.socialProfile && !accountOnly && browser && !webWorkspace && state?.auth?.signedIn && <button type="button" className="friends-text" disabled={busy} onClick={() => void signOut()} data-testid="friends-account-logout">退出登录</button>}
      {state?.invitation && state.invitation.revealable !== false && !activeLink && <button type="button" className="friends-button" disabled={busy} onClick={() => void createLink(state.invitation!.id)} data-testid="friends-show-invite"><Link2 size={16} />显示邀请链接</button>}
      <button type="button" className={state?.invitation ? "friends-text" : "friends-button"} disabled={busy} onClick={() => void createLink()} data-testid="friends-create-invite">{state?.invitation ? "更换链接" : "生成邀请链接"}</button>
      {state?.invitation && <button type="button" className="friends-text" disabled={busy} onClick={() => void revoke(state.invitation!)} data-testid="friends-revoke-invite">撤销链接</button>}
    </div>
  </>;
  const accountPrivacy = supportsEmailDiscovery && <fieldset className="friends-options">
        <legend>隐私</legend>
        <label><input type="checkbox" checked={state.emailDiscovery === true} disabled={busy} data-testid="friends-email-discovery"
          aria-describedby="friends-email-discovery-hint" onChange={event => changeEmailDiscovery(event.target.checked)} />
          允许别人通过完整邮箱找到我
        </label>
        <small id="friends-email-discovery-hint">开启后，知道你完整邮箱的人可以找到你的好友名片。</small>
      </fieldset>;
  const profileCard = state?.profile && (
    <section className="friends-card" aria-label="我的好友名片" data-testid={signedInAccount ? "friends-account-signed-in" : undefined}>
      {state.socialProfile ? <>
        <SocialProfileCard profile={state.socialProfile} origin={origin} />
        <div className="friends-actions">
          {state.auth?.signedIn && (!accountOnly || shareProfile) && !editingProfile &&
            <button type="button" className="friends-button" data-testid="friends-profile-edit" onClick={() => setEditingProfile(true)}>编辑名片</button>}
          {state.auth?.signedIn && (accountOnly || browser && !webWorkspace) && <button type="button" className="friends-text" disabled={busy}
            onClick={() => void signOut()} data-testid="friends-account-logout">退出登录</button>}
          {!accountOnly && <button type="button" className="friends-button" aria-label="刷新好友列表"
            data-testid="friends-refresh" onClick={() => void refresh()}><RefreshCw size={16} /></button>}
        </div>
        {editingProfile && <SocialProfileEditor profile={state.socialProfile} origin={origin} busy={busy} allowNameEdit={state.profileNameEditing} onSave={saveProfile}
          onCancel={() => setEditingProfile(false)} />}
      </> : signedInAccount ? <header className="friends-row">
        <div><small>Pile In 账号</small><strong>{state.profile.name}</strong></div>
        <button type="button" className="friends-button" disabled={busy} onClick={() => void signOut()} data-testid="friends-account-logout">退出登录</button>
      </header> : <header className="friends-row"><strong>{state.profile.name}</strong><button type="button" className="friends-button" aria-label="刷新好友列表" data-testid="friends-refresh" onClick={() => void refresh()}><RefreshCw size={16} /></button></header>}
      <ShareField label="我的好友码" value={state.profile.code} testId="friends-my-code" onCopied={setNotice} copyOnClick />
      {signedInAccount && <small>对方可以在「加好友」里粘贴好友码查找你。</small>}
      {accountOnly && (!shareProfile || webWorkspace) && accountPrivacy}
      {(!accountOnly || shareProfile && !webWorkspace) && inviteControls}
    </section>
  );
  if (showShareEntry && shareTarget) return <div className="friends-panel">
    <FriendShareEntry target={shareTarget} inviter={candidate?.person.name} macDownloadUrl={state?.macDownloadUrl} onContinue={() => setContinueInBrowser(true)}
      profile={candidate?.socialProfile && <SocialProfileCard profile={candidate.socialProfile} origin={origin} />} />
    {errorPanel}
  </div>;

  const signIn = state?.auth?.required && <FriendsSignIn<FriendsState> available={state.auth.available} providers={state.auth.providers} origin={state.origin}
    focusOnMount={onProfileHome || focusAddFriend} onSignedIn={updateAccount} />;
  const agentControls = renderAgentList?.({ publishedAgents: offline ? undefined : state?.localProfileAgents,
    otherAgents: offline ? undefined : state?.otherProfileAgents, busy,
    onToggle: (contactId, visible) => changeProfileAgent("set-local-profile-agent", { contactId, visible }),
    onHide: agentId => changeProfileAgent("hide-published-profile-agent", { agentId }) });
  if (profileHome) return <><div className="friends-panel" data-testid="friends-panel">
    <ProfileHomeAccount state={state} offline={offline} busy={busy} origin={origin} {...profileHome}
      signIn={signIn} inviteControls={inviteControls} accountPrivacy={accountPrivacy} onRetry={() => void refresh({ fresh: true })} onSave={saveProfile}
      onSignOut={signOut} onNotice={setNotice} />
    {errorPanel}
    {notice && <p role="status" className="friends-notice" data-testid="friends-notice">{notice}</p>}
  </div>{agentControls}</>;

  const directView = state?.profile && (profileFriend || selectedFriend) && <>
    {profileFriend && <FriendProfile key={JSON.stringify(["profile", activeAccountKey, profileFriend.code])} person={profileFriend} viewer={state.profile}
      revision={state.revision} busy={busy} social={socialEnabled} origin={origin} back={closeProfile}
      serviceHost={contactHost(state.origin ?? (browser ? location.origin : undefined))} relationship={profileRelation}
      friendVersion={offline ? undefined : profileRelationship?.version}
      editable={Boolean(profileRelationship || profileSocialContact)}
      labelTarget={state.contactPreferences === undefined && state.auth?.signedIn && profileRelation
        ? friendLabelTarget(state.origin, state.profile.code, profileFriend.code) : undefined}
      sharedAgentNames={sharedAgentNames} scopedAgentShares={scopedAgentShares}
      receivedInvitations={profileRelationship ? hasNames => receivedInvitations(profileFriend, hasNames) : undefined}
      onFollow={following => followPerson(profileFriend, following)} onMessage={profileOverChat ? closeProfile : () => openMessage(profileFriend)} />}
    {selectedFriend && (!profileFriend || profileOverChat) && <FriendChat key={JSON.stringify(["chat", activeAccountKey, selectedFriend.code])} profile={state.profile}
      friend={{ ...selectedFriend, name: contactName(selectedFriend) }} friendshipAt={imageRelationship?.updatedAt}
      workspace={workspaceChat} social={socialEnabled}
      revision={state.revision} refreshCount={refreshCount} accountRefreshes={watchInWorkspace}
      messageReactions={state.messageReactions} messageReplies={state.messageReplies} messageReceiptVersion={state.messageReceiptVersion} friendMediaVersion={state.friendMediaVersion} readPositions={state.readPositions} onConversationReady={onConversationReady}
      contact={{ hidden: profileOverChat, buttonRef: chatContactButton, open: trigger => {
        chatContactTrigger.current = trigger;
        setViewedProfile(selectedFriend);
        setProfileFromChat(true);
      } }}
      media={state.auth?.signedIn && imageRelationship ? {
        relationshipVersion: imageRelationship.version,
        canWrite: state.directImageWrites === true,
        isCurrent: () => mayOpenImage(getSnapshot().state),
        verifyAccess: async signal => mayOpenImage(await api<FriendsState>("/friends", undefined, "GET", signal)),
      } : undefined}
      onBack={webWorkspace?.onCloseChat ?? (() => setSelected(null))} />}
  </>;
  if (workspaceChat) return <div className="friends-panel friends-workspace-panel" data-testid="friends-panel">
    {errorPanel}
    {directView}
  </div>;

  return <><div className="friends-panel" data-testid="friends-panel">
    {errorPanel}
    {responding && <p role="status" className="friends-notice">正在处理好友请求…</p>}
    {notice && !profileFriend && <p role="status" className="friends-notice" data-testid="friends-notice">{notice}</p>}
    {matrixDirectory && <>
      {(state?.profile || matrix.request) && addFriend}
      {matrixResult && <div className="friends-card friends-result" data-testid="friends-matrix-result">
        <div className="friends-row">
          <span className="friends-portrait-label">
            <Avatar contact={friendPersonPortrait(matrixResult.mxid, matrixResult.name || matrixResult.mxid)} size="small" />
            <span>
              <strong dir="auto">{matrixResult.name || matrixResult.mxid.slice(1, matrixResult.mxid.indexOf(":"))}</strong>
              <small><bdi>{matrixResult.mxid}</bdi></small>
            </span>
          </span>
          {matrixResult.relationship === "accepted" && matrixResult.roomId && matrix.open
            ? <button type="button" className="friends-button primary" data-testid="friends-matrix-open-chat"
                onClick={() => { if (matrixResult.roomId) matrix.open?.(matrixResult.roomId); }}>发消息</button>
            : matrixResult.relationship === "incoming" ? <small>对方已发来申请</small>
            : matrixResult.relationship === "outgoing" ? <small>等待对方接受</small>
            : <button type="button" className="friends-button primary" data-testid="friends-matrix-request" disabled={busy}
                onClick={() => void run(() => sendMatrixRequest(matrixResult.mxid), "发送好友申请")}>发送好友申请</button>}
        </div>
      </div>}
      {matrix.mxid && <details className="friends-card friends-matrix-invite">
        <summary data-testid="friends-matrix-invite-open">分享我的名片</summary>
        <ShareField label="我的名片链接" value={matrixFriendLink(matrix.mxid)} testId="friends-matrix-invite" onCopied={setNotice} />
      </details>}
      {matrix.directory}
    </>}
    {!state && !visibleError && <p role="status" className="friends-muted">正在连接好友服务…</p>}
    {sharedContactCode && state?.enabled && !state.profile && <section className="friends-card" data-testid="friends-contact-share">
      <h2>打开联系人名片</h2>
      <p>{state.auth?.required ? "登录后即可查看名片并发送好友申请。" : "创建名片后即可发送好友申请。"}</p>
    </section>}
    {state?.enabled && !state.profile && <>
      {candidate && <div className="friends-invite-preview" data-testid="friends-invite-preview">
        {candidate.socialProfile ? <SocialProfileCard profile={candidate.socialProfile} origin={origin} /> :
          <p><strong>{candidate.person.name}</strong> 邀请你在 Pile In 加好友。</p>}
      </div>}
      {state.auth?.required ? signIn :
        accountOnly ? <p className="friends-muted">当前好友服务尚未开通账号登录。</p> :
        <form className="friends-card" onSubmit={register}>
          <label className="friends-field">你的显示名称<input value={name} maxLength={64} required onChange={event => setName(event.target.value)} data-testid="friends-name" /></label>
          <button type="submit" className="friends-button primary" disabled={busy || !name.trim()} data-testid="friends-register"><UserPlus size={16} />创建好友名片</button>
        </form>}
    </>}
    {accountOnly && state?.profile && (signedInAccount ? profileCard :
      <p className="friends-muted">当前好友服务尚未开通账号登录。</p>)}
    {sharedContactCode && state?.profile && !candidate && !visibleError &&
      <p role="status" data-testid="friends-contact-share-loading">正在查找联系人…</p>}
    {!accountOnly && state?.profile && (groupInvite ? <>
      <button type="button" className="friends-button" onClick={webWorkspace?.onCloseChat} data-testid="friends-group-back"><ArrowLeft size={16} />会话</button>
      <FriendRooms rooms={[groupInvite]} friends={[]} open={openGroup} refresh={refresh} inviteOnly onDecline={webWorkspace?.onCloseChat} />
    </> : room ?
      <FriendRoom key={JSON.stringify([accountKey(state), room.groupId, room.agentId])} groupId={room.groupId} requestedAgent={room.agentId}
        revision={state.revision} refreshCount={refreshCount} profile={state.profile} browser={browser} sourceAgents={sourceAgents}
        listed={state.rooms?.some(candidate => candidate.id === room.groupId && candidate.membership === "joined")}
        messageReactions={state.messageReactions} messageReplies={state.messageReplies} messageReceiptVersion={state.messageReceiptVersion} friendMediaVersion={state.friendMediaVersion} readPositions={state.readPositions} requestActors={state.requestActors}
        origin={state.origin || (browser ? location.origin : undefined)} shareAgentId={shareAgentId}
        onConversationReady={onConversationReady}
        onSwitchAccount={state.auth?.signedIn && room.agentId ? () => void signOut() : undefined}
        back={webWorkspace?.groupId && webWorkspace.onCloseChat ? webWorkspace.onCloseChat : () => setOpenedRoom(null)} refreshState={refresh} />
      : directView || <>
      {!sharedContactCode && !matrix && focusAddFriend && addFriend}
      {agentToShare ? <SharedAgentIdentity name={agentToShare.name} owner={state.profile.name}>
        <p>选择或新建好友群，在群内确认可以使用这位 Agent 的账号。</p>
      </SharedAgentIdentity> : !candidate?.token && !sharedContactCode && profileCard}
      {!sharedContactCode && !matrix && !focusAddFriend && addFriend}
      {!browser && !agentToShare && !shareTarget && receivedInvitations()}
      {cardLink && <p className="friends-card"><a className="friends-button" href={cardLink} data-testid="friends-open-agent-card">打开 Agent 名片</a></p>}
      {emailUnavailable && <section className="friends-card" data-testid="friends-email-unavailable">
        <p role="status">未找到可添加的联系人</p>
        {showCopyFallback && activeLink
          ? <ShareField label="邀请链接" value={activeLink.url} testId="friends-email-invite-url" onCopied={setNotice} />
          : <button type="button" className="friends-button" disabled={busy} data-testid="friends-email-invite-copy"
            onClick={() => void createLink(state.invitation?.revealable === false ? undefined : state.invitation?.id, true)}>
            <Link2 size={16} aria-hidden="true" />{state.invitation?.revealable === false ? "更换并复制邀请链接" : "复制邀请链接"}
          </button>}
      </section>}
      {candidate && <div className="friends-card friends-result" data-testid="friends-result">
        {candidate.socialProfile && <SocialProfileCard profile={candidate.socialProfile} origin={origin} />}
        <div className="friends-row social-result-row">
        {candidate.foundByEmail ? <span className="friends-email-person">
          <span className="social-person-avatar" aria-hidden="true">{Array.from(candidate.person.name.trim()).slice(0, 2).join("")}</span>
          <strong>{candidate.person.name}</strong>
        </span> : !candidate.socialProfile && <span><strong>{candidate.person.name}</strong><small>{candidate.token ? "邀请你加好友" : candidate.person.code}</small></span>}
        {candidate.self || candidate.person.code === state.profile.code ? <small>你的名片</small> :
          <div className="friends-actions">
            {canOpenCandidateProfile && socialEnabled && candidateSocial && <ProfileActions profile={{ ...candidateSocial, canMessage: candidateSocial.canMessage || candidateState?.state === "accepted" }}
              busy={busy} showFollow={!sharedContactCode} onFollow={following => followPerson(candidate.person, following)} onMessage={() => openMessage(candidate.person)} />}
            {canOpenCandidateProfile && (socialEnabled || supportsAgentProfiles && candidateState?.state === "accepted") &&
              <button type="button" className="friends-text" data-testid="friends-result-profile" onClick={() => setViewedProfile(candidate.person)}>查看名片</button>}
            {candidateState?.state === "accepted" ? !socialEnabled && <button type="button" className="friends-button"
              onClick={() => openMessage(candidate.person)}><Check size={16} />打开私聊</button> :
              candidateState?.state === "pending" ? <small>{candidateState.direction === "incoming" ? "在收到的申请里接受" : "等待对方接受"}</small> :
              <button type="button" className={`friends-button${primaryFriendRequest ? " primary" : ""}`} disabled={busy} onClick={() => void request(candidate)} data-testid="friends-request">发送好友申请</button>}
          </div>}
        </div>
      </div>}
      {!matrix && candidate?.token && !agentToShare && profileCard}
      {incoming.some(item => !sharedContactCode || item.person.code === sharedContactCode) && <section className="friends-list" aria-label="收到的申请"><h3>收到的申请</h3>{incoming.filter(item => !sharedContactCode || item.person.code === sharedContactCode).map(item => <div key={item.person.code} className="friends-row" data-testid={`friends-incoming-${item.person.code}`}>
        <span><strong>{item.person.name}</strong><small>{item.source === "invite" ? "通过你的邀请链接" : item.person.code}</small></span>
        <div className="friends-actions"><button type="button" className="friends-button primary" disabled={busy} onClick={() => void respond(item, "accept")} data-testid={`friends-accept-${item.person.code}`}>接受</button>
          <button type="button" className="friends-text" disabled={busy} onClick={() => void respond(item, "decline")} data-testid={`friends-decline-${item.person.code}`}>拒绝</button></div>
      </div>)}</section>}
      {!sharedContactCode && <>
      {!!outgoing.length && <section className="friends-list" aria-label="发出的申请"><h3>等待接受</h3>{outgoing.map(item => <div key={item.person.code} className="friends-row">
        <span><strong>{item.person.name}</strong><small>{item.person.code}</small></span>
        <button type="button" className="friends-text" disabled={busy} onClick={() => void respond(item, "withdraw")} data-testid={`friends-withdraw-${item.person.code}`}>撤回</button>
      </div>)}</section>}
      {state.rooms && <FriendRooms rooms={state.rooms} friends={accepted.map(item => item.person)} open={openGroup} refresh={refresh}
        legacy={Boolean(matrix)} unreadGroups={state.friendInbox?.groupUnread} />}
      {hasHiddenContacts && <button type="button" className="friends-text" onClick={() => setShowHiddenContacts(value => !value)}
        aria-pressed={showHiddenContacts} data-testid="friend-contact-show-hidden">{showHiddenContacts ? "收起隐藏联系人" : "显示隐藏联系人"}</button>}
      {!!listedSocialContacts.length && <section className="friends-list" aria-label="关注与关注者"><h3>关注与关注者</h3>
        {listedSocialContacts.map(item => <div key={item.person.code} className="friends-row" data-testid={`friends-social-${item.person.code}`}>
          <button type="button" className="friends-person" onClick={() => setViewedProfile(item.person)}>
            <strong>{contactName(item.person)}</strong><small>{item.following && item.followsYou ? "互相关注" : item.following ? "已关注" : "关注了你"}</small>
          </button>
          <ProfileActions profile={item} busy={busy} onFollow={following => followPerson(item.person, following)} onMessage={() => openMessage(item.person)} />
        </div>)}
      </section>}
      <section className="friends-list" aria-label="好友列表"><h3>{matrix ? "旧版好友" : "好友"}</h3>
        {listedFriends.length ? listedFriends.map(item => <div key={item.person.code} className="friends-row">
          <button type="button" className="friends-person" onClick={() => openMessage(item.person)} data-testid={`friends-open-${item.person.code}`}><span className="friends-portrait-label"><Avatar contact={friendPersonPortrait(item.person.code, contactName(item.person))} size="small" /><span><strong>{contactName(item.person)}</strong><small>{item.person.code}</small></span></span></button>
          {confirmRemove === item.person.code ? <div className="friends-actions"><button type="button" className="friends-text" onClick={() => setConfirmRemove(null)}>取消</button><button type="button" className="friends-button" disabled={busy} onClick={() => void respond(item, "remove")}>确认移除</button></div> :
            <div className="friends-actions">
              {(socialEnabled || supportsAgentProfiles) && <button type="button" className="friends-text" data-testid={`friends-profile-open-${item.person.code}`} onClick={() => setViewedProfile(item.person)}>名片</button>}
              <button type="button" className="friends-text" onClick={() => setConfirmRemove(item.person.code)}>移除</button>
            </div>}
        </div>) : <p className="friends-muted">{matrix ? "还没有旧版好友。" : "还没有好友。"}</p>}
      </section>
      {browser && !webWorkspace && !shareTarget && state.auth?.signedIn && <PairedRunnerPanel key={state.profile.code} accountScope={state.profile.code} />}
      </>}
    </>)}
    {browser && sharedContactCode && <a className="friends-text" href="/friends">返回 Pile In 好友</a>}
  </div>{agentControls}</>;
}
