import { config } from '../config';
import { http } from '../utils';
import type { SearchResult, FetchedPage } from './search';

/**
 * Agent2API 聚合搜索后端。
 *
 * Agent2API 是本地/自建的统一网关，把「Tavily / Querit / Firecrawl / Ollama /
 * 以及 WorkBuddy、Kiro 这类带搜索能力的账号」聚合到同一套 HTTP 接口：
 *   POST /api/web-search/search   { queries: string[], limit?: number }
 *   POST /api/web-search/fetch    { urls: string[] }
 * 认证：Authorization: Bearer <网关 Key>
 *
 * 对本项目而言它就是「多 search backend 融合」的第二路上游：
 * 与 DeepSeek 官方 search 并行调用，再由合并层去重、按分数排序。
 */

export interface A2ASearchItem {
  number?: number;
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string;
  date?: string;
}

interface A2ASearchResponse {
  providers?: string[];
  searches?: { query?: string; results?: A2ASearchItem[]; error?: string }[];
}

interface A2AFetchPage {
  number?: number;
  requestedUrl?: string;
  url?: string;
  title?: string;
  text?: string;
  content?: string;
  markdown?: string;
}

interface A2AFetchResponse {
  provider?: string;
  pages?: A2AFetchPage[];
  errors?: { url?: string; code?: string; message?: string }[];
}

const A2A_TIMEOUT = 12_000;

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${config.agent2api.apiKey}`,
    'Content-Type': 'application/json',
  };
}

/** 是否已配置 Agent2API 网关 Key；未配置时调用方应直接跳过这一路 */
export function a2aEnabled(): boolean {
  return config.agent2api.apiKey.trim() !== '';
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** 把 Agent2API 的结果条目映射成本项目的 SearchResult 统一结构 */
function mapItem(item: A2ASearchItem, index: number): SearchResult | null {
  const url = (item.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const snippet = (item.snippet ?? item.summary ?? '').trim();
  const content = (item.content ?? '').trim();
  return {
    // 上游没有统一的打分字段：用名次折算，保证合并排序时同一量纲
    rerank_score: Math.max(0.05, 1 - index * 0.05),
    title: (item.title ?? url).trim(),
    url,
    snippet,
    summary: (item.summary ?? snippet).trim(),
    content,
    site_name: item.site_name ?? hostOf(url),
    site_icon: null,
    date: item.date ?? null,
    authority: 0,
  };
}

/**
 * 调用 Agent2API 聚合搜索。
 * 一次可提交多条查询（1～10），上游会并行分发到各提供商并自动合并重复来源。
 */
export async function a2aSearch(queries: string[], limit: number): Promise<SearchResult[]> {
  const list = queries.map((q) => q.trim()).filter(Boolean).slice(0, 10);
  if (list.length === 0) return [];

  const res = await http.post<A2ASearchResponse>(
    `${config.agent2api.baseUrl}/api/web-search/search`,
    { queries: list, limit },
    { headers: headers(), timeout: A2A_TIMEOUT },
  );

  const out: SearchResult[] = [];
  for (const search of res.searches ?? []) {
    if (search.error) continue;
    (search.results ?? []).forEach((item, index) => {
      const mapped = mapItem(item, index);
      if (mapped) out.push(mapped);
    });
  }
  return out;
}

/** 抓取能力熔断：上游没配抓取提供商时（503）本次进程内不再重试这一路 */
let fetchBlockedReason: string | null = null;

/** 当前进程内 Agent2API 抓取是否已被熔断；返回原因字符串便于写进 trace */
export function a2aFetchBlocked(): string | null {
  return fetchBlockedReason;
}

/** 调用 Agent2API 聚合抓取，返回纯文本正文 */
export async function a2aFetch(url: string): Promise<FetchedPage> {
  if (fetchBlockedReason) throw new Error(fetchBlockedReason);

  try {
    const res = await http.post<A2AFetchResponse>(
      `${config.agent2api.baseUrl}/api/web-search/fetch`,
      { urls: [url] },
      { headers: headers(), timeout: A2A_TIMEOUT },
    );

    const page = (res.pages ?? [])[0];
    if (!page) {
      const first = (res.errors ?? [])[0];
      throw new Error(
        first ? `${first.code ?? 'fetch_error'}: ${first.message ?? ''}` : '上游未返回正文',
      );
    }
    const content = (page.text ?? page.content ?? page.markdown ?? '').trim();
    if (content.length < 20) throw new Error('上游返回正文过短');
    return { title: (page.title ?? url).trim(), content };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 503 = 网关侧没有可用的抓取提供商（账号型来源只支持搜索），重试必然再失败
    if (/\b503\b|没有已启用|未配置.{0,6}抓取/i.test(message)) {
      fetchBlockedReason = `未配置抓取提供商，本进程跳过 agent2api 抓取（${message.slice(0, 60)}）`;
    }
    throw err;
  }
}

/** 返回本次实际参与的上游提供商名，用于日志与 trace 佐证 */
export function a2aBackendName(): string {
  return 'agent2api';
}
