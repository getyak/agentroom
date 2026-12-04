import { useState } from "react";
import type { AgentConfiguration, AgentProfile } from "./types";

const thinkingLabels: Record<string, string> = {
  off: "关闭", none: "关闭", minimal: "极浅", low: "浅", medium: "中",
  high: "深", xhigh: "很深", max: "最大", ultra: "超高",
};
const thinkingLabel = (level: string) => thinkingLabels[level] || level;
const modelKey = (provider: string, model: string) => JSON.stringify([provider, model]);

export function AgentOptions({ profile, value, onChange, refreshing, onRefresh }: {
  profile?: AgentProfile | null; value: AgentConfiguration; onChange: (value: AgentConfiguration) => void; refreshing: boolean; onRefresh: () => void;
}) {
  const [manual, setManual] = useState(false);
  if (!profile?.thinkingLevels.length) return <p className="im-field-hint">模型与运行参数由所连接的服务管理。</p>;

  const followsModel = value.modelMode === "follow";
  const provider = (followsModel ? profile.defaults.provider : value.provider) || "";
  const model = (followsModel ? profile.defaults.model : value.model) || "";
  const findModel = (provider: string, model: string) => profile.models.find(item => item.provider === provider && item.id === model);
  const selected = findModel(provider, model);
  const defaultModel = findModel(profile.defaults.provider || "", profile.defaults.model || "");
  const levels = selected?.thinkingLevels || profile.thinkingLevels;
  const codex = profile.agentId === "codex";
  const supportsCustom = profile.agentId !== "pi";
  const custom = !followsModel && supportsCustom && (manual || !selected);
  const modelSelection = followsModel ? "follow" : custom ? "fixed" : modelKey(provider, model);
  const defaultThinking = profile.modelThinkingLevels?.[`${provider}/${model}`]
    || (codex && (model !== (profile.defaults.model || "") || provider !== (profile.defaults.provider || "")) ? "low" : profile.defaults.thinking);
  const automaticThinking = selected?.reasoning === false ? "off" : defaultThinking;
  const defaultName = defaultModel?.name || profile.defaults.model;
  const updateModel = (next: AgentConfiguration) => {
    const nextModel = findModel(
      (next.modelMode === "follow" ? profile.defaults.provider : next.provider) || "",
      (next.modelMode === "follow" ? profile.defaults.model : next.model) || "",
    );
    const allowed = nextModel?.thinkingLevels || profile.thinkingLevels;
    onChange({ ...next, thinking: value.thinking === "follow" || allowed.includes(value.thinking) ? value.thinking : "follow" });
  };

  return <section className="im-agent-options" aria-label="模型与思考深度" data-testid="im-agent-options">
    <div className="im-agent-fields">
      <label>模型
        <select data-testid="im-model-select" value={modelSelection} onChange={event => {
          const option = event.target.value;
          setManual(option === "fixed");
          if (option === "follow") {
            updateModel({ modelMode: "follow", thinking: value.thinking });
          } else if (option === "fixed") {
            updateModel({ modelMode: "fixed", provider: provider || profile.providers[0], model, thinking: value.thinking });
          } else {
            const next = profile.models.find(item => modelKey(item.provider, item.id) === option);
            if (next) updateModel({ modelMode: "fixed", provider: next.provider, model: next.id, thinking: value.thinking });
          }
        }}>
          <option value="follow">{defaultName ? `默认 · ${defaultName}` : "默认模型"}</option>
          {!followsModel && !custom && !selected && <option value={modelSelection} disabled>{model || "所选模型"}（暂不可用）</option>}
          {profile.models.map(item => <option key={modelKey(item.provider, item.id)} value={modelKey(item.provider, item.id)}>{profile.providers.length > 1 ? `${item.name} · ${item.provider}` : item.name}</option>)}
          {supportsCustom && <option value="fixed">自定义模型…</option>}
        </select>
      </label>
      <label>思考深度
        <select data-testid="im-model-thinking" value={value.thinking} onChange={event => onChange({ ...value, thinking: event.target.value })}>
          <option value="follow">{automaticThinking ? `${codex ? "最快" : "默认"} · ${thinkingLabel(automaticThinking)}` : "默认深度"}</option>
          {!levels.includes(value.thinking) && value.thinking !== "follow" && <option value={value.thinking} disabled>{thinkingLabel(value.thinking)}（当前模型不支持）</option>}
          {levels.map(level => <option key={level} value={level}>{thinkingLabel(level)}</option>)}
        </select>
      </label>
      {custom && <>
        <label>提供商
          <select data-testid="im-model-provider" value={provider} onChange={event => updateModel({ ...value, provider: event.target.value })}>
            {provider && !profile.providers.includes(provider) && <option value={provider} disabled>{provider}（暂不可用）</option>}
            {profile.providers.map(id => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
        <label>模型 ID
          <input required maxLength={160} value={model} data-testid="im-model-name" onChange={event => updateModel({ ...value, model: event.target.value })} placeholder="输入模型 ID" />
        </label>
      </>}
    </div>
    <div className="im-agent-options-footer">
      <span className="im-field-hint">从下一条消息起生效</span>
      <button type="button" className="im-text-button" disabled={refreshing} onClick={onRefresh} data-testid="im-profile-refresh">{refreshing ? "读取中…" : "刷新模型"}</button>
    </div>
  </section>;
}
