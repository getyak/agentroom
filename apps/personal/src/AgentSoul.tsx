import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, FileText, Loader2, Pencil, Plus, Upload } from "lucide-react";
import { api, key, RequestError } from "./api";
import type { WorkspaceFile } from "./AgentWorkspaceEditor";
import type { Contact } from "./types";

const soulPath = "SOUL.md";
const starter = "# 角色\n你是我的研究搭档。\n\n# 工作方式\n先给结论，关键事实附上来源。证据不足时说明还有什么需要核实。";
const workspaceLimit = 12 * 1024;
const contactLimit = 3000;
const byteLength = (text: string) => new TextEncoder().encode(text).length;
const errorText = (error: unknown) => error instanceof Error ? error.message : "暂时无法保存，请稍后重试。";

export function AgentSoul({ contact, workspace, editing, onEditing, onChanged, workspaceRevision, onWorkspaceSaved }: {
  contact: Contact;
  workspace: boolean;
  editing: boolean;
  onEditing: (editing: boolean) => void;
  onChanged: () => Promise<void>;
  workspaceRevision: number;
  onWorkspaceSaved: (file: WorkspaceFile) => void;
}) {
  const contactPath = `/contacts/${contact.id}`;
  const workspacePath = `${contactPath}/workspace`;
  const [file, setFile] = useState<WorkspaceFile | null>(null);
  const [draft, setDraft] = useState("");
  const [base, setBase] = useState({ text: "", version: 0 });
  const [loaded, setLoaded] = useState(!workspace);
  const [loading, setLoading] = useState(workspace);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState("");
  const [savedContact, setSavedContact] = useState<Contact | null>(null);
  const action = useRef(false);
  const request = useRef<{ signature: string; clientId: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const card = useRef<HTMLButtonElement>(null);
  const requestedFocus = useRef<"editor" | "card" | null>(null);

  const current = savedContact && savedContact.version > contact.version ? savedContact : contact;
  const legacyInstructions = contact.systemRole === "guide" ? "" : current.instructions ?? "";
  const content = file?.text ?? legacyInstructions;
  const hasSoul = Boolean(content.trim());
  const legacy = workspace && file === null && hasSoul;
  const size = workspace ? byteLength(draft) : draft.trim().length;
  const limit = workspace ? workspaceLimit : contactLimit;
  const displaySize = size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KiB`;
  const busy = saving || importing || loading;
  const canSave = loaded && !busy && !conflict && size <= limit && (draft !== base.text || legacy);

  useLayoutEffect(() => {
    if (requestedFocus.current !== (editing ? "editor" : "card")) return;
    const target = editing ? textarea.current : card.current;
    // Import temporarily disables the editor, and opening or closing replaces the focus target.
    if (!target || target.disabled) return;
    requestedFocus.current = null;
    target.focus();
  });

  useEffect(() => {
    if (!workspace) return;
    let active = true;
    setLoading(true);
    setError("");
    void api<{ file: WorkspaceFile | null }>(`${workspacePath}/soul`).then(result => {
      if (!active) return;
      setFile(result.file);
      setLoaded(true);
    }).catch(error => { if (active) setError(errorText(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [workspace, workspacePath, workspaceRevision]);

  function open() {
    setBase({ text: content, version: workspace ? file?.revision ?? 0 : current.version });
    setDraft(content);
    setError("");
    setConflict(false);
    setNotice("");
    request.current = null;
    requestedFocus.current = "editor";
    onEditing(true);
  }

  function close() {
    requestedFocus.current = "card";
    onEditing(false);
  }

  async function reload() {
    if (action.current) return;
    action.current = true;
    setLoading(true);
    setError("");
    try {
      let latest: { text: string; version: number };
      if (workspace) {
        const result = await api<{ file: WorkspaceFile | null }>(`${workspacePath}/soul`);
        setFile(result.file);
        latest = { text: result.file?.text ?? legacyInstructions, version: result.file?.revision ?? 0 };
      } else {
        const result = await api<Contact>(contactPath);
        setSavedContact(result);
        latest = { text: result.instructions || "", version: result.version };
      }
      setLoaded(true);
      setConflict(false);
      setBase(latest);
      setDraft(latest.text);
      request.current = null;
    } catch (error) { setError(errorText(error)); }
    finally { action.current = false; setLoading(false); }
  }

  async function save() {
    if (!canSave || action.current) return;
    action.current = true;
    setSaving(true);
    setError("");
    const text = workspace && draft.trim() ? draft : draft.trim();
    const fields = workspace ? { path: soulPath, text, expectedRevision: base.version } : { instructions: text, version: base.version };
    const signature = JSON.stringify(fields);
    if (request.current?.signature !== signature) request.current = { signature, clientId: key() };
    try {
      const body = { ...fields, clientId: request.current.clientId };
      if (workspace) {
        const saved = await api<WorkspaceFile>(workspacePath, body);
        setFile(saved);
        onWorkspaceSaved(saved);
      } else setSavedContact(await api<Contact>(contactPath, body));
      setNotice(text ? "SOUL.md 已保存" : "已清空 SOUL.md");
      request.current = null;
      close();
      if (!workspace) void onChanged().catch(() => {});
    } catch (error) {
      setError(errorText(error));
      setConflict(error instanceof RequestError && error.status === 409 && ["version_conflict", "workspace_revision_conflict"].includes(error.code));
    } finally { action.current = false; setSaving(false); }
  }

  async function readMarkdown(selected: File) {
    if (action.current) return;
    action.current = true;
    setImporting(true);
    setError("");
    try {
      if (selected.size > 64 * 1024) throw new Error("请选择 64 KiB 以内的 Markdown 文件。");
      const text = await selected.text();
      if (text.includes("\0")) throw new Error("请选择纯文本 Markdown 文件。");
      requestedFocus.current = "editor";
      setDraft(text);
    } catch (error) { setError(errorText(error)); }
    finally { action.current = false; setImporting(false); }
  }

  async function readPiIdentity() {
    if (action.current) return;
    action.current = true;
    setImporting(true);
    setError("");
    try {
      const result = await api<{ instructions: string; truncated: boolean }>("/integrations/local/pi/identity", {});
      if (!result.instructions) throw new Error("Pi 还没有可导入的身份设定。");
      requestedFocus.current = "editor";
      setDraft(result.instructions);
      if (result.truncated) setError("Pi 的身份较长，已读取前 3000 字供你检查。");
    } catch (error) { setError(errorText(error)); }
    finally { action.current = false; setImporting(false); }
  }

  if (editing) return <section className="im-soul-editor" data-testid="im-agent-soul-editor">
    <button className="im-soul-back" type="button" disabled={busy} data-testid="im-agent-soul-back" onClick={close}>
      <ArrowLeft size={15} aria-hidden="true" /> 返回 Agent 设置
    </button>
    <div className="im-soul-editor-heading">
      <h3>身份与风格</h3>
      <p>{contact.systemRole === "guide" ? "Kit 使用本机助手时，会在私聊里参考这份风格。" : workspace ? `从下一次开始应用在你与 ${contact.name} 的私聊和目标运行中。` : contact.binding?.type === "connection" ? "从下一条消息起，身份与风格会随消息发送给这位 Agent 的服务。" : "身份与风格从下一条消息起生效。"}</p>
    </div>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="im-soul-paper">
        <div className="im-soul-paper-bar">
          <label htmlFor="im-soul-content"><FileText size={16} aria-hidden="true" /> {soulPath}</label>
          <span>{file && workspace ? `第 ${file.revision} 版` : "Markdown"}</span>
        </div>
        <textarea id="im-soul-content" ref={textarea} data-testid="im-agent-soul-text" rows={8}
          value={draft} disabled={busy} spellCheck={false} placeholder={"写下它是谁、如何回复、遇到不确定时怎么做。"}
          onChange={event => { setDraft(event.target.value); if (!conflict) setError(""); }} />
        <div className="im-soul-paper-tools">
          {!draft.trim() && <button type="button" className="im-soul-tool" disabled={busy} data-testid="im-agent-soul-example"
            onClick={() => { setDraft(starter); textarea.current?.focus(); }}><Plus size={14} aria-hidden="true" /> 使用示例</button>}
          <input ref={input} type="file" accept=".md,.markdown,.txt,text/plain,text/markdown" hidden data-testid="im-agent-soul-file"
            onChange={event => {
              const selected = event.target.files?.[0];
              event.target.value = "";
              if (selected) void readMarkdown(selected);
            }} />
          <button type="button" className="im-soul-tool" data-testid="im-agent-soul-import" disabled={busy}
            onClick={() => input.current?.click()}><Upload size={14} aria-hidden="true" /> 导入 Markdown</button>
          {!draft.trim() && contact.binding?.type === "local" && contact.binding.localAgentId === "pi" &&
            <button type="button" className="im-soul-tool" data-testid="im-agent-soul-import-pi" disabled={busy}
              onClick={() => void readPiIdentity()}>从 Pi 导入</button>}
          <small className="im-soul-count" data-invalid={size > limit}>{workspace ? `${displaySize} / 12 KiB` : `${size} / 3000`}</small>
        </div>
      </div>
      {size > limit && <p className="im-soul-error" role="alert">正文超出长度上限。请缩短后保存。</p>}
      {error && <p className="im-soul-error" role="alert" data-testid="im-agent-soul-error">{error}</p>}
      {conflict && <button type="button" className="im-text-button" data-testid="im-agent-soul-reload" disabled={busy} onClick={() => void reload()}>载入最新版本并替换草稿</button>}
      <div className="im-soul-footer">
        {base.text.trim() && <button type="button" className="im-soul-tool" disabled={busy || !draft.trim()} data-testid="im-agent-soul-clear"
          onClick={() => { setDraft(""); textarea.current?.focus(); }}>清空正文</button>}
        <div className="im-soul-footer-actions">
          <button type="button" className="im-secondary" disabled={busy} data-testid="im-agent-soul-cancel" onClick={close}>取消</button>
          <button type="submit" className="im-primary" data-testid="im-agent-soul-save" disabled={!canSave}>
            {saving ? "正在保存…" : draft.trim() ? "保存 SOUL.md" : "保存为空"}
          </button>
        </div>
      </div>
    </form>
  </section>;

  return <section className="im-soul-overview">
    <button type="button" ref={card} className="im-soul-card" data-state={hasSoul ? "configured" : "empty"} data-testid="im-agent-soul-open"
      disabled={loading || !loaded} onClick={open}>
      <span className="im-soul-card-icon"><FileText size={22} strokeWidth={1.6} aria-hidden="true" /></span>
      <span className="im-soul-card-copy">
        <strong>身份与风格</strong>
        <span>{soulPath}<span className="im-soul-divider" aria-hidden="true" />{loading ? "正在读取" : legacy ? "沿用已有身份" : hasSoul ? "已设置" : "未设置"}</span>
      </span>
      <span className="im-soul-card-action">{loading ? <Loader2 size={16} aria-hidden="true" /> : hasSoul ? <Pencil size={15} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}<span>{hasSoul ? "编辑" : "添加"}</span></span>
    </button>
    {hasSoul && <p className="im-soul-preview" data-testid="im-agent-soul-preview">{content.split(/\r?\n/).map(line => line.trim().replace(/^#{1,6}\s+/, "")).filter(Boolean).join(" ").slice(0, 280)}</p>}
    {error && <p className="im-soul-error" role="alert">{error}{" "}<button type="button" className="im-text-button" disabled={loading} onClick={() => void reload()}>重试读取 <ArrowUpRight size={12} aria-hidden="true" /></button></p>}
    {notice && <p className="im-soul-notice" role="status" data-testid="im-agent-soul-notice">{notice}</p>}
  </section>;
}
