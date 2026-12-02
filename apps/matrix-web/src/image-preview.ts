export type ImagePreviewView = { state: 'loading' | 'unavailable' } | { state: 'ready'; url: string };
type PreviewRequest = { current: () => boolean; controller: AbortController; view: ImagePreviewView };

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
    request.controller.abort();
    if (request.view.state === 'ready') this.revokeURL(request.view.url);
    this.changed();
  }

  revalidate() {
    if (this.request && !this.request.current()) this.close();
  }

  async open(current: () => boolean, load: (signal: AbortSignal) => Promise<Blob>) {
    this.close();
    if (!current()) return;
    const request: PreviewRequest = { current, controller: new AbortController(), view: { state: 'loading' } };
    this.request = request;
    this.changed();
    const stillCurrent = () => {
      if (this.request !== request) return false;
      if (current()) return true;
      this.close();
      return false;
    };
    try {
      const thumbnail = await load(request.controller.signal);
      if (!stillCurrent()) return;
      request.view = { state: 'ready', url: this.makeURL(thumbnail) };
    } catch {
      if (!stillCurrent()) return;
      request.controller.abort();
      request.view = { state: 'unavailable' };
    }
    this.changed();
  }
}
