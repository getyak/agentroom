import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, key } from "./api";
import type { Access, AccessConnection, Catalog } from "./MCPAccess";
import type { Contact } from "./types";

type Action = "default-allow" | "default-deny" | "revoke";
const explain = (error: unknown) => error instanceof Error ? error.message : "工具权限暂时无法保存。";

function ToolConnection({ connection, contact, catalog, onChange }: {
  connection: AccessConnection;
  contact: Contact;
  catalog: Catalog;
  onChange: (access: Access) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<{ version: number; action: Action; clientId: string } | null>(null);
  const access = connection.access, agentId = contact.id;
  const isDefault = access.contactIds.includes(agentId);
  const override = access.threadContactIds ?? {};
  const hasAssignment = isDefault || Object.values(override).some(ids => ids.includes(agentId));
  const eligible = catalog.contacts.some(candidate => candidate.id === agentId);
  const chats = access.enabled && eligible ? catalog.threads.filter(chat =>
    chat.memberIds.includes(agentId) && access.threadIds.includes(chat.id) && (override[chat.id] ?? access.contactIds).includes(agentId)) : [];
  const prefix = `im-agent-tool-${connection.id}`;
  const save = async (action: Action) => {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    if (pending.current?.version !== access.version || pending.current?.action !== action) {
      pending.current = { version: access.version, action, clientId: key() };
    }
    try {
      const result = await api<Access>(`/mcp/access/${encodeURIComponent(connection.id)}/agent/${encodeURIComponent(agentId)}`, pending.current);
      pending.current = null; onChange(result);
      setNotice(action === "revoke" ? "已撤销这位 Agent 在此连接的权限" : "默认权限已保存");
    } catch (cause) { setError(explain(cause)); }
    finally { setBusy(false); }
  };
  return <details className="mcp-access-item" data-testid={prefix}>
    <summary data-testid={`${prefix}-toggle`}>
      <strong>{connection.name}</strong><span>{!access.enabled ? "连接访问关闭" : chats.length ? `${chats.length} 个聊天已授权` : "未在聊天中授权"}</span>
    </summary>
    <div className="mcp-access-form" aria-busy={busy}>
      <label className="mcp-access-check">
        <input type="checkbox" checked={isDefault} disabled={busy || !eligible} data-testid={`${prefix}-default`}
          onChange={event => void save(event.target.checked ? "default-allow" : "default-deny")} />
        <span>允许此 Agent 使用连接的默认范围</span>
      </label>
      {!eligible && <p className="field-help">此 Agent 当前使用原服务的工具，可撤销之前保存的本机权限。</p>}
      {chats.length > 0 && <ul aria-label="已授权聊天" data-testid={`${prefix}-chats`}>{chats.map(chat => <li key={chat.id}>
        {chat.title || "未命名聊天"}{override[chat.id] && <small>聊天单独授权</small>}
      </li>)}</ul>}
      {chats.length > 0 && access.toolNames.length > 0 && <p className="field-help" data-testid={`${prefix}-names`}>可用工具 · {access.toolNames.join("、")}</p>}
      {hasAssignment && <button className="text-button" type="button" disabled={busy} data-testid={`${prefix}-revoke`}
        onClick={() => void save("revoke")}>撤销此 Agent 的全部访问</button>}
      {busy && <p className="field-help" role="status">正在保存权限…</p>}
      {notice && <p className="integration-notice" role="status" data-testid={`${prefix}-notice`}>{notice}</p>}
      {error && <p className="error-text" role="alert" data-testid={`${prefix}-error`}>{error}</p>}
    </div>
  </details>;
}

export function AgentToolAccess({ contact }: { contact: Contact }) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++epoch.current;
    setError("");
    try {
      const next = await api<Catalog>("/mcp/access");
      if (version === epoch.current) setCatalog(next);
    } catch (cause) {
      if (version === epoch.current) setError(explain(cause));
    }
  }, []);
  useEffect(() => { void refresh(); return () => { epoch.current++; }; }, [refresh]);
  function update(access: Access) {
    ++epoch.current;
    setCatalog(current => current && ({
      ...current,
      connections: current.connections.map(item => item.id === access.id && item.access.version <= access.version ? { ...item, access } : item),
    }));
  }
  const eligible = catalog?.contacts.some(agent => agent.id === contact.id);
  const connections = catalog?.connections.filter(({ access }) => eligible || access.contactIds.includes(contact.id) ||
    Object.values(access.threadContactIds || {}).some(ids => ids.includes(contact.id)));
  return <section className="integration-section mcp-access im-agent-tool-access" data-testid="im-agent-tool-access">
    <div className="integration-section-heading">
      <h3>工具权限</h3>
      <button className="text-button" type="button" data-testid="im-agent-tools-refresh" onClick={() => void refresh()}><RefreshCw size={14} />刷新</button>
    </div>
    <p className="field-help">聊天单独设置优先于默认范围。调用工具仍需审批。</p>
    {error && <p role="alert" className="error-text">{error}</p>}
    {!catalog && !error && <p role="status" className="field-help">正在读取工具权限…</p>}
    {catalog && !connections?.length && <p className="field-help">{eligible ? "还没有连接 MCP 工具。" : contact.binding?.type === "connection" ? "这位 Agent 的工具由原服务管理。" : "当前接入暂不支持本机 MCP 工具。"}</p>}
    {catalog && connections?.map(connection => <ToolConnection key={connection.id} connection={connection} contact={contact} catalog={catalog} onChange={update} />)}
  </section>;
}
