import { SyncedAgentAvatar } from "./SyncedAgentAvatar";
import { useEffect, useRef, useState } from "react";
import { useFriendsAccount } from "./FriendsAccount";
import { readOwnedAgentSources, removeOwnedAgentSource, webSessionChanged, type OwnedAgentSource } from "./web-agent-api";

const sourceDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const statusLabels = new Map([
  ["ready", "发布时就绪"],
  ["unavailable", "发布时不可用"],
  ["not_installed", "发布时未安装"],
  ["login_required", "发布时需要登录"],
  ["configuration_required", "发布时需要配置"],
  ["disconnected", "发布时未连接"],
  ["unsupported", "发布时不支持执行"],
]);

export function WebOwnedAgentSources({ actorCode, onSessionChanged, onOpenChat, desktop = false, localSourceId }: {
  actorCode: string;
  onSessionChanged: () => void;
  onOpenChat: (sourceId: string, agentId: string, sourceName: string) => void;
  desktop?: boolean;
  localSourceId?: string;
}) {
  const { state, getSnapshot } = useFriendsAccount();
  const [sources, setSources] = useState<OwnedAgentSource[]>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState(false);
  const catalogRead = useRef<AbortController | null>(null);
  const removal = useRef<AbortController | null>(null);
  const loading = !sources && !failed;
  const visible = desktop ? sources?.filter(source => source.id !== localSourceId) : sources;

  useEffect(() => {
    const controller = new AbortController();
    catalogRead.current = controller;
    let timer: number | undefined;
    let inFlight = false;
    const current = () => {
      const { state } = getSnapshot();
      return !controller.signal.aborted && state?.auth?.signedIn === true && state.profile?.code === actorCode;
    };
    const read = async (initial = false) => {
      if (inFlight || !current() || (!initial && document.hidden)) return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const result = await readOwnedAgentSources(actorCode, controller.signal);
        if (!current()) return;
        setSources(result);
        setFailed(false);
      } catch (error) {
        if (!current()) return;
        if (webSessionChanged(error)) {
          setSources(undefined);
          onSessionChanged();
        } else setFailed(true);
      } finally {
        inFlight = false;
        if (current()) timer = window.setTimeout(wake, 12000);
      }
    };
    const wake = () => { void read(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    void read(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [actorCode, getSnapshot, onSessionChanged, revision]);

  useEffect(() => () => removal.current?.abort(), [actorCode]);

  function refresh() {
    setFailed(false);
    setSources(undefined);
    setRevision(value => value + 1);
  }

  async function retire(sourceId: string) {
    if (removal.current) return;
    const controller = new AbortController();
    removal.current = controller;
    setRemoving(true);
    setRemoveError(false);
    const current = () => !controller.signal.aborted && getSnapshot().state?.auth?.signedIn === true &&
      getSnapshot().state?.profile?.code === actorCode;
    try {
      await removeOwnedAgentSource(actorCode, sourceId, controller.signal);
      if (!current()) return;
      catalogRead.current?.abort();
      setSources(previous => previous?.filter(source => source.id !== sourceId));
      setSelected(undefined);
      setRevision(value => value + 1);
    } catch (error) {
      if (!current()) return;
      if (webSessionChanged(error)) onSessionChanged();
      else setRemoveError(true);
    } finally {
      removal.current = null;
      if (current()) setRemoving(false);
    }
  }

  return <section className="web-agent-catalog" aria-label="我的工作区" data-testid="web-owned-agent-sources">
    <header><h2>我的工作区</h2><button type="button" className="web-button" disabled={loading}
      data-testid="web-owned-agent-sources-refresh" onClick={refresh}>刷新</button></header>
    {loading && <p role="status">正在读取工作区目录…</p>}
    {failed && <p className="web-action-error" role="alert">暂时无法读取工作区目录，请刷新重试。</p>}
    {visible?.length === 0 && <p>{desktop ? "这个账号还没有其他工作区。" : "这个账号还没有可用的工作区。请在来源 Mac 上打开 AgentRoom 并登录同一个账号。"}</p>}
    {!!visible?.length && <ul className="web-owned-source-list">{visible.map(source => <li key={source.id}
      data-testid="web-owned-agent-source" data-source-id={source.id}>
      <div className="web-owned-source-heading">
        <h3>{source.name}</h3>
        <small>最近发布 <time dateTime={source.updatedAt}>{sourceDate.format(new Date(source.updatedAt))}</time></small>
        {!desktop && state?.mobileSourceRetirement && <button type="button" className="web-button" disabled={removing}
          data-testid="web-owned-source-remove" aria-label={`撤回 ${source.name} 的访问`} aria-expanded={selected === source.id}
          onClick={() => { setSelected(selected === source.id ? undefined : source.id); setRemoveError(false); }}>撤回访问</button>}
      </div>
      {selected === source.id && <div className="web-owned-source-confirm" data-testid="web-owned-source-confirm">
        <p>此工作区将从账号目录移除，其他设备将无法访问。原 Mac 上的会话会保留。</p>
        {removeError && <p className="web-action-error" role="alert">暂时无法确认撤回，请重试。</p>}
        <button type="button" className="web-button" disabled={removing} data-testid="web-owned-source-remove-cancel"
          onClick={() => setSelected(undefined)}>取消</button>
        <button type="button" className="web-button web-owned-source-revoke-confirm" disabled={removing} data-testid="web-owned-source-remove-confirm"
          onClick={() => void retire(source.id)}>{removing ? "正在撤回…" : "确认撤回"}</button>
      </div>}
      {source.agents.length === 0 ? <p>这个工作区暂无已发布的 Agent。</p> : <ul className="web-owned-agent-list">
        {source.agents.map(agent => <li key={agent.id} data-testid="web-owned-agent" data-agent-id={agent.id} data-status={agent.status}>
          <span className="friends-portrait-label">
            <SyncedAgentAvatar name={agent.name} appearance={agent.appearance} actorCode={actorCode} sourceId={source.id} agentId={agent.id} size="small" />
            <span><strong>{agent.name}</strong>{agent.description && <small>{agent.description}</small>}</span>
          </span>
          {source.webChat ? <button type="button" className="web-button" data-testid="web-owned-agent-open"
            onClick={() => onOpenChat(source.id, agent.id, source.name)}>{source.webChat.online ? "打开对话" : "来源离线"}</button>
            : <small>{statusLabels.get(agent.status) ?? "状态未知"}</small>}
        </li>)}
      </ul>}
    </li>)}</ul>}
  </section>;
}
