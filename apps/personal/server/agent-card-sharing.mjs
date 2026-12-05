import { randomBytes, randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';
import { avatarChoices, normalizeAgentAvatar } from './agent-avatar.mjs';
import { normalizeEmail } from './friends-account.mjs';

export const agentCardActions = {
  'card-create': ['clientId', 'localAgentId', 'name', 'description', 'audience', 'recipient', 'shareDuration', 'requireApproval', 'profile', 'onboarding', 'mobileSource'],
  'card-list': ['management'], 'card-inbox': [], 'card-revoke': ['cardId', 'localAgentId', 'mobileSource'],
  'card-renew': ['cardId', 'localAgentId', 'expectedExpiresAt', 'shareDuration', 'clientId', 'mobileSource'],
  'card-owned-shares': ['actorCode', 'before', 'recipientCode'],
  'card-access-requests': ['actorCode', 'before', 'status'],
  'card-access-answer': ['actorCode', 'conversationId', 'requestId', 'decision', 'expectedShareExpiresAt'],
  'card-received': ['actorCode', 'before', 'verifyConversationIds', 'scope', 'ownerCode'],
  'card-sent-requests': ['actorCode', 'before', 'query', 'status'],
  'card-sent-request-open': ['actorCode', 'requestId'],
  'card-sent-request-withdraw': ['actorCode', 'requestId'],
  'card-received-answer': ['actorCode', 'cardId', 'decision'],
  'card-received-portrait': ['actorCode', 'cardId'],
  'card-received-handoff': ['actorCode', 'token', 'conversationId'],
  'card-received-resume': ['actorCode', 'conversationId', 'sessionBinding'],
  'card-received-excerpt-target': ['actorCode', 'conversationId'],
  'card-received-send-excerpt': ['actorCode', 'conversationId', 'targetBinding', 'sourceId', 'agentId', 'threadId', 'messageId',
    'reviewedReadId', 'freshReadId', 'start', 'end', 'clientId'],
  'card-received-excerpt-receipt': ['actorCode', 'conversationId', 'clientId'],
  'card-preview': ['token', 'nativePortrait'], 'card-open': ['token', 'nickname', 'handoff'],
  'card-view': ['token', 'conversationId'], 'card-send': ['token', 'conversationId', 'clientId', 'text', 'excerptScope'],
  'card-observe-read': ['token', 'conversationId', 'sequence'],
  'card-open-read': ['token', 'conversationId', 'version'],
  'card-withdraw': ['token', 'conversationId', 'requestId'],
  'card-handoff': ['token', 'conversationId'],
  'card-decide': ['conversationId', 'requestId', 'decision', 'expectedStatus', 'mobileSource'],
  'card-work': [], 'card-claim': ['jobId', 'claim'],
  'card-finish': ['jobId', 'claim', 'text', 'failed'],
};
export const publicAgentCardActions = new Set(['card-preview', 'card-open', 'card-view', 'card-observe-read', 'card-open-read', 'card-send', 'card-withdraw', 'card-handoff']);
export const agentCardShareExpirationVersion = 1;
export const agentCardShareApprovalVersion = 1;
export const browserBoundAgentCardActions = new Set([
  'card-received-resume', 'card-received-excerpt-target', 'card-received-send-excerpt', 'card-received-excerpt-receipt', 'card-access-answer',
]);
const accountAgentCardActions = new Set([
  'card-received', 'card-received-answer', 'card-received-portrait', 'card-received-handoff', ...browserBoundAgentCardActions,
  'card-sent-requests', 'card-sent-request-open', 'card-sent-request-withdraw', 'card-owned-shares',
  'card-access-requests',
]);
const sentRequestStatuses = new Set(['pending', 'approved', 'denied', 'withdrawn', 'expired']);

const hour = 3600_000;
const day = 24 * hour;
const pendingLifetime = day;
const abandonedLifetime = 7 * day;
const pendingPerCard = 24;
const conversationSeconds = 60 * day / 1000;
const receivedPageSize = 40;
const jobLifetime = 15 * 60_000;
const scopes = { once: hour, '1d': day, '7d': 7 * day, '30d': 30 * day };
const shareDurations = { '1d': day, '7d': 7 * day, '30d': 30 * day };
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const receiptPattern = /^[A-Za-z0-9_-]{22,80}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const friendPattern = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const randomToken = () => randomBytes(32).toString('base64url');
const error = (status, code, message) => new APIError(status, code, message);
const invalid = () => error(400, 'invalid_input', '请检查分享信息');
const unavailable = () => error(404, 'card_unavailable', '这张 Agent 名片已失效');
const required = () => error(401, 'card_conversation_required', '请从名片开启对话');
const denied = () => error(403, 'card_access_denied', '这次对话的授权已失效');
const shareEnded = () => error(403, 'card_share_expired', '这次分享已到期，仅可查看已有对话');
const mismatch = () => error(403, 'card_recipient_mismatch', '当前账号不是这张名片的受邀者');
const stale = () => error(409, 'card_request_changed', '对话申请已变化，请刷新后重试');
const revokedShare = () => error(409, 'card_share_revoked', '上次分享已撤销，请创建新链接');
const shareChanged = () => error(409, 'card_share_changed', '这份分享已变化，请刷新后确认');
const notRenewable = () => error(409, 'card_share_not_renewable', '这份分享无法续期，请检查状态或创建新链接');
const invalidHandoff = () => error(409, 'card_handoff_invalid', '打开 App 的授权已失效，请从原网页重试');
const limited = () => error(429, 'card_rate_limited', '这张名片的使用量已达上限，请稍后重试');

function validate(pattern, value) {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
  return value;
}

function field(value, limit, optional = false) {
  if (typeof value !== 'string' || value.length > limit || !optional && !value.trim()) throw invalid();
  return value.trim();
}

function emailHint(email) {
  const [address, domain] = email.split('@');
  return `${address[0]}•••@${domain[0]}•••.${domain.split('.').at(-1)}`;
}

function onboardingSnapshot(value) {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['welcome', 'starters', 'motion'].includes(key))) throw invalid();
  const snapshot = {};
  if (value.welcome !== undefined) {
    const welcome = field(value.welcome, 200, true);
    if (welcome) snapshot.welcome = welcome;
  }
  if (value.starters !== undefined) {
    if (!Array.isArray(value.starters) || value.starters.length > 3) throw invalid();
    const starters = value.starters.map(text => field(text, 160));
    if (new Set(starters).size !== starters.length) throw invalid();
    if (starters.length) snapshot.starters = starters;
  }
  if (value.motion !== undefined) {
    const choices = { entrance: ['fade', 'rise'], avatar: ['float', 'pulse'], cue: ['glow'] };
    const motion = value.motion;
    if (!motion || typeof motion !== 'object' || Array.isArray(motion) ||
        Object.keys(motion).some(key => !Object.hasOwn(choices, key) || !choices[key].includes(motion[key]))) throw invalid();
    const ordered = Object.entries(choices).filter(([key]) => Object.hasOwn(motion, key)).map(([key]) => [key, motion[key]]);
    if (ordered.length) snapshot.motion = Object.fromEntries(ordered);
  }
  return Object.keys(snapshot).length ? JSON.stringify(snapshot) : null;
}

function profileSnapshot(value) {
  if (value === undefined) return null;
  const keys = ['harness', 'color', 'icon', 'avatar', 'model'];
  const modelId = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,159}$/;
  const providerId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  const { harness, color, icon, avatar, model } = value;
  if (!['codex', 'pi'].includes(harness) || !avatarChoices.palette.includes(color) ||
      !['auto', 'spark', 'code', 'research', 'write', 'compass', 'brain', 'person'].includes(icon)) throw invalid();
  const snapshot = { harness, color, icon };
  if (avatar !== undefined) {
    if (typeof avatar?.seed !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(avatar.seed)) throw invalid();
    try { snapshot.avatar = normalizeAgentAvatar(avatar); } catch { throw invalid(); }
  }
  if (model !== undefined) {
    if (!model || typeof model !== 'object' || Array.isArray(model) || Object.keys(model).some(key => !['name', 'provider', 'thinking'].includes(key))) throw invalid();
    const name = validate(modelId, model.name), provider = validate(providerId, model.provider);
    const thinking = model.thinking === undefined ? undefined : validate(/^(off|minimal|low|medium|high|xhigh|max)$/, model.thinking);
    snapshot.model = { name, provider, ...(thinking && { thinking }) };
  }
  return JSON.stringify(snapshot);
}

function sessionToken(request, name) {
  const cookies = request.headers.cookie?.split(';') ?? [];
  const match = cookies.map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  const token = match?.slice(name.length + 1);
  return tokenPattern.test(token ?? '') ? token : null;
}

