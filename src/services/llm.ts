import { config } from '../config';
import { http, HttpError } from '../utils';
import { describeError, diagNote } from '../utils/diag';

/** 对话模型默认超时（生成式回复较慢，普通接口默认 10 秒不够） */
const LLM_TIMEOUT = 60_000;

/**
 * 平台网关的保守生成速率（token/s）：实测 79~139，取 70 留余量。
 * 2026-12-27 实测教训：收尾调用 max_tokens=6000 只剩 39s 时被自己的超时掐断
 * （TimeoutError），平台把该题用量记成「用量异常或尚未结算」→ 409 拒收整题。
 * 所以每次发请求前都按剩余时间把 max_tokens 压到「一定写得完」的档。
 */
const SAFE_TOK_PER_SEC = 70;

/** 在 timeoutMs 内一定写得完的 max_tokens 上限（留 15% 余量）；太小就不该发这次请求 */
function fitMaxTokens(maxTokens: number, timeoutMs: number): number {
  const cap = Math.floor((Math.max(0, timeoutMs) / 1000) * SAFE_TOK_PER_SEC * 0.85);
  return Math.min(maxTokens, cap);
}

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

/** 单次对话调用的可选覆盖参数（收尾阶段用来把超时压在剩余时间之内） */
export interface ChatCallOptions {
  /** 覆盖本次调用的单请求超时（毫秒） */
  timeoutMs?: number;
  /** 本次调用的绝对截止时间戳（毫秒）：不晚于它结束，避免请求还在飞时进程就退出了 */
  deadlineAt?: number;
}

/**
 * 对话模型通道签名。
 * - 默认实现走厂商协议（chatText，Anthropic Messages）
 * - Harness Bench 走 Runner 指定的 OpenAI 接口（chatOpenAI）
 */
export type ChatFn = (messages: ChatMsg[], system?: string, opts?: ChatCallOptions) => Promise<string>;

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
  /** 绝对截止时间戳(ms)：到点后不再发起请求，单次请求的超时也不会跨过它（避免请求还在飞时进程退出） */
  deadlineAt?: number;
  /** 每次调用后的用量回调，用于统计输入 / 输出 token */
  onUsage?: (usage: { prompt: number; completion: number }) => void;
  /**
   * 思考模式开关。平台模型是推理型（deepseek-v4.1-flash）：
   * 复杂收尾题上 reasoning 能把 max_tokens 吃光、正文为空，
   * 这时用 thinking:{type:'disabled'} 关掉思考直接拿结论（实测 0.4s 返回）。
   * 网关若不认这个字段（400/422），postChat 会自动去掉重试，不影响其它调用。
   */
  thinking?: 'disabled' | 'enabled';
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
 * 带 thinking 参数的请求：网关若不认这个字段（400 / 422），
 * 去掉 thinking 原样重试一次 —— 平台网关是否透传该字段尚未确认，必须能自动退回。
 */
