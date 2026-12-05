import type { AgentAvatar, AvatarActivity } from "../server/agent-avatar.mjs";
export type { AgentAvatar, AvatarActivity } from "../server/agent-avatar.mjs";
export type Status =
  | "queued"
  | "running"
  | "needs_input"
  | "blocked"
  | "verifying"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";
export type Mode = "codex" | "local" | "connection";
export type LocalAgentId = "codex" | "claude" | "pi" | "gemini" | "opencode" | `acp_${string}`;
export type AgentConfiguration = { modelMode: "follow" | "fixed"; provider?: string; model?: string; thinking: string };
export type AssistantRuntime = { command: string; args: string[]; protocol: "cli" | "acp"; version: string | null; agentId: string };
export type AgentProfile = {
  agentManaged?: boolean; runtime?: AssistantRuntime;
  agentId: LocalAgentId; defaults: { provider: string | null; model: string | null; thinking: string | null };
  models: { provider: string; id: string; name: string; reasoning: boolean; images?: boolean; thinkingLevels?: string[] }[];
  providers: string[]; thinkingLevels: string[]; modelThinkingLevels: Record<string, string>; source: string; version: string; description: string;
};
export type ExecutionSnapshot = { agentId: LocalAgentId; provider: string | null; model: string | null; thinking: string | null; configurationVersion: string; modelPolicy: string; thinkingPolicy: string; runtime?: AssistantRuntime };
export type LocalAgent = {
  id: LocalAgentId;
  name: string;
  installed: boolean;
  version: string | null;
  auth: { status: "configured" | "required" | "unknown" | "unsupported"; method?: string };
  execution: { supported: boolean; reason?: string; protocol?: "acp" };
  profile?: AgentProfile;
  setupUrl: string;
  loginCommandId: string | null;
};
export type Integrations = {
  checkedAt: string;
  hostPlatform?: string;
  runnerSetupUrl?: string | null;
  agents: LocalAgent[];
  selectedLocalAgentId: LocalAgentId;
  presets: { id: string; name: string; description: string; account: string; connectionId: string | null }[];
  nodes?: RemoteNode[];
  ccSwitch?: CcSwitchInventory;
};
export type CcSwitchExtensions = { enabled: number; names: string[]; truncated: boolean };
export type CcSwitchInventory = {
  status: "available" | "not_found" | "unavailable";
  profiles: number | null;
  clients: { id: LocalAgentId; name: string; providers: { total: number; selected: number } | null; mcp: CcSwitchExtensions | null; skills: CcSwitchExtensions | null; prompts: number | null }[];
};
export type Presence = { state: "online" | "reconnecting" | "offline" | "attention" | "unknown"; deviceName: string; deviceAccess?: "tools" | "chat" | "source"; lastSeenAt?: string | null; checkedAt?: string; reason?: string; running?: number; waiting?: number };
export type RemoteNode = {
  presence?: Presence;
  id: string; name: string; origin: string; status: "reachable" | "unreachable" | "attention"; checkedAt: string;
  agents: { id: string; name: string; url: string; availability: "configured" | "not_installed" | "login_required" | "unknown" | "withdrawn" | "unsupported" | "configuration_required"; connectionId: string }[];
};
export type Attachment = {
  id?: string;
  name: string;
  text: string;
  size?: number;
  media?: { id: string; threadId: string; kind: "image" | "audio" | "file"; mime: string; size: number };
};
export type Reaction = { emoji: string; contactId: string; contactSnapshot?: Contact; runId?: string; createdAt: string };
export type IMSettings = { version: number; allowSilence: boolean };
export type NoteStatistics = {
  type: "tormie.note-count"; version: 1; count: number; asOf: string; scope: "active_notes";
  citation: { label: string; url: string };
};
export type TormieNoteReview = {
  type: "tormie.note-review"; version: 1; action: "create" | "update"; requestId: string; url: string;
};
export type TormieNoteSaved = {
  type: "tormie.note-saved"; version: 1; action: "create" | "update"; requestId: string; recordId: string; recordVersion: number; url: string;
};
export type Message = {
  taskTeamReceipt?: { threadId: string; title: string; messageId: string | null; artifactId?: string };
  noteStatistics?: NoteStatistics;
  tormieNoteSaved?: TormieNoteSaved;
  roomieObservation?: { jobId: string; sampledAt: string; sources: { roomId?: string; roomName?: string; messageId?: string; environment?: boolean; sampledAt: string }[] };
  groupCard?: { threadId: string; title: string; state: string; originRunId: string };
  reactions?: Reaction[];
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: string;
  attachments?: Attachment[];
  artifactId?: string;
  runId?: string;
  contactId?: string;
  contactSnapshot?: Contact;
  replyTo?: string | null;
  deliveryState?: string;
  skippedContacts?: { id: string; name: string; reason: string }[];
};
export type Run = {
  phase?: string;
  deliveryState?: "not_sent" | "sending" | "delivered" | "unknown";
  actionState?: string;
  taskTeamBlock?: "membership_changed" | "missing_result";
  taskTeamRetries?: number;
  collaboration?: { workId: string; stepId: string };
  groupTask?: { instruction: string; prerequisiteRunIds: string[]; step: number; total: number };
  id: string;
  status: Status;
  mode: Mode;
  localAgentId?: LocalAgentId;
  connectionId?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  externalTaskId?: string;
  requestedMode?: Mode;
  chosenExecutor?: string;
  routingReason?: string;
  remoteReceipt?: unknown;
  remoteStatus?: string;
  tormieNoteReview?: TormieNoteReview;
  tormieNoteAction?: "create" | "update";
  remoteReconnecting?: boolean;
  externalVerification?: unknown;
  requiresReconciliation?: boolean;
  cancelPending?: boolean;
  stopUnconfirmed?: boolean;
  acpPermissionsDenied?: number;
  contactId?: string;
  contactSnapshot?: Contact;
  messageId: string;
  participation?: { action: "reply" | "silence" | "reaction"; reason?: string; emoji?: string };
  imPolicy?: { allowSilence: boolean; allowReactions: boolean };
  contextDispatch?: { mode: "bootstrap" | "delta" | "rebuild"; messageCount: number; retainedMessageCount: number; bytes: number; receiptState: "prepared" | "sending" | "result_received" | "completed" | "unknown" | "not_sent" | "cancelled"; reason?: string };
  inputReceipt?: { state: "supplied" | "acknowledged"; messageIds: string[]; suppliedAt: string; acknowledgedAt?: string };
  progress?: { phase: "preparing" | "waiting" | "thinking" | "writing"; text: string; updatedAt: string };
  executionSnapshot?: ExecutionSnapshot;
};
export type Artifact = {
  id: string;
  title: string;
  mimeType: string;
  size: number;
  sha256: string;
  runId: string;
  createdAt: string;
  verifiedAt?: string;
  body?: string;
};
export type TaskTeamStep = { contactId: string; instruction: string; expectedIdentity?: string; sharePrevious?: boolean; shareAttachments?: boolean };
export type Decision = {
  taskTeamDraft?: { title: string; text: string; steps: TaskTeamStep[]; sourceMessageId?: string; attachmentIds?: string[] };
  kind?: "provider_approval" | "chat_action" | "acp_permission";
  result?: { threadId: string; title: string; messageId: string | null; status: string };
  runId?: string;
  createdAt?: string;
  providerConnectionId?: string;
  requestType?: "question" | "choice" | "authorization";
  operationType?: "mcp" | "a2a";
  authority?: "agentroom" | "provider" | "original_app_only";
  capabilities?: { response?: "agentroom" | "original_app"; authorization?: "provider_gate" | "local_gate"; canRepeat?: boolean; cancellation?: string; retry?: string };
  facts?: { interaction: string; response: string; execution: string; verification: string; localArtifactVerification?: string; verificationScope?: string | null };
  authorization?: { kind: "conversation_exact"; state: "active" | "revoked" | "expired" | "exhausted"; grantId: string; expiresAt: string; remaining: number; maxUses: number; scope: string };
  choiceLabel?: string | null;
  providerSource?: "original" | "agentroom" | null;
  identity?: {
    label: string;
    authentication: "none" | "bearer";
    identityVerified: boolean;
  };
  id: string;
  version: number;
  title: string;
  summary: string;
  preview: unknown;
  choices: { key: string; label: string }[];
  state: string;
  decision: { choice: string; decidedAt: string; basis?: "owner" | "grant" } | null;
  deliveryState: string | null;
  actionState: string | null;
  verificationState: string | null;
};
export type GroupAvatar = { kind: "preset"; icon: "room" | "spark" | "code" | "compass" | "leaf" | "coffee"; color: "teal" | "blue" | "violet" | "orange" | "rose" } | { kind: "image"; dataUrl: string };
export type ThreadSummary = {
  conversationPreferenceKey?: string;
  conversationPreferenceReady?: boolean;
  taskTeam?: { sourceThreadId: string; sourceMessageId: string | null; runIds: string[]; finishedAt?: string; outcome?: "completed" | "partial" };
  id: string;
  title: string;
  status: Status;
  summary: string;
  updatedAt: string;
  kind?: "direct" | "group";
  memberIds?: string[];
  groupAvatar?: GroupAvatar | null;
  version?: number;
  lastMessage?: { text: string; contactId?: string } | null;
  pendingApprovals?: number;
  attentionKind?: Exclude<import("./desktop-contract").PersonalNotificationKind, "result"> | null;
  unreadCount?: number;
  readSequence?: number;
  readBaseline?: number;
  readHeadMessageId?: string;
};
export type Thread = ThreadSummary & {
  localTextSendClientIds?: string[];
  attentionTargets?: import("./desktop-contract").PersonalNotificationTarget[];
  purpose?: string;
  sharedAgent?: unknown;
  federatedAgentScope?: unknown;
  creation?: CreationState;
  createdAt: string;
  messages: Message[];
  runs: Run[];
  artifacts: Artifact[];
  decisions: Decision[];
  events: { id: string; type: string; text: string; createdAt: string }[];
  responsePolicies?: Record<string, ResponsePolicy>;
  allowSilence?: boolean | null;
};
export type Connection = {
  id: string;
  name: string;
  type: "a2a" | "mcp";
  url: string;
  node?: { id: string; name: string; agentId: string; origin: string; taskIdScheme: "messageId" };
  nativeService?: boolean;
  status?: string;
  capabilities?: unknown;
  nango?: { integrationId: string; expiresAt: string };
  error?: string;
  auth?: {
    type: "none" | "bearer";
    configured: boolean;
    identityVerified: boolean;
  };
};
export type Memory = { id: string; text: string; createdAt: string };
export type ResponsePolicy = "auto" | "mention" | "always" | "manual";
export type AgentInfo = {
  model: string | null; provider: string | null; thinking: string | null; source: string; checkedAt: string | null;
  quota: { status: "available" | "unavailable"; provider?: string | null; source: string; checkedAt: string | null; stale?: boolean; reason: string | null;
    windows: { remainingPercent: number; windowMinutes: number | null; resetsAt: string | null }[];
    credits: { unlimited: boolean; balance: string | null } | null };
};
export type AgentOrigin = "local" | "remote-device" | "friend" | "service";
export type AgentUsage = { checkedAt: string; days: { date: string; tokens: number }[] };
export type AgentCardDetails = {
  description: string;
  harness: "codex" | "pi";
  color: AgentAvatar["palette"];
  icon: "auto" | "spark" | "code" | "research" | "write" | "compass" | "brain" | "person";
};

