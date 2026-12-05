export type LibraryScope = "all" | "favorites" | "works";
export type LibraryKind = "document" | "image" | "audio" | "file" | "website";
export type LibraryThread = { id: string; title: string };
export type LibraryMaterial = {
  id: string;
  type: "file" | "artifact" | "report";
  kind: LibraryKind;
  title: string;
  createdAt: string;
  updatedAt?: string;
  favorite: boolean;
  mimeType?: string;
  size?: number;
  snippet?: string;
  author?: string;
  source?: { threadId: string; messageId: string; threadTitle: string };
  artifactId?: string;
  revisionId?: string;
  archived?: boolean;
  canPromote?: boolean;
  promotedArtifactId?: string;
};

export const libraryScopes: Record<LibraryScope, string> = { all: "全部", favorites: "收藏", works: "作品" };
export const libraryKinds: Record<LibraryKind, string> = {
  document: "文档", image: "图片", audio: "音频", file: "其他文件", website: "网页",
};
export const libraryDates = {
  today: "今天", yesterday: "昨天", thisWeek: "本周", lastWeek: "上周",
  last7: "最近 7 天", thisMonth: "本月", lastMonth: "上个月", last30: "最近 30 天",
};

export type LibraryDatePreset = keyof typeof libraryDates;
export type LibraryDateFilter = LibraryDatePreset | "custom" | "";
export type LibrarySearch = {
  query?: string;
  scope: LibraryScope;
  threadId?: string;
  kind?: LibraryKind;
  after?: string;
  before?: string;
};
export type LibraryResults = { items: LibraryMaterial[]; threads: LibraryThread[]; total: number; hasMore: boolean };
export type InferredFacet = "scope" | "kind" | "source" | "date";

const dateCues = [
  ["lastMonth", /上个?月(?:份)?|\blast month\b/iu],
  ["thisMonth", /本月|这个月|\bthis month\b/iu],
  ["lastWeek", /上(?:个)?(?:周|星期)|\blast week\b/iu],
  ["thisWeek", /本周|这(?:个)?(?:周|星期)|\bthis week\b/iu],
  ["last7", /(?:最近|近|过去)\s*(?:7|七)\s*天|\b(?:last|past)\s+(?:7|seven)\s+days\b/iu],
  ["last30", /(?:最近|近|过去)\s*(?:30|三十)\s*天|\b(?:last|past)\s+(?:30|thirty)\s+days\b/iu],
  ["today", /今天|今日|\btoday\b/iu],
  ["yesterday", /昨天|昨日|\byesterday\b/iu],
] as const satisfies readonly [LibraryDatePreset, RegExp][];

