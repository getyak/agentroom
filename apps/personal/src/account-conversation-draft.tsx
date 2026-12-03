import { useCallback, useEffect, useRef, useState } from "react";
import { RequestError } from "./api";
import { friendAction } from "./friend-api";
import { friendDraftScope } from "./friend-draft-handoff";
import { useFriendsAccount } from "./FriendsAccount";
import { desktopBridge } from "./native";
import { editAccountDraft, keepLocalAccountDraft, observeAccountDraft, pendingAccountDraft, saveAccountDraft,
  useOtherAccountDraft, type AccountDraftReceipt, type AccountDraftState, type AccountDraftValue } from "./account-draft-state";

type DraftReply = { draft: AccountDraftValue & { key: string } };
type LocalDraft = { text: string; release: () => void };
export type AccountDraftDelivery = { generation: number; receipt?: AccountDraftReceipt };
const storageKey = (scope: string) => `agentroom.conversation-draft.${scope}`;
const draftStorage = () => desktopBridge() ? localStorage : sessionStorage;

function ownDraftScope(state: ReturnType<typeof useFriendsAccount>["state"]) {
  const known = friendDraftScope(state);
  if (known || desktopBridge() || !state) return known;
  return friendDraftScope({ ...state, origin: location.origin });
}

function readLocalDraft(scope: string) {
  try {
    const value = JSON.parse(draftStorage().getItem(storageKey(scope)) ?? "null");
    if (typeof value?.text === "string") return {
      text: value.text as string, version: typeof value.version === "number" ? value.version as number : undefined,
      dirty: true, editId: typeof value.editId === "string" ? value.editId as string : undefined,
    };
  } catch { /* The in-memory draft remains usable when tab storage is unavailable. */ }
}

function storeLocalDraft(scope: string, draft: AccountDraftState, editId?: string) {
  try {
    if (draft.dirty) draftStorage().setItem(storageKey(scope), JSON.stringify({ text: draft.text, version: draft.version, editId }));
    else draftStorage().removeItem(storageKey(scope));
    return true;
  } catch { /* The in-memory draft remains usable when tab storage is unavailable. */ }
  return false;
}

function receiptScope(receipt: AccountDraftReceipt) { return JSON.stringify([receipt.identity, receipt.key]); }

