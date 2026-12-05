import { randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';
import { readSharedAppearance } from './peer-avatars.mjs';
import { FriendsDining } from './friends-dining.mjs';
import { generatedReplyFiles } from './friends-message-media.mjs';
import { committedReceipt, messageContent, messageInput, wantsSendReceipt } from './friends-message-content.mjs';

export const friendGroupActions = {
  'group-create': ['title', 'people', 'clientId'],
  'group-answer': ['groupId', 'decision', 'actorCode'],
  'group-view': ['groupId', 'actorCode', 'includeOutgoingReceipts'],
  'group-send': ['groupId', 'text', 'content', 'clientId', 'targetAgentId', 'actorCode', 'replyTo', 'receiptVersion'],
  'group-share-excerpt': ['groupId', 'text', 'clientId', 'actorCode', 'audienceVersion'],
  'group-react': ['groupId', 'actorCode', 'messageId', 'emoji', 'clientId'],
  'group-agent-add': ['groupId', 'agentId', 'name', 'access', 'recipients', 'audienceVersion', 'mobileSource', 'supersededLegacy'],
  'group-agent-appearance': ['groupId', 'agentId', 'appearance', 'portraitPng'],
  'group-agent-portrait': ['groupId', 'agentId', 'actorCode'],
  'group-agent-remove': ['groupId', 'agentId', 'mobileSource'],
  'group-work': [],
  'group-claim': ['jobId', 'claim'],
  'group-finish': ['jobId', 'claim', 'text', 'content', 'generatedFiles', 'failed', 'receiptVersion'],
  'group-reply-status': ['jobId', 'claim'],
  'group-dining-search': ['jobId', 'claim'],
};
export const friendGroupID = /^fg_[0-9a-f-]{36}$/;
const opaque = /^[0-9a-f-]{36}$/;
const claimKey = /^[A-Za-z0-9_-]{43}$/;
const friendCode = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const MAX_WAIT = 300_000;
const LEASE = 135_000;
export const SOURCE_WORK_LIFETIME = 24 * 60 * 60 * 1000;
const invalid = () => new APIError(400, 'invalid_group_input', '请检查群聊内容');
const forbidden = () => new APIError(403, 'group_access_denied', '你无法进行这项群聊操作');
const conflict = () => new APIError(409, 'group_state_changed', '群聊状态已变化，请刷新');
const format = time => new Date(time).toISOString();
function leaseEnds(createdAt, claimedAt, source) {
  return source ? createdAt + SOURCE_WORK_LIFETIME : claimedAt + LEASE;
}
function clean(value, limit) {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) throw invalid();
  return value.trim();
}
function id(value, pattern = opaque) {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
  return value;
}

