import type { ReceivedAgentInvitation, ReceivedAgentStatus } from "./received-agent-api";

type AccessFields = Pick<ReceivedAgentInvitation, "status" | "expiresAt" | "shareExpiresAt" | "requiresApproval" | "shareExpired" | "url" | "conversationId">;
type GuestAccess = { status: ReceivedAgentStatus; action?: "chat" | "access"; expiresAt?: number; shareExpired?: true; waitsForFirstApproval?: true };

function validExpiry(value: AccessFields["expiresAt"]): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

export function receivedAgentAccess(invitation: AccessFields, now: number): GuestAccess {
  const deadline = Math.min(...[invitation.expiresAt, invitation.shareExpiresAt].filter(validExpiry));
  const shareExpired = invitation.shareExpired === true || validExpiry(invitation.shareExpiresAt) && invitation.shareExpiresAt <= now;
  const waitsForFirstApproval = invitation.requiresApproval === true && !validExpiry(invitation.expiresAt);
  const status = shareExpired || (invitation.status === "accepted" && deadline <= now) ? "expired" : invitation.status;
  const canOpen = Boolean(invitation.url && invitation.conversationId);
  const action = !canOpen ? undefined : status === "accepted" ? "chat" :
    ["awaiting_approval", "denied", "expired"].includes(status) ? "access" : undefined;
  return { status, ...(action && { action }), ...(status === "accepted" && !waitsForFirstApproval && Number.isFinite(deadline) && { expiresAt: deadline }),
    ...(shareExpired && { shareExpired }), ...(waitsForFirstApproval && { waitsForFirstApproval }) };
}

export function nextReceivedAgentExpiry(invitations: readonly AccessFields[], now: number) {
  let next: number | undefined;
  for (const invitation of invitations) {
    if (invitation.shareExpired === true) continue;
    const deadlines = invitation.status === "accepted" ? [invitation.expiresAt, invitation.shareExpiresAt] : [invitation.shareExpiresAt];
    for (const expiry of deadlines) {
      if (validExpiry(expiry) && expiry > now && (next === undefined || expiry < next)) next = expiry;
    }
  }
  return next;
}
