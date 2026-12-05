import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, FileText, Film, Image, Music2, Paperclip, X } from "lucide-react";
import { friendAction } from "./friend-api";
import { friendMediaFile, newFriendMediaID, readFriendMedia, uploadFriendMedia, type FriendMediaFile, type FriendMediaTarget } from "./friend-media";
import type { FriendMessageBody } from "./friend-message-content";

type DraftFile = { file: File; id: string; progress: number; ready: boolean };

export function useFriendMediaDraft(actorCode: string, target: FriendMediaTarget) {
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [error, setError] = useState("");
  const upload = useRef<AbortController | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; upload.current?.abort(); };
  }, []);

  const select = (selected: FileList) => {
    if (upload.current || files.length >= 10) return;
    setFiles(previous => [...previous, ...Array.from(selected).slice(0, 10 - previous.length)
      .map(file => ({ file, id: newFriendMediaID(), progress: 0, ready: false }))]);
  };

  const remove = (id: string) => {
    if (upload.current) return;
    setFiles(previous => previous.filter(item => item.id !== id));
    void friendAction("media-abandon", { actorCode, id }).catch(() => {});
  };

  async function stage() {
    if (upload.current) throw new Error("附件正在上传。");
    const task = new AbortController();
    upload.current = task;
    setError("");
    try {
      const staged = [];
      for (const entry of files) {
        staged.push(entry.ready ? { id: entry.id, name: entry.file.name }
          : await uploadFriendMedia(entry.file, entry.id, actorCode, target, task.signal, progress => {
            if (live.current) setFiles(items => items.map(item => item.id === entry.id ? { ...item, progress } : item));
          }));
        if (live.current) setFiles(items => items.map(item => item.id === entry.id ? { ...item, ready: true } : item));
      }
      return staged;
    } catch (failure) {
      if (live.current) setError(failure instanceof Error ? failure.message : "附件上传失败。");
      throw failure;
    } finally {
      if (upload.current === task) upload.current = null;
    }
  }

  const clear = () => setFiles([]);
  return { files, error, select, remove, stage, clear };
}

export function FriendMediaPicker({ draft, disabled }: { draft: ReturnType<typeof useFriendMediaDraft>; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" className="friends-button" aria-label="添加附件" data-testid="friends-media-pick"
      disabled={disabled || draft.files.length >= 10} onClick={() => input.current?.click()}>
      <Paperclip size={17} aria-hidden="true" />
    </button>
    <input ref={input} type="file" multiple hidden onChange={event => {
      if (event.currentTarget.files) draft.select(event.currentTarget.files);
      event.currentTarget.value = "";
    }} data-testid="friends-media-input" />
  </>;
}

export function FriendMediaDraftList({ draft, disabled }: { draft: ReturnType<typeof useFriendMediaDraft>; disabled?: boolean }) {
  if (!draft.files.length) return null;
  return <div className="friends-media-draft">
    {draft.files.map(item => <div className="friends-media-draft-file" key={item.id}>
      <span>{item.file.name}</span>
      {item.progress > 0 && item.progress < 1 && <progress value={item.progress} max={1} aria-label={item.file.name} />}
      <button type="button" disabled={disabled} onClick={() => draft.remove(item.id)} aria-label={`移除 ${item.file.name}`}><X size={15} /></button>
    </div>)}
    {draft.error && <p role="alert">{draft.error}</p>}
  </div>;
}

const icons = { image: Image, video: Film, audio: Music2, file: FileText };
export function friendMediaParts(message: FriendMessageBody) {
  return message.content?.version === 1 && Array.isArray(message.content.parts)
    ? message.content.parts.filter(friendMediaFile) : [];
}

export function FriendMediaCards({ files, messageId, actorCode, target }: {
  files: FriendMediaFile[]; messageId: string; actorCode: string; target: FriendMediaTarget;
}) {
  const [index, setIndex] = useState<number | null>(null);
  const [preview, setPreview] = useState<{ id: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = index === null ? undefined : files[index];
  const scope = "code" in target ? target.code : target.groupId;
  const direct = "code" in target;

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    let url: string | undefined;
    setError("");
    setPreview(null);
    void readFriendMedia(selected, messageId, actorCode, direct ? { code: scope } : { groupId: scope }, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setPreview({ id: selected.id, url });
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "附件暂时无法打开。");
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [selected?.id, messageId, actorCode, direct, scope]);

  const open = (next: number) => {
    setIndex(next);
    if (!dialog.current?.open) dialog.current?.showModal();
  };
  const url = preview && preview.id === selected?.id ? preview.url : undefined;

  return <>
    <div className={`friends-media-cards ${files.length > 1 ? "friends-media-album" : ""}`}>
      {files.map((file, position) => {
        const Icon = icons[file.type];
        return <button type="button" key={file.id} className="friends-media-card" onClick={() => open(position)}
          data-testid="friends-media-open">
          <Icon size={18} aria-hidden="true" /><span>{file.name}</span><small>{Math.ceil(file.bytes / 1024)} KB</small>
        </button>;
      })}
    </div>
    <dialog ref={dialog} className="friends-media-viewer" onClose={() => setIndex(null)}
      aria-label={selected?.name ?? "附件"} onKeyDown={event => {
        if (event.key === "ArrowLeft" && index !== null && index > 0) open(index - 1);
        if (event.key === "ArrowRight" && index !== null && index + 1 < files.length) open(index + 1);
      }}>
      <header>
        <strong>{selected?.name}</strong>
        <button type="button" aria-label="关闭附件" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {error ? <p role="alert">{error}</p> : !url ? <p role="status">正在打开附件…</p> : <>
        {selected?.type === "image" && <img src={url} alt={selected.name} />}
        {selected?.type === "video" && <video src={url} controls />}
        {selected?.type === "audio" && <audio src={url} controls />}
        <a href={url} download={selected?.name}><Download size={16} />保存原件</a>
      </>}
      {files.length > 1 && <footer>
        <button type="button" aria-label="上一个附件" disabled={index === null || index === 0} onClick={() => index !== null && open(index - 1)}><ChevronLeft size={18} /></button>
        <span>{(index ?? 0) + 1} / {files.length}</span>
        <button type="button" aria-label="下一个附件" disabled={index === null || index + 1 >= files.length} onClick={() => index !== null && open(index + 1)}><ChevronRight size={18} /></button>
      </footer>}
    </dialog>
  </>;
}