async function postChatWithThinkingFallback<T extends OpenAIResponse>(
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  timeout: number,
): Promise<T> {
  try {
    return await http.post<T>(url, payload, { headers, timeout });
  } catch (err) {
    if (
      err instanceof HttpError &&
      (err.status === 400 || err.status === 422) &&
      payload.thinking !== undefined
    ) {
      const { thinking: _thinking, ...rest } = payload;
      diagNote(`POST ${url} 带 thinking 被拒(HTTP ${err.status})，去掉后重试`);
      return await http.post<T>(url, rest, { headers, timeout });
    }
    throw err;
  }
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
  /** 单次请求超时：不超过 timeoutMs，也不跨过 deadlineAt（没设 deadlineAt 就只受 timeoutMs 约束） */
  const requestTimeout = (capMs?: number): number => {
    const cap = endpoint.deadlineAt !== undefined ? endpoint.deadlineAt - Date.now() : Number.POSITIVE_INFINITY;
    return Math.max(600, Math.min(timeout, cap, capMs ?? Number.POSITIVE_INFINITY));
  };
  const urls = candidateUrls(baseUrl);
  const baseTokens = endpoint.maxTokens ?? 1200;
  const budgets = [baseTokens, Math.max(baseTokens * 3, 3200)];

  const body = {
    model,
    temperature: 0.2,
    stream: false,
    ...(endpoint.thinking === 'disabled' ? { thinking: { type: 'disabled' as const } } : {}),
    // tools 为空时不要带 tools / tool_choice：部分网关会把空数组当非法参数
    ...(tools.length > 0 ? { tool_choice: 'auto' as const, tools } : {}),
    messages: [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...messages,
    ],
  };

  let lastError: unknown;
  let reasoningTail = '';
  // 带标签的循环：空响应 → 换下一档预算；出错 → 直接抛，绝不升预算连发失败请求
  outer: for (const budget of budgets) {
    for (const url of urls) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          // 已经到截止时间就不发请求了：发了也只会被超时掐断，白留一条失败记录
          if (endpoint.deadlineAt !== undefined && endpoint.deadlineAt - Date.now() <= 500) {
            throw lastError instanceof Error ? lastError : new Error('已到截止时间，放弃调用');
          }
          // 按剩余时间把 max_tokens 压到写得完的档：请求被自己掐断 → 平台记「用量异常」→ 409 拒收整题
          const timeout = requestTimeout();
          const fit = fitMaxTokens(budget, timeout);
          if (fit < 300) {
            throw lastError instanceof Error ? lastError : new Error('剩余时间不足，跳过模型调用');
          }
          diagNote(`POST ${url} tool-chat model=${model} max_tokens=${fit}${fit < budget ? ` (预算 ${budget}，按 ${Math.round(timeout / 1000)}s 剩余时间压档)` : ''}`);
          const res = await postChatWithThinkingFallback<OpenAIToolResponse>(
            url,
            { ...body, max_tokens: fit },
            headers,
            timeout,
          );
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
          diagNote(`tool-chat ok tools=${toolCalls.length} chars=${content.length} prompt=${res.usage?.prompt_tokens ?? '?'} completion=${res.usage?.completion_tokens ?? '?'}`);
          // 有工具调用就立刻返回；文本空且没工具，才换更大预算重试
          if (toolCalls.length > 0 || content) return { content, toolCalls, reasoning };
          continue outer; // 空响应：换更大预算
        } catch (err) {
          lastError = err;
          diagNote(`tool-chat fail: ${describeError(err)}${err instanceof HttpError && err.status === 400 ? ' | body=' + JSON.stringify(err.body ?? '').slice(0, 400) : ''}`);
          // 403/429 是平台按题发放的额度用尽，换预算也没用：立刻放弃，别把限时耗光
          if (err instanceof HttpError && (err.status === 403 || err.status === 429)) throw err;
          if (err instanceof HttpError && err.status === 404) break; // 试下一个候选地址
          // 网关偶发 5xx（实测遇到过 200ms 内连续 503）：同档预算稍等重试一次，别让一次抖动废掉整轮检索
          if (attempt === 0 && err instanceof HttpError && err.status >= 500) {
            await new Promise<void>((resolve) => setTimeout(resolve, 1500));
            continue;
          }
          // 超时 / 5xx 重试仍失败：立刻抛给上层（runReAct 会带着已收集的资料进收尾），
          // 不要升到更大预算再发一次 —— 只会再挂一次，平台还会把本题用量记成「未知」
          throw err;
        }
      }
    }
  }

  // 不把 reasoning 尾巴当「正文」返回：它只是思考草稿，交上去就是泄题式扣分。
  // 拿不到正文就抛错，由调用方（runReAct 的 try/catch → finalize）决定怎么收尾。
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
 *
 * 「用量未知」的教训（第 2~4 轮跑分实测）：
 * - 平台按题统计用量；只要这一题对模型网关有过失败请求（TimeoutError 超时中止 / 502 / 503），
 *   这题的用量就被记成「未知」。
 * - 平台模型是推理型（deepseek-v4.1-flash），预算会被 reasoning 吃光 → 正文为空。
 *   之前为了拿正文把预算升到 9000 再试：9000 档实测 6 次里 4 次 40s 超时、2 次 5xx，从没产出过正文，
 *   反而把题目送进「用量未知」。
 * 所以这里每档预算只发一次：常规调用拿不到正文 → 只做一次「关思考」的收敛调用（800）；
 * 还拿不到就抛错，由调用方（finalize）回落到同会话候选。绝不加预算连发。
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

  const baseTokens = endpoint.maxTokens ?? 1200;
  const timeout = endpoint.timeoutMs ?? LLM_TIMEOUT;
  /** 单次请求超时：不超过 timeoutMs，也不跨过 deadlineAt（没设 deadlineAt 就只受 timeoutMs 约束） */
  const requestTimeout = (capMs?: number): number => {
    const cap = endpoint.deadlineAt !== undefined ? endpoint.deadlineAt - Date.now() : Number.POSITIVE_INFINITY;
    return Math.max(600, Math.min(timeout, cap, capMs ?? Number.POSITIVE_INFINITY));
  };
  const pastDeadline = (): boolean =>
    endpoint.deadlineAt !== undefined && endpoint.deadlineAt - Date.now() <= 500;
  const urls = candidateUrls(baseUrl);
  const headers = { Authorization: `Bearer ${apiKey}` };
  const models = messages.map((m) => ({ role: m.role, content: m.content }));

  const body = {
    model,
    temperature: 0.2,
    max_tokens: baseTokens,
    stream: false,
    messages: [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...models,
    ],
  };

  let lastError: unknown;
  if (pastDeadline()) throw new Error('已到截止时间，放弃调用');

  for (const url of urls) {
    try {
      // 按剩余时间把 max_tokens 压到写得完的档（超时掐断 → 平台记「用量异常」→ 409 拒收整题）
      const timeout = requestTimeout();
      const fit = fitMaxTokens(baseTokens, timeout);
      if (fit < 300) {
        diagNote(`POST ${url} 剩余时间不足（${Math.round(timeout / 1000)}s），跳过主调用`);
        break;
      }
      diagNote(`POST ${url} model=${model} max_tokens=${fit}${fit < baseTokens ? ` (预算 ${baseTokens}，按 ${Math.round(timeout / 1000)}s 剩余时间压档)` : ''}`);
      const res = await http.post<OpenAIResponse>(url, { ...body, max_tokens: fit }, { headers, timeout });
      diagNote(`POST ${url} ok, usages=${JSON.stringify(res.usage ?? null)}`);
      if (res.usage) {
        endpoint.onUsage?.({
          prompt: res.usage.prompt_tokens ?? 0,
          completion: res.usage.completion_tokens ?? 0,
        });
      }
      const text = extractOpenAIText(res).trim();
      if (text) return text;
      const reasoning = res.choices?.[0]?.message as { reasoning_content?: string } | undefined;
      const tail = (reasoning?.reasoning_content ?? '').trim();
      diagNote(`POST ${url} 文本为空，reasoning ${tail.length} 字`);
      break; // 预算被思考吃光 → 走下面的收敛调用
    } catch (err) {
      lastError = err;
      diagNote(`POST ${url} fail: ${describeError(err)}`);
      if (err instanceof HttpError && err.status === 404) continue;
      // 超时 / 5xx：不再升预算重试（升一档只会再挂一次，还会让本题用量变未知），交给上层兜底
      throw err;
    }
  }

  // 收敛调用：关思考、带 system，明确只给结论（实测 1s 上下出正文）。只发这一次，超时收紧到 20s。
  // 2026-12-26 final2024 热身实测：难题上 800 有时仍被思考吃光（正文 0 字，交「未能确定」），
  // 提到 1600 给足「思考尾巴 + 一行答案」的余量。
  const payload = {
    ...body,
    max_tokens: 1600,
    thinking: { type: 'disabled' as const },
    messages: [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...models,
      { role: 'user' as const, content: '请直接给出最终答案，不要解释推理过程，不要复述思考。' },
    ],
  };
  for (const url of urls) {
    try {
      if (pastDeadline()) break;
      const convTimeout = requestTimeout(20_000);
      const convFit = fitMaxTokens(1600, convTimeout);
      if (convFit < 250) {
        diagNote(`POST ${url} 剩余时间不足（${Math.round(convTimeout / 1000)}s），跳过收敛调用`);
        break;
      }
      diagNote(`POST ${url} 收敛调用(thinking=disabled) max_tokens=${convFit}`);
      const res = await postChatWithThinkingFallback<OpenAIResponse>(
        url,
        { ...payload, max_tokens: convFit },
        headers,
        convTimeout,
      );
      if (res.usage) {
        endpoint.onUsage?.({
          prompt: res.usage.prompt_tokens ?? 0,
          completion: res.usage.completion_tokens ?? 0,
        });
      }
      const text = extractOpenAIText(res).trim();
      const rz = ((res.choices?.[0]?.message as { reasoning_content?: string } | undefined)?.reasoning_content ?? '').trim();
      diagNote(`POST ${url} 收敛调用 ok chars=${text.length} reasoning=${rz.length}`);
      if (text) return text;
    } catch (err) {
      lastError = err;
      diagNote(`POST ${url} 收敛调用 fail: ${describeError(err)}`);
      if (err instanceof HttpError && err.status === 404) continue;
      break;
    }
  }

  // 不把 reasoning 尾巴当答案返回：那是思考草稿，交上去只会泄题式扣分；抛错让调用方走同会话候选兜底。
  throw lastError instanceof Error ? lastError : new Error('模型未返回正文');
}

