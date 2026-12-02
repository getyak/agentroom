import { useEffect, useState } from "react";
import { useFriendsAccount } from "./FriendsAccount";
import { readOwnedAgentSources, webSessionChanged, type OwnedAgentSource } from "./web-agent-api";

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

export function WebOwnedAgentSources({ actorCode, onSessionChanged, onOpenChat }: {
  actorCode: string;
  onSessionChanged: () => void;
  onOpenChat: (sourceId: string, agentId: string) => void;
}) {
  const { getSnapshot } = useFriendsAccount();
  const [sources, setSources] = useState<OwnedAgentSource[]>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const loading = !sources && !failed;

  useEffect(() => {
    const controller = new AbortController();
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

  function refresh() {
    setFailed(false);
    setSources(undefined);
    setRevision(value => value + 1);
  }

  return <section className="web-agent-catalog" aria-label="我的工作区" data-testid="web-owned-agent-sources">
    <header><h2>我的工作区</h2><button type="button" className="web-button" disabled={loading}
      data-testid="web-owned-agent-sources-refresh" onClick={refresh}>刷新</button></header>
    {loading && <p role="status">正在读取工作区目录…</p>}
    {failed && <p className="web-action-error" role="alert">暂时无法读取工作区目录，请刷新重试。</p>}
    {sources?.length === 0 && <p>当前账号没有已发布的工作区。在 Mac 上启用 iPhone 伴侣并选择要共享的 Agent 后，即可在这里查看。</p>}
    {!!sources?.length && <ul className="web-owned-source-list">{sources.map(source => <li key={source.id}
      data-testid="web-owned-agent-source" data-source-id={source.id}>
      <div className="web-owned-source-heading">
        <h3>{source.name}</h3>
        <small>最近发布 <time dateTime={source.updatedAt}>{sourceDate.format(new Date(source.updatedAt))}</time></small>
      </div>
      {source.agents.length === 0 ? <p>这个工作区暂无已发布的 Agent。</p> : <ul className="web-owned-agent-list">
        {source.agents.map(agent => <li key={agent.id} data-testid="web-owned-agent" data-agent-id={agent.id} data-status={agent.status}>
          <span><strong>{agent.name}</strong>{agent.description && <small>{agent.description}</small>}</span>
          {source.webChat ? <button type="button" className="web-button" data-testid="web-owned-agent-open"
            onClick={() => onOpenChat(source.id, agent.id)}>{source.webChat.online ? "打开对话" : "来源离线"}</button>
            : <small>{statusLabels.get(agent.status) ?? "状态未知"}</small>}
        </li>)}
      </ul>}
    </li>)}</ul>}
  </section>;
}
