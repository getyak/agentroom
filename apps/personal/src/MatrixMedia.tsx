import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AudioLines, Download, File as FileIcon, ImageIcon, Mic, Paperclip, Square, X } from "lucide-react";
import type { MatrixAction } from "./MatrixConversations";
import { matrixMediaLimit, matrixVoiceMaxMs, type MatrixMedia, type MatrixSnapshot } from "./matrix-contract";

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
type Recording = { recorder?: MediaRecorder; cancel(): void };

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

export function MatrixMediaComposer({ scope, act, drafts, disabled, onSent }: {
  scope: MediaScope; act: MatrixAction; drafts: MatrixMediaDrafts; disabled: boolean; onSent(snapshot: MatrixSnapshot): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const capture = useRef<Recording | null>(null);
  const [recordingStatus, setRecordingStatus] = useState<"idle" | "starting" | "recording">("idle");
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(scope.roomId));
  const status = draft?.sending ? "sending" : recordingStatus;
  const [error, setError] = useState("");
  const url = useMediaUrl(draft?.kind !== "file" ? draft?.file : undefined);
  useEffect(() => () => capture.current?.cancel(), []);

  function attach(file: File, duration?: number) {
    if (file.size > matrixMediaLimit) { setError("附件最多 20 MB。"); return; }
    const kind = /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(file.type) ? "image" :
      /^audio\/(webm|ogg|mpeg|mp4|wav|x-wav|aac|flac|x-m4a)(;|$)/.test(file.type) ? "audio" : "file";
    const saved = drafts.write(scope.roomId, { file, kind, name: file.name, mime: file.type, duration, size: file.size, transactionId: crypto.randomUUID() });
    setError(saved ? "" : "附件草稿过多，请先发送或移除其他会话中的附件。");
  }

  async function record() {
    if (capture.current || disabled || drafts.read(scope.roomId)) return;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const recording: Recording = { cancel };
    capture.current = recording;
    setRecordingStatus("starting");
    setError("");
    function release() {
      clearTimeout(timer);
      stream?.getTracks().forEach(track => track.stop());
    }
    function cancel() {
      capture.current = null;
      release();
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (capture.current !== recording) { release(); return; }
      const mimeType = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4"].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error("此设备无法录制语音");
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64000 });
      recording.recorder = recorder;
      const chunks: Blob[] = [];
      const started = performance.now();
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        release();
        if (capture.current !== recording) return;
        capture.current = null;
        setRecordingStatus("idle");
        if (!chunks.length) { setError("录音为空，请重新录制。"); return; }
        const ext = mimeType.startsWith("audio/ogg") ? "ogg" : mimeType.startsWith("audio/mp4") ? "m4a" : "webm";
        attach(new File(chunks, `语音.${ext}`, { type: recorder.mimeType }), Math.min(matrixVoiceMaxMs, Math.round(performance.now() - started)));
      };
      recorder.onerror = () => {
        if (capture.current !== recording) return;
        cancel();
        setRecordingStatus("idle");
        setError("录音中断，请重试。");
      };
      recorder.start();
      timer = setTimeout(() => { if (recorder.state === "recording") recorder.stop(); }, matrixVoiceMaxMs);
      setRecordingStatus("recording");
    } catch (error) {
      if (capture.current !== recording) return;
      cancel();
      setRecordingStatus("idle");
      setError(error instanceof DOMException && error.name === "NotAllowedError" ? "请允许 AgentRoom 访问麦克风后重试。" : "无法开始录音，请检查麦克风。");
    }
  }

  async function send() {
    const current = drafts.read(scope.roomId);
    if (!current || disabled || current.sending || capture.current) return;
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

  return <div className="matrix-media-composer">
    <div className="matrix-media-tools">
      <input ref={input} type="file" hidden data-testid="matrix-media-input" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file && !disabled && !draft && !capture.current) attach(file);
      }} />
      <button type="button" className="im-icon" title="添加图片或文件" aria-label="添加图片或文件" data-testid="matrix-attach"
        disabled={disabled || status !== "idle" || Boolean(draft)} onClick={() => input.current?.click()}><Paperclip size={18} /></button>
      {status === "starting" || status === "recording" ? <>
        <button type="button" className="im-icon" title="停止录音" aria-label="停止录音" data-testid="matrix-record-stop" disabled={status === "starting"}
          onClick={() => { const recorder = capture.current?.recorder; if (recorder?.state === "recording") recorder.stop(); }}><Square size={16} /></button>
        <span role="status">{status === "recording" ? "正在录音 · 最长 5 分钟" : "正在启用麦克风…"}</span>
        <button type="button" className="im-icon" title="取消录音" aria-label="取消录音" data-testid="matrix-record-cancel"
          onClick={() => { capture.current?.cancel(); setRecordingStatus("idle"); }}><X size={16} /></button>
      </> : <button type="button" className="im-icon" title="录制语音" aria-label="录制语音" data-testid="matrix-record"
        disabled={disabled || status !== "idle" || Boolean(draft)} onClick={() => void record()}><Mic size={18} /></button>}
    </div>
    {draft && <div className="matrix-media-draft" data-testid="matrix-media-draft">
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
    {(error || draft?.failure) && <p className="im-error" role="alert">{error || draft?.failure}</p>}
  </div>;
}

export function MatrixMediaMessage({ media, eventId, scope, act }: {
  media: MatrixMedia; eventId: string; scope?: MediaScope; act: MatrixAction;
}) {
  const [blob, setBlob] = useState<Blob>();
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
  return <div className="matrix-chat-bubble matrix-media-message" data-testid="matrix-message-media" data-media-kind={media.kind}>
    <div className="matrix-media-file">
      <Icon size={18} aria-hidden="true" />
      <div className="matrix-media-label">
        <strong dir="auto">{media.name}</strong>
        <small>{media.duration !== undefined ? formatDuration(media.duration) : media.size !== undefined ? formatSize(media.size) : ""}</small>
      </div>
      {scope && <button type="button" className="im-icon" data-testid="matrix-media-save" title="保存附件" aria-label="保存附件" disabled={pending}
        onClick={() => void access("media-save")}><Download size={17} /></button>}
    </div>
    {url && media.kind === "image" && <img data-testid="matrix-media-image" src={url} alt={media.name}
      onError={() => { setBlob(undefined); setError("此图片无法预览，可以保存附件。"); }} />}
    {url && media.kind === "audio" && <audio data-testid="matrix-media-audio" src={url} aria-label={media.name} controls preload="metadata"
      onError={() => { setBlob(undefined); setError("此音频无法播放，可以保存附件。"); }} />}
    {canPreview && scope && !url && <button type="button" className="im-text-button" data-testid="matrix-media-preview" disabled={pending}
      onClick={() => void access("media-preview")}>{pending ? "正在读取…" : media.kind === "image" ? "预览图片" : "打开语音"}</button>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
