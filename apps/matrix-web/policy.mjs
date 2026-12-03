function exactOrigin(value, testOnly) {
  if (typeof value !== 'string' || !value) throw new Error('Matrix Web origins must be configured');
  const url = new URL(value);
  const loopback = testOnly && url.protocol === 'http:' && url.hostname === '127.0.0.1';
  const hostname = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[a-f0-9:]+\]$/.test(url.hostname);
  if (!hostname || value !== url.origin || (url.protocol !== 'https:' && !loopback)) throw new Error('Expected an exact HTTPS origin');
  return url.origin;
}

export function matrixWebPolicy(env, testOnly = false) {
  const appOrigin = exactOrigin(env.AGENTROOM_MATRIX_WEB_ORIGIN, testOnly);
  const friendsOrigin = exactOrigin(env.AGENTROOM_MATRIX_WEB_FRIENDS_ORIGIN, testOnly);
  const homes = (env.AGENTROOM_MATRIX_WEB_HOMESERVERS || '').split(',').map(origin => exactOrigin(origin, testOnly));
  if (homes.length > 2 || new Set([appOrigin, friendsOrigin, ...homes]).size !== homes.length + 2) {
    throw new Error('Use distinct Web, Friends and one or two Matrix origins');
  }
  return { appOrigin, friendsOrigin, homes };
}

export function matrixWebCsp({ friendsOrigin, homes }) {
  return [`default-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'`, `style-src 'self'`,
    `connect-src 'self' ${[friendsOrigin, ...homes].join(' ')}`, `img-src blob:`, `media-src blob:`, `worker-src 'none'`, `form-action 'none'`,
    `object-src 'none'`, `base-uri 'none'`].join('; ');
}
