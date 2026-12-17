import { config } from '../config';
import { http, HttpError } from '../utils';
import { describeError, diagNote } from '../utils/diag';

/** 对话模型默认超时（生成式回复较慢，普通接口默认 10 秒不够） */
const LLM_TIMEOUT = 60_000;

/** 文本片段 */
export interface TextPart {
  type: 'text';
  text: string;
}

/** 图片片段：直接给外链，交给模型自己下载 */
export interface ImagePart {
  type: 'image_url';
  image_url: { url: string };
}

export type ContentPart = TextPart | ImagePart;

/** 一条对话消息：纯文本，或「文字 + 图片」的多模态内容 */
export interface ChatMsg {
  role: 'user' | 'assistant';
  content: string | ContentPart[];
}

/**
 * 对话模型通道签名。
 * - 默认实现走厂商协议（chatText，Anthropic Messages）
 * - Harness Bench 走 Runner 指定的 OpenAI 接口（chatOpenAI）
 */
export type ChatFn = (messages: ChatMsg[], system?: string) => Promise<string>;

/** 把多模态消息压平成纯文本，供不支持图片的通道兜底 */
export function flattenContent(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => (part.type === 'text' ? part.text : `[图片] ${part.image_url.url}`))
    .join('\n');
}

/* ------------------------------ Anthropic 协议 ------------------------------ */

/** Anthropic Messages 协议的响应结构（网关按此格式返回） */
interface AnthropicResponse {
  content: Array<{ type: string; text?: string }>;
}

function extractAnthropicText(res: AnthropicResponse): string {
  return res.content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 通过 Anthropic 兼容端点调用对话模型。
 * 配置与 Claude Code 里的 ANTHROPIC_BASE_URL / ANTHROPIC_MODEL 是同一套体系。
 */
export async function chatText(messages: ChatMsg[], system?: string): Promise<string> {
  const { apiKey, baseUrl, model } = config.llm;
  if (!baseUrl) {
    throw new Error('缺少环境变量 LLM_BASE_URL，请先在 .env 中配置');
  }
  if (!apiKey) {
    throw new Error('缺少环境变量 LLM_API_KEY，请先在 .env 中配置');
  }

  const res = await http.post<AnthropicResponse>(
    `${baseUrl}/v1/messages`,
    {
      model,
      max_tokens: 2048,
      system,
      messages: messages.map((m) => ({ role: m.role, content: flattenContent(m.content) })),
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      timeout: LLM_TIMEOUT,
    },
  );

  return extractAnthropicText(res);
}

/* --------------------------- OpenAI chat/completions --------------------------- */

/** Runner（或任意网关）下发的模型端点 */
export interface OpenAIEndpoint {
  /** 形如 https://api.deepseek.com 或 https://gw.example.com/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 输出上限，直接决定输出 token 成本 */
  maxTokens?: number;
  timeoutMs?: number;
  /** 每次调用后的用量回调，用于统计输入 / 输出 token */
  onUsage?: (usage: { prompt: number; completion: number }) => void;
}

interface OpenAIChoice {
  message?: { content?: string | Array<{ type?: string; text?: string }> };
  finish_reason?: string;
}

interface OpenAIResponse {
  choices?: OpenAIChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/**
 * 接口地址候选：
 * 接入文档写的是「--baseurl 拼 /chat/completions」，
 * 但官方端点常见形态是 https://api.deepseek.com + /v1/chat/completions，
 * 这里两个都试，只有 404 才换下一个，避免把真实错误吞掉。
 */
function candidateUrls(baseUrl: string): string[] {
  const base = trimBase(baseUrl);
  const list = [`${base}/chat/completions`];
  if (!/\/v\d+$/.test(base)) list.push(`${base}/v1/chat/completions`);
  return Array.from(new Set(list));
}

/**
 * Runner 不传 --model（模型由平台指定），从 /models 探测可用模型名。
 * 探测失败时回落到配置里的默认名，保证不会因为探测失败整题失败。
 */
export async function resolveModel(baseUrl: string, apiKey: string): Promise<string> {
  const base = trimBase(baseUrl);
  const candidates = [`${base}/models`];
  if (!/\/v\d+$/.test(base)) candidates.push(`${base}/v1/models`);

  for (const url of candidates) {
    try {
      const res = await http.get<{ data?: Array<{ id?: string }> }>(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 10_000,
      });
      const id = (res.data ?? []).map((m) => m.id).find((v): v is string => !!v);
      diagNote(`GET ${url} -> ${String(id ?? 'no-id')}`);
      if (id) return id;
    } catch (err) {
      diagNote(`GET ${url} fail: ${describeError(err)}`);
      // 探测失败不是错误：继续试下一个候选地址
    }
  }
  diagNote(`模型探测全部失败，回落到配置默认 ${config.bench.model}`);
  return config.bench.model;
}

/* ------------------------- 标准 tool-call（function calling） ------------------------- */

/** 模型可调用的工具声明，字段与 OpenAI tools 规范一致 */
export interface ToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** 模型返回的一次工具调用 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** 带工具语义的对话消息（assistant 带 tool_calls，tool 带 tool_call_id） */
export interface ToolMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolChatResult {
  content: string;
  toolCalls: ToolCall[];
  /** 推理型模型的过程文本，仅供排障，不进入答案 */
  reasoning: string;
}

interface OpenAIToolResponse extends OpenAIResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
      tool_calls?: ToolCall[];
      reasoning_content?: string;
    };
    finish_reason?: string;
  }>;
}

