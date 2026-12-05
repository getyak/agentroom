import { useRef, useState } from "react";
import { api, key } from "./api";
import { Modal } from "./ConversationPanels";
import type { ArtifactHandoffDraft } from "./conversation-state";
import type { Contact, ThreadSummary } from "./types";

type Props = {
  artifactId: string;
  title: string;
  revisionId: string;
  versionNumber: number;
  contacts: Contact[];
  threads: ThreadSummary[];
  onClose: () => void;
  onDiscuss: (threadId: string, text: string, handoff: ArtifactHandoffDraft, prepareOnly?: boolean) => Promise<void>;
};

export function ArtifactAgentHandoff({ artifactId, title, revisionId, versionNumber, contacts, threads, onClose, onDiscuss }: Props) {
  const agents = contacts.filter(contact => contact.kind === "agent" && contact.availability === "ready" && !contact.systemRole
    && !contact.externalGuest && !contact.groupLegacy && contact.added !== false && Number.isSafeInteger(contact.version)
    && contact.execution?.runtime?.protocol !== "acp" && contact.binding?.type === "local" && ["codex", "pi"].includes(contact.binding.localAgentId || ""));
  const groups = threads.filter(thread => thread.kind === "group" && !thread.taskTeam && thread.version !== undefined
    && thread.memberIds?.includes("self") && agents.some(agent => thread.memberIds?.includes(agent.id)));
  const [destination, setDestination] = useState("direct");
  const [newChatRequest, setNewChatRequest] = useState(key);
  const [agentId, setAgentId] = useState(agents[0]?.id || "");
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const shareRequests = useRef(new Map<string, string>());
  const group = groups.find(thread => thread.id === destination);
  const groupAgents = group ? agents.filter(agent => group.memberIds?.includes(agent.id)) : agents;
  const agent = groupAgents.find(candidate => candidate.id === agentId) || groupAgents[0];
  const audience = group?.memberIds || (agent ? ["self", agent.id] : []);
  const names = audience.map(id => id === "self" ? "你" : contacts.find(contact => contact.id === id)?.name || id);

  const prepare = async () => {
    if (!agent || !request.trim()) return;
    setBusy(true);
    setError("");
    try {
      const target = group || await api<ThreadSummary>("/chats", {
        kind: "direct", memberIds: [agent.id], clientId: newChatRequest,
      });
      const handoff = { artifactId, revisionId, agentId: agent.id, title, versionNumber };
      const draftText = `@${agent.handle} 请基于共享作品「${title}」的版本 ${versionNumber} 提出修改方案。\n\n${request.trim()}`;
      await onDiscuss(target.id, draftText, handoff, true);
      const shareKey = `${target.id}:${target.version}:${revisionId}:${agent.id}:${agent.version}`;
      const shareRequestId = shareRequests.current.get(shareKey) || key();
      shareRequests.current.set(shareKey, shareRequestId);
      await api(`/library/artifacts/${artifactId}/share`, {
        threadId: target.id, revisionId, follow: false, paths: ["**"], expectedThreadVersion: target.version, clientId: shareRequestId,
        handoffAgent: { id: agent.id, version: agent.version },
      });
      await onDiscuss(target.id, draftText, handoff);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "暂时无法准备讨论，请重试。");
    } finally {
      setBusy(false);
    }
  };

  return <Modal title="请 Agent 修改" className="im-dialog" onClose={() => { if (!busy) onClose(); }}>
    <form className="artifact-handoff" onSubmit={event => { event.preventDefault(); void prepare(); }}>
      <p className="artifact-handoff-version">「{title}」· 版本 {versionNumber}</p>
      <label className="im-field">讨论会话<select value={destination} disabled={busy} data-testid="artifact-agent-chat"
        onChange={event => {
          setDestination(event.target.value);
          setNewChatRequest(key());
        }}>
        <option value="direct">与所选 Agent 私聊</option>
        {groups.map(thread => <option value={thread.id} key={thread.id}>{thread.title}</option>)}
      </select></label>
      <label className="im-field">Agent<select value={agent?.id || ""} disabled={busy || !groupAgents.length} data-testid="artifact-agent-contact"
        onChange={event => { setAgentId(event.target.value); setNewChatRequest(key()); }}>
        {!groupAgents.length && <option value="">暂无可用的本机 Codex 或 Pi</option>}
        {groupAgents.map(contact => <option value={contact.id} key={contact.id}>{contact.name}</option>)}
      </select></label>
      <label className="im-field">修改要求<textarea value={request} maxLength={2000} required disabled={busy} rows={4}
        data-testid="artifact-agent-instruction" placeholder="例如，补上交通方案和预计费用" onChange={event => setRequest(event.target.value)} /></label>
      {names.length > 0 && <p className="im-field-hint">此版本共享给 {names.join("、")}。请求会放进聊天输入框，供你发送。</p>}
      {error && <p className="im-error" role="alert">{error}</p>}
      <button type="submit" className="im-primary" disabled={busy || !agent || !request.trim()} data-testid="artifact-agent-prepare">
        {busy ? "正在准备…" : "共享此版本并起草"}
      </button>
    </form>
  </Modal>;
}