export class AgentCardSharing {
  constructor(directory, accounts, ownedWorkspaceRelay) {
    this.directory = directory;
    this.accounts = accounts;
    this.ownedWorkspaceRelay = ownedWorkspaceRelay;
    this.db = directory.db;
    this.clock = directory.clock;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_cards (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, owner TEXT NOT NULL REFERENCES people(code),
        device TEXT NOT NULL, local_agent_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
        audience TEXT NOT NULL, recipient TEXT NOT NULL, client_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0, share_open_until INTEGER,
        require_owner_approval INTEGER NOT NULL DEFAULT 0 CHECK(require_owner_approval IN (0,1)),
        onboarding TEXT, UNIQUE(owner,device,client_id)
      );
      CREATE TABLE IF NOT EXISTS agent_card_profiles (
        card_id TEXT PRIMARY KEY REFERENCES agent_cards(id) ON DELETE CASCADE, snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_card_renewals (
        card_id TEXT NOT NULL REFERENCES agent_cards(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, previous_expires_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(card_id,client_id)
      );
      CREATE INDEX IF NOT EXISTS agent_card_active_recipient
        ON agent_cards(audience,recipient,created_at DESC,id DESC) WHERE revoked=0;
      CREATE INDEX IF NOT EXISTS agent_card_owner_history ON agent_cards(owner,created_at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS agent_card_declines (
        card_id TEXT NOT NULL REFERENCES agent_cards(id) ON DELETE CASCADE,
        account TEXT NOT NULL REFERENCES people(code),
        PRIMARY KEY(card_id,account)
      );
      CREATE TABLE IF NOT EXISTS agent_card_conversations (
        id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES agent_cards(id),
        account TEXT REFERENCES people(code), nickname TEXT NOT NULL, access TEXT NOT NULL,
        request_id TEXT, decision TEXT, expires_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(card_id,account)
      );
      CREATE INDEX IF NOT EXISTS agent_card_conversation_card ON agent_card_conversations(card_id,updated_at);
      CREATE INDEX IF NOT EXISTS agent_card_conversation_created ON agent_card_conversations(card_id,created_at);
      CREATE INDEX IF NOT EXISTS agent_card_conversation_account ON agent_card_conversations(account) WHERE account IS NOT NULL;
      CREATE TABLE IF NOT EXISTS agent_card_sessions (
        token_hash TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_card_conversations(id),
        expires_at INTEGER NOT NULL, handoff INTEGER NOT NULL DEFAULT 0, account_session_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_card_session_expiry ON agent_card_sessions(expires_at);
      CREATE INDEX IF NOT EXISTS agent_card_session_conversation ON agent_card_sessions(conversation_id);
      CREATE TABLE IF NOT EXISTS agent_card_handoffs (
        token_hash TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agent_card_conversations(id),
        expires_at INTEGER NOT NULL, account_session_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_card_handoff_expiry ON agent_card_handoffs(expires_at);
      CREATE INDEX IF NOT EXISTS agent_card_handoff_conversation ON agent_card_handoffs(conversation_id);
      CREATE TABLE IF NOT EXISTS agent_card_messages (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES agent_card_conversations(id),
        client_id TEXT, role TEXT NOT NULL, text TEXT NOT NULL, status TEXT, created_at INTEGER NOT NULL,
        approval_status TEXT, approval_at INTEGER, approval_expires_at INTEGER,
        approval_choice TEXT, approval_share_expires_at INTEGER, web_excerpt_hash TEXT,
        UNIQUE(conversation_id,client_id)
      );
      CREATE INDEX IF NOT EXISTS agent_card_message_conversation ON agent_card_messages(conversation_id,seq);
      CREATE TABLE IF NOT EXISTS agent_card_jobs (
        id TEXT PRIMARY KEY REFERENCES agent_card_messages(id), conversation_id TEXT NOT NULL REFERENCES agent_card_conversations(id),
        status TEXT NOT NULL, claim_hash TEXT, deadline INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_card_active_jobs ON agent_card_jobs(conversation_id,status,deadline);
    `);
    const cardColumns = new Set(this.db.prepare('PRAGMA table_info(agent_cards)').all().map(column => column.name));
    if (!cardColumns.has('recipient_hint')) this.db.exec('ALTER TABLE agent_cards ADD COLUMN recipient_hint TEXT');
    if (!cardColumns.has('share_open_until')) {
      this.db.exec('ALTER TABLE agent_cards ADD COLUMN share_open_until INTEGER');
    }
    if (!cardColumns.has('require_owner_approval')) {
      this.db.exec('ALTER TABLE agent_cards ADD COLUMN require_owner_approval INTEGER NOT NULL DEFAULT 0 CHECK(require_owner_approval IN (0,1))');
    }
    if (!cardColumns.has('onboarding')) this.db.exec('ALTER TABLE agent_cards ADD COLUMN onboarding TEXT');
    const messageColumns = new Set(this.db.prepare('PRAGMA table_info(agent_card_messages)').all().map(column => column.name));
    for (const [column, type] of [['approval_status', 'TEXT'], ['approval_at', 'INTEGER'],
      ['approval_expires_at', 'INTEGER'], ['approval_choice', 'TEXT'], ['approval_share_expires_at', 'INTEGER'], ['web_excerpt_hash', 'TEXT']]) {
      if (!messageColumns.has(column)) this.db.exec(`ALTER TABLE agent_card_messages ADD COLUMN ${column} ${type}`);
    }
    // Old runtimes only retained the latest identifiable request on the conversation.
    this.db.exec(`UPDATE agent_card_messages AS m
      SET approval_status=CASE
        WHEN m.approval_status='pending' AND EXISTS(SELECT 1 FROM agent_card_jobs j WHERE j.id=m.id) THEN 'approved'
        WHEN c.decision='deny' THEN 'denied'
        WHEN c.decision IS NOT NULL THEN 'approved'
        ELSE 'pending' END,
        approval_at=COALESCE(m.approval_at, CASE WHEN m.approval_status='pending'
          THEN (SELECT j.created_at FROM agent_card_jobs j WHERE j.id=m.id) END),
        approval_expires_at=c.expires_at
      FROM agent_card_conversations AS c
      WHERE m.id=c.request_id AND m.role='visitor' AND c.account IS NOT NULL
        AND (m.approval_status IS NULL OR m.approval_status='pending' AND c.decision IS NOT NULL)
        AND (c.access='pending' OR c.decision IS NOT NULL)`);
    for (const table of ['agent_card_sessions', 'agent_card_handoffs']) {
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'account_session_hash')) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN account_session_hash TEXT`);
      }
    }
    if (!this.db.prepare('PRAGMA table_info(agent_card_conversations)').all().some(column => column.name === 'read_baseline')) {
      this.directory.transaction(() => this.db.exec(`
        ALTER TABLE agent_card_conversations ADD COLUMN read_baseline INTEGER NOT NULL DEFAULT 0;
        UPDATE agent_card_conversations SET read_baseline=coalesce((
          SELECT max(seq) FROM agent_card_messages WHERE conversation_id=agent_card_conversations.id AND role='agent'
        ),0) WHERE account IS NOT NULL;
      `));
    }
  }

  act(input, ctx) {
    const { action } = input;
    if (publicAgentCardActions.has(action)) {
      const card = this.card(input.token);
      ctx.checkCardRate(card.id);
      const cookie = this.cookieName(card);
      const credential = sessionToken(ctx.request, ctx.cookieKey(cookie));
      if (action === 'card-preview') {
        if (input.nativePortrait !== undefined && typeof input.nativePortrait !== 'boolean') throw invalid();
        const conversation = this.resume(card, ctx.session, credential);
        if (!conversation && this.shareExpired(card)) throw unavailable();
        const declined = card.audience !== 'public' && ctx.session && this.invitationDeclined(card.id, ctx.session.code);
        const eligible = !declined && (this.eligible(card, ctx.session) || Boolean(conversation));
        return { card: this.publicCard(card, eligible), eligible, canResume: Boolean(conversation),
          ...(declined && { declined: true }),
          authRequired: card.audience !== 'public' && !eligible && !declined, signedIn: Boolean(ctx.session),
          authAvailable: Boolean(this.accounts.sendCode), ...(this.accounts.providers.length && { authProviders: this.accounts.providers }), ...(ctx.macDownloadUrl && { macDownloadUrl: ctx.macDownloadUrl }) };
      }
      if (action === 'card-open') return this.open(card, input, ctx.session, credential, cookie, ctx.cookie);
      const conversation = this.resume(card, ctx.session, credential);
      if (!conversation) {
        if (this.shareExpired(card)) throw unavailable();
        if (card.audience !== 'public' && !this.eligible(card, ctx.session)) {
          if (!ctx.session) throw error(401, 'card_login_required', '请验证受邀邮箱后继续');
          throw mismatch();
        }
        throw required();
      }
      if (input.conversationId !== undefined && validate(uuidPattern, input.conversationId) !== conversation.id) {
        throw error(409, 'card_conversation_changed', '当前对话已切换，请重新打开名片');
      }
      if (action === 'card-view') return this.view(card, conversation);
      if (action === 'card-observe-read' || action === 'card-open-read') {
        if (!conversation.account || input.conversationId !== conversation.id) throw denied();
        const position = action === 'card-observe-read'
          ? { operation: 'observe', sequence: input.sequence } : { operation: 'open', version: input.version };
        return this.directory.setConversationRead(conversation.account, {
          key: `shared/${conversation.id}`, ...position,
        });
      }
      if (action === 'card-withdraw') return this.withdraw(conversation, input, ctx.session, credential);
      if (action === 'card-send') {
        const scope = input.excerptScope;
        if (scope === undefined) return this.send(input, () => ({ card, conversation }));
        if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
            Object.keys(scope).length !== 3 || !Number.isSafeInteger(scope.relationshipVersion) || scope.relationshipVersion < 1 ||
            !Number.isSafeInteger(scope.expiresAt) || scope.expiresAt < 1 ||
            input.conversationId !== conversation.id) throw invalid();
        if (ctx.browser || !ctx.session || !ctx.accountSessionHash || scope.actorCode !== ctx.session.code) throw denied();
        return this.send(input, now => {
          this.requireExcerptScope(conversation, input, ctx.session, ctx.accountSessionHash, scope, now);
          return { card, conversation, requireAllowed: true };
        });
      }
      const accountSessionHash = conversation.account_session_hash ?? (card.audience === 'public' ? null : ctx.accountSessionHash);
      return this.handoff(conversation, accountSessionHash);
    }
    if (accountAgentCardActions.has(action)) {
      if (!ctx.session) throw error(401, 'friend_login_required', '请先登录 Pile In 账号');
      if (input.actorCode !== ctx.session.code) throw error(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
      if (action === 'card-received') return this.received(input, ctx.session, ctx.origin);
      if (action === 'card-received-portrait') {
        const [card] = this.receivedRows(ctx.session.code, { cardId: validate(uuidPattern, input.cardId) });
        if (!card) throw unavailable();
        return { avatar: card.snapshot ? JSON.parse(card.snapshot).avatar : undefined };
      }
      if (action === 'card-owned-shares') return this.ownedShares(input, ctx.session);
      if (action === 'card-access-requests') return this.accessRequests(input, ctx.session);
      if (action === 'card-access-answer') return this.answerAccessRequest(input, ctx);
      if (action === 'card-received-answer') return this.answerReceived(input, ctx.session, ctx.origin);
      if (action === 'card-received-resume') return this.resumeReceived(input, ctx);
      if (action === 'card-received-excerpt-target') return this.directory.transaction(() => {
        const { card, targetBinding } = this.receivedExcerptScope(input, ctx, this.clock());
        return { cardId: card.id, ownerCode: card.owner, targetBinding };
      }, false);
      if (action === 'card-received-send-excerpt') return this.sendWebExcerpt(input, ctx);
      if (action === 'card-received-excerpt-receipt') return this.readWebExcerptReceipt(input, ctx);
      if (action === 'card-sent-requests') return this.sentRequests(input, ctx.session);
      if (action === 'card-sent-request-open' || action === 'card-sent-request-withdraw') {
        const requestId = validate(uuidPattern, input.requestId);
        const [request] = this.sentRequestRows(ctx.session.code, { requestId });
        if (!request || request.revoked || !this.eligible(request, ctx.session)) throw unavailable();
        const token = this.token(request);
        const conversationId = request.conversation_id;
        if (action === 'card-sent-request-withdraw') {
          const conversation = this.conversation(conversationId);
          this.withdraw(conversation, { token, conversationId, requestId }, ctx.session);
          return { withdrawn: true };
        }
        return { conversationId, url: `${ctx.origin}/friends#card=${token}` };
      }
      if (!ctx.accountSessionHash || ctx.browser) throw denied();
      const card = this.card(input.token);
      const conversation = this.conversation(validate(uuidPattern, input.conversationId));
      if (card.audience === 'public' || card.owner === ctx.session.code || conversation?.card_id !== card.id ||
          !this.validIdentity(card, conversation, ctx.session)) throw unavailable();
      return this.handoff(conversation, ctx.accountSessionHash);
    }
    if (!ctx.session || ctx.browser) throw denied();
    const { session } = ctx;
    switch (action) {
      case 'card-create': return this.create(input, session, ctx.origin, ctx.authorizeSource);
      case 'card-list':
        if (input.management !== undefined && typeof input.management !== 'boolean') throw invalid();
        return { cards: this.cards(session, ctx.origin, input.management) };
      case 'card-inbox': return { requests: this.inbox(session) };
      case 'card-revoke': return this.revoke(input, session, ctx.authorizeSource);
      case 'card-renew': return this.renew(input, session, ctx.authorizeSource);
      case 'card-decide': return this.decide(input, session, ctx.authorizeSource);
      case 'card-work': return this.work(session);
      case 'card-claim': return this.claim(input, session);
      case 'card-finish': return this.finish(input, session);
      default: throw invalid();
    }
  }

  cookieName(card) { return `agentroom_card_${card.id.replaceAll('-', '')}`; }

  token(card) {
    return Buffer.from(this.accounts.mac('agent-card', card.owner, card.device, card.id), 'hex').toString('base64url');
  }

  card(value) {
    if (typeof value !== 'string' || !tokenPattern.test(value)) throw unavailable();
    const card = this.db.prepare('SELECT * FROM agent_cards WHERE token_hash=? AND revoked=0').get(digest(value));
    if (!card) throw unavailable();
    return card;
  }

  shareExpired(card, now = this.clock()) {
    return card.share_open_until != null && card.share_open_until <= now;
  }

  profile(cardId) {
    return this.db.prepare('SELECT snapshot FROM agent_card_profiles WHERE card_id=?').get(cardId)?.snapshot ?? null;
  }

  profileShowcase(owner, token) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
    const card = this.db.prepare("SELECT id,share_open_until FROM agent_cards WHERE owner=? AND token_hash=? AND audience='public' AND revoked=0")
      .get(owner, digest(token));
    if (!card || this.shareExpired(card)) return null;
    const snapshot = this.profile(card.id);
    if (!snapshot) return {};
    const { harness, color, icon, avatar } = JSON.parse(snapshot);
    return { portrait: { harness, color, icon, ...(avatar && { avatar }) } };
  }

  publicCard(card, eligible) {
    const snapshot = eligible ? this.profile(card.id) : null;
    return { name: card.name, description: card.description, audience: card.audience, ownerName: this.directory.person(card.owner)?.name,
      ...(card.share_open_until != null && { expiresAt: card.share_open_until }),
      ...(card.require_owner_approval && { requiresApproval: true }),
      ...(snapshot && { profile: JSON.parse(snapshot) }),
      ...(eligible && card.onboarding && { onboarding: JSON.parse(card.onboarding) }) };
  }

  ownerCard(card, origin) {
    const token = this.token(card);
    return { id: card.id, localAgentId: card.local_agent_id, name: card.name, description: card.description,
      audience: card.audience, ...(card.audience === 'friend' && { recipient: card.recipient }),
      clientId: card.client_id, token, url: `${origin}/friends#card=${token}`, createdAt: card.created_at,
      ...(card.onboarding && { onboarding: JSON.parse(card.onboarding) }),
      ...(card.require_owner_approval && { requiresApproval: true }),
      ...(card.share_open_until != null && { expiresAt: card.share_open_until, expired: this.shareExpired(card) }) };
  }

  cards(session, origin, management) {
    return this.directory.transaction(() => {
      const now = this.clock();
      return this.db.prepare(`SELECT * FROM agent_cards WHERE owner=? AND device=? AND revoked=0
        ORDER BY (share_open_until IS NULL OR share_open_until>?) DESC,created_at DESC,id DESC`)
        .all(session.code, session.device, now).map(card => ({
          ...this.ownerCard(card, origin), ...(management && {
            management: this.ownerManagement(card, now), ...(this.canRenew(card, now) && { renewable: true }),
          }),
        }));
    }, false);
  }

  ownerManagement(card, now) {
    const targeted = card.audience !== 'public';
    const opened = targeted ? this.db.prepare(`SELECT account,access,created_at,updated_at,expires_at
      FROM agent_card_conversations WHERE card_id=? AND account IS NOT NULL
      ORDER BY created_at,id LIMIT 1`).get(card.id) : null;
    const access = opened && this.access(opened, now);
    const recipientName = card.audience === 'friend' ? this.directory.person(card.recipient)?.name : undefined;
    let status;
    const terminal = card.revoked ? 'revoked' : this.shareExpired(card, now) ? 'link_expired' : null;
    if (terminal) status = terminal;
    else if (!targeted) status = 'public_link';
    else if (card.audience === 'friend' && !this.verifiedFriend(card.owner, card.recipient)) status = 'relationship_ended';
    else if (opened && card.audience === 'email' && !this.eligible(card, { code: opened.account })) status = 'recipient_unavailable';
    else if (access === 'pending') status = 'awaiting_approval';
    else if (access === 'denied') status = 'denied';
    else if (access === 'allowed') status = 'authorized';
    else if (opened?.access === 'allowed') status = 'access_expired';
    else if (opened) status = 'accepted';
    else if (this.db.prepare('SELECT 1 FROM agent_card_declines WHERE card_id=?').get(card.id)) status = 'declined';
    else status = 'awaiting_recipient';
    const pendingRequests = status === 'public_link' ? this.db.prepare(`SELECT COUNT(*) AS n
      FROM agent_card_conversations WHERE card_id=? AND access='pending' AND updated_at>?`)
      .get(card.id, now - pendingLifetime).n : 0;
    return { status, ...(opened && { acceptedAt: opened.created_at }),
      ...(opened?.expires_at != null && { authorizedUntil: opened.expires_at }),
      ...(pendingRequests && { pendingRequests }), ...(recipientName && { recipientName }),
      ...(card.recipient_hint && { recipientHint: card.recipient_hint }) };
  }

  ownedShares({ before, recipientCode }, session) {
    if (before !== undefined && (!before || typeof before !== 'object' || Array.isArray(before) ||
        Object.keys(before).length !== 2 || !Number.isSafeInteger(before.createdAt) || before.createdAt < 0)) throw invalid();
    if (before) validate(uuidPattern, before.id);
    if (recipientCode !== undefined) validate(friendPattern, recipientCode);
    return this.directory.transaction(() => {
      const now = this.clock();
      const position = [session.code, before?.createdAt ?? Number.MAX_SAFE_INTEGER, before?.id ?? ''];
      const recipient = recipientCode && this.db.prepare('SELECT email_key FROM friend_accounts WHERE code=?').get(recipientCode);
      const revision = recipientCode ? this.directory.revision(session.code) : undefined;
      if (recipientCode && (!recipient || !this.verifiedFriend(session.code, recipientCode))) return { revision, shares: [] };
      const targeted = recipient ? `AND revoked=0 AND (share_open_until IS NULL OR share_open_until>?)
        AND ((audience='friend' AND recipient=?) OR (audience='email' AND recipient=?))
        AND NOT EXISTS(SELECT 1 FROM agent_card_declines d WHERE d.card_id=agent_cards.id AND d.account=?)` : '';
      const scope = recipient ? [now, recipientCode, recipient.email_key, recipientCode] : [];
      const rows = this.db.prepare(`SELECT * FROM agent_cards WHERE owner=? AND (created_at,id)<(?,?)
        ${targeted} ORDER BY created_at DESC,id DESC LIMIT ?`).all(...position, ...scope, receivedPageSize + 1);
      const page = rows.slice(0, receivedPageSize);
      const last = page.at(-1);
      return { ...(recipient && { revision }), shares: page.map(card => ({
        id: card.id, name: card.name, audience: card.audience, createdAt: card.created_at,
        ...(recipient && { agentId: this.accounts.mac('received-agent', card.owner, card.device, card.local_agent_id) }),
        ...(card.require_owner_approval && { requiresApproval: true }),
        ...(card.share_open_until != null && { expiresAt: card.share_open_until }),
        ...this.ownerManagement(card, now),
      })), ...(rows.length > page.length && { nextCursor: { createdAt: last.created_at, id: last.id } }) };
    }, false);
  }

  receivedRows(account, { before, cardId = null, scope, ownerCode } = {}) {
    const recipient = this.db.prepare('SELECT email_key FROM friend_accounts WHERE code=?').get(account);
    if (!recipient || (ownerCode && !this.verifiedFriend(account, ownerCode))) return [];
    const position = cardId ? 'card.id=:cardId' : '(card.created_at,card.id)<(:createdAt,:beforeId)';
    const at = cardId ? { ':cardId': cardId } : { ':createdAt': before?.createdAt ?? Number.MAX_SAFE_INTEGER, ':beforeId': before?.id ?? '' };
    const opened = 'EXISTS (SELECT 1 FROM agent_card_conversations opened WHERE opened.card_id=card.id AND opened.account=:account)';
    const notDeclined = `AND NOT EXISTS (SELECT 1 FROM agent_card_declines decision
      WHERE decision.card_id=card.id AND decision.account=:account)`;
    const visible = ownerCode ? `AND card.owner=:ownerCode ${notDeclined}`
      : scope === 'pending' ? `${notDeclined} AND NOT ${opened}`
      : scope === 'conversations' ? `AND ${opened}` : '';
    const lifetime = `AND (card.share_open_until IS NULL OR card.share_open_until>:now${ownerCode ? '' : ` OR ${opened}`})`;
    return this.db.prepare(`WITH matching AS (
        SELECT card.* FROM agent_cards card
          WHERE card.revoked=0 AND card.audience='email' AND card.recipient=:email AND card.owner<>:account AND ${position} ${visible} ${lifetime}
        UNION ALL
        SELECT card.* FROM agent_cards card
          WHERE card.revoked=0 AND card.audience='friend' AND card.recipient=:account AND card.owner<>:account AND ${position} ${visible} ${lifetime}
            AND EXISTS(SELECT 1 FROM relationships r WHERE r.low=min(card.owner,card.recipient)
              AND r.high=max(card.owner,card.recipient) AND r.state='accepted')
        ORDER BY created_at DESC,id DESC LIMIT :limit
      ) SELECT card.*, owner.name AS owner_name, profile.snapshot,
        decline.card_id IS NOT NULL AS declined, conversation.id AS conversation_id,
        conversation.access, conversation.expires_at, conversation.updated_at, conversation.read_baseline,
        (SELECT max(seq) FROM agent_card_messages WHERE conversation_id=conversation.id AND role='agent') AS read_sequence
      FROM matching card
      JOIN people owner ON owner.code=card.owner
      LEFT JOIN agent_card_profiles profile ON profile.card_id=card.id
      LEFT JOIN agent_card_declines decline ON decline.card_id=card.id AND decline.account=:account
      LEFT JOIN agent_card_conversations conversation ON conversation.card_id=card.id AND conversation.account=:account
      ORDER BY card.created_at DESC,card.id DESC`)
      .all({ ...at, ...(ownerCode && { ':ownerCode': ownerCode }), ':email': recipient.email_key, ':account': account, ':now': this.clock(),
        ':limit': cardId ? 1 : receivedPageSize + 1 });
  }

  receivedInvitation(card, origin) {
    const awaitingPrompt = card.require_owner_approval && card.access === 'unrequested';
    const statuses = { allowed: 'accepted', pending: 'awaiting_approval', denied: 'denied', unrequested: awaitingPrompt ? 'accepted' : 'expired' };
    const shareExpired = this.shareExpired(card);
    const status = shareExpired ? 'expired'
      : card.conversation_id ? statuses[this.access(card)] : card.declined ? 'declined' : 'pending';
    return {
      id: card.id, owner: { code: card.owner, name: card.owner_name },
      agent: {
        id: this.accounts.mac('received-agent', card.owner, card.device, card.local_agent_id),
        name: card.name, description: card.description,
        ...(card.snapshot && { profile: JSON.parse(card.snapshot) }),
        ...(card.onboarding && { onboarding: JSON.parse(card.onboarding) }),
      },
      audience: card.audience, status, createdAt: card.created_at,
      ...(card.require_owner_approval && { requiresApproval: true }),
      ...(card.share_open_until != null && { shareExpiresAt: card.share_open_until }),
      ...(shareExpired && { shareExpired: true }),
      ...(card.conversation_id && {
        conversationId: card.conversation_id, conversationUpdatedAt: card.updated_at,
        readSequence: card.read_sequence ?? 0, readBaseline: card.read_baseline,
        expiresAt: card.expires_at, url: `${origin}/friends#card=${this.token(card)}`,
      }),
    };
  }

  received(input, session, origin) {
    const { before, ownerCode } = input;
    if (before !== undefined) {
      if (!before || typeof before !== 'object' || Object.keys(before).length !== 2 ||
          !Number.isSafeInteger(before.createdAt) || before.createdAt < 0) throw invalid();
      validate(uuidPattern, before.id);
    }
    const verify = input.verifyConversationIds;
    if (ownerCode !== undefined) {
      validate(friendPattern, ownerCode);
      if (input.scope !== undefined || verify !== undefined) throw invalid();
    }
    if (input.scope !== undefined && (!['pending', 'conversations'].includes(input.scope) || verify !== undefined)) throw invalid();
    if (verify !== undefined && (!Array.isArray(verify) || verify.length > 80)) throw invalid();
    const conversationIds = verify === undefined ? undefined : [...new Set(verify.map(id => validate(uuidPattern, id)))];
    return this.directory.transaction(() => {
      const rows = this.receivedRows(session.code, { before, scope: input.scope, ownerCode });
      const page = rows.slice(0, receivedPageSize);
      const last = page.at(-1);
      return {
        revision: this.directory.revision(session.code),
        invitations: page.map(card => this.receivedInvitation(card, origin)),
        ...(conversationIds && { validConversationIds: this.validReceivedConversations(session, conversationIds) }),
        ...(rows.length > receivedPageSize && { nextCursor: { createdAt: last.created_at, id: last.id } }),
      };
    }, false);
  }

  sentRequestRows(account, { before, query = '', status = '', requestId = null } = {}) {
    const now = this.clock();
    return this.db.prepare(`WITH receipts AS (
      SELECT card.*, person.name AS owner_name, c.id AS conversation_id, m.id AS request_id,
        m.created_at AS requested_at, substr(m.text,1,120) AS summary, m.approval_at,
        COALESCE(m.approval_expires_at, CASE WHEN m.id=c.request_id THEN c.expires_at END) AS approval_deadline,
        CASE
          WHEN m.approval_status IN ('approved','denied','withdrawn') THEN m.approval_status
          WHEN m.status='withdrawn' THEN 'withdrawn'
          WHEN m.approval_status='pending' AND job.id IS NOT NULL THEN 'approved'
          WHEN m.status='failed' AND job.id IS NULL THEN 'expired'
          WHEN m.id=c.request_id AND c.decision='deny' THEN 'denied'
          WHEN m.id=c.request_id AND c.decision IS NOT NULL THEN 'approved'
          WHEN card.revoked OR card.share_open_until<=:now OR m.created_at<=:pendingCutoff OR m.id IS NOT c.request_id THEN 'expired'
          ELSE 'pending'
        END AS receipt_status
      FROM agent_card_conversations c
      JOIN agent_cards card ON card.id=c.card_id
      JOIN people person ON person.code=card.owner
      JOIN agent_card_messages m ON m.conversation_id=c.id
      LEFT JOIN agent_card_jobs job ON job.id=m.id
      WHERE c.account=:account AND m.role='visitor' AND card.audience IN ('email','friend')
        AND (m.approval_status IS NOT NULL OR m.status='withdrawn' OR m.status='failed' AND job.id IS NULL
          OR m.id=c.request_id AND (c.access='pending' OR c.decision IS NOT NULL))
        AND (:requestId IS NULL OR m.id=:requestId)
        AND (m.created_at,m.id)<(:createdAt,:beforeId)
        AND (:query='' OR instr(lower(card.name || ' ' || person.name),lower(:query))>0)
    ) SELECT * FROM receipts WHERE (:status='' OR receipt_status=:status)
      ORDER BY requested_at DESC,request_id DESC LIMIT :limit`)
      .all({ account, query, status, requestId, now, pendingCutoff: now - pendingLifetime,
        createdAt: before?.createdAt ?? Number.MAX_SAFE_INTEGER, beforeId: before?.id ?? '',
        limit: requestId ? 1 : receivedPageSize + 1 });
  }

  sentRequests(input, session) {
    const { before, status } = input;
    if (before !== undefined) {
      if (!before || typeof before !== 'object' || Object.keys(before).length !== 2 ||
          !Number.isSafeInteger(before.createdAt) || before.createdAt < 0) throw invalid();
      validate(uuidPattern, before.id);
    }
    if (status !== undefined && !sentRequestStatuses.has(status)) throw invalid();
    const query = input.query === undefined ? '' : field(input.query, 80, true);
    return this.directory.transaction(() => {
      const rows = this.sentRequestRows(session.code, { before, query, status });
      const page = rows.slice(0, receivedPageSize);
      const last = page.at(-1);
      return {
        requests: page.map(row => {
          const canOpen = !row.revoked && this.eligible(row, session);
          return { requestId: row.request_id, conversationId: row.conversation_id, agentName: row.name,
            owner: { code: row.owner, name: row.owner_name }, summary: row.summary, requestedAt: row.requested_at, status: row.receipt_status,
            ...(row.approval_at != null && { decidedAt: row.approval_at }),
            ...(row.approval_deadline != null && { expiresAt: row.approval_deadline }),
            canOpen,
          };
        }),
        ...(rows.length > receivedPageSize && { nextCursor: { createdAt: last.requested_at, id: last.request_id } }),
      };
    }, false);
  }

  validReceivedConversations(session, ids) {
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT card.*, c.id AS conversation_id
      FROM agent_card_conversations c JOIN agent_cards card ON card.id=c.card_id
      WHERE c.account=? AND card.revoked=0 AND card.audience<>'public' AND c.id IN (${placeholders})`)
      .all(session.code, ...ids);
    const valid = new Set(rows.filter(card => this.eligible(card, session)).map(card => card.conversation_id));
    return ids.filter(id => valid.has(id));
  }

  threadReadSequence(conversationId) {
    return this.db.prepare(`SELECT coalesce(max(seq),0) AS sequence FROM agent_card_messages
      WHERE conversation_id=? AND role='agent'`).get(conversationId).sequence;
  }

  resumeReceived(input, ctx) {
    if (!ctx.browserSessionHash) throw denied();
    const conversationId = validate(uuidPattern, input.conversationId);
    return this.directory.transaction(() => {
      const conversation = this.conversation(conversationId);
      if (conversation?.account !== ctx.session.code) throw unavailable();
      const card = this.db.prepare("SELECT * FROM agent_cards WHERE id=? AND revoked=0 AND audience<>'public' AND owner<>?")
        .get(conversation.card_id, ctx.session.code);
      if (!card || !this.validIdentity(card, conversation, ctx.session)) throw unavailable();
      const sessionBinding = this.accounts.mac('received-card-browser-session-v1', ctx.browserSessionHash, card.id, conversation.id);
      if (input.sessionBinding !== undefined) {
        if (validate(/^[a-f0-9]{64}$/, input.sessionBinding) !== sessionBinding) {
          throw error(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
        }
        return { confirmed: true };
      }
      const view = this.projectView(card, conversation);
      return { cardId: card.id, ownerCode: card.owner, card: this.publicCard(card, true), view, sessionBinding,
        ...(view.access === 'pending' && { pendingManageUrl: `${ctx.origin}/friends#card=${this.token(card)}` }) };
    }, false);
  }

