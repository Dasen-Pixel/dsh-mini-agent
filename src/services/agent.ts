import { config } from '../config';
import { chatText } from './llm';
import {
  deepseekSearch,
  extractImages,
  fetchHtmlImages,
  type SearchResult,
  type FetchedPage,
} from './search';
import { fetchPageWithCookie } from './fetcher';

/** 复刻 dsh 的作答规则 */
const SYSTEM_PROMPT = [
  '你是一个基于网页搜索的问答助手。回答规则：',
  '1. 优先依据「搜索结果」与「网页正文」回答问题，引用来源时用 [1] [2]… 标注。',
  '2. 正文与摘要都已充分提供，请尽量从原文提取具体事实、数字、时间与名称，不要泛泛而谈。',
  '3. 如果搜索引擎有结果但网页抓取失败，可依据其搜索摘要作答，并说明「网页正文抓取失败，依据摘要」，不要笼统说「未检索到资料」。',
  '4. 只有当搜索结果本身与问题无关时，才说明「未检索到有效资料」，再基于你自己的知识回答。',
  '5. 回答要简洁、结构化，多条目使用列表。',
  '6. 不要编造搜索结果中不存在的链接、数据或结论。',
].join('\n');

/** 第一段：让模型自己判断要不要联网、搜什么、要不要抓正文（复刻 dsh 的 tool 决策） */
const PLAN_PROMPT = [
  '你是检索规划器。根据用户问题，判断是否需要联网搜索。',
  '只输出一行 JSON，不要 markdown 代码块，不要任何解释：',
  '{"needSearch":true,"query":"搜索关键词","needFetch":true,"fetchCount":2}',
  '规则：',
  '- 需要最新信息、事实核查、具体数据、人名/产品/版本号时，needSearch 为 true。',
  '- 纯闲聊、纯代码改写、纯主观建议时，needSearch 为 false。',
  '- 事实类、解释类（为什么/是什么/怎么来的）、榜单、数据、对比类问题，needFetch 默认 true，fetchCount 取 3：只有拿到网页正文，才能给出准确、可引用的答案。',
  '- 只有纯闲聊、纯写作、纯代码改写才把 needFetch 设为 false。',
  '- 如果问题想要「图片/效果图/截图/实拍图」，needFetch 必须为 true：图片直链只存在于网页正文里，必须抓正文。',
  '- query 控制在 30 字以内，保留原问题的关键实体。',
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
  resultCount: number;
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
/** 正文上下文上限：抓取内容要尽量充分披露给模型，才能基于原文准确作答 */
const MAX_PAGE_CHARS = 6000;
const MAX_IMAGES = 8;
/** 摘要上下文上限（搜索结果自带的摘要/正文片段） */
const MAX_SNIPPET_CHARS = 800;

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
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
export async function planQuestion(question: string): Promise<Plan> {
  try {
    const raw = await chatText([{ role: 'user', content: question }], PLAN_PROMPT);
    return parsePlan(raw, question);
  } catch {
    return fallbackPlan(question);
  }
}

function buildUserPrompt(
  question: string,
  results: SearchResult[],
  pages: FetchedPage[],
  failed: FetchMeta[],
): string {
  const lines: string[] = ['用户问题：' + question];

  if (results.length === 0) {
    lines.push('', '搜索结果：无任何结果。');
  } else {
    lines.push('', '搜索结果：');
    results.forEach((r, i) => {
      const body = truncate(
        r.summary || r.snippet || r.content || '(无摘要)',
        MAX_SNIPPET_CHARS,
      );
      lines.push('[' + (i + 1) + '] ' + r.title, 'URL: ' + r.url, '摘要: ' + body, '');
    });
  }

  if (pages.length > 0) {
    lines.push('网页正文（已抓取）：');
    pages.forEach((p, i) => {
      lines.push('[正文' + (i + 1) + '] ' + p.title, truncate(p.content, MAX_PAGE_CHARS), '');
    });
  }

  if (failed.length > 0) {
    lines.push('抓取失败的网页（站点可能反爬或需要登录，正文不可用）：');
    for (const f of failed) {
      lines.push('- ' + f.url + '（' + (f.error ?? '未知错误') + '）');
      if (f.fallbackText) {
        lines.push('  该链接在搜索结果中的摘要（可作为依据）：' + f.fallbackText);
      }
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
  /** 阶段事件回调，用于驱动 CLI 加载动画 */
  onEvent?: (e: AgentEvent) => void;
}

/**
 * 两段式 agent 循环：规划 → 搜索 → 按需并发抓取正文 → 生成带来源的回答。
 */
export async function runAgentTurn(
  question: string,
  options: RunAgentOptions = {},
): Promise<AgentTurn> {
  const emit = options.onEvent ?? (() => undefined);

  let plan: Plan;
  if (options.forceSearch) {
    plan = {
      ...fallbackPlan(question),
      needFetch: options.forceFetch === true,
      fetchCount: options.forceFetch === true ? 3 : 0,
    };
  } else {
    emit({ type: 'plan:start' });
    plan = await planQuestion(question);
    emit({ type: 'plan:done', plan });
  }

  let search: SearchMeta | null = null;
  const results: SearchResult[] = [];

  if (plan.needSearch) {
    emit({ type: 'search:start', query: plan.query });
    const startedAt = Date.now();

    // 搜索偶发返回空：先用规划词搜，空则退回原始问题再搜一次，尽量别让上下文落空
    let list = await deepseekSearch.search({
      query: plan.query,
      count: DEFAULT_RESULT_COUNT,
      ori_question: question,
    });
    if (list.length === 0 && plan.query.trim() !== question.trim()) {
      list = await deepseekSearch.search({
        query: question.slice(0, 60),
        count: DEFAULT_RESULT_COUNT,
        ori_question: question,
      });
    }

    results.push(...list);
    search = {
      query: plan.query,
      provider: 'deepseek',
      resultCount: list.length,
      durationMs: Date.now() - startedAt,
      results: list,
    };
    emit({ type: 'search:done', meta: search });
  }

  const pages: FetchedPage[] = [];
  const fetches: FetchMeta[] = [];
  const failed: FetchMeta[] = [];
  const imageSet = new Set<string>();

  if (plan.needFetch && results.length > 0) {
    const targets = results.slice(0, plan.fetchCount);
    emit({ type: 'fetch:start', count: targets.length });

    // 并发抓取：最多 3 条，同时发出，整体耗时≈最慢的一条
    const outcomes = await Promise.all(
      targets.map(async (item): Promise<{ meta: FetchMeta; page: FetchedPage | null }> => {
        const startedAt = Date.now();
        let page: FetchedPage | null = null;
        let via = 'deepseek';
        let error = '';

        try {
          page = await deepseekSearch.fetchPage(item.url);
        } catch (primaryErr) {
          try {
            // 官方抓取失败：带上已保存的 Cookie 自建抓取兜底（应对抖音等需登录站点）
            const fallback = await fetchPageWithCookie(item.url);
            page = fallback;
            via = fallback.via;
          } catch (fallbackErr) {
            error =
              '官方抓取：' +
              (primaryErr instanceof Error ? primaryErr.message : String(primaryErr)) +
              '；兜底抓取：' +
              (fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr));
          }
        }

        if (page) {
          // 先尝试从正文 Markdown 提取；上游常把图片链接净化掉，此时再抓原始 HTML 兜底
          let images = extractImages(page.content, item.url);
          if (images.length === 0) {
            try {
              images = await fetchHtmlImages(item.url);
            } catch {
              images = [];
            }
          }
          return {
            page,
            meta: {
              url: item.url,
              title: page.title,
              chars: page.content.length,
              durationMs: Date.now() - startedAt,
              ok: true,
              via,
              images,
            },
          };
        }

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
              MAX_SNIPPET_CHARS,
            ),
          },
        };
      }),
    );

    // 按原顺序回写，日志顺序与搜索结果一致
    for (const outcome of outcomes) {
      fetches.push(outcome.meta);
      emit({ type: 'fetch:done', meta: outcome.meta });
      if (outcome.page) {
        pages.push(outcome.page);
        for (const img of outcome.meta.images) imageSet.add(img);
      } else {
        failed.push(outcome.meta);
      }
    }
  }

  emit({ type: 'answer:start' });
  const answer = await chatText(
    [{ role: 'user', content: buildUserPrompt(question, results, pages, failed) }],
    SYSTEM_PROMPT,
  );

  const fetchStats: FetchStats = {
    ok: fetches.filter((f) => f.ok).length,
    failed: fetches.filter((f) => !f.ok).length,
  };

  const images = Array.from(imageSet).slice(0, MAX_IMAGES);

  return { answer, model: config.llm.model, plan, search, fetches, fetchStats, images };
}

/** 兼容旧调用方：固定「先搜索 → 再回答」 */
export async function runSearchAndAnswer(question: string): Promise<AgentTurn> {
  return runAgentTurn(question, { forceSearch: true });
}
