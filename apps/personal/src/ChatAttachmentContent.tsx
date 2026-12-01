import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { api } from "./api";
import type { Attachment } from "./types";

export function attachmentPath(media: NonNullable<Attachment["media"]>) {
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
  const { media } = attachment;
  useEffect(() => {
    const controller = new AbortController();
    let activeUrl: string | undefined;
    const load = async () => {
      try {
        const result = await api<{ data: string }>(attachmentPath(media), undefined, "GET", controller.signal);
        if (controller.signal.aborted) return;
        const bytes = Uint8Array.from(atob(result.data), char => char.charCodeAt(0));
        const mime = media.kind === "file" ? "application/octet-stream" : media.mime;
        activeUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
        setUrl(activeUrl);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "无法读取附件");
      }
    };
    void load();
    return () => { controller.abort(); if (activeUrl) URL.revokeObjectURL(activeUrl); };
  }, [media]);

  if (error) return <p role="alert">{error}</p>;
  if (!url) return <p role="status">正在读取附件…</p>;
  return <div className="im-attachment-content">
    {media.kind === "image" && <img data-testid="im-attachment-image" src={url} alt={attachment.name} />}
    {media.kind === "audio" && <audio data-testid="im-attachment-audio" src={url} controls preload="metadata" aria-label={attachment.name} />}
    <a className="im-secondary" data-testid="im-attachment-save" href={url} download={attachment.name}><Download size={16} />保存文件</a>
  </div>;
}