function extractToolCalls(res: OpenAIToolResponse): ToolCall[] {
  const raw = res.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is ToolCall => !!c && typeof c.function?.name === 'string')
    .map((c, i) => ({
      id: c.id || `call_${i}`,
      type: 'function' as const,
      function: {
        name: c.function.name,
        arguments:
          typeof c.function.arguments === 'string'
            ? c.function.arguments
            : JSON.stringify(c.function.arguments ?? {}),
      },
    }));
}

/**
 * 带 tools 的对话调用：模型自己决定调不调 web_search / web_fetch。
 * 这是 Harness Bench 认可的标准形态 —— 工具调用必须由模型在对话里发起，
 * 平台才能从请求里还原出「工具 web_search(...)」这种轨迹事件。
 */
export async function chatWithTools(
  messages: ToolMessage[],
  tools: ToolDef[],
  endpoint: OpenAIEndpoint,
  system?: string,
): Promise<ToolChatResult> {
  const { baseUrl, apiKey, model } = endpoint;
  if (!baseUrl) throw new Error('缺少 --baseurl 参数');
  if (!apiKey) throw new Error('缺少 --key 参数');
  if (!model) throw new Error('缺少模型名（--model 或 BENCH_MODEL）');

  const headers = { Authorization: `Bearer ${apiKey}` };
  const timeout = endpoint.timeoutMs ?? LLM_TIMEOUT;
  const urls = candidateUrls(baseUrl);
  const baseTokens = endpoint.maxTokens ?? 1200;
  const budgets = [baseTokens, Math.max(baseTokens * 3, 3200)];

  const body = {
    model,
    temperature: 0.2,
    stream: false,
    // tools 为空时不要带 tools / tool_choice：部分网关会把空数组当非法参数
    ...(tools.length > 0 ? { tool_choice: 'auto' as const, tools } : {}),
    messages: [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...messages,
    ],
  };

  let lastError: unknown;
  let reasoningTail = '';
  for (const budget of budgets) {
    for (const url of urls) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          diagNote(`POST ${url} tool-chat model=${model} max_tokens=${budget}`);
          const res = await http.post<OpenAIToolResponse>(url, { ...body, max_tokens: budget }, {
            headers,
            timeout,
          });
          if (res.usage) {
            endpoint.onUsage?.({
              prompt: res.usage.prompt_tokens ?? 0,
              completion: res.usage.completion_tokens ?? 0,
            });
          }
          const toolCalls = extractToolCalls(res);
          const content = extractOpenAIText(res).trim();
          const reasoning = (res.choices?.[0]?.message?.reasoning_content ?? '').trim();
          if (reasoning) reasoningTail = reasoning;
          diagNote(`tool-chat ok tools=${toolCalls.length} chars=${content.length}`);
          // 有工具调用就立刻返回；文本空且没工具，才换更大预算重试
          if (toolCalls.length > 0 || content) return { content, toolCalls, reasoning };
          break; // 空响应：换更大预算
        } catch (err) {
          lastError = err;
          diagNote(`tool-chat fail: ${describeError(err)}`);
          // 403/429 是平台按题发放的额度用尽，换预算也没用：立刻放弃，别把限时耗光
          if (err instanceof HttpError && (err.status === 403 || err.status === 429)) throw err;
          if (err instanceof HttpError && err.status === 404) break;
          // 网关偶发 5xx（实测遇到过 200ms 内连续 503）：稍等原样再试一次，别让一次抖动废掉整轮检索
          if (attempt === 0 && err instanceof HttpError && err.status >= 500) {
            await new Promise<void>((resolve) => setTimeout(resolve, 1200));
            continue;
          }
          break;
        }
      }
    }
  }

  if (reasoningTail) return { content: reasoningTail.slice(-400), toolCalls: [], reasoning: reasoningTail };
  throw lastError instanceof Error ? lastError : new Error('模型接口不可用');
}

