import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, CornerUpLeft, Download, FilePlus2, FolderOpen, Loader2, Star } from "lucide-react";
import { api } from "./api";
import type { LibraryMaterial } from "./ArtifactLibrary";
import { ChatAttachmentContent } from "./ChatAttachmentContent";
import { RichText } from "./Markdown";
import type { Artifact, Attachment } from "./types";

type DocumentSource = NonNullable<LibraryMaterial["source"]>;
type MaterialOpen = { item: LibraryMaterial; attachment?: Attachment; report?: Artifact };
type MaterialActionsProps = {
  item: LibraryMaterial;
  onOpenArtifact: (id: string, revision?: string) => void;
  onChanged: () => void;
};

function openMaterial(id: string, signal: AbortSignal) {
  return api<MaterialOpen>("/library/materials/open", { id }, "POST", signal);
}

function InlineFile({ attachment }: { attachment: Attachment }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const download = URL.createObjectURL(new Blob([attachment.text], { type: "application/octet-stream" }));
    setUrl(download);
    return () => URL.revokeObjectURL(download);
  }, [attachment.text]);
  return <div className="artifact-document">
    <div className="library-attachment-text">
      {/\.m(?:d|arkdown)$/i.test(attachment.name) ? <RichText text={attachment.text} reading /> : <pre>{attachment.text}</pre>}
    </div>
    {url && <a className="im-secondary" data-testid="im-attachment-save" href={url} download={attachment.name}>
      <Download size={16} /> 保存文件
    </a>}
  </div>;
}

function MaterialActions({ item, onOpenArtifact, onChanged }: MaterialActionsProps) {
  const [favorite, setFavorite] = useState(item.favorite);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => setFavorite(item.favorite), [item.favorite]);

  const action = async (intent: "favorite" | "promote") => {
    setBusy(intent);
    setError("");
    try {
      if (intent === "favorite") {
        const result = await api<{ favorite: boolean }>("/library/materials/favorite", { id: item.id, favorite: !favorite });
        if (live.current) setFavorite(result.favorite);
        onChanged();
      } else if (item.promotedArtifactId) {
        onOpenArtifact(item.promotedArtifactId);
      } else {
        const result = await api<{ artifactId: string; revisionId: string }>("/library/materials/promote", { id: item.id });
        onChanged();
        if (live.current) onOpenArtifact(result.artifactId, result.revisionId);
      }
    } catch (failure) {
      if (live.current) setError(failure instanceof Error ? failure.message : "暂时无法完成，请重试。");
    } finally {
      if (live.current) setBusy("");
    }
  };

  return <>
    <div className="library-material-actions">
      <button type="button" className="im-secondary" aria-pressed={favorite} disabled={Boolean(busy)}
        data-testid="library-preview-favorite" onClick={() => void action("favorite")}>
        <Star size={16} fill={favorite ? "currentColor" : "none"} />{favorite ? "已收藏" : "收藏"}
      </button>
      {(item.canPromote || item.promotedArtifactId) && <button type="button" className="im-secondary"
        disabled={Boolean(busy)} data-testid="library-preview-promote" onClick={() => void action("promote")}>
        <FilePlus2 size={16} />{item.promotedArtifactId ? "打开作品" : busy === "promote" ? "正在存入…" : "存为作品"}
      </button>}
    </div>
    {error && <p className="im-error" role="alert">{error}</p>}
  </>;
}

export function CommittedMaterialActions({ id, ...actions }: Omit<MaterialActionsProps, "item"> & { id: string }) {
  const [item, setItem] = useState<LibraryMaterial>();
  useEffect(() => {
    const controller = new AbortController();
    void openMaterial(id, controller.signal).then(result => {
      if (!controller.signal.aborted) setItem(result.item);
    }).catch(() => { /* The source preview still serves files outside the owner library. */ });
    return () => controller.abort();
  }, [id]);
  return item && <MaterialActions key={item.id} item={item} {...actions} />;
}

export function LibraryMaterialView({ id, refreshKey, toolbar, onBack, onOpenSource, onReadReport, ...actions }: Omit<MaterialActionsProps, "item"> & {
  id: string;
  refreshKey: number;
  toolbar: ReactNode;
  onBack: () => void;
  onOpenSource: (source: DocumentSource) => void;
  onReadReport: (report: Artifact) => void;
}) {
  const [result, setResult] = useState<MaterialOpen>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void openMaterial(id, controller.signal).then(value => {
      if (!controller.signal.aborted) { setResult(value); setError(""); }
    }).catch(failure => {
      if (!controller.signal.aborted) {
        setResult(undefined);
        setError(failure instanceof Error ? failure.message : "暂时无法打开资料。");
      }
    });
    return () => controller.abort();
  }, [id, attempt, refreshKey]);
  const item = result?.item;
  const origin = item?.source;
  const attachment = result?.attachment;
  const report = result?.report;

  return <section className="artifact-workspace" data-testid="library-material-preview">
    <header className="im-header">
      <button type="button" className="im-icon" aria-label="返回资料列表" onClick={onBack}><ArrowLeft size={20} /></button>
      {toolbar}
      <div className="im-header-copy">
        <strong dir="auto">{item?.title || "资料预览"}</strong>
        {item && <small>{new Date(item.createdAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</small>}
      </div>
    </header>
    {item && <div className="library-preview-toolbar">
      <MaterialActions key={item.id} item={item} {...actions} />
      {origin && <button type="button" className="im-secondary" data-testid="library-preview-source" onClick={() => onOpenSource(origin)}>
        <CornerUpLeft size={16} aria-hidden="true" /><span dir="auto">{origin.threadTitle} · 原消息</span>
      </button>}
    </div>}
    <div className="artifact-content library-preview-content">
      {error && <div className="artifact-notice">
        <p className="im-error" role="alert">{error}</p>
        <button type="button" className="im-secondary" onClick={() => { setError(""); setAttempt(value => value + 1); }}>重试</button>
      </div>}
      {!error && !result && <p className="artifact-notice" role="status"><Loader2 size={16} className="working" /> 正在打开资料…</p>}
      {attachment?.media && <ChatAttachmentContent attachment={{ ...attachment, media: attachment.media }} />}
      {attachment && !attachment.media && <InlineFile attachment={attachment} />}
      {report && <div className="artifact-document">
        <button type="button" className="im-secondary" data-testid="library-open-report" onClick={() => onReadReport(report)}><FolderOpen size={16} />打开原报告</button>
        {report.body && <RichText text={report.body} reading />}
      </div>}
    </div>
  </section>;
}
