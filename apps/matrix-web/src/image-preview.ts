export type PreviewView<Display extends object> = { state: 'loading' | 'unavailable' } | ({ state: 'ready' } & Display);
export type BlobPreviewView = PreviewView<{ url: string }>;
type PreviewProof = (signal: AbortSignal) => Promise<() => number>;
type PreviewRequest<Display extends object> = { current: () => boolean; controller: AbortController; view: PreviewView<Display>;
  remaining?: () => number; refresh?: ReturnType<typeof setTimeout>; expiry?: ReturnType<typeof setTimeout> };

export class ScopedPreview<Loaded, Display extends object> {
  private request?: PreviewRequest<Display>;
  private readonly changed: () => void;
  private readonly present: (loaded: Loaded) => Display;
  private readonly dispose: (content: Display) => void;

  constructor(changed: () => void, present: (loaded: Loaded) => Display, dispose: (content: Display) => void = () => {}) {
    this.changed = changed;
    this.present = present;
    this.dispose = dispose;
  }

  get view() { return this.request?.view; }

  close() {
    const request = this.request;
    if (!request) return;
    this.request = undefined;
    clearTimeout(request.refresh);
    clearTimeout(request.expiry);
    request.controller.abort();
    if (request.view.state === 'ready') this.dispose(request.view);
    this.changed();
  }

  revalidate() {
    if (this.request) this.stillCurrent(this.request);
  }

  protected failMatching(matches: (display: Display) => boolean) {
    const request = this.request;
    if (!request || request.view.state !== 'ready' || !matches(request.view) || !this.stillCurrent(request)) return;
    const content = request.view;
    request.view = { state: 'unavailable' };
    request.remaining = undefined;
    clearTimeout(request.refresh);
    clearTimeout(request.expiry);
    request.controller.abort();
    this.dispose(content);
    this.changed();
  }

  private stillCurrent(request: PreviewRequest<Display>) {
    if (this.request !== request) return false;
    if (request.current() && (request.remaining?.() ?? 1) > 0) return true;
    this.close();
    return false;
  }

  private async authorize(request: PreviewRequest<Display>, proof: PreviewProof) {
    const remaining = await proof(request.controller.signal);
    if (request.controller.signal.aborted || !this.stillCurrent(request)) return false;
    const delay = remaining();
    if (delay <= 0) { this.close(); return false; }
    request.remaining = remaining;
    clearTimeout(request.refresh);
    clearTimeout(request.expiry);
    request.expiry = setTimeout(() => { if (this.request === request) this.close(); }, delay);
    request.refresh = setTimeout(() => {
      if (this.stillCurrent(request)) void this.authorize(request, proof).catch(() => {
        if (this.request === request && !request.controller.signal.aborted) this.close();
      });
    }, Math.max(1, Math.min(10_000, delay / 2)));
    return true;
  }

  async open(current: () => boolean, load: (signal: AbortSignal) => Promise<Loaded>, proof?: PreviewProof) {
    this.close();
    if (!current()) return;
    const request: PreviewRequest<Display> = { current, controller: new AbortController(), view: { state: 'loading' } };
    this.request = request;
    this.changed();
    try {
      const loaded = await load(request.controller.signal);
      if (!this.stillCurrent(request)) return;
      if (proof && !await this.authorize(request, proof)) return;
      if (!this.stillCurrent(request)) return;
      request.view = { ...this.present(loaded), state: 'ready' };
    } catch {
      if (!this.stillCurrent(request)) return;
      clearTimeout(request.refresh);
      clearTimeout(request.expiry);
      request.controller.abort();
      request.view = { state: 'unavailable' };
    }
    this.changed();
  }
}

export class BlobPreview extends ScopedPreview<Blob, { url: string }> {
  constructor(changed: () => void, makeURL = (blob: Blob) => URL.createObjectURL(blob), revokeURL = (url: string) => URL.revokeObjectURL(url)) {
    super(changed, blob => ({ url: makeURL(blob) }), ({ url }) => revokeURL(url));
  }

  fail(url: string) { this.failMatching(current => current.url === url); }
}
