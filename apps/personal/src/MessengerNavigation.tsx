import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Activity, Archive, ArchiveRestore, ArrowDown, ArrowUp, Bell, BellOff, Check, Compass, FolderOpen, LockKeyhole, Mail, MailOpen, MessageCircle, Pin, PinOff, Plus, RefreshCw, Search, Settings2, ShieldCheck, SlidersHorizontal, Users } from "lucide-react";
import { Avatar, groupAvatarMembers, type AvatarContact } from "./ContactAvatar";
import { movePin, normalizePins, togglePin } from "./conversation-pins";
import { conversationTime } from "./conversation-time";
import { conversationNotificationModes } from "./NotificationSettings";
import type { ConversationNotificationMode } from "./desktop-contract";
import { MarkdownPreview } from "./Markdown";
import { approvalCategories } from "./approval-inbox";
import type { Contact, ThreadSummary } from "./types";
import type { ConversationOrganization } from "./conversation-preferences";
import type { ConversationReading } from "./conversation-reading";
import type { LocalConversationUnread } from "./use-local-conversation-unread";

export type MessengerScreen = "chats" | "contacts" | "discover" | "approvals" | "library";

const railPages = [
  ["chats", MessageCircle, "聊天"],
  ["agent-activity", Activity, "Agent 活动"],
  ["contacts", Users, "联系人"],
  ["discover", Compass, "发现"],
  ["approvals", ShieldCheck, "审批"],
  ["library", FolderOpen, "资料库"],
] as const;

function UnreadBadge({ count = 0, testId }: { count?: number; testId: string }) {
  return count > 0 ? <span className="im-unread-badge" data-testid={testId} aria-label={`${count} 条未读消息`}>{count > 99 ? "99+" : count}</span> : null;
}

export function NavigationRail({ page, owner, ownerContact, pending, unread = 0, friendsUnread = false, onScreen, onAgentActivity, onProfile, onSettings, onRefresh, updateControl }: {
  page: MessengerScreen | "agent-activity"; owner: string; ownerContact?: Contact; pending: number; unread?: number; friendsUnread?: boolean;
  onScreen: (screen: MessengerScreen) => void; onProfile: () => void; onSettings: () => void; onRefresh: () => void; updateControl?: ReactNode;
  onAgentActivity?: () => void;
}) {
  const chatsLabel = ["聊天", unread > 0 && `${unread} 条未读消息`, friendsUnread && "有未读会话"].filter(Boolean).join("，");
  return <nav className="im-rail" aria-label="主导航" data-testid="im-rail">
    <div className="im-rail-drag" />
    <button className="im-owner" aria-label="我" title={owner || "我"} data-testid="im-profile" onClick={onProfile}><Avatar contact={ownerContact || { id: "self", name: owner || "我", kind: "human", color: "blue" }} /><span className="im-owner-dot" /></button>
    <div className="im-rail-pages">{railPages.map(([id, Icon, label]) => {
      const onClick = id === "agent-activity" ? onAgentActivity : () => onScreen(id);
      if (!onClick) return null;
      const displayLabel = id === "chats" ? chatsLabel : id === "approvals" && pending > 0 ? `${label}，${pending} 项待决定` : label;
      return <button key={id} type="button" className={`im-nav-item ${page === id ? "selected" : ""}`}
        aria-label={displayLabel} title={displayLabel} aria-current={page === id ? "page" : undefined}
        data-testid={`im-nav-${id}`} onClick={onClick}>
        <span aria-hidden="true"><Icon size={21} strokeWidth={1.7} />
          {id === "chats" && <UnreadBadge count={unread} testId="im-unread-total" />}
          {id === "chats" && friendsUnread && unread === 0 && <i className="friends-unread-dot" data-testid="im-friends-unread-total" />}
          {id === "approvals" && pending > 0 && <b data-testid="im-approval-count">{pending}</b>}
        </span>
      </button>;
    })}</div>
    <div className="im-rail-bottom">{updateControl}<button className="im-icon" aria-label="刷新联系人和会话" title="刷新联系人和会话" data-testid="im-refresh" onClick={onRefresh}><RefreshCw size={18} /></button><button className="im-icon" aria-label="连接与设置" title="连接与设置" data-testid="im-settings" onClick={onSettings}><Settings2 size={21} strokeWidth={1.7} /></button></div>
  </nav>;
}

