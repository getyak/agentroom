import type { DesktopUpdate } from "@agentstudio/personal/desktop-contract";
import type { UpdateRelease } from "./update-release";

const pollInterval = 4 * 60 * 60_000;
const waitInterval = 10_000;
type CandidateFile = { path: string; discard(): void };
type UpdaterOptions = {
  version: string;
  enabled: boolean;
  find(): Promise<UpdateRelease | undefined>;
  download(release: UpdateRelease, signal: AbortSignal): Promise<CandidateFile>;
  saveDownload(release: UpdateRelease, signal: AbortSignal): Promise<void>;
  install(release: UpdateRelease, file: CandidateFile, signal: AbortSignal, preparing: () => void): Promise<"busy" | "installing">;
  changed(state: DesktopUpdate): void;
  waitMs?: number;
};

export class DesktopUpdater {
  private state: DesktopUpdate;
  private candidate?: UpdateRelease;
  private file?: CandidateFile;
  private checkJob?: Promise<void>;
  private updateJob?: Promise<void>;
  private cancellation?: AbortController;
  private poll?: ReturnType<typeof setInterval>;
  private startup?: ReturnType<typeof setTimeout>;
  private wait?: ReturnType<typeof setTimeout>;
  private closed = false;
  private lastCheck = 0;

  constructor(private readonly options: UpdaterOptions) {
    this.state = { phase: options.enabled ? "idle" : "unsupported", currentVersion: options.version };
  }

  snapshot() { return this.state; }

  start() {
    if (!this.options.enabled || this.startup || this.closed) return;
    this.startup = setTimeout(() => void this.check(), 20_000);
    this.poll = setInterval(() => void this.check(), pollInterval);
    this.startup.unref();
    this.poll.unref();
  }

  check(manual = false): Promise<void> {
    if (this.checkJob) return this.checkJob;
    if (!this.options.enabled || this.closed || this.updateJob || this.state.phase === "waiting" || this.state.phase === "installing") return Promise.resolve();
    if (!manual && Date.now() - this.lastCheck < 30 * 60_000) return Promise.resolve();
    this.lastCheck = Date.now();
    this.checkJob = this.checkOnce(manual).finally(() => { this.checkJob = undefined; });
    return this.checkJob;
  }

  action(version: string) {
    const candidate = this.candidate;
    if (this.closed || !candidate || candidate.version !== version || this.state.phase === "installing") return;
    if (this.updateJob || !["available", "error"].includes(this.state.phase)) return;
    this.cancellation = new AbortController();
    void this.run(candidate, this.cancellation.signal);
  }

  async postpone(version: string) {
    if (this.state.phase !== "waiting" || version !== this.candidate?.version) return;
    this.cancellation?.abort();
    clearTimeout(this.wait);
    await this.updateJob;
    this.publish("available");
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.startup);
    clearInterval(this.poll);
    clearTimeout(this.wait);
    this.cancellation?.abort();
    this.file?.discard();
  }

  private async checkOnce(manual: boolean) {
    if (manual && !this.candidate) this.publish("checking");
    try {
      const next = await this.options.find();
      if (this.closed || this.updateJob || this.state.phase === "waiting" || this.state.phase === "installing") return;
      const sameCandidate = next?.version === this.candidate?.version && next?.manual === this.candidate?.manual &&
        next?.archive.url === this.candidate?.archive.url && next?.archive.sha256 === this.candidate?.archive.sha256;
      if (!manual && sameCandidate && this.state.phase === "downloaded") return;
      if (!sameCandidate) {
        this.file?.discard();
        this.file = undefined;
      }
      this.candidate = next;
      this.publish(next ? "available" : manual ? "checked" : "idle");
    } catch {
      if (manual && !this.candidate) this.publish("check-error");
    }
  }

  private run(candidate: UpdateRelease, signal: AbortSignal) {
    if (signal.aborted || this.closed) return;
    this.updateJob = this.update(candidate, signal).finally(() => { this.updateJob = undefined; });
    return this.updateJob;
  }

  private async update(candidate: UpdateRelease, signal: AbortSignal) {
    try {
      if (candidate.manual) {
        this.publish("downloading");
        await this.options.saveDownload(candidate, signal);
        if (!signal.aborted) this.publish("downloaded");
        return;
      }
      if (!this.file) {
        this.publish("downloading");
        const file = await this.options.download(candidate, signal);
        if (signal.aborted) { file.discard(); return; }
        this.file = file;
      }
      const result = await this.options.install(candidate, this.file, signal, () => this.publish("preparing"));
      if (signal.aborted) return;
      if (result === "busy") {
        this.publish("waiting");
        this.wait = setTimeout(() => void this.run(candidate, signal), this.options.waitMs ?? waitInterval);
        this.wait.unref();
      } else {
        this.publish("installing");
      }
    } catch {
      if (signal.aborted) return;
      this.publish("error", this.file ? "更新未能完成，点击重试" : "下载或校验失败，点击重试");
    }
  }

  private publish(phase: DesktopUpdate["phase"], detail?: string) {
    const targetVersion = this.candidate?.version;
    const manual = this.candidate?.manual ?? false;
    if (this.closed || (phase === this.state.phase && detail === this.state.detail &&
        targetVersion === this.state.targetVersion && manual === this.state.manual)) return;
    this.state = { phase, currentVersion: this.options.version, targetVersion, manual, detail };
    this.options.changed(this.state);
  }
}
