import { config } from '../config';
import { chatText, type ChatFn, type ContentPart } from './llm';
import {
  extractImages,
  fetchHtmlImages,
  fetchPageAcross,
  searchAcross,
  type SearchResult,
  type FetchedPage,
} from './search';
import { fetchPageWithCookie } from './fetcher';
import { firecrawlScrape } from './firecrawl';
import { compressPages, dedupeResults, type PassageSource } from './context';

/** 一次最多用几个改写后的查询召回（再往上 token 涨、收益递减） */
const MAX_QUERIES_PER_TURN = 3;
/** 合并后在目标条数之外多留几个候选，供抓取挑更权威的页面 */
const CANDIDATE_SLACK = 3;

/** 判重用：去掉锚点与跟踪参数，只比较主体路径 */
function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|spm|from|share|ref|referer|source)/i.test(k)) u.searchParams.delete(k);
    }
    const host = u.host.replace(/^www\./i, '').toLowerCase();
    const query = u.searchParams.toString();
    return host + u.pathname.replace(/\/+$/, '') + (query ? '?' + query : '');
  } catch {
    return url;
  }
}

/**
 * 复刻 dsh 的作答规则。
 * 提示词本身也计入输入 token，所以只保留真正影响输出格式的约束。
 */
const SYSTEM_PROMPT = [
  '你是网页检索问答助手。',
  '1. 第一行先给最终答案本身（数值、名称或一句结论），不要复述问题。',
  '2. 依据「搜索结果」与「网页正文」作答，引用用 [1][2] 标注，依据不超过 3 条，不要输出链接清单。',
  '3. 正文是从原文抽出的相关段落；某条抓取失败时可用其摘要作答，不要笼统说「未检索到资料」。',
  '4. 只有搜索结果与问题无关时，才说明「未检索到有效资料」并基于常识回答。',
  '5. 不要编造不存在的链接、数据或结论。',
  '6. 题目给了截止日期（如"截至 X 年 X 月"）时，先核对资料时间是否覆盖该日期：资料明显早于截止日期就不要拿它当最终依据。',
  '7. 数值类问题优先采信官方口径（年报/招股书/公告/百科/标准组织），同一事实多个来源冲突时，用最权威且最新的那个，并在依据里点明来源。',
  '8. 问"最早提出者/作者/发起人是谁"以及这类人的个人属性（学历、职务、籍贯、毕业院校、年龄）时，先依据百科或官方简介锁定人物姓名，再回答该属性；不要把另一篇采访、报道里顺带提到的人当成答案。',
].join('\n');

/** 第一段：让模型自己判断要不要联网、搜什么、要不要抓正文（复刻 dsh 的 tool 决策） */
const PLAN_PROMPT = [
  '你是检索规划器。只输出一行 JSON，不要代码块与解释：',
  '{"needSearch":true,"query":"关键词","needFetch":true,"fetchCount":2}',
  '- 需最新信息、事实、数据、人名/产品/版本号 → needSearch 为 true；纯闲聊/纯写作/纯代码改写 → false。',
  '- 事实、解释、榜单、数据、对比、要图片 → needFetch 为 true，fetchCount 取 3（图片直链只在正文里）。',
  '- query 30 字以内，保留关键实体。',
].join('\n');

export interface Plan {
  needSearch: boolean;
  query: string;
  needFetch: boolean;
  fetchCount: number;
}

export interface SearchMeta {
  query: string;
  provider: string;
  /** 实际采纳条数（已去重） */
  resultCount: number;
  /** 上游原始返回条数 */
  rawCount: number;
  durationMs: number;
  results: SearchResult[];
}

export interface FetchMeta {
  url: string;
  title: string;
  chars: number;
  durationMs: number;
  ok: boolean;
  images: string[];
  /** 抓取通道：deepseek 官方接口 / cookie 自建兜底 */
  via?: string;
  error?: string;
  /** 抓取失败时，搜索结果里的摘要正文，作为可用的上下文兜底 */
  fallbackText?: string;
}

