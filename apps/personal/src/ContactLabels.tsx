import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useState, type FormEvent, type ReactNode } from "react";
import { Check, Plus, Tag, X } from "lucide-react";
import { api } from "./api";
import { useFriendsAccount } from "./FriendsAccount";
import type { MatrixRoomSummary } from "./matrix-contract";
import "./contact-labels.css";

type Label = { id: string; name: string };
type LabelSnapshot = { revision: number; labels: Label[]; assignments: Record<string, string[]> };
type LabelAction =
  | { action: "assign"; target: string; name: string }
  | { action: "unassign"; target: string; labelId: string }
  | { action: "rename"; labelId: string; name: string }
  | { action: "delete"; labelId: string };

type MatrixLabelNames = { scope: string; names: string[] };
const empty: LabelSnapshot = { revision: -1, labels: [], assignments: {} };
export const contactLabelNameKey = (name: string) => name.normalize("NFKC").trim().toLowerCase();
const message = (error: unknown) => error instanceof Error ? error.message : "标签暂时无法保存，请重试。";

export const contactLabelTarget = (id: string) => JSON.stringify(["contact", id]);
export const matrixLabelTarget = (account?: string, peer?: string) =>
  account && peer ? JSON.stringify(["matrix", account, peer]) : undefined;
export const matrixAgentLabelTarget = (account: string | undefined, room: string, agent: string) =>
  account ? JSON.stringify(["matrix-agent", account, room, agent]) : undefined;
export const friendLabelTarget = (origin: string | undefined, account: string | undefined, person: string) =>
  origin && account ? JSON.stringify(["friends", origin, account, person]) : undefined;

const LabelContext = createContext<{
  snapshot: LabelSnapshot;
  filterLabels: Label[];
  active: string[];
  focusRequest: number;
  loadError: boolean;
  reload: () => void;
  setMatrixLabelNames: (names?: MatrixLabelNames) => void;
  matches: (target?: string, sharedLabels?: string[]) => boolean;
  change: (action: LabelAction) => Promise<void>;
  focus: (id: string) => void;
  toggle: (id: string) => void;
  clear: () => void;
} | null>(null);

