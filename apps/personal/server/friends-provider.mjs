import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const token = () => randomBytes(32).toString('base64url');
const sha256 = value => createHash('sha256').update(value).digest('base64url');
// The server only stores the receipt hash. The client must return the receipt to recover the address.
const receiptEncryptionKey = receipt => createHash('sha256').update('agentroom-provider-email:').update(receipt).digest();

function sealEmail(email, receipt) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', receiptEncryptionKey(receipt), iv);
  const encrypted = Buffer.concat([cipher.update(email, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function openEmail(value, receipt) {
  const bytes = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', receiptEncryptionKey(receipt), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

const appleMailDomains = new Set(['icloud.com', 'me.com', 'mac.com', 'privaterelay.appleid.com']);
const lifetime = 10 * 60_000;
const invalid = () => new APIError(400, 'friend_provider_invalid', '登录请求无效或已过期，请重新登录');
const invalidReceipt = () => new APIError(422, 'friend_provider_invalid', '登录请求无效或已过期，请重新登录');
const unavailable = () => new APIError(503, 'friend_provider_unavailable', '此登录方式暂时不可用');
export const providerStartPath = '/auth/friends/start/';
export const providerCallbackPath = '/auth/friends/callback/';

const endpoints = {
  apple: {
    authorize: 'https://appleid.apple.com/auth/authorize',
    token: 'https://appleid.apple.com/auth/token',
    jwks: 'https://appleid.apple.com/auth/keys',
    issuer: 'https://appleid.apple.com',
  },
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
  },
};

export function friendsProvidersFromEnv(env) {
  const { AGENTROOM_FRIENDS_GOOGLE_CLIENT_ID: googleId, AGENTROOM_FRIENDS_GOOGLE_CLIENT_SECRET: clientSecret,
    AGENTROOM_FRIENDS_APPLE_SERVICES_ID: appleId, AGENTROOM_FRIENDS_APPLE_TEAM_ID: teamId,
    AGENTROOM_FRIENDS_APPLE_KEY_ID: keyId, AGENTROOM_FRIENDS_APPLE_PRIVATE_KEY: privateKey } = env;
  return {
    ...(googleId || clientSecret ? { google: { clientId: googleId, clientSecret } } : {}),
    ...(appleId || teamId || keyId || privateKey ? { apple: { clientId: appleId, teamId, keyId, privateKey: privateKey?.replaceAll('\\n', '\n') } } : {}),
  };
}

export async function configureFriendsProviders(providers, request = fetch) {
  const configs = new Map();
  const entries = Object.entries(providers || {});
  if (!entries.length) return configs;
  // Desktop's packaged utility is only a client of the standalone Friends service.
  const { createRemoteJWKSet, customFetch, importPKCS8, jwtVerify, SignJWT } = await import('jose');
  for (const [provider, input] of entries) {
    try {
      const { clientId } = input;
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9._-]{1,250}$/.test(clientId) || !Object.hasOwn(endpoints, provider)) throw new Error();
      const endpoint = endpoints[provider];
      let secret;
      if (provider === 'google') {
        if (typeof input.clientSecret !== 'string' || !input.clientSecret.trim()) throw new Error();
        secret = () => input.clientSecret;
      } else {
        if (!/^[A-Z0-9]{10}$/.test(input.teamId) || !/^[A-Z0-9]{10}$/.test(input.keyId)) throw new Error();
        const key = await importPKCS8(input.privateKey, 'ES256');
        secret = () => new SignJWT().setProtectedHeader({ alg: 'ES256', kid: input.keyId })
          .setIssuer(input.teamId).setSubject(clientId).setAudience(endpoint.issuer)
          .setIssuedAt().setExpirationTime('5m').sign(key);
      }
      const jwks = createRemoteJWKSet(new URL(endpoint.jwks), { [customFetch]: request, timeoutDuration: 5000 });
      configs.set(provider, { ...endpoint, clientId, secret, jwks, jwtVerify, request });
    } catch {
      throw new Error('Invalid Friends identity provider configuration');
    }
  }
  return configs;
}

export class FriendsProviderLogin {
  constructor(accounts, configs) {
    this.accounts = accounts;
    this.configs = configs;
    this.db = accounts.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS friend_provider_challenges (
        state TEXT PRIMARY KEY, provider TEXT NOT NULL, client TEXT NOT NULL, proof TEXT NOT NULL,
        verifier_hash TEXT NOT NULL, nonce TEXT NOT NULL, pkce TEXT NOT NULL, expires_at INTEGER NOT NULL,
        claimed INTEGER NOT NULL DEFAULT 0, receipt_hash TEXT UNIQUE, email_key TEXT,
        subject_key TEXT, requires_email INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS friend_provider_expiry ON friend_provider_challenges(expires_at);
      CREATE TABLE IF NOT EXISTS friend_provider_links (
        provider TEXT NOT NULL, email_key TEXT NOT NULL REFERENCES friend_accounts(email_key),
        subject_key TEXT NOT NULL, PRIMARY KEY(provider, email_key)
      );
    `);
    accounts.directory.transaction(() => {
      if (!this.db.prepare('PRAGMA table_info(friend_provider_challenges)').all().some(column => column.name === 'sealed_email')) {
        this.db.exec('ALTER TABLE friend_provider_challenges ADD COLUMN sealed_email TEXT');
      }
    });
  }

  start({ provider, client, verifierHash }, identity, origin) {
    if (!['web', 'mac', 'ios'].includes(client) || (client === 'web') !== identity.browser ||
        typeof verifierHash !== 'string' || !secretPattern.test(verifierHash)) throw invalid();
    if (!this.configs.has(provider)) throw unavailable();
    const state = token();
    const now = this.accounts.directory.clock();
    this.db.prepare('DELETE FROM friend_provider_challenges WHERE expires_at<=?').run(now);
    this.db.prepare('DELETE FROM friend_login_sessions WHERE expires_at<=?').run(now);
    this.db.prepare(`
      INSERT INTO friend_provider_challenges (state,provider,client,proof,verifier_hash,nonce,pkce,expires_at)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(state, provider, client, this.accounts.proof(identity), verifierHash, token(), token(), now + lifetime);
    return { state, url: origin + providerStartPath + state, ...(this.accounts.sendCode && { providerEmailCode: true }) };
  }

  authorization(state, origin) {
    if (!secretPattern.test(state)) throw invalid();
    const row = this.db.prepare('SELECT * FROM friend_provider_challenges WHERE state=? AND claimed=0 AND expires_at>?')
      .get(state, this.accounts.directory.clock());
    const config = row && this.configs.get(row.provider);
    if (!config) throw invalid();
    const { provider } = row;
    const url = new URL(config.authorize);
    url.search = new URLSearchParams({
      client_id: config.clientId, redirect_uri: origin + providerCallbackPath + provider,
      response_type: 'code', scope: provider === 'apple' ? 'email' : 'openid email', state, nonce: row.nonce,
      ...(provider === 'apple' ? { response_mode: 'form_post' }
        : { prompt: 'select_account', code_challenge: sha256(row.pkce), code_challenge_method: 'S256' }),
    }).toString();
    return url.href;
  }

  async callback(provider, params, origin) {
    const state = params.get('state');
    const code = params.get('code');
    const error = params.get('error');
    if (params.getAll('state').length !== 1 || !secretPattern.test(state || '') ||
        params.getAll('code').length > 1 || params.getAll('error').length > 1 ||
        (code && error) || (!code && !error) || (code && code.length > 2048)) throw invalid();
    const config = this.configs.get(provider);
    if (!config) throw unavailable();
    const row = this.db.prepare(`
      UPDATE friend_provider_challenges SET claimed=1 WHERE state=? AND provider=? AND claimed=0 AND expires_at>?
      RETURNING client,nonce,pkce
    `).get(state, provider, this.accounts.directory.clock());
    if (!row) throw invalid();
    const handoff = { client: row.client, state };
    if (error) return { ...handoff, status: ['access_denied', 'user_cancelled_authorize'].includes(error) ? 'cancelled' : 'failed' };
    try {
      const response = await config.request(config.token, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, redirect_uri: origin + providerCallbackPath + provider,
          client_id: config.clientId, client_secret: await config.secret(),
          ...(provider === 'google' && { code_verifier: row.pkce }),
        }),
      });
      if (!response.ok) { await response.body?.cancel(); throw invalid(); }
      const { id_token: signed } = await response.json();
      if (typeof signed !== 'string' || signed.length > 16384) throw invalid();
      const { payload } = await config.jwtVerify(signed, config.jwks, {
        issuer: config.issuer, audience: config.clientId, algorithms: ['RS256'],
        requiredClaims: ['sub', 'iss', 'aud', 'iat', 'exp', 'nonce'], maxTokenAge: '10m', clockTolerance: '10s',
      });
      if (payload.nonce !== row.nonce || !payload.sub || payload.aud !== config.clientId ||
          (payload.azp !== undefined && payload.azp !== config.clientId)) throw invalid();
      const verified = payload.email_verified === true || provider === 'apple' && payload.email_verified === 'true';
      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      const domain = email.split('@').at(-1);
      if (!verified || !email) return { ...handoff, status: 'email-required' };
      const emailKey = this.accounts.emailKey(email);
      const subjectKey = this.accounts.mac('provider-subject', provider, payload.sub);
      const authoritative = provider === 'apple' ? appleMailDomains.has(domain) : domain === 'gmail.com' || domain === payload.hd;
      const linked = !authoritative && this.linked(provider, emailKey, subjectKey);
      const needsEmail = !authoritative && !linked;
      const receipt = token();
      const now = this.accounts.directory.clock();
      const update = this.db.prepare(`
        UPDATE friend_provider_challenges SET receipt_hash=?,email_key=?,subject_key=?,requires_email=?,sealed_email=?,expires_at=?
        WHERE state=? AND expires_at>?
      `).run(digest(receipt), emailKey, authoritative ? null : subjectKey, Number(needsEmail),
        needsEmail && this.accounts.sendCode ? sealEmail(email, receipt) : null, now + lifetime, state, now);
      if (!update.changes) throw invalid();
      return { ...handoff, receipt, ...(needsEmail && { status: 'email-required' }) };
    } catch {
      return { ...handoff, status: 'failed' };
    }
  }

  linked(provider, emailKey, subjectKey) {
    return this.db.prepare('SELECT 1 FROM friend_provider_links WHERE provider=? AND email_key=? AND subject_key=?')
      .get(provider, emailKey, subjectKey);
  }

  readReceipt(receipt, verifier, identity, now) {
    if (typeof receipt !== 'string' || !secretPattern.test(receipt) ||
        typeof verifier !== 'string' || !secretPattern.test(verifier)) return null;
    return this.db.prepare(`
      SELECT provider, email_key, subject_key, requires_email, receipt_hash, sealed_email, expires_at FROM friend_provider_challenges
      WHERE receipt_hash=? AND verifier_hash=? AND proof=? AND expires_at>?
    `).get(digest(receipt), sha256(verifier), this.accounts.proof(identity), now);
  }

  async sendEmailCode(input, identity) {
    const { providerReceipt, providerVerifier } = input;
    const challenge = this.readReceipt(providerReceipt, providerVerifier, identity, this.accounts.directory.clock());
    if (!challenge?.requires_email || !challenge.sealed_email) throw invalidReceipt();
    let email;
    try { email = openEmail(challenge.sealed_email, providerReceipt); }
    catch { throw invalidReceipt(); }
    if (this.accounts.emailKey(email) !== challenge.email_key) throw invalidReceipt();
    const started = await this.accounts.start(email, identity);
    return { ...started, email, expiresAt: new Date(Math.min(Date.parse(started.expiresAt), challenge.expires_at)).toISOString() };
  }

  finish(input, identity) {
    return this.accounts.claim(input, identity, now => {
      const challenge = this.readReceipt(input.receipt, input.verifier, identity, now);
      if (!challenge || challenge.requires_email ||
          (challenge.subject_key && !this.linked(challenge.provider, challenge.email_key, challenge.subject_key))) return null;
      return {
        emailKey: challenge.email_key,
        consume: () => this.consume(challenge),
      };
    }, invalidReceipt);
  }

  confirmEmail(input, identity, emailKey, now) {
    const challenge = this.readReceipt(input.providerReceipt, input.providerVerifier, identity, now);
    if (!challenge?.requires_email) throw invalidReceipt();
    if (challenge.email_key !== emailKey) throw new APIError(422, 'friend_provider_email_mismatch', '请验证与所选登录方式一致的邮箱地址。');
    // The caller runs this after creating or recovering the email account, in the same transaction.
    return () => {
      this.db.prepare(`
        INSERT INTO friend_provider_links(provider,email_key,subject_key) VALUES (?,?,?)
        ON CONFLICT(provider,email_key) DO UPDATE SET subject_key=excluded.subject_key
      `).run(challenge.provider, emailKey, challenge.subject_key);
      this.consume(challenge);
    };
  }

  consume(challenge) {
    this.db.prepare('DELETE FROM friend_provider_challenges WHERE receipt_hash=?').run(challenge.receipt_hash);
  }

}

