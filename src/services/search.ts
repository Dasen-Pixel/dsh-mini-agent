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

/** 搜索上游较慢，给较宽松的超时 */
const SEARCH_TIMEOUT = 20_000;
/** 抓取单页给较短超时：反爬站点会长时间挂起，没必要等 30 秒 */
const FETCH_TIMEOUT = 12_000;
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
