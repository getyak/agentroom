import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { api } from "./api";
import type { WorkspaceReference } from "./conversation-state";

export function WorkspaceFilePicker({ contactId, selected, onChange, disabled }: {
  contactId: string; selected: WorkspaceReference[]; onChange: (value: WorkspaceReference[]) => void; disabled: boolean;
}) {
  const [files, setFiles] = useState<WorkspaceReference[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const isSelected = (file: WorkspaceReference) => selected.some(item => item.path === file.path && item.revision === file.revision);
  const options = [...selected.filter(file => !files.some(item => item.path === file.path && item.revision === file.revision)), ...files];
  async function load() {
    if (loading) return;
    setLoading(true);
    setError("");
    try { setFiles((await api<{ files: WorkspaceReference[] }>(`/contacts/${contactId}/workspace/index`)).files); }
    catch (error) { setError(error instanceof Error ? error.message : "暂时无法读取工作区。"); }
    finally { setLoading(false); }
  }

  return <details className="im-send-options" onToggle={event => { if (event.currentTarget.open && !disabled) void load(); }}>
    <summary data-testid="im-workspace-pick">工作区资料{selected.length > 0 && ` · 已选 ${selected.length} 份`}<ChevronRight size={13} /></summary>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">正在读取资料版本…</p>}
    {!loading && !error && (options.length ? <div data-testid="im-workspace-versions">{options.map(file => <label key={`${file.path}:${file.revision}`}>
      <input type="checkbox" data-testid="im-workspace-version" checked={isSelected(file)} disabled={disabled || (!isSelected(file) && selected.length >= 20)} onChange={event => {
        onChange(event.target.checked ? [...selected.filter(item => item.path !== file.path), { path: file.path, revision: file.revision }]
          : selected.filter(item => item.path !== file.path || item.revision !== file.revision));
      }} />{file.path} · 第 {file.revision} 版
    </label>)}</div> : <p>工作区还没有可按需读取的资料。</p>)}
  </details>;
}
