import { config } from '../config';
import { http } from '../utils';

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

/** 上游搜索可能较慢，给搜索请求更宽松的超时（默认 http 客户端是 10 秒） */
const SEARCH_TIMEOUT = 30_000;

async function deepseekPost<T>(path: string, body: unknown): Promise<T> {
  const { apiKey, baseUrl } = config.deepseek;
  if (!apiKey) {
    throw new Error('缺少环境变量 DEEPSEEK_API_KEY，请先在 .env 中配置');
  }
  return http.post<T>(`${baseUrl}${path}`, body, {
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: SEARCH_TIMEOUT,
  });
}

/**
 * DeepSeek 官方「网页搜索与抓取」接口封装。
 * 文档：https://api-docs.deepseek.com/zh-cn/guides/search/
 * 计费：¥5 / 千次成功请求；Search 限速 100 QPS，Fetch 限速 25 QPS。
 */
export const deepseekSearch = {
  /** 按关键词搜索网页，返回结构化结果 */
  async search(params: SearchRequest): Promise<SearchResult[]> {
    const res = await deepseekPost<{ results: SearchResult[] }>('/v1/tools/search', params);
    return res.results;
  },

  /** 抓取单个网页，返回 Markdown 正文 */
  async fetchPage(url: string): Promise<FetchedPage> {
    return deepseekPost<FetchedPage>('/v1/tools/fetch', { url });
  },
};