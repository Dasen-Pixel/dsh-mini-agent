import { config } from '../config';
import { http } from '../utils';

/** 对话模型默认超时（生成式回复较慢，普通接口默认 10 秒不够） */
const LLM_TIMEOUT = 60_000;

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

/** Anthropic Messages 协议的响应结构（网关按此格式返回） */
interface AnthropicResponse {
  content: Array<{ type: string; text?: string }>;
}

function extractText(res: AnthropicResponse): string {
  return res.content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 通过 NewAPI 中转网关调用对话模型（Anthropic Messages 协议）。
 * 网关配置与 Claude Code 里的 ANTHROPIC_BASE_URL / ANTHROPIC_MODEL 是同一套体系。
 */
export async function chatText(messages: Message[], system?: string): Promise<string> {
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
      messages,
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

  return extractText(res);
}