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

/* ---------------------- 原始 HTML：全文 + 页内链接 + 配图直链 ---------------------- */

export interface PageLinkHint {
  text: string;
  url: string;
}

export interface RawPageInfo {
  title: string;
  text: string;
  links: PageLinkHint[];
  images: string[];
}

/** 强线索：翻页 / 完整日志 / 更多…这类“点进去还有数据”的入口 */
const CORE_LINK_RE = /(下一页|下页|上一页|翻页|末页|尾页|更多|全部|完整|全文|日志|记录|历史|更新|more|full|all|log|next|prev|archive)/i;
/** 弱线索：详情 / 查看 / 下载… */
const LINK_HINT_RE = /(列表|详情|查看|下载|details|download|page)/i;

/** 图片噪声：图标、头像、二维码、像素点等 */
const IMG_NOISE_RE =
  /(logo|icon|avatar|favicon|sprite|placeholder|blank|spacer|pixel|qrcode|qr_|emoji|badge|button|loading|default\.(png|gif)|1x1|\.svg|\.ico)(\b|$|\/|\?)/i;

function stripTags(text: string): string {
  return decodeEntities(text.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * 从原始 HTML 中抽取「值得继续跟进」的同域链接与正文配图直链。
 * 用途：DeepSeek fetch 返回的 Markdown 会把超链接、配图全部净化掉，
 * 导致「完整日志 / 下一页 / 榜单图片」这类线索丢失，agent 只能瞎猜 URL。
 */
export function extractPageHints(
  html: string,
  pageUrl: string,
  focus = '',
): { links: PageLinkHint[]; images: string[] } {
  const links: PageLinkHint[] = [];
  const images: string[] = [];
  let host = '';
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    /* ignore */
  }

  const anchors: Array<{ text: string; url: string; sameHost: boolean; core: boolean; weak: boolean; order: number }> = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  let order = 0;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = decodeEntities(m[1]).trim();
    if (!href || /^(javascript|mailto|tel|data):/i.test(href) || href.startsWith('#')) continue;
    let abs: URL;
    try {
      abs = new URL(href, pageUrl);
    } catch {
      continue;
    }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
    const url = abs.toString();
    if (url === pageUrl || seen.has(url)) continue;
    // 锚文本给足 140 字：博主列表页的锚文本以「博主名 日期 来自 微博网页版」开头，帖子标题/关键词在后面
    const text = stripTags(m[2]).slice(0, 140);
    if (text.length < 2) continue;
    const sameHost = host !== '' && abs.hostname.toLowerCase() === host;
    const target = abs.pathname + abs.search;
    const core = CORE_LINK_RE.test(text) || CORE_LINK_RE.test(target);
    const weak = !core && (LINK_HINT_RE.test(text) || LINK_HINT_RE.test(target));
    if (!core && !weak && !sameHost) continue;
    seen.add(url);
    anchors.push({ text, url, sameHost, core, weak, order: order++ });
  }

  // 题干相关性加权：把题干拆成二元组，统计每个二元组在锚文本中的出现率，
  // 出现率超过三成的「公共词」（如博主名）不计，剩下的有区分度的词命中越多分越高。
  // 作用：列表页里有上百条链接时，把与问题最相关的那条（如「11月互动榜单」帖）顶进前 8。
  let grams: string[] = [];
  if (focus) {
    const norm = focus.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    const set = new Set<string>();
    for (let i = 0; i + 1 < norm.length; i++) set.add(norm.slice(i, i + 2));
    grams = Array.from(set);
  }
  const df = new Map<string, number>();
  if (grams.length > 0 && anchors.length >= 6) {
    for (const a of anchors) {
      const t = a.text.toLowerCase();
      for (const g of grams) if (t.includes(g)) df.set(g, (df.get(g) || 0) + 1);
    }
    const cap = Math.max(2, Math.floor(anchors.length * 0.3));
    for (const g of Array.from(df.keys())) if ((df.get(g) || 0) > cap) df.delete(g);
  }

  const scored = anchors.map((a) => {
    let rel = 0;
    if (df.size > 0) {
      const t = a.text.toLowerCase();
      for (const g of df.keys()) if (t.includes(g)) rel += 1;
    }
    const score = (a.core ? 4 : a.weak ? 1 : 0) + (a.sameHost ? 1 : 0);
    return { text: a.text, url: a.url, score, rel, core: a.core, order: a.order };
  });
  // 强线索（下一页/完整日志/更多）先保住前 3 个，避免被相关性排序挤出前 8 把翻页弄断；
  // 其余名额按题干相关性得分排序（命中区分度词多的帖子/条目优先，同分再看原顺序）
  const coreTop = scored
    .filter((s) => s.core)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, 3);
  const restTop = scored
    .filter((s) => !s.core)
    .sort((a, b) => b.rel - a.rel || b.score - a.score || a.order - b.order);
  for (const s of [...coreTop, ...restTop].slice(0, 8)) links.push({ text: s.text.slice(0, 56), url: s.url });

  const rawImgs: string[] = [];
  const imgRe = /<img\b[^>]*(?:src|data-src|data-original)\s*=\s*["']([^"']+)["']/gi;
  while ((m = imgRe.exec(html)) !== null) rawImgs.push(decodeEntities(m[1]).trim());
  const metaRe =
    /<meta[^>]+(?:property|name)=["'](?:og:image(?::url)?|twitter:image)["'][^>]*content=["']([^"']+)["']/gi;
  while ((m = metaRe.exec(html)) !== null) rawImgs.push(decodeEntities(m[1]).trim());
  const seenImg = new Set<string>();
  for (const raw of rawImgs) {
    if (!raw || /^data:/i.test(raw)) continue;
    let abs: URL;
    try {
      abs = new URL(raw, pageUrl);
    } catch {
      continue;
    }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
    if (abs.protocol === 'http:') abs.protocol = 'https:';
    const u = abs.toString();
    if (IMG_NOISE_RE.test(u) || seenImg.has(u)) continue;
    seenImg.add(u);
    images.push(u);
    if (images.length >= 5) break;
  }
  return { links, images };
}

/** 直抓原始 HTML → 纯文本 + 页内线索（补 DeepSeek fetch 被净化掉的列表/链接/配图） */
export async function fetchPageRaw(url: string, timeoutMs = 4500, focus = ''): Promise<RawPageInfo> {
  const cookie = cookieFor(url);
  const headers: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (cookie) headers.Cookie = cookie;
  const html = String(await http.get<string>(url, { headers, timeout: timeoutMs }));
  return {
    title: extractTitle(html) || url,
    text: htmlToText(html),
    ...extractPageHints(html, url, focus),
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
