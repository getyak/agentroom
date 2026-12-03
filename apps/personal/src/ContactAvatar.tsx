import { humanAvatarUrl } from "./human-avatar";
import { useState, type CSSProperties } from "react";
import { robotAvatarUrl, defaultAgentAvatar, avatarPalettes, activityLabels, observeAvatar } from "./agent-avatar";
import "./contact-avatar.css";
import "./agent-avatar.css";
import { Brain, Code2, Compass, FileText, PenLine, Search, Sparkles, SquareTerminal, UserRound } from "lucide-react";
import codexIcon from "@agentstudio/brand/assets/chatgpt.png";
import claudeIcon from "@agentstudio/brand/assets/claude.png";
import piIcon from "@agentstudio/brand/assets/pi.svg";
import geminiIcon from "@agentstudio/brand/assets/gemini.png";
import opencodeIcon from "@agentstudio/brand/assets/opencode.png";
import grokIcon from "@agentstudio/brand/assets/grokbot.png";
import museIcon from "@agentstudio/brand/assets/muse-mark.png";
import cueIcon from "@agentstudio/brand/assets/cue.png";
import roomIcon from "@agentstudio/brand/assets/agentstudio.png";
import { contactPresenceBadge, contactStatus, type ContactPresenceInput } from "./contact-presence";
import { GroupAvatar } from "./GroupAvatar";
import type { AvatarActivity, Contact } from "./types";

export const avatarIcons = { auto: SquareTerminal, spark: Sparkles, code: Code2, research: Search, write: PenLine, compass: Compass, brain: Brain, person: UserRound };
export const avatarLabels: Record<string, string> = { auto: "助手头像", spark: "灵感", code: "代码", research: "研究", write: "写作", compass: "探索", brain: "思考", person: "伙伴" };
const agentImages: Record<string, string> = { agentroom: roomIcon, codex: codexIcon, claude: claudeIcon, pi: piIcon, gemini: geminiIcon, opencode: opencodeIcon, grokbot: grokIcon, muse: museIcon, dots: codexIcon, cue: cueIcon };
export type AvatarContact = Pick<Contact, "name" | "color" | "kind"> & ContactPresenceInput &
  Partial<Pick<Contact, "systemRole" | "icon" | "avatarAgent" | "avatarDataUrl" | "id" | "handle" | "discovered" | "avatar">>;

export type SyncedAgentAppearance = Pick<AvatarContact, "color" | "icon" | "avatar" | "avatarAgent" | "avatarService"> & { photo?: string };

export function friendPersonPortrait(code: string, name = ""): AvatarContact {
  return { id: code, name, kind: "human", color: "teal" };
}

export function syncedAgentPortrait(name: string, appearance?: SyncedAgentAppearance): AvatarContact {
  return { ...appearance, name, kind: "agent", color: appearance?.color ?? "teal" };
}

export function groupAvatarMembers(ids: readonly string[] | undefined, contacts: readonly AvatarContact[]): AvatarContact[] {
  const people = new Map(contacts.map(contact => [contact.id, contact]));
  return [...new Set(ids)].slice(0, 9).map(id => people.get(id) || { id, name: id === "self" ? "我" : "成员", kind: "human", color: "teal" });
}

