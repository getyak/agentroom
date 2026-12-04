import { useState } from "react";
import type { ReactNode } from "react";
import "./agent-share-onboarding.css";

export type AgentShareMotion = { entrance?: "fade" | "rise"; avatar?: "float" | "pulse"; cue?: "glow" };
export type AgentShareGuide = { welcome?: string; starters?: string[]; motion?: AgentShareMotion };
export type AgentShareGuideDraft = { welcome: string; starters: string[]; motion: AgentShareMotion };

export function shareGuideSnapshot({ welcome, starters, motion }: AgentShareGuideDraft): AgentShareGuide | undefined {
  const prompts = starters.map(text => text.trim()).filter(Boolean);
  const { entrance, avatar, cue } = motion;
  const effects = { entrance, avatar, cue };
  const cleaned = welcome.trim();
  if (!cleaned && !prompts.length && !entrance && !avatar && !cue) return undefined;
  return { ...(cleaned && { welcome: cleaned }), ...(prompts.length && { starters: prompts }),
    ...((entrance || avatar || cue) && { motion: effects }) };
}

export function shareMotionAttributes(motion: AgentShareMotion | undefined) {
  return { "data-share-entrance": motion?.entrance, "data-share-avatar": motion?.avatar, "data-share-cue": motion?.cue };
}

export function AgentShareGuideContent({ guide, onPick, disabled }: {
  guide?: AgentShareGuide; onPick?: (text: string) => void; disabled?: boolean;
}) {
  if (!guide?.welcome && !guide?.starters?.length) return null;
  return <div className="share-onboarding-guide" data-testid="agent-share-guide">
    {guide.welcome && <p dir="auto" className="share-onboarding-welcome" data-testid="agent-share-welcome">{guide.welcome}</p>}
    {!!guide.starters?.length && <div>
      <strong>{onPick ? "选一个问题开始" : "可以试着问"}</strong>
      <ul>{guide.starters.map((text, index) => <li key={index}>
        {onPick ? <button type="button" className="friends-button" dir="auto" disabled={disabled}
          data-testid={`agent-share-starter-${index}`} onClick={() => onPick(text)}>{text}</button> : <span dir="auto">{text}</span>}
      </li>)}</ul>
    </div>}
  </div>;
}

export function AgentShareGuideEditor({ guide, onChange, preview, invalid }: {
  guide: AgentShareGuideDraft; onChange: (draft: AgentShareGuideDraft) => void; preview: ReactNode; invalid: boolean;
}) {
  const [play, setPlay] = useState(0);
  const snapshot = shareGuideSnapshot(guide);
  return <>
    <label className="friends-field">欢迎语
      <textarea value={guide.welcome} rows={2} maxLength={200} data-testid="im-agent-share-welcome"
        placeholder="欢迎带上你的草稿，我可以帮你理清下一步。"
        onChange={event => onChange({ ...guide, welcome: event.target.value })} />
    </label>
    <fieldset className="share-onboarding-editor">
      <legend>开场问题（选填）</legend>
      {guide.starters.map((value, index) => <input key={index} value={value} maxLength={160}
        aria-label={`开场问题 ${index + 1}`} placeholder={`问题 ${index + 1}`}
        data-testid={`im-agent-share-starter-${index}`}
        onChange={event => onChange({ ...guide, starters: guide.starters.map((text, position) => position === index ? event.target.value : text) })} />)}
      {invalid && <p className="friends-error" role="alert">每个开场问题应不同。</p>}
    </fieldset>
    <details className="share-onboarding-options">
      <summary data-testid="im-agent-share-advanced">高级动效</summary>
      <label className="friends-field">名片入场
        <select value={guide.motion.entrance ?? ""} data-testid="im-agent-share-motion-entrance"
          onChange={event => onChange({ ...guide, motion: { ...guide.motion, entrance: (event.target.value || undefined) as AgentShareMotion["entrance"] } })}>
          <option value="">关闭</option><option value="fade">淡入</option><option value="rise">上浮淡入</option>
        </select>
      </label>
      <label className="friends-field">头像动作
        <select value={guide.motion.avatar ?? ""} data-testid="im-agent-share-motion-avatar"
          onChange={event => onChange({ ...guide, motion: { ...guide.motion, avatar: (event.target.value || undefined) as AgentShareMotion["avatar"] } })}>
          <option value="">关闭</option><option value="float">轻浮</option><option value="pulse">呼吸</option>
        </select>
      </label>
      <label className="friends-field">开始按钮
        <select value={guide.motion.cue ?? ""} data-testid="im-agent-share-motion-cue"
          onChange={event => onChange({ ...guide, motion: { ...guide.motion, cue: event.target.value === "glow" ? "glow" : undefined } })}>
          <option value="">关闭</option><option value="glow">光圈提示</option>
        </select>
      </label>
    </details>
    <details className="share-onboarding-options">
      <summary data-testid="im-agent-share-preview" onClick={() => setPlay(current => current + 1)}>接收方预览</summary>
      <div key={play} className="share-onboarding-preview" {...shareMotionAttributes(snapshot?.motion)}>
        <div className="agent-share-identity">{preview}</div>
        <AgentShareGuideContent guide={snapshot} />
        <span className="friends-button primary share-onboarding-cue">开始对话</span>
      </div>
      {snapshot?.motion && <button type="button" className="friends-text" onClick={() => setPlay(current => current + 1)}
        data-testid="im-agent-share-replay">重播动效</button>}
    </details>
  </>;
}
