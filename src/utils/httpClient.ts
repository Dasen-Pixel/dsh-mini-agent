/**
 * 基于 Node 18+ 内置 fetch 的轻量 HTTP 客户端。
 * - 零依赖，无需额外安装任何包
 * - 自动 JSON 序列化请求体 / 反序列化响应体
 * - 支持查询参数、超时（默认 10s）、自定义 headers
 */
import { describeError, diagNote } from './diag';

export interface HttpRequestOptions {
  /** 自定义请求头 */
  headers?: Record<string, string>;
  /** 查询参数，会序列化到 URL 上 */
  params?: Record<string, string | number | boolean | undefined>;
  /** 超时时间（毫秒），默认 10000 */
  timeout?: number;
  /** 自定义取消信号，传入后优先于 timeout */
  signal?: AbortSignal;
}

/** 非 2xx 响应抛出的错误，携带状态码与响应体 */
export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, statusText: string, body: unknown) {
    super(`HTTP ${status}: ${statusText}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

const DEFAULT_TIMEOUT = 10_000;

function buildUrl(url: string, params?: HttpRequestOptions['params']): string {
  if (!params) return url;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      search.append(key, String(value));
    }
  }
  const qs = search.toString();
  if (!qs) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${qs}`;
}

function buildHeaders(
  body: unknown,
  headers?: Record<string, string>,
): Record<string, string> {
  const hasContentType = Object.keys(headers ?? {}).some(
    (key) => key.toLowerCase() === 'content-type',
  );
  const defaults: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined && !hasContentType) {
    defaults['Content-Type'] = 'application/json';
  }
  return { ...defaults, ...headers };
}

async function request<T>(
  method: string,
  url: string,
  body?: unknown,
  options: HttpRequestOptions = {},
): Promise<T> {
  const { timeout = DEFAULT_TIMEOUT, params, headers, signal } = options;

  const finalUrl = buildUrl(url, params);
  let host = '';
  try {
    host = new URL(finalUrl).host;
  } catch {
    host = 'bad-url';
  }
  diagNote(`HTTP ${method} ${host} …`);
  try {
    const response = await fetch(finalUrl, {
      method,
      headers: buildHeaders(body, headers),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(timeout),
    });

    const contentType = response.headers.get('content-type') ?? '';
    const data: unknown = contentType.includes('application/json')
      ? await response.json()
      : await response.text();

    diagNote(`HTTP ${method} ${host} -> ${response.status}`);
    if (!response.ok) {
      throw new HttpError(response.status, response.statusText, data);
    }
    return data as T;
  } catch (err) {
    if (!(err instanceof HttpError)) diagNote(`HTTP ${method} ${host} 失败: ${describeError(err)}`);
    throw err;
  }
}

/** 对外暴露的 HTTP 客户端，按 HTTP 方法调用 */
export const http = {
  get: <T>(url: string, options?: HttpRequestOptions) =>
    request<T>('GET', url, undefined, options),
  post: <T>(url: string, body?: unknown, options?: HttpRequestOptions) =>
    request<T>('POST', url, body, options),
  put: <T>(url: string, body?: unknown, options?: HttpRequestOptions) =>
    request<T>('PUT', url, body, options),
  patch: <T>(url: string, body?: unknown, options?: HttpRequestOptions) =>
    request<T>('PATCH', url, body, options),
  del: <T>(url: string, options?: HttpRequestOptions) =>
    request<T>('DELETE', url, undefined, options),
};