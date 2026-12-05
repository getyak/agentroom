import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AudioLines, Download, File as FileIcon, ImageIcon, Paperclip, X } from "lucide-react";
import { Modal } from "./ConversationPanels";
import { VoiceRecording } from "./VoiceRecording";
import type { MatrixAction } from "./MatrixConversations";
import { matrixMediaLimit, type MatrixMedia, type MatrixSnapshot } from "./matrix-contract";

type MediaScope = { roomId: string; expectedAccount: string; expectedDeviceId: string };
type DraftMedia = MatrixMedia & { file: File; transactionId: string; sending?: boolean; failure?: string };

export function createMatrixMediaDrafts() {
  const drafts = new Map<string, DraftMedia>();
  const listeners = new Set<() => void>();
  return {
    read: (roomId: string) => drafts.get(roomId),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    write(roomId: string, draft?: DraftMedia) {
      if (draft && !drafts.has(roomId) && drafts.size >= 8) return false;
      if (draft) drafts.set(roomId, draft);
      else drafts.delete(roomId);
      for (const listener of listeners) listener();
      return true;
    },
  };
}

export type MatrixMediaDrafts = ReturnType<typeof createMatrixMediaDrafts>;


function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : fallback;
}

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function useMediaUrl(blob?: Blob) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) { setUrl(undefined); return; }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

export function MatrixMediaComposer({ scope, act, drafts, disabled, onSent, children }: {
  scope: MediaScope; act: MatrixAction; drafts: MatrixMediaDrafts; disabled: boolean; onSent(snapshot: MatrixSnapshot): void;
  children(parts: { tools: ReactNode; preview: ReactNode }): ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(scope.roomId));
  const status = draft?.sending ? "sending" : "idle";
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");
  const url = useMediaUrl(draft?.kind !== "file" ? draft?.file : undefined);

  function attach(file: File, duration?: number) {
    if (file.size > matrixMediaLimit) { setError("附件最多 20 MB。"); return; }
    const kind = /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(file.type) ? "image" :
      /^audio\/(webm|ogg|mpeg|mp4|wav|x-wav|aac|flac|x-m4a)(;|$)/.test(file.type) ? "audio" : "file";
    const saved = drafts.write(scope.roomId, { file, kind, name: file.name, mime: file.type, duration, size: file.size, transactionId: crypto.randomUUID() });
    setError(saved ? "" : "附件草稿过多，请先发送或移除其他会话中的附件。");
  }

  async function send() {
    const current = drafts.read(scope.roomId);
    if (!current || disabled || current.sending || recording) return;
    drafts.write(scope.roomId, { ...current, sending: true, failure: undefined });
    setError("");
    try {
      const { file, kind, name, mime, duration, transactionId } = current;
      const result = await act({ ...scope, action: "media-send", transactionId, media: { kind, name, mime, duration, bytes: await file.arrayBuffer() } });
      drafts.write(scope.roomId);
      onSent(result);
    } catch (error) {
      drafts.write(scope.roomId, { ...current, sending: false, failure: errorMessage(error, "附件发送失败，请重试") });
    }
  }

  return children({
    tools: <>
      <input ref={input} type="file" hidden data-testid="matrix-media-input" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file && !disabled && !draft && !recording) attach(file);
      }} />
      <button type="button" className="im-icon" title="添加图片或文件" aria-label="添加图片或文件" data-testid="matrix-attach"
        disabled={disabled || status !== "idle" || recording || Boolean(draft)} onClick={() => input.current?.click()}><Paperclip size={18} /></button>
      <VoiceRecording testId="matrix-record" disabled={disabled || status !== "idle" || Boolean(draft)}
        onFile={attach} onError={setError} onActivity={setRecording} />
    </>,
    preview: <>{draft && <div className="matrix-media-draft" data-testid="matrix-media-draft">
      {draft.kind === "image" && url ? <img src={url} alt="" /> : draft.kind === "audio" ? <AudioLines size={18} /> : <FileIcon size={18} />}
      <div className="matrix-media-label"><strong dir="auto">{draft.name}</strong>
        <small>{draft.duration === undefined ? formatSize(draft.file.size) : formatDuration(draft.duration)}</small>
        {draft.kind === "audio" && url && <audio src={url} controls preload="metadata" aria-label="试听语音" />}
      </div>
      <button type="button" className="im-icon" title="移除附件" aria-label="移除附件" data-testid="matrix-media-remove"
        disabled={status === "sending"} onClick={() => { drafts.write(scope.roomId); setError(""); }}><X size={17} /></button>
      <button type="button" className="im-primary" data-testid="matrix-media-send" disabled={disabled || status === "sending"}
        onClick={() => void send()}>{status === "sending" ? "发送中…" : draft.failure ? "重试附件" : "发送附件"}</button>
    </div>}
    {(error || draft?.failure) && <p className="im-error" role="alert">{error || draft?.failure}</p>}</>,
  });
}

