import { AccountDraftConflict, useAccountConversationDraft } from "./account-conversation-draft";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, AtSign, Link2, Plus, Users } from "lucide-react";
import { api, key, RequestError } from "./api";
import { SyncedAgentAvatar } from "./SyncedAgentAvatar";
import { Avatar, friendPersonPortrait, type SyncedAgentAppearance } from "./ContactAvatar";
import { ChatWebLink } from "./ChatWebLink";
import { abandonFriendMedia, friendMediaNeedsReselection } from "./friend-media";
import { FriendMediaCards, FriendMediaDraftList, FriendMediaPicker, friendMediaParts, useFriendMediaDraft } from "./FriendMedia";
import { ChatComposer } from "./ChatComposer";
import { ChatSendButton } from "./ChatMessage";
import { ComposerEmojiButton, submitComposerOnEnter } from "./ComposerEmojiButton";
import { FriendReplyButton, FriendReplyPreview, FriendReplyQuote, jumpToFriendMessage, type FriendReplyTarget } from "./FriendReply";
import { MessageReactionChips, MessageReactionPicker } from "./MessageReactions";
import { ShareField, SharedAgentIdentity } from "./FriendShare";
import { friendAction, friendError } from "./friend-api";
import { FriendDining, type DiningPlan, type DiningArea } from "./FriendDining";
import { friendShareUrl } from "./friend-share-links";
import { useFriendReadPosition } from "./use-friend-read-position";
import { confirmedFriendMessage, friendMessageDisplay, friendTextPayload, type FriendMessageBody, type FriendSendReceipt } from "./friend-message-content";
import { pendingChatRow, type ChatSend } from "./chat-outbox";
import { useFriendSendQueue } from "./use-friend-send-queue";
import { FriendPendingMessage } from "./FriendPendingMessage";
import { FriendHistoryControl, useFriendHistory, type FriendHistoryPage } from "./FriendHistory";

export type FriendPerson = { code: string; name: string };
export type FriendRoomSummary = { id: string; title: string; owner: string; membership: "joined" | "invited"; avatarMembers?: string[] };
type RoomAgent = { id: string; name: string; owner: string; access?: "source"; canCall?: boolean; appearance?: SyncedAgentAppearance };
export type FriendReaction = { from: string; emoji: string };
type RoomMessage = FriendMessageBody & { name: string; createdAt: string; agentId?: string; jobState?: "queued" | "running" | "finished" | "failed"; reactions?: FriendReaction[]; replyTo?: string };
type RoomDetail = { room: FriendRoomSummary; people: FriendPerson[]; agents: RoomAgent[]; shareRecipients?: string[] | null;
  dining?: DiningPlan | null; diningAreas?: DiningArea[] };
export type SourceAgent = { id: string; name: string };

export function FriendMessageReactions({ message, profile, name, submit, layout }: {
  message: { id: string; reactions?: FriendReaction[] }; profile: FriendPerson; name: (code: string) => string;
  submit: (emoji: string | null, clientId: string) => Promise<void>;
  layout?: (picker: ReactNode, details: ReactNode) => ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ emoji: string | null; clientId: string } | null>(null);
  const reactions = message.reactions ?? [];
  const own = reactions.find(reaction => reaction.from === profile.code)?.emoji;
  const choose = async (emoji: string) => {
    if (busy) return false;
    const desired = own === emoji ? null : emoji;
    if (!pending.current || pending.current.emoji !== desired) pending.current = { emoji: desired, clientId: key() };
    setBusy(true); setError("");
    try {
      await submit(desired, pending.current.clientId);
      pending.current = null;
      return true;
    } catch (error) { setError(friendError(error)); return false; }
    finally { setBusy(false); }
  };
  const picker = <MessageReactionPicker scope="friends" messageId={message.id} disabled={busy} selected={emoji => own === emoji} onSelect={choose} />;
  const chips = <MessageReactionChips scope="friends" messageId={message.id} disabled={busy}
    actors={reactions.map(reaction => ({ emoji: reaction.emoji, name: name(reaction.from), own: reaction.from === profile.code }))}
    onSelect={emoji => void choose(emoji)} />;
  const issue = error && <small role="alert" className="friends-error">{error}</small>;
  return layout ? layout(picker, <>{chips}{issue}</>) : <>
    <div className="friends-reactions">{picker}{chips}</div>
    {issue}
  </>;
}

