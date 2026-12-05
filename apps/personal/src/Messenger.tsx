import { ComposerEmojiButton } from "./ComposerEmojiButton";
import { isComposerSendKey } from "./composer-emoji";
import { friendPersonPortrait, groupAvatarMembers } from "./ContactAvatar";
import { sharedAgentPortrait } from "./SharedAgentProfile";
import { useConversationRead } from "./use-conversation-read";
import { useConversationReading } from "./conversation-reading";
import { useLocalConversationUnread } from "./use-local-conversation-unread";
import { useVisibleAgentRead } from "./use-visible-agent-read";
import { contactDescription, contactPresenceBadge, contactStatus } from "./contact-presence";
import { agentDirectoryGroup, compareDirectoryContacts, contactDisplayName, directoryContacts, isPriorityAgent, savedContacts, canStartContactChat } from "./contact-directory.mjs";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, AtSign, Bot, Check, ChevronRight, Copy, FileText, Info, Link2, Loader2, MessageCircle, Monitor, PanelLeft, Paperclip, Plus, Puzzle, RefreshCw, Reply, Search, Share2, ShieldCheck, Sparkles, UserPlus, UserRound, Users, WifiOff, X } from "lucide-react";
import { api, key, RequestError } from "./api";
import { desktopBridge } from "./native";
import { NotificationSettings } from "./NotificationSettings";
import { DecisionView, Modal, Preferences, Reader } from "./ConversationPanels";
import { WorkspaceWelcome } from "./WorkspaceTools";
import guidePortrait from "@agentstudio/brand/assets/agentstudio.png";
import { GUIDE_NAME } from "../server/guide-name.mjs";
import { OfficialWelcomeInvitation, useOfficialWelcome, WorkspaceGuide } from "./WorkspaceGuide";
import { RoomieChat } from "./RoomieChat";
import { LocalAgentPicker, type AgentPickerTab } from "./LocalAgentPicker";
import { AgentCard } from "./AgentCard";
import { AgentOriginTag } from "./AgentOriginTag";
import { AgentDirectoryDisclosure, ContactDirectoryRow, StartChatContacts } from "./ContactDirectoryRow";
import { ContactLabelFilters, ContactLabels, ContactLabelsProvider, contactLabelTarget, friendLabelTarget, matrixAgentLabelTarget, matrixLabelTarget, useContactLabels, useMatrixContactLabelNames } from "./ContactLabels";
import { ContactStatusDetails } from "./ContactStatusDetails";
import { AgentOnboarding } from "./AgentOnboarding";
import { AgentProfile } from "./AgentProfile";
import { AgentShareControls, canOpenAgentSharing, useVisitorApprovals, VisitorApproval } from "./AgentShareControls";
import { AgentMentionPicker } from "./AgentMentionPicker";
import { HostDiscovery } from "./HostDiscovery";
import { Discovery } from "./Discovery";
import { QuickChatTools } from "./QuickChatTools";
import { CreationCards } from "./CreationCard";
import { ArtifactLibrary, LibraryWelcome, type LibraryMaterial } from "./ArtifactLibrary";
import { ArtifactWorkspace } from "./ArtifactWorkspace";
import { CommittedMaterialActions, LibraryMaterialView } from "./LibraryMaterialView";
import "./artifacts.css";
import { ChatComposer } from "./ChatComposer";
import { ChatBubble, ChatSendButton } from "./ChatMessage";
import { ConversationTimeline } from "./ConversationTimeline";
import { TaskTeamDialog, TaskTeamProgress } from "./TaskTeam";
import { ConversationIdentity } from "./MessengerIdentity";
import { ConversationDetails } from "./ConversationDetails";
import { GroupCollaboration } from "./GroupCollaboration";
import type { GroupInviteFriend } from "./GroupInvitationMessage";
import { FriendDraftHandoff, Friends } from "./Friends";
import { friendDraftScope, friendDraftSendIntent } from "./friend-draft-handoff";
import { FriendsAccountProvider, useFriendsAccount } from "./FriendsAccount";
import { useConversationPreferences } from "./conversation-preferences";
import { AccountDraftConflict, useAccountConversationDraft, type AccountDraftDelivery } from "./account-conversation-draft";
import { useReceivedConversations } from "./use-received-conversations";
import { DesktopOwnedWorkspaces, type OwnedWorkspaceTarget } from "./DesktopOwnedWorkspaces";
import { useOwnedWorkspaceThreads } from "./use-owned-workspace-threads";
import { hasSyncedContactLabels } from "./friends-account-state";
import { isEstablishedMatrixContact, MatrixChat, MatrixConnectionSettings, MatrixContactCard, MatrixFriends, MatrixRoomRow, matrixPeer, matrixRoomName, useManagedMatrix, useMatrix } from "./MatrixConversations";
import { createMatrixMediaDrafts } from "./MatrixMedia";
import { MatrixAgentChat, type MatrixAgentTarget } from "./MatrixAgents";
import { OwnerAgentActivity } from "./OwnerAgentActivity";
import { MyProfile } from "./MyProfile";
import { ApprovalSource } from "./ApprovalSource";
import { SentAgentRequests } from "./SentAgentRequests";
import { ApprovalInboxRow, approvalEmptyText, ApprovalModes } from "./ApprovalInbox";
import { approvalInboxItems, approvalOperationKey, filterApprovalInbox, isWorkspaceApproval, unresolvedApproval, type ApprovalMode } from "./approval-inbox";
import { relationshipApprovals, RelationshipApprovalDetail, type CollaborationApprovals } from "./RelationshipApprovals";
import { VoiceRecording } from "./VoiceRecording";
import { attachmentData, attachmentPath, ChatAttachmentContent } from "./ChatAttachmentContent";
import { matrixMediaLimit, readMatrixContactCard } from "./matrix-contract";
import { DraftAttachments } from "./DraftAttachments";
import { WorkspaceFilePicker } from "./WorkspaceFilePicker";
import { isOwnerDirectChat, supportsWorkingDirectory, useWorkingDirectory, WorkingDirectoryPicker } from "./WorkingDirectoryPicker";
import { ConversationList, ListToolbar, NavigationRail, type ConversationEntry } from "./MessengerNavigation";
import { DesktopUpdateControl } from "./DesktopUpdateControl";
import { emptyDraft, localPendingText, rejectWorkingDirectory, restoreDraft, retryWorkingDirectory, settleCreatedDraft, type ArtifactHandoffDraft, type ConversationDraft as Draft } from "./conversation-state";
import { RichText } from "./Markdown";
import { Avatar, availabilityText, ContactEditor, GroupEditor } from "./MessengerDialogs";
import type { Approval, Artifact, Attachment, Bootstrap, Contact, Message, Run, Thread, ThreadSummary } from "./types";
import type { PersonalNotificationCommand, PersonalNotificationPreferences, PersonalNotificationTarget, PersonalServiceId } from "./desktop-contract";
import { matrixCardText } from "./matrix-card-profile";
import { isMatrixInvitation, type MatrixRoomSummary } from "./matrix-contract";
import type { FriendShareTarget } from "./friend-share-links";
import "./messenger.css";
import "./messenger-navigation.css";

type Screen = "chats" | "contacts" | "discover" | "approvals" | "library";
const draftCache = new Map<string, Draft>();
const read = <T,>(name: string, fallback: T): T => {
  try { return JSON.parse(localStorage.getItem(`agentstudio.messenger.${name}`) || "null") ?? fallback; } catch { return fallback; }
};
const write = (name: string, value: unknown) => {
  try { localStorage.setItem(`agentstudio.messenger.${name}`, JSON.stringify(value)); return true; } catch { return false; }
};
const savedDraft = (id: string) => {
  const cached = draftCache.get(id);
  if (cached) return cached;
  let legacy: unknown = null;
  try { legacy = JSON.parse(localStorage.getItem(`agentstudio.personal.draft.${id}`) || "null"); } catch { /* Preserve corrupt backups without breaking navigation. */ }
  const draft = restoreDraft(read(`draft.${id}`, null), legacy, id === "new");
  draftCache.set(id, draft);
  return draft;
};
const selectedId = () => new URL(location.href).searchParams.get("thread") || (location.hash.startsWith("#thr_") ? location.hash.slice(1) : null);
const remoteTextFileLimit = 8 * 1024;
const remoteTextMessageLimit = 16 * 1024;
const remoteTextPayloadLimit = 24 * 1024;
const errorText = (e: unknown) => e instanceof Error ? /fetch|network|timeout/i.test(`${e.name} ${e.message}`) ? "连接中断，内容已保留。重试会核对同一个请求。" : e.message : "暂时无法连接，请重试。";
const workspaceConnectionFailed = (error: unknown) => !(error instanceof RequestError) ||
  error.code === "personal_runtime_unavailable" || error.code === "native_restore_failed";
const time = (value: string) => new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
const date = (value: string) => new Date(value).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });

function IconButton({ label, children, onClick, testId, disabled }: { label: string; children: ReactNode; onClick: () => void; testId?: string; disabled?: boolean }) {
  return <button className="im-icon" aria-label={label} title={label} onClick={onClick} data-testid={testId} disabled={disabled}>{children}</button>;
}

export function App() {
  useEffect(() => {
    const pause = () => { document.documentElement.dataset.avatarPaused = String(document.hidden); };
    pause(); document.addEventListener("visibilitychange", pause);
    return () => { document.removeEventListener("visibilitychange", pause); delete document.documentElement.dataset.avatarPaused; };
  }, []);
  return <FriendsAccountProvider keepFresh><ContactLabelsProvider><Messenger /></ContactLabelsProvider></FriendsAccountProvider>;
}


