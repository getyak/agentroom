export type AccountDraftValue = { version: number; text: string };
export type AccountDraftReceipt = { identity: string; actorCode: string; key: string; version?: number; editId?: string };

export type AccountDraftState = {
  text: string;
  version?: number;
  dirty: boolean;
  conflict?: AccountDraftValue;
};

export function editAccountDraft(draft: AccountDraftState, text: string): AccountDraftState {
  if (text === draft.text) return draft;
  if (draft.conflict?.text === text) return useOtherAccountDraft(draft);
  return { ...draft, text, dirty: true };
}

export function observeAccountDraft(draft: AccountDraftState, remote: AccountDraftValue): AccountDraftState {
  if (remote.version < Math.max(draft.version ?? 0, draft.conflict?.version ?? 0)) return draft;
  if (!draft.dirty || draft.text === remote.text) return { ...remote, dirty: false };
  if (draft.version === remote.version || (draft.version === undefined && remote.text === "")) {
    return { text: draft.text, version: remote.version, dirty: true };
  }
  return { ...draft, conflict: remote };
}

export function saveAccountDraft(draft: AccountDraftState, saved: AccountDraftValue): AccountDraftState {
  if (saved.version < Math.max(draft.version ?? 0, draft.conflict?.version ?? 0)) return draft;
  return { text: draft.text, version: saved.version, dirty: draft.text !== saved.text };
}

export function pendingAccountDraft(draft: AccountDraftState): AccountDraftValue | undefined {
  if (draft.version === undefined || !draft.dirty || draft.conflict) return undefined;
  return { text: draft.text, version: draft.version };
}

export function useOtherAccountDraft(draft: AccountDraftState): AccountDraftState {
  return draft.conflict ? { ...draft.conflict, dirty: false } : draft;
}

export function keepLocalAccountDraft(draft: AccountDraftState): AccountDraftState {
  if (!draft.conflict) return draft;
  return { text: draft.text, version: draft.conflict.version, dirty: true };
}