function extractOpenAIText(res: OpenAIResponse): string {
  const content = res.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

/**
 * 走 OpenAI 兼容的 /chat/completions，支持「文字 + 图片」多模态输入。
 * Harness Bench 场景下，模型与令牌都由 Runner 通过 --baseurl / --key 下发。
 */
export async function chatOpenAI(
  messages: ChatMsg[],
  system: string | undefined,
  endpoint: OpenAIEndpoint,
): Promise<string> {
  const { baseUrl, apiKey, model } = endpoint;
  if (!baseUrl) throw new Error('缺少 --baseurl 参数');
  if (!apiKey) throw new Error('缺少 --key 参数');
  if (!model) throw new Error('缺少模型名（--model 或 BENCH_MODEL）');

  const body = {
    model,
    temperature: 0.2,
    max_tokens: endpoint.maxTokens ?? 1200,
    stream: false,
    messages: [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ],
  };

  // 平台模型是推理型（deepseek-v4.1-flash）：max_tokens 会被 reasoning 吃掉，
  // 文本为空时逐档放宽预算重试；仍为空则再做一次「只给结论」的收敛调用。
  const baseTokens = endpoint.maxTokens ?? 1200;
  const budgets = [baseTokens, Math.max(baseTokens * 3, 3200)];

  const models = messages.map((m) => ({ role: m.role, content: m.content }));
  const headers = { Authorization: `Bearer ${apiKey}` };
  const timeout = endpoint.timeoutMs ?? LLM_TIMEOUT;
  const urls = candidateUrls(baseUrl);

  let lastError: unknown;
  let reasoningTail = '';
  for (let bi = 0; bi < budgets.length; bi += 1) {
    for (const url of urls) {
      try {
        const payload = { ...body, max_tokens: budgets[bi] };
        diagNote(`POST ${url} model=${model} max_tokens=${payload.max_tokens}`);
        const res = await http.post<OpenAIResponse>(url, payload, { headers, timeout });
        diagNote(`POST ${url} ok, usages=${JSON.stringify(res.usage ?? null)}`);
        if (res.usage) {
          endpoint.onUsage?.({
            prompt: res.usage.prompt_tokens ?? 0,
            completion: res.usage.completion_tokens ?? 0,
          });
        }
        const text = extractOpenAIText(res).trim();
        if (!text) {
          const reasoning = res.choices?.[0]?.message as { reasoning_content?: string } | undefined;
          reasoningTail = (reasoning?.reasoning_content ?? '').trim() || reasoningTail;
          diagNote(`POST ${url} 文本为空，reasoning ${reasoningTail.length} 字`);
          break; // 换更大预算
        }
        return text;
      } catch (err) {
        lastError = err;
        diagNote(`POST ${url} fail: ${describeError(err)}`);
        if (err instanceof HttpError && err.status === 404) continue;
        break; // 额度不够：换更大预算重试
      }
    }
  }

  // 最后一招：明确要求「只输出结论」，预算给小，逼它先说答案
  for (const url of urls) {
    try {
      const payload = {
        ...body,
        max_tokens: 500,
        messages: [
          ...models,
          { role: 'user' as const, content: '请直接给出最终答案，不要解释推理过程，不要复述思考。' },
        ],
      };
      diagNote(`POST ${url} 收敛调用`);
      const res = await http.post<OpenAIResponse>(url, payload, { headers, timeout });
      if (res.usage) {
        endpoint.onUsage?.({
          prompt: res.usage.prompt_tokens ?? 0,
          completion: res.usage.completion_tokens ?? 0,
        });
      }
      const text = extractOpenAIText(res).trim();
      if (text) return text;
      break;
    } catch (err) {
      lastError = err;
      diagNote(`POST ${url} 收敛调用 fail: ${describeError(err)}`);
      if (err instanceof HttpError && err.status === 404) continue;
      break;
    }
  }

  if (reasoningTail) {
    // 兜底：只取推理尾巴里最后一个完整句子，避免把半截思考当答案
    const lines = reasoningTail.split(/[\n。]/).map((s) => s.trim()).filter(Boolean);
    const last = lines.slice(-2).join('。');
    return last.slice(-400);
  }

  throw lastError instanceof Error ? lastError : new Error('模型接口不可用');
}
