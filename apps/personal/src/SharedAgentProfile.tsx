import { Cpu, LockKeyhole, MessageCircle } from "lucide-react";
import type { ReactNode } from "react";
import { AgentShareGuideContent, type AgentShareGuide } from "./AgentShareOnboarding";
import { Avatar, type AvatarContact } from "./ContactAvatar";
import { AgentOriginTag } from "./AgentOriginTag";
import "./profile-cards.css";
import type { AgentAvatar, AgentCardDetails, Contact } from "./types";

export type SharedAgentCard = {
  name: string;
  description: string;
  onboarding?: AgentShareGuide;
  ownerName: string;
  audience: "public" | "friend" | "email";
  expiresAt?: number;
  requiresApproval?: boolean;
  profile?: Omit<AgentCardDetails, "description"> & {
    avatar?: AgentAvatar;
    model?: { name: string; provider: string; thinking?: string };
  };
};

const agentCardHarnessNames = { codex: "Codex", pi: "Pi" };

export function ownedAgentCardPortrait(contact: Contact): AvatarContact {
  const { card } = contact;
  return card ? { ...contact, color: card.color, icon: card.icon, avatarAgent: card.harness, avatar: card.avatar } : contact;
}

export function AgentCardIdentity({ contact, description, landing, preview = false, children }: {
  contact: AvatarContact; description?: string; landing?: boolean; preview?: boolean; children?: ReactNode;
}) {
  return <>
    <Avatar contact={contact} size="large" />
    <div className="im-agent-profile-copy">
      {landing ? <h1 dir="auto" data-testid="agent-share-name">{contact.name}</h1>
        : <h3 dir="auto" data-testid={preview ? "agent-card-preview-name" : "agent-card-name"}>{contact.name}</h3>}
      {description && <p dir="auto" className="agent-share-description" data-testid={preview ? "agent-card-preview-description" : "agent-share-description"}>{description}</p>}
      {children}
    </div>
  </>;
}

export function sharedAgentPortrait(card: Pick<SharedAgentCard, "name" | "profile">): AvatarContact {
  return {
    name: card.name,
    kind: "agent",
    color: card.profile?.color || "teal",
    avatarAgent: card.profile?.harness,
    icon: card.profile?.icon,
    avatar: card.profile?.avatar ?? null,
  };
}

export function SharedAgentProfile({ card, landing = false }: { card: SharedAgentCard; landing?: boolean }) {
  const model = card.profile?.model;
  return <article className="agent-shared-profile profile-card-surface" data-testid="agent-shared-profile">
    <header className="agent-share-identity profile-card-header">
      <AgentCardIdentity contact={sharedAgentPortrait(card)} description={card.description} landing={landing}>
        <p>{card.audience === "friend" && <AgentOriginTag origin="friend" />} {card.ownerName} 分享的 Agent</p>
      </AgentCardIdentity>
    </header>
    <div className="agent-shared-facts">
      <span><MessageCircle size={14} aria-hidden="true" />文字对话</span>
      {card.profile && <span><Cpu size={14} aria-hidden="true" />{agentCardHarnessNames[card.profile.harness]}</span>}
      <span><LockKeyhole size={14} aria-hidden="true" />{card.audience === "public" ? "首次对话需审批" : "仅限获邀账号"}</span>
    </div>
    <AgentShareGuideContent guide={card.onboarding} />
    {model && <dl className="agent-shared-model" data-testid="agent-shared-model">
      <div><dt>公开模型</dt><dd>{model.name}</dd></div>
      <div><dt>提供商</dt><dd>{model.provider}</dd></div>
      {model.thinking && <div><dt>思考深度</dt><dd>{model.thinking}</dd></div>}
    </dl>}
  </article>;
}
