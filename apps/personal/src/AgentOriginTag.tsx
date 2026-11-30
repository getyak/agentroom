import { Globe, Laptop, Monitor, Users } from "lucide-react";
import type { AgentOrigin } from "./types";
import "./agent-origin-tag.css";

const sources = {
  local: { label: "本机", Icon: Laptop },
  "remote-device": { label: "远程设备", Icon: Monitor },
  friend: { label: "好友", Icon: Users },
  service: { label: "外部服务", Icon: Globe },
} as const;

export function AgentOriginTag({ origin, deviceName }: { origin?: AgentOrigin | null; deviceName?: string }) {
  if (!origin) return null;
  const { label, Icon } = sources[origin];
  return <span className="agent-origin-tag" data-origin={origin} data-testid="agent-origin-tag">
    <Icon size={12} aria-hidden="true" />{label}
    {origin === "remote-device" && deviceName && <span className="agent-origin-device" title={deviceName}>{deviceName}</span>}
  </span>;
}