  receivedExcerptScope(input, ctx, now) {
    if (!ctx.browserSessionHash) throw denied();
    const actor = ctx.session;
    const signedIn = this.db.prepare(`SELECT 1 FROM friend_login_sessions
      WHERE token_hash=? AND code=? AND device_key=? AND browser=1 AND expires_at>?`)
      .get(ctx.browserSessionHash, actor.code, actor.device, now);
    if (!signedIn) throw denied();
    const conversation = this.conversation(validate(uuidPattern, input.conversationId));
    if (conversation?.account !== actor.code) throw unavailable();
    const card = this.db.prepare("SELECT * FROM agent_cards WHERE id=? AND revoked=0 AND audience='friend' AND owner<>?")
      .get(conversation.card_id, actor.code);
    if (!card) throw unavailable();
    const relationship = this.directory.row(actor.code, card.owner);
    if (relationship?.state !== 'accepted' || !this.validIdentity(card, conversation, actor) || this.shareExpired(card, now) ||
        !Number.isSafeInteger(conversation.expires_at) || this.access(conversation, now) !== 'allowed') throw denied();
    const targetBinding = this.accounts.mac('web-agent-excerpt-target-v1', ctx.browserSessionHash, actor.code, card.owner,
      card.id, conversation.id, relationship.version, card.share_open_until, conversation.expires_at);
    return { card, conversation, targetBinding };
  }

