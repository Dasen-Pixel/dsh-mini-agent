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

/**
 * Firecrawl 匿名额度按 IP 限额，并发一高就 429。
 * 这里把所有请求串成一条队列，并在 429 时退避重试，保证它真能产出结果。
 */
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number }).status;
}

/**
 * 匿名额度极紧：实测连续 3 次调用还能 200，再多就整分钟 429。
 * 每题是一个独立进程，所以这里按进程限 1 次调用，把它留给本题最关键的检索词。
 */
const MAX_CALLS_PER_PROCESS = 1;
let usedCalls = 0;
/** 一旦撞到 429（额度墙），本题直接放弃 Firecrawl，不再浪费等待时间 */
let disabled = false;
/** 抓页兜底每题最多 3 次：付费 key 下允许多个反爬页面各试一次，避免首个失败链接耗尽额度 */
const MAX_SCRAPES_PER_PROCESS = 3;
let scrapesUsed = 0;

export function firecrawlEnabled(): boolean {
  return config.firecrawl.baseUrl.length > 0;
}

export async function firecrawlSearch(query: string, count: number): Promise<SearchResult[]> {
  if (disabled || usedCalls >= MAX_CALLS_PER_PROCESS) return [];
  usedCalls += 1;

  const header: Record<string, string> = {};
  if (config.firecrawl.apiKey) header.Authorization = `Bearer ${config.firecrawl.apiKey}`;

  const payload = {
    query,
    limit: Math.min(Math.max(count, 1), 10),
    // 让它在搜索阶段就把页面抓成 markdown，省掉我们后面再抓一遍
    scrapeOptions: { formats: ['markdown'], onlyMainContent: true },
  };

  // key 的额度可能已经用尽（402 insufficient_credits）；匿名额度按 IP 计费但会 429。
  // 统一走串行队列 + 退避重试：先按 key 试一次，遇到 402/401/429 就退避并以匿名身份重试。
  let res: FirecrawlResponse | null = null;
  const keyed = Boolean(config.firecrawl.apiKey);
  const call = async (withKey: boolean): Promise<FirecrawlResponse> =>
    enqueue(() =>
      http.post<FirecrawlResponse>(`${config.firecrawl.baseUrl}/search`, payload, {
        headers: withKey ? header : {},
        timeout: 20_000,
      }),
    );

  const delays = [2_000];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      res = await call(keyed && attempt === 0);
      break;
    } catch (err) {
      const status = statusOf(err);
      const retryable = status === 429 || (keyed && (status === 402 || status === 401));
      if (!retryable) throw err;
      if (status === 429) disabled = true; // 额度墙，本题不再浪费时间
      if (attempt === delays.length) {
        res = null;
        break;
      }
      await sleep(delays[attempt]);
    }
  }

  const docs = res?.data?.web ?? [];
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

/**
 * Firecrawl 抓页（scrape）：专门用来对付「需要登录 / 强反爬」的站点。
 * Firecrawl 侧用真实浏览器渲染并复用它的出口 IP，绕开 403、验证码页和登录墙。
 *
 * 注意：它不参与搜索排序，只在常规抓取全部失败后作为最后一道兜底，
 * 因为每次调用都要花额度。
 */
export async function firecrawlScrape(url: string): Promise<{ title: string; content: string }> {
  // 额度按次计费，且失败会拖慢整题限时：每题最多试 1 次
  if (disabled || scrapesUsed >= MAX_SCRAPES_PER_PROCESS) {
    throw new Error('Firecrawl 本题已用尽额度或不适用');
  }
  scrapesUsed += 1;

  const header: Record<string, string> = {};
  if (config.firecrawl.apiKey) header.Authorization = `Bearer ${config.firecrawl.apiKey}`;

  const payload = {
    url,
    formats: ['markdown'],
    onlyMainContent: true,
    timeout: 30_000,
  };

  const call = async (withKey: boolean): Promise<FirecrawlResponse & { data?: { markdown?: string; metadata?: { title?: string } } }> =>
    enqueue(() =>
      http.post(
        `${config.firecrawl.baseUrl}/scrape`,
        payload,
        { headers: withKey ? header : {}, timeout: 45_000 },
      ) as Promise<FirecrawlResponse & { data?: { markdown?: string; metadata?: { title?: string } } }>,
    );

  const keyed = Boolean(config.firecrawl.apiKey);
  let res: { data?: { markdown?: string; metadata?: { title?: string } } } | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      res = await call(keyed && attempt === 0);
      break;
    } catch (err) {
      const status = statusOf(err);
      if (status === 429) disabled = true;
      if (!(status === 429 || (keyed && (status === 402 || status === 401))) || attempt === 1) throw err;
      await sleep(3_000);
    }
  }

  const markdown = (res?.data?.markdown ?? '').trim();
  if (markdown.length < 40) throw new Error('Firecrawl 抓取内容过短（可能仍需登录）');
  return {
    title: (res?.data?.metadata?.title ?? url).trim(),
    content: markdown.slice(0, 12_000),
  };
}