export function useAccountConversationDraft(actorCode: string | undefined, key: string | undefined, initialText = "",
  migrateLocalDraft?: () => LocalDraft | undefined) {
  const account = useFriendsAccount();
  const identity = ownDraftScope(account.state);
  const scope = identity && account.state?.conversationDrafts && account.state.profile?.code === actorCode && key
    ? JSON.stringify([identity, key])
    : undefined;
  const session = account.browserAuthEpoch;
  const getSnapshot = account.getSnapshot;
  const [frame, render] = useState<AccountDraftState>({ text: initialText, dirty: Boolean(initialText) });
  const model = useRef(frame);
  const edits = useRef(0);
  const editId = useRef<string | undefined>(undefined);
  const worker = useRef<{ scope: string; schedule: (read?: boolean) => void }>(undefined);
  const activeScope = useRef<string | undefined>(undefined);
  const recentDrafts = useRef({
    identity, session, values: new Map<string, { draft: AccountDraftState; editId?: string }>(),
  });
  const requestedScope = useRef(scope);
  requestedScope.current = scope;
  const localDraft = useRef(migrateLocalDraft);
  localDraft.current = migrateLocalDraft;

  const apply = useCallback((update: (draft: AccountDraftState) => AccountDraftState, observed = false, restoredEditId?: string) => {
    const previous = model.current;
    const next = update(previous);
    if (next === previous) return;
    if (previous.text !== next.text || observed && (
      previous.version !== undefined && previous.version !== next.version || previous.conflict?.version !== next.conflict?.version)) {
      edits.current++;
      editId.current = restoredEditId ?? crypto.randomUUID();
    }
    if (restoredEditId) editId.current = restoredEditId;
    model.current = next;
    if (activeScope.current) storeLocalDraft(activeScope.current, next, editId.current);
    render(next);
  }, []);

  useEffect(() => {
    const previousScope = activeScope.current;
    const recent = recentDrafts.current;
    const sameSession = recent.identity === identity && recent.session === session;
    if (!sameSession) {
      recent.values.clear();
      recent.identity = identity;
      recent.session = session;
    }
    if (previousScope !== scope || !sameSession) edits.current++;
    if (previousScope && (previousScope !== scope || !sameSession)) {
      if (sameSession) {
        if (recent.values.size >= 24) {
          const oldest = recent.values.keys().next().value;
          if (oldest !== undefined) recent.values.delete(oldest);
        }
        recent.values.set(previousScope, { draft: model.current, editId: editId.current });
      }
      activeScope.current = undefined;
      apply(() => ({ text: "", dirty: false }));
      editId.current = undefined;
    }
    activeScope.current = scope;
    if (!scope || !key) return;
    const remembered = recent.values.get(scope);
    recent.values.delete(scope);
    const saved = readLocalDraft(scope);
    const cached = saved ? { draft: saved, editId: saved.editId } : remembered;
    if (cached && !model.current.dirty) apply(() => cached.draft, true, cached.editId);
    const local = !cached && !model.current.dirty ? localDraft.current?.() : undefined;
    if (local) {
      const moved = editAccountDraft(model.current, local.text);
      if (storeLocalDraft(scope, moved)) {
        apply(() => moved);
        local.release();
      }
    }
    let alive = true, inFlight = false, readRequested = true;
    let timer: number | undefined;
    const active = () => {
      const current = getSnapshot();
      return alive && requestedScope.current === scope && current.browserAuthEpoch === session &&
        ownDraftScope(current.state) === identity;
    };
    const schedule = (read = false, delay = read ? 0 : 450) => {
      readRequested ||= read;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void synchronize(), delay);
    };
    const synchronize = async () => {
      if (!active() || inFlight || !navigator.onLine) return;
      inFlight = true;
      let retry = false, blocked = false;
      try {
        if (readRequested) {
          readRequested = false;
          const { draft } = await friendAction<DraftReply>("conversation-draft", { actorCode, key });
          if (!active() || draft.key !== key) return;
          apply(current => observeAccountDraft(current, { text: draft.text, version: draft.version }), true);
        }
        const pending = pendingAccountDraft(model.current);
        if (!pending) return;
        const { draft } = await friendAction<DraftReply>("conversation-draft-set", { actorCode, key, ...pending, editId: editId.current });
        if (!active() || draft.key !== key) return;
        apply(current => saveAccountDraft(current, { text: draft.text, version: draft.version }));
      } catch (error) {
        if (!active()) return;
        if (error instanceof RequestError && error.code === "friend_state_changed") {
          readRequested = true;
          retry = true;
        } else if (error instanceof RequestError && (error.status === 401 || error.code === "friend_login_changed")) {
          blocked = true;
          apply(() => ({ text: "", dirty: false }));
        } else if (error instanceof RequestError && [400, 403, 404].includes(error.status)) {
          blocked = true;
          if (error.status !== 400 && model.current.version !== undefined) apply(() => ({ text: "", dirty: false }));
        } else {
          readRequested = true;
          retry = true;
        }
      } finally {
        inFlight = false;
        if (active() && !blocked && (retry || readRequested || pendingAccountDraft(model.current))) {
          schedule(readRequested, retry ? 1000 : 450);
        }
      }
    };
    worker.current = { scope, schedule };
    const refresh = () => schedule(true);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
      if (worker.current?.scope === scope) worker.current = undefined;
    };
  }, [scope, identity, key, session, getSnapshot, actorCode, apply]);

  useEffect(() => { worker.current?.schedule(true); }, [account.state?.revision]);

  const edit = useCallback((value: string | ((current: string) => string)) => {
    apply(current => editAccountDraft(current, typeof value === "function" ? value(current.text) : value));
    worker.current?.schedule();
  }, [apply]);
  const captureDelivery = (): AccountDraftDelivery => ({
    generation: edits.current,
    ...(scope && scope === activeScope.current && identity && actorCode && key && {
      receipt: { identity, actorCode, key, version: model.current.version, editId: editId.current },
    }),
  });
  const clearSent = useCallback((delivery: { generation?: number; receipt?: AccountDraftReceipt }) => {
    const { receipt } = delivery;
    if (!receipt) {
      if (!requestedScope.current && delivery.generation === edits.current) edit("");
      return;
    }
    const snapshot = getSnapshot();
    const account = snapshot.state;
    if (ownDraftScope(account) !== receipt.identity || account?.profile?.code !== receipt.actorCode) return;
    const savedScope = receiptScope(receipt);
    const applyingHere = worker.current?.scope === savedScope && requestedScope.current === savedScope && delivery.generation !== undefined;
    if (applyingHere) {
      if (delivery.generation !== edits.current) return;
      apply(current => editAccountDraft(current, ""));
    } else {
      const local = readLocalDraft(savedScope);
      const remembered = recentDrafts.current.values.get(savedScope);
      if ((local && (!receipt.editId || local.editId !== receipt.editId)) ||
          (remembered?.draft.dirty && (!receipt.editId || remembered.editId !== receipt.editId))) return;
      if (local) storeLocalDraft(savedScope, { text: "", dirty: false });
      if (remembered && (receipt.editId && receipt.editId === remembered.editId ||
          !remembered.draft.dirty && receipt.version !== undefined && receipt.version === remembered.draft.version)) {
        recentDrafts.current.values.delete(savedScope);
      }
    }
    const clearedGeneration = edits.current;
    const workerInScope = () => requestedScope.current === savedScope && worker.current?.scope === savedScope &&
      getSnapshot().browserAuthEpoch === snapshot.browserAuthEpoch ? worker.current : undefined;

    // Send this receipt separately from the editor's debounce so it can complete after navigation.
    if (receipt.version !== undefined || receipt.editId) {
      void friendAction<DraftReply>("conversation-draft-clear", {
        actorCode: receipt.actorCode, key: receipt.key, version: receipt.version, editId: receipt.editId,
      }).then(({ draft }) => {
        const currentWorker = workerInScope();
        if (!currentWorker || draft.key !== receipt.key) return;
        if (applyingHere) apply(current => saveAccountDraft(current, draft));
        currentWorker.schedule(!applyingHere);
      }).catch(error => {
        const currentWorker = workerInScope();
        if (!currentWorker) return;
        if (applyingHere && clearedGeneration === edits.current && error instanceof RequestError &&
            error.code === "friend_state_changed") {
          apply(current => ({ ...current, dirty: false, conflict: undefined }));
        }
        currentWorker.schedule(true);
      });
    } else if (applyingHere) {
      workerInScope()?.schedule(true);
    }
  }, [apply, edit, getSnapshot]);
  const useRemote = () => apply(useOtherAccountDraft, true);
  const keepLocal = () => { apply(keepLocalAccountDraft, true); worker.current?.schedule(); };

  return { enabled: Boolean(scope), text: activeScope.current === scope ? frame.text : "", edit, captureDelivery, clearSent,
    changedOnAnotherDevice: activeScope.current === scope && Boolean(frame.conflict), useRemote, keepLocal };
}

export function AccountDraftConflict({ draft }: { draft: ReturnType<typeof useAccountConversationDraft> }) {
  if (!draft.changedOnAnotherDevice) return null;
  return <div className="friends-row" role="status" data-testid="account-draft-conflict">
    <span className="friends-muted">另一台设备也编辑了草稿</span>
    <button type="button" className="friends-button" data-testid="account-draft-use-remote" onClick={draft.useRemote}>使用另一台设备的草稿</button>
    <button type="button" className="friends-button" data-testid="account-draft-keep-local" onClick={draft.keepLocal}>保留这里的草稿</button>
  </div>;
}