export function FriendRooms({ rooms, friends, open, refresh, legacy = false, inviteOnly = false, onDecline, unreadGroups }: {
  rooms: FriendRoomSummary[]; friends: FriendPerson[]; open: (id: string) => void; refresh: () => Promise<unknown>;
  legacy?: boolean; inviteOnly?: boolean; onDecline?: () => void; unreadGroups?: string[];
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; clientId: string }>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await fn(); await refresh(); }
    catch (error) { setError(friendError(error)); }
    finally { setBusy(false); }
  };
  const create = (event: FormEvent) => {
    event.preventDefault();
    const fingerprint = JSON.stringify([title.trim(), members]);
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, clientId: key() };
    const clientId = pending.current.clientId;
    void run(async () => {
      const { room } = await friendAction<{ room: FriendRoomSummary }>("group-create", { title, people: members, clientId });
      pending.current = null;
      setCreating(false); setTitle(""); setMembers([]); open(room.id);
    });
  };
  return <section className="friends-list" aria-label={legacy ? "旧版好友群" : "好友群"} data-testid="friends-groups">
    <header className="friends-row"><h3>{inviteOnly ? "群聊邀请" : legacy ? "旧版好友群" : "好友群"}</h3>
      {!inviteOnly && <button type="button" className="friends-button" disabled={!friends.length || busy} onClick={() => setCreating(!creating)} data-testid="friends-group-new"><Plus size={16} />{creating ? "取消新建" : legacy ? "建立旧版群聊" : "新建群聊"}</button>}</header>
    {creating && <form className="friends-card" onSubmit={create}>
      <label className="friends-field">群名称<input required maxLength={80} value={title} onChange={e => setTitle(e.target.value)} data-testid="friends-group-title" /></label>
      <fieldset className="friends-options"><legend>邀请好友加入</legend>{friends.map(person => <label key={person.code}>
        <input type="checkbox" data-testid={`friends-group-pick-${person.code}`} checked={members.includes(person.code)}
          disabled={!members.includes(person.code) && members.length >= 7} onChange={e => setMembers(current => e.target.checked ? [...current, person.code] : current.filter(code => code !== person.code))} />
        {person.name}
      </label>)}</fieldset>
      <button type="submit" className="friends-button primary" disabled={busy || !title.trim() || !members.length} data-testid="friends-group-create">创建群聊并邀请</button>
    </form>}
    {error && <p className="friends-error" role="alert">{error}</p>}
    {rooms.map(room => <div key={room.id} className="friends-row" data-testid={`friends-group-${room.id}`}>
      {room.membership === "joined" ? <button type="button" className="friends-person" onClick={() => open(room.id)} data-testid={`friends-group-open-${room.id}`}
        aria-label={unreadGroups?.includes(room.id) ? `${room.title}，未读消息` : undefined}>
        <span className="friends-portrait-label"><Avatar group members={room.avatarMembers?.map(code => friendPersonPortrait(code))} size="small" /><strong>{room.title}</strong></span>{unreadGroups?.includes(room.id) && <span className="friends-unread-dot" data-testid="friends-group-unread" aria-hidden="true" />}</button> : <>
        <span><strong>{room.title}</strong><small>好友邀请你加入</small></span>
        <div className="friends-actions"><button type="button" className="friends-button primary" disabled={busy} data-testid={`friends-group-join-${room.id}`}
          onClick={() => void run(async () => { await friendAction("group-answer", { groupId: room.id, decision: "join" }); open(room.id); })}>加入</button>
          <button type="button" className="friends-text" disabled={busy} onClick={() => void run(async () => {
            await friendAction("group-answer", { groupId: room.id, decision: "decline" });
            onDecline?.();
          })}>拒绝</button></div>
      </>}
    </div>)}
  </section>;
}

