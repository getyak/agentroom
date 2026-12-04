export type DirectorySkill = { label: string; keywords: readonly string[] };
export type DirectoryAgent = {
  id: string;
  name: string;
  url: string;
  skills: readonly DirectorySkill[];
  payment?: boolean;
};
type DiscoveryInput =
  | { kind: "search" }
  | { kind: "invalid" }
  | { kind: "url"; url: string }
  | { kind: "device"; url: string; token: string };

const skill = (label: string, ...keywords: string[]): DirectorySkill => ({ label, keywords });
const image = skill("图像生成", "生图", "生成图片", "绘图", "image generation", "generate image");
const web = skill("网页研究", "网页搜索", "搜网页", "web research", "web search");
const speech = skill("语音处理", "语音合成", "speech", "voice", "tts");

export const publicDirectory: readonly DirectoryAgent[] = [
  { id: "hubvibe", name: "HubVibe", url: "https://hubvibe-io.com/.well-known/agent-card.json",
    skills: [image, web, speech, skill("网页性能检查", "page performance", "seo")] },
  { id: "glyphcall", name: "Glyphcall", url: "https://agent-data-tools.revmesh2074.workers.dev/.well-known/agent-card.json",
    payment: true, skills: [image, skill("翻译", "translation"), speech, skill("文本嵌入", "embeddings")] },
  { id: "alterlab", name: "AlterLab", url: "https://mcp.alterlab.io/.well-known/agent-card.json",
    skills: [web, skill("提取网页", "extract", "scrape"), skill("网页截图", "截图", "screenshot")] },
  { id: "agentsupply", name: "AgentSupply", url: "https://agentsupply.dev/.well-known/agent-card.json",
    skills: [skill("查找真人服务", "find human service"), skill("人工协助", "request a service")] },
  { id: "yufu", name: "御府和田玉", url: "https://www.163yu.com/.well-known/agent-card.json",
    skills: [skill("查询在售作品", "和田玉", "查在售作品"), skill("商品问答", "和田玉知识问答")] },
  { id: "vuelo", name: "Vuelo", url: "https://mcp.getvuelo.com/.well-known/agent-card.json",
    skills: [skill("航班查询", "航班", "机票", "search flights"), skill("行程预订", "find and book a trip"), skill("酒店查询", "search hotels")] },
  { id: "bittuitive", name: "BitTuitive", url: "https://api.bittuitive.ai/.well-known/agent-card.json",
    payment: true, skills: [skill("查数据 API", "verified data api", "bitcoin"), web] },
  { id: "sirenic", name: "Sirenic", url: "https://api.sirenic.eu/.well-known/agent-card.json",
    skills: [skill("法国企业查询", "法国企业", "siren", "entreprise", "recherche")] },
];

function normalize(value: string) { return value.trim().normalize("NFKC").toLocaleLowerCase(); }

function matchValue(query: string, value: string) {
  const target = normalize(value);
  if (!target) return 0;
  if (query === target) return 4;
  if (query.length > 1 && target.includes(query)) return 3;
  if (target.length < 2 || !query.includes(target)) return 0;
  if (/[^\x00-\x7f]/u.test(target)) return 2;
  return query.split(/[^\p{L}\p{N}]+/u).includes(target) || (target.includes(" ") && ` ${query} `.includes(` ${target} `)) ? 2 : 0;
}

export function directoryMatches(value: string, directory: readonly DirectoryAgent[] = publicDirectory) {
  const query = normalize(value);
  return directory.map(entry => {
    const skills = entry.skills.map(item => ({
      item, score: query ? Math.max(...[item.label, ...item.keywords].map(keyword => matchValue(query, keyword))) : 0,
    })).sort((a, b) => b.score - a.score);
    const score = query ? Math.max(matchValue(query, entry.name) * 2, matchValue(query, new URL(entry.url).hostname), skills[0]?.score || 0) : 1;
    return { entry, score, skills: skills.slice(0, 3).map(({ item }) => item.label) };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score);
}

function safeURL(value: string, device = false) {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    if (!device && url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
    return url.href;
  } catch { return; }
}

export function containsConnectionSecret(value: string) {
  const text = value.trim();
  return text.startsWith("{") || /^[a-z][a-z\d+.-]*:\/\/[^/?#\s]+@/iu.test(text) ||
    /^(?:[a-z][a-z\d+.-]*:\/\/|[a-z\d.-]+\.[a-z]{2,}(?:[:/]|[?#]))\S*[?#]/iu.test(text);
}

export function parseDiscoveryInput(value: string): DiscoveryInput {
  const trimmed = value.trim();
  if (trimmed.length > 2048) return { kind: "invalid" };
  if (trimmed.startsWith("{")) {
    try {
      const payload = JSON.parse(trimmed);
      if (typeof payload?.url !== "string" || payload.url.length > 300 || typeof payload?.token !== "string" ||
          !payload.token || payload.token.length > 512 || /\s/u.test(payload.token)) return { kind: "invalid" };
      const url = safeURL(payload.url, true);
      return url ? { kind: "device", url, token: payload.token } : { kind: "invalid" };
    } catch { return { kind: "invalid" }; }
  }
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed);
  const bareHost = /^(?:[a-z\d-]+\.)+[a-z]{2,}(?::\d+)?(?:[/:?#]\S*)?$/iu.test(trimmed);
  if (!hasScheme && !bareHost) return { kind: "search" };
  const url = safeURL(hasScheme ? trimmed : "https://" + trimmed);
  return url ? { kind: "url", url } : { kind: "invalid" };
}
