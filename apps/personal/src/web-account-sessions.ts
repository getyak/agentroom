const maximumSessions = 100;
const sessionId = /^[a-f0-9]{64}$/;

export type AccountSession = {
  id: string;
  platform: "browser" | "desktop";
  current: boolean;
  device?: unknown;
  createdAt?: string;
  expiresAt: string;
};

export function readAccountSessions(value: unknown, expectedCurrentSessionId?: string): AccountSession[] | undefined {
  if (!value || typeof value !== "object" || !("sessions" in value) || !Array.isArray(value.sessions)) return;
  const rows: AccountSession[] = value.sessions;
  if (rows.length > maximumSessions || rows.some(row => !row || typeof row.id !== "string" || !sessionId.test(row.id) ||
      typeof row.current !== "boolean" || !["browser", "desktop"].includes(row.platform) || typeof row.expiresAt !== "string" ||
      (row.createdAt !== undefined && typeof row.createdAt !== "string"))) return;
  if (new Set(rows.map(row => row.id)).size !== rows.length) return;
  const current = rows.filter(row => row.current);
  if (rows.length && (current.length !== 1 || current[0]?.platform !== "browser")) return;
  if (expectedCurrentSessionId !== undefined && current[0]?.id !== expectedCurrentSessionId) return;
  return rows;
}

const deviceTypes = {
  mac: "Mac",
  iphone: "iPhone",
  ipad: "iPad",
  browser: "浏览器",
  unknown: "未知的 AgentRoom 设备",
};

export function accountSessionDevice(session: AccountSession): {
  kind: keyof typeof deviceTypes;
  name: string;
  type?: string;
  reference: string;
} {
  const device = session.device;
  const kind = session.platform === "browser" ? "browser" :
    device && typeof device === "object" && "kind" in device &&
      (device.kind === "mac" || device.kind === "iphone" || device.kind === "ipad") ? device.kind : "unknown";
  const label = deviceTypes[kind];
  const registeredName = kind !== "unknown" && device && typeof device === "object" &&
    "kind" in device && device.kind === kind && "name" in device && typeof device.name === "string" &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(device.name) && new TextEncoder().encode(device.name).length <= 96
    ? device.name.trim() : "";
  return { kind, name: registeredName || label, type: registeredName ? label : undefined, reference: session.id.slice(0, 6).toUpperCase() };
}

export type SessionRevocation = { target: AccountSession; currentId: string; bound: boolean };

export function selectSessionRevocation(rows: AccountSession[] | undefined, targetId: string, bound: boolean): SessionRevocation | undefined {
  const currentId = rows?.find(row => row.current)?.id;
  const target = rows?.find(row => !row.current && row.id === targetId);
  if (currentId && target) return { target, currentId, bound };
}

export function confirmsSessionRevocation(rows: AccountSession[], attempt: SessionRevocation, writeConfirmed: boolean): boolean {
  return rows.some(row => row.current && row.id === attempt.currentId) && !rows.some(row => row.id === attempt.target.id) &&
    (writeConfirmed || attempt.bound && rows.length < maximumSessions);
}