const scopeCues = [
  ["favorites", /(?:我(?:已)?收藏(?:了|过)?的|(?:收藏了|收藏过|已收藏|标星过|已标星)(?:的)?)|^收藏$|\b(?:i (?:have )?saved|i (?:have )?starred|i['’]ve (?:saved|starred)|my favorites?|my saved|my starred|favorited|saved items|starred)\b/iu],
  ["works", /(?:共创|创建|生成)的作品|共创作品|^作品$|\b(?:co-created works?|my works?)\b/iu],
] as const satisfies readonly [Exclude<LibraryScope, "all">, RegExp][];

const kindCues = [
  ["image", /图片|照片|截图|\b(?:images?|photos?|screenshots?)\b/iu],
  ["audio", /音频|语音|录音|\b(?:audio|voice notes?|recordings?)\b/iu],
  ["website", /网页|网站|\b(?:websites?|web pages?)\b/iu],
  ["document", /文档|电子表格|表格|幻灯片|\b(?:documents?|docs?|spreadsheets?|slides?|presentations?)\b/iu],
  ["file", /其他文件|\bother files?\b/iu],
] as const satisfies readonly [LibraryKind, RegExp][];

const tableCue = /(?:预算|报销|进度|排期|时间|任务)表/iu;
const chineseFinder = /^(?:请(?:帮我)?|帮我)?(?:找(?:一下|一找|出|到)?|查找|查询|搜索|搜一下|给我看|看看)[\s：:]*/u;
const englishFinder = /^(?:please\s+)?(?:find|search(?:\s+for)?|show\s+me|look\s+for)\s+/iu;
const quotedPhrase = /"([^"\n]+)"|“([^”\n]+)”|「([^」\n]+)」/gu;
const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function inferLibraryQuery(raw: string, threads: LibraryThread[]) {
  const quotes = new Map<string, string>();
  let words = raw.trim().replace(quotedPhrase, (match, first?: string, second?: string, third?: string) => {
    const token = `\uE000${quotes.size}\uE001`;
    quotes.set(token, first ?? second ?? third ?? match);
    return token;
  });
  const quotedWords = () => words.replace(/\uE000\d+\uE001/gu, token => quotes.get(token) ?? token);
  const source = sourceCue(words, threads, quotes);
  if (source) words = words.replace(source.cue, " ");
  const hasFinder = chineseFinder.test(words) || englishFinder.test(words);

  const namedFile = !hasFinder && !source && /\.[a-z\d]{1,12}\s*$/iu.test(words);
  const date = namedFile ? undefined : dateCues.find(([, cue]) => cue.test(words));
  if (date) words = words.replace(date[1], " ");
  const scope = namedFile ? undefined : scopeCues.find(([, cue]) => cue.test(words));
  if (scope) words = words.replace(scope[1], " ");

  if (hasFinder || source || date || scope) {
    words = words.replace(chineseFinder, "").replace(englishFinder, "").trim()
      .replace(/^(?:我的|的|(?:the|any|about|on)\b)\s*/iu, "")
      .replace(/\s(?:from|about|on|in|the)\s*$/iu, "")
      .replace(/^[\s,，:：。？?、]+|[\s,，:：。？?、]+$/gu, "");
  }
  let kind: LibraryKind | undefined;
  for (const [candidate, cue] of kindCues) {
    const match = cue.exec(words);
    if (!match) continue;
    if (match[0] === words) {
      kind = candidate;
      words = "";
      break;
    }
    if (!hasFinder && !source && !date && !scope) continue;
    const before = words.slice(0, match.index);
    const after = words.slice(match.index + match[0].length);
    if ((before === "" && /^(?:\s+(?:about|on|of|for)\b|\s*关于)/iu.test(after)) || (after === "" && before.endsWith("的"))) {
      kind = candidate;
      words = before.replace(/的$/u, "") + after.replace(/^(?:\s+(?:about|on|of|for)\b|\s*关于)\s*/iu, "");
      break;
    }
  }
  if (!kind && (hasFinder || source || date || scope) && tableCue.test(words)) kind = "document";
  if ((hasFinder || source || date || scope) && /^(?:文件|files?)$/iu.test(words)) words = "";
  return {
    keywords: quotedWords().replace(/\s+/gu, " ").trim(),
    scope: scope?.[0],
    kind,
    thread: source?.thread,
    date: date?.[0],
  };
}

function sourceCue(words: string, threads: LibraryThread[], quotes: Map<string, string>) {
  if (!/里|中|内|来自|出自|\b(?:in|from)\b/iu.test(words)) return;
  const lowerWords = words.toLocaleLowerCase();
  const matches = threads.flatMap(thread => {
    const title = thread.title.trim();
    if (!title) return [];
    const quotedName = [...quotes].filter(([, value]) => value.localeCompare(title, undefined, { sensitivity: "accent" }) === 0)
      .map(([token]) => escaped(token));
    if (!quotedName.length && !lowerWords.includes(title.toLocaleLowerCase())) return [];
    const name = [escaped(title), ...quotedName].join("|");
    const cue = new RegExp(
      `(?:(?:在|来自|出自)\\s*)?(?:${name})\\s*(?:里面|里|中|内)(?:发的|发过的|发送的|分享的)?|(?:来自|出自)\\s*(?:${name})|\\b(?:in|from)\\s+(?:the\\s+)?#?(?:${name})(?=$|[\\s,.!?;:])`,
      "iu",
    );
    return cue.test(words) ? [{ thread, cue }] : [];
  }).sort((left, right) => right.thread.title.length - left.thread.title.length);
  const match = matches[0];
  if (match && !matches.slice(1).some(next => next.thread.title.length === match.thread.title.length)) return match;
}

function dayOffset(value: Date, days: number) {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate() + days);
}

export function libraryDateRange(filter: LibraryDateFilter, start = "", end = "", now = new Date()): Pick<LibrarySearch, "after" | "before"> {
  const today = dayOffset(now, 0);
  const tomorrow = dayOffset(today, 1);
  const monday = dayOffset(today, -((today.getDay() + 6) % 7));
  const month = new Date(today.getFullYear(), today.getMonth(), 1);
  const asLocalDay = (iso: string) => iso ? new Date(`${iso}T00:00:00`) : undefined;
  const range = (after: Date | undefined, before: Date | undefined) => ({
    after: after?.toISOString(),
    before: before?.toISOString(),
  });
  switch (filter) {
    case "today": return range(today, tomorrow);
    case "yesterday": return range(dayOffset(today, -1), today);
    case "last7": return range(dayOffset(today, -6), tomorrow);
    case "last30": return range(dayOffset(today, -29), tomorrow);
    case "thisWeek": return range(monday, dayOffset(monday, 7));
    case "lastWeek": return range(dayOffset(monday, -7), monday);
    case "thisMonth": return range(month, new Date(today.getFullYear(), today.getMonth() + 1, 1));
    case "lastMonth": return range(new Date(today.getFullYear(), today.getMonth() - 1, 1), month);
    case "custom": {
      const lastDay = asLocalDay(end);
      return range(asLocalDay(start), lastDay && dayOffset(lastDay, 1));
    }
    default: return {};
  }
}