  webExcerptClientId(ctx, card, conversation, clientId) {
    return this.accounts.mac('web-agent-excerpt-client-v1', ctx.browserSessionHash, card.id, conversation.id, clientId);
  }

  sendWebExcerpt(input, ctx) {
    return this.send(input, (now, clientId) => {
      const target = this.receivedExcerptScope(input, ctx, now);
      if (validate(/^[a-f0-9]{64}$/, input.targetBinding) !== target.targetBinding) throw stale();
      const text = this.ownedWorkspaceRelay.readExcerpt(input, ctx.session, ctx.browserSessionHash, now);
      const excerptHash = this.accounts.mac('web-agent-excerpt-proof-v1', target.targetBinding,
        input.sourceId, input.agentId, input.threadId, input.messageId, input.reviewedReadId, input.freshReadId, input.start, input.end);
      return { ...target, text, excerptHash, requireAllowed: true,
        receiptKey: this.webExcerptClientId(ctx, target.card, target.conversation, clientId) };
    }, { receiptOnly: true });
  }

  readWebExcerptReceipt(input, ctx) {
    const clientId = validate(receiptPattern, input.clientId);
    return this.directory.transaction(() => {
      const { card, conversation } = this.receivedExcerptScope(input, ctx, this.clock());
      const receiptKey = this.webExcerptClientId(ctx, card, conversation, clientId);
      const row = this.db.prepare(`SELECT 1 FROM agent_card_messages
        WHERE conversation_id=? AND client_id=? AND role='visitor' AND web_excerpt_hash IS NOT NULL`).get(conversation.id, receiptKey);
      return { accepted: Boolean(row) };
    }, false);
  }