export function MatrixMediaMessage({ media, eventId, scope, act }: {
  media: MatrixMedia; eventId: string; scope?: MediaScope; act: MatrixAction;
}) {
  const [blob, setBlob] = useState<Blob>();
  const [imageOpen, setImageOpen] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const url = useMediaUrl(blob);
  const canPreview = media.kind !== "file" && media.mime !== "application/octet-stream";
  const Icon = media.kind === "image" ? ImageIcon : media.kind === "audio" ? AudioLines : FileIcon;
  async function access(action: "media-preview" | "media-save") {
    if (!scope || busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    try {
      const result = await act({ ...scope, action, eventId });
      if (action === "media-preview") {
        if (!result.mediaData) throw new Error("无法读取附件");
        setBlob(new Blob([result.mediaData.bytes], { type: media.mime }));
      }
    } catch (error) { setError(errorMessage(error, "无法下载附件")); }
    finally { busy.current = false; setPending(false); }
  }
  const sizeOrDuration = media.duration !== undefined ? formatDuration(media.duration) : media.size !== undefined ? formatSize(media.size) : undefined;
  const fileType = media.kind === "file" ? media.name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() ?? "文件" : undefined;
  const label = <>
    <Icon size={18} aria-hidden="true" />
    <span className="matrix-media-label">
      <strong dir="auto">{media.name}</strong>
      <small>{[fileType, sizeOrDuration].filter(Boolean).join(" · ")}</small>
    </span>
  </>;
  return <div className="matrix-chat-bubble matrix-media-message" data-testid="matrix-message-media" data-media-kind={media.kind}>
    {fileType && scope ?
      <button type="button" className="matrix-media-file matrix-media-download" data-testid="matrix-media-save"
        aria-label={`保存附件 ${media.name}`} disabled={pending} onClick={() => void access("media-save")}>
        {label}<Download size={17} aria-hidden="true" />
      </button> :
      <div className="matrix-media-file">
        {label}
        {scope && <button type="button" className="im-icon" data-testid="matrix-media-save" title="保存附件" aria-label="保存附件" disabled={pending}
          onClick={() => void access("media-save")}><Download size={17} /></button>}
      </div>}
    {url && media.kind === "image" && <>
      <button type="button" className="matrix-media-image-open" data-testid="matrix-media-image-open"
        aria-label={`放大图片 ${media.name}`} aria-haspopup="dialog" onClick={() => setImageOpen(true)}>
        <img data-testid="matrix-media-image" src={url} alt={media.name}
          onError={() => { setImageOpen(false); setBlob(undefined); setError("此图片无法预览，可以保存附件。"); }} />
      </button>
      {imageOpen && <Modal title={media.name} className="im-dialog matrix-message-dialog matrix-image-dialog" onClose={() => setImageOpen(false)}>
        <img className="matrix-image-viewer" data-testid="matrix-image-viewer" src={url} alt={media.name} />
      </Modal>}
    </>}
    {url && media.kind === "audio" && <audio data-testid="matrix-media-audio" src={url} aria-label={media.name} controls preload="metadata"
      onError={() => { setBlob(undefined); setError("此音频无法播放，可以保存附件。"); }} />}
    {canPreview && scope && !url && <button type="button" className="im-text-button" data-testid="matrix-media-preview" disabled={pending}
      onClick={() => void access("media-preview")}>{pending ? "正在读取…" : media.kind === "image" ? "预览图片" : "打开语音"}</button>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
