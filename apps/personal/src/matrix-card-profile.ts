import { matrixCardImage, readMatrixAgentCard, type MatrixAgentCard } from "./matrix-contract";
import type { Contact } from "./types";

export function matrixCardText(value: string, limit: number) {
  return [...value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim()].slice(0, limit).join("");
}

export function matrixCardForAgent(contact: Contact, image?: string): MatrixAgentCard | undefined {
  const runtime = contact.binding?.type === "local" ? contact.binding.localAgentId : undefined;
  return readMatrixAgentCard({
    name: matrixCardText(contact.name, 80),
    description: matrixCardText(contact.card?.description || contact.description || contact.a2aCard?.description || "", 240),
    details: {
      portrait: {
        brand: contact.avatarAgent || runtime || contact.card?.harness || contact.avatarService,
        icon: contact.card?.icon || contact.icon,
        color: contact.card?.color || contact.color,
        avatar: contact.card ? contact.card.avatar : contact.avatar,
        image,
      },
      origin: contact.agentOrigin || (runtime ? "local" : contact.avatarService ? "service" : undefined),
      model: contact.agentInfo?.model ?? contact.execution?.model,
      provider: contact.agentInfo?.provider ?? contact.execution?.provider,
      skills: contact.a2aCard?.skills.slice(0, 3).map(skill => matrixCardText(skill.name, 40)),
    },
  });
}

export async function compactMatrixCardImage(value?: string) {
  if (!value || value.length > 683_000 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value)) return;
  const original = matrixCardImage(value);
  if (original) return original;
  try {
    const image = new Image();
    image.src = value;
    await image.decode();
    if (image.naturalWidth > 256 || image.naturalHeight > 256) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;
    for (const size of [48, 32, 24]) {
      const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const compact = matrixCardImage(canvas.toDataURL("image/png"));
      if (compact) return compact;
    }
  } catch { /* The branded or generated portrait remains available. */ }
}