export type Contact = {
  taskTeamIdentity?: string;
  agentInfo?: AgentInfo;
  a2aCard?: { name: string; description: string; noteActions?: true; skills: { name: string; description: string; examples: string[] }[] };
  agentOrigin?: AgentOrigin | null;
  localCodexAccount?: { plan: string | null; historyAvailable: boolean } | null;
  systemRole?: "guide";
  externalGuest?: boolean; groupLegacy?: boolean;
  avatar?: AgentAvatar | null;
  card?: AgentCardDetails & { avatar: AgentAvatar | null };
  avatarActivity?: AvatarActivity;
  followsDeviceAvatar?: boolean;
  presence?: Presence | null;
  chatBackend?: { type: "local"; localAgentId: LocalAgentId } | null;
  connectionType?: "a2a" | "mcp" | null;
  acceptsChatFiles?: boolean;
  id: string; kind: "agent" | "human"; name: string; handle: string;
  sourceName?: string; nameSource?: "provider" | "custom";
  description: string; instructions: string; color: string; version: number;
  icon?: string; avatarAgent?: LocalAgentId | "agentroom"; avatarService?: import("./desktop-contract").PersonalServiceId; avatarDataUrl?: string; configuration?: AgentConfiguration; profile?: AgentProfile | null; execution?: ExecutionSnapshot | null; configurationError?: string;
  discovered?: boolean; added?: boolean; providerName?: string;
  federatedVisibility?: "shareable" | "private";
  federatedVisibilityVersion?: number;
  binding: { type: "local"; localAgentId: LocalAgentId } | { type: "connection"; connectionId: string } | null;
  availability: "self" | "ready" | "unsupported" | "not_installed" | "login_required" | "disconnected" | "local_only" | "configuration_required";
  availabilityReason?: string;
};
export type Approval = Decision & {
  threadId: string; threadTitle: string; contact: Contact | null;
  source?: { label: string; name: string | null; connectionId: string | null; botId: string | null; requestText: string | null; threadKind: "direct" | "group" | "task";
    matrix?: { roomId: string; requesterMxid: string } };
};
export type Bootstrap = {
  friendsAccountReady?: boolean;
  workspace?: { onboardingCompleted: boolean; displayName: string; guideContactId?: string; guide?: { contactId: string; threadId: string; agentId: LocalAgentId | null; providerName: string | null; reason: string; executionVerified: false; communityWelcome?: true } | null };
  threads: ThreadSummary[];
  connections: Connection[];
  memories: Memory[];
  settings: { im?: IMSettings; defaultMode: Mode; codexAvailable: boolean; localAgentId?: LocalAgentId };
  runtime?: Record<string, unknown>;
};

