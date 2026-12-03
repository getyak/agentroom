import { RequestError } from "./api";

export type PairedRunner = {
  id: string;
  name: string;
  platform: "darwin" | "linux" | "wsl2";
  harness: "codex" | "pi";
  ready: boolean;
  status: "waiting" | "ready" | "offline" | "stopped" | "configuration_changed" | "stop_unconfirmed" | "revoked";
  lastSeenAt: string | null;
  revoked: boolean;
};

export async function pairedRunnerAction<T>(actorCode: string | undefined, action: string,
  fields: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(8_000);
  const response = await fetch("/api/agent-runner", {
    method: "POST", credentials: "same-origin", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...fields, action, actorCode }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    throw new RequestError(payload?.error?.message || "暂时无法连接本机运行器。", payload?.error?.code || "request_failed", response.status);
  }
  return payload as T;
}

export async function readPairedRunnerCatalog(actorCode?: string, signal?: AbortSignal) {
  return (await pairedRunnerAction<{ runners: PairedRunner[] }>(actorCode, "state", {}, signal)).runners;
}

const harnessName = { codex: "Codex", pi: "Pi" };
export const pairedRunnerPlatformName: Record<PairedRunner["platform"], string> = { darwin: "macOS", linux: "Linux", wsl2: "Windows（WSL 2）" };
const runnerStatus = { waiting: "等待首次启动", ready: "在线 · 就绪", offline: "离线", stopped: "已停止",
  configuration_changed: "本机配置待检查", stop_unconfirmed: "本机进程停止未确认", revoked: "已撤销" };
export const pairedRunnerStatusLabel = (runner: PairedRunner) => runnerStatus[runner.status];
export const pairedRunnerSummary = (runner: PairedRunner) =>
  `${pairedRunnerPlatformName[runner.platform]} · ${harnessName[runner.harness]} · ${pairedRunnerStatusLabel(runner)}`;