export interface FetchStats {
  ok: number;
  failed: number;
}

export interface AgentTurn {
  answer: string;
  model: string;
  plan: Plan;
  search: SearchMeta | null;
  fetches: FetchMeta[];
  fetchStats: FetchStats;
  /** 本轮抓到的图片直链（去重后的汇总，最多 MAX_IMAGES 张） */
  images: string[];
}

/** Agent 各阶段事件，供 CLI 驱动加载动画切换阶段文案 */
export type AgentEvent =
  | { type: 'plan:start' }
  | { type: 'plan:done'; plan: Plan }
  | { type: 'search:start'; query: string }
  | { type: 'search:done'; meta: SearchMeta }
  | { type: 'fetch:start'; count: number }
  | { type: 'fetch:done'; meta: FetchMeta }
  | { type: 'answer:start' };

const DEFAULT_RESULT_COUNT = 8;
const MAX_FETCH_PER_TURN = 4;
/** 单页正文字数上限（仅在无法按句抽取时的兜底截断） */
const MAX_PAGE_CHARS = 6000;
/** 喂给模型的正文精选总预算（多篇合计），演示版给得宽裕 */
const DEFAULT_PASSAGE_CHARS = 4000;
const MAX_IMAGES = 8;
/** 摘要上下文上限（搜索结果自带的摘要/正文片段） */
const MAX_SNIPPET_CHARS = 500;
/** 单条抓取的硬上限：慢站会挂死几十秒，拖垮总耗时 */
const DEFAULT_FETCH_TIMEOUT = 12_000;

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/**
 * 给单条抓取加硬上限。
 * 超时就当作抓取失败继续往下走 —— 少一条正文只损失一点召回，挂死则整题耗时崩盘。
 */
function withTimeout<T>(task: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback());
    }, ms);
    task
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback());
      });
  });
}

function fallbackPlan(question: string): Plan {
  // 规划失败时的兜底：默认搜索并抓取正文，宁可多抓也不要让上下文落空
  return { needSearch: true, query: question.slice(0, 60), needFetch: true, fetchCount: 2 };
}

function parsePlan(raw: string, question: string): Plan {
  try {
    const text = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1) return fallbackPlan(question);
    const obj = JSON.parse(text.slice(start, end + 1)) as Partial<Plan>;
    const needSearch = obj.needSearch !== false;
    const query = typeof obj.query === 'string' && obj.query.trim() !== '' ? obj.query.trim() : question;
    const needFetch = needSearch && obj.needFetch === true;
    const rawCount = typeof obj.fetchCount === 'number' ? obj.fetchCount : 2;
    const fetchCount = needFetch
      ? Math.min(Math.max(Math.round(rawCount), 1), MAX_FETCH_PER_TURN)
      : 0;
    return { needSearch, query, needFetch, fetchCount };
  } catch {
    return fallbackPlan(question);
  }
}

/** 第一段：模型自主决策（是否需要搜索 / 抓取） */
export async function planQuestion(question: string, chat: ChatFn = chatText): Promise<Plan> {
  try {
    const raw = await chat([{ role: 'user', content: question }], PLAN_PROMPT);
    return parsePlan(raw, question);
  } catch {
    return fallbackPlan(question);
  }
}

