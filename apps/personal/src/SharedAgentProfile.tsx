import { Cpu, LockKeyhole, MessageCircle } from "lucide-react";
import { Avatar, type AvatarContact } from "./ContactAvatar";
import { AgentOriginTag } from "./AgentOriginTag";
import "./profile-cards.css";
import type { AgentAvatar } from "./types";

export type SharedAgentCard = {
  name: string;
  description: string;
  ownerName: string;
  audience: "public" | "friend" | "email";
  expiresAt?: number;
  requiresApproval?: boolean;
  profile?: {
    harness: "codex" | "pi";
    color: string;
    icon: string;
    avatar?: AgentAvatar;
    model?: { name: string; provider: string; thinking?: string };
  };
};

const harnesses = { codex: "Codex", pi: "Pi" };

export function sharedAgentPortrait(card: SharedAgentCard): AvatarContact {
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
      <Avatar contact={sharedAgentPortrait(card)} size="large" />
      <div><div className="agent-title-with-origin">
        {landing ? <h1 data-testid="agent-share-name">{card.name}</h1> : <h3>{card.name}</h3>}
        {card.audience === "friend" && <AgentOriginTag origin="friend" />}
      </div>
        <p>{card.ownerName} 分享的 Agent</p></div>
    </header>
    {card.description && <p className="agent-share-description" data-testid="agent-share-description">{card.description}</p>}
    <div className="agent-shared-facts">
      <span><MessageCircle size={14} aria-hidden="true" />文字对话</span>
      {card.profile && <span><Cpu size={14} aria-hidden="true" />{harnesses[card.profile.harness]}</span>}
      <span><LockKeyhole size={14} aria-hidden="true" />{card.audience === "public" ? "首次对话需审批" : "仅限获邀账号"}</span>
    </div>
    {model && <dl className="agent-shared-model" data-testid="agent-shared-model">
      <div><dt>公开模型</dt><dd>{model.name}</dd></div>
      <div><dt>提供商</dt><dd>{model.provider}</dd></div>
      {model.thinking && <div><dt>思考深度</dt><dd>{model.thinking}</dd></div>}
    </dl>}
  </article>;
}