export function FriendRoom({ groupId, requestedAgent, revision, refreshCount, listed, profile, browser, sourceAgents, origin, shareAgentId, messageReactions, messageReplies, messageReceiptVersion, friendMediaVersion, readPositions, requestActors, onSwitchAccount, back, refreshState, onConversationReady }: {
  groupId: string; requestedAgent?: string; revision?: number; refreshCount: number; profile: FriendPerson; browser: boolean; sourceAgents: SourceAgent[]; origin?: string; shareAgentId?: string; messageReactions?: boolean; messageReplies?: boolean; messageReceiptVersion?: number; friendMediaVersion?: number; readPositions?: boolean; onSwitchAccount?: () => void; back: () => void; refreshState: () => Promise<unknown>;
  requestActors?: boolean; listed?: boolean;
  onConversationReady?: (key: string) => void;
}) {
  const [view, setView] = useState<RoomDetail | null>(null);
  const [local, setLocal] = useState(shareAgentId || "");
  const [shareLinkAgent, setShareLinkAgent] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const [bindings, setBindings] = useState<{ contactId: string; agentId: string; pendingRemove: boolean }[]>([]);
  const fileTarget = { groupId };
  const fileDraft = useFriendMediaDraft(profile.code, fileTarget);
  const [stagingFiles, setStagingFiles] = useState(false);
  const draftSync = useAccountConversationDraft(profile.code, `group/${groupId}`);
  const { text: draft, edit: setDraft } = draftSync;
  const [replyTarget, setReplyTarget] = useState<FriendReplyTarget | null>(null);
  const [target, setTarget] = useState(requestedAgent || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [leaving, setLeaving] = useState(false);
  const epoch = useRef(0);
  const outboxScope = JSON.stringify([profile.code, "group", groupId]);
  const outbox = useFriendSendQueue(outboxScope);
  const { queued, current: pending, remove: removePending } = outbox;
  const [sending, setSending] = useState(false);
  const transmitting = useRef(false);
  const timeline = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const clearAccess = useCallback(() => {
    setView(null);
    setReplyTarget(null);
  }, []);
  const history = useFriendHistory<RoomMessage>(profile.code, { groupId }, timeline, problem => {
    epoch.current++;
    clearAccess();
    setError(friendError(problem));
  }, messageReceiptVersion === 1);
  const { messages, latest, clear, cancelOlder } = history;
  const head = queued[0];
  const requiresReceipt = messageReceiptVersion === 1;
  const outgoing = queued.filter(send => pendingChatRow(messages, send, profile.code, requiresReceipt));
  useEffect(() => {
    if (!sending && head && !pendingChatRow(messages, head, profile.code, requiresReceipt)) removePending(head.clientId);
  }, [head, messages, profile.code, removePending, requiresReceipt, sending]);
  const wasListed = useRef(listed);
  useLayoutEffect(() => {
    if (listed === false) {
      // The account summary is bounded. Exact group-view still decides access for an omitted room.
      if (wasListed.current === true) {
        epoch.current++;
        clear();
        clearAccess();
      } else cancelOlder();
    }
    wasListed.current = listed;
  }, [cancelOlder, clear, clearAccess, listed, refreshCount, revision]);
  const byMessageId = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages]);
  const available = sourceAgents.filter(contact => !bindings.some(binding => binding.contactId === contact.id));
  const selectedAgent = available.find(contact => contact.id === local);
  const recipients = view?.shareRecipients;
  const recipientPeople = view?.people.filter(person => recipients?.includes(person.code)) || [];
  const roster = [...(view?.agents || [])].sort((a, b) => Number(a.canCall === false) - Number(b.canCall === false) ||
    a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
  const targets = roster.filter(agent => agent.canCall !== false);
  const targetUnavailable = Boolean(target && !targets.some(agent => agent.id === target));
  const replyUnavailable = Boolean(replyTarget && !messageReplies);
  const linkedAgent = requestedAgent && view?.agents.find(agent => agent.id === requestedAgent && agent.access === "source" && agent.canCall);
  const showRoom = view && (!requestedAgent || linkedAgent);
  useFriendReadPosition(readPositions && showRoom ? profile.code : undefined, { groupId }, messages.at(-1)?.id, timeline, refreshCount);
  const refresh = useCallback(async () => {
    const turn = ++epoch.current;
    try {
      const room = await friendAction<RoomDetail & FriendHistoryPage<RoomMessage>>("group-view", { groupId, ...(messageReactions && { actorCode: profile.code }),
        ...(readPositions && { includeOutgoingReceipts: true }) });
      if (turn === epoch.current) {
        setView(room); latest(room);
        if (!requestedAgent || room.agents?.some(agent => agent.id === requestedAgent && agent.access === "source" && agent.canCall)) {
          onConversationReady?.(`group/${groupId}`);
        }
      }
    } catch (error) {
      if (turn === epoch.current) {
        if (error instanceof RequestError && [401, 403, 409].includes(error.status)) {
          clear();
          clearAccess();
        }
        setError(friendError(error));
      }
    }
  }, [clear, clearAccess, groupId, latest, messageReactions, onConversationReady, profile.code, readPositions, requestedAgent]);
  const refreshBindings = useCallback(async () => {
    if (!browser) setBindings((await api<{ bindings: typeof bindings }>("/friends/group-codex", { groupId, action: "list" })).bindings);
  }, [browser, groupId]);
  useEffect(() => { void refresh(); return () => { epoch.current++; }; }, [listed, refresh, revision, refreshCount]);
  useEffect(() => { void refreshBindings().catch(error => setError(friendError(error))); }, [refreshBindings, revision]);
  useEffect(() => { if (timeline.current && follow.current) timeline.current.scrollTop = timeline.current.scrollHeight; }, [messages.at(-1)?.id, outgoing.at(-1)?.clientId]);

  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await operation(); }
    catch (error) { setError(friendError(error)); }
    finally { setBusy(false); }
  };
  const transmit = async (submission: ChatSend) => {
    if (submission.mediaExpired || !showRoom || transmitting.current || pending.current[0]?.clientId !== submission.clientId) return;
    const { clientId, text, target: destination, replyTo, media: files } = submission;
    if (files?.length && friendMediaVersion !== 1 || destination && !targets.some(agent => agent.id === destination) || replyTo && !messageReplies) {
      setError("当前无法发送这条消息，请检查引用或 Agent 权限。");
      return;
    }
    if (!outbox.markAttempted(submission)) { setError("无法更新待发送消息。"); return; }
    transmitting.current = true;
    setSending(true);
    setError("");
    try {
      const result = await friendAction<{ message: RoomMessage; receipt?: FriendSendReceipt }>("group-send", { groupId, ...friendTextPayload(text, messageReceiptVersion, files), clientId,
        ...(messageReceiptVersion === 1 && { receiptVersion: 1 }),
        ...(destination && { targetAgentId: destination }), ...(replyTo && { replyTo }),
        ...((requestActors || replyTo || files?.length) && { actorCode: profile.code }),
        ...(!browser && { expectedProfileCode: profile.code }),
      });
      if (pending.current[0]?.clientId !== submission.clientId) return;
      const message = confirmedFriendMessage(result, clientId, profile.code, requiresReceipt);
      epoch.current++;
      removePending(clientId);
      history.append(message);
      void refresh();
    } catch (failure) {
      if (pending.current[0]?.clientId === submission.clientId) {
        if (friendMediaNeedsReselection(failure)) outbox.markMediaExpired(clientId);
        setError(friendError(failure));
      }
    } finally {
      transmitting.current = false;
      setSending(false);
    }
  };
  const send = async (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (stagingFiles || (!text && !fileDraft.files.length) || busy || targetUnavailable || replyUnavailable) return;
    const delivery = draftSync.captureDelivery();
    let staged: Awaited<ReturnType<typeof fileDraft.stage>> | undefined;
    if (fileDraft.files.length) {
      if (friendMediaVersion !== 1) return;
      setStagingFiles(true);
      try { staged = await fileDraft.stage(); }
      catch { return; }
      finally { setStagingFiles(false); }
    }
    const submission = { text, target, media: staged, clientId: key(), replyTo: messageReplies ? replyTarget?.id : undefined,
      createdAt: new Date().toISOString() };
    if (!outbox.enqueue(submission)) {
      setError("无法在此设备保存待发消息，草稿已保留。");
      return;
    }
    follow.current = true;
    draftSync.clearSent(delivery);
    setReplyTarget(null);
    fileDraft.clear();
  };
  useEffect(() => {
    if (showRoom && head && !head.attempted && !sending && pendingChatRow(messages, head, profile.code, requiresReceipt)) void transmit(head);
  });
  const add = () => void run(async () => {
    if (!selectedAgent || !recipients?.length || recipientPeople.length !== recipients.length) return;
    const { agentId } = await api<{ agentId: string }>("/friends/group-codex", { action: "add", groupId, contactId: selectedAgent.id, recipients });
    setLocal("");
    setShareLinkAgent(agentId);
    setCopyNotice("");
    await Promise.all([refresh(), refreshBindings()]);
  });
  const remove = (agentId: string) => void run(async () => {
    await api("/friends/group-codex", { action: "remove", groupId, agentId });
    await Promise.all([refresh(), refreshBindings()]);
  });
  const leave = () => void run(async () => {
    await friendAction("group-answer", { groupId, decision: "leave", ...(requestActors && { actorCode: profile.code }) });
    epoch.current++;
    clear();
    clearAccess();
    back();
    await refreshState();
  });
  const agentOwners = new Map(view?.people.map(person => [person.code, person.name]));
  const linkPreview = origin && view?.agents.find(agent => agent.id === shareLinkAgent && agent.owner === profile.code && agent.access === "source" && agent.canCall);
  return <section className="friends-chat" data-testid="friends-group-chat">
    <header className="friends-row"><button type="button" className="friends-button" disabled={busy} onClick={back} data-testid="friends-group-back"><ArrowLeft size={16} />好友群</button>
      {showRoom && <span className="friends-portrait-label"><Avatar group members={view.people.map(person => friendPersonPortrait(person.code, person.name))} size="small" /><strong>{view.room.title}</strong></span>}</header>
    {linkedAgent && <SharedAgentIdentity name={linkedAgent.name} owner={agentOwners.get(linkedAgent.owner)} portrait={<SyncedAgentAvatar name={linkedAgent.name} appearance={linkedAgent.appearance} actorCode={profile.code} groupId={groupId} agentId={linkedAgent.id} size="large" />} />}
    {error && <p className="friends-error" role="alert" data-testid="friends-group-error">{error}</p>}
    {requestedAgent && !showRoom && <div data-testid="friends-shared-agent-status">
      {!error && <p className="friends-muted" role="status">{view ? "此 Agent 分享已暂停、撤销，或当前账号未获授权。" : "正在打开共享 Agent…"}</p>}
      {(view || error) && onSwitchAccount && <button type="button" className="friends-text" data-testid="friends-share-switch-account" onClick={onSwitchAccount}>换一个账号打开</button>}
    </div>}
    {view && showRoom && <>
      {view.dining !== undefined && view.people.length >= 2 && <FriendDining key={profile.code + ":" + (view.dining?.id ?? groupId)}
        groupId={groupId} actorCode={profile.code} owner={view.room.owner === profile.code} plan={view.dining}
        areas={view.diningAreas ?? []} agents={targets.filter(agent => agent.owner === profile.code)} reload={refresh} />}
      <details className="friends-card" data-testid="friends-group-members" open={shareAgentId ? true : undefined}>
        <summary data-testid="friends-group-roster-toggle"><Users size={15} /> {view.people.length} 位好友 · {view.agents.length} 位 Agent</summary>
        <p className="friends-muted">{view.people.map(person => person.name).join("、")}</p>
        {roster.map(agent => <div className="friends-row" key={agent.id} data-testid={`friends-group-agent-${agent.id}`}>
          <span className="friends-portrait-label"><SyncedAgentAvatar name={agent.name} appearance={agent.appearance} actorCode={profile.code} groupId={groupId} agentId={agent.id} size="small" /><span>{agent.name}<small>{agentOwners.get(agent.owner)} 的 Agent
            {agent.access !== "source" && " · 隔离 Codex"}
            {agent.canCall === false && " · 成员已变化，共享暂停"}
          </small></span></span>
          <div className="friends-actions">
            {origin && agent.owner === profile.code && agent.access === "source" && agent.canCall &&
              <button type="button" className="friends-button" aria-expanded={shareLinkAgent === agent.id} data-testid={`friends-agent-share-link-${agent.id}`}
                onClick={() => { setShareLinkAgent(current => current === agent.id ? "" : agent.id); setCopyNotice(""); }}><Link2 size={15} />分享链接</button>}
            {bindings.some(binding => binding.agentId === agent.id) && <button type="button" className="friends-text" disabled={busy} onClick={() => remove(agent.id)}>{bindings.some(binding => binding.agentId === agent.id && binding.pendingRemove) ? "重试撤销" : "停止共享"}</button>}
          </div>
        </div>)}
        {origin && linkPreview &&
          <div className="friends-share-preview">
            <SharedAgentIdentity name={linkPreview.name} owner={agentOwners.get(linkPreview.owner)} portrait={<SyncedAgentAvatar name={linkPreview.name} appearance={linkPreview.appearance} actorCode={profile.code} groupId={groupId} agentId={linkPreview.id} size="large" />} />
            <ShareField label="Agent 分享链接" value={friendShareUrl(origin, { kind: "agent", groupId, agentId: linkPreview.id })} testId="friends-agent-share-url" onCopied={setCopyNotice} />
            <small>发给刚才授权的好友。他们可用网页版或 Pile In Mac 客户端打开。</small>
            {copyNotice && <small role="status">{copyNotice}</small>}
          </div>}
        {!browser && <><label className="friends-field">共享我的 Agent
          <select value={selectedAgent?.id || ""} disabled={busy || !recipients?.length}
            data-testid="friends-group-codex-picker" onChange={e => setLocal(e.target.value)}>
            <option value="">{available.length ? "选择 Agent" : "没有可共享的 Agent"}</option>
            {available.map(contact => <option value={contact.id} key={contact.id}>{contact.name}</option>)}
          </select></label>
          {!recipients?.length && <small>共享前，至少一位好友需加入，且全体已加入成员需使用验证账号。</small>}
          {selectedAgent && Boolean(recipients?.length) && <div className="friends-field">
            <small>以下账号可以点名调用 {selectedAgent.name}。Agent 在来源设备执行，可使用来源为它配置的默认工具，工具操作沿用来源的审批规则。回复发送到本群。</small>
            <ul data-testid="friends-group-share-recipients">{recipientPeople.map(person => <li key={person.code}>{person.name} · {person.code}</li>)}</ul>
            <button type="button" className="friends-button primary" data-testid="friends-group-codex-share" disabled={busy} onClick={add}>确认共享 Agent</button>
          </div>}</>}
        <div className="friends-actions">{leaving ? <><button className="friends-text" type="button" onClick={() => setLeaving(false)}>取消</button>
          <button type="button" className="friends-button" disabled={busy} onClick={leave} data-testid="friends-group-leave-confirm">确认退出</button></> :
          <button type="button" className="friends-text" onClick={() => setLeaving(true)} data-testid="friends-group-leave">退出该群</button>}</div>
      </details>
      <div role="log" aria-label="好友群消息" className={`friends-messages${linkedAgent && !messages.length ? " friends-share-empty-chat" : ""}`} ref={timeline} onScroll={e => {
        const list = e.currentTarget; follow.current = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
      }}>
        <FriendHistoryControl {...history} />
        {messages.length ? messages.map(message => <div className={`friends-message ${message.from === profile.code && !message.agentId ? "mine" : ""}`}
          key={message.id} data-testid="friends-group-message" data-agent-id={message.agentId}
          data-friend-message-id={message.id} tabIndex={-1}>
          <small className="friends-portrait-label">
            {message.agentId ? <SyncedAgentAvatar name={message.name} appearance={view.agents.find(agent => agent.id === message.agentId)?.appearance}
              actorCode={profile.code} groupId={groupId} agentId={message.agentId} size="tiny" />
              : <Avatar contact={friendPersonPortrait(message.from, message.name)} size="tiny" />}
            {message.name}{message.agentId && " · Agent"}
          </small>
          {message.replyTo && <FriendReplyQuote target={byMessageId.get(message.replyTo)}
            onJump={id => jumpToFriendMessage(timeline.current, id)} />}
          <span data-friend-message-body={message.text ? true : undefined}><ChatWebLink text={friendMessageDisplay(message)}>{friendMessageDisplay(message)}</ChatWebLink></span>
          {friendMediaParts(message).length > 0 && <FriendMediaCards files={friendMediaParts(message)}
            actorCode={profile.code} messageId={message.id} target={fileTarget} />}
          {message.jobState && message.jobState !== "finished" && <small data-friend-message-body={message.text ? undefined : true}>{({ queued: "等待来源设备", running: "Agent 正在回复", failed: "本次调用未完成" })[message.jobState]}</small>}
          <div className="friends-message-tools">
            {messageReplies && <FriendReplyButton disabled={busy} onReply={() => {
              setReplyTarget(message);
              composerInput.current?.focus();
            }} />}
            {messageReactions && <FriendMessageReactions message={message} profile={profile} name={code => agentOwners.get(code) || "群成员"}
              submit={async (emoji, clientId) => {
                await friendAction("group-react", { groupId, actorCode: profile.code, messageId: message.id, emoji, clientId });
                history.react(message.id, emoji);
                await refresh();
              }} />}
          </div>
        </div>) : !outgoing.length && <p className="friends-muted">还没有消息。</p>}
        {outgoing.map(item => <FriendPendingMessage key={item.clientId} send={item} sending={sending && item === head}
          reply={item.replyTo ? byMessageId.get(item.replyTo) : undefined} jump={id => jumpToFriendMessage(timeline.current, id)}
          retry={item === head && !item.mediaExpired ? () => void transmit(item) : undefined}
          recoverMedia={item.mediaExpired ? () => {
            const quote = item.replyTo ? byMessageId.get(item.replyTo) : undefined;
            if (draft.trim() || replyTarget || fileDraft.files.length || Boolean(target) || item.replyTo && !quote) {
              setError("当前输入框有草稿，或原引用暂不可见。请先处理当前草稿或载入原消息。");
              return;
            }
            if (!removePending(item.clientId)) return;
            abandonFriendMedia(profile.code, item.media);
            setDraft(item.text);
            setReplyTarget(quote ?? null);
            setTarget(item.target ?? "");
            setError("草稿已恢复，请重新选择附件。");
          } : undefined}
          discard={() => {
            if (!removePending(item.clientId)) return;
            abandonFriendMedia(profile.code, item.media);
            setError("");
          }} />)}
      </div>
      <AccountDraftConflict draft={draftSync} />
      <form className="friends-field" onSubmit={send}>
        {linkedAgent && <small>消息和 Agent 回复将显示在「{view.room.title}」群聊。</small>}
        {replyTarget && <FriendReplyPreview target={replyTarget} disabled={busy} onCancel={() => {
          setReplyTarget(null);
          composerInput.current?.focus();
        }} />}
        {replyUnavailable && <small role="status">当前服务无法发送引用。可等服务恢复，或取消引用后发送。</small>}
        <FriendMediaDraftList draft={fileDraft} disabled={stagingFiles} />
        <ChatComposer tools={<>
          {friendMediaVersion === 1 && <FriendMediaPicker draft={fileDraft} disabled={stagingFiles} />}
          {(targets.length > 0 || targetUnavailable) && <label className="friends-composer-target">
            <AtSign size={16} aria-hidden="true" />
            <select aria-label="发送给" value={target} onChange={e => setTarget(e.target.value)} data-testid="friends-group-target">
              <option value="">全体群友</option>
              {targetUnavailable && <option value={target} disabled>Agent 已不可用，请重新选择</option>}
              {targets.map(agent => <option key={agent.id} value={agent.id}>@{agent.name} · {agentOwners.get(agent.owner)}</option>)}
            </select>
          </label>}
          <ComposerEmojiButton input={composerInput} onChange={setDraft} />
        </>} send={<ChatSendButton testId="friends-group-send" sending={sending} disabled={busy || stagingFiles || targetUnavailable || replyUnavailable || (!draft.trim() && !fileDraft.files.length)} />}>
          <textarea ref={composerInput} aria-label="发送好友群消息" onKeyDown={submitComposerOnEnter} data-testid="friends-group-input"
            placeholder="发送消息…" value={draft} maxLength={4000} rows={1} onChange={e => setDraft(e.target.value)} />
        </ChatComposer>
      </form>
    </>}
  </section>;
}
