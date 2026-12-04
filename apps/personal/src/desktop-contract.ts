// Pure types shared by the bundled renderer and its narrow Electron preload.
// Credentials, filesystem APIs and arbitrary network destinations are not exposed.
import type { MatrixBridge } from "./matrix-contract";
import type { FriendShareTarget } from "./friend-share-links";

export type FriendsProviderResult = { state: string } & (
  { receipt: string; status?: "email-required" } | { status: "cancelled" | "email-required" | "failed" }
);
export type ReceivedAgentCardOpen = { actorCode: string; conversationId: string; url: string; openReadVersion?: number };

export type DesktopCommand = "new" | "search" | "settings";
export type DesktopMethod = "GET" | "POST" | "DELETE";
export type PersonalServiceId = "grokbot" | "muse" | "dots" | "cue";
export type NativeIntegrationRequest =
  | { kind: "services" }
  | { kind: "connect"; serviceId: PersonalServiceId }
  | { kind: "progress" | "cancel"; flowId: string }
  | { kind: "choose"; flowId: string; choiceId: string }
  | { kind: "submit"; flowId: string; value: string }
  | { kind: "open" | "remove" | "reconnect"; instanceId: string }
  | { kind: "local-login"; agentId: "codex" | "claude" }
  | { kind: "local-login-status" | "local-login-cancel"; flowId: string };
export type NativeIntegrationReply = {
  state: "catalog" | "waiting" | "choose" | "input" | "ready" | "failed" | "cancelled";
  flowId?: string;
  expiresAt?: string;
  message?: string;
  providers?: { id: PersonalServiceId; name: string; description: string }[];
  instances?: { id?: string; instanceId?: string; service?: PersonalServiceId; name: string; status?: string; canOpen?: boolean; hasCredentials?: boolean; connectionId?: string; avatarDataUrl?: string }[];
  connectionIds?: string[];
  actions?: { id: string; label: string }[];
  choices?: { id: string; label: string }[];
  label?: string;
  secret?: boolean;
  error?: string;
  link?: { label: string; url: string };
};
export type DesktopUpdate = {
  phase: "unsupported" | "idle" | "checked" | "checking" | "check-error" | "available" | "downloading" | "downloaded" | "waiting" | "preparing" | "installing" | "error";
  currentVersion: string;
  targetVersion?: string;
  manual?: boolean;
  detail?: string;
};
export type DesktopUpdateCommand = { kind: "state" } | { kind: "apply" | "postpone"; version: string };

export type ConversationNotificationMode = "default" | "attention" | "mute";
export type PersonalNotificationKind = "approval" | "decision" | "decision-recovery" | "input" | "message-input" | "recovery" | "work-recovery" | "result";
export type PersonalNotificationTarget = { kind: PersonalNotificationKind; threadId: string; id: string };
export type PersonalNotificationPreferences = { enabled: boolean; showName: boolean; modes: Record<string, ConversationNotificationMode> };
export type PersonalNotificationCommand =
  | { kind: "state" | "test" | "system-settings" }
  | { kind: "enabled" | "show-name"; value: boolean }
  | { kind: "mode"; threadId: string; value: ConversationNotificationMode };

export interface PersonalDesktopBridge extends Partial<MatrixBridge> {
  readonly platform: string;
  readonly version: string;
  readonly testMode?: boolean;
  update?(command: DesktopUpdateCommand): Promise<DesktopUpdate>;
  onUpdate?(listener: (state: DesktopUpdate) => void): () => void;
  chooseProject?(): Promise<{ cancelled: boolean }>;
  chooseExecutionProject?(): Promise<{ cancelled: boolean; projectId?: string }>;
  copyDeviceInvitation?(grantId?: string): Promise<void>;
  copyMatrixAccount?(mxid: string): Promise<void>;
  copyPlayInvitation?(input: { roomId: string; local: boolean }): Promise<void>;
  testWorkspace?(action: "enter" | "reset" | "leave"): Promise<{ restarting: boolean }>;
  request(input: {
    path: string;
    method: DesktopMethod;
    body?: unknown;
  }): Promise<{ status: number; body: unknown }>;
  onChanged(listener: (event?: { agentCardInbox?: boolean; friendsAccountChanged?: boolean; openAgentCardApprovals?: boolean }) => void): () => void;
  notifications?(command: PersonalNotificationCommand): Promise<PersonalNotificationPreferences>;
  onNotificationOpen?(listener: (target: PersonalNotificationTarget) => void): () => void;
  openFriendsSignIn?(state: string): Promise<FriendsProviderResult | null>;
  cancelFriendsSignIn?(state: string): Promise<void>;
  openReceivedAgentCard?(input: ReceivedAgentCardOpen): Promise<void>;
  onFriendShare?(listener: (target: FriendShareTarget) => void): () => void;
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  saveArtifact(id: string): Promise<{
    cancelled: boolean;
    fileName?: string;
    path?: string;
    sha256?: string;
  }>;
  artifactAction?(input: { kind: "reveal" | "export"; artifactId: string; revisionId?: string }): Promise<{ cancelled: boolean; path?: string }>;
  restart(): Promise<void>;
  nativeIntegration?(request: NativeIntegrationRequest): Promise<NativeIntegrationReply>;
}