export function ContactLabelsProvider({ children }: { children: ReactNode }) {
  const { state: friends } = useFriendsAccount();
  const [snapshot, setSnapshot] = useState(empty);
  const [selected, setSelected] = useState<string[]>([]);
  const [focusRequest, setFocusRequest] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [loadRequest, setLoadRequest] = useState(0);
  const [matrixLabelNames, setMatrixLabelNames] = useState<MatrixLabelNames>();
  const reload = useCallback(() => setLoadRequest(value => value + 1), []);
  const accept = useCallback((next: LabelSnapshot) => {
    setSnapshot(current => next.revision >= current.revision ? next : current);
    setLoadError(false);
  }, []);

  useEffect(() => {
    let active = true;
    void api<LabelSnapshot>("/contact-labels").then(next => {
      if (active) accept(next);
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [accept, loadRequest]);

  useEffect(() => {
    window.addEventListener("focus", reload);
    window.addEventListener("online", reload);
    return () => {
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", reload);
    };
  }, [reload]);

  const change = useCallback(async (action: LabelAction) => {
    accept(await api<LabelSnapshot>("/contact-labels", action));
    if (action.action === "delete") setSelected(current => current.filter(id => id !== action.labelId));
  }, [accept]);
  const labelsByName = new Map(snapshot.labels.map(label => [contactLabelNameKey(label.name), label]));
  if (friends?.auth?.signedIn) {
    const contacts = new Set([
      ...friends.relationships.filter(item => item.state === "accepted").map(item => item.person.code),
      ...(friends.socialContacts ?? []).filter(item => item.canMessage).map(item => item.person.code),
    ]);
    for (const preference of friends.contactPreferences ?? []) {
      if (!contacts.has(preference.code) || preference.hidden) continue;
      for (const name of preference.labels) {
        const key = contactLabelNameKey(name);
        if (!labelsByName.has(key)) labelsByName.set(key, { id: `friends-label/${friends.profile?.code}/${key}`, name });
      }
    }
  }
  if (matrixLabelNames) for (const name of matrixLabelNames.names) {
    const key = contactLabelNameKey(name);
    if (!labelsByName.has(key)) labelsByName.set(key, { id: `matrix-label/${matrixLabelNames.scope}/${key}`, name });
  }
  const filterLabels = [...labelsByName.values()];
  const filterKeys = new Map(filterLabels.map(label => [label.id, contactLabelNameKey(label.name)]));
  const active = selected.filter(id => filterKeys.has(id));
  const toggle = (id: string) => setSelected(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
  const focus = (id: string) => {
    setSelected([id]);
    setFocusRequest(value => value + 1);
  };
  const matches = (target?: string, sharedLabels: string[] = []) => {
    const assigned = target ? snapshot.assignments[target] : undefined;
    const shared = new Set(sharedLabels.map(contactLabelNameKey));
    return active.every(id => assigned?.includes(id) || shared.has(filterKeys.get(id) ?? ""));
  };

  return <LabelContext.Provider value={{ snapshot, filterLabels, active, focusRequest, loadError, reload, setMatrixLabelNames, matches, change, focus, toggle, clear: () => setSelected([]) }}>
    {children}
  </LabelContext.Provider>;
}

export function useContactLabels() {
  return useContext(LabelContext);
}

export function useMatrixContactLabelNames(scope: string | undefined, rooms: readonly Pick<MatrixRoomSummary, "contactPreferences">[]) {
  const setNames = useContactLabels()?.setMatrixLabelNames;
  const serialized = JSON.stringify([...new Set(rooms.flatMap(room => room.contactPreferences?.labels ?? []))].sort());
  useLayoutEffect(() => {
    setNames?.(scope ? { scope, names: JSON.parse(serialized) as string[] } : undefined);
    return () => setNames?.();
  }, [scope, serialized, setNames]);
}

function LabelLoadNotice({ reload }: { reload: () => void }) {
  return <div className="contact-label-management-row" role="status">
    <span>暂时无法读取标签</span>
    <button type="button" onClick={reload} data-testid="contact-label-retry">重试</button>
  </div>;
}

export function ContactLabels({ target, synced }: {
  target?: string;
  synced?: { labels?: string[]; save(labels: string[]): Promise<unknown> };
}) {
  const context = useContactLabels();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editorId = useId();
  if (!context || !target) return null;
  const { snapshot, change, focus, loadError, reload, filterLabels } = context;
  const awaitingLegacy = Boolean(synced && synced.labels === undefined && snapshot.revision < 0);
  const legacy = snapshot.labels.filter(label => snapshot.assignments[target]?.includes(label.id));
  const names = synced?.labels ?? legacy.map(label => label.name);
  const assigned = new Set(names.map(contactLabelNameKey));
  const available = synced ? [...filterLabels, ...names.flatMap(name => {
    const key = contactLabelNameKey(name);
    return filterLabels.some(label => contactLabelNameKey(label.name) === key) ? [] : [{ id: key, name }];
  })] : snapshot.labels;
  const shown = synced?.labels === undefined ? legacy : names.map(name => {
    const key = contactLabelNameKey(name);
    const matching = available.find(label => contactLabelNameKey(label.name) === key);
    return { id: matching?.id ?? key, name };
  });
  const queryKey = contactLabelNameKey(query);
  const duplicate = Boolean(synced && assigned.has(queryKey));
  const choices = available.filter(label => contactLabelNameKey(label.name).includes(queryKey));
  const existing = choices.find(label => contactLabelNameKey(label.name) === queryKey);
  const update = async (action: LabelAction) => {
    if (awaitingLegacy) return;
    setBusy(true);
    setError("");
    try {
      if (synced && action.action === "assign") await synced.save([...names, action.name]);
      else if (synced && action.action === "unassign") {
        const label = available.find(item => item.id === action.labelId);
        if (label) await synced.save(names.filter(name => contactLabelNameKey(name) !== contactLabelNameKey(label.name)));
      } else await change(action);
      if (action.action === "assign") setQuery("");
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    if (queryKey && !busy && !duplicate) void update({ action: "assign", target, name: query });
  };

  return <div className="contact-labels" aria-label="我的标签" data-testid="contact-labels">
    <div className="contact-label-row">
      {shown.slice(0, 3).map(label => <button type="button" key={label.id} className="contact-label-chip"
        data-testid={`contact-label-chip-${label.id}`} onClick={() => { setOpen(false); focus(label.id); }}>{label.name}</button>)}
      {shown.length > 3 && <button type="button" className="contact-label-edit" onClick={() => setOpen(value => !value)}
        aria-label={`还有 ${shown.length - 3} 个标签`} aria-controls={editorId} aria-expanded={open}
        data-testid="contact-label-more">+{shown.length - 3}</button>}
      <button type="button" className="contact-label-edit" onClick={() => setOpen(value => !value)}
        aria-controls={editorId} aria-expanded={open} data-testid="contact-label-edit"><Plus size={13} aria-hidden="true" />标签</button>
    </div>
    {open && <div className="contact-label-panel" id={editorId} data-testid="contact-label-editor">
      {loadError && <LabelLoadNotice reload={reload} />}
      <form className="contact-label-form" onSubmit={add}>
        <input aria-label="搜索或新建标签" placeholder="搜索或新建标签" maxLength={48} value={query}
          onChange={event => setQuery(event.target.value)} data-testid="contact-label-input" />
        <button type="submit" className="contact-label-action" data-testid="contact-label-add"
          disabled={busy || awaitingLegacy || !queryKey || duplicate}>
          {existing ? "添加" : "新建并添加"}
        </button>
      </form>
      {choices.length > 0 && <div className="contact-label-choices">
        {choices.map(label => <button type="button" className="contact-label-choice" aria-pressed={assigned.has(contactLabelNameKey(label.name))}
          key={label.id} disabled={busy || awaitingLegacy} data-testid={`contact-label-choice-${label.id}`}
          onClick={() => void update(assigned.has(contactLabelNameKey(label.name))
            ? { action: "unassign", target, labelId: label.id }
            : { action: "assign", target, name: label.name })}>
          <span>{label.name}</span>{assigned.has(contactLabelNameKey(label.name)) && <Check size={15} aria-hidden="true" />}
        </button>)}
      </div>}
      {error && <p role="alert" className="contact-label-error">{error}</p>}
    </div>}
  </div>;
}

export function ContactLabelFilters() {
  const context = useContactLabels();
  const [manage, setManage] = useState(false);
  const [draft, setDraft] = useState<Label>();
  const [removing, setRemoving] = useState<Label>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!context) return null;
  const { snapshot, filterLabels, active, change, toggle, clear, loadError, reload } = context;
  const visibleLabels = manage ? snapshot.labels : filterLabels;
  const affected = removing && Object.values(snapshot.assignments).filter(ids => ids.includes(removing.id)).length;
  const update = async (action: LabelAction) => {
    setBusy(true);
    setError("");
    try {
      await change(action);
      setDraft(undefined);
      setRemoving(undefined);
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  };

  return <div className="contact-label-filters">
    <details className="contact-label-menu">
      <summary data-testid="contact-label-filter-toggle"><Tag size={14} aria-hidden="true" />标签{active.length ? ` · ${active.length}` : ""}</summary>
      <div className="contact-label-panel">
        {loadError && <LabelLoadNotice reload={reload} />}
        {visibleLabels.length ? <div className="contact-label-choices">
          {visibleLabels.map(label => <div className="contact-label-management-row" key={label.id}>
            {manage ? <>
              <span>{label.name}</span>
              <button type="button" onClick={() => { setDraft(label); setRemoving(undefined); setError(""); }}
                data-testid={`contact-label-rename-${label.id}`}>重命名</button>
              <button type="button" onClick={() => { setRemoving(label); setDraft(undefined); setError(""); }}
                data-testid={`contact-label-delete-${label.id}`}>删除</button>
            </> : <label><input type="checkbox" checked={active.includes(label.id)} onChange={() => toggle(label.id)}
              data-testid={`contact-label-filter-${label.id}`} />{label.name}</label>}
          </div>)}
        </div> : !loadError && <p className="contact-label-hint">在联系人或 Agent 卡片上添加标签。</p>}
        {snapshot.labels.length > 0 && <button type="button" className="contact-label-edit" data-testid="contact-label-manage"
          onClick={() => { setManage(value => !value); setDraft(undefined); setRemoving(undefined); setError(""); }}>
          {manage ? "返回筛选" : "管理标签"}
        </button>}
        {manage && draft && <form className="contact-label-form" onSubmit={event => {
          event.preventDefault();
          if (contactLabelNameKey(draft.name) && !busy) void update({ action: "rename", labelId: draft.id, name: draft.name });
        }}>
          <input value={draft.name} maxLength={48} aria-label="新的标签名称" data-testid="contact-label-new-name"
            onChange={event => setDraft({ ...draft, name: event.target.value })} />
          <button type="submit" className="contact-label-action" disabled={busy || !contactLabelNameKey(draft.name)} data-testid="contact-label-save-name">保存</button>
        </form>}
        {manage && removing && <div className="contact-label-confirm" data-testid="contact-label-delete-confirm">
          <p>删除「{removing.name}」会从 {affected} 张卡片移除此标签。</p>
          <button type="button" className="contact-label-edit" onClick={() => setRemoving(undefined)} disabled={busy}>取消</button>
          <button type="button" className="contact-label-action" disabled={busy} data-testid="contact-label-confirm-delete"
            onClick={() => void update({ action: "delete", labelId: removing.id })}>删除标签</button>
        </div>}
        {error && <p role="alert" className="contact-label-error">{error}</p>}
      </div>
    </details>
    {active.length > 0 && <div className="contact-label-row" aria-label="使用中的标签筛选">
      {filterLabels.filter(label => active.includes(label.id)).map(label => <button type="button" className="contact-label-chip"
        key={label.id} aria-label={`移除「${label.name}」筛选`} onClick={() => toggle(label.id)}>{label.name}<X size={11} aria-hidden="true" /></button>)}
      {active.length > 1 && <button className="contact-label-edit" type="button" onClick={clear}>清除筛选</button>}
    </div>}
  </div>;
}