  answerReceived(input, session, origin) {
    const cardId = validate(uuidPattern, input.cardId);
    if (!['accept', 'decline'].includes(input.decision)) throw invalid();
    return this.directory.transaction(() => {
      const [card] = this.receivedRows(session.code, { cardId });
      if (!card) throw unavailable();
      if (input.decision === 'accept') {
        if (card.declined) throw stale();
        if (!card.conversation_id) this.startConversation(card, session);
      } else {
        if (card.conversation_id) throw stale();
        if (!card.declined) {
          this.db.prepare('INSERT INTO agent_card_declines VALUES (?,?)').run(card.id, session.code);
          this.directory.bump(card.owner, session.code);
        }
      }
      return { invitation: this.receivedInvitation(this.receivedRows(session.code, { cardId })[0], origin) };
    });
  }

  bumpInvitation(card) {
    const recipient = card.audience === 'friend' ? card.recipient : card.audience === 'email'
      ? this.db.prepare('SELECT code FROM friend_accounts WHERE email_key=?').get(card.recipient)?.code : null;
    this.directory.bump(card.owner, ...(recipient ? [recipient] : []));
  }

  verifiedFriend(owner, recipient) {
    return Boolean(this.db.prepare(`SELECT 1 FROM relationships JOIN friend_accounts ON friend_accounts.code=?
      WHERE low=? AND high=? AND state='accepted'`).get(recipient, ...[owner, recipient].sort()));
  }

