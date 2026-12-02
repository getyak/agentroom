type ScopeStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const activeScopeKey = 'agentroom-matrix-web-crypto-scope-v1';
export const cryptoCleanupMs = 1_500;

export function isCurrentCryptoScope(storage: ScopeStorage, prefix: string) {
  return storage.getItem(activeScopeKey) === prefix;
}

export function rememberCryptoScope(storage: ScopeStorage, prefix: string) {
  storage.setItem(activeScopeKey, prefix);
}

export async function retireCryptoScope(storage: ScopeStorage, prefix: string, closed: Promise<unknown>, clear: (prefix: string) => Promise<void>) {
  // Called under the app Web Lock. A copied session must fail its scope check before a pending delete can outlive the lock.
  if (isCurrentCryptoScope(storage, prefix)) storage.removeItem(activeScopeKey);
  const cleanup = closed.then(() => clear(prefix)).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, cryptoCleanupMs); })]);
  } finally {
    clearTimeout(timer);
  }
}
