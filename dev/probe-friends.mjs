import { performance } from 'node:perf_hooks';

function publicOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Provide an HTTPS origin without credentials, a path, a query, or a fragment.');
  }
  return url.origin;
}

async function probe(origin, route, check) {
  const start = performance.now();
  let status, ray;
  try {
    const response = await fetch(origin + route, { signal: AbortSignal.timeout(12_000), redirect: 'error' });
    status = response.status;
    const header = response.headers.get('cf-ray');
    if (header && /^[a-f0-9]{16,32}-[A-Z]{3}$/i.test(header)) ray = header;
    if (status !== 200) {
      await response.body?.cancel();
      throw new Error('unexpected_http_status');
    }
    const problem = await check(response);
    return { route, ok: !problem, status, ms: Math.round(performance.now() - start), ray, problem };
  } catch (error) {
    const problem = error.message === 'unexpected_http_status' ? error.message : error.name;
    return { route, ok: false, status, ms: Math.round(performance.now() - start), ray, problem };
  }
}

try {
  const origin = publicOrigin(process.argv[2] || 'https://agentroom-friends.roamorrow.com');
  const pages = ['/app', '/friends'].map(route => probe(origin, route, async response => {
    const html = await response.text();
    return !response.headers.get('content-type')?.includes('text/html') || !/<div\s+id=["']root["']/.test(html)
      ? 'invalid_web_shell' : undefined;
  }));
  const api = probe(origin, '/api/friends', async response => {
    if (!response.headers.get('content-type')?.includes('application/json')) {
      await response.body?.cancel();
      return 'invalid_content_type';
    }
    const state = await response.json();
    if (state?.enabled !== true) return 'friends_disabled';
    if (!Array.isArray(state.relationships) || state.profile !== null) return 'invalid_account_state';
    if (state.auth?.required !== true || state.auth.signedIn !== false ||
        !(state.auth.available || state.auth.providers?.length)) return 'sign_in_unavailable';
  });
  const results = await Promise.all([...pages, api]);
  console.log(JSON.stringify({ origin, time: new Date().toISOString(), checks: results }));
  if (results.some(result => !result.ok)) process.exitCode = 1;
} catch (error) {
  console.error('Usage: node dev/probe-friends.mjs [https://friends.example.org]');
  process.exitCode = 1;
}
