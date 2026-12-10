import fs from 'node:fs';
import path from 'node:path';
import { http } from '../utils';
import type { FetchedPage } from './search';

/**
 * 自建网页抓取（Cookie 免登录兜底）。
 *
 * 用途：DeepSeek /v1/tools/fetch 抓不到时（如抖音一类必须先登录的站点），
 * 用本模块带上已保存的 Cookie 直接抓原始 HTML，再转成纯文本。
 *
 * Cookie 配置：项目根目录 `.cookies.json`，按域名片段映射到 Cookie 串，例如
 * {
 *   "douyin.com": "sessionid=xxx; ttwid=yyy",
 *   "xiaohongshu.com": "web_session=zzz"
 * }
 * 也支持用环境变量 COOKIE_FILE 指定其他路径。
 */

const COOKIE_FILE = process.env.COOKIE_FILE ?? '.cookies.json';
const FETCH_TIMEOUT = 6_000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

let cookieCache: Record<string, string> | null = null;

function loadCookies(): Record<string, string> {
  if (cookieCache) return cookieCache;
  const file = path.resolve(process.cwd(), COOKIE_FILE);
  try {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, string>;
      cookieCache = parsed && typeof parsed === 'object' ? parsed : {};
    } else {
      cookieCache = {};
    }
  } catch {
    cookieCache = {};
  }
  return cookieCache;
}

/** 按域名片段匹配 Cookie（最长匹配优先） */
export function cookieFor(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  const map = loadCookies();
  let bestKey = '';
  for (const key of Object.keys(map)) {
    const k = key.toLowerCase().trim();
    if (k && host.includes(k) && k.length > bestKey.length) bestKey = k;
  }
  return bestKey ? String(map[bestKey] ?? '') : '';
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
}

/** 轻量 HTML → 纯文本，保留段落换行，去掉脚本样式与标签 */
function htmlToText(html: string): string {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');

  const text = decodeEntities(cleaned.replace(/<[^>]+>/g, ' '));
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

function extractTitle(html: string): string {
  const og = /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i.exec(html);
  if (og) return decodeEntities(og[1]).trim();
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (t) return decodeEntities(t[1]).replace(/\s+/g, ' ').trim();
  return '';
}

/**
 * 带 Cookie 抓取网页，返回标题与纯文本正文。
 * 无匹配 Cookie 时按匿名抓取（对公开站点依然有效）。
 */
export async function fetchPageWithCookie(url: string): Promise<FetchedPage & { via: string }> {
  const cookie = cookieFor(url);

  // PDF 直接按二进制读，再抽正文：财报、公告、白皮书的关键数字通常只在这里面
  if (/\.pdf(?:$|[?#])/i.test(url)) {
    const page = await fetchPdfText(url, cookie);
    return { ...page, via: 'pdf' };
  }

  const headers: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (cookie) headers.Cookie = cookie;

  const html = await http.get<string>(url, { headers, timeout: FETCH_TIMEOUT });
  const text = htmlToText(String(html));
  if (text.length < 40) {
    throw new Error('页面正文过短，可能被反爬或需要登录');
  }
  return {
    title: extractTitle(String(html)) || url,
    content: text,
    via: cookie ? 'cookie' : 'direct',
  };
}

/** 抓 PDF 并抽出文本（超过 maxPages 的部分不要，避免正文超长） */
async function fetchPdfText(
  url: string,
  cookie: string,
): Promise<{ title: string; content: string }> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/pdf,*/*',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT * 2),
  });
  if (!res.ok) throw new Error(`PDF 抓取失败 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  // pdf-parse v2 导出的是 PDFParse 类（旧版是函数），运行时按 CJS 载入，故这里不收类型
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('pdf-parse') as {
    PDFParse: new (opts: { data: Buffer }) => {
      load: () => Promise<void>;
      getText: () => Promise<{ text?: string; pages?: Array<{ text?: string }> }>;
      destroy: () => Promise<void>;
    };
  };
  const parser = new mod.PDFParse({ data: buf });
  await parser.load();
  const parsed = await parser.getText();
  const text = (parsed.text ?? (parsed.pages ?? []).map((p) => p.text ?? '').join('\n'))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  await parser.destroy();
  if (text.length < 40) throw new Error('PDF 正文过短或为扫描件');
  return { title: url.slice(-60), content: text.slice(0, 60_000) };
}
