import { useLayoutEffect, useRef } from "react";
import { Clock3, FileText, NotebookPen, Reply, Send } from "lucide-react";
import { ChatWebLink } from "./ChatWebLink";
import { ChatBubble, CopyMessageButton } from "./ChatMessage";
import { MessageReactionChips, MessageReactionPicker } from "./MessageReactions";
import { Avatar } from "./ContactAvatar";
import { runLabel, runRecovery } from "./ConversationDetails";
import { conversationRows } from "./conversation-rows";
import { canDraftToFriend } from "./friend-draft-handoff";
import { RichText } from "./Markdown";
import { DecisionView } from "./ConversationPanels";
import { approvalContact, approvalSender } from "./approval-identity";
import type { Approval, Artifact, Attachment, Contact, Decision, Message, NoteStatistics, Run, Thread } from "./types";
import type { PersonalServiceId } from "./desktop-contract";

const date = (value: string) => new Date(value).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });
const runningStatuses = ["running", "verifying"];
const pendingStatuses = ["queued", ...runningStatuses];
const attentionStatuses = ["blocked", "failed", "unknown", "cancelled"];
const tormieNoteDraftPrefix = "/tormie create\n";

function queuedRunLabel(run: Run, runs: Run[]) {
  const waitingOn = (run.groupTask?.prerequisiteRunIds || []).map(id => runs.find(item => item.id === id)).filter(item => item?.status !== "completed");
  if (!waitingOn.length) return "已保存，等待助手处理";
  const names = waitingOn.map(item => item?.contactSnapshot?.name).filter(Boolean);
  return names.length === waitingOn.length ? `等待 ${names.join("、")} 完成` : "等待前序任务完成";
}

function groupStageLabel(run: Run, runs: readonly Run[]) {
  if (!run.groupTask || run.groupTask.total <= 1) return;
  const stages = new Map<number, number>();
  for (const peer of runs) {
    if (peer.messageId !== run.messageId || !peer.groupTask) continue;
    const prerequisites = peer.groupTask.prerequisiteRunIds.length;
    stages.set(prerequisites, (stages.get(prerequisites) ?? 0) + 1);
  }
  const depth = run.groupTask.prerequisiteRunIds.length;
  const number = [...stages.keys()].sort((a, b) => a - b).indexOf(depth) + 1;
  const simultaneous = (stages.get(depth) ?? 0) > 1;
  return `第 ${number} 阶段${simultaneous ? " · 并行" : depth ? " · 接续前序结果" : ""}`;
}

