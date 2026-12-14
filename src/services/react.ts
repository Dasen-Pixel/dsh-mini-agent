import { chatWithTools, type ChatFn, type OpenAIEndpoint, type ToolCall, type ToolDef, type ToolMessage } from './llm';
import { fetchPageAcross, type SearchResult } from './search';
import { fetchPageWithCookie } from './fetcher';
import { firecrawlScrape } from './firecrawl';

/**
 * 标准 ReAct 工具调用循环。
 *
 * 为什么必须这样写：Harness Bench 的轨迹是**从请求里还原**的 ——
 * 只有当模型在对话里真的输出 tool_calls、我们再把结果作为 tool 消息回填，
 * 平台才能在 Trace 里记出「工具 web_search(...) / web_fetch(...)」。
 * 如果代码自己偷偷发搜索请求，平台看不到任何工具调用，轨迹就是空的。
 */

/** 单题最多几步工具往返，防止模型反复搜把限时吃光 */
const MAX_STEPS = 5;

/** 工具定义：只给检索类工具，不提供 bash / 文件读写（避免被随机题目诱导操作本机文件） */
const TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        '联网搜索。返回若干条结果（标题、链接、摘要、时间）。需要事实、数据、新闻、人物背景时使用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词，保留关键实体，30 字以内' },
          limit: { type: 'integer', description: '返回条数，默认 6，最多 10' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description:
        '抓取指定网址的正文（自动处理登录墙与反爬站点的兜底通道）。搜索结果摘要不足、或需要核对原始出处时使用。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要抓取的 http(s) 网址' },
        },
        required: ['url'],
      },
    },
  },
];

export interface ReActToolEvent {
  name: string;
  args: Record<string, unknown>;
  result: string;
  durationMs: number;
}

export interface ReActOptions {
  question: string;
  endpoint: OpenAIEndpoint;
  system: string;
  /** 每轮工具执行完回调，用来把 web_search / web_fetch 写进轨迹 */
  onTool: (event: ReActToolEvent) => void;
  /** 截止时间戳（毫秒），到点就收尾 */
  deadline: number;
  /** 单次抓取超时 */
  fetchTimeoutMs?: number;
  /** 单条工具结果最多回填多少字，控制上下文体积 */
  toolResultChars?: number;
}

export interface ReActResult {
  answer: string;
  steps: number;
  toolCalls: number;
  searchHits: number;
  fetchOk: number;
  fetchFailed: number;
}

/** 只允许 http(s)，并拦截本机/内网地址：即使模型胡乱填 URL 也不会碰到本机文件或内网服务 */
function isPublicHttpUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (['localhost', '127.0.0.1', '0.0.0.0', '::1', 'metadata.google.internal'].includes(host)) return false;
  if (/^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(host)) return false;
  return true;
}

function formatSearchResults(items: SearchResult[], maxChars: number): string {
  if (items.length === 0) return '未检索到结果。';
  const lines: string[] = [];
  items.forEach((r, i) => {
    const when = r.date ? ` | 时间: ${String(r.date).slice(0, 10)}` : '';
    const body = (r.summary || r.snippet || r.content || '').replace(/\s+/g, ' ').slice(0, 400);
    lines.push(`[${i + 1}] ${r.title}${when}`);
    lines.push(`URL: ${r.url}`);
    lines.push(`摘要: ${body}`);
  });
  return lines.join('\n').slice(0, maxChars);
}

async function runSearch(query: string, limit: number): Promise<{ text: string; count: number }> {
  const { searchAcross } = await import('./search');
  const run = await searchAcross(query, Math.min(Math.max(limit, 1), 10), query);
  const items = run.results ?? [];
  return { text: formatSearchResults(items, 6000), count: items.length };
}