export class FriendGroups {
  constructor(directory, dataDir, diningCatalog) {
    this.directory = directory;
    this.db = directory.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS friend_groups (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES people(code), title TEXT NOT NULL,
        create_key TEXT NOT NULL, invitees TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(owner,create_key)
      );
      CREATE TABLE IF NOT EXISTS friend_group_members (
        group_id TEXT NOT NULL REFERENCES friend_groups(id), code TEXT NOT NULL REFERENCES people(code),
        state TEXT NOT NULL, joined_after INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(group_id,code)
      );
      CREATE INDEX IF NOT EXISTS friend_group_members_by_code ON friend_group_members(code,group_id);
      CREATE TABLE IF NOT EXISTS friend_group_agents (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES friend_groups(id), owner TEXT NOT NULL REFERENCES people(code),
        name TEXT NOT NULL, visible_after INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0, device_key TEXT, recipients TEXT, appearance TEXT, portrait_png TEXT
      );
      CREATE INDEX IF NOT EXISTS friend_group_agents_by_group ON friend_group_agents(group_id,owner);
      CREATE TABLE IF NOT EXISTS friend_group_messages (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, group_id TEXT NOT NULL REFERENCES friend_groups(id),
        sender TEXT NOT NULL REFERENCES people(code), agent_id TEXT REFERENCES friend_group_agents(id),
        text TEXT NOT NULL, client_id TEXT, target_agent_id TEXT REFERENCES friend_group_agents(id),
        created_at INTEGER NOT NULL, source_seq INTEGER,
        reply_to TEXT REFERENCES friend_group_messages(id) ON DELETE SET NULL, share_audience TEXT, UNIQUE(sender,client_id)
      );
      CREATE INDEX IF NOT EXISTS friend_group_messages_by_group ON friend_group_messages(group_id,seq);
      CREATE TABLE IF NOT EXISTS friend_group_message_reactions (
        message_id TEXT NOT NULL REFERENCES friend_group_messages(id) ON DELETE CASCADE,
        actor TEXT NOT NULL REFERENCES people(code), emoji TEXT NOT NULL, PRIMARY KEY(message_id,actor)
      );
      CREATE TABLE IF NOT EXISTS friend_group_jobs (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES friend_groups(id), agent_id TEXT NOT NULL REFERENCES friend_group_agents(id),
        trigger_id TEXT NOT NULL UNIQUE REFERENCES friend_group_messages(id), owner TEXT NOT NULL REFERENCES people(code),
        state TEXT NOT NULL, claim_hash TEXT, claimed_at INTEGER, created_at INTEGER NOT NULL,
        reply_id TEXT REFERENCES friend_group_messages(id), completion_hash TEXT, context_after INTEGER
      );
      CREATE INDEX IF NOT EXISTS friend_group_jobs_by_owner ON friend_group_jobs(owner,state,created_at);
    `);
    const messageColumns = this.db.prepare('PRAGMA table_info(friend_group_messages)').all().map(column => column.name);
    if (!messageColumns.includes('reply_to')) {
      this.db.exec('ALTER TABLE friend_group_messages ADD COLUMN reply_to TEXT REFERENCES friend_group_messages(id) ON DELETE SET NULL');
    }
    if (!messageColumns.includes('share_audience')) {
      this.db.exec('ALTER TABLE friend_group_messages ADD COLUMN share_audience TEXT');
    }
    const columns = this.db.prepare('PRAGMA table_info(friend_group_agents)').all().map(column => column.name);
    if (!columns.includes('device_key')) {
      this.db.exec('ALTER TABLE friend_group_agents ADD COLUMN device_key TEXT');
    }
    if (!columns.includes('recipients')) {
      this.db.exec('ALTER TABLE friend_group_agents ADD COLUMN recipients TEXT');
    }
    if (!columns.includes('appearance')) this.db.exec('ALTER TABLE friend_group_agents ADD COLUMN appearance TEXT');
    if (!columns.includes('portrait_png')) this.db.exec('ALTER TABLE friend_group_agents ADD COLUMN portrait_png TEXT');
    this.dining = new FriendsDining(this, dataDir, diningCatalog);
  }

  list(code) {
    return this.db.prepare(`
      SELECT g.id,g.title,g.owner,m.state,m.joined_after FROM friend_group_members m JOIN friend_groups g ON g.id=m.group_id
      WHERE m.code=? AND m.state IN ('invited','joined') ORDER BY g.created_at DESC,g.id DESC LIMIT 128
    `).all(code).map(group => this.avatarSummary(group, group.state, code));
  }

  summary(group, membership) { return { id: group.id, title: group.title, owner: group.owner, membership }; }

  historyScope(group, code) {
    return digest(JSON.stringify([group.id, code, group.joined_after]));
  }

  avatarSummary(group, membership, code) {
    const summary = this.summary(group, membership);
    return membership === 'joined'
      ? { ...summary, historyScope: this.historyScope(group, code), avatarMembers: this.members(group.id).map(({ code }) => code).sort() }
      : summary;
  }

  mobileInbox(code) {
    const rows = this.db.prepare(`
      SELECT member.group_id, message.id, substr(message.text, 1, 180) AS text, message.created_at
      FROM friend_group_members member
      JOIN friend_group_messages message ON message.seq = (
        SELECT max(candidate.seq) FROM friend_group_messages candidate WHERE candidate.group_id=member.group_id
          AND candidate.seq>member.joined_after AND (candidate.source_seq IS NULL OR candidate.source_seq>member.joined_after)
      )
      WHERE member.code=? AND member.state='joined'
      ORDER BY message.seq DESC
    `).all(code);
    return rows.map(row => ({ groupId: row.group_id, id: row.id, text: row.text, createdAt: format(row.created_at) }));
  }

  unreadIds(code) {
    return this.db.prepare(`
      SELECT member.group_id FROM friend_group_members member
      LEFT JOIN friend_read_positions cursor ON cursor.reader=member.code AND cursor.scope='group' AND cursor.conversation=member.group_id
      LEFT JOIN friend_group_messages seen ON seen.id=cursor.message_id AND seen.group_id=member.group_id
        AND seen.seq>member.joined_after AND (seen.source_seq IS NULL OR seen.source_seq>member.joined_after)
      WHERE member.code=? AND member.state='joined' AND EXISTS (
        SELECT 1 FROM friend_group_messages incoming WHERE incoming.group_id=member.group_id
          AND incoming.seq>max(member.joined_after,coalesce(seen.seq,0))
          AND (incoming.source_seq IS NULL OR incoming.source_seq>member.joined_after)
          AND (incoming.sender<>member.code OR incoming.agent_id IS NOT NULL)
      ) ORDER BY member.group_id
    `).all(code).map(row => row.group_id);
  }

  member(code, groupId) {
    id(groupId, friendGroupID);
    return this.db.prepare(`
      SELECT g.id,g.title,g.owner,m.state,m.joined_after FROM friend_group_members m JOIN friend_groups g ON g.id=m.group_id
      WHERE g.id=? AND m.code=?
    `).get(groupId, code);
  }

  joined(code, groupId) {
    const group = this.member(code, groupId);
    if (group?.state !== 'joined') throw forbidden();
    return group;
  }

  latest(groupId) {
    return this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM friend_group_messages WHERE group_id=?').get(groupId).seq;
  }

  bump(groupId) {
    const members = this.db.prepare("SELECT code FROM friend_group_members WHERE group_id=? AND state='joined'").all(groupId);
    this.directory.bump(...members.map(member => member.code));
  }

  accountVerified(code) {
    const members = this.db.prepare(`
      SELECT DISTINCT other.code FROM friend_group_members me JOIN friend_group_members other ON other.group_id=me.group_id
      WHERE me.code=? AND me.state='joined' AND other.state='joined'
    `).all(code);
    for (const member of members) this.directory.bump(member.code);
  }

  audience(groupId, owner) {
    return this.db.prepare(`
      SELECT code FROM friend_group_members WHERE group_id=? AND state='joined' AND code<>? ORDER BY code
    `).all(groupId, owner).map(member => member.code);
  }

  members(groupId) {
    return this.db.prepare(`
      SELECT p.code,p.name,m.joined_after FROM friend_group_members m JOIN people p ON p.code=m.code
      WHERE m.group_id=? AND m.state='joined' ORDER BY p.code
    `).all(groupId);
  }

  shareRecipients(groupId, owner) {
    const people = this.audience(groupId, owner);
    const verified = this.db.prepare('SELECT 1 FROM friend_accounts WHERE code=?');
    return people.length && people.every(code => verified.get(code)) ? people : null;
  }

  sourceAudience(groupId, owner, recipients, requester) {
    const audience = this.audience(groupId, owner);
    if (requester !== owner && !audience.includes(requester)) return null;
    return audience.every(code => recipients.includes(code)) ? audience : null;
  }

  create(code, input) {
    const title = clean(input.title, 80), clientId = id(input.clientId);
    if (!Array.isArray(input.people) || input.people.length < 1 || input.people.length > 7 ||
        input.people.some(peer => typeof peer !== 'string' || !friendCode.test(peer) || peer === code)) throw invalid();
    const people = [...new Set(input.people)].sort();
    if (people.length !== input.people.length) throw invalid();
    return this.directory.transaction(() => {
      const invitees = JSON.stringify(people);
      const old = this.db.prepare('SELECT * FROM friend_groups WHERE owner=? AND create_key=?').get(code, clientId);
      if (old) {
        if (old.title !== title || old.invitees !== invitees) throw conflict();
        return { room: this.summary(old, this.member(code, old.id).state) };
      }
      if (people.some(person => this.directory.row(code, person)?.state !== 'accepted')) throw forbidden();
      if (this.db.prepare('SELECT COUNT(*) AS n FROM friend_groups WHERE owner=?').get(code).n >= 64) {
        throw new APIError(409, 'group_limit', '创建的好友群已达上限');
      }
      const group = { id: `fg_${randomUUID()}`, owner: code, title };
      this.db.prepare('INSERT INTO friend_groups VALUES (?,?,?,?,?,?)').run(group.id, code, title, clientId, invitees, this.directory.clock());
      const add = this.db.prepare('INSERT INTO friend_group_members(group_id,code,state) VALUES (?,?,?)');
      add.run(group.id, code, 'joined');
      for (const person of people) add.run(group.id, person, 'invited');
      this.directory.bump(code, ...people);
      return { room: this.summary(group, 'joined') };
    });
  }

  answer(code, input) {
    const decisions = { join: 'joined', decline: 'declined', leave: 'left' };
    if (typeof input.decision !== 'string' || !Object.hasOwn(decisions, input.decision)) throw invalid();
    const state = decisions[input.decision];
    return this.directory.transaction(() => {
      const group = this.member(code, input.groupId);
      if (!group) throw forbidden();
      if (group.state === state) return { room: this.summary(group, state) };
      if (group.state !== (state === 'left' ? 'joined' : 'invited')) throw conflict();
      if (state === 'joined' && this.directory.row(code, group.owner)?.state !== 'accepted') throw forbidden();
      this.db.prepare('UPDATE friend_group_members SET state=?,joined_after=? WHERE group_id=? AND code=?')
        .run(state, this.latest(group.id), group.id, code);
      if (state === 'joined' || state === 'left') this.dining.invalidate(group.id);
      if (state === 'left') {
        this.db.prepare('UPDATE friend_group_agents SET removed=1,appearance=NULL,portrait_png=NULL WHERE group_id=? AND owner=?').run(group.id, code);
        this.db.prepare("UPDATE friend_group_jobs SET state='failed' WHERE group_id=? AND owner=? AND state IN ('queued','running')").run(group.id, code);
        this.db.prepare(`
          UPDATE friend_group_jobs SET state='failed' WHERE group_id=? AND state IN ('queued','running')
          AND agent_id IN (SELECT id FROM friend_group_agents WHERE group_id=? AND recipients IS NOT NULL)
          AND trigger_id IN (SELECT id FROM friend_group_messages WHERE group_id=? AND sender=?)
        `).run(group.id, group.id, group.id, code);
      } else if (state === 'joined') {
        // Existing source grants only named people who had already joined.
        this.db.prepare(`
          UPDATE friend_group_jobs SET state='failed' WHERE group_id=? AND state IN ('queued','running')
          AND agent_id IN (SELECT id FROM friend_group_agents WHERE group_id=? AND recipients IS NOT NULL)
        `).run(group.id, group.id);
      }
      this.bump(group.id);
      if (state !== 'joined') this.directory.bump(code);
      return { room: this.summary(group, state) };
    });
  }

  agent(code, device, input, remove, authorizeSource) {
    const agentId = id(input.agentId);
    const name = remove ? null : clean(input.name, 64);
    let recipients = null;
    if (input.access === 'source') {
      if (!Array.isArray(input.recipients) || input.recipients.length < 1 || input.recipients.length > 7 ||
          input.recipients.some(peer => typeof peer !== 'string' || !friendCode.test(peer) || peer === code) ||
          new Set(input.recipients).size !== input.recipients.length) throw invalid();
      recipients = [...input.recipients].sort();
    } else if (input.access !== undefined || input.recipients !== undefined) throw invalid();
    const version = input.audienceVersion;
    if (!remove && (authorizeSource || version !== undefined) &&
        (!recipients || typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version))) throw invalid();
    const superseded = input.supersededLegacy;
    if (superseded !== undefined && (!authorizeSource || !recipients || !Array.isArray(superseded) || superseded.length > 4 ||
        new Set(superseded).size !== superseded.length ||
        superseded.some(value => typeof value !== 'string' || !opaque.test(value) || value === agentId))) throw invalid();
    const grant = recipients && JSON.stringify(recipients);
    const result = { agentId, ...(recipients && { access: 'source', recipients }) };
    return this.directory.transaction(() => {
      authorizeSource?.();
      const group = this.joined(code, input.groupId);
      const existing = this.db.prepare('SELECT * FROM friend_group_agents WHERE id=?').get(agentId);
      if (existing && (existing.group_id !== group.id || existing.owner !== code || (existing.device_key && existing.device_key !== device))) throw forbidden();
      if (remove && !existing) throw forbidden();
      if (remove) {
        if (authorizeSource && (!existing.recipients || existing.device_key !== device)) throw forbidden();
        if (existing.removed) return result;
        this.removeAgent(group.id, agentId);
      } else {
        if (version !== undefined && version !== shareAudience(group.id, this.members(group.id))) throw conflict();
        if (existing) {
          if (existing.removed || existing.name !== name || existing.recipients !== grant) throw conflict();
          return result;
        }
        if (recipients && JSON.stringify(this.shareRecipients(group.id, code)) !== grant) throw conflict();
        for (const previousId of superseded ?? []) {
          const previous = this.db.prepare('SELECT * FROM friend_group_agents WHERE id=?').get(previousId);
          if (!previous || previous.removed) continue;
          if (previous.group_id !== group.id || previous.owner !== code || previous.recipients ||
              previous.device_key && previous.device_key !== device) throw forbidden();
          this.removeAgent(group.id, previousId);
        }
        if (this.db.prepare('SELECT COUNT(*) AS n FROM friend_group_agents WHERE group_id=? AND owner=? AND removed=0').get(group.id, code).n >= 4) throw conflict();
        this.db.prepare('INSERT INTO friend_group_agents(id,group_id,owner,name,visible_after,device_key,recipients) VALUES (?,?,?,?,?,?,?)')
          .run(agentId, group.id, code, name, this.latest(group.id), device, grant);
      }
      this.bump(group.id);
      return result;
    });
  }

  updateAgentAppearance(code, device, input, portraitPng) {
    const agentId = id(input.agentId);
    const appearance = readSharedAppearance(input.appearance);
    if (!appearance || Boolean(appearance.photo) !== Boolean(portraitPng)) throw invalid();
    return this.directory.transaction(() => {
      const group = this.joined(code, input.groupId);
      const agent = this.db.prepare('SELECT owner,device_key,appearance,portrait_png FROM friend_group_agents WHERE id=? AND group_id=? AND removed=0')
        .get(agentId, group.id);
      if (!agent || agent.owner !== code || (agent.device_key && agent.device_key !== device)) throw forbidden();
      const encoded = JSON.stringify(appearance);
      if (agent.appearance !== encoded || agent.portrait_png !== (portraitPng ?? null)) {
        this.db.prepare('UPDATE friend_group_agents SET appearance=?,portrait_png=? WHERE id=?').run(encoded, portraitPng ?? null, agentId);
        this.bump(group.id);
      }
      return { agentId };
    });
  }

  agentPortrait(code, groupId, agentId) {
    const group = this.joined(code, groupId);
    const agent = this.db.prepare('SELECT owner,recipients,appearance,portrait_png FROM friend_group_agents WHERE id=? AND group_id=? AND removed=0')
      .get(id(agentId), group.id);
    if (!agent || (agent.recipients && !this.sourceAudience(group.id, agent.owner, JSON.parse(agent.recipients), code))) throw forbidden();
    return { appearance: agent.appearance ? JSON.parse(agent.appearance) : undefined, portraitPng: agent.portrait_png };
  }

  removeAgent(groupId, agentId) {
    this.dining.invalidate(groupId, agentId);
    this.db.prepare('UPDATE friend_group_agents SET removed=1,appearance=NULL,portrait_png=NULL WHERE id=?').run(agentId);
    this.db.prepare("UPDATE friend_group_jobs SET state='failed' WHERE agent_id=? AND state IN ('queued','running')").run(agentId);
  }

  mediaAudience(groupId) {
    return shareAudience(groupId, this.members(groupId));
  }

  rowMessage(row, outgoingFor, mediaEligible = false) {
    const now = this.directory.clock();
    const expired = row.job_state === 'queued' && row.created_at + MAX_WAIT <= now ||
      row.job_state === 'running' && leaseEnds(row.created_at, row.claimed_at, row.source_job) <= now;
    return { id: row.id, from: row.sender, name: row.author_name, text: row.text, content: (mediaEligible && this.directory.media.content(row.id)) || messageContent(row.text), createdAt: format(row.created_at),
      ...(row.agent_id && { agentId: row.agent_id }),
      ...(outgoingFor === row.sender && !row.agent_id && row.client_id &&
        { outgoingClientId: row.client_id, receipt: committedReceipt(row.client_id, row.id) }),
      ...(row.target_agent_id && { targetAgentId: row.target_agent_id }),
      ...(row.visible_reply_to && { replyTo: row.visible_reply_to }),
      ...(row.job_state && { jobState: expired ? 'failed' : row.job_state }) };
  }

  history(groupId, after, limit, through = Number.MAX_SAFE_INTEGER, outgoingFor, start, mediaEligible = false) {
    const order = start === undefined ? 'DESC' : 'ASC';
    const rows = this.db.prepare(`
      SELECT m.*,COALESCE(a.name,p.name) AS author_name,j.state AS job_state,j.claimed_at,
        target.recipients IS NOT NULL AS source_job,parent.id AS visible_reply_to
      FROM friend_group_messages m JOIN people p ON p.code=m.sender
      LEFT JOIN friend_group_agents a ON a.id=m.agent_id
      LEFT JOIN friend_group_jobs j ON j.trigger_id=m.id
      LEFT JOIN friend_group_agents target ON target.id=j.agent_id
      LEFT JOIN friend_group_messages parent ON parent.id=m.reply_to AND parent.group_id=m.group_id
        AND parent.seq>? AND (parent.source_seq IS NULL OR parent.source_seq>?)
      WHERE m.group_id=? AND m.seq>? AND (m.source_seq IS NULL OR m.source_seq>?) AND m.seq<=? AND m.seq>? ORDER BY m.seq ${order} LIMIT ?
    `).all(after, after, groupId, after, after, through, start ?? after, limit);
    if (start === undefined) rows.reverse();
    return rows.map(row => this.rowMessage(row, outgoingFor, mediaEligible));
  }

  messagePage(group, verified, through, outgoingFor) {
    const messages = this.history(group.id, group.joined_after, verified ? 101 : 100, through, outgoingFor, undefined, verified);
    const hasMore = messages.length > 100;
    if (hasMore) messages.shift();
    if (verified) this.directory.attachReactions('group', messages);
    return { messages, ...(hasMore && { historyCursor: messages[0].id }) };
  }

  mobileHistoryTail(code, groupId, afterMessageId) {
    const group = this.joined(code, groupId);
    const after = this.visibleMessage(group, afterMessageId);
    if (!after) return { reset: true, historyScope: this.historyScope(group, code) };
    const rows = this.history(group.id, group.joined_after, 51, undefined, code, after.seq, true);
    const messages = rows.slice(0, 50);
    this.directory.attachReactions('group', messages);
    return { messages, more: rows.length > 50, historyScope: this.historyScope(group, code) };
  }

  olderMessages(code, groupId, beforeMessageId, includeOutgoingReceipts) {
    return this.directory.transaction(() => {
      const group = this.joined(code, groupId);
      const before = this.visibleMessage(group, beforeMessageId);
      if (!before) throw forbidden();
      return this.messagePage(group, true, before.seq - 1, includeOutgoingReceipts ? code : undefined);
    }, false);
  }

  view(code, groupId, verified, includeOutgoingReceipts = false) {
    return this.directory.transaction(() => {
      const group = this.joined(code, groupId);
      const members = this.members(group.id);
      const people = members.map(({ code, name }) => ({ code, name }));
      const agents = this.db.prepare('SELECT id,name,owner,recipients,appearance FROM friend_group_agents WHERE group_id=? AND removed=0 ORDER BY name,id').all(group.id)
        .flatMap(({ id, name, owner, recipients: grant, appearance }) => {
          const portrait = appearance ? { appearance: JSON.parse(appearance) } : {};
          if (!grant) return [{ id, name, owner, ...portrait }];
          const recipients = JSON.parse(grant);
          if (code !== owner && !recipients.includes(code)) return [];
          const canCall = Boolean(this.sourceAudience(group.id, owner, recipients, code));
          return [{ id, name, owner, access: 'source', canCall, ...(canCall && portrait) }];
        });
      const receiptsFor = verified && includeOutgoingReceipts ? code : undefined;
      return { room: { ...this.summary(group, 'joined'), avatarMembers: people.map(({ code }) => code).sort(),
        ...(verified && { historyScope: this.historyScope(group, code) }) }, people, agents,
        shareRecipients: verified ? this.shareRecipients(group.id, code) : null,
        ...this.messagePage(group, verified, undefined, receiptsFor),
        ...(verified && { shareAudience: shareAudience(group.id, members), dining: this.dining.group(group, code),
          ...(group.owner === code && { diningAreas: this.dining.areas() }) }) };
    }, false);
  }

  visibleMessage(group, messageId) {
    return this.db.prepare(`
      SELECT id,seq,source_seq FROM friend_group_messages
      WHERE id=? AND group_id=? AND seq>? AND (source_seq IS NULL OR source_seq>?)
    `).get(messageId, group.id, group.joined_after, group.joined_after);
  }

  react(code, input) {
    return this.directory.transaction(() => {
      const group = this.joined(code, input.groupId);
      const message = this.visibleMessage(group, input.messageId);
      if (!message) throw forbidden();
      if (this.directory.setReaction('group', code, input)) {
        const audience = this.db.prepare(`
          SELECT code FROM friend_group_members WHERE group_id=? AND state='joined' AND joined_after<?
        `).all(group.id, Math.min(message.seq, message.source_seq ?? message.seq));
        this.directory.bump(...audience.map(member => member.code));
      }
      return { ok: true };
    });
  }

  send(code, input, sharingExcerpt = false) {
    const payload = messageInput(input, 4000), clientId = id(input.clientId);
    const trimmed = clean(payload.text, 4000);
    const requestedReceipt = wantsSendReceipt(input);
    const result = row => ({
      message: this.rowMessage(row, undefined, Boolean(payload.parts)),
      ...(requestedReceipt && { receipt: committedReceipt(clientId, row.id) }),
    });
    const text = sharingExcerpt ? input.text : trimmed;
    const audienceVersion = sharingExcerpt ? id(input.audienceVersion, /^[a-f0-9]{64}$/) : null;
    if (sharingExcerpt && (!text.isWellFormed() || text.includes('\0'))) throw invalid();
    const target = input.targetAgentId == null ? null : id(input.targetAgentId);
    const replyTo = input.replyTo ?? null;
    return this.directory.transaction(() => {
      const group = this.joined(code, input.groupId);
      if (replyTo && !this.visibleMessage(group, replyTo)) throw forbidden();
      const old = this.db.prepare(`
        SELECT m.*, p.name AS author_name, m.reply_to AS visible_reply_to
        FROM friend_group_messages m JOIN people p ON p.code=m.sender
        WHERE m.sender=? AND m.client_id=?
      `).get(code, clientId);
      if (old) {
        if (old.group_id !== group.id || old.text !== text || old.target_agent_id !== target ||
            old.reply_to !== replyTo || old.share_audience !== audienceVersion ||
            !this.directory.media.matches(old.id, payload.parts)) throw conflict();
        return result(old);
      }
      if (sharingExcerpt && audienceVersion !== shareAudience(group.id, this.members(group.id))) {
        throw new APIError(409, 'group_share_audience_changed', '群成员已变化，请核对后重新确认分享');
      }
      const agent = target && this.db.prepare('SELECT * FROM friend_group_agents WHERE id=? AND group_id=? AND removed=0').get(target, group.id);
      if (target && !agent) throw conflict();
      if (agent?.recipients && !this.sourceAudience(group.id, agent.owner, JSON.parse(agent.recipients), code)) throw forbidden();
      const stamp = this.directory.clock(), messageId = randomUUID();
      if (agent && this.db.prepare(`
        SELECT COUNT(*) AS n FROM friend_group_jobs WHERE agent_id=? AND
        ((state='queued' AND created_at>?) OR (state='running' AND claimed_at>?))
      `).get(agent.id, stamp - MAX_WAIT, stamp - LEASE).n >= 3) {
        throw new APIError(409, 'group_agent_busy', '这位 Agent 有待处理消息，请稍后再试');
      }
      this.db.prepare(`
        INSERT INTO friend_group_messages(id,group_id,sender,text,client_id,target_agent_id,created_at,reply_to,share_audience)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(messageId, group.id, code, text, clientId, target, stamp, replyTo, audienceVersion);
      if (payload.parts) {
        this.directory.media.attach(code, this.directory.media.destination(code, { groupId: group.id }), messageId, payload.parts);
      }
      if (agent) this.db.prepare(`
        INSERT INTO friend_group_jobs(id,group_id,agent_id,trigger_id,owner,state,created_at) VALUES (?,?,?,?,?,'queued',?)
      `).run(randomUUID(), group.id, agent.id, messageId, agent.owner, stamp);
      if (this.directory.mobilePush.enabled) {
        for (const recipient of this.audience(group.id, code)) {
          this.directory.mobilePush.enqueue(recipient, { kind: 'group', noticeId: group.id, eventId: messageId });
        }
      }
      this.bump(group.id);
      return result({ id: messageId, sender: code, author_name: this.directory.person(code).name,
        text, created_at: stamp, target_agent_id: target, visible_reply_to: replyTo });
    });
  }

  work(code, device) {
    return { jobs: this.db.prepare(`
      SELECT j.id,j.group_id AS groupId,j.agent_id AS agentId,a.recipients FROM friend_group_jobs j JOIN friend_group_agents a ON a.id=j.agent_id
      WHERE j.owner=? AND (a.device_key IS NULL OR a.device_key=?) AND j.state='queued' AND j.created_at>?
      ORDER BY j.created_at,j.id LIMIT 20
    `).all(code, device, this.directory.clock() - MAX_WAIT)
      .map(({ recipients, ...job }) => ({ ...job, ...(recipients && { access: 'source' }) })) };
  }

  job(code, device, input) {
    id(input.jobId);
    id(input.claim, claimKey);
    const job = this.db.prepare(`
      SELECT j.*,a.recipients FROM friend_group_jobs j JOIN friend_group_agents a ON a.id=j.agent_id
      WHERE j.id=? AND j.owner=? AND (a.device_key IS NULL OR a.device_key=?)
    `).get(input.jobId, code, device);
    if (!job) throw forbidden();
    return job;
  }

  activeJob(jobId) {
    const job = this.db.prepare(`
      SELECT j.state,j.created_at,j.claimed_at,a.recipients
      FROM friend_group_jobs j JOIN friend_group_agents a ON a.id=j.agent_id AND a.removed=0 WHERE j.id=?
    `).get(jobId);
    const now = this.directory.clock();
    return job?.state === 'queued' && job.created_at + MAX_WAIT > now ||
      job?.state === 'running' && leaseEnds(job.created_at, job.claimed_at, job.recipients) > now;
  }

  claim(code, device, input) {
    return this.directory.transaction(() => {
      const job = this.job(code, device, input);
      const group = this.joined(code, job.group_id), stamp = this.directory.clock();
      const agent = this.db.prepare('SELECT * FROM friend_group_agents WHERE id=? AND removed=0').get(job.agent_id);
      if (!agent) throw conflict();
      const hash = digest(input.claim);
      const trigger = this.db.prepare('SELECT seq,text,sender FROM friend_group_messages WHERE id=?').get(job.trigger_id);
      const recipients = job.recipients && JSON.parse(job.recipients);
      const audience = recipients && this.sourceAudience(group.id, code, recipients, trigger.sender);
      if (recipients && !audience) throw forbidden();
      let after = job.context_after;
      if (job.state === 'running') {
        if (job.claim_hash !== hash || leaseEnds(job.created_at, job.claimed_at, recipients) <= stamp) throw conflict();
        if (recipients) this.db.prepare("UPDATE friend_group_jobs SET claimed_at=? WHERE id=?").run(stamp, job.id);
      } else {
        if (job.state !== 'queued' || job.created_at + MAX_WAIT <= stamp) throw conflict();
        const audience = this.db.prepare(`
          SELECT MAX(joined_after) AS floor FROM friend_group_members WHERE group_id=? AND state='joined'
        `).get(group.id).floor;
        // Every recipient of the reply must be able to see its entire source.
        // A join after the trigger can only tighten the context to the trigger itself.
        after = Math.min(trigger.seq - 1, Math.max(audience, group.joined_after, agent.visible_after));
        this.db.prepare("UPDATE friend_group_jobs SET state='running',claim_hash=?,claimed_at=?,context_after=? WHERE id=?").run(hash, stamp, after, job.id);
        this.bump(group.id);
      }
      const dining = this.dining.byJob(job.id);
      const context = { roomTitle: dining ? '聚餐地点' : group.title, agentName: agent.name,
        request: trigger.text, ...(dining && { dining: this.dining.request(dining) }),
        ...(recipients && { access: 'source', requester: trigger.sender, recipients, audience }),
        messages: dining ? [] : this.history(group.id, after, 12, trigger.seq)
          .map(({ name, text }) => ({ name, text: text.slice(0, 600) })) };
      return { context };
    });
  }

  replyStatus(code, device, input) {
    return this.directory.transaction(() => {
      const job = this.job(code, device, input);
      this.joined(code, job.group_id);
      if (job.claim_hash !== digest(input.claim)) throw conflict();
      return { state: job.state, ...(job.reply_id && { receipt: committedReceipt(job.id, job.reply_id) }) };
    }, false);
  }

  finish(code, device, input, diningSearch = false) {
    if (typeof input.failed !== 'boolean') throw invalid();
    const requestedReceipt = wantsSendReceipt(input);
    const result = (replyId, state) => ({
      replyId, state,
      ...(requestedReceipt && replyId && { receipt: committedReceipt(input.jobId, replyId) }),
    });
    const files = generatedReplyFiles(input.generatedFiles);
    if (files.length && (input.failed || diningSearch)) throw invalid();
    const payload = input.failed || diningSearch ? null : messageInput(input, 12000);
    if (files.length && payload.parts) throw invalid();
    const caption = payload && (payload.text !== undefined ? clean(payload.text, 12000) : null);
    const text = caption ?? (files.length ? '[附件]' : null);
    if (payload && text === null) throw invalid();
    const completion = digest(JSON.stringify({ text, failed: input.failed, ...(diningSearch && { diningSearch }),
      ...(payload?.parts && { parts: payload.parts }),
      ...(files.length && { files: files.map(({ name, sha256 }) => ({ name, sha256 })) }) }));
    return this.directory.transaction(() => {
      const job = this.job(code, device, input);
      this.joined(code, job.group_id);
      if (job.claim_hash !== digest(input.claim)) throw conflict();
      if (job.state !== 'running') {
        if (job.completion_hash !== completion) throw conflict();
        return result(job.reply_id, job.state);
      }
      if (leaseEnds(job.created_at, job.claimed_at, job.recipients) <= this.directory.clock()) throw conflict();
      if (job.recipients) {
        const requester = this.db.prepare('SELECT sender FROM friend_group_messages WHERE id=?').get(job.trigger_id).sender;
        if (!this.sourceAudience(job.group_id, code, JSON.parse(job.recipients), requester)) throw forbidden();
      }
      const dining = this.dining.byJob(job.id);
      if (diningSearch && !dining || dining && !diningSearch && !input.failed) throw invalid();
      const recommendation = dining && this.dining.finish(dining, input.failed);
      const replyText = recommendation?.text ?? text;
      const replyId = replyText ? randomUUID() : null;
      const state = input.failed || recommendation?.failed ? 'failed' : 'finished';
      if (replyId) this.db.prepare(`
        INSERT INTO friend_group_messages(id,group_id,sender,agent_id,text,created_at,source_seq) VALUES (?,?,?,?,?,?,?)
      `).run(replyId, job.group_id, code, job.agent_id, replyText, this.directory.clock(), job.context_after + 1);
      if (replyId && payload?.parts) {
        this.directory.media.attach(code, this.directory.media.destination(code, { groupId: job.group_id }), replyId, payload.parts);
      }
      if (replyId && files.length) {
        this.directory.media.commitGeneratedReply(code, this.directory.media.destination(code, { groupId: job.group_id }), replyId, caption, files);
      }
      this.db.prepare('UPDATE friend_group_jobs SET state=?,reply_id=?,completion_hash=? WHERE id=?')
        .run(state, replyId, completion, job.id);
      this.bump(job.group_id);
      return result(replyId, state);
    });
  }
}

function shareAudience(groupId, members) {
  return digest(JSON.stringify([groupId, members.map(({ code, joined_after }) => [code, joined_after])]));
}