  hasEmailInvitationFrom(recipient, owner) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM agent_cards a JOIN friend_accounts f ON f.email_key=a.recipient
      WHERE a.owner=? AND f.code=? AND a.audience='email' AND a.revoked=0
        AND (a.share_open_until IS NULL OR a.share_open_until>? OR EXISTS(
          SELECT 1 FROM agent_card_conversations c WHERE c.card_id=a.id AND c.account=f.code)) LIMIT 1
    `).get(owner, recipient, this.clock()));
  }

  create(input, session, origin, authorizeSource) {
    const clientId = validate(receiptPattern, input.clientId);
    const localAgentId = validate(/^[A-Za-z0-9_-]{1,128}$/, input.localAgentId);
    const name = field(input.name, 80);
    const description = field(input.description ?? '', 400, true);
    const snapshot = profileSnapshot(input.profile);
    const onboarding = onboardingSnapshot(input.onboarding);
    if (input.shareDuration !== undefined && (typeof input.shareDuration !== 'string' || !Object.hasOwn(shareDurations, input.shareDuration))) throw invalid();
    const duration = input.shareDuration === undefined ? null : shareDurations[input.shareDuration];
    const { audience } = input;
    if (input.requireApproval !== undefined && (typeof input.requireApproval !== 'boolean' ||
      (audience === 'public' && !input.requireApproval))) throw invalid();
    const requireApproval = Number(audience !== 'public' && input.requireApproval === true);
    let recipient = '';
    let recipientHint = null;
    switch (audience) {
      case 'public':
        if (input.recipient !== undefined && input.recipient !== '') throw invalid();
        break;
      case 'friend':
        recipient = validate(friendPattern, input.recipient);
        if (!this.verifiedFriend(session.code, recipient)) throw mismatch();
        break;
      case 'email': {
        const address = normalizeEmail(input.recipient);
        recipientHint = emailHint(address);
        recipient = this.accounts.emailKey(address);
        break;
      }
      default: throw invalid();
    }
    const card = this.directory.transaction(() => {
      authorizeSource?.();
      const old = this.db.prepare('SELECT * FROM agent_cards WHERE owner=? AND device=? AND client_id=?')
        .get(session.code, session.device, clientId);
      if (old) {
        const { first } = this.db.prepare('SELECT MIN(previous_expires_at) AS first FROM agent_card_renewals WHERE card_id=?').get(old.id);
        const originalDeadline = first ?? old.share_open_until;
        if (old.local_agent_id !== localAgentId || old.name !== name || old.description !== description ||
            old.audience !== audience || old.recipient !== recipient || old.require_owner_approval !== requireApproval || this.profile(old.id) !== snapshot ||
            old.onboarding !== onboarding || (originalDeadline == null ? null : originalDeadline - old.created_at) !== duration) throw stale();
        if (old.revoked) throw revokedShare();
        return { ...old, share_open_until: originalDeadline };
      }
      const now = this.clock();
      const count = this.db.prepare(`SELECT count(*) AS n FROM agent_cards WHERE owner=? AND device=? AND revoked=0
        AND (share_open_until IS NULL OR share_open_until>?)`).get(session.code, session.device, now);
      if (count.n >= 24) throw limited();
      const created = { id: randomUUID(), owner: session.code, device: session.device, local_agent_id: localAgentId,
        name, description, audience, recipient, client_id: clientId, created_at: now, share_open_until: duration == null ? null : now + duration,
        require_owner_approval: requireApproval, onboarding };
      this.db.prepare(`INSERT INTO agent_cards(id,token_hash,owner,device,local_agent_id,name,description,audience,recipient,client_id,created_at,share_open_until,require_owner_approval,recipient_hint,onboarding)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(created.id, digest(this.token(created)), created.owner, created.device,
        localAgentId, name, description, audience, recipient, clientId, created.created_at, created.share_open_until, requireApproval, recipientHint, onboarding);
      if (snapshot) this.db.prepare('INSERT INTO agent_card_profiles VALUES (?,?)').run(created.id, snapshot);
      this.bumpInvitation(created);
      return created;
    });
    const result = this.ownerCard(card, origin);
    return { card: result, url: result.url };
  }

  canRenew(card, now) {
    if (card.revoked || card.share_open_until == null || this.shareExpired(card, now)) return false;
    if (card.audience === 'friend' && !this.verifiedFriend(card.owner, card.recipient)) return false;
    return !this.db.prepare('SELECT 1 FROM agent_card_declines WHERE card_id=?').get(card.id);
  }

  renew(input, session, authorizeSource) {
    const cardId = validate(uuidPattern, input.cardId);
    const agentId = validate(/^[A-Za-z0-9_-]{1,128}$/, input.localAgentId);
    const clientId = validate(receiptPattern, input.clientId);
    const { expectedExpiresAt, shareDuration } = input;
    if (!Number.isSafeInteger(expectedExpiresAt) || expectedExpiresAt <= 0 ||
        typeof shareDuration !== 'string' || !Object.hasOwn(shareDurations, shareDuration)) throw invalid();
    const extension = shareDurations[shareDuration];
    return this.directory.transaction(() => {
      authorizeSource?.();
      const card = this.db.prepare('SELECT * FROM agent_cards WHERE id=? AND owner=? AND device=? AND local_agent_id=?')
        .get(cardId, session.code, session.device, agentId);
      if (!card) throw unavailable();
      if (card.revoked) throw revokedShare();
      const prior = this.db.prepare(`SELECT previous_expires_at AS previousExpiresAt, expires_at AS expiresAt
        FROM agent_card_renewals WHERE card_id=? AND client_id=?`).get(cardId, clientId);
      if (prior) {
        if (prior.previousExpiresAt !== expectedExpiresAt || prior.expiresAt - prior.previousExpiresAt !== extension) throw shareChanged();
        return { renewal: { cardId, ...prior } };
      }
      const now = this.clock();
      if (!this.canRenew(card, now)) throw notRenewable();
      if (card.share_open_until !== expectedExpiresAt) throw shareChanged();
      const expiresAt = expectedExpiresAt + extension;
      if (expiresAt > 8_640_000_000_000_000) throw invalid();
      this.db.prepare('UPDATE agent_cards SET share_open_until=? WHERE id=?').run(expiresAt, cardId);
      this.db.prepare(`INSERT INTO agent_card_renewals(card_id,client_id,previous_expires_at,expires_at,created_at)
        VALUES (?,?,?,?,?)`).run(cardId, clientId, expectedExpiresAt, expiresAt, now);
      this.bumpInvitation(card);
      return { renewal: { cardId, previousExpiresAt: expectedExpiresAt, expiresAt } };
    });
  }

  revoke(input, session, authorizeSource) {
    const id = validate(uuidPattern, input.cardId);
    const agentId = input.localAgentId === undefined ? null : validate(/^[A-Za-z0-9_-]{1,128}$/, input.localAgentId);
    this.directory.transaction(() => {
      authorizeSource?.();
      const card = this.db.prepare('SELECT * FROM agent_cards WHERE id=? AND owner=? AND device=?')
        .get(id, session.code, session.device);
      if (!card || agentId && card.local_agent_id !== agentId) throw unavailable();
      if (card.revoked) return;
      this.db.prepare('UPDATE agent_cards SET revoked=1 WHERE id=?').run(id);
      this.db.prepare(`UPDATE agent_card_jobs SET status='cancelled' WHERE status IN ('queued','running')
        AND conversation_id IN (SELECT id FROM agent_card_conversations WHERE card_id=?)`).run(id);
      this.bumpInvitation(card);
    });
    return { revoked: true };
  }

  eligible(card, session) {
    if (card.audience === 'public') return true;
    if (!session) return false;
    if (card.audience === 'friend') return session.code === card.recipient && this.verifiedFriend(card.owner, session.code);
    return Boolean(this.db.prepare('SELECT 1 FROM friend_accounts WHERE code=? AND email_key=?').get(session.code, card.recipient));
  }

  friendshipRemoved(owner, recipient) {
    const cancelled = this.db.prepare(`UPDATE agent_card_jobs SET status='cancelled' WHERE status IN ('queued','running')
      AND conversation_id IN (
        SELECT c.id FROM agent_card_conversations c JOIN agent_cards a ON a.id=c.card_id
        WHERE a.audience='friend' AND ((a.owner=? AND a.recipient=?) OR (a.owner=? AND a.recipient=?))
      ) RETURNING id`).all(owner, recipient, recipient, owner);
    for (const job of cancelled) this.setMessage(job.id, 'denied');
  }

  conversation(id) { return this.db.prepare('SELECT * FROM agent_card_conversations WHERE id=?').get(id); }

  validIdentity(card, conversation, session, handoff = false) {
    if (!conversation) return false;
    if (conversation.account_session_hash && !this.db.prepare(`SELECT 1 FROM friend_login_sessions
      WHERE token_hash=? AND code=? AND browser=0 AND expires_at>?`)
      .get(conversation.account_session_hash, conversation.account, this.clock())) return false;
    return card.audience === 'public'
      ? !conversation.account
      : (session ? session.code === conversation.account : handoff) && this.eligible(card, { code: conversation.account });
  }

  cookieConversation(card, session, credential) {
    if (!credential) return null;
    const row = this.db.prepare(`SELECT c.*,s.handoff,s.account_session_hash FROM agent_card_sessions s JOIN agent_card_conversations c ON c.id=s.conversation_id
      WHERE s.token_hash=? AND s.expires_at>? AND c.card_id=?`).get(digest(credential), this.clock(), card.id);
    return this.validIdentity(card, row, session, row?.handoff === 1) ? row : null;
  }

  resume(card, session, credential) {
    const scoped = this.cookieConversation(card, session, credential);
    if (scoped) return scoped;
    if (card.audience !== 'public' && session && this.eligible(card, session)) {
      return this.db.prepare('SELECT * FROM agent_card_conversations WHERE card_id=? AND account=?').get(card.id, session.code);
    }
    return null;
  }

  invitationDeclined(cardId, account) {
    return Boolean(this.db.prepare('SELECT 1 FROM agent_card_declines WHERE card_id=? AND account=?').get(cardId, account));
  }

  startConversation(card, session, requestedNickname) {
    const now = this.clock();
    if (this.shareExpired(card, now)) throw unavailable();
    const guest = card.audience === 'public';
    if (!guest) {
      if (!session) throw error(401, 'card_login_required', '请验证受邀邮箱后继续');
      if (!this.eligible(card, session)) throw mismatch();
      if (this.invitationDeclined(card.id, session.code)) {
        throw error(403, 'card_invitation_declined', '你已拒绝这次邀请，可以请对方重新分享');
      }
    }
    const count = this.db.prepare('SELECT count(*) AS n FROM agent_card_conversations WHERE card_id=? AND created_at>?')
      .get(card.id, now - day);
    if (count.n >= 100) throw limited();
    const nickname = guest ? field(requestedNickname ?? '访客', 48) : session.name;
    const id = randomUUID();
    const requiresApproval = guest || Boolean(card.require_owner_approval);
    this.db.prepare(`INSERT INTO agent_card_conversations(id,card_id,account,nickname,access,expires_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, card.id, guest ? null : session.code, nickname,
      requiresApproval ? 'unrequested' : 'allowed', requiresApproval ? null : Math.min(now + 30 * day, card.share_open_until ?? Infinity), now, now);
    if (!guest) this.directory.bump(card.owner, session.code);
    return this.conversation(id);
  }

  open(card, input, session, credential, cookieName, makeCookie) {
    if (!this.shareExpired(card)) this.directory.transaction(() => this.pruneIdle(card.id));
    if (input.handoff === undefined) {
      const scoped = this.cookieConversation(card, session, credential);
      if (scoped) return this.view(card, scoped);
    }
    const result = this.directory.transaction(() => {
      const now = this.clock();
      let conversation;
      if (input.handoff !== undefined) {
        if (typeof input.handoff !== 'string' || !tokenPattern.test(input.handoff)) throw invalidHandoff();
        const key = digest(input.handoff);
        const handoff = this.db.prepare(`SELECT c.*,h.account_session_hash FROM agent_card_handoffs h JOIN agent_card_conversations c ON c.id=h.conversation_id
          WHERE h.token_hash=? AND h.expires_at>? AND c.card_id=?`).get(key, now, card.id);
        if (!this.validIdentity(card, handoff, session, true)) throw invalidHandoff();
        this.db.prepare('DELETE FROM agent_card_handoffs WHERE token_hash=?').run(key);
        conversation = handoff;
      } else {
        conversation = this.resume(card, session, credential) ?? this.startConversation(card, session, input.nickname);
      }
      this.db.prepare('DELETE FROM agent_card_sessions WHERE expires_at<=?').run(now);
      this.db.prepare(`DELETE FROM agent_card_sessions WHERE token_hash IN (
        SELECT token_hash FROM agent_card_sessions WHERE conversation_id=? ORDER BY expires_at DESC LIMIT -1 OFFSET 15
      )`).run(conversation.id);
      const key = randomToken();
      this.db.prepare(`INSERT INTO agent_card_sessions(token_hash,conversation_id,expires_at,handoff,account_session_hash)
        VALUES (?,?,?,?,?)`).run(digest(key), conversation.id, now + conversationSeconds * 1000,
        Number(input.handoff !== undefined), conversation.account_session_hash ?? null);
      return { conversation, key };
    });
    return { ...this.view(card, result.conversation), headers: { 'Set-Cookie': makeCookie(cookieName, result.key, conversationSeconds) } };
  }

  access(conversation, now = this.clock()) {
    if (conversation.access === 'allowed' && conversation.expires_at <= now ||
        conversation.access === 'pending' && conversation.updated_at + pendingLifetime <= now) return 'unrequested';
    return conversation.access;
  }

  expirePending(cardId) {
    const requests = this.db.prepare(`SELECT id,request_id FROM agent_card_conversations WHERE card_id=?
      AND access='pending' AND updated_at<=?`).all(cardId, this.clock() - pendingLifetime);
    for (const request of requests) {
      this.setMessage(request.request_id, 'failed');
      this.db.prepare("UPDATE agent_card_conversations SET access='unrequested',request_id=NULL WHERE id=?").run(request.id);
    }
  }

  pruneIdle(cardId) {
    const now = this.clock();
    this.expirePending(cardId);
    const stale = this.db.prepare(`SELECT c.id FROM agent_card_conversations c
      WHERE c.card_id=? AND c.account IS NULL AND c.access='unrequested' AND (
        (c.updated_at<=? AND NOT EXISTS(SELECT 1 FROM agent_card_messages m WHERE m.conversation_id=c.id)) OR
        (c.updated_at<=? AND NOT EXISTS(SELECT 1 FROM agent_card_jobs j WHERE j.conversation_id=c.id))
      ) LIMIT 100`).all(cardId, now - day, now - abandonedLifetime);
    for (const { id } of stale) {
      this.db.prepare('DELETE FROM agent_card_sessions WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM agent_card_handoffs WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM agent_card_messages WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM agent_card_conversations WHERE id=?').run(id);
    }
  }

  expireJobs(conversationId) {
    const expired = this.db.prepare(`UPDATE agent_card_jobs SET status='expired' WHERE conversation_id=?
      AND status IN ('queued','running') AND deadline<=? RETURNING id`).all(conversationId, this.clock());
    for (const job of expired) this.setMessage(job.id, 'failed');
  }

  setMessage(id, status) {
    this.db.prepare('UPDATE agent_card_messages SET status=? WHERE id=? AND status IS NOT ?').run(status, id, status);
  }

  busy(id) {
    return Boolean(this.db.prepare(`SELECT 1 FROM agent_card_jobs WHERE conversation_id=?
      AND status IN ('queued','running') AND deadline>? LIMIT 1`).get(id, this.clock()));
  }

  view(card, conversation) {
    const shareExpired = this.shareExpired(card);
    conversation = this.directory.transaction(() => {
      if (!shareExpired) this.expirePending(conversation.card_id);
      else if (conversation.access === 'pending') this.setMessage(conversation.request_id, 'failed');
      this.expireJobs(conversation.id);
      return this.conversation(conversation.id);
    });
    return this.projectView(card, conversation);
  }

  projectView(card, conversation) {
    const now = this.clock();
    const shareExpired = this.shareExpired(card, now);
    const access = shareExpired ? 'denied' : this.access(conversation, now);
    const expiredRequest = conversation.access === 'pending' && (shareExpired || access === 'unrequested') ? conversation.request_id : null;
    const rows = this.db.prepare(`SELECT m.id, m.role, m.text, m.created_at AS createdAt, m.seq,
      CASE WHEN m.id=? OR j.status IN ('queued','running') AND j.deadline<=? THEN 'failed' ELSE m.status END AS status
      FROM agent_card_messages m LEFT JOIN agent_card_jobs j ON j.id=m.id
      WHERE m.conversation_id=? ORDER BY m.seq`)
      .all(expiredRequest, now, conversation.id);
    const messages = rows.map(({ seq, ...message }) => conversation.account && message.role === 'agent'
      ? { ...message, readSequence: seq } : message);
    return { conversation: { id: conversation.id, nickname: conversation.nickname },
      ...(conversation.account && { readSequence: messages.findLast(message => message.role === 'agent')?.readSequence ?? 0,
        readBaseline: conversation.read_baseline }),
      access, expiresAt: access === 'allowed' ? conversation.expires_at : null, ...(shareExpired && { shareExpired: true }),
      ...(access === 'pending' && { pendingRequestId: conversation.request_id }),
      busy: this.busy(conversation.id), messages };
  }

  handoff(conversation, accountSessionHash = null) {
    const token = randomToken();
    this.directory.transaction(() => {
      const now = this.clock();
      this.db.prepare('DELETE FROM agent_card_handoffs WHERE expires_at<=?').run(now);
      this.db.prepare('DELETE FROM agent_card_handoffs WHERE conversation_id=? AND account_session_hash IS ?')
        .run(conversation.id, accountSessionHash);
      this.db.prepare(`INSERT INTO agent_card_handoffs(token_hash,conversation_id,expires_at,account_session_hash)
        VALUES (?,?,?,?)`).run(digest(token), conversation.id, now + 120_000, accountSessionHash);
    });
    return { handoff: token };
  }

  queue(conversation, messageId, now) {
    this.db.prepare(`INSERT INTO agent_card_jobs(id,conversation_id,status,deadline,created_at) VALUES (?,?,'queued',?,?)`)
      .run(messageId, conversation.id, Math.min(conversation.expires_at, now + jobLifetime), now);
    this.setMessage(messageId, 'queued');
  }

  requireExcerptScope(conversation, input, actor, sessionHash, scope, now) {
    const signedIn = this.db.prepare(`SELECT 1 FROM friend_login_sessions
      WHERE token_hash=? AND code=? AND device_key=? AND browser=0 AND expires_at>?`)
      .get(sessionHash, actor.code, actor.device, now);
    const liveCard = this.card(input.token);
    const live = this.conversation(conversation.id);
    if (!signedIn || this.shareExpired(liveCard, now) || liveCard.audience === 'public' || liveCard.owner === actor.code ||
        live?.account !== actor.code || live.card_id !== liveCard.id || !this.eligible(liveCard, actor) ||
        live.expires_at !== scope.expiresAt || this.access(live, now) !== 'allowed') throw denied();
    const relationship = this.directory.row(actor.code, liveCard.owner);
    if (relationship?.state !== 'accepted' || relationship.version !== scope.relationshipVersion) throw denied();
  }

  send(input, authorize, { receiptOnly = false } = {}) {
    const clientId = validate(receiptPattern, input.clientId);
    const plainText = receiptOnly ? null : field(input.text, 4000);
    const target = this.directory.transaction(() => {
      const now = this.clock();
      const { card, conversation, requireAllowed, receiptKey = clientId, text, excerptHash = null } = authorize(now, clientId);
      const message = plainText ?? text;
      const old = this.db.prepare('SELECT id,text,web_excerpt_hash FROM agent_card_messages WHERE conversation_id=? AND client_id=?')
        .get(conversation.id, receiptKey);
      if (old) {
        if (old.text !== message || old.web_excerpt_hash !== excerptHash) throw stale();
        return { card, conversation, messageId: old.id };
      }
      if (this.shareExpired(card, now)) throw shareEnded();
      this.expirePending(card.id);
      this.expireJobs(conversation.id);
      const current = this.conversation(conversation.id);
      const access = this.access(current, now);
      if (access === 'denied' || requireAllowed && access !== 'allowed') throw denied();
      if (access === 'pending' || this.busy(conversation.id)) throw error(409, 'card_busy', '请等上一条消息处理完再发送');
      const conversationUsage = this.db.prepare("SELECT count(*) AS n FROM agent_card_messages WHERE conversation_id=? AND role='visitor'")
        .get(conversation.id);
      const cardUsage = this.db.prepare(`SELECT count(*) AS n FROM agent_card_messages m JOIN agent_card_conversations c ON c.id=m.conversation_id
        WHERE c.card_id=? AND m.role='visitor' AND m.created_at>?`).get(card.id, now - day);
      if (conversationUsage.n >= 100 || cardUsage.n >= 80) throw limited();
      if (access === 'unrequested') {
        const pending = this.db.prepare("SELECT count(*) AS n FROM agent_card_conversations WHERE card_id=? AND access='pending'").get(card.id);
        if (pending.n >= pendingPerCard) throw limited();
      }
      const id = randomUUID();
      this.db.prepare(`INSERT INTO agent_card_messages(id,conversation_id,client_id,role,text,status,created_at,approval_status,web_excerpt_hash)
        VALUES (?,?,?,'visitor',?,'pending',?,?,?)`)
        .run(id, conversation.id, receiptKey, message, now, access === 'unrequested' ? 'pending' : null, excerptHash);
      if (access === 'allowed') {
        this.queue(current, id, now);
        this.db.prepare('UPDATE agent_card_conversations SET request_id=COALESCE(request_id,?),updated_at=? WHERE id=?')
          .run(id, now, conversation.id);
      } else {
        this.db.prepare(`UPDATE agent_card_conversations SET access='pending',request_id=?,decision=NULL,expires_at=NULL,updated_at=? WHERE id=?`)
          .run(id, now, conversation.id);
      }
      this.directory.bump(card.owner, ...(current.account ? [current.account] : []));
      return { card, conversation, messageId: id };
    });
    return receiptOnly ? { accepted: true } : {
      ...this.view(target.card, this.conversation(target.conversation.id)), sentMessageId: target.messageId,
    };
  }

  withdraw(conversation, input, session, credential) {
    if (validate(uuidPattern, input.conversationId) !== conversation.id) throw stale();
    const requestId = validate(uuidPattern, input.requestId);
    const card = this.directory.transaction(() => {
      const now = this.clock();
      const liveCard = this.card(input.token);
      if (this.shareExpired(liveCard, now)) throw shareEnded();
      const current = this.resume(liveCard, session, credential);
      if (current?.id !== conversation.id) throw denied();
      const request = this.db.prepare(`SELECT status FROM agent_card_messages
        WHERE id=? AND conversation_id=? AND role='visitor'`).get(requestId, current.id);
      if (request?.status === 'withdrawn') return liveCard;
      if (request?.status !== 'pending' || current.request_id !== requestId || this.access(current, now) !== 'pending') throw stale();
      this.db.prepare("UPDATE agent_card_messages SET status='withdrawn',approval_status='withdrawn',approval_at=? WHERE id=?")
        .run(now, requestId);
      this.db.prepare("UPDATE agent_card_conversations SET access='unrequested',request_id=NULL,updated_at=? WHERE id=?")
        .run(now, current.id);
      this.directory.bump(liveCard.owner, ...(current.account ? [current.account] : []));
      return liveCard;
    });
    return this.view(card, this.conversation(conversation.id));
  }

  inbox(session) {
    const now = this.clock();
    return this.db.prepare(`WITH visible AS (
      SELECT c.id,c.request_id AS requestId,c.card_id AS cardId,a.name AS agentName,
        a.local_agent_id AS localAgentId,c.nickname,m.text,m.created_at AS requestedAt,c.decision,c.expires_at AS expiresAt,c.updated_at,
        CASE WHEN a.share_open_until<=:now OR c.access='allowed' AND c.expires_at<=:now THEN 'expired' ELSE c.access END AS status
      FROM agent_card_conversations c JOIN agent_cards a ON c.card_id=a.id JOIN agent_card_messages m ON m.id=c.request_id
      WHERE a.owner=:owner AND a.device=:device AND a.revoked=0
        AND (a.share_open_until<=:now OR NOT (c.access='pending' AND c.updated_at<=:pendingCutoff))
        AND (c.access IN ('pending','denied') OR c.decision IS NOT NULL OR c.expires_at>:now)
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY cardId,(status='pending'),(status='allowed') ORDER BY updated_at DESC,id) AS position
      FROM visible
    ) SELECT id,requestId,cardId,agentName,localAgentId,nickname,text,status,expiresAt,requestedAt,decision FROM ranked
      ORDER BY (status='pending') DESC,(status='allowed') DESC,position,updated_at DESC,id LIMIT 80`)
      .all({ now, owner: session.code, device: session.device, pendingCutoff: now - pendingLifetime });
  }

  accessRequests(input, session) {
    const { before, status = 'pending' } = input;
    if (!['pending', 'history'].includes(status)) throw invalid();
    if (before !== undefined) {
      if (!before || typeof before !== 'object' || Object.keys(before).length !== 2 ||
          !Number.isSafeInteger(before.createdAt) || before.createdAt < 0) throw invalid();
      validate(uuidPattern, before.id);
    }
    return this.directory.transaction(() => {
      const now = this.clock();
      // Old sources may leave a job or a failed first turn without a durable approval marker.
      // A direct-share job followed by revocation alone does not identify an approval request.
      const rows = this.db.prepare(`WITH requests AS (
        SELECT m.id AS requestId,c.id AS conversationId,a.name AS agentName,a.audience,c.nickname AS requester,
          substr(m.text,1,CASE WHEN :pending THEN 4000 ELSE 120 END) AS summary,
          m.created_at AS requestedAt,a.share_open_until AS shareExpiresAt,
          m.approval_choice AS decision,COALESCE(m.approval_at,j.created_at) AS decidedAt,m.approval_expires_at AS expiresAt,
          CASE
            WHEN m.approval_status IN ('approved','denied') AND (m.approval_at IS NOT NULL OR m.approval_choice IS NOT NULL) THEN m.approval_status
            WHEN m.approval_status='withdrawn' OR m.status='withdrawn' THEN 'withdrawn'
            WHEN j.id IS NOT NULL AND (m.approval_status='pending' OR m.id=c.request_id AND c.decision IS NOT NULL) THEN 'approved'
            WHEN m.approval_status IN ('approved','denied') THEN m.approval_status
            WHEN m.status='failed' AND j.id IS NULL THEN 'expired'
            WHEN m.id=c.request_id AND c.decision='deny' THEN 'denied'
            WHEN m.id=c.request_id AND c.decision IS NOT NULL THEN 'approved'
            WHEN a.revoked OR a.share_open_until<=:now OR m.created_at<=:pendingCutoff
              OR m.id IS NOT c.request_id OR c.access<>'pending' THEN 'expired'
            WHEN a.audience<>'public' AND NOT EXISTS (
              SELECT 1 FROM friend_accounts f WHERE f.code=c.account AND (
                a.audience='email' AND f.email_key=a.recipient OR
                a.audience='friend' AND f.code=a.recipient AND EXISTS (
                  SELECT 1 FROM relationships r WHERE r.low=min(a.owner,a.recipient)
                    AND r.high=max(a.owner,a.recipient) AND r.state='accepted'
                )
              )
            ) THEN 'expired'
            ELSE 'pending'
          END AS status
        FROM agent_cards a
        JOIN agent_card_conversations c ON c.card_id=a.id
        JOIN agent_card_messages m ON m.conversation_id=c.id
        LEFT JOIN agent_card_jobs j ON j.id=m.id
        WHERE a.owner=:owner AND m.role='visitor'
          AND (m.approval_at IS NOT NULL OR m.approval_choice IS NOT NULL OR m.approval_status IN ('pending','withdrawn')
            OR m.status='withdrawn' OR m.status='failed' AND j.id IS NULL
            OR m.id=c.request_id AND (c.access='pending' OR c.decision<>'deny'
              OR c.decision='deny' AND (a.audience='public' OR a.require_owner_approval OR j.id IS NULL AND m.status='denied')))
          AND (m.created_at,m.id)<(:beforeTime,:beforeId)
      ) SELECT * FROM requests WHERE (status='pending')=:pending
      ORDER BY requestedAt DESC,requestId DESC LIMIT :limit`).all({
        owner: session.code, pending: Number(status === 'pending'), now, pendingCutoff: now - pendingLifetime,
        beforeTime: before?.createdAt ?? Number.MAX_SAFE_INTEGER, beforeId: before?.id ?? '', limit: receivedPageSize + 1,
      });
      const page = rows.slice(0, receivedPageSize);
      const last = page.at(-1);
      return {
        requests: page.map(({ decision, decidedAt, expiresAt, ...row }) => ({
          ...row, ...(decision != null && { decision }), ...(decidedAt != null && { decidedAt }), ...(expiresAt != null && { expiresAt }),
        })),
        ...(rows.length > page.length && { nextCursor: { createdAt: last.requestedAt, id: last.requestId } }),
      };
    }, false);
  }

  answerAccessRequest(input, ctx) {
    const { session, browser } = ctx;
    const id = validate(uuidPattern, input.conversationId);
    const requestId = validate(uuidPattern, input.requestId);
    const { decision, expectedShareExpiresAt } = input;
    if (typeof decision !== 'string' || decision !== 'deny' && !Object.hasOwn(scopes, decision) ||
        expectedShareExpiresAt !== null && (!Number.isSafeInteger(expectedShareExpiresAt) || expectedShareExpiresAt <= 0)) throw invalid();
    return this.directory.transaction(() => {
      const now = this.clock();
      const sessionHash = browser ? ctx.browserSessionHash : ctx.accountSessionHash;
      if (!sessionHash || !this.db.prepare(`SELECT 1 FROM friend_login_sessions
        WHERE token_hash=? AND code=? AND device_key=? AND browser=? AND expires_at>?`)
        .get(sessionHash, session.code, session.device, Number(browser), now)) {
        throw error(401, 'friend_login_required', '请先登录 Pile In 账号');
      }
      const card = this.db.prepare(`SELECT a.* FROM agent_cards a JOIN agent_card_conversations c ON c.card_id=a.id
        WHERE c.id=? AND a.owner=?`).get(id, session.code);
      if (!card) throw unavailable();
      const submitted = this.db.prepare(`SELECT approval_status,approval_choice,approval_at,approval_expires_at,approval_share_expires_at
        FROM agent_card_messages WHERE id=? AND conversation_id=? AND role='visitor'`).get(requestId, id);
      if (!submitted) throw stale();
      if (submitted.approval_choice) {
        if (submitted.approval_choice !== decision) throw stale();
        if (submitted.approval_share_expires_at !== expectedShareExpiresAt) throw shareChanged();
        return { receipt: { requestId, decision, decidedAt: submitted.approval_at,
          ...(submitted.approval_expires_at != null && { expiresAt: submitted.approval_expires_at }) } };
      }
      if (card.revoked) throw unavailable();
      if (card.share_open_until !== expectedShareExpiresAt) throw shareChanged();
      const conversation = this.conversation(id);
      if (conversation.request_id !== requestId || this.access(conversation, now) !== 'pending' ||
          submitted.approval_status != null && submitted.approval_status !== 'pending') throw stale();
      const expiresAt = this.applyDecision(card, conversation, requestId, decision, 'pending', now);
      return { receipt: { requestId, decision, decidedAt: now, ...(expiresAt != null && { expiresAt }) } };
    });
  }

  decide(input, session, authorizeSource) {
    const id = validate(uuidPattern, input.conversationId);
    const requestId = validate(uuidPattern, input.requestId);
    const { decision, expectedStatus } = input;
    if (typeof decision !== 'string' || decision !== 'deny' && !Object.hasOwn(scopes, decision) ||
        expectedStatus !== undefined && expectedStatus !== 'pending') throw invalid();
    this.directory.transaction(() => {
      authorizeSource?.();
      const card = this.db.prepare(`SELECT a.* FROM agent_cards a JOIN agent_card_conversations c ON c.card_id=a.id
        WHERE c.id=? AND a.owner=? AND a.device=? AND a.revoked=0`).get(id, session.code, session.device);
      if (!card) throw unavailable();
      const conversation = this.conversation(id);
      this.applyDecision(card, conversation, requestId, decision, expectedStatus, this.clock());
    });
    return { requests: this.inbox(session) };
  }

  applyDecision(card, conversation, requestId, decision, expectedStatus, now) {
    if (this.shareExpired(card, now)) throw shareEnded();
    if (!this.eligible(card, conversation.account ? { code: conversation.account } : null)) throw denied();
    if (conversation.request_id !== requestId) throw stale();
    if (conversation.decision === decision) return;
    const access = this.access(conversation, now);
    if (expectedStatus !== undefined && access !== expectedStatus) throw stale();
    if (access !== 'pending' && !(access === 'allowed' && decision === 'deny')) throw stale();
    const allowed = decision !== 'deny';
    const expiresAt = allowed ? Math.min(now + scopes[decision], card.share_open_until ?? Infinity) : null;
    if (access === 'pending') {
      this.db.prepare(`UPDATE agent_card_messages SET approval_status=?,approval_at=?,approval_expires_at=?,
        approval_choice=?,approval_share_expires_at=? WHERE id=?`)
        .run(allowed ? 'approved' : 'denied', now, expiresAt, decision, card.share_open_until, requestId);
    }
    this.db.prepare('UPDATE agent_card_conversations SET access=?,decision=?,expires_at=?,updated_at=? WHERE id=?')
      .run(allowed ? 'allowed' : 'denied', decision, expiresAt, now, conversation.id);
    if (allowed) {
      this.queue({ ...conversation, expires_at: expiresAt }, requestId, now);
    } else {
      if (access === 'pending') this.setMessage(requestId, 'denied');
      const cancelled = this.db.prepare(`UPDATE agent_card_jobs SET status='cancelled' WHERE conversation_id=?
        AND status IN ('queued','running') RETURNING id`).all(conversation.id);
      for (const job of cancelled) this.setMessage(job.id, 'denied');
    }
    this.directory.bump(card.owner, ...(conversation.account ? [conversation.account] : []));
    return expiresAt;
  }

  work(session) {
    const now = this.clock();
    const jobs = this.db.prepare(`SELECT j.id,c.id AS conversationId,a.id AS cardId,a.local_agent_id AS localAgentId
      FROM agent_card_jobs j JOIN agent_card_conversations c ON c.id=j.conversation_id JOIN agent_cards a ON a.id=c.card_id
      WHERE a.owner=? AND a.device=? AND a.revoked=0 AND j.status IN ('queued','running')
        AND (a.share_open_until IS NULL OR a.share_open_until>?) AND j.deadline>? AND c.access='allowed' AND c.expires_at>? AND (
          a.audience='public' OR EXISTS(SELECT 1 FROM friend_accounts f WHERE f.code=c.account AND (
            (a.audience='email' AND f.email_key=a.recipient) OR
            (a.audience='friend' AND f.code=a.recipient AND EXISTS(
              SELECT 1 FROM relationships r WHERE r.low=min(a.owner,a.recipient) AND r.high=max(a.owner,a.recipient)
                AND r.state='accepted'
            ))
          ))
        ) ORDER BY j.created_at,j.id LIMIT 12`)
      .all(session.code, session.device, now, now, now);
    return { jobs };
  }

  job(input, session) {
    const id = validate(uuidPattern, input.jobId);
    const proof = digest(validate(tokenPattern, input.claim));
    const job = this.db.prepare(`SELECT j.*,c.access,c.expires_at,c.account,a.id AS card_id,a.local_agent_id,a.name,a.description,
      a.audience,a.recipient,a.owner,a.share_open_until
      FROM agent_card_jobs j JOIN agent_card_conversations c ON c.id=j.conversation_id JOIN agent_cards a ON a.id=c.card_id
      WHERE j.id=? AND a.owner=? AND a.device=? AND a.revoked=0`).get(id, session.code, session.device);
    if (!job || job.claim_hash && job.claim_hash !== proof || job.account && !this.eligible(job, { code: job.account })) throw denied();
    return { job, proof };
  }

  assertActive(job) {
    const now = this.clock();
    if (job.deadline <= now || this.shareExpired(job, now) || this.access(job, now) !== 'allowed' || !['queued', 'running'].includes(job.status)) throw denied();
  }

  claim(input, session) {
    return this.directory.transaction(() => {
      const { job, proof } = this.job(input, session);
      this.assertActive(job);
      if (job.status === 'queued') {
        this.db.prepare("UPDATE agent_card_jobs SET status='running',claim_hash=? WHERE id=?").run(proof, job.id);
        this.setMessage(job.id, 'running');
      }
      const message = this.db.prepare('SELECT seq,text FROM agent_card_messages WHERE id=?').get(job.id);
      const history = this.db.prepare(`SELECT role,text FROM agent_card_messages WHERE conversation_id=? AND seq<?
        AND (role='agent' OR status='sent') ORDER BY seq DESC LIMIT 20`).all(job.conversation_id, message.seq).reverse();
      return { context: { conversationId: job.conversation_id, cardId: job.card_id, localAgentId: job.local_agent_id,
        agentName: job.name, description: job.description, history, request: message.text, deadline: job.deadline } };
    });
  }

  finish(input, session) {
    if (input.failed !== undefined && input.failed !== true) throw invalid();
    const reply = input.failed ? '' : field(input.text, 12000);
    if (input.failed && input.text !== undefined) throw invalid();
    return this.directory.transaction(() => {
      const { job } = this.job(input, session);
      if (!job.claim_hash) throw denied();
      if (['completed', 'failed'].includes(job.status)) return { finished: true };
      this.assertActive(job);
      if (!input.failed) {
        this.db.prepare(`INSERT INTO agent_card_messages(id,conversation_id,role,text,created_at) VALUES (?,?,'agent',?,?)`)
          .run(randomUUID(), job.conversation_id, reply, this.clock());
      }
      this.db.prepare('UPDATE agent_card_jobs SET status=? WHERE id=?').run(input.failed ? 'failed' : 'completed', job.id);
      this.setMessage(job.id, input.failed ? 'failed' : 'sent');
      if (job.account) this.directory.bump(job.account);
      return { finished: true };
    });
  }
}
