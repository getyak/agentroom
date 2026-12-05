import { useRef, useState, type FormEvent } from "react";
import { Archive, ArchiveRestore, NotebookPen, Pencil, Pin, PinOff } from "lucide-react";
import { ContactLabels, matrixLabelTarget } from "./ContactLabels";
import { matrixContactPreferenceLimits, readMatrixContactPreferenceChange, type MatrixContactPreferenceChange } from "./matrix-contact-preference";
import type { MatrixCommand, MatrixRoomSummary, MatrixSnapshot } from "./matrix-contract";

const message = (error: unknown) => error instanceof Error
  ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
  : "暂时无法保存联系人设置，请重试";

function ContactTextEditor({ field, value, save }: {
  field: "alias" | "note";
  value: string;
  save(change: MatrixContactPreferenceChange): Promise<unknown>;
}) {
  const alias = field === "alias";
  const testId = `matrix-contact-${field}`;
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setEditing(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  if (!editing) return <button ref={trigger} type="button" className="friends-text matrix-edit-name" data-testid={testId}
    onClick={() => { setDraft(value); setError(""); setEditing(true); }}>
    {alias ? <Pencil size={15} aria-hidden="true" /> : <NotebookPen size={15} aria-hidden="true" />}
    {alias ? (value ? "修改备注名" : "设置备注名") : (value ? "修改私人笔记" : "添加私人笔记")}
  </button>;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await save(readMatrixContactPreferenceChange({ field, value: draft }));
      close();
    } catch (failure) { setError(message(failure)); }
    finally { setPending(false); }
  }
  return <form className="friends-field matrix-name-editor" data-testid={`${testId}-form`} onSubmit={event => void submit(event)}>
    <label className="friends-field">{alias ? "备注名" : "私人笔记"}
      {alias ? <input autoFocus data-testid={`${testId}-input`} maxLength={matrixContactPreferenceLimits.alias * 2}
        value={draft} onChange={event => setDraft(event.target.value)} disabled={pending} />
        : <textarea autoFocus data-testid={`${testId}-input`} rows={3} maxLength={matrixContactPreferenceLimits.note * 2}
          value={draft} onChange={event => setDraft(event.target.value)} disabled={pending} />}
    </label>
    {alias && <small>清空后恢复对方的显示名。</small>}
    {error && <p className="friends-error" role="alert">{error}</p>}
    <div className="friends-actions">
      <button type="submit" className="friends-button primary" data-testid={`${testId}-save`} disabled={pending}>保存</button>
      <button type="button" className="friends-text" data-testid={`${testId}-cancel`} disabled={pending} onClick={close}>取消</button>
    </div>
  </form>;
}

export function MatrixContactPreferences({ room, account, deviceId, act }: {
  room: MatrixRoomSummary;
  account?: string;
  deviceId?: string;
  act(command: MatrixCommand): Promise<MatrixSnapshot>;
}) {
  const [pending, setPending] = useState<"pinned" | "archived">();
  const [error, setError] = useState("");
  const { peerMxid, contactPreferences: prefs } = room;
  if (!account || !deviceId || !peerMxid || !room.accepted || room.peerMembership !== "join") return null;
  const save = (change: MatrixContactPreferenceChange) => act({
    action: "contact-preference-set", roomId: room.id, peerMxid, change, expectedAccount: account, expectedDeviceId: deviceId,
  });
  async function toggle(field: "pinned" | "archived") {
    if (pending) return;
    setPending(field);
    setError("");
    try { await save({ field, value: !prefs?.[field] }); }
    catch (failure) { setError(message(failure)); }
    finally { setPending(undefined); }
  }
  const PinIcon = prefs?.pinned ? PinOff : Pin;
  const ArchiveIcon = prefs?.archived ? ArchiveRestore : Archive;
  return <section aria-label="我的联系人设置" data-testid="matrix-contact-preferences">
    <ContactTextEditor field="alias" value={room.alias ?? ""} save={save} />
    {prefs?.note && <p dir="auto" className="matrix-contact-private-note" data-testid="matrix-contact-private-note">{prefs.note}</p>}
    <ContactTextEditor field="note" value={prefs?.note ?? ""} save={save} />
    <ContactLabels target={matrixLabelTarget(account, peerMxid)}
      synced={{ labels: prefs?.labels, save: labels => save({ field: "labels", value: labels }) }} />
    <button type="button" className="friends-text matrix-edit-name" data-testid="matrix-contact-pin"
      disabled={Boolean(pending)} aria-pressed={Boolean(prefs?.pinned)} onClick={() => void toggle("pinned")}>
      <PinIcon size={15} aria-hidden="true" />{prefs?.pinned ? "取消置顶" : "置顶联系人"}
    </button>
    <button type="button" className="friends-text matrix-edit-name" data-testid="matrix-contact-archive"
      disabled={Boolean(pending)} aria-pressed={Boolean(prefs?.archived)} onClick={() => void toggle("archived")}>
      <ArchiveIcon size={15} aria-hidden="true" />{prefs?.archived ? "恢复联系人" : "归档联系人"}
    </button>
    {error && <p className="friends-error" role="alert">{error}</p>}
  </section>;
}
