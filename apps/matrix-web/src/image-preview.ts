export type ImagePreviewView = { state: 'loading' | 'unavailable' } | { state: 'ready'; url: string };
type ImageProof = (signal: AbortSignal) => Promise<() => number>;
type PreviewRequest = { current: () => boolean; controller: AbortController; view: ImagePreviewView;
  remaining?: () => number; refresh?: ReturnType<typeof setTimeout>; expiry?: ReturnType<typeof setTimeout> };

export class ImagePreview {
  private request?: PreviewRequest;
  private readonly changed: () => void;
  private readonly makeURL: (blob: Blob) => string;
  private readonly revokeURL: (url: string) => void;

  constructor(changed: () => void, makeURL = (blob: Blob) => URL.createObjectURL(blob), revokeURL = (url: string) => URL.revokeObjectURL(url)) {
    this.changed = changed;
    this.makeURL = makeURL;
    this.revokeURL = revokeURL;
  }

  get view() { return this.request?.view; }

  close() {
    const request = this.request;
    if (!request) return;
    this.request = undefined;
    clearTimeout(request.refresh);
    clearTimeout(request.expiry);
    request.controller.abort();
    if (request.view.state === 'ready') this.revokeURL(request.view.url);
    this.changed();
  }

  revalidate() {
    if (this.request) this.stillCurrent(this.request);
  }

  private stillCurrent(request: PreviewRequest) {
    if (this.request !== request) return false;
    if (request.current() && (request.remaining?.() ?? 1) > 0) return true;
    this.close();
    return false;
  }

  private async authorize(request: PreviewRequest, proof: ImageProof) {
    const remaining = await proof(request.controller.signal);
    if (!this.stillCurrent(request)) return false;
    const delay = remaining();
    if (delay <= 0) { this.close(); return false; }
    request.remaining = remaining;
    clearTimeout(request.refresh);
    clearTimeout(request.expiry);
    request.expiry = setTimeout(() => { if (this.request === request) this.close(); }, delay);
    request.refresh = setTimeout(() => {
      if (this.stillCurrent(request)) void this.authorize(request, proof).catch(() => {
        if (this.request === request) this.close();
      });
    }, Math.max(1, Math.min(10_000, delay / 2)));
    return true;
  }

  async open(current: () => boolean, load: (signal: AbortSignal) => Promise<Blob>, proof?: ImageProof) {
    this.close();
    if (!current()) return;
    const request: PreviewRequest = { current, controller: new AbortController(), view: { state: 'loading' } };
    this.request = request;
    this.changed();
    try {
      const thumbnail = await load(request.controller.signal);
      if (!this.stillCurrent(request)) return;
      if (proof && !await this.authorize(request, proof)) return;
      if (!this.stillCurrent(request)) return;
      request.view = { state: 'ready', url: this.makeURL(thumbnail) };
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