async function runFetch(url: string, timeoutMs: number): Promise<{ text: string; ok: boolean }> {
  const withTimeout = async <T>(task: Promise<T>): Promise<T> =>
    Promise.race([
      task,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error('抓取超时')), timeoutMs)),
    ]);

  try {
    const page = await withTimeout(fetchPageAcross(url));
    return { text: `标题: ${page.title}\nURL: ${url}\n\n${page.content}`, ok: true };
  } catch {
    try {
      const page = await withTimeout(fetchPageWithCookie(url));
      return { text: `标题: ${page.title}\nURL: ${url}\n\n${page.content}`, ok: true };
    } catch {
      try {
        const page = await withTimeout(firecrawlScrape(url));
        return { text: `标题: ${page.title}\nURL: ${url}\n\n${page.content}`, ok: true };
      } catch (err) {
        return { text: `抓取失败：${err instanceof Error ? err.message : String(err)}`, ok: false };
      }
    }
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}');
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 收尾：不给工具，强制模型基于已有材料给结论（防止它一直想再搜） */
async function finalize(
  messages: ToolMessage[],
  system: string,
  endpoint: OpenAIEndpoint,
  cheap: ChatFn,
): Promise<string> {
  try {
    const text = await cheap(
      [
        ...messagesForCheap(messages),
        {
          role: 'user',
          content:
            '请基于以上检索结果直接给出最终答案。第一行只写可直接比对的值（数值/名称/结论），不要写检索过程，不要留空。',
        },
      ],
      system,
    );
    if (text.trim()) return text.trim();
  } catch {
    /* 落到 endpoint 直连兜底 */
  }
  const r = await chatWithTools(
    [
      ...messages,
      { role: 'user', content: '请直接给出最终答案，第一行只写结论。' },
    ],
    [],
    endpoint,
    system,
  );
  return r.content.trim();
}

/** ChatFn 只接受 user/assistant 文本消息，这里把工具会话压平成文本 */
function messagesForCheap(messages: ToolMessage[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const text = typeof m.content === 'string' ? m.content : '';
      if (text.trim()) out.push({ role: 'assistant', content: text });
      for (const call of m.tool_calls ?? []) {
        out.push({ role: 'assistant', content: `[调用工具 ${call.function.name} ${call.function.arguments}]` });
      }
      continue;
    }
    if (m.role === 'tool') {
      out.push({ role: 'assistant', content: `[工具结果]\n${typeof m.content === 'string' ? m.content : ''}` });
      continue;
    }
    out.push({ role: 'user', content: typeof m.content === 'string' ? m.content : '' });
  }
  return out;
}

export async function runReAct(options: ReActOptions, cheap: ChatFn): Promise<ReActResult> {
  const { question, endpoint, system, onTool, deadline } = options;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? 8000;
  const toolResultChars = options.toolResultChars ?? 4000;

  const messages: ToolMessage[] = [{ role: 'user', content: question }];
  let steps = 0;
  let toolCalls = 0;
  let searchHits = 0;
  let fetchOk = 0;
  let fetchFailed = 0;
  let lastContent = '';

  while (steps < MAX_STEPS && Date.now() < deadline) {
    steps += 1;
    const res = await chatWithTools(messages, TOOLS, endpoint, system);
    if (res.content.trim()) lastContent = res.content.trim();

    if (res.toolCalls.length === 0) {
      if (res.content.trim()) return { answer: res.content.trim(), steps, toolCalls, searchHits, fetchOk, fetchFailed };
      break;
    }

    // 把模型的调用原样回填，平台据此还原工具事件
    messages.push({ role: 'assistant', content: res.content || null, tool_calls: res.toolCalls });

    for (const call of res.toolCalls) {
      toolCalls += 1;
      const startedAt = Date.now();
      const args = parseArgs(call.function.arguments);
      let text = '';

      if (call.function.name === 'web_search') {
        const query = String(args.query ?? '').trim();
        const limit = Number(args.limit ?? 6) || 6;
        if (!query) {
          text = '缺少 query 参数。';
        } else {
          try {
            const r = await runSearch(query, limit);
            text = r.text;
            searchHits += r.count;
          } catch (err) {
            text = `检索失败：${err instanceof Error ? err.message : String(err)}`;
          }
        }
        onTool({ name: 'web_search', args: { query, limit }, result: text.slice(0, 300), durationMs: Date.now() - startedAt });
      } else if (call.function.name === 'web_fetch') {
        const url = String(args.url ?? '').trim();
        if (!isPublicHttpUrl(url)) {
          text = '只允许抓取公网 http(s) 地址。';
          fetchFailed += 1;
        } else {
          const r = await runFetch(url, fetchTimeoutMs);
          text = r.text;
          if (r.ok) fetchOk += 1;
          else fetchFailed += 1;
        }
        onTool({ name: 'web_fetch', args: { url }, result: text.slice(0, 200), durationMs: Date.now() - startedAt });
      } else {
        text = `未知工具：${call.function.name}`;
      }

      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: text.slice(0, toolResultChars),
      });
    }
  }

  // 步数/时间用尽：强制收敛成答案，绝不交空
  if (lastContent.trim()) {
    return { answer: lastContent, steps, toolCalls, searchHits, fetchOk, fetchFailed };
  }
  const answer = await finalize(messages, system, endpoint, cheap);
  return { answer, steps, toolCalls, searchHits, fetchOk, fetchFailed };
}