import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Archive, AudioLines, CalendarDays, ChevronDown, File, FileText, FolderOpen, Globe, Image, Loader2, MessageCircle, Search, Shapes, Star, Users, X } from "lucide-react";
import { api } from "./api";
import { inferLibraryQuery, libraryDateRange, libraryDates, libraryKinds, libraryScopes, type InferredFacet, type LibraryDateFilter, type LibraryKind, type LibraryMaterial, type LibraryResults, type LibraryScope, type LibrarySearch, type LibraryThread } from "./library-query";
import "./artifact-library.css";

export type { LibraryMaterial } from "./library-query";

const PAGE_SIZE = 30;
const inferredControls: Record<InferredFacet, string> = {
  scope: "library-scope-all", kind: "library-kind-filter", source: "library-source-filter", date: "library-date-filter",
};
const kindIcon = { document: FileText, image: Image, audio: AudioLines, file: File, website: Globe };
const shortDate = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric" });
const monthDate = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" });
const fullDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

type ArtifactLibraryProps = {
  selected?: string | null;
  query: string;
  refreshKey?: string | number;
  onOpen: (item: LibraryMaterial) => void;
  onClearSearch: () => void;
  onCreate: () => void;
  onResultsChange?: (hasMaterials: boolean) => void;
};

type InterpretationEdits = { query: string; literal?: boolean; dismissed?: InferredFacet[] };
type LoadedLibrary = {
  key: string;
  scope: LibraryScope;
  nextOffset: number;
  results?: LibraryResults;
  loading?: boolean;
  error?: string;
};

function loadLibrary(search: LibrarySearch, offset: number, signal: AbortSignal) {
  return api<LibraryResults>("/library/materials/search", { ...search, limit: PAGE_SIZE, offset }, "POST", signal);
}