/**
 * 读图（多模态）调用：把一张图片（data URL）和问题交给 Runner 下发的模型网关。
 * 用途：答案只存在于图片里（榜单名单、折线图、截图）时，让模型直接看图读取。
 * - 走同一个 --baseurl / --key，用量计入本题 onUsage；
 * - 带 thinking=disabled 提速；网关不认该字段会自动去掉重试；
 * - 4xx（如网关不支持 image_url）不重试，直接抛错让上层标注「读图失败」。
 */
export async function visionChat(
  endpoint: OpenAIEndpoint,
  prompt: string,
  imageDataUrl: string,
  opts: { maxTokens?: number; timeoutMs?: number } = {},
): Promise<string> {
  const { baseUrl, apiKey, model } = endpoint;
  if (!baseUrl) throw new Error('缺少 --baseurl 参数');
  if (!apiKey) throw new Error('缺少 --key 参数');
  if (!model) throw new Error('缺少模型名（--model 或 BENCH_MODEL）');
  const urls = candidateUrls(baseUrl);
  const headers = { Authorization: `Bearer ${apiKey}` };
  const timeout = opts.timeoutMs ?? 20_000;
  const maxTokens = opts.maxTokens ?? 900;
  const payload: Record<string, unknown> = {
    model,
    temperature: 0.1,
    max_tokens: maxTokens,
    stream: false,
    thinking: { type: 'disabled' as const },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      },
    ],
  };

  let lastError: unknown;
  for (const url of urls) {
    let attemptTokens = maxTokens;
    const t0 = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const remain = Math.max(1200, timeout - (Date.now() - t0));
        // 同样按剩余时间压档：读图请求被超时掐断也会让平台把本题记成「用量异常」→ 409
        const fit = fitMaxTokens(attemptTokens, remain);
        if (fit < 250) {
          lastError = new Error('剩余时间不足，跳过读图');
          break;
        }
        payload.max_tokens = fit;
        diagNote(`POST ${url} vision-chat model=${model} max_tokens=${fit}${fit < attemptTokens ? ` (预算 ${attemptTokens}，按 ${Math.round(remain / 1000)}s 剩余时间压档)` : ''}`);
        const res = await postChatWithThinkingFallback<OpenAIResponse>(url, payload, headers, remain);
        if (res.usage) {
          endpoint.onUsage?.({
            prompt: res.usage.prompt_tokens ?? 0,
            completion: res.usage.completion_tokens ?? 0,
          });
        }
        const text = extractOpenAIText(res).trim();
        diagNote(`vision-chat ok chars=${text.length}`);
        if (text) return text;
        lastError = new Error('读图返回空正文');
        // 网关的推理型模型偶尔把 max_tokens 全花在思考上、正文为空：把预算翻倍再试一次（只一次）
        if (attemptTokens >= 2400 || Date.now() - t0 > timeout * 0.55) break;
        attemptTokens = Math.min(3000, attemptTokens * 2);
      } catch (err) {
        lastError = err;
        diagNote(`vision-chat fail: ${describeError(err)}`);
        // 网关不支持图片输入（4xx）或限流/5xx：不重试，直接抛给上层标注「读图失败」
        if (err instanceof HttpError && err.status !== 404) throw err;
        break;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('读图调用失败');
}