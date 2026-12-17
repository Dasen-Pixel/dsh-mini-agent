import { config, type SearchBackend } from '../config';
import { http } from '../utils';
import { a2aEnabled, a2aFetch, a2aFetchBlocked, a2aSearch } from './a2a';
import { firecrawlSearch } from './firecrawl';

/** Search 接口返回的单条搜索结果（字段与官方文档一致） */
export interface SearchResult {
  rerank_score: number;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string;
  site_name: string | null;
  site_icon: string | null;
  date: string | null;
  authority: number;
}

/** Search 接口请求参数（按官方 snake_case 字段命名） */
export interface SearchRequest {
  /** 搜索词，1～128 个 Unicode 字符 */
  query: string;
  /** 返回条数，1～50，默认 10 */
  count?: number;
  /** 触发搜索的用户原始问题，有助于理解搜索意图 */
  ori_question?: string;
  /** 用于优先返回本地化搜索结果的 IP 地址 */
  localization?: string;
  /** 是否在 content 中返回网页正文，默认 false */
  need_content?: boolean;
}

/** Fetch 接口的返回结果 */
export interface FetchedPage {
  title: string;
  content: string;
}

/** 搜索上游较慢，给较宽松的超时 */
const SEARCH_TIMEOUT = 20_000;
/** 抓取单页给较短超时：反爬站点会长时间挂起，没必要等 30 秒 */
const FETCH_TIMEOUT = 6_000;
/** 自行抓原始 HTML 提取图片时的超时 */
const HTML_TIMEOUT = 10_000;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** 图片噪声过滤：图标、头像、二维码、背景占位等 */
const IMAGE_NOISE =
  /(logo|icon|avatar|favicon|sprite|placeholder|blank|spacer|pixel|qrcode|qr_code|qr\.|emoji|badge|button|loading|default\.(png|gif)|1x1|\.svg)(\b|$|\/|\?)/i;

async function deepseekPost<T>(path: string, body: unknown, timeout: number): Promise<T> {
  const { apiKey, baseUrl } = config.deepseek;
  if (!apiKey) {
    throw new Error('缺少环境变量 DEEPSEEK_API_KEY，请先在 .env 中配置');
  }
  return http.post<T>(`${baseUrl}${path}`, body, {
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout,
  });
}

/**
 * 常见失效链接的备用地址：
 * - GitHub 网页地址（blob）→ raw 直链，搜索常返回 github.com 页面，正文抓取会 404
 * - http → https
 */