function buildUserPrompt(
  question: string,
  results: SearchResult[],
  pages: PassageSource[],
  failed: FetchMeta[],
  maxSnippetChars: number,
  passageChars: number,
): string {
  const lines: string[] = ['问题：' + question];

  if (results.length === 0) {
    lines.push('', '搜索结果：无。');
  } else {
    lines.push('', '搜索结果：');
    results.forEach((r, i) => {
      const body = truncate(
        r.summary || r.snippet || r.content || '(无摘要)',
        maxSnippetChars,
      );
      // 带上来源时间：题目给了截止日期时，模型要能看出这条资料是不是过旧
      const when = r.date ? ' | 时间: ' + String(r.date).slice(0, 10) : '';
      lines.push('[' + (i + 1) + '] ' + r.title + ' | ' + r.url + when, '摘要: ' + body, '');
    });
  }

  if (pages.length > 0) {
    // 只喂「答案所在段落」，不喂整篇：输入 token 降一个量级，准确率基本不动
    lines.push('网页正文（按问题抽取的相关段落）：');
    lines.push(compressPages(pages, question, passageChars), '');
  }

  if (failed.length > 0) {
    lines.push('抓取失败的网页（正文不可用，仅摘要可用）：');
    for (const f of failed) {
      lines.push('- ' + f.url + '（' + (f.error ?? '未知错误') + '）');
      if (f.fallbackText) lines.push('  摘要：' + f.fallbackText);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export interface RunAgentOptions {
  /** 强制搜索（CLI 的 /search 与旧接口使用） */
  forceSearch?: boolean;
  /** 强制抓取正文 */
  forceFetch?: boolean;
  /** 阶段事件回调，用于驱动 CLI 加载动画 / 生成评测轨迹 */
  onEvent?: (e: AgentEvent) => void;
  /** 自定义对话模型通道（Harness Bench 用 Runner 指定的接口） */
  llm?: ChatFn;
  /** 跳过规划调用，直接用 queryHint 搜索：省一次模型调用与一轮 token */
  skipPlan?: boolean;
  /** 跳过规划时使用的搜索词 */
  queryHint?: string;
  /**
   * 多查询改写：一次给 2～3 个互补的检索词，分别召回后按 rerank 合并且不重复。
   * 多跳题靠这一层把子问题各自召回；单查询时等价于原来的 queryHint。
   */
  queryList?: string[];
  /** 跳过规划时的抓取条数（默认 2） */
  defaultFetchCount?: number;
  /** 搜索结果条数 */
  maxResults?: number;
  /** 单页正文字数上限（兜底截断用） */
  maxPageChars?: number;
  /** 正文精选的总字符预算（多篇合计） */
  passageChars?: number;
  /** 摘要字数上限 */
  maxSnippetChars?: number;
  /** 单条抓取硬超时（毫秒） */
  fetchTimeoutMs?: number;
  /** 题目是否要图片：只有要图时，才额外抓原始 HTML 找图（多一次请求，费时） */
  needImages?: boolean;
  /** 多模态输入：题目附带的图片直链 */
  images?: string[];
  /** 追加到系统提示词末尾的额外约束 */
  extraSystem?: string;
}

/**
 * 两段式 agent 循环：规划 → 搜索 → 按需并发抓取正文 → 生成带来源的回答。
 */
export async function runAgentTurn(
  question: string,
  options: RunAgentOptions = {},
): Promise<AgentTurn> {
  const emit = options.onEvent ?? (() => undefined);
  const chat: ChatFn = options.llm ?? chatText;
  const maxResults = options.maxResults ?? DEFAULT_RESULT_COUNT;
  const maxSnippetChars = options.maxSnippetChars ?? MAX_SNIPPET_CHARS;
  const passageChars = options.passageChars ?? DEFAULT_PASSAGE_CHARS;
  const maxPageChars = options.maxPageChars ?? MAX_PAGE_CHARS;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT;
  const needImages = options.needImages === true;
  const images = (options.images ?? []).filter(Boolean);

  let plan: Plan;
  if (options.skipPlan) {
    plan = {
      needSearch: true,
      query: options.queryHint?.trim() || question.slice(0, 60),
      needFetch: true,
      fetchCount: Math.min(Math.max(options.defaultFetchCount ?? 2, 1), MAX_FETCH_PER_TURN),
    };
    emit({ type: 'plan:done', plan });
  } else if (options.forceSearch) {
    plan = {
      ...fallbackPlan(question),
      needFetch: options.forceFetch === true,
      fetchCount: options.forceFetch === true ? 3 : 0,
    };
  } else {
    emit({ type: 'plan:start' });
    plan = await planQuestion(question, chat);
    emit({ type: 'plan:done', plan });
  }

  let search: SearchMeta | null = null;
  let results: SearchResult[] = [];

  if (plan.needSearch) {
    const queries = (options.queryList ?? [])
      .map((q) => q.trim())
      .filter((q) => q.length > 0)
      .slice(0, MAX_QUERIES_PER_TURN);
    const querySet = queries.length > 0 ? queries : [plan.query];
    emit({ type: 'search:start', query: querySet.join(' | ') });
    const startedAt = Date.now();

    // 多查询 × 多后端并行召回：命中率靠组合，token 靠合并后封顶
    const runs = await Promise.all(
      querySet.map((q) => searchAcross(q, maxResults, question).catch(() => null)),
    );

    let rawCount = 0;
    const providerSet = new Set<string>();
    const merged = new Map<string, SearchResult>();
    for (const run of runs) {
      if (!run) continue;
      rawCount += run.rawCount;
      run.providers.forEach((p) => providerSet.add(p));
      for (const item of run.results) {
        const key = normalizeUrl(item.url);
        const prev = merged.get(key);
        if (!prev || (item.rerank_score ?? 0) > (prev.rerank_score ?? 0)) merged.set(key, item);
      }
    }

    // 合并且按 rerank 分排序，留出比目标条数更多的候选供抓取挑选
    const candidates = [...merged.values()]
      .sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0))
      .slice(0, maxResults + CANDIDATE_SLACK);
    // 再按标题做一次近似去重，转载稿只留一条
    results = dedupeResults(candidates);
    search = {
      query: querySet.join(' | '),
      provider: [...providerSet].join('+') || 'none',
      resultCount: results.length,
      rawCount,
      durationMs: Date.now() - startedAt,
      results,
    };
    emit({ type: 'search:done', meta: search });
  }

  const pages: PassageSource[] = [];
  const fetches: FetchMeta[] = [];
  const failed: FetchMeta[] = [];
  const imageSet = new Set<string>();

  if (plan.needFetch && results.length > 0) {
    const targets = results.slice(0, plan.fetchCount);
    emit({ type: 'fetch:start', count: targets.length });

    // 并发抓取：同时发出，整体耗时≈最慢的一条；每条另有硬超时兜底
    const outcomes = await Promise.all(
      targets.map(
        async (
          item,
        ): Promise<{ meta: FetchMeta; page: FetchedPage | null }> => {
          const startedAt = Date.now();
          let page: FetchedPage | null = null;
          let via = 'deepseek';
          let error = '';

          const timeoutMeta = (): { meta: FetchMeta; page: null } => ({
            meta: {
              url: item.url,
              title: item.title,
              chars: 0,
              durationMs: Date.now() - startedAt,
              ok: false,
              images: [],
              error: `抓取超过 ${fetchTimeoutMs}ms，已跳过`,
              fallbackText: truncate(
                item.summary || item.snippet || item.content || '',
                maxSnippetChars,
              ),
            },
            page: null,
          });

          const task = (async (): Promise<{ meta: FetchMeta; page: FetchedPage | null }> => {
            try {
              const primary = await fetchPageAcross(item.url);
              via = primary.via;
              page = { title: primary.title, content: primary.content };
            } catch (primaryErr) {
              try {
                // 官方抓取失败：带上已保存的 Cookie 自建抓取兜底（应对抖音等需登录站点）
                const fallback = await fetchPageWithCookie(item.url);
                page = fallback;
                via = fallback.via;
              } catch (fallbackErr) {
                // 登录墙 / 强反爬：交给 Firecrawl 的浏览器渲染通道兜底
                try {
                  const escaped = await firecrawlScrape(item.url);
                  page = { title: escaped.title, content: escaped.content };
                  via = 'firecrawl';
                } catch (fcErr) {
                  error =
                    '官方抓取：' +
                    (primaryErr instanceof Error ? primaryErr.message : String(primaryErr)) +
                    '；兜底抓取：' +
                    (fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)) +
                    (fcErr instanceof Error ? `；Firecrawl：${fcErr.message}` : '');
                }
              }
            }

            if (!page) {
              return {
                page: null,
                meta: {
                  url: item.url,
                  title: item.title,
                  chars: 0,
                  durationMs: Date.now() - startedAt,
                  ok: false,
                  images: [],
                  error,
                  // 抓不到正文时，把搜索结果里的摘要留作上下文，避免模型无据可依
                  fallbackText: truncate(
                    item.summary || item.snippet || item.content || '',
                    maxSnippetChars,
                  ),
                },
              };
            }

            // 图片直链一般就在正文 Markdown 里；只有题目明确要图，才额外抓原始 HTML（多一次请求）
            let pageImages = extractImages(page.content, item.url);
            if (needImages && pageImages.length === 0) {
              try {
                pageImages = await fetchHtmlImages(item.url);
              } catch {
                pageImages = [];
              }
            }

            return {
              page: { title: page.title, content: page.content.slice(0, maxPageChars) },
              meta: {
                url: item.url,
                title: page.title,
                chars: page.content.length,
                durationMs: Date.now() - startedAt,
                ok: true,
                via,
                images: pageImages,
              },
            };
          })();

          return withTimeout(task, fetchTimeoutMs, timeoutMeta);
        },
      ),
    );

    // 按原顺序回写，日志顺序与搜索结果一致
    for (const outcome of outcomes) {
      fetches.push(outcome.meta);
      emit({ type: 'fetch:done', meta: outcome.meta });
      if (outcome.page) {
        pages.push({
          title: outcome.page.title,
          url: outcome.meta.url,
          content: outcome.page.content,
        });
        for (const img of outcome.meta.images) imageSet.add(img);
      } else {
        failed.push(outcome.meta);
      }
    }
  }

  // 搜索后端自带的正文（通常 2k 内）常常已包含官方公告的表格行，成本为零，先当补充证据。
  // PDF 抓下来会丢中文标签，这类带标签的摘要正是补位的关键。
  const extraPassages = results.filter((r) => (r.content || '').length >= 150).slice(0, 3);
  for (const item of extraPassages) {
    const content = (item.content || '').trim().slice(0, 1200);
    if (!content) continue;
    const idx = pages.findIndex((p) => p.url === item.url);
    if (idx >= 0) {
      if (content !== pages[idx].content) pages[idx].content += `\n\n${content}`;
    } else {
      pages.push({ title: item.title, url: item.url, content });
    }
  }

  emit({ type: 'answer:start' });

  const userPrompt = buildUserPrompt(
    question,
    results,
    pages,
    failed,
    maxSnippetChars,
    passageChars,
  );
  const system = options.extraSystem ? `${SYSTEM_PROMPT}\n${options.extraSystem}` : SYSTEM_PROMPT;

  const parts: ContentPart[] = [{ type: 'text', text: userPrompt }];
  for (const url of images) parts.push({ type: 'image_url', image_url: { url } });
  const content: string | ContentPart[] = images.length > 0 ? parts : userPrompt;

  let answer: string;
  try {
    answer = await chat([{ role: 'user', content }], system);
  } catch (err) {
    if (images.length === 0) throw err;
    // 受限模型可能不支持图片输入：退回纯文本再试一次，避免整题失败
    answer = await chat([{ role: 'user', content: userPrompt }], system);
  }

  const fetchStats: FetchStats = {
    ok: fetches.filter((f) => f.ok).length,
    failed: fetches.filter((f) => !f.ok).length,
  };

  const foundImages = Array.from(imageSet).slice(0, MAX_IMAGES);

  return {
    answer,
    model: config.llm.model,
    plan,
    search,
    fetches,
    fetchStats,
    images: foundImages,
  };
}

/** 兼容旧调用方：固定「先搜索 → 再回答」 */
export async function runSearchAndAnswer(question: string): Promise<AgentTurn> {
  return runAgentTurn(question, { forceSearch: true });
}
