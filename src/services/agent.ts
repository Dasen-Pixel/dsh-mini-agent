import { config } from '../config';
import { chatText } from './llm';
import { deepseekSearch, type SearchResult, type FetchedPage } from './search';

/** 复刻 dsh 的作答规则 */
const SYSTEM_PROMPT = [
  '你是一个基于网页搜索的问答助手。回答规则：',
  '1. 优先依据「搜索结果」与「网页正文」回答问题，引用来源时用 [1] [2]… 标注。',
  '2. 如果资料中没有与问题相关的内容，先说明「未检索到有效资料」，再基于你自己的知识回答。',
  '3. 回答要简洁、结构化，多条目使用列表。',
  '4. 不要编造搜索结果中不存在的链接、数据或结论。',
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
  error?: string;
}

export interface AgentTurn {
  answer: string;
  model: string;
  plan: Plan;
  search: SearchMeta | null;
  fetches: FetchMeta[];
}

const DEFAULT_RESULT_COUNT = 5;
const MAX_FETCH_PER_TURN = 3;
const MAX_PAGE_CHARS = 3000;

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

function buildUserPrompt(question: string, results: SearchResult[], pages: FetchedPage[]): string {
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

  return lines.join('\n');
}

export interface RunAgentOptions {
  /** 强制搜索（CLI 的 /search 与旧接口使用） */
  forceSearch?: boolean;
  /** 强制抓取正文 */
  forceFetch?: boolean;
}

/**
 * 两段式 agent 循环：规划 → 搜索 → 按需抓取正文 → 生成带来源的回答。
 */
export async function runAgentTurn(
  question: string,
  options: RunAgentOptions = {},
): Promise<AgentTurn> {
  const plan: Plan = options.forceSearch
    ? {
        ...fallbackPlan(question),
        needFetch: options.forceFetch === true,
        fetchCount: options.forceFetch === true ? 2 : 0,
      }
    : await planQuestion(question);

  let search: SearchMeta | null = null;
  const results: SearchResult[] = [];

  if (plan.needSearch) {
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
  }

  const pages: FetchedPage[] = [];
  const fetches: FetchMeta[] = [];

  if (plan.needFetch && results.length > 0) {
    const targets = results.slice(0, plan.fetchCount);
    for (const item of targets) {
      const startedAt = Date.now();
      try {
        const page = await deepseekSearch.fetchPage(item.url);
        pages.push(page);
        fetches.push({
          url: item.url,
          title: page.title,
          chars: page.content.length,
          durationMs: Date.now() - startedAt,
          ok: true,
        });
      } catch (err) {
        fetches.push({
          url: item.url,
          title: item.title,
          chars: 0,
          durationMs: Date.now() - startedAt,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const answer = await chatText(
    [{ role: 'user', content: buildUserPrompt(question, results, pages) }],
    SYSTEM_PROMPT,
  );

  return { answer, model: config.llm.model, plan, search, fetches };
}

/** 兼容旧调用方：固定「先搜索 → 再回答」 */
export async function runSearchAndAnswer(question: string): Promise<AgentTurn> {
  return runAgentTurn(question, { forceSearch: true });
}