export function alternativeUrl(url: string): string | null {
  const gh = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i.exec(url);
  if (gh) {
    return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}`;
  }
  if (url.startsWith('http://')) {
    return 'https://' + url.slice('http://'.length);
  }
  return null;
}

/** 把原始图片地址规范成 https 绝对地址并去噪去重 */
function normalizeImages(raw: string[], pageUrl: string, limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (!item || /^data:/i.test(item)) continue;
    let candidate = item.trim();
    if (candidate.startsWith('//')) {
      candidate = 'https:' + candidate;
    }
    let abs: string;
    try {
      abs = new URL(candidate, pageUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(abs)) continue;
    if (IMAGE_NOISE.test(abs)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 从网页正文（Markdown / HTML 混排）里提取图片直链。
 * 相对路径按页面地址补全，过滤图标、头像、二维码等噪声。
 */
export function extractImages(markdown: string, pageUrl: string, limit = 8): string[] {
  const raw: string[] = [];
  let m: RegExpExecArray | null;

  // Markdown 图片：![alt](url "title")
  const mdRe = /!\[[^\]]*\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/g;
  while ((m = mdRe.exec(markdown)) !== null) raw.push(m[1]);

  // HTML 图片：<img src="...">
  const htmlRe = /<img[^>]+src\s*=\s*["']([^"']+)["']/gi;
  while ((m = htmlRe.exec(markdown)) !== null) raw.push(m[1]);

  return normalizeImages(raw, pageUrl, limit);
}

/** 从原始 HTML 里提取图片：优先 og:image / twitter:image，再取正文 img */
export function extractImagesFromHtml(html: string, pageUrl: string, limit = 8): string[] {
  const raw: string[] = [];
  let m: RegExpExecArray | null;

  const metaRe =
    /<meta[^>]+(?:property|name)=["'](?:og:image(?::url)?|twitter:image)["'][^>]*content=["']([^"']+)["']/gi;
  while ((m = metaRe.exec(html)) !== null) raw.push(m[1]);

  const imgRe = /<img[^>]+(?:src|data-src|data-original)\s*=\s*["']([^"']+)["']/gi;
  while ((m = imgRe.exec(html)) !== null) raw.push(m[1]);

  return normalizeImages(raw, pageUrl, limit);
}

/**
 * 直接抓网页原始 HTML 并提取图片直链。
 * 用于 DeepSeek fetch 返回的 Markdown 已被净化（不含图片链接）的场景。
 */
export async function fetchHtmlImages(pageUrl: string, limit = 8): Promise<string[]> {
  const html = await http.get<string>(pageUrl, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml' },
    timeout: HTML_TIMEOUT,
  });
  return extractImagesFromHtml(String(html), pageUrl, limit);
}

/**
 * DeepSeek 官方「网页搜索与抓取」接口封装。
 * 文档：https://api-docs.deepseek.com/zh-cn/guides/search/
 * 计费：¥5 / 千次成功请求；Search 限速 100 QPS，Fetch 限速 25 QPS。
 */
export const deepseekSearch = {
  /** 按关键词搜索网页，返回结构化结果 */
  async search(params: SearchRequest): Promise<SearchResult[]> {
    const res = await deepseekPost<{ results?: SearchResult[] }>(
      '/v1/tools/search',
      params,
      SEARCH_TIMEOUT,
    );
    return res.results ?? [];
  },

  /** 抓取单个网页，返回 Markdown 正文；失败时自动尝试备用地址 */
  async fetchPage(url: string): Promise<FetchedPage> {
    try {
      return await deepseekPost<FetchedPage>('/v1/tools/fetch', { url }, FETCH_TIMEOUT);
    } catch (err) {
      const alt = alternativeUrl(url);
      if (!alt || alt === url) throw err;
      return await deepseekPost<FetchedPage>('/v1/tools/fetch', { url: alt }, FETCH_TIMEOUT);
    }
  },
};

/* ------------------------------------------------------------------ *
 * 多 search backend 融合
 *
 * 目标：同时问多家上游，只把「更好的那几条」喂给模型。
 * 关键点是**不增加 token** —— 合并后总条数封顶在调用方要的条数，
 * 而命中率靠「多路召回 + 倒数排名融合（RRF）」提升。
 * ------------------------------------------------------------------ */

/** 合并后的搜索结果 */
export interface FusedSearch {
  /** 融合、去重、排序后的结果，条数不超过请求的 count */
  results: SearchResult[];
  /** 各上游原始返回条数之和 */
  rawCount: number;
  /** 实际成功的上游名 */
  providers: string[];
  /** 失败的上游与原因，供日志排查 */
  errors: string[];
}

/** 同一篇文章在不同上游可能带不同锚点/跟踪参数，归一化后才能判重 */
function urlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|spm|from|share|ref|referer|source)/i.test(key)) u.searchParams.delete(key);
    }
    const host = u.host.replace(/^www\./i, '').toLowerCase();
    const path = u.pathname.replace(/\/+$/, '');
    const query = u.searchParams.toString();
    return host + path + (query ? '?' + query : '');
  } catch {
    return url;
  }
}

/** 倒数排名融合的平滑常数，取检索领域常用的 60 */
const RRF_K = 60;

/** 权威来源域名（官方机构、百科、标准组织），命中则加权 */
const AUTHORITY_PATTERNS: RegExp[] = [
  /(^|\.)gov(\.|$)/i,
  /(^|\.)edu(\.|$)/i,
  /(^|\.)edu\.cn$/i,
  /(^|\.)gov\.cn$/i,
  /(^|\.)org$/i,
  /(^|\.)wikipedia\.org$/i,
  /(^|\.)bipm\.org$/i,
  /(^|\.)unesco\.org$/i,
  /(^|\.)who\.int$/i,
  /(^|\.)iso\.org$/i,
  /(^|\.)ietf\.org$/i,
  /(^|\.)rfc-editor\.org$/i,
  /baike\.baidu\.com/i,
  /zhihu\.com$/i,
  /(^|\.)hkexnews\.hk$/i,
  /(^|\.)sec\.gov$/i,
];

/** 内容农场 / 聚合站：信息常为二手转载，降权 */
const LOW_QUALITY_PATTERNS: RegExp[] = [
  /(^|\.)sohu\.com$/i,
  /(^|\.)163\.com$/i,
  /(^|\.)qq\.com$/i,
  /(^|\.)toutiao\.com$/i,
  /(^|\.)baijiahao\.baidu\.com$/i,
  /(^|\.)zhuanlan\.zhihu\.com$/i,
  /(^|\.)csdn\.net$/i,
  /(^|\.)jianshu\.com$/i,
];

/**
 * 来源权重（通用规则，不看题目内容）：
 * 官方/百科/标准组织 ×1.25，内容农场 ×0.75，其余 1。
 */
function sourceWeight(url: string): number {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 1;
  }
  if (AUTHORITY_PATTERNS.some((re) => re.test(host))) return 1.25;
  if (LOW_QUALITY_PATTERNS.some((re) => re.test(host))) return 0.75;
  return 1;
}

type BackendRun = { name: string; list: SearchResult[] };

/**
 * 并发多后端时的总等待上限（毫秒）。
 * 之前用 Promise.allSettled 等所有上游：最慢的一家（实测 firecrawl p90 13s、max 18s）
 * 会把整次检索拖过工具超时（9s），结果所有上游（哪怕 0.4s 就返回的 deepseek）一起被扔掉。
 * 现在到点就只用已返回的那几家。
 */
function searchDeadlineMs(): number {
  const v = Number(process.env.SEARCH_DEADLINE_MS);
  return Number.isFinite(v) && v > 0 ? v : 3_600;
}

async function runBackend(
  backend: SearchBackend,
  query: string,
  count: number,
  question: string,
): Promise<BackendRun> {
  if (backend === 'agent2api') {
    if (!a2aEnabled()) throw new Error('未配置 A2A_API_KEY');
    return { name: 'agent2api', list: await a2aSearch([query], count) };
  }
  if (backend === 'firecrawl') {
    return { name: 'firecrawl', list: await firecrawlSearch(query, count) };
  }
  return {
    name: 'deepseek',
    list: await deepseekSearch.search({ query, count, ori_question: question }),
  };
}

/**
 * 多后端搜索：并发召回 → 判重合并 → RRF 排序 → 截断到 count 条。
 * 任一路上游失败只记日志，不影响另一路出结果（融合不能变成单点）。
 */
export async function searchAcross(
  query: string,
  count: number,
  question = query,
): Promise<FusedSearch> {
  // Firecrawl 是否参与检索由 SEARCH_BACKENDS 决定；它同时也是登录墙/反爬页的抓取兜底
  const backends = config.search.backends;
  const runs: BackendRun[] = [];
  const errors: string[] = [];

  if (config.search.mode === 'fallback') {
    for (const backend of backends) {
      try {
        const run = await runBackend(backend, query, count, question);
        if (run.list.length > 0) {
          runs.push(run);
          break;
        }
      } catch (err) {
        errors.push(`${backend}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    const limitMs = searchDeadlineMs();
    const slots: Array<PromiseSettledResult<BackendRun> | null> = backends.map(() => null);
    await new Promise<void>((resolve) => {
      let pending = backends.length;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, limitMs);
      backends.forEach((backend, index) => {
        runBackend(backend, query, count, question)
          .then(
            (value) => {
              slots[index] = { status: 'fulfilled', value };
            },
            (reason) => {
              slots[index] = { status: 'rejected', reason };
            },
          )
          .finally(() => {
            pending -= 1;
            if (pending === 0) finish();
          });
      });
    });
    slots.forEach((item, index) => {
      if (item === null) {
        // 到点还没回来：跳过这一家，不拖累其它上游已经拿到的结果
        errors.push(`${backends[index]}: 超过 ${limitMs}ms 未返回，已跳过`);
      } else if (item.status === 'fulfilled') {
        runs.push(item.value);
      } else {
        const reason = item.reason;
        errors.push(
          `${backends[index]}: ${reason instanceof Error ? reason.message : String(reason)}`,
        );
      }
    });
  }

  const rawCount = runs.reduce((sum, run) => sum + run.list.length, 0);

  // 所有上游都空：用原始问题再走一遍（规划词偶尔过窄）
  if (rawCount === 0 && query.trim() !== question.trim()) {
    const retry = await searchAcross(question.slice(0, 60), count, question).catch(() => null);
    if (retry && retry.results.length > 0) return retry;
  }

  const merged = new Map<string, { item: SearchResult; score: number }>();
  for (const run of runs) {
    run.list.forEach((item, rank) => {
      const key = urlKey(item.url);
      const gain = 1 / (RRF_K + rank + 1);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { item, score: gain });
        return;
      }
      existing.score += gain;
      // 同一链接出现多次时保留信息量更大的那条（正文 > 摘要）
      const richer =
        (item.content?.length ?? 0) + (item.snippet?.length ?? 0) >
        (existing.item.content?.length ?? 0) + (existing.item.snippet?.length ?? 0);
      if (richer) existing.item = item;
    });
  }

  const results = [...merged.values()]
    // 来源可信度作为通用加权：官方/权威域名同分时优先，自媒体与聚合站降权。
    // 这是纯域名规则，和具体题目无关。
    .sort((a, b) => b.score * sourceWeight(b.item.url) - a.score * sourceWeight(a.item.url))
    .slice(0, count)
    .map(({ item, score }) => ({ ...item, rerank_score: Number(score.toFixed(4)) }));

  return {
    results,
    rawCount,
    providers: runs.map((run) => run.name),
    errors,
  };
}