function Messenger() {
  const desktop = desktopBridge();
  const labels = useContactLabels();
  const hasLabelFilter = Boolean(labels?.active.length);
  const matrix = useMatrix(desktop);
  const matrixAccount = matrix.snapshot?.account;
  const matrixMediaDrafts = useMemo(createMatrixMediaDrafts, [matrixAccount?.mxid, matrixAccount?.deviceId]);
  const [matrixViewOwner, setMatrixViewOwner] = useState<string>();
  const [chosenMatrixRoom, setMatrixRoomId] = useState<string | null>(null);
  const [chosenMatrixAgent, setMatrixAgent] = useState<MatrixAgentTarget>();
  const matrixViewIsCurrent = matrixAccount && matrixViewOwner === matrixAccount.mxid;
  const matrixRoomId = matrixViewIsCurrent ? chosenMatrixRoom : null;
  const matrixAgent = matrixViewIsCurrent ? chosenMatrixAgent : undefined;
  const matrixComposer = useRef<HTMLTextAreaElement>(null);
  const [matrixProfileTrigger, setMatrixProfileTrigger] = useState<{ peer: string; roomId: string; anchor: HTMLButtonElement } | null>(null);
  const [matrixContactDetails, setMatrixContactDetails] = useState<"chat" | "agents" | null>(null);
  const [showArchivedContacts, setShowArchivedContacts] = useState(false);
  useEffect(() => {
    if (!matrixViewOwner || matrixViewIsCurrent) return;
    setMatrixViewOwner(undefined);
    setMatrixRoomId(null);
    setMatrixAgent(undefined);
    setMatrixProfileTrigger(null);
  }, [matrixViewIsCurrent, matrixViewOwner]);
  const [agentActivity, setAgentActivity] = useState<{ mxid: string; deviceId?: string; conversationId?: string }>();
  const currentAgentActivity = matrixAccount && agentActivity?.mxid === matrixAccount.mxid && agentActivity.deviceId === matrixAccount.deviceId
    ? agentActivity : undefined;
  const agentActivityOpen = Boolean(currentAgentActivity);
  const [screen, setScreen] = useState<Screen>(() => {
    const params = new URL(location.href).searchParams;
    return params.has("artifact") || params.has("material") ? "library" : "chats";
  });
  const [data, setData] = useState<Bootstrap | null>(read("bootstrap", null));
  const [contactRecords, setContacts] = useState<Contact[]>(read("contacts", []));
  const [serviceAvatars, setServiceAvatars] = useState<Record<string, PersonalServiceId>>({});
  const [serviceImages, setServiceImages] = useState<Record<string, string>>({});
  const [serviceOpeners, setServiceOpeners] = useState<Record<string, string>>({});
  const [connected, setConnected] = useState(false), [loading, setLoading] = useState(true);
  const officialWelcome = useOfficialWelcome(connected && data?.workspace?.guide?.communityWelcome === true, matrix.snapshot, matrix.act);
  const [contactsObserved, setContactsObserved] = useState(false);
  const contacts = useMemo(() => contactRecords.map(raw => {
    const name = contactDisplayName(raw);
    const record = name === raw.name ? raw : { ...raw, name, sourceName: raw.sourceName || raw.name };
    const contact: Contact = (!connected || !contactsObserved) && record.kind === "agent" ? {
      ...record,
      avatarActivity: undefined,
      presence: { state: "unknown", deviceName: record.presence?.deviceName || "", lastSeenAt: record.presence?.lastSeenAt,
        reason: "暂未取得工作区的最新状态" },
    } : record;
    const connectionId = contact.binding?.type === "connection" ? contact.binding.connectionId : undefined;
    const service = connectionId ? serviceAvatars[connectionId] : undefined;
    return service && connectionId ? { ...contact, avatarService: service, avatarDataUrl: serviceImages[connectionId] || contact.avatarDataUrl } : contact;
  }), [contactRecords, serviceAvatars, serviceImages, connected, contactsObserved]);
  const [libraryHasItems, setLibraryHasItems] = useState(false);
  const [libraryRefreshKey, setLibraryRefreshKey] = useState(0);
  const refreshLibrary = useCallback(() => setLibraryRefreshKey(key => key + 1), []);
  const libraryVisible = useRef(false);
  libraryVisible.current = screen === "library";
  const [materialId, setMaterialId] = useState<string | null>(() => new URL(location.href).searchParams.get("material"));
  const [artifactRevision, setArtifactRevision] = useState<string | null>(() => new URL(location.href).searchParams.get("revision"));
  const [artifactOpenCount, setArtifactOpenCount] = useState(0);
  const [artifactId, setArtifactId] = useState<string | null>(() => new URL(location.href).searchParams.get("artifact"));
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [collaborationApprovals, setCollaborationApprovals] = useState<CollaborationApprovals[]>([]);
  const { state: accountState, error: friendsError, refresh: refreshFriends, getSnapshot: getFriendsSnapshot } = useFriendsAccount();
  const friendsState = accountState ?? undefined;
  const ownedWorkspaceActor = desktop && friendsState?.auth?.signedIn ? friendsState.profile?.code : undefined;
  const ownedWorkspaceAccount = ownedWorkspaceActor ? JSON.stringify([friendsState?.origin, ownedWorkspaceActor]) : undefined;
  const [ownedWorkspaceRequest, setOwnedWorkspace] = useState<{ account: string; chat?: OwnedWorkspaceTarget }>();
  const ownedWorkspace = ownedWorkspaceRequest?.account === ownedWorkspaceAccount ? ownedWorkspaceRequest : undefined;
  const ownedThreadIndex = useOwnedWorkspaceThreads(ownedWorkspaceActor, friendsState?.ownedAgentThreads);
  useEffect(() => {
    if (ownedWorkspaceRequest && !ownedWorkspace) setOwnedWorkspace(undefined);
  }, [ownedWorkspace, ownedWorkspaceRequest]);
  const closeOwnedWorkspace = useCallback(() => {
    setOwnedWorkspace(undefined);
    void refreshFriends({ fresh: true });
  }, [refreshFriends]);
  const conversationOrganization = useConversationPreferences(friendsState?.profile?.code);
  const conversationReading = useConversationReading(friendsState?.profile?.code);
  const pendingReadOpen = useRef<{ key: string; ready?: () => void }>(undefined);
  const conversationReady = useCallback((key: string) => {
    const pending = pendingReadOpen.current;
    if (pending?.key !== key) return;
    pendingReadOpen.current = undefined;
    pending.ready?.();
  }, []);
  const receivedIndex = useReceivedConversations(
    desktop?.openReceivedAgentCard && conversationOrganization.preferences ? friendsState?.profile?.code : undefined,
    friendsState?.receivedConversations,
  );
  const friendsOffline = Boolean(friendsError);
  const [selected, setSelected] = useState<string | null>(selectedId);
  const currentId = useRef(selected); currentId.current = selected;
  const [thread, setThread] = useState<Thread | null>(null);
  const [draft, setDraftState] = useState<Draft>(() => selected ? savedDraft(selected) : emptyDraft());
  const draftRef = useRef(draft); draftRef.current = draft;
  const [error, setError] = useState(""), [draftWarning, setDraftWarning] = useState(false);
  const [search, setSearch] = useState(""), [filter, setFilter] = useState("all");
  const [discoveryQuery, setDiscoveryQuery] = useState("");
  const discoveryInput = useRef<HTMLInputElement>(null);
  const [quickToolsThread, setQuickToolsThread] = useState<string>();
  const [mentionIndex, setMentionIndex] = useState(0), [dismissedMention, setDismissedMention] = useState("");
  const [manualMention, setManualMention] = useState<string>();
  const [mentionCaretAtEnd, setMentionCaretAtEnd] = useState(true);
  const [contactSelection, setContactSelection] = useState<{ kind: "local" | "matrix"; id: string } | null>(null);
  const [approvalKey, setApprovalKey] = useState<string | null>(null);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("pending");
  const [mobileDetail, setMobileDetail] = useState(() => Boolean(selectedId() || new URL(location.href).searchParams.get("artifact")));
  useEffect(() => {
    if (agentActivity && !currentAgentActivity) {
      setAgentActivity(undefined);
      if (screen === "chats") setMobileDetail(false);
    }
  }, [agentActivity, currentAgentActivity, screen]);
  const [listHidden, setListHidden] = useState(() => read<unknown>("listHidden", false) === true);
  const [preferences, setPreferences] = useState<boolean | "account">(false), [newChat, setNewChat] = useState(false);
  const managedMatrixProfile = matrix.enabled && friendsState?.managedMatrix && friendsState.auth?.signedIn
    ? friendsState.profile?.code : undefined;
  const managedMatrix = useManagedMatrix(matrix.act, managedMatrixProfile, matrix.snapshot?.state === "signed-out");
  const [details, setDetails] = useState(false);
  const [playOpen, setPlayOpen] = useState(false);
  useEffect(() => {
    const open = (event: Event) => { const threadId = (event as CustomEvent).detail; if (typeof threadId === "string" && /^thr_[A-Za-z0-9_-]+$/.test(threadId)) { setAgentActivity(undefined); setFriendsChat(undefined); setSelected(threadId); setScreen("chats"); setPreferences(false); setMobileDetail(true); } };
    window.addEventListener("agentroom:open-device-request", open);
    return () => window.removeEventListener("agentroom:open-device-request", open);
  }, []);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [roomieOpen, setRoomieOpen] = useState(false);
  const [rooThreadId,setRooThreadId]=useState<string|null>(null);
  useEffect(() => { if (data?.workspace?.onboardingCompleted === false && !selected) setMobileDetail(true); }, [data?.workspace?.onboardingCompleted, selected]);
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [localPicker, setLocalPicker] = useState<AgentPickerTab | null>(null);
  const [contactEditorKind, setContactEditorKind] = useState<"agent" | "human">("agent");
  const [contactEditor, setContactEditor] = useState<Contact | "new" | null>(null);
  const [friendsOpen, setFriendsOpen] = useState<boolean | "add">(false);
  const [friendsLookupCode, setFriendsLookupCode] = useState<string>();
  const [friendDraft, setFriendDraft] = useState<{ scope: string; threadId: string; text: string;
    send?: NonNullable<ReturnType<typeof friendDraftSendIntent>> & { revision: number } }>();
  const [friendsChat, setFriendsChat] = useState<{ actorCode: string; origin?: string; code: string }>();
  const [friendsGroup, setFriendsGroup] = useState<{ actorCode: string; id: string }>();
  useEffect(() => { if (!friendsOpen) setFriendsGroup(undefined); }, [friendsOpen]);
  const [friendsContact, setFriendsContact] = useState<{ actorCode: string; person: { code: string; name: string } }>();
  const [friendShare, setFriendShare] = useState<{ target: FriendShareTarget; sequence: number } | null>(null);
  const [shareAgentId, setShareAgentId] = useState<string>();
  const [shareCardId, setShareCardId] = useState<string>();
  const viewingApprovals = screen === "approvals";
  // Older standalone services do not advertise account readiness. Probe the inbox when opened.
  const visitorApprovals = useVisitorApprovals(data?.friendsAccountReady === true ||
    Boolean(viewingApprovals && data && data.friendsAccountReady === undefined), viewingApprovals);
  const refreshVisitorInbox = useRef(visitorApprovals.invalidate);
  refreshVisitorInbox.current = visitorApprovals.invalidate;
  useEffect(() => desktop?.onFriendShare?.(target => {
    if (target.kind === "card") return;
    setFriendShare(current => ({ target, sequence: (current?.sequence ?? 0) + 1 }));
    setShareAgentId(undefined);
    setFriendsOpen(true);
  }), [desktop]);
  const [meOpen, setMeOpen] = useState<boolean | "login">(false);
  const [approvalNotice, setApprovalNotice] = useState<{ message: string; key: string }>();
  const approvalEpoch = useRef(0);
  const clearApprovalSelection = useCallback(() => {
    approvalEpoch.current++;
    setApprovalKey(null);
    setApprovalNotice(undefined);
  }, []);
  const [approvalAgentId, setApprovalAgentId] = useState<string | null>(null);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [groupEditor, setGroupEditor] = useState<Thread | "new" | null>(null);
  const [taskTeamSource, setTaskTeamSource] = useState<{ thread: Thread; proposal?: Thread["decisions"][number] } | null>(null);
  const [groupInviteFriend, setGroupInviteFriend] = useState<GroupInviteFriend>();
  const [reading, setReading] = useState<Artifact | null>(null);
  const [sourcePreview, setSourcePreview] = useState<{ attachment: Attachment; materialId?: string } | null>(null);
  const source = sourcePreview?.attachment;
  const setSource = (attachment: Attachment | null, materialId?: string) => setSourcePreview(attachment ? { attachment, materialId } : null);
  const [sendingScope, setSendingScope] = useState<{ threadId: string; clientId: unknown }>(), [busy, setBusy] = useState("");
  const sending = Boolean(sendingScope);
  const sendingRef = useRef(false), syncing = useRef(0), threadFetch = useRef(0), mounted = useRef(true);
  const viewEpoch = useRef(0);
  const lastFullRefresh = useRef(0);
  const [notificationPrefs, setNotificationPrefs] = useState<PersonalNotificationPreferences>();
  const [notificationRouting, setNotificationRouting] = useState(false);
  const [notificationFocus, setNotificationFocus] = useState<PersonalNotificationTarget | null>(null);
  const [notificationNotice, setNotificationNotice] = useState("");
  const notificationOpen = useRef<(target: PersonalNotificationTarget) => void>(undefined);
  const notificationEpoch = useRef(0);
  const cancelNotificationRouting = useCallback(() => {
    notificationEpoch.current++;
    setNotificationRouting(false);
    setNotificationFocus(null);
    setNotificationNotice("");
  }, []);
  const changeNotificationSettings = useCallback(async (command: PersonalNotificationCommand) => {
    if (desktop?.platform === "darwin" && desktop.notifications) setNotificationPrefs(await desktop.notifications(command));
  }, [desktop]);
  useEffect(() => { void changeNotificationSettings({ kind: "state" }).catch(() => {}); }, [changeNotificationSettings]);
  useEffect(() => desktop?.onNotificationOpen?.(target => notificationOpen.current?.(target)), [desktop]);
  const [newMessages, setNewMessages] = useState(false), [messageLimit, setMessageLimit] = useState(80);
  const timeline = useRef<HTMLDivElement>(null), nearBottom = useRef(true), input = useRef<HTMLTextAreaElement>(null), searchInput = useRef<HTMLInputElement>(null);
  const focusToggle = useRef<HTMLButtonElement>(null);
  const actionRequests = useRef(new Map<string, string>());
  const contactId = contactSelection?.kind === "local" ? contactSelection.id : null;
  const setContactId = (id: string) => setContactSelection({ kind: "local", id });
  const contact = contacts.find(c => c.id === contactId);
  const description = contact ? contactDescription(contact) : "";
  const profileContact = contacts.find(c => c.id === profileId);
  const ownerContact = contacts.find(c => c.id === "self");
  const directContact = thread?.kind === "direct" ? contacts.find(c => thread.memberIds?.includes(c.id) && c.id !== "self") : undefined;
  const localChatId = screen === "chats" && !matrixRoomId && !matrixAgent && !agentActivityOpen && !ownedWorkspace ? selected : null;
  const currentLocalChat = useRef(localChatId); currentLocalChat.current = localChatId;
  const ownerDirectChat = Boolean(selected && thread?.id === selected && isOwnerDirectChat(thread));
  const handoffDraftActive = Boolean(draft.artifactHandoff || draft.pending?.body.artifactHandoff);
  const workingDirectoryPath = !handoffDraftActive && desktop?.chooseExecutionProject && localChatId && ownerDirectChat && supportsWorkingDirectory(directContact)
    ? `/threads/${selected}/working-directory` : undefined;
  const workingDirectory = useWorkingDirectory(workingDirectoryPath,
    directContact?.binding?.type === "local" ? `${directContact.id}/${directContact.binding.localAgentId}` : undefined);
  const workingProjectId = workingDirectory.state.status === "ready" ? workingDirectory.state.value.effectiveProject?.id ?? null : undefined;
  const workingDirectoryPending = !handoffDraftActive && (!workingDirectory.canSend || Boolean(desktop?.chooseExecutionProject && ownerDirectChat && !directContact));
  const pendingText = draft.pending?.localTextPreview === true ? localPendingText(draft.pending) : undefined;
  const confirmedText = Boolean(pendingText && Array.isArray(thread?.localTextSendClientIds) &&
    thread.localTextSendClientIds.includes(pendingText.clientId));
  const visiblePendingText = confirmedText ? undefined : pendingText;
  const workspaceContact = thread?.kind === "direct" && !thread.purpose && !thread.sharedAgent && directContact?.kind === "agent" && !directContact.systemRole && directContact.added !== false &&
    directContact.binding?.type === "local" && ["codex", "claude", "pi"].includes(directContact.binding.localAgentId) ? directContact : undefined;
  const approvalAgent = contacts.find(c => c.id === approvalAgentId);
  const shareCard = contacts.find(item => item.id === shareCardId);
  const openAgentSharing = (id: string) => { setProfileId(null); setShareCardId(id); };
  const inbox = useMemo(() => approvalInboxItems(approvals,
    relationshipApprovals(friendsState, matrix.snapshot, matrix.agentApprovals, collaborationApprovals, contacts),
    visitorApprovals.requests, contacts),
  [approvals, friendsState, matrix.snapshot, matrix.agentApprovals, collaborationApprovals, contacts, visitorApprovals.requests]);
  const actionableApprovals = inbox.filter(item => item.needsDecision);
  const pendingCount = actionableApprovals.length;
  const toggleList = useCallback(() => {
    if (!window.matchMedia("(min-width: 761px)").matches) return;
    const focusWasInList = document.getElementById("im-list")?.contains(document.activeElement);
    setListHidden(hidden => !hidden);
    if (focusWasInList) requestAnimationFrame(() => focusToggle.current?.focus());
  }, []);
  useEffect(() => { write("listHidden", listHidden); }, [listHidden]);
  const focusControl = <button ref={focusToggle} className="im-icon im-focus-toggle" aria-label={listHidden ? "显示列表" : "收起列表，专注阅读"} title={`${listHidden ? "显示列表" : "收起列表"} (⌘\\)`} aria-expanded={!listHidden} aria-controls="im-list" data-testid="im-focus-toggle" onClick={toggleList}><PanelLeft size={19} /></button>;

  const persistDraft = (id: string, value: Draft, requireSaved = false) => {
    if (!write(`draft.${id}`, value)) {
      setDraftWarning(true);
      if (requireSaved) return false;
    }
    draftCache.set(id, value);
    if (currentId.current === id) { draftRef.current = value; setDraftState(value); }
    return true;
  };
  const sourceChat = thread?.id === selected ? data?.threads.find(item => item.id === selected) : undefined;
  const sourceDraftKey = sourceChat?.conversationPreferenceReady && !draft.recoveryError && !handoffDraftActive && !(draft.pending && draft.text)
    && conversationOrganization.available(sourceChat.conversationPreferenceKey) ? sourceChat.conversationPreferenceKey : undefined;
  const accountDraft = useAccountConversationDraft(friendsState?.profile?.code, sourceDraftKey, "", () => {
    const local = draftRef.current;
    if (!selected || selected !== currentId.current || !local.text || local.pending || local.recoveryError) return;
    return { text: local.text, release: () => persistDraft(selected, { ...local, text: "" }) };
  });
  const composerText = accountDraft.enabled ? accountDraft.text : draft.text;
  const syncedSubmission = useRef<{ clientId: unknown; delivery: AccountDraftDelivery } | undefined>(undefined);
  useEffect(() => {
    if (!confirmedText || !selected || !draft.pending || sending || sendingRef.current ||
        currentId.current !== selected || draftRef.current !== draft) return;
    const recordedDraft = draft.pending.accountDraft;
    if (recordedDraft && !friendsState && !friendsError) return;
    if (typeof recordedDraft?.key === "string" && recordedDraft.key.endsWith(`/${selected}`)) {
      accountDraft.clearSent({ receipt: recordedDraft });
    }
    persistDraft(selected, draft.revision === draft.pending.revision
      ? { ...emptyDraft(), mode: draft.mode, connectionId: draft.connectionId }
      : { ...draft, pending: undefined });
  }, [confirmedText, draft, selected, sending, friendsState, friendsError, accountDraft.clearSent]);
  const editDraft = (patch: Partial<Draft>) => {
    if (!currentId.current) return;
    const { text, ...metadata } = patch;
    if (accountDraft.enabled && text !== undefined) accountDraft.edit(text);
    persistDraft(currentId.current, { ...draftRef.current, ...metadata,
      ...(!accountDraft.enabled && text !== undefined && { text }), revision: draftRef.current.revision + 1 });
  };
  const loadThread = useCallback(async (id: string) => {
    const sequence = ++threadFetch.current;
    const result = await api<Thread>(`/threads/${id}`);
    if (mounted.current && currentId.current === id && sequence === threadFetch.current) {
      setThread(result); write(`thread.${id}`, result);
      setData(current => current ? { ...current, threads: current.threads.map(item => item.id === id ? { ...item, status: result.status, updatedAt: result.updatedAt, attentionKind: result.attentionKind, pendingApprovals: result.decisions.filter(decision => decision.state === "pending").length, unreadCount: result.unreadCount ?? item.unreadCount, readSequence: result.readSequence ?? item.readSequence, readBaseline: result.readBaseline ?? item.readBaseline, readHeadMessageId: result.readHeadMessageId ?? item.readHeadMessageId, lastMessage: result.messages.at(-1) ? { text: result.messages.at(-1)!.text, contactId: result.messages.at(-1)!.contactId } : null } : item) } : current);
    }
    return result;
  }, []);
  const didRead = useCallback((id: string, unreadCount: number) => {
    setData(current => current ? { ...current, threads: current.threads.map(item => item.id === id ? { ...item, unreadCount } : item) } : current);
  }, []);
  const localReading = useLocalConversationUnread(didRead);
  const localThreadVisible = !notificationRouting && screen === "chats" && !agentActivityOpen && selected === thread?.id &&
    !ownedWorkspace && !preferences && !newChat && !details && !playOpen && !reading && !source && !onboardingOpen &&
    !discoveryOpen && !localPicker && !contactEditor && !profileId && !groupEditor && !friendsOpen && !friendsChat;
  useConversationRead(thread, localThreadVisible, timeline, didRead, messageLimit);
  const workspaceReadKey = sourceChat?.conversationPreferenceReady && conversationReading.available(sourceChat.conversationPreferenceKey)
    ? sourceChat.conversationPreferenceKey : undefined;
  const lastAgentReply = thread?.messages.findLast(message => message.role === "assistant");
  const visibleSequence = thread?.readSequence;
  useVisibleAgentRead(localThreadVisible && workspaceReadKey && lastAgentReply && visibleSequence !== undefined &&
    visibleSequence > (conversationReading.read(workspaceReadKey)?.sequence ?? 0)
    ? { id: lastAgentReply.id, key: workspaceReadKey, sequence: visibleSequence } : undefined,
  timeline, conversationReading.observe, messageLimit, conversationReading.revision);
  const refresh = useCallback(async (waitForDetails = true) => {
    lastFullRefresh.current = Date.now();
    const sequence = ++syncing.current;
    const current = () => mounted.current && sequence === syncing.current;
    const reportRefreshError = (error: unknown) => {
      if (current() && !workspaceConnectionFailed(error)) setError(errorText(error));
    };
    // Decorative provider identity must never hold up conversations or approvals.
    void desktop?.nativeIntegration?.({ kind: "services" }).then(catalog => {
      if (!current() || catalog.state !== "catalog") return;
      setServiceAvatars(Object.fromEntries((catalog.instances || []).flatMap(instance => instance.connectionId && instance.service ? [[instance.connectionId, instance.service]] : [])));
      setServiceImages(Object.fromEntries((catalog.instances || []).flatMap(instance => instance.connectionId && instance.avatarDataUrl ? [[instance.connectionId, instance.avatarDataUrl]] : [])));
      setServiceOpeners(Object.fromEntries((catalog.instances || []).flatMap(instance => instance.connectionId && (instance.id || instance.instanceId) && instance.canOpen ? [[instance.connectionId, (instance.id || instance.instanceId)!]] : [])));
    }).catch(() => { /* Keep the last known icons; core refresh works independently. */ });
    const workspace = api<Bootstrap>(desktop ? "/bootstrap?discover=0" : "/bootstrap").then(value => {
      if (!current()) return false;
      setData(value);
      write("bootstrap", value);
      setConnected(true);
      setLoading(false);
      return true;
    }, error => {
      if (current()) {
        setConnected(!workspaceConnectionFailed(error));
        setLoading(false);
        reportRefreshError(error);
      }
      return false;
    });
    const details = Promise.all([
      workspace.then(async refreshed => {
        const id = currentId.current;
        if (refreshed && current() && id && id !== "new") await loadThread(id).catch(error => {
          if (currentId.current === id) reportRefreshError(error);
        });
      }),
      api<{ contacts: Contact[] }>("/contacts").then(({ contacts }) => {
        if (!current()) return;
        setContacts(contacts);
        write("contacts", contacts);
        setContactsObserved(true);
      }, error => {
        if (current()) setContactsObserved(false);
        reportRefreshError(error);
      }),
      api<{ approvals: Approval[]; collaboration?: CollaborationApprovals[] }>("/approvals").then(({ approvals, collaboration }) => {
        if (!current()) return;
        setApprovals(approvals);
        setCollaborationApprovals(collaboration ?? []);
      }, reportRefreshError),
    ]);
    if (waitForDetails) await details;
    else {
      void details.catch(reportRefreshError);
      await workspace;
    }
  }, [desktop, loadThread]);
  const refreshRelationshipApprovals = async () => {
    await Promise.allSettled([refresh(), refreshFriends(), matrix.enabled ? matrix.act({ action: "status" }) : undefined]);
  };
  const refreshSafely = useCallback(() => void refresh().catch(e => { if (mounted.current) setError(errorText(e)); }), [refresh]);
  const openThread = useCallback((id: string, push = true, fromNotification = false) => {
    setAgentActivity(undefined);
    setMatrixRoomId(null);
    setMatrixAgent(undefined);
    setFriendsChat(undefined);
    setRoomieOpen(false);
    cancelNotificationRouting();
    setNotificationRouting(fromNotification);
    viewEpoch.current += 1;
    currentId.current = id; setSelected(id); setScreen("chats"); setApprovalAgentId(null); setMobileDetail(true);
    if (screen !== "chats") { setFilter("all"); setSearch(""); }
    setThread(read(`thread.${id}`, null)); setDraftState(savedDraft(id));
    draftRef.current = savedDraft(id); setError(""); setReading(null); setDetails(false); setMessageLimit(80); nearBottom.current = !fromNotification; setNewMessages(false);
    if (push) { const url = new URL(location.href); url.hash = ""; url.searchParams.delete("workspace"); url.searchParams.delete("artifact"); url.searchParams.delete("revision"); url.searchParams.delete("material"); url.searchParams.set("thread", id); history.pushState(null, "", url); }
    if (id !== "new") return loadThread(id).catch(e => {
      if (currentId.current === id) setError(errorText(e));
      return undefined;
    });
    return Promise.resolve(undefined);
  }, [cancelNotificationRouting, loadThread, screen]);

  notificationOpen.current = target => {
    setPreferences(false); setNewChat(false); setSource(null); setProfileId(null);
    setFriendsOpen(false); setFriendsContact(undefined); setShareAgentId(undefined); setShareCardId(undefined);
    setGroupEditor(null); setPlayOpen(false); setContactEditor(null); setLocalPicker(null);
    setOnboardingOpen(false); setDiscoveryOpen(false); setMeOpen(false);
    const fresh = openThread(target.threadId, true, true);
    const epoch = notificationEpoch.current;
    void fresh.then(async current => {
      if (notificationEpoch.current !== epoch || !mounted.current) return;
      if (!current) { setNotificationRouting(false); return; }
      if (target.kind !== "result" && !current.attentionTargets?.some(item => item.id === target.id && item.kind === target.kind)) {
        setNotificationNotice("这项提醒已更新。下方显示当前会话。");
        setNotificationRouting(false);
        return;
      }
      if (target.kind === "approval") {
        const snapshot = await api<{ approvals: Approval[] }>("/approvals").catch(() => undefined);
        if (notificationEpoch.current !== epoch) return;
        const approval = snapshot?.approvals.find(item => item.threadId === target.threadId && item.id === target.id && item.state === "pending");
        if (approval) {
          setApprovals(previous => [...previous.filter(item => item.id !== approval.id), approval]);
          clearApprovalSelection(); setApprovalAgentId(null); setApprovalMode("pending"); setApprovalKey(approvalOperationKey(approval.id));
          setSearch(""); setFilter("all"); setScreen("approvals"); setNotificationRouting(false);
          return;
        }
        if (snapshot) {
          setNotificationNotice("这项审批已更新。下方显示当前会话。");
          setNotificationRouting(false);
          return;
        }
      }
      setNotificationFocus(target);
    });
  };
  useEffect(() => {
    const node = timeline.current;
    if (!notificationFocus || !thread || thread.id !== notificationFocus.threadId || screen !== "chats" || !node) return;
    const { kind, id } = notificationFocus;
    const match = kind === "result" || kind === "message-input" ? "message-id"
      : kind === "decision" || kind === "approval" || kind === "decision-recovery" ? "decision-id"
      : kind === "work-recovery" ? "notification-work-id" : "notification-run-id";
    const anchor = node.querySelector<HTMLElement>(`[data-${match}="${CSS.escape(id)}"]`);
    const fullLimit = thread.messages.length + thread.runs.length;
    if (!anchor && messageLimit < fullLimit) {
      setMessageLimit(fullLimit);
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (anchor) {
        nearBottom.current = false;
        anchor.dataset.notificationFocus = "";
        anchor.scrollIntoView({ block: "center" });
        anchor.tabIndex = -1;
        anchor.focus({ preventScroll: true });
        anchor.addEventListener("blur", () => delete anchor.dataset.notificationFocus, { once: true });
        if (kind === "result") setNotificationNotice("已定位到这条回复。");
      } else setNotificationNotice("已打开这项提醒对应的会话。");
      setNotificationFocus(null);
      setNotificationRouting(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [notificationFocus, thread, screen, messageLimit]);

  const openMatrixRoom = (id: string, details: "agents" | null = null) => {
    setAgentActivity(undefined);
    if (!matrixAccount) return;
    cancelNotificationRouting();
    setMatrixViewOwner(matrixAccount.mxid);
    setMatrixAgent(undefined);
    setMatrixProfileTrigger(null);
    setMatrixContactDetails(details);
    setMatrixRoomId(id); setScreen("chats"); setMobileDetail(true); setFriendsOpen(false); setFriendsChat(undefined); setFriendsContact(undefined);
    setSearch(""); if (screen !== "chats" || filter === "agent") setFilter("all");
  };

  const focusMatrixComposer = () => requestAnimationFrame(() => matrixComposer.current?.focus({ preventScroll: true }));

  const openApprovalChat = (selectedApproval: Approval) => {
    const matrixRoom = selectedApproval.source?.matrix?.roomId;
    if (matrixRoom) openMatrixRoom(matrixRoom);
    else openThread(selectedApproval.threadId);
  };

  const openMatrixAgent = (target: MatrixAgentTarget) => {
    setAgentActivity(undefined);
    if (!matrixAccount) return;
    cancelNotificationRouting();
    setMatrixViewOwner(matrixAccount.mxid);
    setMatrixProfileTrigger(null); setMatrixContactDetails(null);
    setMatrixAgent(target); setMatrixRoomId(null); setScreen("chats"); setMobileDetail(true); setFriendsOpen(false); setFriendsChat(undefined); setFriendsContact(undefined);
    if (filter !== "all" && filter !== "agent") setFilter("all");
  };

  const openImportedAgent = (id: string) => {
    cancelNotificationRouting();
    setMatrixAgent(undefined); setMatrixRoomId(null); setContactId(id); setScreen("contacts"); setMobileDetail(true);
    setSearch(""); setFilter("all");
    void refresh();
  };

  const openRoo = async () => {
    try {
      const state = await api<{threadId:string;contact:Contact}>("/roomie");
      setRooThreadId(state.threadId);
      setContacts(previous=>[...previous.filter(contact=>contact.id!==state.contact.id),state.contact]);
      openThread(state.threadId); setRoomieOpen(true);
      // Transfer the old setup composer only when the real thread has no draft.
      const legacy = localStorage.getItem("agentroom.roomie.draft");
      if (legacy && !draftRef.current.text && !draftRef.current.pending) {
        const migrated = {...draftRef.current, text:legacy, revision:draftRef.current.revision+1};
        if (write(`draft.${state.threadId}`, migrated)) { persistDraft(state.threadId,migrated); localStorage.removeItem("agentroom.roomie.draft"); }
      }
    }
    catch (e) { setError(errorText(e)); }
  };
  useEffect(()=>{
    if(directContact?.systemRole!=="guide")return;
    let live=true;
    void api<{threadId:string}>("/roomie").then(state=>{if(live)setRooThreadId(state.threadId);}).catch(e=>{if(live)setError(errorText(e));});
    return()=>{live=false;};
  },[directContact?.id]);

  useEffect(() => {
    const guide = data?.workspace?.guide;
    if (connected && guide && data.workspace?.onboardingCompleted === false && !currentId.current && screen === "chats" && !agentActivityOpen &&
        !matrixRoomId && !matrixAgent && !friendsChat && !roomieOpen && !new URL(location.href).searchParams.has("artifact")) {
      openThread(guide.threadId, false);
      const url = new URL(location.href); url.searchParams.set("thread", guide.threadId); history.replaceState(null, "", url);
    }
  }, [connected, data, openThread, screen, selected, roomieOpen, matrixRoomId, matrixAgent, friendsChat, agentActivityOpen]);

  const openArtifact = (id: string, revisionId?: string) => {
    cancelNotificationRouting();
    setSource(null); setMaterialId(null); setArtifactRevision(revisionId || null); setArtifactOpenCount(count => count + 1); setArtifactId(id); setScreen("library"); setMobileDetail(true); setError("");
    const url = new URL(location.href); url.hash = ""; url.searchParams.delete("thread"); url.searchParams.delete("material"); url.searchParams.set("artifact", id); if (revisionId) url.searchParams.set("revision", revisionId); else url.searchParams.delete("revision"); history.pushState(null, "", url);
  };
  const openLibraryMaterial = (item: LibraryMaterial) => {
    if (item.type === "artifact" && item.artifactId) { openArtifact(item.artifactId); return; }
    cancelNotificationRouting();
    setArtifactId(null); setMaterialId(item.id); setMobileDetail(true); setReading(null); setError("");
    const url = new URL(location.href);
    url.hash = "";
    for (const name of ["thread", "artifact", "revision"]) url.searchParams.delete(name);
    url.searchParams.set("material", item.id);
    history.pushState(null, "", url);
  };
  const openMaterialSource = ({ threadId, messageId }: NonNullable<LibraryMaterial["source"]>) => {
    setSource(null);
    if (!messageId) { void openThread(threadId); return; }
    const request = openThread(threadId, true, true);
    const epoch = notificationEpoch.current;
    void request.then(current => {
      if (notificationEpoch.current !== epoch || !mounted.current) return;
      if (current?.messages.some(message => message.id === messageId)) {
        setNotificationFocus({ kind: "message-input", threadId, id: messageId });
      } else {
        setNotificationRouting(false);
        if (current) setNotificationNotice("原消息暂时无法打开。");
      }
    });
  };
  const draftArtifactDiscussion = async (threadId: string, text: string, handoff: ArtifactHandoffDraft, prepareOnly = false) => {
    const original = currentId.current === threadId ? draftRef.current : savedDraft(threadId);
    if (original.artifactHandoff || original.pending) throw new Error("这个聊天已有待发送的请求。请先发送或清除原草稿。");
    if (prepareOnly) return;
    const opened = await openThread(threadId);
    if (!opened || currentId.current !== threadId) throw new Error("已共享所选版本，请打开该聊天继续起草。");
    const current = draftRef.current;
    if (current.artifactHandoff || current.pending) throw new Error("这个聊天已有待发送的请求。请先发送或清除原草稿。");
    persistDraft(threadId, { ...current, artifactHandoff: handoff, text: current.text ? `${current.text}\n\n${text}` : text, revision: current.revision + 1 });
    requestAnimationFrame(() => { if (currentId.current === threadId) input.current?.focus(); });
  };

  useEffect(() => {
    mounted.current = true; refreshSafely();
    const url = new URL(location.href);
    if (url.searchParams.has("workspace")) { url.searchParams.delete("workspace"); history.replaceState(null, "", url); }
    let timer: ReturnType<typeof setTimeout> | undefined, fullTimer: ReturnType<typeof setTimeout> | undefined;
    const invalidate = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (libraryVisible.current) refreshLibrary();
        const id = currentId.current;
        if (id && id !== "new" && Date.now() - lastFullRefresh.current < 1000) {
          void loadThread(id).catch(error => {
            if (mounted.current && currentId.current === id && !workspaceConnectionFailed(error)) setError(errorText(error));
          });
          if (!fullTimer) fullTimer = setTimeout(() => {
            fullTimer = undefined;
            refreshSafely();
          }, Math.max(20, 1000 - (Date.now() - lastFullRefresh.current)));
        } else {
          clearTimeout(fullTimer);
          fullTimer = undefined;
          refreshSafely();
        }
      }, 80);
    };
    const unsubscribe = desktop?.onChanged(invalidate);
    const events = desktop ? null : new EventSource("/api/events");
    if (events) {
      events.addEventListener("invalidation", event => {
        invalidate();
        try {
          const change = JSON.parse(event.data);
          if (change?.agentCardInbox) refreshVisitorInbox.current(change.friendsAccountChanged === true);
        }
        catch { /* A workspace invalidation can carry no metadata. */ }
      });
      events.onopen = () => { invalidate(); refreshVisitorInbox.current(); };
      events.onerror = () => setConnected(false);
    }
    const interval = desktop ? setInterval(invalidate, 10000) : undefined;
    const visible = () => { if (!document.hidden) invalidate(); };
    document.addEventListener("visibilitychange", visible); window.addEventListener("online", invalidate);
    const offline = () => setConnected(false);
    if (!desktop) window.addEventListener("offline", offline);
    return () => { mounted.current = false; clearTimeout(timer); clearTimeout(fullTimer); clearInterval(interval); events?.close(); unsubscribe?.(); document.removeEventListener("visibilitychange", visible); window.removeEventListener("online", invalidate); window.removeEventListener("offline", offline); };
  }, [desktop, refreshSafely, loadThread, refreshLibrary]);
  useEffect(() => {
    const navigate = () => {
      cancelNotificationRouting();
      const params = new URL(location.href).searchParams;
      const artifact = params.get("artifact"), material = params.get("material");
      if (artifact || material) {
        setArtifactRevision(params.get("revision")); setArtifactId(artifact); setMaterialId(material); setScreen("library"); setMobileDetail(true);
        return;
      }
      const id = selectedId();
      if (id) void openThread(id, false);
      else { viewEpoch.current += 1; currentId.current = null; setSelected(null); setArtifactId(null); setMaterialId(null); setThread(null); setFriendsChat(undefined); setMobileDetail(false); }
    };
    window.addEventListener("popstate", navigate); return () => window.removeEventListener("popstate", navigate);
  }, [cancelNotificationRouting, openThread]);
  useEffect(() => {
    const command = (value: string) => {
      if (document.querySelector("dialog[open]")) return;
      if (value === "new") setNewChat(true);
      if (value === "search") {
        setListHidden(false); setMobileDetail(false);
        requestAnimationFrame(() => (screen === "discover" ? discoveryInput : searchInput).current?.focus());
      }
      if (value === "sidebar") toggleList();
      if (value === "settings") setPreferences(true);
    };
    const unsubscribe = desktop?.onCommand(command);
    const shortcut = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const value = e.key.toLowerCase() === "k" ? "search" : e.key.toLowerCase() === "n" ? "new" : e.key === "," ? "settings" : e.key === "\\" ? "sidebar" : null;
      if (value) { e.preventDefault(); command(value); }
    };
    window.addEventListener("keydown", shortcut); return () => { unsubscribe?.(); window.removeEventListener("keydown", shortcut); };
  }, [desktop, screen, toggleList]);
  useEffect(() => {
    const node = timeline.current;
    if (!node) return;
    if (notificationRouting) return;
    if (nearBottom.current) node.scrollTop = node.scrollHeight;
    else setNewMessages(true);
  }, [thread?.id, thread?.messages.length, thread?.runs.map(r => `${r.status}:${r.progress?.updatedAt || ""}`).join(","), screen, mobileDetail, visiblePendingText?.clientId]);

  const startChat = async (person: Contact, propagateError = false, stillRequested = () => true) => {
    setBusy(person.id); setError("");
    try {
      if (!canStartContactChat(person)) throw new Error(availabilityText[person.availability] || "这位助手暂时不能聊天");
      const chat = await api<Thread>("/chats", { kind: "direct", memberIds: [person.id], clientId: actionRequests.current.get(`dm:${person.id}`) || (() => { const value = key(); actionRequests.current.set(`dm:${person.id}`, value); return value; })() });
      if (stillRequested()) {
        setNewChat(false); openThread(chat.id); await refresh(); requestAnimationFrame(() => input.current?.focus());
      }
    } catch (e) { if (propagateError) throw e; setError(errorText(e)); } finally { setBusy(""); }
  };
  const openDiscoveredContact = async (person: Contact, current: () => boolean) => {
    if (person.binding?.type !== "local" || person.added !== false) return startChat(person, true, current);
    const request = `discovery-local:${person.id}`;
    let clientId = actionRequests.current.get(request);
    if (!clientId) { clientId = key(); actionRequests.current.set(request, clientId); }
    const { contacts: added } = await api<{ contacts: Contact[] }>("/contacts/local", { agentIds: [person.binding.localAgentId], clientId });
    const adopted = added.find(contact => contact.id === person.id);
    if (!adopted || adopted.availability !== "ready" || adopted.configurationError) throw new Error("助手配置已变化，请重新检查后继续。");
    if (current()) await startChat(adopted, true, current);
  };
  const openDiscoveredConnection = async (connectionId: string, current: () => boolean) => {
    const { contacts: connected } = await api<{ contacts: Contact[] }>("/contacts");
    const contact = connected.find(person => person.binding?.type === "connection" && person.binding.connectionId === connectionId);
    if (!contact) throw new Error("连接已保存，请刷新联系人后打开聊天。");
    if (current()) await startChat(contact, true, current);
  };
  const attachmentUploads = useRef(new Set<string>());
  const [uploadingAttachments, setUploadingAttachments] = useState<string[]>([]);
  const externalConnectionId = thread?.id === selected && directContact?.binding?.type === "connection" ? directContact.binding.connectionId : undefined;
  const externalConnection = externalConnectionId ? data?.connections.find(connection => connection.id === externalConnectionId) : undefined;
  const externalA2A = (externalConnection?.type ?? directContact?.connectionType) === "a2a";
  const remoteProjectMaterials = Boolean(ownerDirectChat && externalConnectionId && externalA2A);
  const externalMedia = directContact?.acceptsChatFiles ?? Boolean(externalA2A &&
    !externalConnection?.nativeService && !externalConnection?.node && !directContact?.avatarService && directContact?.agentOrigin === "service");
  const mediaEnabled = Boolean(thread?.id === selected && thread?.kind && !thread.purpose &&
    (thread.kind !== "direct" || directContact) && (!externalConnectionId || externalMedia));
  const attachmentLabel = externalConnectionId ? "添加项目资料" : mediaEnabled ? "添加图片或文件" : "添加文本资料";
  const send = async () => {
    const id = currentId.current;
    if (!id || attachmentUploads.current.has(id) || sendingRef.current || !connected || workingDirectoryPending || (id !== "new" && thread?.id !== id)) return;
    const snapshot = draftRef.current;
    const pending = snapshot.pending;
    if (pending?.workingDirectoryRejected && workingProjectId === undefined) {
      setError("请回到本机 Agent 会话确认工作目录，再重试待发消息。");
      return;
    }
    const text = accountDraft.enabled ? composerText : snapshot.text;
    const sendingView = viewEpoch.current;
    if (snapshot.recoveryError) { setError(snapshot.recoveryError); return; }
    if (!snapshot.pending && !text.trim() && !snapshot.attachments.length) return;
    if (thread?.id === id && !snapshot.pending && !snapshot.artifactHandoff && !snapshot.attachments.length && !snapshot.workspaceFiles?.length) {
      const intent = friendDraftSendIntent(thread, text, snapshot.replyTo);
      if (intent) {
        const friends = getFriendsSnapshot();
        const scope = friends.error ? undefined : friendDraftScope(friends.state);
        if (!scope) { setError("请连接好友账号后再发送这份草稿。"); return; }
        cancelNotificationRouting();
        setError("");
        setFriendDraft({ scope, threadId: id, text: intent.text, send: { ...intent, revision: snapshot.revision } });
        return;
      }
    }
    const task = id === "new" || !thread?.kind;
    const delivery = !snapshot.pending && accountDraft.enabled && text ? accountDraft.captureDelivery() : undefined;
    const retried = pending?.workingDirectoryRejected && workingProjectId !== undefined
      ? retryWorkingDirectory(pending, workingProjectId, key()) : undefined;
    const handoff = snapshot.artifactHandoff;
    const request: NonNullable<Draft["pending"]> = retried || pending || { body: task
      ? { text, clientId: key(), attachments: snapshot.attachments.map(({ name, text }) => ({ name, text })), mode: snapshot.mode ?? (thread?.runs.at(-1)?.requestedMode || thread?.runs.at(-1)?.mode) ?? "local", connectionId: (snapshot.connectionId ?? thread?.runs.at(-1)?.connectionId) || undefined, memoryIds: data?.memories.map(m => m.id) || [] }
      : { text, attachments: snapshot.attachments.map(attachment => attachment.media ? { mediaId: attachment.media.id } : attachment), replyTo: snapshot.replyTo, memoryIds: data?.memories.map(m => m.id) || [], clientId: key(),
        ...(!handoff && workingProjectId !== undefined && { workingProjectId }),
        ...(handoff ? { artifactHandoff: { artifactId: handoff.artifactId, revisionId: handoff.revisionId, agentId: handoff.agentId } } : {}),
        ...(workspaceContact && snapshot.workspaceFiles?.length ? { workspaceFiles: snapshot.workspaceFiles } : {}) }, revision: snapshot.revision,
      ...(id === "new" ? { create: true } : {}), ...(delivery?.receipt && { accountDraft: delivery.receipt }) };
    if (delivery?.receipt) {
      syncedSubmission.current = { clientId: request.body.clientId, delivery };
    }
    const isLocalText = Boolean(localPendingText(request));
    let clearedDraftGeneration: number | undefined;
    if (retried && !persistDraft(id, { ...snapshot, pending: retried }, true)) return;
    if (!snapshot.pending) {
      const queued = { ...snapshot, text: "", replyTo: undefined, attachments: [], workspaceFiles: undefined, artifactHandoff: undefined,
        pending: isLocalText ? { ...request, localTextPreview: true as const } : request };
      if (!persistDraft(id, queued, true)) return;
      if (accountDraft.enabled) {
        if (delivery) accountDraft.clearSent(delivery);
        else accountDraft.edit("");
        clearedDraftGeneration = accountDraft.captureDelivery().generation;
      }
      nearBottom.current = true;
    }
    sendingRef.current = true; setSendingScope({ threadId: id, clientId: request.body.clientId }); setError("");
    try {
      const result = await api<Thread>(request.create ? "/threads" : `/threads/${id}/messages`, request.body);
      const submitted = syncedSubmission.current;
      if (submitted && submitted.clientId === request.body.clientId) {
        accountDraft.clearSent(submitted.delivery);
        syncedSubmission.current = undefined;
      } else if (request.accountDraft) {
        accountDraft.clearSent({ receipt: request.accountDraft });
      }
      const current = currentId.current === id ? draftRef.current : savedDraft(id);
      const sentMedia = new Set((request.body.attachments as { mediaId?: string }[] | undefined)?.map(item => item.mediaId).filter(Boolean) || []);
      const remaining = current.revision === request.revision ? { ...emptyDraft(), mode: current.mode || (task ? request.body.mode as Draft["mode"] : undefined), connectionId: current.connectionId || (task ? request.body.connectionId as string : undefined) } : { ...current, attachments: current.attachments.filter(attachment => !attachment.media || !sentMedia.has(attachment.media.id)), pending: undefined };
      if (request.create) {
        const ownsView = currentId.current === id && viewEpoch.current === sendingView;
        const settled = settleCreatedDraft(current, request.revision, savedDraft(result.id), ownsView);
        persistDraft(id, settled.source);
        if (settled.target) persistDraft(result.id, { ...settled.target, mode: settled.target.mode || request.body.mode as Draft["mode"], connectionId: settled.target.connectionId ?? request.body.connectionId as string | undefined });
        if (ownsView) openThread(result.id);
      } else persistDraft(id, remaining);
      if (currentId.current === result.id) { setThread(result); write(`thread.${result.id}`, result); }
      refreshSafely();
    } catch (e) {
      const rejected = e instanceof RequestError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.code !== "idempotency_conflict";
      const directoryRejected = rejected && e instanceof RequestError &&
        ["working_directory_changed", "working_directory_unavailable"].includes(e.code);
      if (rejected) {
        if (syncedSubmission.current?.clientId === request.body.clientId) syncedSubmission.current = undefined;
        const current = currentId.current === id ? draftRef.current : savedDraft(id);
        if (directoryRejected) {
          const marked = rejectWorkingDirectory(current, request.body.clientId);
          if (marked !== current) persistDraft(id, marked);
        } else if (current.revision === request.revision && currentId.current === id && viewEpoch.current === sendingView && (!accountDraft.enabled || clearedDraftGeneration === accountDraft.captureDelivery().generation)) {
          if (accountDraft.enabled) accountDraft.edit(typeof request.body.text === "string" ? request.body.text : "");
          persistDraft(id, { ...snapshot, text: accountDraft.enabled ? "" : snapshot.text || String(request.body.text ?? ""), pending: undefined });
        }
      }
      if (currentId.current === id && viewEpoch.current === sendingView) {
        if (currentLocalChat.current === id && directoryRejected) workingDirectory.reload();
        setError(errorText(e));
      }
    }
    finally { sendingRef.current = false; setSendingScope(undefined); }
  };
  const react = async (message: Message, emoji: string, active: boolean) => {
    if (!thread) return;
    const id = thread.id, signature = `${id}:${message.id}:${emoji}:${active}`;
    const clientId = actionRequests.current.get(signature) || key(); actionRequests.current.set(signature, clientId);
    setBusy(message.id); setError("");
    try { await api<Thread>(`/threads/${id}/reactions`, { messageId: message.id, emoji, active, clientId }); actionRequests.current.delete(signature); await refresh(); }
    catch (error) { setError(errorText(error)); } finally { setBusy(""); }
  };
  const mutateRun = async (run: Run, action: string) => {
    if (action === "connection") { setPreferences(true); return; }
    if (action === "details") { setDetails(true); return; }
    if (!thread) return;
    const id = thread.id; setBusy(run.id); setError("");
    const signature = `${id}:${run.id}:${action}:${run.status}`;
    const clientId = actionRequests.current.get(signature) || key(); actionRequests.current.set(signature, clientId);
    try {
      await api<Thread>(`/threads/${id}/${action}`, { clientId, runId: run.id });
      if (actionRequests.current.get(signature) === clientId) actionRequests.current.delete(signature);
      await refresh();
    }
    catch (e) { setError(errorText(e)); } finally { setBusy(""); }
  };
  const decide = async (decision: Approval | Thread["decisions"][number], choice: string, onResolved?: (message: string) => void) => {
    const signature = `${decision.id}:${decision.version}:${choice}`, clientId = actionRequests.current.get(signature) || key();
    actionRequests.current.set(signature, clientId); setBusy(decision.id); setError("");
    const command = decision.kind !== "provider_approval" && choice === "revoke" ? { action: "revoke" }
      : decision.kind !== "provider_approval" && choice === "approve_conversation" ? { choice: "approve", grantDuration: "conversation_exact" } : { choice };
    try {
      await api(`/decisions/${decision.id}`, { ...command, version: decision.version, clientId });
    }
    catch (e) { setError(errorText(e)); refreshSafely(); setBusy(""); return; }
    onResolved?.(choice === "revoke" ? "已撤销复用授权" : choice === "reject" ? "已拒绝操作" : "已记录决定");
    try { await refresh(); }
    catch (e) { setError(`决定已保存，刷新失败。 ${errorText(e)}`); refreshSafely(); }
    finally { setBusy(""); }
  };
  const originalAction = (decision: Thread["decisions"][number]) => {
    const instanceId = decision.providerConnectionId ? serviceOpeners[decision.providerConnectionId] : undefined;
    return instanceId && desktop?.nativeIntegration ? () => {
      void desktop.nativeIntegration!({ kind: "open", instanceId }).catch(e => setError(errorText(e)));
    } : undefined;
  };
  const addFiles = async (files: FileList | File[] | null) => {
    const id = currentId.current;
    if (!files?.length || !id || attachmentUploads.current.has(id)) return;
    const selectedFiles = Array.from(files);
    attachmentUploads.current.add(id);
    setUploadingAttachments([...attachmentUploads.current]);
    const added: Attachment[] = [];
    const uploads: string[] = [];
    try {
      setError("");
      if (draftRef.current.attachments.length + selectedFiles.length > 5) throw new Error("每条消息最多附 5 份文件");
      const textFile = /\.(txt|md|markdown|csv|json|log|ya?ml|js|ts|tsx|jsx|py|html|css|xml)$/i;
      if (selectedFiles.some(file => file.size > matrixMediaLimit)) {
        throw new Error(mediaEnabled ? "每个附件最多 20 MiB" : remoteProjectMaterials ? "每份文本资料最多 8 KiB" : "请选择 500 KB 以内的文本资料");
      }
      if (!mediaEnabled && !remoteProjectMaterials && selectedFiles.some(file => file.size > 500000 || !textFile.test(file.name))) {
        throw new Error("请选择 500 KB 以内的文本资料");
      }
      const textFileLimit = remoteProjectMaterials ? remoteTextFileLimit : 500000;
      for (const file of selectedFiles) {
        const textCandidate = textFile.test(file.name) || (remoteProjectMaterials && (!mediaEnabled || file.type.startsWith("text/")));
        if (remoteProjectMaterials && !mediaEnabled && file.size > textFileLimit) throw new Error("每份文本资料最多 8 KiB");
        if (textCandidate && file.size <= textFileLimit) {
          const strictText = mediaEnabled || remoteProjectMaterials;
          const text = strictText
            ? await file.arrayBuffer().then(bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes)).catch(() => "")
            : await file.text();
          if ((text.trim() && !text.includes("\0")) || !strictText) {
            added.push({ name: file.name, text, size: file.size });
            continue;
          }
          if (!mediaEnabled) throw new Error("请选择非空的 UTF-8 文本文件");
        }
        const uploadId = crypto.randomUUID();
        const path = `/threads/${id}/attachments`;
        const request = { uploadId, name: file.name, mime: file.type, data: await attachmentData(file) };
        uploads.push(`${path}/${uploadId}`);
        const attachment = await api<Attachment>(path, request).catch(error => {
          if (error instanceof RequestError && error.status < 500 && error.status !== 408) throw error;
          return api<Attachment>(path, request);
        });
        added.push(attachment);
      }
      const current = currentId.current === id ? draftRef.current : savedDraft(id);
      const attachments = [...current.attachments, ...added];
      const total = (binary: boolean) => attachments.filter(item => Boolean(item.media) === binary)
        .reduce((bytes, item) => bytes + (item.size ?? new TextEncoder().encode(item.text).length), 0);
      if (remoteProjectMaterials) {
        const sources = attachments.filter(item => !item.media).map(({ name, text }) => ({ name: name.trim(), text }));
        const encoder = new TextEncoder();
        const sizes = sources.map(({ text }) => encoder.encode(text).length);
        if (sizes.some(size => size > remoteTextFileLimit)) throw new Error("每份文本资料最多 8 KiB");
        if (sizes.reduce((sum, size) => sum + size, 0) > remoteTextMessageLimit) throw new Error("每条消息的文本资料合计最多 16 KiB");
        if (encoder.encode(JSON.stringify(sources)).length > remoteTextPayloadLimit) throw new Error("文本资料转换后超过 24 KiB，请缩小资料范围");
      } else if (total(false) > 1000000) throw new Error("文本资料合计最多 1 MB");
      if (total(true) > matrixMediaLimit) throw new Error("二进制附件合计最多 20 MiB");
      persistDraft(id, { ...current, attachments, revision: current.revision + 1 });
    } catch (error) {
      await Promise.allSettled(uploads.map(path => api(path, undefined, "DELETE")));
      if (currentId.current === id) setError(errorText(error));
    } finally {
      attachmentUploads.current.delete(id);
      setUploadingAttachments([...attachmentUploads.current]);
    }
  };
  const removeAttachment = (index: number) => {
    const attachment = draftRef.current.attachments[index];
    if (!attachment) return;
    const pending = draftRef.current.pending;
    editDraft({ attachments: draftRef.current.attachments.filter((_, item) => item !== index) });
    input.current?.focus();
    if (attachment.media && !pending) void api(attachmentPath(attachment.media), undefined, "DELETE").catch(() => {});
  };
  const switchScreen = useCallback((value: Screen) => { setAgentActivity(undefined); cancelNotificationRouting(); clearApprovalSelection(); setApprovalMode("pending"); setScreen(value); setMatrixRoomId(null); setMatrixAgent(undefined); setFriendsChat(undefined); setMatrixProfileTrigger(null); setApprovalAgentId(null); setSearch(""); setFilter("all"); setMobileDetail(false); setListHidden(false); setError(""); }, [cancelNotificationRouting, clearApprovalSelection]);

  const openAgentActivity = (conversationId?: string) => {
    if (!matrixAccount) return;
    if (screen === "chats") cancelNotificationRouting();
    else switchScreen("chats");
    setAgentActivity({ mxid: matrixAccount.mxid, deviceId: matrixAccount.deviceId, conversationId });
    setMobileDetail(true);
  };
  const closeAgentActivity = () => {
    setAgentActivity(undefined);
    setMobileDetail(false);
  };

  const activePage = screen === "chats" && agentActivityOpen ? "agent-activity" : screen;
  const switchRailScreen = (value: Screen) => {
    if (value === "chats" && activePage === "agent-activity") {
      closeAgentActivity();
      setListHidden(false);
    } else {
      switchScreen(value);
      if (value === "discover") requestAnimationFrame(() => discoveryInput.current?.focus({ preventScroll: true }));
    }
  };
  const labelFocusRequest = labels?.focusRequest;
  useEffect(() => {
    if (!labelFocusRequest) return;
    switchScreen("contacts");
    setContactSelection(null);
    setProfileId(null);
    setGroupEditor(null);
    setMeOpen(false);
    setFriendsOpen(false);
    setFriendsChat(undefined);
    setFriendsContact(undefined);
  }, [labelFocusRequest, switchScreen]);
  useEffect(() => desktop?.onChanged(event => {
    if (event?.openAgentCardApprovals) switchScreen("approvals");
  }), [desktop, switchScreen]);
  const refreshContacts = async () => { try { await api("/integrations/refresh", {}); await refresh(); } catch (e) { setError(errorText(e)); } };
  const startNotes = () => { setNewChat(false); openThread("new"); requestAnimationFrame(() => input.current?.focus()); };
  const reconnect = async () => {
    setBusy("reconnect");
    setError("");
    try {
      if (desktop) {
        try {
          await api("/health");
        } catch (error) {
          if (workspaceConnectionFailed(error)) await desktop.restart();
        }
      }
      await refresh(false);
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(""); }
  };
  const chatTitle = (chat: ThreadSummary) => chat.kind === "direct" ? contacts.find(c => c.id !== "self" && chat.memberIds?.includes(c.id))?.name || chat.title : chat.title;
  const runningAgents = thread?.runs.filter(run => run.status === "running" || run.status === "verifying").length ?? 0;
  const hasQueuedAgents = thread?.runs.some(run => run.status === "queued");
  const directPresence = directContact ? contactStatus(directContact) : undefined;
  const latestDirectRun = thread?.runs.at(-1);
  const directReplySaved = latestDirectRun?.status === "completed" &&
    thread?.messages.some(message => message.role === "assistant" && message.runId === latestDirectRun.id);
  const continuedContext = latestDirectRun?.contextDispatch?.mode === "delta" && latestDirectRun.contextDispatch.receiptState === "completed";
  const directStatus = directPresence && !runningAgents && !hasQueuedAgents && directReplySaved &&
    (directPresence.kind === "working" || directPresence.kind === "configured")
    ? continuedContext ? "已回复 · 沿用本会话上下文" : "本会话已回复"
    : contactPresenceBadge(directContact?.presence?.state)?.label;
  const headerStatus = directStatus ?? (
    thread?.kind === "group" ? (runningAgents ? `${runningAgents} 位伙伴正在参与` : hasQueuedAgents ? "消息已保存" : "") :
    runningAgents ? "正在处理" : hasQueuedAgents ? "等待处理" : "");
  const matches = (value: string) => value.toLowerCase().includes(search.toLowerCase());
  const guideContactId = data?.workspace?.guideContactId ?? data?.workspace?.guide?.contactId;
  const guideName = contacts.find(contact => contact.id === guideContactId)?.name ?? GUIDE_NAME;
  const addressBook = savedContacts(contacts, guideContactId).sort(compareDirectoryContacts);
  const quickAgents = addressBook.filter(isPriorityAgent).slice(0, 3);
  const ownMatrixAgents = addressBook.filter(contact => {
    const runtime = contact.binding?.type === "local" ? contact.binding.localAgentId : undefined;
    return contact.kind === "agent" && !contact.systemRole && contact.availability === "ready" &&
      runtime && ["codex", "claude", "pi"].includes(runtime) &&
      contact.profile?.agentId === runtime && (contact.profile.runtime?.protocol ?? "cli") === "cli" &&
      contact.execution?.agentId === runtime && (contact.execution.runtime?.protocol ?? "cli") === "cli";
  });
  const matrixCardAgents = addressBook.filter(contact => contact.kind === "agent" && !contact.systemRole &&
    !contact.externalGuest && !contact.groupLegacy && contact.federatedVisibility !== "private");
  const shareableFriendAgents = addressBook.filter(contact => {
    if (contact.kind !== "agent" || contact.systemRole || contact.availability !== "ready") return false;
    const binding = contact.binding;
    if (binding?.type === "local") return true;
    if (binding?.type !== "connection") return false;
    const connection = data?.connections.find(item => item.id === binding.connectionId);
    return Boolean(connection && !connection.node && !connection.nativeService &&
      (connection.type === "a2a" || connection.type === "mcp" && contact.chatBackend));
  });
  const shareAgent = (id: string) => {
    setProfileId(null);
    setFriendShare(null);
    setShareAgentId(id);
    setFriendsOpen(true);
  };
  const labelNames = new Map(labels?.snapshot.labels.map(label => [label.id, label.name]));
  const targetLabels = (target?: string) => target && labels?.snapshot.assignments[target]?.map(id => labelNames.get(id)).join(" ") || "";
  const withinLabels = (target?: string, synced?: string[]) => !labels || labels.matches(target, synced);
  const directory = directoryContacts(contacts, guideContactId);
  const people = directory.filter(c => {
    const target = contactLabelTarget(c.id);
    return c.id !== "self" && withinLabels(target) && matches(`${c.name} ${c.sourceName || ""} ${c.handle} ${c.description} ${targetLabels(target)}`) &&
      (filter === "all" || (filter === "agent" ? c.kind === "agent" : c.kind === "human"));
  }).sort(compareDirectoryContacts);
  const agentNameCounts = new Map<string, number>();
  for (const c of directory) {
    if (c.kind === "agent") agentNameCounts.set(c.name, (agentNameCounts.get(c.name) || 0) + 1);
  }
  const available = people.filter(c => c.kind === "agent" && agentDirectoryGroup(c) === "ready");
  const humanContacts = people.filter(c => c.kind === "human");
  const inactive = people.filter(c => c.kind === "agent" && agentDirectoryGroup(c) === "offline");
  const setup = people.filter(c => c.kind === "agent" && agentDirectoryGroup(c) === "setup");
  const contactRow = (person: Contact) => <ContactDirectoryRow key={person.id} contact={person} distinguish={(agentNameCounts.get(person.name) || 0) > 1}
    selected={contactId === person.id} onOpen={() => { setContactId(person.id); setMobileDetail(true); }} onChat={() => void startChat(person)} />;
  const showGroupedResults = Boolean(search.trim()) || hasLabelFilter || available.length === 0;
  const agentGroup = (id: "offline" | "setup", title: string, items: Contact[]) =>
    <AgentDirectoryDisclosure title={title} count={items.length} testId={`im-agent-group-${id}`}
      open={showGroupedResults || items.some(contact => contact.id === contactId)}>
      {items.map(contactRow)}
    </AgentDirectoryDisclosure>;
  const allMatrixRooms = matrix.snapshot?.rooms ?? [];
  const matrixSearch = (room: MatrixRoomSummary) => `${room.title} ${room.peerMxid || ""}`;
  const matrixConversations: ConversationEntry[] = matrixAccount && screen === "chats" ? [
    ...allMatrixRooms.filter(room => room.encrypted && room.membership === "join" &&
      (room.kind !== "contact" || (room.accepted && !room.primaryContactRoomId))).map((room): ConversationEntry => ({
        id: JSON.stringify(["matrix", matrixAccount.mxid, room.id]), testId: "matrix-room-row",
        title: matrixRoomName(room), searchTerms: `${matrixSearch(room)} ${room.lastMessage || ""}`,
        kind: room.kind === "group" ? "group" : "human", contact: room.kind === "group" ? undefined : matrixPeer(room),
        updatedAt: room.updatedAt, preview: room.lastMessage, fallback: room.kind === "group" ? "Matrix 群聊" : "开始这段聊天",
        encrypted: room.kind === "group",
        selected: matrixRoomId === room.id, onOpen: () => openMatrixRoom(room.id),
      })),
    ...matrix.agentConversations.map((row): ConversationEntry => {
      const room = allMatrixRooms.find(item => item.id === (row.groupRoomId ?? row.roomId));
      const peer = room ? matrixRoomName(room) : row.groupRoomId ? "群 Agent" : "好友的 Agent";
      return {
        id: JSON.stringify(["matrix-agent", matrixAccount.mxid, row.roomId, row.targetKey, row.groupRoomId]),
        testId: "matrix-agent-chat-row", title: row.name, searchTerms: peer, kind: "agent", updatedAt: row.updatedAt,
        contact: { id: row.publicationId, kind: "agent", name: row.name, color: row.avatar?.palette ?? "teal", avatar: row.avatar },
        fallback: peer, selected: matrixAgent?.roomId === row.roomId && matrixAgent.targetKey === row.targetKey && matrixAgent.groupRoomId === row.groupRoomId,
        onOpen: () => openMatrixAgent(row),
      };
    }),
  ] : [];
  const friendsActorCode = friendsState?.profile?.code;
  const draftScope = friendsError ? undefined : friendDraftScope(friendsState);
  const showFriendDraft = Boolean(friendDraft && friendDraft.scope === draftScope &&
    friendDraft.threadId === thread?.id && friendDraft.threadId === selected && screen === "chats" &&
    !friendsOpen && !friendsChat && !matrixRoomId && !matrixAgent && !preferences && !meOpen && !newChat && !localPicker);
  const closeFriendDraft = useCallback(() => setFriendDraft(undefined), []);
  useEffect(() => {
    if (friendDraft && !showFriendDraft) closeFriendDraft();
  }, [closeFriendDraft, friendDraft, showFriendDraft]);
  const matrixContacts = allMatrixRooms.filter(isEstablishedMatrixContact);
  const matrixContactScope = matrixAccount ? JSON.stringify([matrixAccount.mxid, matrixAccount.deviceId]) : undefined;
  useMatrixContactLabelNames(matrixContactScope, matrixContacts);
  useEffect(() => { setShowArchivedContacts(false); }, [matrixContactScope, friendsActorCode]);
  const matrixCardContacts = matrixContacts.filter(room => !room.contactRemovalPending).flatMap(room => {
    const card = readMatrixContactCard({ name: matrixCardText(matrixRoomName(room, false), 80), mxid: room.peerMxid });
    return card ? [{ ...card, alias: room.alias }] : [];
  });
  const acceptedFriends = new Map((friendsState?.relationships ?? [])
    .filter(item => item.state === "accepted").map(item => [item.person.code, item]));
  const officialFriends = new Map([...acceptedFriends].map(([code, item]) => [code, item.person]));
  for (const item of friendsState?.socialContacts || []) {
    if (item.canMessage) officialFriends.set(item.person.code, item.person);
  }
  const friendPreferences = new Map(friendsState?.contactPreferences?.map(value => [value.code, value]));
  const activeFriend = friendsChat && friendsChat.actorCode === friendsActorCode && friendsChat.origin === friendsState?.origin
    ? officialFriends.get(friendsChat.code) : undefined;
  useEffect(() => {
    if (friendsChat && !activeFriend) {
      pendingReadOpen.current = undefined;
      setFriendsChat(undefined);
      setMobileDetail(false);
    }
  }, [friendsChat, activeFriend]);

  const openFriendChat = (person: { code: string }, ready?: () => void) => {
    if (!friendsActorCode || !officialFriends.has(person.code)) return;
    const key = `direct/${person.code}`;
    // The list supplies its own captured version. Contact entry points need the same explicit open.
    pendingReadOpen.current = { key, ready: ready ?? (activeFriend?.code !== person.code ? conversationReading.prepareOpen(key) : undefined) };
    cancelNotificationRouting();
    viewEpoch.current += 1;
    setAgentActivity(undefined);
    setMatrixRoomId(null);
    setMatrixAgent(undefined);
    setMatrixProfileTrigger(null);
    setFriendsOpen(false);
    setFriendsContact(undefined);
    setFriendsGroup(undefined);
    setFriendsLookupCode(undefined);
    setFriendShare(null);
    setShareAgentId(undefined);
    setError("");
    setFriendsChat({ actorCode: friendsActorCode, origin: friendsState?.origin, code: person.code });
    setScreen("chats");
    setMobileDetail(true);
    if (screen !== "chats" || filter === "agent") { setSearch(""); setFilter("all"); }
  };

  for (const person of officialFriends.values()) {
    const preferences = friendPreferences.get(person.code);
    if (preferences?.hidden || person.code === friendsActorCode) continue;
    const card = readMatrixContactCard({ name: matrixCardText(person.name, 80), friendCode: person.code });
    if (card) matrixCardContacts.push({ ...card, alias: preferences?.alias });
  }
  const directInbox = friendsState?.friendInbox?.direct ?? (friendsState?.socialContacts ?? []).flatMap(contact =>
    contact.canMessage && contact.lastMessageAt ? [{ code: contact.person.code, lastMessageAt: contact.lastMessageAt, unread: false }] : []);
  const indexedDirect = new Map(directInbox.map(item => [item.code, item]));
  for (const code of officialFriends.keys()) {
    const preference = conversationOrganization.preferences?.get(`direct/${code}`);
    const acceptedAt = Date.parse(acceptedFriends.get(code)?.updatedAt ?? "");
    if (!indexedDirect.has(code) && ((Number.isFinite(acceptedAt) && !friendPreferences.get(code)?.hidden) ||
        preference?.pinned || preference?.archived || preference?.muted || conversationReading.read(`direct/${code}`)?.manualUnread)) {
      indexedDirect.set(code, { code, lastMessageAt: 0, unread: false });
    }
  }
  const socialConversations: ConversationEntry[] = friendsActorCode && screen === "chats" ? [...indexedDirect.values()].flatMap(({ code, lastMessageAt, unread }) => {
    const person = officialFriends.get(code);
    if (!person) return [];
    const title = friendPreferences.get(code)?.alias || person.name;
    const acceptedAt = Date.parse(acceptedFriends.get(code)?.updatedAt ?? "");
    const showWelcome = Number.isFinite(acceptedAt) && lastMessageAt < acceptedAt;
    return [{ id: JSON.stringify(["friends-social", friendsActorCode, code]), testId: `friends-social-chat-${code}`,
      preferenceKey: `direct/${code}`,
      title, searchTerms: `${person.name} ${code}`, kind: "human", updatedAt: showWelcome ? acceptedAt : lastMessageAt, unread,
      contact: friendPersonPortrait(code, title),
      fallback: showWelcome ? "已成为好友" : "私信",
      selected: activeFriend?.code === code,
      onOpen: ready => openFriendChat(person, ready),
    }];
  }) : [];
  const receivedConversations: ConversationEntry[] = desktop && friendsActorCode && screen === "chats" ? receivedIndex.chats.map(item => ({
    id: JSON.stringify(["received-agent", friendsActorCode, item.conversationId]), testId: `im-received-chat-${item.conversationId}`,
    preferenceKey: `shared/${item.conversationId}`, title: item.agent.name, searchTerms: item.owner.name, kind: "agent",
    contact: sharedAgentPortrait(item.agent), fallback: item.owner.name, updatedAt: item.conversationUpdatedAt ?? item.createdAt, selected: false,
    readSequence: item.readSequence, unread: (conversationReading.unreadCount(`shared/${item.conversationId}`, item.readSequence, item.readBaseline) ?? 0) > 0,
    onOpen: () => {
      cancelNotificationRouting();
      const current = conversationReading.read(`shared/${item.conversationId}`);
      void desktop.openReceivedAgentCard?.({ actorCode: friendsActorCode, conversationId: item.conversationId, url: item.url,
        ...(current?.manualUnread && { openReadVersion: current.version }) })
        .catch(error => setError(error instanceof Error ? error.message : "暂时无法打开这段会话。"));
    },
  })) : [];
  const openOwnedWorkspace = (chat?: OwnedWorkspaceTarget) => {
    if (!ownedWorkspaceAccount) return;
    cancelNotificationRouting();
    setOwnedWorkspace({ account: ownedWorkspaceAccount, chat });
  };
  const ownedConversations: ConversationEntry[] = ownedWorkspaceAccount && screen === "chats" ? ownedThreadIndex.threads
    .filter(item => item.sourceId !== friendsState?.localOwnedWorkspaceId)
    .map(item => ({
      id: JSON.stringify(["owned-workspace", ownedWorkspaceAccount, item.sourceId, item.id]),
      testId: `im-owned-chat-${item.sourceId}-${item.id}`, preferenceKey: `workspace/${item.sourceId}/${item.id}`,
      title: item.title, searchTerms: item.sourceName, kind: "agent", updatedAt: item.updatedAt,
      fallback: item.online ? item.sourceName : `${item.sourceName} · 离线`,
      readSequence: item.readSequence, unreadCount: conversationReading.unreadCount(`workspace/${item.sourceId}/${item.id}`, item.readSequence, item.readBaseline),
      selected: ownedWorkspace?.chat?.sourceId === item.sourceId && ownedWorkspace?.chat?.threadId === item.id,
      onOpen: ready => {
        pendingReadOpen.current = { key: `workspace/${item.sourceId}/${item.id}`, ready };
        openOwnedWorkspace({ sourceId: item.sourceId, sourceName: item.sourceName, agentId: item.agentId, threadId: item.id });
      },
    })) : [];
  const friendsGroups: ConversationEntry[] = friendsActorCode && screen === "chats" ? (friendsState?.rooms ?? []).flatMap(room => {
    if (room.membership !== "joined") return [];
    return [{ id: JSON.stringify(["friends-group", friendsActorCode, room.id]), testId: `im-friends-group-${room.id}`,
      preferenceKey: `group/${room.id}`, title: room.title, kind: "group", updatedAt: 0, fallback: "好友群",
      unread: friendsState?.friendInbox?.groupUnread.includes(room.id),
      members: room.avatarMembers?.map(code => friendPersonPortrait(code)),
      selected: Boolean(friendsOpen && friendsGroup?.actorCode === friendsActorCode && friendsGroup.id === room.id),
      onOpen: ready => {
        pendingReadOpen.current = { key: `group/${room.id}`, ready };
        setAgentActivity(undefined);
        cancelNotificationRouting();
        setFriendsContact(undefined);
        setFriendsChat(undefined);
        setFriendsGroup({ actorCode: friendsActorCode, id: room.id });
        setFriendsOpen(true);
      },
    }];
  }) : [];
  const browsedGroup = friendsGroup?.actorCode === friendsActorCode ? friendsGroup?.id : undefined;
  const friendLabelsSet = friendsState?.contactLabelsSet ? new Set(friendsState.contactLabelsSet) : undefined;
  const matchedFriends = filter !== "agent" && friendsActorCode && friendsState?.auth?.signedIn
    ? [...officialFriends.values()].flatMap(friend => {
        const preferences = friendPreferences.get(friend.code);
        if (preferences?.hidden) return [];
        const labelsSet = hasSyncedContactLabels(preferences, friendLabelsSet?.has(friend.code));
        const target = labelsSet ? undefined : friendLabelTarget(friendsState.origin, friendsActorCode, friend.code);
        const name = preferences?.alias || friend.name;
        return withinLabels(target, preferences?.labels) &&
          matches(`${name} ${friend.name} ${friend.code} ${targetLabels(target)} ${preferences?.labels.join(" ") ?? ""}`)
          ? [{ ...friend, name }] : [];
      }).sort((a, b) => Number(Boolean(friendPreferences.get(b.code)?.favorite)) -
        Number(Boolean(friendPreferences.get(a.code)?.favorite)) || a.name.localeCompare(b.name, "zh-CN")) : [];
  const taggedMatrixAgents = new Map<string, (typeof matrix.agentConversations)[number]>();
  if (screen === "contacts" && (hasLabelFilter || search.trim()) && filter !== "human" && matrixAccount) {
    for (const agent of matrix.agentConversations) {
      const target = matrixAgentLabelTarget(matrixAccount.mxid, agent.roomId, agent.targetKey);
      if (!target || !labels?.snapshot.assignments[target]?.length ||
          !withinLabels(target) || !matches(`${agent.name} ${targetLabels(target)}`)) continue;
      const current = taggedMatrixAgents.get(target);
      if (!current || current.updatedAt < agent.updatedAt) taggedMatrixAgents.set(target, agent);
    }
  }
  const initialGroupMembers = screen === "chats" && thread?.kind === "direct" ? thread.memberIds?.filter(id => id !== "self") : [];
  const activeGroup = groupEditor && groupEditor !== "new" ? groupEditor : undefined;
  const groupMemberIds = new Set(activeGroup
    ? (thread?.id === activeGroup.id ? thread.memberIds : activeGroup.memberIds)
    : initialGroupMembers);
  const groupContacts = groupEditor ? [...addressBook, ...contacts.filter(contact =>
    (groupMemberIds.has(contact.id) || (activeGroup && contact.externalGuest)) &&
    !addressBook.some(person => person.id === contact.id)
  )] : [];
  const inviteFriends: GroupInviteFriend[] = [];
  if (groupEditor && groupEditor !== "new") {
    if (friendsState?.profile) {
      const account = friendsState.profile.code;
      for (const relationship of friendsState.relationships) {
        if (relationship.state === "accepted") inviteFriends.push({ kind: "friend", id: relationship.person.code, name: relationship.person.name, account });
      }
    }
    if (matrix.snapshot?.account) {
      const account = matrix.snapshot.account.mxid;
      for (const room of matrixContacts) {
        inviteFriends.push({ kind: "matrix", id: room.peerMxid, name: matrixRoomName(room, false), account, roomId: room.id });
      }
    }
    inviteFriends.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
  }
  const sendGroupFriendInvite = async (friend: GroupInviteFriend, text: string, clientId: string) => {
    const current = inviteFriends.find(item => item.id === friend.id && item.kind === friend.kind && item.account === friend.account &&
      (friend.kind === "friend" || item.kind === "matrix" && item.roomId === friend.roomId));
    if (!current) throw new Error("好友关系或账号已变化，请重新选择。");
    if (current.kind === "matrix") {
      await matrix.act({ action: "send", roomId: current.roomId, text, transactionId: clientId, expectedAccount: current.account });
    } else {
      await api("/friends", { action: "send", code: current.id, text, clientId, expectedProfileCode: current.account });
    }
  };
  const matchingMatrixContacts = filter !== "agent" ? matrixContacts.filter(room => {
    const syncedLabels = room.contactPreferences?.labels;
    const target = syncedLabels === undefined ? matrixLabelTarget(matrixAccount?.mxid, room.peerMxid) : undefined;
    return withinLabels(target, syncedLabels) &&
      matches(`${matrixRoomName(room)} ${matrixSearch(room)} ${syncedLabels?.join(" ") ?? targetLabels(target)}`);
  }).sort((a, b) => Number(Boolean(b.contactPreferences?.pinned)) - Number(Boolean(a.contactPreferences?.pinned))) : [];
  const archivedContactCount = matchingMatrixContacts.filter(room => room.contactPreferences?.archived).length;
  const shownMatrixContacts = matchingMatrixContacts.filter(room => showArchivedContacts || !room.contactPreferences?.archived);
  const selectedMatrixContact = contactSelection?.kind === "matrix" ? matrixContacts.find(room => room.peerMxid === contactSelection.id) : undefined;
  const activeMatrixRoom = allMatrixRooms.find(room => room.id === matrixRoomId);
  const matrixAgentChannel = matrixAgent && allMatrixRooms.find(room => room.id === matrixAgent.roomId &&
    room.kind === "contact" && room.encrypted && room.membership === "join" && room.accepted && room.peerMembership !== "leave");
  const matrixAgentOwner = matrixAgentChannel?.peerMxid ? {
    name: matrixRoomName(matrixContacts.find(room => room.peerMxid === matrixAgentChannel.peerMxid) ?? matrixAgentChannel),
    mxid: matrixAgentChannel.peerMxid,
  } : undefined;
  const matrixContactIds = new Set(matrixContacts.map(room => room.peerMxid));
  const matrixProfile = screen === "chats" && matrixProfileTrigger && matrixProfileTrigger.roomId === activeMatrixRoom?.id ?
    matrixContacts.find(room => room.peerMxid === matrixProfileTrigger.peer) : undefined;
  const friendInvitationCount = (matrix.snapshot?.rooms.filter(isMatrixInvitation).length ?? 0) +
    (friendsState?.relationships.filter(item => item.state === "pending" && item.direction === "incoming").length ?? 0);
  const scopedInbox = approvalAgentId ? inbox.filter(item => item.agentId === approvalAgentId) : inbox;
  const approvalView = JSON.stringify([screen, friendsState?.profile?.code, matrix.snapshot?.account?.mxid]);
  const currentApprovalView = useRef(approvalView);
  currentApprovalView.current = approvalView;
  const scopedPending = approvalAgentId ? actionableApprovals.filter(item => item.agentId === approvalAgentId).length : pendingCount;
  const shownApprovals = filterApprovalInbox(scopedInbox, approvalMode, filter, search);
  const outgoingRequestsActor = approvalMode === "outgoing" && friendsState?.cardSentRequests ? friendsActorCode : undefined;
  const receiptItem = approvalNotice && scopedInbox.find(item => item.key === approvalNotice.key);
  const selectedInboxItem = shownApprovals.find(item => item.key === approvalKey) ??
    (receiptItem && receiptItem.key === approvalKey ? receiptItem : shownApprovals[0]);
  const selectedVisitor = selectedInboxItem?.kind === "visitor" ? selectedInboxItem.item : undefined;
  const selectedRelationship = selectedInboxItem?.kind === "relationship" ? selectedInboxItem.item : undefined;
  const selectedApproval = selectedInboxItem?.kind === "operation" ? selectedInboxItem.item : undefined;
  const selectedApprovalContact = selectedInboxItem?.kind === "operation" ? selectedInboxItem.contact : undefined;
  const shownApprovalEpoch = approvalEpoch.current;
  const approvalViewStillCurrent = () => mounted.current && shownApprovalEpoch === approvalEpoch.current && currentApprovalView.current === approvalView;
  const onApprovalResolved = (message: string) => {
    if (!selectedInboxItem || !approvalViewStillCurrent()) return;
    setApprovalKey(selectedInboxItem.key);
    setApprovalNotice({ message, key: selectedInboxItem.key });
  };
  const changeApprovalMode = (mode: ApprovalMode) => {
    if (mode === approvalMode) return;
    clearApprovalSelection();
    setApprovalMode(mode);
    setMobileDetail(false);
  };
  const backToApprovalList = () => {
    clearApprovalSelection();
    setMobileDetail(false);
  };
  const openApprovalHistory = () => {
    if (receiptItem?.mode !== "history") return;
    clearApprovalSelection();
    setApprovalMode("history");
    setApprovalKey(receiptItem.key);
    setFilter("all");
    setSearch("");
    setMobileDetail(true);
    requestAnimationFrame(() => document.getElementById("im-main")?.focus({ preventScroll: true }));
  };
  const selectedRelationshipRoomId = selectedRelationship?.source === "federated"
    ? selectedRelationship.request.groupRoomId ?? selectedRelationship.request.channelRoomId : undefined;
  const canOpenRelationshipRoom = selectedRelationshipRoomId && (selectedRelationship?.state !== "history" ||
    matrix.snapshot?.rooms.some(room => room.id === selectedRelationshipRoomId && room.membership === "join"));
  const externalConversationId = selectedRelationship?.source === "federated" && selectedRelationship.request.kind === "call"
    ? selectedRelationship.request.request.activityConversationId : undefined;
  const replyMessage = thread?.messages.find(m => m.id === draft.replyTo);
  const canDraftTormieNote = thread?.kind === "direct" && !thread.purpose && !thread.sharedAgent && directContact?.a2aCard?.noteActions;
  const draftTormieNote = (text: string) => {
    if (composerText || draft.pending || draft.attachments.length || draft.replyTo || draft.workspaceFiles?.length) {
      setError("请先处理当前草稿，再从这条消息起草笔记。");
      return;
    }
    editDraft({ text });
    setError("");
    input.current?.focus();
  };
  const mentionMatch = composerText.match(/(?:^|\s)@([a-z0-9_-]*)$/i);
  const mentionAtEnd = mentionMatch?.index !== undefined && mentionMatch.index + mentionMatch[0].length === composerText.length;
  const mentionKey = `${selected}:${composerText}`;
  const mentionable = thread?.kind === "group" ? contacts.filter(c => c.kind === "agent" && thread.memberIds?.includes(c.id)) : [];
  const mentionCandidates = manualMention === mentionKey ? mentionable.sort(compareDirectoryContacts) : mentionAtEnd && mentionCaretAtEnd && dismissedMention !== mentionKey
    ? mentionable.filter(c => c.handle.startsWith((mentionMatch[1] || "").toLowerCase())).sort(compareDirectoryContacts) : [];
  function dismissMentions() {
    setManualMention(undefined);
    setDismissedMention(mentionKey);
  }
  function openMentions() {
    if (mentionCandidates.length > 0) { dismissMentions(); return; }
    setManualMention(mentionKey);
    setMentionIndex(0);
    input.current?.focus();
    input.current?.setSelectionRange(composerText.length, composerText.length);
  }
  const activeMention = Math.min(mentionIndex, mentionCandidates.length - 1);
  const activeMentionContact = mentionCandidates[activeMention];
  useEffect(() => { setMentionIndex(0); }, [selected, mentionMatch?.[1], mentionCandidates.length]);
  function selectMention(person: Contact) {
    const mention = `@${person.handle} `;
    const separator = composerText && !/\s$/.test(composerText) ? " " : "";
    const text = mentionAtEnd ? composerText.replace(/@[a-z0-9_-]*$/i, mention) : composerText + separator + mention;
    setManualMention(undefined);
    if (text.length <= 30000) editDraft({ text });
    input.current?.focus();
  }
  const composerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (mentionCandidates.length && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setMentionIndex((activeMention + (event.key === "ArrowDown" ? 1 : -1) + mentionCandidates.length) % mentionCandidates.length); return; }
      if (event.key === "Enter") { event.preventDefault(); if (!event.repeat && activeMentionContact) selectMention(activeMentionContact); return; }
      if (event.key === "Escape") { event.preventDefault(); dismissMentions(); return; }
    }
    if (isComposerSendKey(event.nativeEvent)) { event.preventDefault(); if (!event.repeat) void send(); }
  };

  return <div className={`im-app ${desktop ? "im-native" : ""} ${screen === "discover" ? "im-discovery" : ""} ${mobileDetail ? "im-show-detail" : ""} ${listHidden ? "im-focused" : ""}`} data-testid="im-app">
    {desktop && <div className="im-window-drag" data-testid="im-window-drag" aria-hidden="true" />}
    <span className="workspace-mode-indicator" data-testid="workspace-mode" data-test-mode={desktop?.testMode || false} hidden={!desktop?.testMode} role="status">测试模式 · 独立资料</span>
    <a className="skip-link" data-testid="im-skip" href="#im-main">跳到聊天内容</a>

    <NavigationRail ownerContact={ownerContact} page={activePage} owner={data?.workspace?.displayName || ownerContact?.name || "我"}
      pending={pendingCount} unread={(data?.threads || []).reduce((sum, item) => sum +
        (conversationReading.unreadCount(item.conversationPreferenceKey, item.readSequence, item.readBaseline, item.unreadCount) ?? 0), 0)}
      friendsUnread={directInbox.some(item => item.unread) || Boolean(friendsState?.friendInbox?.groupUnread.length) ||
        Boolean(conversationReading.enabled && friendsState?.conversationReads?.some(item => item.manualUnread)) ||
        Boolean(data?.threads.some(item => localReading.marks.has(item.id))) ||
        [...receivedConversations, ...ownedConversations].some(item => item.unread || item.unreadCount)}
      onScreen={switchRailScreen} onAgentActivity={desktop && matrixAccount ? () => {
        if (activePage !== "agent-activity") openAgentActivity();
      } : undefined} onProfile={() => setMeOpen(true)} onSettings={() => setPreferences(true)} onRefresh={() => void refreshContacts()} updateControl={desktop && <DesktopUpdateControl desktop={desktop} canApply={() => {
      if (draftWarning) return false;
      if (!currentId.current || write(`draft.${currentId.current}`, draftRef.current)) return true;
      setDraftWarning(true);
      return false;
    }} />} />
    <aside className={`im-list-panel${screen === "contacts" ? " im-contact-list" : ""}`} id="im-list" data-testid="im-list-panel" aria-label={screen === "chats" ? "会话列表" : screen === "contacts" ? "联系人列表" : screen === "library" ? "资料列表" : "审批列表"}>
      {screen === "approvals" && <ApprovalModes mode={approvalMode} pending={scopedPending} onChange={changeApprovalMode} />}
      <ListToolbar screen={screen} search={search} filter={filter} attention={(data?.threads || []).filter(item => item.attentionKind).length} inputRef={searchInput}
        onSearch={value => { if (screen === "approvals") clearApprovalSelection(); setSearch(value); }}
        onFilter={value => { if (screen === "approvals") clearApprovalSelection(); setFilter(value); }} onNew={() => screen === "contacts" ? setLocalPicker("local") : setNewChat(true)} />
      {screen === "contacts" && <ContactLabelFilters />}
      {screen === "approvals" && approvalAgentId && <div className="im-approval-scope" data-testid="im-approval-agent-scope">
        <span>{approvalAgent?.name || "当前 Agent"}</span>
        <button className="im-text-button" type="button" data-testid="im-approval-clear-agent" onClick={() => { setApprovalAgentId(null); clearApprovalSelection(); setMobileDetail(false); }}>全部审批</button>
      </div>}
      <div className="im-list-scroll" key={screen} data-testid="im-list-scroll">
        {loading && !data && <p className="im-list-note"><Loader2 size={16} className="working" />正在打开…</p>}
        {screen === "library" && <ArtifactLibrary selected={materialId || artifactId} query={search} onOpen={openLibraryMaterial} onClearSearch={() => { setSearch(""); searchInput.current?.focus(); }} onCreate={() => setGroupEditor("new")} refreshKey={libraryRefreshKey} onResultsChange={setLibraryHasItems} />}
        {screen === "chats" && <ConversationList threads={(data?.threads || []).filter(item => search.trim() || !item.taskTeam?.finishedAt)} contacts={contacts} otherConversations={[...matrixConversations, ...socialConversations, ...friendsGroups, ...receivedConversations, ...ownedConversations]}
          search={search} filter={filter} selected={matrixRoomId || matrixAgent || activeFriend ? null : selected} loading={loading}
          onOpen={async id => {
            pendingReadOpen.current = undefined;
            return (await openThread(id))?.id === id && currentId.current === id;
          }} onNew={() => setNewChat(true)} organization={conversationOrganization}
          reading={conversationReading} localReading={localReading} detailOpen={mobileDetail || Boolean(friendsOpen) || Boolean(ownedWorkspace)}
          notifications={notificationPrefs && {
            modes: notificationPrefs.modes,
            setMode: (threadId, value) => changeNotificationSettings({ kind: "mode", threadId, value }),
          }} />}
        {screen === "chats" && receivedIndex.error && <p className="im-list-note" role="alert">{receivedIndex.error}</p>}
        {screen === "chats" && receivedIndex.hasMore && <button type="button" className="im-secondary im-chat-archive-toggle"
          data-testid="im-shared-conversations-more" onClick={receivedIndex.loadMore}>更多共享会话</button>}
        {screen === "chats" && ownedThreadIndex.error && <p className="im-list-note" role="alert">{ownedThreadIndex.error}</p>}
        {screen === "chats" && ownedThreadIndex.hasMore && <button type="button" className="im-secondary im-chat-archive-toggle"
          data-testid="im-owned-conversations-more" onClick={ownedThreadIndex.loadMore}>更多工作区会话</button>}
        {screen === "contacts" && available.map(contactRow)}
        {screen === "contacts" && !search && !hasLabelFilter && filter !== "agent" && <button className="im-chat-row" data-testid="im-friends-open" onClick={() => { cancelNotificationRouting(); setFriendsContact(undefined); setFriendsOpen(true); }}>
          <span className="im-avatar im-avatar-group" aria-hidden="true"><UserPlus size={21} /></span>
          <span className="im-row-copy"><strong>好友管理</strong>{friendInvitationCount > 0 && <small>{friendInvitationCount} 份待处理邀请</small>}</span>
          <ChevronRight size={16} className="im-muted" />
        </button>}
        {screen === "contacts" && [...taggedMatrixAgents.entries()].sort(([, a], [, b]) => a.name.localeCompare(b.name, "zh-CN")).map(([target, agent]) => <button type="button" className="im-chat-row" key={target}
          data-testid={`im-tagged-matrix-agent-${agent.targetKey}`} onClick={() => openMatrixAgent(agent)}>
          <Avatar contact={{ name: agent.name, kind: "agent", color: agent.avatar?.palette || "teal", avatar: agent.avatar }} />
          <span className="im-row-copy"><strong dir="auto">{agent.name}</strong><small>好友 Agent</small></span>
          <ChevronRight size={13} className="im-muted" aria-hidden="true" />
        </button>)}
        {screen === "contacts" && (matchingMatrixContacts.length > 0 || matchedFriends.length > 0) && <section className="matrix-directory-contacts" aria-label="好友">
          <h2>好友</h2>
          {shownMatrixContacts.map(room =>
            <MatrixRoomRow key={room.id} room={room} contactRow selected={selectedMatrixContact?.id === room.id}
              onOpen={() => { setContactSelection({ kind: "matrix", id: room.peerMxid }); setMobileDetail(true); }} />)}
          {friendsActorCode && matchedFriends.map(person => <button type="button" className="im-chat-row" key={person.code}
            data-testid={`im-tagged-friend-${person.code}`} onClick={() => {
              cancelNotificationRouting();
              setFriendsContact({ actorCode: friendsActorCode, person: officialFriends.get(person.code) ?? person });
              setFriendsOpen(true);
            }}>
            <Avatar contact={friendPersonPortrait(person.code, person.name)} />
            <span className="im-row-copy"><strong dir="auto">{person.name}</strong></span>
            <ChevronRight size={13} className="im-muted" aria-hidden="true" />
          </button>)}
          {archivedContactCount > 0 && <button type="button" className="im-secondary im-chat-archive-toggle"
            data-testid="im-archived-contacts-toggle" aria-expanded={showArchivedContacts}
            onClick={() => setShowArchivedContacts(value => !value)}>{showArchivedContacts ? "收起已归档联系人" : "显示已归档联系人"}</button>}
        </section>}
        {screen === "contacts" && humanContacts.map(contactRow)}
        {screen === "contacts" && agentGroup("offline", "暂不可用", inactive)}
        {screen === "contacts" && agentGroup("setup", "待配置", setup)}
        {screen === "approvals" && shownApprovals.map(item => <ApprovalInboxRow key={item.key} entry={item}
          selected={selectedInboxItem?.key === item.key} select={() => { clearApprovalSelection(); setApprovalKey(item.key); setMobileDetail(true); }} />)}
        {screen === "approvals" && outgoingRequestsActor &&
          <SentAgentRequests key={outgoingRequestsActor} actorCode={outgoingRequestsActor} revision={friendsState?.revision} />}
        {!loading && screen === "approvals" && !outgoingRequestsActor && shownApprovals.length === 0 &&
          <div className="im-list-empty" data-testid="im-approval-empty">{approvalEmptyText(approvalMode, filter !== "all" || Boolean(search.trim()))}</div>}
        {!loading && screen === "contacts" && people.length + matchingMatrixContacts.length + matchedFriends.length + taggedMatrixAgents.size === 0 &&
          <div className="im-list-empty"><span>{search || hasLabelFilter ? "没有找到匹配的内容" : "还没有这类联系人"}</span>
            {!search && !hasLabelFilter && <button onClick={() => setLocalPicker("local")}>添加联系人</button>}</div>}
      </div>
      {screen === "contacts" && ownedWorkspaceActor && <button type="button" className="im-onboarding-entry"
        data-testid="im-owned-workspaces-open" onClick={() => openOwnedWorkspace()}>
        <Monitor size={18} aria-hidden="true" /><span>我的工作区<small>使用其他 Mac 上的 Agent</small></span><ChevronRight size={16} aria-hidden="true" />
      </button>}
      {screen === "contacts" && <button className="im-onboarding-entry" data-testid="im-local-add-entry" onClick={() => setLocalPicker("local")}><Plus size={18} /><span>快速添加本机助手<small>选择常用 Agent，添加后开始聊天</small></span><ChevronRight size={16} /></button>}
      {screen === "contacts" && <div className="im-contact-tools">
        <button type="button" className="im-text-button" data-testid="im-discovery-entry" onClick={() => setDiscoveryOpen(true)}><Search size={13} aria-hidden="true" />发现本机助手</button>
        <button type="button" className="im-text-button" data-testid="im-onboarding-open" onClick={() => setOnboardingOpen(true)}><Bot size={13} aria-hidden="true" />建议角色</button>
      </div>}
      {(screen === "chats" || screen === "contacts") && <button className="im-onboarding-entry" data-testid="roomie-open" onClick={() => void openRoo()}><img className="roomie-entry-icon" src={guidePortrait} alt=""/><span>{guideName}<small>配置助手、整理项目与组织群聊</small></span><ChevronRight size={16}/></button>}
    </aside>
    <main className="im-main" id="im-main" data-testid="im-main" tabIndex={screen === "approvals" ? -1 : undefined}>
      {(!connected && !loading) && <div className="im-connection-warning" role="status" data-testid="im-connection-warning"><WifiOff size={16} aria-hidden="true" /><span>{desktop ? "本机工作区暂时无法连接，草稿和已加载的消息仍保留。" : "连接中断，草稿和已加载的消息仍保留。"}</span><button data-testid="im-reconnect" disabled={busy === "reconnect"} onClick={() => void reconnect()}>{busy === "reconnect" ? "正在恢复…" : "重新连接"}</button></div>}
      {error && <div className="im-error-banner" role="alert" data-testid="im-error">{error}<IconButton label="关闭提示" testId="im-dismiss-error" onClick={() => setError("")}><X size={16} /></IconButton></div>}
      {screen === "approvals" && approvalNotice && <div className="im-approval-receipt">
        <span role="status" data-testid="im-approval-receipt">{approvalNotice.message}</span>
        {approvalMode !== "history" && receiptItem?.mode === "history" && <button type="button" className="im-text-button" data-testid="im-approval-receipt-history" onClick={openApprovalHistory}>查看历史<ChevronRight size={15} /></button>}
        <IconButton label="关闭结果" onClick={() => setApprovalNotice(undefined)}><X size={16} /></IconButton>
      </div>}
      {screen === "discover" ? <Discovery contacts={contacts} threads={data?.threads || []} query={discoveryQuery}
        onQuery={setDiscoveryQuery} inputRef={discoveryInput} onOpenContact={openDiscoveredContact} onOpenConnection={openDiscoveredConnection}
        onRefresh={refresh} onSetupLocal={() => setLocalPicker("local")} onConnectionSettings={() => setPreferences(true)} />
        : screen === "chats" && currentAgentActivity && desktop && matrixAccount ? <OwnerAgentActivity
        key={JSON.stringify([matrixAccount.mxid, matrixAccount.deviceId, currentAgentActivity.conversationId])} bridge={desktop} account={matrixAccount}
        initialConversationId={currentAgentActivity.conversationId}
        friendNames={new Map(matrixContacts.map(room => [room.id, matrixRoomName(room)]))} toolbar={focusControl}
        onBack={closeAgentActivity} />
        : screen === "library" && materialId ? <LibraryMaterialView key={materialId} id={materialId} refreshKey={libraryRefreshKey} toolbar={focusControl} onBack={() => setMobileDetail(false)} onOpenSource={openMaterialSource} onReadReport={setReading} onOpenArtifact={openArtifact} onChanged={refreshLibrary} />
        : screen === "library" && artifactId ? <ArtifactWorkspace key={`${artifactId}:${artifactRevision || "delivered"}:${artifactOpenCount}`} artifactId={artifactId} initialRevisionId={artifactRevision || undefined} contacts={contacts} threads={data?.threads || []} toolbar={focusControl} onBack={() => setMobileDetail(false)} onOpenThread={openThread} onOpenSource={openMaterialSource} onDiscuss={draftArtifactDiscussion} onChanged={async () => { await refresh(); refreshLibrary(); }} /> : screen === "contacts" && selectedMatrixContact ? <>
        <header className="im-header im-contact-header"><IconButton label="返回联系人" testId="im-back" onClick={() => setMobileDetail(false)}><ArrowLeft size={19} /></IconButton>{focusControl}<strong>联系人</strong></header>
        <div className="im-contact-detail matrix-contact-pane" data-testid="im-contact-detail">
          <MatrixContactCard key={JSON.stringify([matrixContactScope, selectedMatrixContact.id])} room={selectedMatrixContact}
            account={matrixAccount?.mxid} deviceId={matrixAccount?.deviceId} act={matrix.act} bridge={desktop} onOpenAgent={openMatrixAgent} onImported={openImportedAgent}
            onChat={() => { openMatrixRoom(selectedMatrixContact.id); focusMatrixComposer(); }} onAgents={() => openMatrixRoom(selectedMatrixContact.id, "agents")} />
        </div>
      </> : screen === "contacts" && contact ? <>
        <header className="im-header im-contact-header"><IconButton label="返回联系人" testId="im-back" onClick={() => setMobileDetail(false)}><ArrowLeft size={19} /></IconButton>{focusControl}<strong>联系人信息</strong></header>
        <div className="im-contact-detail" key={contact.id} data-testid="im-contact-detail">
          <article className="im-contact-identity-card profile-card-surface" data-contact-kind={contact.kind}
            data-testid={contact.kind === "agent" ? "im-contact-business-card" : "im-contact-human-card"}>
            <header className="im-contact-card-head profile-card-header">
              <div className="im-contact-summary">
                <Avatar contact={contact} size="large" />
                <div className="im-contact-card-copy">
                  <h2>{contact.name}</h2>
                  <div className="im-contact-card-meta">
                    <AgentOriginTag origin={contact.agentOrigin} deviceName={contact.presence?.deviceName} />
                    {!(contact.kind === "agent" && contact.binding?.type === "connection" && contact.handle.startsWith("remote-")) && <span className="im-handle">@{contact.handle}</span>}
                  </div>
                  {description && <p>{description}</p>}
                  <ContactStatusDetails contact={contact} />
                  <ContactLabels target={contactLabelTarget(contact.id)} />
                </div>
                {canOpenAgentSharing(contact) && <button type="button" className="im-contact-share im-icon"
                  aria-label="分享 Agent" title="分享 Agent" data-testid="im-contact-share" onClick={() => openAgentSharing(contact.id)}><Share2 size={16} aria-hidden="true" /></button>}
              </div>
              <div className="im-profile-actions">
                <button className="im-primary" onClick={() => void startChat(contact)} disabled={busy === contact.id || !canStartContactChat(contact)} data-testid="im-start-chat"><MessageCircle size={16} aria-hidden="true" />{contact.kind === "human" ? "打开本地对话" : "发送消息"}</button>
                <button className="im-secondary" onClick={() => setContactEditor(contact)} data-testid="im-edit-contact">编辑身份</button>
                {contact.kind === "agent" && <button className="im-text-button" onClick={() => setProfileId(contact.id)} data-testid="im-agent-profile-open">Agent 设置<ChevronRight size={14} aria-hidden="true" /></button>}
              </div>
            </header>
            {(contact.kind === "agent" || contact.sourceName && contact.sourceName !== contact.name) && <div className="im-contact-card-body">
              {contact.kind === "agent" && <AgentCard contact={contact} />}
              {contact.sourceName && contact.sourceName !== contact.name && <details className="im-contact-source" data-testid="im-contact-source-name"><summary>原服务名称</summary><p>{contact.sourceName}</p></details>}
            </div>}
          </article>
          {contact.kind === "agent" && <details className="im-profile-info"><summary>连接与会话</summary><dl><div><dt>使用助手</dt><dd>{contact.providerName}</dd></div><div><dt>接下来使用</dt><dd>{contact.execution?.model || "助手默认模型"}{contact.execution?.thinking ? ` · ${contact.execution.thinking}` : ""}</dd></div><div><dt>私聊</dt><dd>每条消息都回应</dd></div><div><dt>群聊</dt><dd>根据自己的身份和上下文决定是否回复</dd></div></dl><button className="im-text-button" onClick={() => setPreferences(true)}>管理连接<ChevronRight size={15} /></button></details>}
          {contact.kind === "human" && <p className="im-callout">还未接入跨设备消息网络。这里的对话仅保存在此工作区，对方收不到消息。</p>}
        </div>
      </> : screen === "approvals" && selectedVisitor ? <>
        <header className="im-header"><IconButton label="返回审批列表" testId="im-back" onClick={backToApprovalList}><ArrowLeft size={21} /></IconButton>{focusControl}<strong>访客对话审批</strong></header>
        <div className="im-approval-content"><VisitorApproval key={selectedVisitor.requestId} request={selectedVisitor} refresh={visitorApprovals.refresh} onResolved={onApprovalResolved} /></div>
      </> : screen === "approvals" && selectedRelationship ? <>
        <header className="im-header"><IconButton label="返回审批列表" testId="im-back" onClick={backToApprovalList}><ArrowLeft size={21} /></IconButton>{focusControl}
          <div className="im-header-copy"><strong>{selectedRelationship.title}</strong></div>
          {(selectedRelationship.source === "proposal" || selectedRelationship.source === "permission") && <button className="im-text-button" data-testid="im-approval-open-chat"
            onClick={() => openThread(selectedRelationship.threadId)}>回到原聊天<ChevronRight size={16} /></button>}
          {externalConversationId && <button className="im-text-button" data-testid="im-approval-open-chat"
            onClick={() => openAgentActivity(externalConversationId)}>查看 Agent 对话<ChevronRight size={16} /></button>}
          {!externalConversationId && canOpenRelationshipRoom && <button className="im-text-button" data-testid="im-approval-open-chat"
            onClick={() => openMatrixRoom(selectedRelationshipRoomId)}>回到原聊天<ChevronRight size={16} /></button>}
        </header>
        <RelationshipApprovalDetail key={selectedRelationship.id} entry={selectedRelationship} contacts={contacts} matrix={matrix.act}
          refresh={refreshRelationshipApprovals} openMatrixRoom={id => { if (approvalViewStillCurrent()) openMatrixRoom(id); }} onResolved={onApprovalResolved} />
      </> : screen === "approvals" && selectedApproval ? <>
        <header className="im-header"><IconButton label="返回审批列表" testId="im-back" onClick={backToApprovalList}><ArrowLeft size={21} /></IconButton>{focusControl}<div className="im-header-copy"><strong>{selectedInboxItem?.actor}</strong><small>{selectedApproval.source?.label || "来源待核对"} · {selectedApproval.threadTitle}</small></div><button className="im-text-button" data-testid="im-approval-open-chat" onClick={() => openApprovalChat(selectedApproval)}>回到原聊天<ChevronRight size={16} /></button></header>
        <div className="im-approval-content"><ApprovalSource approval={selectedApproval} contact={selectedApprovalContact} canOpenContact={contacts.some(contact => contact.id === selectedApprovalContact?.id)} onContact={() => { setContactId(selectedApprovalContact!.id); setScreen("contacts"); setSearch(""); setFilter("all"); setMobileDetail(true); }} onChat={() => openApprovalChat(selectedApproval)} /><DecisionView onOpenChat={openThread} decision={selectedApproval} onOpenOriginal={originalAction(selectedApproval)} busy={busy === selectedApproval.id} onDecide={choice => void decide(selectedApproval, choice, onApprovalResolved)} /><p className="im-approval-note">{selectedApproval.source?.matrix ? "操作状态和结果仅在本机审批中可见。" : "决定和回传状态会同步到原聊天，操作结果另行记录。"}</p></div>
      </> : screen === "chats" && matrixAgent ? <MatrixAgentChat key={JSON.stringify([matrixAccount?.mxid, matrixAccount?.deviceId, matrixAgent.roomId, matrixAgent.targetKey, matrixAgent.groupRoomId])} target={matrixAgent}
        labelTarget={matrix.agentConversations.some(agent => agent.roomId === matrixAgent.roomId && agent.targetKey === matrixAgent.targetKey)
          ? matrixAgentLabelTarget(matrixAccount?.mxid, matrixAgent.roomId, matrixAgent.targetKey) : undefined}
        groupTitle={matrix.snapshot?.rooms.find(room => room.id === matrixAgent.groupRoomId)?.title}
        owner={matrixAgentOwner} callerAccount={matrixAccount?.mxid} callerDeviceId={matrixAccount?.deviceId}
        act={matrix.act} bridge={desktop} onImported={openImportedAgent} onBack={() => openMatrixRoom(matrixAgent.groupRoomId ?? matrixAgent.roomId)} />
      : screen === "chats" && matrixRoomId ? <MatrixChat key={JSON.stringify([matrix.snapshot?.account?.mxid, matrixRoomId])} roomId={matrixRoomId}
        room={activeMatrixRoom} mxid={matrix.snapshot?.account?.mxid} deviceId={matrix.snapshot?.account?.deviceId} identityReady={matrix.snapshot?.account?.identityReady}
        contactDetailsOpen={matrixContactDetails} setContactDetailsOpen={setMatrixContactDetails} composerRef={matrixComposer} mediaDrafts={matrixMediaDrafts} toolbar={focusControl}
        ownName={ownerContact?.name} ownAgents={ownMatrixAgents} shareAgents={matrixCardAgents} shareContacts={matrixCardContacts} contactRooms={allMatrixRooms}
        act={matrix.act} bridge={desktop} onBack={() => { setMatrixRoomId(null); setMobileDetail(false); }}
        onOpenAgent={openMatrixAgent} onOpenRoom={openMatrixRoom} onImported={openImportedAgent}
        onOpenContactRequest={roomId => {
          const request = inbox.find(item => item.kind === "relationship" && item.item.source === "invitation" && item.item.room.id === roomId);
          switchScreen("approvals");
          setApprovalKey(request?.key ?? null);
          setMobileDetail(Boolean(request));
        }}
        friendsCardAction={code => {
          if (code === friendsActorCode) return;
          const person = officialFriends.get(code);
          const existingFriend = friendsActorCode && person ? { actorCode: friendsActorCode, person } : undefined;
          return { label: existingFriend ? "查看联系人" : "添加好友", run: () => {
            cancelNotificationRouting();
            setFriendsGroup(undefined);
            setFriendsContact(existingFriend);
            setFriendsChat(undefined);
            setFriendsLookupCode(existingFriend ? undefined : code);
            setFriendsOpen(existingFriend ? true : "add");
          } };
        }}
        contactMxids={matrixContactIds} onOpenContact={(peer, anchor) => setMatrixProfileTrigger({ peer, roomId: matrixRoomId, anchor })} />
      : screen === "chats" && activeFriend && friendsChat ? <Friends
        key={JSON.stringify([friendsChat.origin, friendsChat.actorCode, friendsChat.code])}
        initialChat={{ actorCode: friendsChat.actorCode, person: activeFriend }} onConversationReady={conversationReady}
        workspaceChat={{ toolbar: focusControl, covered: Boolean(friendsOpen || meOpen || preferences || newChat || ownedWorkspace),
          onBack: () => { pendingReadOpen.current = undefined; setMobileDetail(false); } }} />
      : screen === "chats" && selected ? <>
        <header className="im-header im-conversation-header">
          <IconButton label="返回聊天列表" testId="im-back" onClick={() => setMobileDetail(false)}><ArrowLeft size={21} /></IconButton>{focusControl}
          <ConversationIdentity name={selected === "new" ? "整理资料" : thread ? chatTitle(thread) : "正在打开聊天…"} status={headerStatus}
            portrait={<Avatar contact={directContact} group={thread?.kind === "group"} members={groupAvatarMembers(thread?.memberIds, contacts)} size="small" />}
            testId="im-chat-info" onOpen={() => thread?.taskTeam ? setDetails(true) : thread?.kind === "group" ? setGroupEditor(thread) : directContact ? setProfileId(directContact.id) : setDetails(true)} />
          <div className="im-header-actions">
            {!thread?.sharedAgent && canOpenAgentSharing(directContact) && <IconButton label="分享 Agent" testId="im-chat-agent-share" onClick={() => openAgentSharing(directContact.id)}><Link2 size={19} /></IconButton>}
            {thread?.kind === "group" && !thread.taskTeam && <IconButton label="群成员、作品与分享" testId="group-sharing-open" onClick={() => setPlayOpen(true)}><Users size={19} /></IconButton>}
            {thread?.kind === "direct" && !thread.sharedAgent && !thread.purpose && directContact?.kind === "agent" &&
              <IconButton label="临时组队" testId="im-task-team-open" onClick={() => setTaskTeamSource({ thread })}><Sparkles size={19} /></IconButton>}
            {thread?.kind === "direct" && <IconButton label="从这段私聊创建群聊" testId="im-promote-group" onClick={() => setGroupEditor("new")}><Users size={19} /></IconButton>}
            <IconButton label="聊天记录与成果" testId="im-results" onClick={() => setDetails(true)}><Info size={20} /></IconButton>
          </div>
        </header>
        {thread?.taskTeam && <TaskTeamProgress key={thread.id} thread={thread} onUpdated={saved => {
          setThread(saved); write(`thread.${saved.id}`, saved);
          if (saved.taskTeam?.finishedAt) openThread(saved.taskTeam.sourceThreadId);
          void refresh();
        }} />}
        {thread?.decisions.some(d => isWorkspaceApproval(d) && unresolvedApproval(d)) && <button className="im-pending-bar" data-testid="im-pending-bar"
          onClick={() => { cancelNotificationRouting(); setApprovalAgentId(null); clearApprovalSelection(); setApprovalMode("pending"); setApprovalKey(approvalOperationKey(thread.decisions.find(d => isWorkspaceApproval(d) && unresolvedApproval(d))!.id)); setMobileDetail(true); setFilter("all"); setSearch(""); setScreen("approvals"); }}>
          <ShieldCheck size={17} /><span>{thread.decisions.filter(d => isWorkspaceApproval(d) && unresolvedApproval(d)).length} 项审批待处理</span><ChevronRight size={17} />
        </button>}
        {notificationNotice && <p className="im-notification-notice" data-testid="im-notification-notice" role="status">{notificationNotice}</p>}
        <div className="im-timeline" ref={timeline} data-testid="im-timeline" onScroll={e => { const node = e.currentTarget; nearBottom.current = node.scrollHeight - node.clientHeight - node.scrollTop < 100; if (nearBottom.current) setNewMessages(false); }}>
          {thread && !visiblePendingText && thread.messages.length === 0 && thread.decisions.length === 0 && <div className="im-conversation-start"><Avatar contact={directContact} group={thread.kind === "group"} members={groupAvatarMembers(thread.memberIds, contacts)} size="large" /><h2>{thread.kind === "group" ? "伙伴到齐，开始聊吧。" : `和 ${directContact?.name || thread.title} 聊聊`}</h2><p>{thread.kind === "group" ? "成员会结合自己的角色选择回应；也可以 @ 指定一位伙伴。" : directContact?.instructions || directContact?.description || "发一条消息，开始这段对话。"}</p></div>}
          {thread && <ConversationTimeline onEditTaskTeam={proposal => setTaskTeamSource({ thread, proposal })} onOpenGroup={openThread} onOpenChat={openThread} thread={{ ...thread, decisions: thread.decisions.map(decision => ({ ...approvals.find(approval => approval.id === decision.id && approval.threadId === thread.id), ...decision })), runs: thread.runs.filter(run => !run.collaboration) }} contacts={contacts} serviceAvatars={serviceAvatars} serviceImages={serviceImages}
            onTormieDraft={canDraftTormieNote ? draftTormieNote : undefined}
            onDraftToFriend={draftScope && directContact?.kind === "agent" ? text => {
              cancelNotificationRouting();
              setFriendDraft({ scope: draftScope, threadId: thread.id, text });
            } : undefined} onDecide={(decision, choice) => void decide(decision, choice)} originalAction={originalAction} limit={messageLimit} onMore={minimum => setMessageLimit(value => Math.max(value + 80, minimum ?? 0))} onReply={message => { editDraft({ replyTo: message.id }); input.current?.focus(); }} onContact={id => { cancelNotificationRouting(); setContactId(id); setScreen("contacts"); setMobileDetail(true); }} onSource={setSource} onOpenAttachment={(attachment, messageId, index) => setSource(attachment, `file:${thread.id}:${messageId}:${index}`)} onReadArtifact={setReading} onRun={(run, action) => void mutateRun(run, action)} onReaction={(message, emoji, active) => void react(message, emoji, active)} onError={setError} busy={busy} />}
          {visiblePendingText && <ChatBubble incoming={false} label="待发消息" testId="im-message">
            <p className="im-pending-chat-text">{visiblePendingText.text}</p>
            <p className="im-message-notice" role="status" data-testid="im-pending-chat-send">
              {sendingScope?.threadId === selected && sendingScope?.clientId === visiblePendingText.clientId ? "发送中" : draft.pending?.workingDirectoryRejected ? "工作目录已变化，待重新发送" : "发送尚未确认"}
            </p>
            {!sending && <button className="im-text-button" type="button" onClick={() => {
              persistDraft(selected, { ...draftRef.current, pending: undefined });
              setError("");
            }}>移除待发送消息</button>}
          </ChatBubble>}
          {directContact?.systemRole === "guide" && selected === data?.workspace?.guide?.threadId &&
            <OfficialWelcomeInvitation welcome={officialWelcome} onOpen={openMatrixRoom} />}
          {directContact?.systemRole === "guide" && selected===rooThreadId && data && <WorkspaceGuide data={data} onDiscover={() => setDiscoveryOpen(true)} onLocal={() => setLocalPicker("local")} onConnect={() => setPreferences(true)} onRoles={() => setOnboardingOpen(true)} onSetup={() => void openRoo()} onRefresh={refresh} />}
          {directContact?.systemRole === "guide" && selected===rooThreadId && <details className="roo-inline-settings" open={roomieOpen} onToggle={event=>setRoomieOpen(event.currentTarget.open)} data-testid="roo-settings"><summary>项目、伙伴与对话配置</summary><RoomieChat onOpenThread={openThread} onConnect={()=>setPreferences(true)} onChanged={refresh}/></details>}
          {directContact?.systemRole === "guide" && rooThreadId && selected!==rooThreadId && <button className="im-secondary" data-testid="roo-open-canonical" onClick={()=>void openRoo()}>回到{guideName}的对话与配置<ChevronRight size={16}/></button>}
          {thread && <CreationCards state={thread.creation} group={thread.kind === "group"} contacts={contacts} refresh={refresh} onOpen={openArtifact} onError={setError} />}

        </div>
        {newMessages && <button className="im-new-messages" data-testid="im-new-results" onClick={() => {
          const latest = thread?.messages.findLast(message => message.role === "assistant");
          if (thread && latest) setNotificationFocus({ kind: "result", threadId: thread.id, id: latest.id });
          else if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
          setNewMessages(false);
        }}><ArrowDown size={16} />查看新消息</button>}
        {!thread?.taskTeam?.finishedAt && <div className="im-composer-area">
          <>
          <AccountDraftConflict draft={accountDraft} />
          {draft.artifactHandoff && <div className="im-composer-reply" data-testid="im-artifact-handoff-draft">
            <FileText size={17} aria-hidden="true" />
            <span><strong dir="auto">{draft.artifactHandoff.title}</strong><small>交给 Agent · 版本 {draft.artifactHandoff.versionNumber}</small></span>
            <IconButton label="移除作品版本" testId="im-artifact-handoff-remove" onClick={() => editDraft({ artifactHandoff: undefined })}><X size={16} /></IconButton>
          </div>}
          {replyMessage && <div className="im-composer-reply"><Reply size={17} /><span><strong>回复 {replyMessage.role === "user" ? "你" : replyMessage.contactSnapshot?.name || "助手"}</strong><small>{replyMessage.text.slice(0, 90)}</small></span><IconButton label="取消回复" onClick={() => editDraft({ replyTo: undefined })}><X size={16} /></IconButton></div>}
          {draft.attachments.length > 0 && <DraftAttachments attachments={draft.attachments} onPreview={setSource} onRemove={removeAttachment} />}
          {workspaceContact && <WorkspaceFilePicker key={thread?.id} contactId={workspaceContact.id} selected={draft.workspaceFiles || []}
            disabled={!connected || sending || Boolean(draft.pending)} onChange={workspaceFiles => editDraft({ workspaceFiles })} />}
          {draft.pending && !sending && <div className="im-send-recovery" data-testid="im-send-recovery" role="status">上次发送尚未确认，点发送会重试原消息；新写的内容会保留。</div>}
          {mentionCandidates.length > 0 && <AgentMentionPicker id="im-mention-list" label="选择要提及的 Agent" candidates={mentionCandidates}
            activeIndex={activeMention} onHighlight={setMentionIndex} onChoose={selectMention} optionTestId={contact => `im-mention-${contact.id}`}
            hint="↑↓ 选择 · Enter 采用 · Esc 收起" />}
          <form onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void addFiles(e.dataTransfer.files); }}
            onSubmit={e => { e.preventDefault(); void send(); }} data-testid="im-composer">
            <ChatComposer tools={<>
              <label className={`im-icon im-file-button${externalConnectionId ? " im-project-attach" : ""}`} title={externalConnectionId && !mediaEnabled ? "添加项目资料（文本文件）" : attachmentLabel}>
                <Paperclip size={18} aria-hidden="true" />{externalConnectionId && <span>{attachmentLabel}</span>}<input type="file" multiple
                  accept={mediaEnabled || remoteProjectMaterials ? undefined : ".txt,.md,.markdown,.csv,.json,.log,.yaml,.yml,.js,.ts,.tsx,.jsx,.py,.html,.css,.xml"}
                  aria-label={attachmentLabel} data-testid="im-attach"
                  onChange={e => { void addFiles(e.target.files); e.target.value = ""; }} />
              </label>
              {mediaEnabled && <VoiceRecording key={selected} testId="im-record"
                disabled={!connected || sending || uploadingAttachments.includes(selected || "")}
                onFile={file => { if (currentId.current === selected) void addFiles([file]); }} onError={setError} />}
              {mentionable.length > 0 && <button className="im-icon" type="button" data-testid="im-mention-open"
                aria-label="提及 Agent" title="提及 Agent" aria-expanded={mentionCandidates.length > 0}
                aria-controls={mentionCandidates.length ? "im-mention-list" : undefined}
                onMouseDown={e => e.preventDefault()} onClick={openMentions}><AtSign size={18} aria-hidden="true" /></button>}
              <ComposerEmojiButton input={input} disabled={!connected || Boolean(draft.recoveryError)}
                onChange={text => { setMentionCaretAtEnd(false); editDraft({ text }); }} />
              {thread?.id === selected && !thread.purpose && thread.memberIds?.some(id =>
                contacts.some(person => person.id === id && person.binding?.type === "local")) &&
                <button type="button" className="im-icon" data-testid="im-open-quick-chat-tools" aria-label="为当前聊天添加工具" title="为当前聊天添加工具"
                  disabled={!connected} onClick={() => setQuickToolsThread(thread.id)}><Puzzle size={17} aria-hidden="true" /></button>}
              {workingDirectoryPath && <WorkingDirectoryPicker key={workingDirectoryPath} directory={workingDirectory} thread
                disabled={!connected || sending || Boolean(draft.pending && !draft.pending.workingDirectoryRejected)} />}
            </>} send={<ChatSendButton label={draft.pending?.workingDirectoryRejected ? "按当前工作目录重试" : draft.pending ? "重试发送原消息" : "发送消息"} sending={sending}
              disabled={sending || uploadingAttachments.includes(selected || "") || !connected || workingDirectoryPending || Boolean(draft.recoveryError) || (selected !== "new" && thread?.id !== selected) || (!draft.pending && !composerText.trim() && !draft.attachments.length)} />}>
              <textarea ref={input} rows={1} maxLength={30000} value={composerText}
                onChange={e => { setManualMention(undefined); setMentionCaretAtEnd(e.target.selectionStart === e.target.value.length && e.target.selectionEnd === e.target.value.length); editDraft({ text: e.target.value }); }}
                onSelect={e => setMentionCaretAtEnd(e.currentTarget.selectionStart === e.currentTarget.value.length && e.currentTarget.selectionEnd === e.currentTarget.value.length)}
                onBlur={() => setManualMention(undefined)}
                onKeyDown={composerKeyDown} aria-autocomplete={thread?.kind === "group" ? "list" : undefined}
                aria-controls={mentionCandidates.length ? "im-mention-list" : undefined}
                aria-activedescendant={activeMentionContact ? `im-mention-list-${activeMentionContact.id}` : undefined}
                aria-label="消息" placeholder={directContact?.kind === "human" ? "仅保存在本机…" : "发送消息…"} data-testid="im-message-input" />
            </ChatComposer>
          </form>
          {(selected === "new" || (thread && !thread.kind)) && <details className="im-send-options"><summary data-testid="im-send-options-toggle">{(draft.mode || (thread?.runs.at(-1)?.requestedMode || thread?.runs.at(-1)?.mode) || "local") === "local" ? "本地整理" : (draft.mode || (thread?.runs.at(-1)?.requestedMode || thread?.runs.at(-1)?.mode)) === "connection" ? data?.connections.find(c => c.id === (draft.connectionId ?? thread?.runs.at(-1)?.connectionId))?.name || "原连接已移除" : "本机助手"}<ChevronRight size={13} /></summary><div><label>发送方式<select data-testid="im-task-mode" value={draft.mode || (thread?.runs.at(-1)?.requestedMode || thread?.runs.at(-1)?.mode) || "local"} onChange={e => editDraft({ mode: e.target.value as Draft["mode"], connectionId: e.target.value === "connection" ? draft.connectionId ?? thread?.runs.at(-1)?.connectionId ?? "" : "" })}><option value="local">本地整理资料</option><option value="codex">本机助手</option><option value="connection">已连接服务</option></select></label>{(draft.mode || (thread?.runs.at(-1)?.requestedMode || thread?.runs.at(-1)?.mode)) === "connection" && <label>选择连接<select data-testid="im-task-connection" value={draft.connectionId ?? thread?.runs.at(-1)?.connectionId ?? ""} onChange={e => editDraft({ connectionId: e.target.value })}><option value="">请选择原连接</option>{data?.connections.map(c => <option value={c.id} key={c.id}>{c.name}</option>)}{Boolean(draft.connectionId) && !data?.connections.some(c => c.id === draft.connectionId) && <option value={draft.connectionId}>原连接已移除</option>}</select></label>}</div></details>}
          {uploadingAttachments.includes(selected || "") && <p className="im-composer-hint" role="status">正在添加附件…</p>}
          {draft.recoveryError && <p className="im-error" role="alert">{draft.recoveryError}</p>}
          {draftWarning && <p className="im-error" role="alert">本机草稿存储已满，当前内容仅保留在此窗口，请先复制保存。</p>}
          {directContact?.kind === "human" && <p className="im-composer-hint">仅本机保存 · 尚无网络投递</p>}
          </>
        </div>}
      </> : screen === "library" ? <LibraryWelcome hasArtifacts={libraryHasItems} toolbar={focusControl} onCreate={() => setGroupEditor("new")} /> : <div className="im-welcome"><div className="im-welcome-toolbar">{focusControl}</div>{screen === "chats" && data?.workspace?.onboardingCompleted === false ? <WorkspaceWelcome data={data} contacts={addressBook} friends={friendsState} friendsOffline={friendsOffline} onStartContact={async contact => { await refresh(); await startChat(contact); }} onContinue={async next => { await refresh(); if (next === "local") setLocalPicker("local"); else if (next === "agents") setOnboardingOpen(true); else if (next === "connect") setPreferences(true); else if (next === "account") setMeOpen("login"); else if (next === "chat") setNewChat(true); }} /> : <><div className="im-welcome-symbol">{screen === "approvals" ? <ShieldCheck size={37} strokeWidth={1.3} /> : screen === "contacts" ? <Users size={37} strokeWidth={1.3} /> : <MessageCircle size={39} strokeWidth={1.3} />}</div><h2>{screen === "approvals" ? "需要你的时候，都在这里。" : screen === "contacts" ? "认识你的下一位伙伴。" : "好想法，从一句话开始。"}</h2><p>{screen === "approvals" ? "好友申请、群聊邀请、Agent 使用授权和需要你确认的操作会出现在这里。" : screen === "contacts" ? "把本机已有的助手加进来，随时开始一段对话。" : "和你的 Agent 私聊，或让几个伙伴在群里一起想。每段对话，都能接着聊。"}</p>
        {screen !== "approvals" && <><button className="im-primary" data-testid="im-welcome-start" onClick={() => screen === "contacts" ? setLocalPicker("local") : setNewChat(true)}><Plus size={17} />{screen === "contacts" ? "添加联系人" : "发起聊天"}</button>{quickAgents.length > 0 && <div className="im-ready-contacts"><span>从你的助手开始</span>{quickAgents.map(c => <button key={c.id} data-testid={`im-quick-${c.id}`} onClick={() => void startChat(c)} disabled={busy === c.id}><Avatar contact={c} size="small" /><span>{c.name}</span><ChevronRight size={14} /></button>)}</div>}</>}</>}
      </div>}
    </main>
    {newChat && <Modal title="发起聊天" className="im-dialog" onClose={() => setNewChat(false)}><div className="im-new-chat"><button className="im-new-action" data-testid="im-new-notes" onClick={startNotes}><span className="im-action-symbol"><FileText size={22} /></span><span>整理资料<small>继续原草稿，或在本机保存一份新资料</small></span><ChevronRight size={17} /></button><button className="im-new-action" data-testid="im-new-group" onClick={() => { setNewChat(false); setGroupEditor("new"); }}><span className="im-action-symbol"><Users size={22} /></span><span>新建群聊<small>和多位联系人一起聊</small></span><ChevronRight size={17} /></button><button className="im-new-action" data-testid="im-new-contact" onClick={() => { setNewChat(false); setLocalPicker("local"); }}><span className="im-action-symbol"><Plus size={22} /></span><span>添加联系人<small>从本机已有助手开始</small></span><ChevronRight size={17} /></button><button className="im-new-action" data-testid="im-new-onboarding" onClick={() => { setNewChat(false); setOnboardingOpen(true); }}><span className="im-action-symbol"><Bot size={22} /></span><span>让助手建议角色<small>先测试，再结合当前工作区准备建议</small></span><ChevronRight size={17} /></button><h3>选择联系人</h3><StartChatContacts contacts={addressBook} busy={busy} onStart={startChat} /><button className="im-text-button" onClick={() => { setNewChat(false); setPreferences(true); }}>连接更多助手<ChevronRight size={16} /></button></div></Modal>}
    {meOpen && ownerContact && <MyProfile owner={ownerContact} pending={pendingCount} startSignIn={meOpen === "login"}
      matrix={matrix.snapshot?.account ? { account: matrix.snapshot.account.mxid, ready: matrix.snapshot.state === "ready", identityReady: matrix.snapshot.account.identityReady,
        agents: matrix.profileAgents, act: matrix.act } : undefined}
      matrixPending={matrix.enabled && (!matrix.snapshot || matrix.snapshot.state === "offline" && !matrix.snapshot.account)}
      agents={directory.filter(agent => agent.kind === "agent" && !agent.systemRole &&
        (agent.added !== false || agent.availability !== "not_installed"))}
      onClose={() => setMeOpen(false)} onOpenAgent={setProfileId}
      onAddAgent={() => { setMeOpen(false); setLocalPicker("local"); }}
      onAddFriend={() => { cancelNotificationRouting(); setMeOpen(false); setFriendsOpen("add"); }}
      onAccountSettings={() => { setMeOpen(false); setPreferences("account"); }}
      onApprovals={() => { setMeOpen(false); switchScreen("approvals"); }} />}
    {quickToolsThread && localChatId === quickToolsThread && <QuickChatTools key={quickToolsThread} threadId={quickToolsThread}
      onClose={() => { setQuickToolsThread(undefined); requestAnimationFrame(() => input.current?.focus()); }}
      onSaved={refreshSafely} />}
    {localPicker && <Modal title={preferences ? "添加 Agent" : "添加联系人"} className="im-dialog im-contact-picker-dialog" onClose={() => setLocalPicker(null)}>
      <LocalAgentPicker initialTab={localPicker}
        onConfigure={peer => { setLocalPicker(null); setPreferences(false); setContactEditor(peer); }}
        onFriends={() => { cancelNotificationRouting(); setLocalPicker(null); setPreferences(false); setFriendsContact(undefined); setFriendsOpen(true); }}
        recentContactIds={(data?.threads || []).filter(item => item.kind === "direct").flatMap(item => item.memberIds?.filter(id => id !== "self") || [])}
        onCustomize={kind => { setLocalPicker(null); setPreferences(false); setContactEditorKind(kind); setContactEditor("new"); }}
        onAdded={refresh}
        onOpen={async peer => { await startChat(peer, true); setLocalPicker(null); setPreferences(false); }}
        onConnect={() => { setLocalPicker(null); setPreferences(true); }}
      />
    </Modal>}
    {friendDraft && showFriendDraft && <Modal title={friendDraft.send ? "确认收件人并发送" : "作为草稿发给好友"} className="im-dialog im-friends-dialog im-friends-center" onClose={closeFriendDraft}>
      <FriendDraftHandoff key={JSON.stringify([friendDraft.scope, friendDraft.threadId, friendDraft.send?.clientId])}
        scope={friendDraft.scope} threadId={friendDraft.threadId} text={friendDraft.text} onClose={closeFriendDraft} send={friendDraft.send}
        onDelivered={name => {
          if (!friendDraft.send || currentId.current !== friendDraft.threadId) return;
          if (draftRef.current.revision === friendDraft.send.revision) editDraft({ text: "", replyTo: undefined });
          setNotificationNotice(`已发送给 ${name}。`);
        }} />
    </Modal>}
    {ownedWorkspace && ownedWorkspaceActor && <DesktopOwnedWorkspaces key={ownedWorkspace.account} actorCode={ownedWorkspaceActor}
      localSourceId={friendsState?.localOwnedWorkspaceId} initialChat={ownedWorkspace.chat}
      onConversationReady={conversationReady} onClose={closeOwnedWorkspace} onSessionChanged={closeOwnedWorkspace} />}
    {friendsOpen && <Modal key={friendShare?.sequence ?? friendsContact?.person.code ?? friendsLookupCode ?? browsedGroup ?? "friends"} title={shareAgentId ? "分享 Agent" : browsedGroup ? "好友群" : "好友"} className="im-dialog im-friends-dialog im-friends-center"
      onClose={() => { setFriendsOpen(false); setFriendsGroup(undefined); setFriendsContact(undefined); setFriendShare(null); setShareAgentId(undefined); setFriendsLookupCode(undefined); }}>
      <Friends key={shareAgentId ?? "friends-panel"} initialLookupCode={friendsOpen === "add" ? friendsLookupCode : undefined} focusAddFriend={friendsOpen === "add" && !friendShare && !shareAgentId && !friendsContact}
        sourceAgents={shareableFriendAgents} shareTarget={friendShare?.target} shareAgentId={shareAgentId} onOpenChat={openFriendChat}
        initialProfile={friendShare || shareAgentId ? undefined : friendsContact} onConversationReady={conversationReady}
        webWorkspace={browsedGroup && !friendShare && !shareAgentId ? { groupId: browsedGroup, onCloseChat: () => setFriendsGroup(undefined) } : undefined}
        matrix={!friendShare && !shareAgentId && (matrixAccount || managedMatrixProfile) ? {
          mxid: matrixAccount?.mxid,
          deviceId: matrixAccount?.deviceId,
          preferManagedLookup: matrixAccount ? matrixAccount.managed : Boolean(managedMatrixProfile),
          preview: matrixAccount?.deviceId ? async mxid => (await matrix.act({ action: "friend-preview", mxid,
            expectedAccount: matrixAccount.mxid, expectedDeviceId: matrixAccount.deviceId })).friendPreview : undefined,
          request: matrixAccount ? mxid => matrix.act({ action: "friend-request", mxid,
            expectedAccount: matrixAccount.mxid, expectedDeviceId: matrixAccount.deviceId }) : undefined,
          open: openMatrixRoom,
          directory: matrixAccount ? <MatrixFriends key={matrixContactScope} snapshot={matrix.snapshot}
            act={matrix.act} open={openMatrixRoom} localContacts={contacts} bridge={desktop} /> :
            managedMatrix.progress === "connecting" || !matrix.snapshot ? <p className="friends-muted" role="status">正在连接加密聊天…</p> :
            <div className={`friends-row ${managedMatrix.progress === "failed" ? "friends-error" : ""}`}>
              <span>{managedMatrix.progress === "failed" ? "暂时无法连接加密聊天。" : "加密聊天尚未连接。"}</span>
              <button type="button" className="friends-button" data-testid="matrix-managed-retry"
                onClick={() => void managedMatrix.connect().catch(() => {})}>{managedMatrix.progress === "failed" ? "重试" : "连接"}</button>
            </div>,
        } : undefined} />
    </Modal>}
    {matrixProfile && matrixProfileTrigger && <Modal title="联系人信息" className="im-dialog matrix-contact-popover"
      anchor={matrixProfileTrigger.anchor} onClose={() => setMatrixProfileTrigger(null)}>
      <MatrixContactCard key={JSON.stringify([matrixContactScope, matrixProfile.id])} room={matrixProfile}
        account={matrixAccount?.mxid} deviceId={matrixAccount?.deviceId} act={matrix.act} bridge={desktop}
        onOpenAgent={openMatrixAgent} onImported={openImportedAgent} onAgents={() => openMatrixRoom(matrixProfile.id, "agents")} onChat={() => {
        setMatrixProfileTrigger(null);
        if (matrixProfile.id !== activeMatrixRoom?.id) openMatrixRoom(matrixProfile.id);
        focusMatrixComposer();
      }} />
    </Modal>}
    {discoveryOpen && <Modal title="发现本机助手" className="im-dialog" onClose={() => setDiscoveryOpen(false)}><HostDiscovery onOpenContact={async id => { const peer = contacts.find(item => item.id === id); if (peer) { await startChat(peer); setDiscoveryOpen(false); } }} onPrepareRoles={() => { setDiscoveryOpen(false); setOnboardingOpen(true); }} onConnect={() => { setDiscoveryOpen(false); setPreferences(true); }} /></Modal>}
    {onboardingOpen && <AgentOnboarding contacts={contacts} onClose={() => setOnboardingOpen(false)} onRefresh={refreshContacts} onAdopted={async () => { await refresh(); }} />}
    {taskTeamSource && <TaskTeamDialog key={taskTeamSource.proposal?.id || taskTeamSource.thread.id} source={taskTeamSource.thread} proposal={taskTeamSource.proposal} contacts={contacts} connections={data?.connections || []}
      onClose={() => setTaskTeamSource(null)} onStarted={saved => {
        setTaskTeamSource(null); openThread(saved.id); void refresh();
      }} />}
    {groupEditor && <GroupEditor thread={groupEditor === "new" ? undefined : groupEditor}
      latestThread={groupEditor !== "new" && thread?.id === groupEditor.id ? thread : undefined}
      contacts={groupContacts}
      inviteFriends={inviteFriends} onInviteFriend={friend => { setGroupInviteFriend(friend); setPlayOpen(true); }}
      onOpenProfile={person => setProfileId(person.id)} initialMembers={initialGroupMembers}
      onClose={() => setGroupEditor(null)} onSaved={async saved => { setGroupEditor(null); if (currentId.current === saved.id) { setThread(saved); write(`thread.${saved.id}`, saved); } else openThread(saved.id); await refresh(); }} />}
    {shareCard && <Modal title="分享 Agent" className="im-dialog im-agent-share-dialog" onClose={() => setShareCardId(undefined)}>
      <AgentShareControls key={shareCard.id} contact={shareCard} openConfiguration={() => { setShareCardId(undefined); setProfileId(shareCard.id); setContactEditor(shareCard); }} />
    </Modal>}
    {profileContact && <AgentProfile key={profileContact.id} contact={profileContact} onClose={() => setProfileId(null)} onEdit={() => setContactEditor(profileContact)} onChanged={refresh}
      onWorkingDirectoryChanged={workingDirectory.reload}
      onShare={canOpenAgentSharing(profileContact) ? () => openAgentSharing(profileContact.id) : undefined}
      onGroupShare={shareableFriendAgents.some(agent => agent.id === profileContact.id) ? () => shareAgent(profileContact.id) : undefined}
      pendingApprovals={actionableApprovals.filter(item => item.agentId === profileContact.id).length}
      onApprovals={() => { setProfileId(null); setGroupEditor(null); setMeOpen(false); switchScreen("approvals"); setApprovalAgentId(profileContact.id); }}
      onOpenThread={id => { setProfileId(null); setGroupEditor(null); setMeOpen(false); openThread(id); }} />}
    {contactEditor && <ContactEditor contact={contactEditor === "new" ? undefined : contactEditor} initialKind={contactEditorKind} contacts={contacts} onRefresh={refresh} onClose={() => setContactEditor(null)} onSaved={async saved => { setContactEditor(null); await refresh(); if (profileId === saved.id) return; setContactId(saved.id); setScreen("contacts"); setMobileDetail(true); }} />}
    {details && thread && <ConversationDetails thread={thread} connections={data?.connections || []} busy={busy} onClose={() => setDetails(false)} onRead={setReading} onRun={(run, action) => void mutateRun(run, action)} onDecide={(decision, choice) => void decide(decision, choice)} />}
    {playOpen && thread?.kind === "group" && <GroupCollaboration key={thread.id} contacts={contacts} owner={data?.workspace?.displayName || contacts.find(c => c.id === 'self')?.name || '小熊'} thread={thread}
      inviteFriend={groupEditor !== "new" && groupEditor?.id === thread.id ? groupInviteFriend : undefined}
      onSendInvite={sendGroupFriendInvite} onChanged={refresh} onClose={() => { setPlayOpen(false); setGroupInviteFriend(undefined); }} />}
    {preferences && data && <Preferences initialTab={preferences === "account" ? "account" : undefined} data={data} runs={screen === "chats" && thread?.id === selected ? thread.runs : undefined} onRefresh={refresh} onOpenAgentPicker={setLocalPicker}
      notificationSettings={notificationPrefs && <NotificationSettings preferences={notificationPrefs} change={changeNotificationSettings} />}
      matrixSettings={matrix.enabled && <MatrixConnectionSettings snapshot={matrix.snapshot} act={command => {
        if (command.action === "logout") managedMatrix.pauseAutoConnect();
        return matrix.act(command);
      }}
        managedAvailable={Boolean(managedMatrixProfile)} connectManaged={managedMatrix.connect} />}
      onWelcome={() => { setAgentActivity(undefined); setPreferences(false); currentId.current = null; setSelected(null); setFriendsChat(undefined); setThread(null); setScreen("chats"); setMobileDetail(true); const url = new URL(location.href); url.searchParams.delete("thread"); url.searchParams.delete("artifact"); url.searchParams.delete("revision"); url.searchParams.delete("material"); url.hash = ""; history.replaceState(null, "", url); }} onClose={() => { setPreferences(false); refreshSafely(); }} />}
    {reading && <Reader artifact={reading} sources={thread?.messages.flatMap(m => m.attachments || []) || []} onClose={() => setReading(null)} />}
    {source && <Modal title={source.name} className="reader-modal" onClose={() => setSource(null)}>{sourcePreview?.materialId && <div className="library-preview-toolbar"><CommittedMaterialActions key={sourcePreview.materialId} id={sourcePreview.materialId} onOpenArtifact={openArtifact} onChanged={refreshLibrary} /></div>}<div className="reader-scroll">{source.media ? <ChatAttachmentContent key={source.media.id} attachment={{ ...source, media: source.media }} /> : <RichText text={source.text} reading />}</div></Modal>}
  </div>;
}
