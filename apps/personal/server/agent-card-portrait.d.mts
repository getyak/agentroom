import type { AgentAvatar } from "./agent-avatar.mjs";

export const portraitColors: Record<AgentAvatar["palette"], string>;
export function robotPortrait(config: AgentAvatar): { toDataUri(): string; toString(): string };
