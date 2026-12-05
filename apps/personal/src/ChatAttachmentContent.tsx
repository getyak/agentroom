import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { api } from "./api";
import { RichText } from "./Markdown";
import type { Attachment } from "./types";

export function attachmentPath(media: Pick<NonNullable<Attachment["media"]>, "id" | "threadId">) {
  return `/threads/${encodeURIComponent(media.threadId)}/attachments/${encodeURIComponent(media.id)}`;
}

export function attachmentData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",", 2)[1] : undefined;
      if (data === undefined) reject(new Error("无法读取附件"));
      else resolve(data);
    };
    reader.onerror = () => reject(new Error("无法读取附件"));
    reader.readAsDataURL(file);
  });
}

export function ChatAttachmentContent({ attachment }: { attachment: Attachment & { media: NonNullable<Attachment["media"]> } }) {
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState("");
  const [text, setText] = useState<string>();
  const { media } = attachment;
  const { id, threadId, kind, mime } = media;
  const markdown = media.mime === "text/markdown" || /\.md(?:own|arkdown)?$/i.test(attachment.name);
  const readable = markdown || /^(?:text\/(?:plain|csv|x-log)|application\/json)$/i.test(media.mime) || /\.(txt|csv|json|log)$/i.test(attachment.name);
  useEffect(() => {
    const controller = new AbortController();
    let activeUrl: string | undefined;
    const load = async () => {
      try {
        const result = await api<{ data: string }>(attachmentPath({ id, threadId }), undefined, "GET", controller.signal);
        if (controller.signal.aborted) return;
        const bytes = Uint8Array.from(atob(result.data), char => char.charCodeAt(0));
        if (kind === "file" && readable && bytes.length <= 500_000) {
          try {
            const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            if (!decoded.includes("\0")) setText(decoded);
          } catch { /* Byte-for-byte download remains available for other encodings. */ }
        }
        activeUrl = URL.createObjectURL(new Blob([bytes], { type: kind === "file" ? "application/octet-stream" : mime }));
        setUrl(activeUrl);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "无法读取附件");
      }
    };
    void load();
    return () => { controller.abort(); if (activeUrl) URL.revokeObjectURL(activeUrl); };
  }, [id, threadId, kind, mime, readable]);

  if (error) return <p role="alert">{error}</p>;
  if (!url) return <p role="status">正在读取附件…</p>;
  return <div className="im-attachment-content">
    {media.kind === "image" && <img data-testid="im-attachment-image" src={url} alt={attachment.name} />}
    {media.kind === "audio" && <audio data-testid="im-attachment-audio" src={url} controls preload="metadata" aria-label={attachment.name} />}
    {text !== undefined && <div className="library-attachment-text" data-testid="im-attachment-text">
      {markdown ? <RichText text={text} reading /> : <pre>{text}</pre>}
    </div>}
    <a className="im-secondary" data-testid="im-attachment-save" href={url} download={attachment.name}><Download size={16} />保存文件</a>
  </div>;
}