export type OnboardingSource = { id: string; kind: "role" | "group" | "message" | "memory"; targetId: string; label: string; text?: string; description?: string; instructions?: string; handle?: string };
export type OnboardingContext = { sources: OnboardingSource[]; counts: { roles: number; groups: number; memories: number }; scope: { includeRecentMessages: boolean; includeMemories: boolean; privateMessages: boolean }; truncation: { omitted: number; clipped: number; characterBudget: number } };
export type RoleSuggestion = { id: string; name: string; handle: string; description: string; instructions: string; rationale: string; sourceIds: string[]; groupIds: string[]; color: string; avatar?: AgentAvatar; contactId?: string };
export type OnboardingJob = OnboardingContext & { id: string; threadId: string; agentId: LocalAgentId; status: "queued" | "probing" | "analyzing" | "completed" | "failed" | "interrupted" | "cancelled"; goal: string; cancelPending?: boolean; stopUnconfirmed?: boolean; createdAt: string; updatedAt: string; executionSnapshot: ExecutionSnapshot; probe: { status: "pending" | "passed"; testedAt?: string }; suggestions: RoleSuggestion[]; habits: { text: string; sourceIds: string[]; inferred: true }[]; error?: string };

export type WorkspaceArtifact = { id: string; title: string; kind: 'document' | 'website'; status: string; headRevisionId: string | null; currentRevisionId: string | null; deliveredRevisionId?: string | null; acceptedRevisionId: string | null; materializationState: string; version: number; createdAt: string; updatedAt: string; origin?: { threadId: string; messageId: string; threadTitle: string } };
export type ArtifactRevision = { id: string; artifactId: string; parentRevisionId: string | null; state: string; files: Record<string, { sha256: string; size: number }>; createdAt: string; documentPresentation?: { entryPath: string | null; paths: string[] } };
export type ArtifactLink = { version?: number; id: string; artifactId: string; threadId: string; revisionId: string; follow: boolean; paths: string[]; audienceIds: string[]; state: string };
export type CreationProposal = { id: string; title: string; kind: string; goal: string; artifactId: string | null; baseRevisionId: string | null; messageId: string; state: string; version: number; error?: string; workId?: string; audienceIds: string[]; sourceNames: string[]; readPaths: string[]; publishPaths: string[]; participants: { contactId: string; localAgentId: string; contactSnapshot: { name: string }; executionSnapshot: ExecutionSnapshot }[]; contributors: { contactId: string; task: string; notes: string; writePaths: string[]; dependsOnContacts: string[] }[] };
export type Collaboration = { id: string; title: string; status: string; threadId: string; artifactId: string | null; finalRevisionId?: string; error?: string; finalChecks?: { passed: boolean; errors: string[]; scope: string }; previewChecks?: { passed: boolean; errors: string[] }; steps: { id: string; runIds?: string[]; contributionId?: string; contactId: string; task: string; status: string; error?: string; submittedRevisionId?: string; summary?: string }[] };
export type CapabilityRequest = { workId?: string; id: string; capability: string; reason: string; state: string; version: number; artifactId: string | null; revisionId: string | null; paths: string[]; contactId: string; requestedBy: string; audienceIds: string[] };
export type CreationState = { proposals: CreationProposal[]; collaborations: Collaboration[]; links: ArtifactLink[]; permissionRequests: CapabilityRequest[]; toolActivity: { id: string; name: string; contactId: string; state: string; ok?: boolean; createdAt: string }[] };
export type ArtifactDetail = { artifact: WorkspaceArtifact; revisions: ArtifactRevision[]; links: ArtifactLink[]; contributions: { id: string; contactId: string; runId: string; revisionId?: string; state: string; summary?: string; createdAt: string }[]; collaborations: Collaboration[]; permissions: CapabilityRequest[]; ownerOperations: { id: string; action: string; state: string }[] };

export type OwnerCollaboration = Collaboration & { messages?: { text: string; fromContactId?: string; kind?: string }[]; runs: Run[] };
