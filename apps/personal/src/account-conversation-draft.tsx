import { useCallback, useEffect, useRef, useState } from "react";
import { RequestError } from "./api";
import { friendAction } from "./friend-api";
import { friendDraftScope } from "./friend-draft-handoff";
import { useFriendsAccount } from "./FriendsAccount";
import { desktopBridge } from "./native";
import { editAccountDraft, keepLocalAccountDraft, observeAccountDraft, pendingAccountDraft, saveAccountDraft,
  useOtherAccountDraft, type AccountDraftState, type AccountDraftValue } from "./account-draft-state";

type DraftReply = { draft: AccountDraftValue & { key: string } };
type LocalDraft = { text: string; release: () => void };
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
    if (typeof value?.text === "string") return { text: value.text, version: typeof value.version === "number" ? value.version : undefined, dirty: true };
  } catch { /* The in-memory draft remains usable when tab storage is unavailable. */ }
}

function storeLocalDraft(scope: string, draft: AccountDraftState) {
  try {
    if (draft.dirty) draftStorage().setItem(storageKey(scope), JSON.stringify({ text: draft.text, version: draft.version }));
    else draftStorage().removeItem(storageKey(scope));
    return true;
  } catch { /* The in-memory draft remains usable when tab storage is unavailable. */ }
  return false;
}

export function useAccountConversationDraft(actorCode: string | undefined, key: string | undefined, initialText = "",
  migrateLocalDraft?: () => LocalDraft | undefined) {
  const account = useFriendsAccount();
  const identity = ownDraftScope(account.state);
  const scope = identity && account.state?.conversationDrafts && account.state.profile?.code === actorCode && key
    ? JSON.stringify([identity, key])
    : undefined;
  const session = account.browserAuthEpoch;
  const name = account.getSnapshot;
  const [frame, render] = useState<AccountDraftState>({ text: initialText, dirty: Boolean(initialText) });
  const model = useRef(frame);
  const edits = useRef(0);
  const worker = useRef<{ scope: string; schedule: (read?: boolean) => void }>(undefined);
  const activeScope = useRef<string | undefined>(undefined);
  const requestedScope = useRef(scope);
  requestedScope.current = scope;
  const localDraft = useRef(migrateLocalDraft);
  localDraft.current = migrateLocalDraft;

  const apply = useCallback((update: (draft: AccountDraftState) => AccountDraftState) => {
    const next = update(model.current);
    if (next === model.current) return;
    if (model.current.text !== next.text) edits.current++;
    model.current = next;
    if (activeScope.current) storeLocalDraft(activeScope.current, next);
    render(next);
  }, []);

  useEffect(() => {
    const previousScope = activeScope.current;
    activeScope.current = scope;
    if (previousScope !== scope) edits.current++;
    if (previousScope && previousScope !== scope) {
      apply(() => ({ text: "", dirty: false }));
    }
    if (!scope || !key) return;
    const cached = readLocalDraft(scope);
    if (cached && !model.current.dirty) apply(() => cached);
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
    const active = () => alive && name().browserAuthEpoch === session && ownDraftScope(name().state) === identity;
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
          apply(current => observeAccountDraft(current, { text: draft.text, version: draft.version }));
        }
        const pending = pendingAccountDraft(model.current);
        if (!pending) return;
        const { draft } = await friendAction<DraftReply>("conversation-draft-set", { actorCode, key, ...pending });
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
  }, [scope, identity, key, session, name, actorCode, apply]);

  useEffect(() => { worker.current?.schedule(true); }, [account.state?.revision]);

  const edit = useCallback((value: string | ((current: string) => string)) => {
    apply(current => editAccountDraft(current, typeof value === "function" ? value(current.text) : value));
    worker.current?.schedule();
  }, [apply]);
  const generation = useCallback(() => edits.current, []);
  const clearSent = useCallback((sentGeneration: number) => {
    if (scope === requestedScope.current && session === name().browserAuthEpoch &&
        sentGeneration === edits.current) edit("");
  }, [edit, name, scope, session]);
  const useRemote = () => apply(useOtherAccountDraft);
  const keepLocal = () => { apply(keepLocalAccountDraft); worker.current?.schedule(); };

  return { enabled: Boolean(scope), text: activeScope.current === scope ? frame.text : "", edit, generation, clearSent,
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
