import type { Contact } from "./types";

export type ContactPresenceInput = Partial<Pick<Contact, "kind" | "presence" | "agentOrigin" | "binding" | "chatBackend" |
  "avatarService" | "avatarActivity" | "availability" | "configurationError" | "availabilityReason" | "providerName">>;

const statusLabels = {
  online: "在线", working: "正在处理", waiting: "等待你处理", reconnecting: "正在重连", offline: "离线",
  attention: "需要检查", configured: "配置可用", unknown: "", "local-only": "本地联系人",
};
export function contactPresenceBadge(state?: string | null): { state: "online" | "offline"; label: string } | undefined {
  if (state === "online" || state === "offline") return { state, label: statusLabels[state] };
  return undefined;
}

const readinessLabels = {
  configuration_required: "需要完善配置", not_installed: "尚未安装", login_required: "需要登录",
  unsupported: "暂不支持执行", disconnected: "连接已移除",
};
type ContactStatus = {
  kind: keyof typeof statusLabels;
  label: string;
  deviceName?: string;
  lastSeenAt?: string;
  detail?: string;
};

export function contactStatus(contact: ContactPresenceInput): ContactStatus {
  if (contact.kind === "human") return { kind: "local-only", label: statusLabels["local-only"] };

  const p = contact.presence;
  const local = contact.binding?.type === "local" || contact.chatBackend?.type === "local";
  const device = contact.agentOrigin === "remote-device" || Boolean(p?.checkedAt) || !contact.kind;
  const native = !local && !device && (Boolean(contact.avatarService) || contact.agentOrigin === "local");
  const observed = device || native || contact.agentOrigin === "service";
  const readiness = contact.availability && contact.availability in readinessLabels
    ? readinessLabels[contact.availability as keyof typeof readinessLabels] : undefined;
  const activity = contact.avatarActivity?.state;
  const workingCount = p?.running ?? 0;
  let kind: ContactStatus["kind"], label: string | undefined, detail: string | undefined;

  if (p?.state === "reconnecting" || (p?.state === "offline" && observed)) {
    kind = p.state;
    detail = p.reason;
  } else if (p?.state === "attention") {
    kind = "attention";
    label = observed && contact.availability === "disconnected" ? undefined : readiness;
    detail = p.reason || contact.configurationError || contact.availabilityReason;
  } else if (p?.state === "unknown" && (observed || local || p.reason)) {
    kind = "unknown";
    detail = p.reason;
  } else if ((p?.waiting ?? 0) > 0 || activity === "waiting") {
    kind = "waiting";
    if (device) label = "有待处理请求";
  } else if (workingCount > 0 || activity === "working" || activity === "thinking") {
    kind = "working";
    if (workingCount > 1) label = `正在处理 ${workingCount} 项任务`;
  } else if (p?.state === "online" && observed) {
    kind = "online";
    if (native) label = "服务在线";
  } else if (readiness && !observed) {
    kind = "attention";
    label = readiness;
    detail = contact.configurationError || contact.availabilityReason;
  } else if (local && contact.availability === "ready") {
    kind = "configured";
  } else {
    kind = "unknown";
    detail = p?.reason || (contact.availability === "ready" ? statusLabels.configured : undefined);
  }
  const lastSeenAt = p?.lastSeenAt && p.state !== "online" && Number.isFinite(Date.parse(p.lastSeenAt)) ? p.lastSeenAt : undefined;
  const deviceName = p?.deviceName || (local || native ? "本机" : contact.availability !== "disconnected" ? contact.providerName : undefined);
  return { kind, label: label ?? statusLabels[kind], detail, deviceName, lastSeenAt };
}

export function formatContactStatus(status: ContactStatus): string {
  return status.label && status.deviceName ? `${status.label} · ${status.deviceName}` : status.label;
}

export function presenceText(contact: ContactPresenceInput): string {
  return formatContactStatus(contactStatus(contact));
}

export function contactDescription(contact: Contact): string {
  const description = contact.description;
  if (contact.discovered && ["这台 Mac 上的助手", "本机上的助手"].includes(description ?? "") && contact.agentOrigin === "local") return "";
  if (contact.discovered && description === `${contact.presence?.deviceName} 上的助手` && contact.agentOrigin === "remote-device") return "";
  return description || (contact.kind === "human" ? "保存在此工作区的联系人" : "");
}
