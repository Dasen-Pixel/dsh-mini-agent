import { config } from '../config';
import { http } from '../utils';
import type { SearchResult } from './search';

/**
 * Firecrawl 搜索后端（https://docs.firecrawl.dev/api-reference/v2-introduction）。
 *
 * 价值在于“一次请求就把搜索结果连带整页 markdown 一起返回”，
 * 财报、公告这类只有 PDF 里才有精确数字的题，用它拿到的是**带表头的表格**，
 * 而不像自己解析 PDF 那样只剩一串没有标签的数字。
 *
 * 免费额度按 IP 发放，不带 key 也能用（每月/每日有上限）；
 * 配了 FIRECRAWL_API_KEY 就按 key 计费。
 */

interface FirecrawlDoc {
  url?: string;
  title?: string;
  description?: string;
  markdown?: string;
  content?: string;
  date?: string | null;
}

interface FirecrawlResponse {
  success?: boolean;
  data?: { web?: FirecrawlDoc[] };
  error?: string;
}

/** 每条结果最多留多少正文，防止一次搜索把上下文撑爆 */
const MAX_CONTENT_CHARS = 2_400;

export function firecrawlEnabled(): boolean {
  return config.firecrawl.baseUrl.length > 0;
}

export async function firecrawlSearch(query: string, count: number): Promise<SearchResult[]> {
  const header: Record<string, string> = {};
  if (config.firecrawl.apiKey) header.Authorization = `Bearer ${config.firecrawl.apiKey}`;

  const res = await http.post<FirecrawlResponse>(
    `${config.firecrawl.baseUrl}/search`,
    {
      query,
      limit: Math.min(Math.max(count, 1), 10),
      // 让它在搜索阶段就把页面抓成 markdown，省掉我们后面再抓一遍
      scrapeOptions: { formats: ['markdown'], onlyMainContent: true },
    },
    { headers: header, timeout: 20_000 },
  );

  const docs = res.data?.web ?? [];
  return docs
    .filter((d): d is FirecrawlDoc & { url: string } => typeof d.url === 'string' && d.url.length > 0)
    .map((doc, index) => {
      const content = (doc.markdown || doc.content || '').trim();
      return {
        // 名次越靠前分越高，和 RRF 的语义保持一致
        rerank_score: 1 - index / Math.max(docs.length, 1),
        title: (doc.title || doc.url).trim(),
        url: doc.url,
        snippet: (doc.description || '').slice(0, 300),
        summary: (doc.description || '').slice(0, 600),
        content: content.slice(0, MAX_CONTENT_CHARS),
        site_name: null,
        site_icon: null,
        date: doc.date ?? null,
        authority: 0,
      } satisfies SearchResult;
    });
}
