import { useState, type FormEvent } from "react";
import { Plus, Star, X } from "lucide-react";
import { RequestError } from "./api";
import { friendAction, friendError } from "./friend-api";
import { useFriendsAccount } from "./FriendsAccount";
import { contactLabelNameKey, friendLabelTarget, useContactLabels } from "./ContactLabels";
import { desktopBridge } from "./native";
import "./friends.css";

export type FriendContactPreference = {
  code: string;
  version: number;
  alias: string;
  note: string;
  labels: string[];
  labelsSet?: boolean;
  favorite: boolean;
  hidden: boolean;
};

export function SyncedFriendContactPreferences({ actorCode, code }: { actorCode: string; code: string }) {
  const { state, getSnapshot, setState, refresh } = useFriendsAccount();
  const localLabels = useContactLabels();
  if (state?.profile?.code !== actorCode || !state.auth?.signedIn || !state.contactPreferences) return null;
  const preference = state.contactPreferences.find(item => item.code === code);
  const target = friendLabelTarget(state.origin, actorCode, code);
  const assigned = target && localLabels?.snapshot.assignments[target];
  const legacyLabels = localLabels?.snapshot.labels.filter(label => assigned && assigned.includes(label.id)).map(label => label.name) ?? [];
  const isCurrent = () => {
    const { state } = getSnapshot();
    return state?.auth?.signedIn === true && state.profile?.code === actorCode;
  };
  async function save(value: FriendContactPreference) {
    if (!isCurrent()) throw new Error("登录状态已改变，请刷新后重试");
    try {
      const { labelsSet, ...contact } = value;
      const { contactPreference } = await friendAction<{ contactPreference: FriendContactPreference }>("contact-preferences-set", {
        ...contact, actorCode, ...(state.contactLabelOverrides && { labelsSet: labelsSet === true }),
        ...(desktopBridge() && { expectedProfileCode: actorCode }),
      });
      setState(current => {
        if (current?.auth?.signedIn !== true || current.profile?.code !== actorCode) return current;
        const preferences = current.contactPreferences ?? [];
        const existing = preferences.find(item => item.code === code);
        if (existing && existing.version > contactPreference.version) return current;
        return { ...current, contactPreferences: [...preferences.filter(item => item.code !== code), contactPreference] };
      });
    } finally {
      if (isCurrent()) void refresh({ fresh: true });
    }
  }
  return <FriendContactPreferences key={`${actorCode}:${code}`} code={code} value={preference} legacyLabels={legacyLabels} onSave={save} />;
}

function FriendContactPreferences({ code, value, legacyLabels, onSave }: {
  code: string;
  value?: FriendContactPreference;
  legacyLabels: string[];
  onSave: (value: FriendContactPreference) => Promise<void>;
}) {
  const [draft, setDraft] = useState<FriendContactPreference>();
  const [newLabel, setNewLabel] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  function edit() {
    const initial = value ?? { code, version: 0, alias: "", note: "", labels: [], labelsSet: false, favorite: false, hidden: false };
    setDraft(!initial.labelsSet && legacyLabels.length
      ? { ...initial, labels: legacyLabels.slice(0, 12), labelsSet: true }
      : initial);
    setNewLabel("");
    setError("");
  }

  function addLabel() {
    const name = newLabel.normalize("NFKC").trim();
    if (!draft || !name || [...name].length > 24 || draft.labels.length >= 12 ||
        draft.labels.some(label => contactLabelNameKey(label) === contactLabelNameKey(name))) return;
    setDraft({ ...draft, labels: [...draft.labels, name], labelsSet: true });
    setNewLabel("");
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave(draft);
      setDraft(undefined);
    } catch (error) {
      setError(error instanceof RequestError && error.code === "friend_state_changed"
        ? "此联系人的资料已在其他设备更新。请重新打开编辑。"
        : friendError(error));
    } finally {
      setSaving(false);
    }
  }

  return <section className="friends-card" data-testid="friend-contact-preferences" aria-label="我的联系人设置">
    <div className="friends-row">
      <h3>我的联系人设置</h3>
      {!draft && <button type="button" className="friends-text" onClick={edit} data-testid="friend-contact-preferences-edit">编辑</button>}
    </div>
    {draft ? <form onSubmit={save}>
      <fieldset disabled={saving}>
        <label className="friends-field">备注名<input value={draft.alias} maxLength={64}
          onChange={event => setDraft({ ...draft, alias: event.target.value })} data-testid="friend-contact-alias" /></label>
        <label className="friends-field">笔记<textarea value={draft.note} maxLength={500}
          onChange={event => setDraft({ ...draft, note: event.target.value })} data-testid="friend-contact-note" /></label>
        <div className="friends-actions" aria-label="标签">
          {draft.labels.map(label => <button type="button" className="friends-text" key={label}
            onClick={() => setDraft({ ...draft, labels: draft.labels.filter(value => value !== label), labelsSet: true })}
            data-testid={`friend-contact-label-remove-${contactLabelNameKey(label)}`}
            aria-label={`移除标签 ${label}`}><X size={13} aria-hidden="true" />{label}</button>)}
        </div>
        <div className="friends-row">
          <label className="friends-field">新标签<input value={newLabel} maxLength={48}
            onChange={event => setNewLabel(event.target.value)} onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); addLabel(); }
            }} data-testid="friend-contact-label" /></label>
          <button type="button" className="friends-text" onClick={addLabel}
            disabled={!newLabel.trim() || [...newLabel.normalize("NFKC").trim()].length > 24 || draft.labels.length >= 12}
            data-testid="friend-contact-label-add"><Plus size={16} aria-hidden="true" />添加标签</button>
        </div>
        <label className="friends-contact-toggle"><input type="checkbox" checked={draft.favorite}
          onChange={event => setDraft({ ...draft, favorite: event.target.checked })} data-testid="friend-contact-favorite" />收藏</label>
        <label className="friends-contact-toggle"><input type="checkbox" checked={draft.hidden}
          onChange={event => setDraft({ ...draft, hidden: event.target.checked })} data-testid="friend-contact-hide" />在联系人中隐藏</label>
      </fieldset>
      {error && <p role="alert" className="friends-error">{error}</p>}
      <div className="friends-actions">
        <button type="button" className="friends-text" disabled={saving} onClick={() => setDraft(undefined)}>取消</button>
        <button type="submit" className="friends-button primary" disabled={saving || !!newLabel.trim()}
          data-testid="friend-contact-preferences-save">{saving ? "正在保存…" : "保存"}</button>
      </div>
    </form> : value && <div data-testid="friend-contact-preferences-summary">
      {value.alias && <p>{value.alias}</p>}
      {value.note && <p className="friends-contact-note">{value.note}</p>}
      <div className="friends-actions">
        {value.favorite && <small><Star size={13} aria-hidden="true" />已收藏</small>}
        {value.hidden && <small>已隐藏</small>}
        {value.labels.map(label => <small key={label}>{label}</small>)}
      </div>
    </div>}
  </section>;
}