export function ArtifactLibrary({ selected, query, refreshKey, onOpen, onClearSearch, onCreate, onResultsChange }: ArtifactLibraryProps) {
  const rawQuery = query.trim();
  const [settledQuery, setSettledQuery] = useState(rawQuery);
  const [scope, setScope] = useState<LibraryScope>("all");
  const [kind, setKind] = useState<LibraryKind | "">("");
  const [threadId, setThreadId] = useState("");
  const [date, setDate] = useState<LibraryDateFilter>("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [edits, setEdits] = useState<InterpretationEdits>();
  const [threads, setThreads] = useState<LibraryThread[]>([]);
  const [loaded, setLoaded] = useState<LoadedLibrary>();
  const [attempt, setAttempt] = useState(0);
  const [more, setMore] = useState<{ key: string; loading?: boolean; failed?: boolean }>();
  const [favoriteChanges, setFavoriteChanges] = useState<Record<string, boolean>>({});
  const [favoriteError, setFavoriteError] = useState("");
  const pageRequest = useRef<AbortController | null>(null);
  const controls = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!rawQuery) { setSettledQuery(""); return; }
    const timer = window.setTimeout(() => setSettledQuery(rawQuery), 160);
    return () => window.clearTimeout(timer);
  }, [rawQuery]);
  useEffect(() => { setEdits(undefined); }, [rawQuery]);

  const effectiveEdits = edits?.query === settledQuery ? edits : undefined;
  const inferred = useMemo(() => inferLibraryQuery(settledQuery, threads), [settledQuery, threads]);
  const canInfer = (facet: InferredFacet) => !effectiveEdits?.literal && !effectiveEdits?.dismissed?.includes(facet);
  const inferredScope = canInfer("scope") ? inferred.scope : undefined;
  const inferredKind = canInfer("kind") ? inferred.kind : undefined;
  const inferredThread = canInfer("source") ? inferred.thread : undefined;
  const inferredDate = canInfer("date") ? inferred.date : undefined;
  const interpreted = Boolean(settledQuery && (inferred.keywords !== settledQuery || inferred.scope || inferred.kind || inferred.thread || inferred.date));
  const keywords = effectiveEdits?.literal ? settledQuery : inferred.keywords;
  const activeScope = inferredScope ?? scope;
  const activeKind = inferredKind ?? kind;
  const activeThreadId = inferredThread?.id ?? threadId;
  const activeDate = inferredDate ?? date;
  const invalidRange = activeDate === "custom" && Boolean(start && end && start > end);
  const { after, before } = libraryDateRange(activeDate, start, end);
  const search = useMemo<LibrarySearch>(() => ({
    query: keywords || undefined,
    scope: activeScope,
    kind: activeKind || undefined,
    threadId: activeThreadId || undefined,
    after,
    before,
  }), [keywords, activeScope, activeKind, activeThreadId, after, before]);
  const searchKey = JSON.stringify(search);
  const typing = settledQuery !== rawQuery;

  useEffect(() => {
    if (invalidRange || typing) return;
    const controller = new AbortController();
    setMore(undefined);
    setLoaded(previous => ({
      key: searchKey,
      scope: search.scope,
      nextOffset: previous?.key === searchKey ? previous.nextOffset : 0,
      results: previous?.key === searchKey ? previous.results : undefined,
      loading: true,
    }));
    void loadLibrary(search, 0, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setLoaded({ key: searchKey, scope: search.scope, nextOffset: result.items.length, results: result });
      setThreads(result.threads);
      if (!search.query && search.scope === "all" && !search.kind && !search.threadId && !search.after && !search.before) {
        onResultsChange?.(result.total > 0);
      } else if (result.total > 0) {
        onResultsChange?.(true);
      }
    }, () => {
      if (!controller.signal.aborted) {
        setLoaded(previous => ({ key: searchKey, scope: search.scope, nextOffset: previous?.nextOffset ?? 0, results: previous?.key === searchKey ? previous.results : undefined, error: "暂时无法读取资料库。" }));
      }
    });
    return () => {
      controller.abort();
      pageRequest.current?.abort();
      pageRequest.current = null;
    };
  }, [search, searchKey, invalidRange, typing, refreshKey, attempt, onResultsChange]);

  const state = loaded?.key === searchKey ? loaded : undefined;
  const results = state?.results;
  const hasFilters = Boolean(activeKind || activeThreadId || activeDate || activeScope !== "all");
  const filtered = Boolean(rawQuery || hasFilters);
  const pending = typing || (!state && !invalidRange) || state?.loading;
  const items = results?.items ?? [];
  const groups = groupMaterials(items);
  const highlight = useMemo(() => libraryHighlight(keywords), [keywords]);
  const activeMore = more?.key === searchKey ? more : undefined;

  function dismissFacet(facet: InferredFacet) {
    if (!settledQuery) return;
    setEdits(previous => {
      const current = previous?.query === settledQuery ? previous : undefined;
      return {
        query: settledQuery,
        literal: current?.literal,
        dismissed: [...new Set([...(current?.dismissed ?? []), facet])],
      };
    });
  }

  function clearFilters() {
    setScope("all");
    setKind("");
    setThreadId("");
    setDate("");
    setStart("");
    setEnd("");
    if (settledQuery) setEdits({ query: settledQuery, literal: effectiveEdits?.literal, dismissed: ["scope", "kind", "source", "date"] });
  }

  async function loadMore() {
    if (!state?.results || pageRequest.current || typing || invalidRange) return;
    const controller = new AbortController();
    pageRequest.current = controller;
    setMore({ key: searchKey, loading: true });
    try {
      const next = await loadLibrary(search, state.nextOffset, controller.signal);
      if (controller.signal.aborted) return;
      setLoaded(previous => {
        if (previous?.key !== searchKey || !previous.results) return previous;
        const known = new Set(previous.results.items.map(item => item.id));
        return {
          ...previous,
          nextOffset: state.nextOffset + next.items.length,
          results: { ...next, items: [...previous.results.items, ...next.items.filter(item => !known.has(item.id))] },
        };
      });
      setMore(undefined);
    } catch {
      if (!controller.signal.aborted) setMore({ key: searchKey, failed: true });
    } finally {
      if (pageRequest.current === controller) pageRequest.current = null;
    }
  }

  async function toggleFavorite(item: LibraryMaterial) {
    if (Object.hasOwn(favoriteChanges, item.id)) return;
    setFavoriteError("");
    setFavoriteChanges(previous => ({ ...previous, [item.id]: !item.favorite }));
    try {
      const { favorite } = await api<{ favorite: boolean }>("/library/materials/favorite", { id: item.id, favorite: !item.favorite });
      setLoaded(previous => {
        const current = previous?.results;
        if (!previous || !current?.items.some(entry => entry.id === item.id)) return previous;
        if (previous.scope === "favorites" && !favorite) {
          return {
            ...previous,
            nextOffset: Math.max(0, previous.nextOffset - 1),
            results: { ...current, total: Math.max(0, current.total - 1), items: current.items.filter(entry => entry.id !== item.id) },
          };
        }
        return {
          ...previous, results: { ...current, items: current.items.map(entry => entry.id === item.id ? { ...entry, favorite } : entry) },
        };
      });
    } catch {
      setFavoriteError(`未能更新「${item.title}」的收藏。请重试。`);
    } finally {
      setFavoriteChanges(previous => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
    }
  }

  function clearInferredFacet(facet: InferredFacet) {
    dismissFacet(facet);
    controls.current?.querySelector<HTMLElement>(`[data-testid="${inferredControls[facet]}"]`)?.focus();
  }

  return <section className="material-library" data-testid="artifact-library" aria-label="资料库">
    <div className="material-library-controls" ref={controls}>
      <div className="material-library-scopes" role="group" aria-label="资料库范围">
        {Object.entries(libraryScopes).map(([value, label]) => <button type="button" key={value} aria-pressed={activeScope === value}
          data-testid={`library-scope-${value}`} onClick={() => { dismissFacet("scope"); setScope(value as LibraryScope); }}>
          {label}
        </button>)}
      </div>
      <div className="material-library-filters" role="group" aria-label="资料筛选">
        <LibrarySelect icon={<Shapes size={14} />} label="类型" active={Boolean(activeKind)} testId="library-kind-filter"
          value={activeKind} onChange={value => { dismissFacet("kind"); setKind(value as LibraryKind | ""); }}>
          <option value="">类型</option>
          {Object.entries(libraryKinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </LibrarySelect>
        <LibrarySelect icon={<MessageCircle size={14} />} label="来源会话" active={Boolean(activeThreadId)} testId="library-source-filter"
          value={activeThreadId} onChange={value => { dismissFacet("source"); setThreadId(value); }}>
          <option value="">来源</option>
          {threads.map(thread => <option key={thread.id} value={thread.id}>{thread.title}</option>)}
        </LibrarySelect>
        <LibrarySelect icon={<CalendarDays size={14} />} label="时间范围" active={Boolean(activeDate)} testId="library-date-filter"
          value={activeDate} onChange={value => { dismissFacet("date"); setDate(value as LibraryDateFilter); }}>
          <option value="">时间</option>
          {Object.entries(libraryDates).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          <option value="custom">自定义时间</option>
        </LibrarySelect>
      </div>
      {activeDate === "custom" && <div className="material-library-date-range">
        <label>开始<input type="date" data-testid="library-date-start" value={start} max={end || undefined} onChange={event => setStart(event.target.value)} /></label>
        <label>结束<input type="date" data-testid="library-date-end" value={end} min={start || undefined} onChange={event => setEnd(event.target.value)} /></label>
        {invalidRange && <small role="alert">开始日期要早于或等于结束日期。</small>}
      </div>}
      {interpreted && !typing && <div className="material-interpretation" data-testid="library-interpretation">
        <div className="material-interpretation-heading">
          <span>{effectiveEdits?.literal ? "正在按原句搜索" : "已解析搜索条件"}</span>
          <button type="button" data-testid="library-use-literal"
            onClick={() => setEdits({ ...effectiveEdits, query: settledQuery, literal: !effectiveEdits?.literal })}>
            {effectiveEdits?.literal ? "使用解析" : "按原句搜索"}
          </button>
        </div>
        {!effectiveEdits?.literal && <div className="material-interpretation-chips">
          {keywords && <span className="material-keywords" title={keywords}>关键词「{keywords}」</span>}
          {inferredScope && <InferredChip facet="scope" label={libraryScopes[inferredScope]} onRemove={() => { clearInferredFacet("scope"); setScope("all"); }} />}
          {inferredKind && <InferredChip facet="kind" label={libraryKinds[inferredKind]} onRemove={() => { clearInferredFacet("kind"); setKind(""); }} />}
          {inferredThread && <InferredChip facet="source" label={inferredThread.title} onRemove={() => { clearInferredFacet("source"); setThreadId(""); }} />}
          {inferredDate && <InferredChip facet="date" label={libraryDates[inferredDate]} onRemove={() => { clearInferredFacet("date"); setDate(""); }} />}
        </div>}
      </div>}
    </div>
    <div className="material-library-body" aria-busy={Boolean(pending)} data-testid="library-results">
      {favoriteError && <p role="alert" className="material-library-error">{favoriteError}</p>}
      {!typing && state?.error && <p role="alert" className="material-library-error" data-testid="library-error">
        {state.error} <button type="button" data-testid="library-retry" onClick={() => setAttempt(value => value + 1)}>重试</button>
      </p>}
      {(typing || (pending && !items.length)) && <div role="status" className="material-library-state" data-testid="library-loading">
        <Loader2 className="material-library-spinner" size={18} aria-hidden />{rawQuery ? "正在搜索资料…" : "正在读取资料…"}
      </div>}
      {!typing && !invalidRange && results && <>
        {(items.length > 0 || results.hasMore) && <>
          <div className="material-library-count" aria-live="polite">
            <span data-testid="library-result-count">{results.total} 项资料</span>
            <span>最新在前</span>
          </div>
          {groups.map(group => <section key={group.label} className="material-library-group" aria-label={group.label}>
            <h2>{group.label}</h2>
            <ul>{group.items.map(item => <MaterialRow key={item.id} item={item} favorite={favoriteChanges[item.id] ?? item.favorite} highlight={highlight} selected={selected === (item.artifactId ?? item.id) || selected === item.id}
              onOpen={onOpen} onFavorite={toggleFavorite} saving={Object.hasOwn(favoriteChanges, item.id)} disabled={Boolean(pending || activeMore?.loading)} />)}</ul>
          </section>)}
          {results.hasMore && <div className="material-library-more">
            {activeMore?.failed && <small role="alert">暂时无法加载更多资料。</small>}
            <button type="button" data-testid="library-load-more" disabled={activeMore?.loading || pending || Object.keys(favoriteChanges).length > 0} onClick={() => void loadMore()}>
              {activeMore?.loading ? "正在加载…" : activeMore?.failed ? "重试加载更多" : "加载更多"}
            </button>
          </div>}
        </>}
        {!pending && !items.length && !results.hasMore && <div className="material-library-state" data-testid="library-empty">
          {activeScope === "favorites" && !rawQuery && !activeKind && !activeThreadId && !activeDate ? <Star size={23} aria-hidden /> : filtered ? <Search size={23} aria-hidden /> : <FolderOpen size={23} aria-hidden />}
          <strong>{rawQuery ? "没有找到匹配的资料" : activeKind || activeThreadId || activeDate ? "这些条件下没有资料" : activeScope === "favorites" ? "还没有收藏" : activeScope === "works" ? "还没有作品" : "还没有资料"}</strong>
          <small>{rawQuery ? "换个关键词，或调整筛选条件。" : activeKind || activeThreadId || activeDate ? "清除筛选可以查看更多资料。" : activeScope === "favorites" ? "点按资料旁的星标，下次就能在这里找到。" : activeScope === "works" ? "群聊里生成的共创作品会保存在这里。" : "聊天里的附件和共创作品会自动出现在这里。"}</small>
          <div>
            {rawQuery && <button type="button" data-testid="library-clear-search" onClick={onClearSearch}>清除搜索</button>}
            {hasFilters && <button type="button" data-testid="library-clear-filters" onClick={clearFilters}>
              {activeKind || activeThreadId || activeDate ? "清除筛选" : "查看全部资料"}
            </button>}
            {!rawQuery && !activeKind && !activeThreadId && !activeDate && activeScope !== "favorites" &&
              <button type="button" data-testid="library-start-group" onClick={onCreate}>发起共创群聊</button>}
          </div>
        </div>}
      </>}
    </div>
  </section>;
}

function LibrarySelect({ icon, label, active, value, testId, onChange, children }: {
  icon: ReactNode; label: string; active: boolean; value: string; testId: string; onChange: (value: string) => void; children: ReactNode;
}) {
  return <label className="material-filter" data-active={active}>
    {icon}
    <select aria-label={label} value={value} data-testid={testId} onChange={event => onChange(event.target.value)}>{children}</select>
    <ChevronDown size={12} aria-hidden="true" />
  </label>;
}

function InferredChip({ facet, label, onRemove }: { facet: InferredFacet; label: string; onRemove: () => void }) {
  return <button type="button" className="material-interpretation-chip" data-testid={`library-inferred-${facet}`}
    aria-label={`移除筛选「${label}」`} title={label} onClick={onRemove}>
    <span>{label}</span><X size={12} aria-hidden />
  </button>;
}

function groupMaterials(items: LibraryMaterial[]) {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const groups = new Map<string, LibraryMaterial[]>();
  for (const item of items) {
    const date = new Date(item.createdAt);
    const day = date.toDateString();
    const label = day === today.toDateString() ? "今天" : day === yesterday.toDateString() ? "昨天"
      : Number.isNaN(date.valueOf()) ? "日期未知" : monthDate.format(date);
    const group = groups.get(label);
    if (group) group.push(item);
    else groups.set(label, [item]);
  }
  return [...groups].map(([label, group]) => ({ label, items: group }));
}

function materialSize(bytes?: number) {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function libraryHighlight(query: string) {
  const terms = [...new Set(query.match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(0, 12)
    .sort((left, right) => right.length - left.length);
  return terms.length ? new RegExp(`(${terms.join("|")})`, "iu") : undefined;
}

function highlightText(value: string, pattern?: RegExp) {
  return pattern ? value.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part) : value;
}

function MaterialRow({ item, favorite, highlight, selected, saving, disabled, onOpen, onFavorite }: {
  item: LibraryMaterial; favorite: boolean; highlight?: RegExp; selected: boolean; saving?: boolean; disabled?: boolean; onOpen: (item: LibraryMaterial) => void; onFavorite: (item: LibraryMaterial) => Promise<void>;
}) {
  const Icon = kindIcon[item.kind] ?? File;
  const isWork = item.type === "artifact";
  const type = item.type === "report" ? "报告" : item.kind === "file" ? "文件" : libraryKinds[item.kind];
  const size = materialSize(item.size);
  const date = new Date(item.createdAt);
  const validDate = !Number.isNaN(date.valueOf());
  const source = item.source?.threadTitle;
  const author = item.author?.trim();
  const separateAuthor = author?.toLocaleLowerCase() !== source?.trim().toLocaleLowerCase() ? author : undefined;
  return <li className="material-row" data-selected={selected}>
    <button type="button" className="material-row-open" onClick={() => onOpen(item)} aria-current={selected ? "true" : undefined}
      data-testid={isWork ? `library-artifact-${item.artifactId ?? item.id}` : `library-material-${item.id}`}>
      <span className="material-row-symbol" data-kind={item.kind}><Icon size={17} strokeWidth={1.7} aria-hidden /></span>
      <span className="material-row-copy">
        <strong title={item.title}>{highlightText(item.title, highlight)}</strong>
        <span className="material-row-meta">
          {source && <span title={source} className="material-row-source" data-testid={`library-material-source-${item.id}`}><MessageCircle size={12} aria-hidden /><span>{source}</span></span>}
          {separateAuthor && <span title={separateAuthor} className="material-row-author">{separateAuthor}</span>}
          {validDate && <time dateTime={item.createdAt} title={fullDate.format(date)} data-testid={`library-material-date-${item.id}`}>{shortDate.format(date)}</time>}
        </span>
        {item.snippet && <span className="material-row-snippet">{highlightText(item.snippet, highlight)}</span>}
        <span className="material-row-meta">
          {isWork && <span className="material-row-work">作品</span>}
          {(!isWork || item.kind === "website") && <span>{type}</span>}
          {!isWork && item.promotedArtifactId && <span title="已存为作品">原文件</span>}
          {size && <span>{size}</span>}
          {item.archived && <span className="material-row-source"><Archive size={11} aria-hidden />已归档</span>}
        </span>
      </span>
    </button>
    <button type="button" className="material-row-favorite" aria-pressed={favorite} aria-busy={saving} aria-disabled={saving || disabled}
      aria-label={`${favorite ? "取消收藏" : "收藏"}「${item.title}」`} title={favorite ? "取消收藏" : "收藏"}
      data-testid={`library-favorite-${item.id}`} onClick={() => { if (!saving && !disabled) void onFavorite(item); }}>
      <Star size={16} strokeWidth={1.8} fill={favorite ? "currentColor" : "none"} aria-hidden />
    </button>
  </li>;
}

export function LibraryWelcome({ hasArtifacts, onCreate, toolbar }: { hasArtifacts: boolean; onCreate: () => void; toolbar?: ReactNode }) {
  return <div className="im-welcome material-library-welcome" data-testid="library-welcome">
    <div className="im-welcome-toolbar">{toolbar}</div>
    <div className="im-welcome-symbol"><FolderOpen size={33} strokeWidth={1.5} aria-hidden /></div>
    <h2>{hasArtifacts ? "打开一项资料" : "聊天资料和共创作品"}</h2>
    <p>{hasArtifacts ? "从列表选择资料，查看内容或回到来源会话。" : "聊天里的附件和共创作品会自动收录。在这里搜索、收藏，或回到原对话。"}</p>
    {!hasArtifacts && <button type="button" className="im-primary" data-testid="library-welcome-start" onClick={onCreate}><Users size={17} aria-hidden />发起共创群聊</button>}
  </div>;
}