export async function providerCallbackParams(request, url) {
  if (request.method === 'GET') return url.searchParams;
  if (url.search || request.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw invalid();
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function writeProviderReturn(response, { client, ...result }, securityHeaders) {
  const nonce = token();
  const returnURL = client === 'web' ? '' :
    `${client === 'mac' ? 'agentroom' : 'agentstudio'}://friends-auth?${new URLSearchParams(result)}`;
  const title = result.receipt && !result.status ? '已完成验证' : result.status === 'cancelled' ? '已取消登录' : '请返回继续登录';
  const resume = returnURL ? `<a href="${returnURL.replaceAll('&', '&amp;')}">返回 AgentRoom</a>` : '<p>可以关闭此页，回到 AgentRoom。</p>';
  const script = returnURL ? `window.location.replace(${JSON.stringify(returnURL)});` :
    `const result=${JSON.stringify(result)}; const channel=new BroadcastChannel('agentroom-friends-'+result.state); channel.postMessage(result); channel.close(); window.close();`;
  response.writeHead(200, {
    ...securityHeaders,
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`,
    'Content-Type': 'text/html; charset=utf-8',
  });
  response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · AgentRoom</title><style>body{color-scheme:light dark;font:16px system-ui;margin:18vh auto 0;padding:24px;max-width:26rem}h1{font-size:1.65rem}a{display:inline-block;padding:.7rem 1rem;color:white;background:#176649;border-radius:.65rem;text-decoration:none}</style><main><h1>${title}</h1>${resume}</main><script nonce="${nonce}">${script}</script></html>`);
}