function NoteStatisticsCard({ stats }: { stats: NoteStatistics }) {
  return <section className="im-note-statistics" data-testid="im-note-statistics" aria-label="Tormie 笔记统计">
    <div className="im-note-statistics-count"><strong>{stats.count.toLocaleString("zh-CN")}</strong><span>条有效笔记</span></div>
    <div className="im-note-statistics-meta">
      <time dateTime={stats.asOf}>截至 {new Date(stats.asOf).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time>
      <a href={stats.citation.url} target="_blank" rel="noopener noreferrer" data-testid="im-note-statistics-source">{stats.citation.label}</a>
    </div>
    <small className="im-note-statistics-provenance">数据由连接的 Agent 提供 · Pile In 仅校验格式和链接</small>
  </section>;
}

export function ConversationTimeline({ thread, contacts, serviceAvatars, serviceImages = {}, limit, onMore, onReply, onContact, onSource, onOpenAttachment, onReadArtifact, onRun, onReaction, onError, busy, onDecide, originalAction, onOpenChat, onEditTaskTeam, viewerId = "self", ownerControls = true, onOpenGroup, onDraftToFriend, onTormieDraft }: {
  viewerId?: string; ownerControls?: boolean; onOpenGroup?: (threadId: string) => void;
  thread: Thread; contacts: Contact[]; serviceAvatars: Record<string, PersonalServiceId>; serviceImages?: Record<string, string>; limit: number; onMore: (minimum?: number) => void; onReply: (message: Message) => void;
  onContact: (id: string) => void; onSource: (source: Attachment) => void; onReadArtifact?: (artifact: Artifact) => void;
  onOpenAttachment?: (source: Attachment, messageId: string, index: number) => void;
  onRun: (run: Run, action: string) => void; onReaction: (message: Message, emoji: string, active: boolean) => void; onError: (error: string) => void; busy: string;
  onDecide?: (decision: Decision, choice: string) => void;
  onOpenChat?: (threadId: string) => void;
  onEditTaskTeam?: (decision: Decision) => void;
  onDraftToFriend?: (text: string) => void;
  onTormieDraft?: (text: string) => void;
  originalAction?: (decision: Decision) => (() => void) | undefined;
}) {
  const allRows = conversationRows(thread).filter(row => !(thread.kind === "group" && row.type === "reply" && !row.run.groupTask && !row.messages.length && !row.run.progress?.text && !row.run.remoteReconnecting && pendingStatuses.includes(row.run.status))), rows = allRows.slice(-limit * 2);
  const pendingJump = useRef<{ id: string; threadId: string; timeline: HTMLElement } | null>(null);
  const locate = (timeline: HTMLElement, id: string) => {
    const node = timeline.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (!node) return false;
    node.dataset.replyFocus = "";
    node.addEventListener("blur", () => delete node.dataset.replyFocus, { once: true });
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "center" });
    return true;
  };
  useLayoutEffect(() => {
    const jump = pendingJump.current;
    if (!jump) return;
    pendingJump.current = null;
    if (jump.threadId === thread.id && !locate(jump.timeline, jump.id)) onError("无法定位这条原消息。");
  }, [limit, onError, thread.id]);

  function jumpTo(timeline: HTMLElement | null, id: string) {
    if (!timeline || locate(timeline, id)) return;
    const index = allRows.findIndex(row => row.type === "message" ? row.message.id === id : row.messages.some(message => message.id === id));
    if (index === -1) { onError("无法定位这条原消息。"); return; }
    pendingJump.current = { id, threadId: thread.id, timeline };
    onMore(Math.ceil((allRows.length - index) / 2));
  }

  const knownAgentIds = new Set(contacts.filter(contact => contact.kind === "agent").map(contact => contact.id));
  const groupHasAgents = thread.kind === "group" && thread.memberIds?.some(id => knownAgentIds.has(id));
  const dispatchedMessageIds = new Set(thread.runs.map(run => run.messageId));
  const recovery = (run: Run) => run.mode === "connection" && !run.externalTaskId && contacts.some(contact => contact.binding?.type === "connection" && contact.binding.connectionId === run.connectionId && contact.availability !== "ready")
    ? { action: "connection", label: "检查连接" } : runRecovery(run);
  const originalAvatar = (run: Run | undefined) => {
    const original = contacts.find(contact => contact.binding?.type === "connection" && contact.binding.connectionId === run?.connectionId);
    return { avatarService: (run?.connectionId && serviceAvatars[run.connectionId]) || original?.avatarService,
      avatarDataUrl: (run?.connectionId && serviceImages[run.connectionId]) || original?.avatarDataUrl };
  };
  const runState = (run: Run, hasMessage: boolean) => {
    if (run.status === "completed" && (!run.groupTask || hasMessage)) return null;
    const contact = run.contactSnapshot || (run.groupTask ? contacts.find(item => item.id === run.contactId) : undefined);
    const running = runningStatuses.includes(run.status);
    const activeStatus = run.groupTask ? run.cancelPending || run.remoteReconnecting || run.requiresReconciliation || run.stopUnconfirmed : running && run.remoteReconnecting;
    const text = activeStatus ? runLabel(run)
      : run.status === "queued" ? queuedRunLabel(run, thread.runs)
      : run.status === "running" && run.mode === "connection" && run.deliveryState === "sending" ? "正在发送到远端"
      : run.status === "running" && run.mode === "connection" && run.deliveryState === "delivered" ? "远端已接收，等待回复"
      : run.status === "verifying" ? "正在保存回复"
      : running ? run.progress?.phase === "thinking" ? "正在思考" : run.progress?.text || run.progress?.phase === "writing" ? "正在回复" : "正在准备回复"
      : run.status === "completed" ? "已完成" : runLabel(run);
    const label = [thread.kind === "group" && (contact?.name || (run.groupTask && "助手")), groupStageLabel(run, thread.runs), text].filter(Boolean).join(" · ");
    const active = pendingStatuses.includes(run.status) || run.status === "needs_input";
    const managedACP = thread.kind === "direct" && run.executionSnapshot?.runtime?.protocol === "acp" && Boolean(run.contextDispatch);
    const canStop = (run.groupTask || managedACP) && active && !run.cancelPending && !run.stopUnconfirmed;
    const noteReview = ownerControls && viewerId === "self" && thread.kind === "direct" &&
      run.status === "blocked" && run.remoteStatus === "input-required" && run.tormieNoteReview;
    const canDismissNote = ownerControls && viewerId === "self" && thread.kind === "direct" &&
      run.tormieNoteAction && run.externalTaskId && run.requiresReconciliation && !active;
    const action = !ownerControls ? null
      : canStop ? { action: "cancel", label: "停止" }
      : !active && (run.requiresReconciliation || (run.status !== "cancelled" && attentionStatuses.includes(run.status))) ? recovery(run) : null;
    return <div className={`im-reply-state ${canDismissNote ? "im-note-action-state" : ""} ${running && !activeStatus ? "in-progress" : ""} ${run.status === "queued" ? "queued" : ""} ${attentionStatuses.includes(run.status) ? "attention" : ""}`} data-testid="im-run-status" data-run-id={run.id}>
      {thread.kind === "group" && !hasMessage && !run.progress?.text && <Avatar contact={contact ? { ...contact, avatar: contact.avatar ?? null, ...originalAvatar(run) } : undefined} size="small" />}
      <div role="status" aria-live="polite"><span className="im-reply-label">{running && <span className="im-typing-dots" aria-hidden="true"><i /><i /><i /></span>}{label}</span>{run.error && <p>{run.error}</p>}</div>
      {noteReview && <a className="im-text-button im-note-action-link" href={noteReview.url} target="_blank"
        rel="noopener noreferrer" data-testid="im-tormie-note-review">在 Tormie 审阅</a>}
      {action && <button className="im-text-button" disabled={busy === run.id} aria-label={action.action === "cancel" ? `停止${contact?.name || "助手"}的任务` : undefined} data-testid={run.groupTask ? `im-group-task-${action.action}` : managedACP && action.action === "cancel" ? "im-acp-stop" : "im-run-recovery"} onClick={() => onRun(run, action.action)}>{action.label}</button>}
      {canDismissNote && <button type="button" className="im-text-button" disabled={busy === run.id} data-testid="im-tormie-note-dismiss"
        title="结束本机等待，Tormie 原任务的结果仍待确认" onClick={() => onRun(run, "cancel")}>结束等待</button>}
    </div>;
  };
  const request = (decision: Decision) => {
    const run = thread.runs.find(item => item.id === decision.runId);
    const approval = { ...decision, contact: (decision as Approval).contact || run?.contactSnapshot || null } as Approval;
    const person = approvalContact(approval, contacts), sender = approvalSender(approval, person);
    return <div className="im-inline-decision" key={decision.id} data-testid="im-inline-decision" data-decision-id={decision.id}><div className="im-inline-decision-source"><Avatar contact={person} size="small" /><span>{sender.name === "发送者待核对" ? decision.identity?.label || sender.name : sender.name}</span></div><DecisionView decision={decision} busy={busy === decision.id || !onDecide} onDecide={choice => onDecide?.(decision, choice)} onOpenOriginal={originalAction?.(decision)} onOpenChat={onOpenChat} onEditTaskTeam={onEditTaskTeam ? () => onEditTaskTeam(decision) : undefined} /></div>;
  };
  const resultArtifacts = onReadArtifact ? new Map(thread.artifacts.map(artifact => [artifact.id, artifact])) : undefined;
  const bubble = (message: Message, run?: Run, preview = false) => {
    if (message.taskTeamReceipt) return <button type="button" className="group-chat-card" data-testid="im-task-team-receipt"
      onClick={() => onOpenGroup?.(message.taskTeamReceipt!.threadId)}><strong>{message.text}</strong><span>打开任务与成果</span></button>;
    if (message.groupCard) return <button className="group-chat-card" data-testid={`group-card-${message.groupCard.threadId}`} onClick={() => onOpenGroup?.(message.groupCard!.threadId)}><strong>{message.groupCard.title}</strong><span>{message.groupCard.state === "draft" ? "邀请等你确认" : message.groupCard.state === "published" ? "公开范围已确认" : "伙伴已在群里"}</span><small>打开群聊</small></button>;
    if (message.role === "system") return <div className="im-schedule-event" data-testid="im-schedule-event"><Clock3 size={13} /><RichText text={message.text} /></div>;
    const current = contacts.find(contact => contact.id === message.contactId);
    const sender = message.contactSnapshot ? { ...message.contactSnapshot, avatar: message.contactSnapshot.avatar ?? null, ...(run?.connectionId ? originalAvatar(run) : {}) } : current;
    const reply = message.replyTo ? thread.messages.find(item => item.id === message.replyTo) : null;
    const incoming = message.contactId ? message.contactId !== viewerId : message.role !== "user", group = thread.kind === "group";
    const incomplete = preview && !["running", "verifying"].includes(run?.status || "");
    const noDispatch = groupHasAgents && !incoming && message.role === "user" && !dispatchedMessageIds.has(message.id);
    const stage = group && run ? groupStageLabel(run, thread.runs) : undefined;
    const reactions = message.reactions ?? [];
    const selected = (emoji: string) => reactions.some(reaction => reaction.contactId === viewerId && reaction.emoji === emoji);
    const chooseReaction = (emoji: string, active: boolean) => onReaction(message, emoji, active);
    const taskResult = !thread.kind || run?.groupTask || run?.mode === "local";
    const artifact = !preview && taskResult && message.artifactId ? resultArtifacts?.get(message.artifactId) : undefined;
    const fileCards = (message.attachments || []).map((source, i) => <button type="button" className="im-attachment" key={source.id || i}
      data-testid="im-message-attachment" onClick={() => onOpenAttachment ? onOpenAttachment(source, message.id, i) : onSource(source)}><FileText size={18} aria-hidden="true" /><strong dir="auto">{source.name}</strong></button>);
    if (artifact && onReadArtifact) fileCards.push(<button type="button" className="im-attachment" key={artifact.id} data-testid="im-message-artifact"
      onClick={() => onReadArtifact(artifact)}><FileText size={18} aria-hidden="true" /><strong dir="auto">{artifact.title}.md</strong></button>);
    const fileOnly = !message.text.trim() && fileCards.length > 0;
    const body = <RichText text={message.text} onSource={sourceId => {
      const found = thread.messages.flatMap(item => item.attachments || []).find(source => source.id === sourceId);
      if (found) onSource(found);
      else onError("找不到这处引用的原始资料");
    }} />;
    return <><ChatBubble incoming={incoming} label={incoming ? `${sender?.name || "助手"}的回复` : "你的消息"}
      testId={preview ? "im-streaming-message" : "im-message"} contactId={message.contactId} messageId={message.id} group={group} streaming={preview}
      avatar={incoming && group && <button className="im-message-avatar" aria-label={`查看${sender?.name || "助手"}`} title={sender?.name || "助手"} data-testid="im-message-avatar" disabled={!sender} onClick={() => sender && onContact(sender.id)}><Avatar contact={sender ? { ...sender, id: message.contactId || sender.id } : undefined} size="small" /></button>}
      actions={!preview && <div className="im-message-actions" data-testid="im-message-actions">
        <button type="button" className="im-icon" aria-label="回复这条消息" data-testid="im-reply-message" onClick={() => onReply(message)}><Reply size={15} /></button>
        <CopyMessageButton text={message.text} onError={onError} />
        {onDraftToFriend && ownerControls && viewerId === "self" && canDraftToFriend(thread, message, run) &&
          <button type="button" className="im-icon" aria-label="作为草稿发给好友" title="作为草稿发给好友"
            data-testid="im-draft-to-friend" onClick={() => onDraftToFriend(message.text)}><Send size={15} /></button>}
        {onTormieDraft && message.text.trim() && message.text.length <= 30_000 - tormieNoteDraftPrefix.length && !/^\/tormie(?=\s|$)/.test(message.text) && !message.tormieNoteSaved &&
          <button type="button" className="im-icon" aria-label="存到 Tormie" title="存到 Tormie"
            data-testid="im-draft-tormie-note" onClick={() => onTormieDraft(tormieNoteDraftPrefix + message.text)}><NotebookPen size={15} /></button>}
        <MessageReactionPicker scope="im" messageId={message.id} disabled={busy === message.id}
          selected={selected} onSelect={emoji => chooseReaction(emoji, !selected(emoji))} />
      </div>}
      reactions={!preview && <MessageReactionChips scope="im" messageId={message.id} disabled={busy === message.id}
        actors={reactions.map(reaction => ({ emoji: reaction.emoji, own: reaction.contactId === viewerId,
          name: reaction.contactSnapshot?.name || contacts.find(contact => contact.id === reaction.contactId)?.name || "助手" }))}
        onSelect={chooseReaction} />}>
        {group && <div className="group-message-sender">{message.contactId === viewerId ? "你" : sender?.name || "朋友"}<span>{sender?.kind === "agent" || message.role === "assistant" ? "AI" : message.contactId === "self" ? "主人" : "朋友"}</span></div>}
        {stage && <p className="im-field-hint group-task-stage" data-testid="im-group-task-stage">{stage}</p>}
        {message.replyTo && (reply ? <button type="button" className="im-reply-quote im-reply-jump" data-testid="im-reply-quote"
          data-reply-to={reply.id} onClick={event => jumpTo(event.currentTarget.closest<HTMLElement>(".im-timeline"), reply.id)}>
          <span>{reply.contactId === viewerId ? "你" : reply.contactSnapshot?.name || contacts.find(c => c.id === reply.contactId)?.name || "朋友"}</span>{reply.text.slice(0, 120)}
        </button> : <div className="im-reply-quote" data-testid="im-reply-quote-unavailable">原消息当前不可见</div>)}
        {message.noteStatistics
          ? <NoteStatisticsCard stats={message.noteStatistics} />
          : fileOnly ? fileCards[0] : preview ? body : <ChatWebLink text={message.text}>{body}</ChatWebLink>}
        {message.tormieNoteSaved && ownerControls && viewerId === "self" && thread.kind === "direct" &&
          <div className="im-note-statistics-meta" data-testid="im-tormie-note-saved">
            <a href={message.tormieNoteSaved.url} target="_blank" rel="noopener noreferrer" data-testid="im-tormie-note-open">在 Tormie 打开版本 {message.tormieNoteSaved.recordVersion}</a>
          </div>}
        {message.roomieObservation && <details data-testid="roomie-advice-sources"><summary className="im-field-hint">主动建议 · 采样于 {new Date(message.roomieObservation.sampledAt).toLocaleString("zh-CN")}</summary>{message.roomieObservation.sources.map((source, index) => source.environment ? <p className="im-field-hint" key={index}>本机环境与配置 · {new Date(source.sampledAt).toLocaleString("zh-CN")}</p> : <button className="im-attachment" data-testid="roomie-advice-source" key={index} disabled={!onOpenChat} onClick={() => source.roomId && onOpenChat?.(source.roomId)}>{source.roomName || "来源群聊"} · {source.messageId?.slice(-8)}</button>)}</details>}
        {message.skippedContacts?.map(contact => <p className="im-field-hint" key={contact.id}>{contact.name} 未参与回复：{contact.reason}</p>)}
        {(incomplete || message.deliveryState === "local_only" || noDispatch) && <p className="im-message-notice" role="status">
          {incomplete ? "未完成的回复" : noDispatch
            ? message.deliveryState === "local_only" ? "已保存，未派发给 Agent" : "未派发给 Agent"
            : "仅保存在本机"}
        </p>}
    </ChatBubble>
      {fileCards.slice(fileOnly ? 1 : 0).map(file => <ChatBubble key={file.key} incoming={incoming} label={incoming ? `${sender?.name || "助手"}的文件` : "你的文件"}
        testId="im-file-message" group={group} avatar={incoming && group && <span className="im-file-avatar-space" aria-hidden="true" />}>
        {file}
      </ChatBubble>)}
    </>;
  };
  return <>
    {allRows.length > rows.length && <button className="im-load-more" data-testid="im-load-more" onClick={() => onMore()}>查看更早的消息</button>}
    {rows.map((row, i) => {
      const at = row.type === "message" ? row.message.createdAt : row.run.createdAt;
      const previous = rows[i - 1]; const previousAt = previous?.type === "message" ? previous.message.createdAt : previous?.run.createdAt;
      return <div key={row.id} className="im-message-group" data-testid={row.type === "reply" ? `im-response-${row.id}` : undefined} data-notification-run-id={row.type === "reply" ? row.run.id : undefined}>
        {(!previousAt || date(at) !== date(previousAt)) && <div className="im-date"><span>{date(at)}</span></div>}
        {row.type === "message" ? bubble(row.message) : <>
          {row.messages.map(message => <div key={message.id}>{bubble(message, row.run)}</div>)}
          {thread.decisions.filter(decision => decision.runId === row.run.id).map(request)}
          {Boolean(row.run.acpPermissionsDenied) && <p className="im-message-notice" role="status" data-testid="im-acp-permission-denied">已拒绝助手的额外权限请求（{row.run.acpPermissionsDenied} 次）</p>}
          {!row.messages.length && (row.run.mode !== "connection" || runningStatuses.includes(row.run.status)) && row.run.progress?.text && bubble({ id: `preview-${row.run.id}`, text: row.run.progress.text, role: "assistant", createdAt: row.run.startedAt || row.run.createdAt, contactId: row.run.contactId, contactSnapshot: row.run.contactSnapshot }, row.run, true)}
          {runState(row.run, Boolean(row.messages.length))}
        </>}
      </div>;
    })}
    {thread.decisions.filter(decision => !decision.runId || !thread.runs.some(run => run.id === decision.runId)).map(request)}
  </>;
}