export function Avatar({ contact, group, members = [], embedded = false, activity, size = "" }: { contact?: AvatarContact; members?: readonly AvatarContact[]; embedded?: boolean; activity?: AvatarActivity; group?: boolean; size?: string }) {
  const [failedImage, setFailedImage] = useState<string>();
  if (group) {
    const peer = members.find(member => member.id !== "self") || members[0];
    return <GroupAvatar size={size} peer={peer ? <Avatar contact={peer} embedded /> : undefined} members={members.slice(0, 9).map((member, index) => <Avatar key={member.id || index} contact={member} embedded />)} />;
  }
  const agent = contact?.avatarAgent || (contact?.binding?.type === "local" ? contact.binding.localAgentId : null);
  const Icon = avatarIcons[(contact?.icon || "auto") as keyof typeof avatarIcons] || SquareTerminal;
  const automatic = !contact?.icon || contact.icon === "auto";
  const botImage = contact?.avatarDataUrl && contact.avatarDataUrl !== failedImage && contact.avatarDataUrl.length <= 683_000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(contact.avatarDataUrl) ? contact.avatarDataUrl : undefined;
  const source = (contact?.systemRole === "guide" || contact?.id === "agentroom_roomie") ? "agentroom" : contact?.kind === "agent" && automatic ? botImage ? "bot" : agent || contact.avatarService : undefined;
  const providerImage = source === "agentroom" ? roomIcon : source === "bot" ? botImage : source && agentImages[source];
  const generated = contact?.systemRole !== "guide" && contact?.id !== "agentroom_roomie" && contact?.kind === "agent" && automatic ? contact.avatar || ((!providerImage || (contact.id && !contact.discovered && !contact.avatarService && contact.avatar !== null)) ? defaultAgentAvatar(contact) : null) : null;
  const human = contact?.kind === "human";
  const image = human ? humanAvatarUrl(contact) : generated ? robotAvatarUrl(generated) : providerImage;
  const status = !embedded && !activity && contact?.kind === "agent" && (contact.presence?.state || contact.availability)
    ? contactStatus(contact) : undefined;
  const badge = !embedded && !activity ? contactPresenceBadge(contact?.presence?.state) : undefined;
  const noLiveActivity = status && ["offline", "reconnecting", "unknown"].includes(status.kind);
  const live = embedded || noLiveActivity ? { state: "idle" as const } : activity || contact?.avatarActivity ||
    { state: status?.kind === "waiting" ? "waiting" as const : status?.kind === "working" ? "working" as const : "idle" as const };
  const state = live.state === "completed" && (!live.completedAt || Date.now() - Date.parse(live.completedAt) > 5000) ? "idle" : live.state;
  const stateMark = state === "completed" ? "✓" : state === "queued" ? "·"
    : state === "attention" && status?.kind !== "attention" ? "?" : state === "waiting" && !status ? "!" : undefined;
  const statusText = [badge?.label, !embedded && state !== "idle" && activityLabels[state]].filter(Boolean).join(" · ");
  const palette = generated ? avatarPalettes[generated.palette] : avatarPalettes[(contact?.color || "blue") as keyof typeof avatarPalettes] || avatarPalettes.blue;
  const variables = { "--avatar-accent": palette.color, "--avatar-soft": palette.soft } as CSSProperties;
  return <span ref={embedded ? undefined : observeAvatar} className={`im-avatar ${contact?.color || "blue"} ${size} ${embedded ? "im-group-member" : ""} ${contact?.kind === "agent" ? "im-avatar-agent" : ""} ${human ? "im-avatar-human" : generated ? "im-avatar-robot" : image ? `im-avatar-brand im-avatar-${source}` : !contact ? "im-avatar-group" : ""}`} data-testid={embedded ? "im-group-member-avatar" : "im-avatar"} data-member-id={embedded ? contact?.id : undefined} style={variables} data-activity={state} data-motion={embedded || generated?.motion === false ? "off" : "on"} title={statusText} data-avatar-source={human ? "person" : generated ? "bottts" : image ? source : !contact ? "notes" : automatic || contact.kind === "human" ? "initials" : "custom"} role="img" aria-label={statusText ? `${contact?.name}：${statusText}` : contact?.name || "资料"}>
    {!embedded && contact?.kind === "agent" && <span className="im-avatar-orbit" aria-hidden="true" key={`${state}-${live.runId || "preview"}`} />}
    {!contact ? <FileText size={23} strokeWidth={1.6} /> : image ? <img src={image} alt="" draggable={false} onError={botImage && image === botImage ? () => setFailedImage(botImage) : undefined} data-testid="im-avatar-image" /> : <Icon size={23} strokeWidth={1.8} />}
    {!embedded && contact?.kind === "agent" && stateMark && <span className="im-avatar-state-mark" aria-hidden="true">{stateMark}</span>}
    {badge && <span className="im-presence-dot" data-testid="im-presence-dot" data-state={badge.state} data-status={badge.state} aria-hidden="true" />}
  </span>;
}