export function ListToolbar({ screen, search, filter, attention = 0, inputRef, onSearch, onFilter, onNew }: {
  screen: MessengerScreen; search: string; filter: string; attention?: number; inputRef: RefObject<HTMLInputElement | null>;
  onSearch: (value: string) => void; onFilter: (value: string) => void; onNew: () => void;
}) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  const options = screen === "chats" ? [["all", "全部会话"], ["unread", "未读消息"], ["agent", "Agent"], ["human", "人"], ["group", "群聊"], ["pinned", "已置顶"], ["attention", attention ? `待关注 · ${attention}` : "待关注"]] : screen === "contacts" ? [["all", "全部联系人"], ["agent", "Agent"], ["human", "人"]] : approvalCategories;
  const activeLabel = options.find(([id]) => id === filter)?.[1];
  useEffect(() => { if (disclosure.current) disclosure.current.open = false; }, [screen]);
  return <div className="im-list-toolbar" data-testid="im-list-toolbar">
    <div className="im-search-group" data-testid="im-search-group">
      <label className="im-search"><Search size={16} aria-hidden="true" /><input type="search" ref={inputRef} value={search} onChange={e => onSearch(e.target.value)} placeholder={screen === "chats" ? "搜索" : screen === "contacts" ? "搜索联系人" : screen === "library" ? "搜索资料或描述你要找的内容" : "搜索审批"} aria-label={screen === "library" ? "搜索资料库" : "搜索"} data-testid="im-search" /></label>
      {screen !== "library" && <details className="im-filter" ref={disclosure} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false; }} onKeyDown={e => { if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); } }}>
        <summary aria-label={`筛选：${activeLabel}`} title={`筛选：${activeLabel}`} data-testid="im-filter-toggle"><SlidersHorizontal size={16} />{filter !== "all" && <span className="im-filter-active" />}</summary>
        <div className="im-filter-options" aria-label="列表筛选" data-testid="im-filter-options">{options.map(([id, label]) => <button key={id} aria-pressed={filter === id} data-testid={`im-filter-${id}`} onClick={() => { onFilter(id!); if (disclosure.current) { disclosure.current.open = false; disclosure.current.querySelector("summary")?.focus(); } }}><span>{label}</span>{filter === id && <Check size={15} />}</button>)}</div>
      </details>}
    </div>
    {(screen === "chats" || screen === "contacts") && <button className="im-new-button" aria-label={screen === "contacts" ? "添加联系人" : "发起聊天"} title={screen === "contacts" ? "添加联系人" : "发起聊天 (⌘N)"} data-testid="im-new" onClick={onNew}><Plus size={21} strokeWidth={1.7} /></button>}
  </div>;
}

const pinsKey = "agentstudio.messenger.pins";
const readPins = () => { try { return normalizePins(JSON.parse(localStorage.getItem(pinsKey) || "null")); } catch { return []; } };

export type ConversationEntry = {
  id: string; testId: string; title: string; searchTerms?: string;
  preferenceKey?: string;
  preferenceReady?: boolean;
  readSequence?: number;
  readHeadMessageId?: string;
  localRead?: boolean;
  manualUnread?: boolean;
  kind?: "group" | "agent" | "human"; participantKinds?: Contact["kind"][]; updatedAt: number;
  contact?: AvatarContact; members?: AvatarContact[]; preview?: string; fallback?: string;
  status?: ThreadSummary["status"]; attentionKind?: ThreadSummary["attentionKind"]; unreadCount?: number; unread?: boolean; pendingApprovals?: number; encrypted?: boolean;
  selected: boolean; onOpen(onReady?: () => void): void;
};

