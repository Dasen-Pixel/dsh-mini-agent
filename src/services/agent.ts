import { config } from '../config';
import { chatText } from './llm';
import {
  deepseekSearch,
  extractImages,
  fetchHtmlImages,
  type SearchResult,
  type FetchedPage,
} from './search';

/** 复刻 dsh 的作答规则 */
const SYSTEM_PROMPT = [
  '你是一个基于网页搜索的问答助手。回答规则：',
  '1. 优先依据「搜索结果」与「网页正文」回答问题，引用来源时用 [1] [2]… 标注。',
  '2. 如果搜索引擎有结果但网页抓取失败，必须说明「网页抓取失败，只能依据摘要」，不要笼统说「未检索到资料」。',
  '3. 只有当搜索结果本身与问题无关时，才说明「未检索到有效资料」，再基于你自己的知识回答。',
  '4. 回答要简洁、结构化，多条目使用列表。',
  '5. 不要编造搜索结果中不存在的链接、数据或结论。',
].join('\n');

/** 第一段：让模型自己判断要不要联网、搜什么、要不要抓正文（复刻 dsh 的 tool 决策） */
const PLAN_PROMPT = [
  '你是检索规划器。根据用户问题，判断是否需要联网搜索。',
  '只输出一行 JSON，不要 markdown 代码块，不要任何解释：',
  '{"needSearch":true,"query":"搜索关键词","needFetch":true,"fetchCount":2}',
  '规则：',
  '- 需要最新信息、事实核查、具体数据、人名/产品/版本号时，needSearch 为 true。',
  '- 纯闲聊、纯代码改写、纯主观建议时，needSearch 为 false。',
  '- 需要对网页做深度阅读（要细节、要原文、要对比）时 needFetch 为 true，fetchCount 取 1~3。',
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
  error?: string;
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

const DEFAULT_RESULT_COUNT = 5;
const MAX_FETCH_PER_TURN = 3;
const MAX_PAGE_CHARS = 3000;
const MAX_IMAGES = 8;

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function fallbackPlan(question: string): Plan {
  return { needSearch: true, query: question.slice(0, 60), needFetch: false, fetchCount: 0 };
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
      const body = truncate(r.summary || r.snippet || r.content || '(无摘要)', 600);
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
    lines.push('抓取失败的网页（站点可能反爬，正文不可用，只能依据摘要）：');
    for (const f of failed) {
      lines.push('- ' + f.url + '（' + (f.error ?? '未知错误') + '）');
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
    const list = await deepseekSearch.search({ query: plan.query, count: DEFAULT_RESULT_COUNT });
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
        try {
          const page = await deepseekSearch.fetchPage(item.url);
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
              images,
            },
          };
        } catch (err) {
          return {
            page: null,
            meta: {
              url: item.url,
              title: item.title,
              chars: 0,
              durationMs: Date.now() - startedAt,
              ok: false,
              images: [],
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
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
