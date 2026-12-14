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