type ConversationNotifications = { modes: Record<string, ConversationNotificationMode>; setMode(id: string, mode: ConversationNotificationMode): Promise<void> };
const chatHasUnread = (chat: ConversationEntry) => Boolean(chat.unread || chat.unreadCount || chat.manualUnread);
const attentionLabel = (chat: ConversationEntry) => {
  if (chat.attentionKind === "approval") return "等待你审批";
  if (chat.attentionKind === "input" || chat.attentionKind === "message-input") return "等待你补充信息";
  if (chat.attentionKind === "decision") return "等待你确认";
  if (chat.attentionKind === "recovery" || chat.attentionKind === "decision-recovery" || chat.attentionKind === "work-recovery") return "需要你处理";
  return chat.attentionKind === undefined && (chat.pendingApprovals || chat.status === "needs_input") ? "等待你审批" : "";
};

export function ConversationList({ threads, contacts, otherConversations = [], search, filter, selected, loading, onOpen, onNew, notifications, organization, reading, localReading, detailOpen = true }: {
  threads: ThreadSummary[]; contacts: Contact[]; otherConversations?: ConversationEntry[];
  search: string; filter: string; selected: string | null; loading: boolean;
  onOpen: (id: string) => Promise<boolean> | void; onNew: () => void; notifications?: ConversationNotifications;
  organization?: ConversationOrganization;
  reading?: ConversationReading;
  localReading?: LocalConversationUnread;
  detailOpen?: boolean;
}) {
  const [pins, setPins] = useState(readPins);
  const [saveError, setSaveError] = useState(false);
  const [notificationError, setNotificationError] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  useEffect(() => setShowArchive(false), [organization?.actorCode]);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; trigger: HTMLElement; anchor: DOMRectReadOnly } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const contactById = new Map(contacts.map(contact => [contact.id, contact]));
  const local: ConversationEntry[] = threads.map(chat => {
    const participants = (chat.memberIds ?? []).flatMap(id => {
      const person = id !== "self" ? contactById.get(id) : undefined;
      return person ? [person] : [];
    });
    const contact = chat.kind === "direct" ? participants[0] : undefined;
    return {
      id: chat.id, testId: `im-chat-${chat.id}`, title: contact?.name || chat.title,
      preferenceKey: chat.conversationPreferenceKey,
      preferenceReady: chat.conversationPreferenceReady,
      searchTerms: `${contact?.sourceName || ""} ${chat.title} ${chat.lastMessage?.text || chat.summary}`,
      kind: chat.kind === "group" ? "group" : contact?.kind, updatedAt: Date.parse(chat.updatedAt),
      contact, participantKinds: participants.map(person => person.kind),
      members: chat.kind === "group" ? groupAvatarMembers(chat.memberIds, contacts) : undefined,
      preview: chat.lastMessage?.text, fallback: "开始这段聊天", status: chat.status,
      unreadCount: reading?.unreadCount(chat.conversationPreferenceKey, chat.readSequence, chat.readBaseline, chat.unreadCount) ?? chat.unreadCount,
      readSequence: chat.readSequence, readHeadMessageId: chat.readHeadMessageId, localRead: true,
      pendingApprovals: chat.pendingApprovals, attentionKind: chat.attentionKind,
      selected: selected === chat.id,
      onOpen: onReady => { void Promise.resolve(onOpen(chat.id)).then(opened => { if (opened !== false) onReady?.(); }); },
    };
  });
  const readKey = (chat: ConversationEntry) =>
    chat.preferenceReady !== false && reading?.available(chat.preferenceKey) ? chat.preferenceKey : undefined;
  const allConversations = [...local, ...otherConversations].map(chat => {
    const key = readKey(chat);
    return { ...chat, manualUnread: Boolean(reading?.read(key)?.manualUnread || chat.localRead && localReading?.marks.has(chat.id)) };
  });
  const syncedKey = (chat: ConversationEntry) => organization?.available(chat.preferenceKey) ? chat.preferenceKey : undefined;
  const preference = (chat: ConversationEntry) => {
    const key = syncedKey(chat);
    return key && organization?.preferences?.get(key) || undefined;
  };
  const awaitingRegistration = (chat: ConversationEntry) =>
    Boolean(syncedKey(chat) && chat.preferenceReady === false && !preference(chat));
  const pinnedOnDevice = new Set(pins);
  const pinnedIds = new Set(allConversations.filter(chat => preference(chat)?.pinned ?? pinnedOnDevice.has(chat.id)).map(chat => chat.id));
  const archiveAvailable = allConversations.some(chat => preference(chat)?.archived) ||
    [...organization?.preferences?.values() ?? []].some(value => value.archived && value.key.startsWith("shared/"));
  const query = search.toLowerCase();
  const chats = allConversations.filter(chat => {
    if (showArchive !== Boolean(preference(chat)?.archived)) return false;
    if (!`${chat.title} ${chat.searchTerms || ""}`.toLowerCase().includes(query)) return false;
    switch (filter) {
      case "unread": return chatHasUnread(chat);
      case "pinned": return pinnedIds.has(chat.id);
      case "attention": return Boolean(attentionLabel(chat) || chatHasUnread(chat));
      case "group": return chat.kind === filter;
      case "agent":
      case "human": return chat.kind === filter || chat.participantKinds?.includes(filter);
      default: return true;
    }
  });
  const byId = new Map(chats.map(chat => [chat.id, chat]));
  const pinned = [...pins.flatMap(id => { const chat = byId.get(id); return chat && pinnedIds.has(id) ? [chat] : []; }),
    ...chats.filter(chat => pinnedIds.has(chat.id) && !pinnedOnDevice.has(chat.id))
      .sort((first, second) => second.updatedAt - first.updatedAt)];
  const recent = chats.filter(chat => filter === "attention" || !pinnedIds.has(chat.id)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const move = (id: string, direction: -1 | 1) => {
    const visible = pinned.filter(chat => !syncedKey(chat)).map(chat => chat.id);
    const reordered = movePin(visible, id, direction);
    if (reordered === visible) return;
    const positions = new Map(visible.map((pin, index) => [pin, reordered[index]!]));
    save(pins.map(pin => positions.get(pin) ?? pin));
  };
  const save = (next: string[]) => {
    setPins(next);
    try { localStorage.setItem(pinsKey, JSON.stringify(next)); setSaveError(false); } catch { setSaveError(true); }
  };
  const changePin = async (chat: ConversationEntry) => {
    if (awaitingRegistration(chat)) return;
    const key = syncedKey(chat);
    if (!key || !organization) {
      save(togglePin(pins, chat.id));
      return;
    }
    if (await organization.update(key, "pinned", !pinnedIds.has(chat.id)) && pinnedOnDevice.has(chat.id)) {
      save(readPins().filter(id => id !== chat.id));
    }
  };
  const restoreFocus = (id: string, trigger: HTMLElement) => requestAnimationFrame(() => {
    const row = rows.current.get(id);
    const target = trigger.isConnected ? trigger
      : (trigger.classList.contains("im-row-pin") ? row?.nextElementSibling as HTMLElement | undefined : row)
        || document.querySelector<HTMLElement>('[data-testid="im-filter-toggle"]');
    target?.focus();
  });
  const closeMenu = (focus = false) => { if (focus && menu) restoreFocus(menu.id, menu.trigger); setMenu(null); };
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === pinsKey || event.key === null) setPins(readPins()); };
    window.addEventListener("storage", sync); return () => window.removeEventListener("storage", sync);
  }, []);
  useEffect(() => {
    if (!menu) return;
    const panel = menuRef.current;
    (panel?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? panel)?.focus({ preventScroll: true });
    const outside = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(null); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); restoreFocus(menu.id, menu.trigger); setMenu(null); } };
    const dismiss = () => setMenu(null);
    const scroll = () => {
      if (!menu.trigger.isConnected) { dismiss(); return; }
      const next = menu.trigger.getBoundingClientRect();
      if (next.left !== menu.anchor.left || next.top !== menu.anchor.top ||
          next.right !== menu.anchor.right || next.bottom !== menu.anchor.bottom) dismiss();
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    window.addEventListener("resize", dismiss); window.addEventListener("scroll", scroll, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); window.removeEventListener("resize", dismiss); window.removeEventListener("scroll", scroll, true); };
  }, [menu]);
  const showMenu = (id: string, trigger: HTMLElement, x: number, y: number, anchor = trigger.getBoundingClientRect()) => {
    setMenu({ id, trigger, anchor, x: Math.max(8, Math.min(x, innerWidth - 196)),
      y: Math.max(8, Math.min(y, innerHeight - (notifications && local.some(chat => chat.id === id) ? 264 : 182))) });
  };
  const renderRow = (chat: ConversationEntry, pinnedRow: boolean) => {
    const attention = attentionLabel(chat);
    const muted = preference(chat)?.muted === true;
    const date = new Date(chat.updatedAt);
    const timestamp = chat.updatedAt > 0 && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
    return <div className="im-chat-item" key={chat.id} onContextMenu={e => {
      e.preventDefault();
      const row = rows.current.get(chat.id);
      if (row) showMenu(chat.id, row, e.clientX, e.clientY);
    }}>
      <button type="button" ref={node => { if (node) rows.current.set(chat.id, node); else rows.current.delete(chat.id); }}
        className={`im-chat-row ${chat.selected ? "selected" : ""}`} data-testid={chat.testId}
        aria-label={`${chat.title}${chat.encrypted ? "，端到端加密" : ""}${chat.unreadCount ? `，${chat.unreadCount} 条未读消息` : chat.unread ? "，未读消息" : ""}${chat.manualUnread ? "，已标为未读" : ""}${muted ? "，已静音" : ""}${attention ? `，${attention}` : ""}`}
        aria-current={chat.selected || undefined} onClick={() => {
          const key = readKey(chat);
          const entering = !chat.selected || !detailOpen;
          const prepared = entering && !key?.startsWith("shared/") ? reading?.prepareOpen(key) : undefined;
          const localMarked = entering && chat.localRead && localReading?.marks.has(chat.id);
          chat.onOpen(prepared || localMarked ? () => {
            void prepared?.();
            if (localMarked) void localReading?.mark(chat.id, false);
          } : undefined);
        }} onKeyDown={e => {
          if (pinnedRow && !syncedKey(chat) && e.altKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault();
            move(chat.id, ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 1);
            restoreFocus(chat.id, e.currentTarget);
          }
          if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
            e.preventDefault();
            const rect = e.currentTarget.getBoundingClientRect();
            showMenu(chat.id, e.currentTarget, rect.left, rect.bottom, rect);
          }
        }}>
        <span className="im-chat-portrait"><Avatar group={chat.kind === "group"} members={chat.members} contact={chat.contact} />
          <UnreadBadge count={chat.unreadCount} testId={`im-unread-${chat.id}`} /></span>
        <span className="im-row-copy">
          <span className="im-row-title"><strong>{chat.title}</strong>
            {muted && <span className="im-muted" data-testid="im-chat-muted"><BellOff size={12} aria-hidden="true" /></span>}
            {chat.unread && <span className="friends-unread-dot" data-testid="im-friends-unread" aria-hidden="true" />}
            {chat.manualUnread && !chat.unread && !chat.unreadCount && <span className="friends-unread-dot" data-testid="im-manual-unread" aria-hidden="true" />}
            {chat.encrypted && <span title="端到端加密" className="im-muted"><LockKeyhole size={12} aria-hidden="true" /></span>}
            {timestamp && <time dateTime={timestamp} title={date.toLocaleString("zh-CN")}>{conversationTime(timestamp)}</time>}
          </span>
          <span className="im-row-preview">{attention ? <span className="im-attention">{attention}</span>
            : chat.status === "running" ? <span className="im-blue">正在处理…</span>
            : chat.preview ? <MarkdownPreview text={chat.preview} /> : chat.fallback}
            {Boolean(chat.pendingApprovals) && <b className="im-count">{chat.pendingApprovals}</b>}
          </span>
        </span>
      </button>
      <button type="button" className={`im-row-pin ${pinnedRow ? "is-pinned" : ""}`}
        aria-label={`${pinnedRow ? "取消置顶" : "置顶"}：${chat.title}`} title={pinnedRow ? "取消置顶" : "置顶"}
        aria-pressed={pinnedRow} data-testid={`im-pin-${chat.id}`}
        disabled={awaitingRegistration(chat) || organization?.pending.has(chat.preferenceKey ?? "")}
        onClick={e => {
          const trigger = e.currentTarget;
          void changePin(chat);
          restoreFocus(chat.id, trigger);
        }}><Pin size={14} /></button>
    </div>;
  };
  const menuChat = menu && byId.get(menu.id);
  const menuKey = menuChat ? syncedKey(menuChat) : undefined;
  const menuReadKey = menuChat ? readKey(menuChat) : undefined;
  const readError = reading?.error || localReading?.error;
  return <>
    {saveError && <p className="im-list-note" role="status">置顶更改暂未保存，关闭窗口后可能丢失。</p>}
    {notificationError && <p className="im-list-note" role="status">会话通知设置暂未保存。</p>}
    {organization?.error && <p className="im-list-note" role="alert">{organization.error}</p>}
    {readError && <p className="im-list-note" role="alert">{readError}</p>}
    {(archiveAvailable || showArchive) && <button type="button" className="im-secondary im-chat-archive-toggle"
      data-testid="im-chat-archive" aria-pressed={showArchive} onClick={() => setShowArchive(current => !current)}>
      <Archive size={16} aria-hidden="true" />{showArchive ? "全部会话" : "已归档"}
    </button>}
    {filter !== "attention" && pinned.length > 0 && <div className="im-pinned" role="group" aria-label="置顶会话" data-testid="im-pinned">{pinned.map(chat => renderRow(chat, true))}</div>}
    {filter === "attention" ? ([
      ["待处理", recent.filter(chat => attentionLabel(chat))],
      ["新结果与消息", recent.filter(chat => !attentionLabel(chat) && chatHasUnread(chat))],
    ] as const).map(([label, items]) => items.length > 0 && <section key={label} aria-label={label}>
      <h3 className="im-attention-heading">{label}</h3>
      {items.map(chat => renderRow(chat, pinnedIds.has(chat.id)))}
    </section>) : recent.map(chat => renderRow(chat, false))}
    {!loading && chats.length === 0 && <div className="im-list-empty"><span>{search ? "没有找到匹配的内容" : showArchive ? "没有归档会话" : filter === "unread" ? "没有未读消息" : filter === "pinned" ? "还没有置顶会话" : filter === "attention" ? "没有待处理事项或未读结果" : filter === "group" ? "还没有群聊" : "还没有聊天"}</span>{filter === "pinned" && !search && !showArchive && <small>在会话右侧点置顶，常聊的伙伴就会出现在这里。</small>}{filter === "all" && !search && !showArchive && <button onClick={onNew}>发起第一段聊天</button>}</div>}
    {menu && menuChat && createPortal(<div ref={menuRef} className="im-conversation-menu" role="menu" tabIndex={-1} aria-label="会话选项" data-testid="im-conversation-menu" style={{ left: menu.x, top: menu.y, maxHeight: Math.max(96, innerHeight - menu.y - 8), overflowY: "auto" }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMenu(null); }} onKeyDown={e => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      e.preventDefault(); const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]; const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }}><button role="menuitem" data-testid="im-menu-pin" disabled={awaitingRegistration(menuChat) || organization?.pending.has(menuKey ?? "")}
      onClick={() => { void changePin(menuChat); closeMenu(true); }}>{pinnedIds.has(menu.id) ? <PinOff size={16} /> : <Pin size={16} />}{pinnedIds.has(menu.id) ? "取消置顶" : "置顶会话"}</button>
    {(menuReadKey || menuChat.localRead && localReading) && <button role="menuitem" data-testid={chatHasUnread(menuChat) ? "im-menu-mark-read" : "im-menu-mark-unread"}
      disabled={reading?.pending.has(menuReadKey ?? "")} onClick={() => {
        const unread = !chatHasUnread(menuChat);
        if (menuReadKey && reading) {
          void reading.mark(menuReadKey, unread, menuChat.readSequence).then(saved => {
            if (saved && !unread && menuChat.localRead) void localReading?.mark(menuChat.id, false, menuChat.readHeadMessageId);
          });
        } else void localReading?.mark(menuChat.id, unread, menuChat.readHeadMessageId);
        closeMenu(true);
      }}>{chatHasUnread(menuChat) ? <><MailOpen size={16} aria-hidden="true" />标为已读</> : <><Mail size={16} aria-hidden="true" />标为未读</>}</button>}
    {menuKey && organization && <button role="menuitem" data-testid="im-menu-archive" disabled={awaitingRegistration(menuChat) || organization.pending.has(menuKey)}
      onClick={() => { void organization.update(menuKey, "archived", !preference(menuChat)?.archived); closeMenu(true); }}>
      {preference(menuChat)?.archived ? <><ArchiveRestore size={16} />恢复会话</> : <><Archive size={16} />归档会话</>}
    </button>}
    {menuKey && organization?.canMute(menuKey) && <button role="menuitem" data-testid="im-menu-mute" disabled={organization.pending.has(menuKey)}
      onClick={() => { void organization.update(menuKey, "muted", !preference(menuChat)?.muted); closeMenu(true); }}>
      {preference(menuChat)?.muted ? <><Bell size={16} />取消静音</> : <><BellOff size={16} />静音</>}
    </button>}
    {!menuKey && pinnedOnDevice.has(menu.id) && <><button role="menuitem" data-testid="im-pin-earlier" disabled={pinned.find(chat => !syncedKey(chat))?.id === menu.id} onClick={() => { move(menu.id, -1); closeMenu(true); }}><ArrowUp size={16} />向上移动</button><button role="menuitem" data-testid="im-pin-later" disabled={pinned.findLast(chat => !syncedKey(chat))?.id === menu.id} onClick={() => { move(menu.id, 1); closeMenu(true); }}><ArrowDown size={16} />向下移动</button></>}{notifications && local.some(chat => chat.id === menu.id) && <div role="group" aria-label="通知" className="im-notification-menu">
      {conversationNotificationModes.map(([mode, label]) => <button key={mode} type="button" role="menuitemradio"
        aria-checked={(notifications.modes[menu.id] || "default") === mode} data-testid={`im-notify-${mode}`}
        onClick={() => {
          setNotificationError(false);
          void notifications.setMode(menu.id, mode).catch(() => setNotificationError(true));
          closeMenu(true);
        }}><Check size={15} className={(notifications.modes[menu.id] || "default") === mode ? "" : "im-notification-unchecked"} />{label}</button>)}
    </div>}</div>, menu.trigger.closest(".im-app") || document.body)}
  </>;
}