/**
 * 多后端抓取：按配置顺序依次尝试 Agent2API / DeepSeek，
 * 都失败时抛错，由调用方决定是否再用 Cookie 自建抓取兜底。
 */
export async function fetchPageAcross(url: string): Promise<FetchedPage & { via: string }> {
  const errors: string[] = [];
  const tried = new Set<SearchBackend>();

  for (const backend of config.search.backends) {
    if (tried.has(backend)) continue;
    tried.add(backend);
    try {
      if (backend === 'agent2api') {
        // agent2api 侧抓取若已熔断（上游只有账号型搜索来源），直接跳过，省掉一次必败的等待
        if (!a2aEnabled() || a2aFetchBlocked() !== null) continue;
        const page = await a2aFetch(url);
        return { ...page, via: 'agent2api' };
      }
      // Firecrawl 抓取由 runFetch 的最后一道专门兜底负责（有每题额度控制），
      // 这里不再顺手再跑一遍 DeepSeek fetch —— 之前 firecrawl 这个 backend 也会落到
      // deepseekSearch.fetchPage，同一请求白等两次 6s 超时，把后面的兜底时间全吃光了。
      if (backend === 'firecrawl') continue;
      const page = await deepseekSearch.fetchPage(url);
      return { ...page, via: 'deepseek' };
    } catch (err) {
      errors.push(`${backend}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 配置里没带 deepseek 时，至少直连试一次它的 fetch，别直接放弃
  if (!tried.has('deepseek')) {
    try {
      const page = await deepseekSearch.fetchPage(url);
      return { ...page, via: 'deepseek' };
    } catch (err) {
      errors.push(`deepseek: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(errors.join('；') || '没有可用的抓取通道');
}

