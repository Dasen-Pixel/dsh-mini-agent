/**
 * 临时代理支持：Runner 会注入带认证的 HTTP_PROXY / HTTPS_PROXY 和临时 CA。
 * Node 内置 fetch 不读代理环境变量，这里用 undici 接管全局 dispatcher。
 *
 * 关键点：实测平台代理只放行「平台模型」这一个目标，搜索/抓取等外部站点经代理会
 * 完全挂死（请求不发出去也不返回），启动预检会因此判「无法验证 HTTPS 连接」。
 * 所以这里用 RouterAgent 分流：
 * - 平台模型主机（ainami/harness，以及 HARNESS_MODEL_HOST）→ 走代理 + 临时 CA
 * - 其他所有主机（api.deepseek.com、api.firecrawl.dev、127.0.0.1:3065 等）→ 直连
 */
import { readFileSync } from 'node:fs';
import { diagNote, describeError } from './diag';

type AnyRecord = Record<string, unknown>;

interface DispatcherLike {
  dispatch(opts: AnyRecord, handler: unknown): boolean;
  close(): Promise<void>;
  destroy(): Promise<void>;
}

interface UndiciModule {
  Dispatcher: new () => DispatcherLike;
  ProxyAgent: new (opts: AnyRecord) => DispatcherLike;
  Agent: new (opts: AnyRecord) => DispatcherLike;
  setGlobalDispatcher: (d: unknown) => void;
}

function hostOf(origin: unknown): string {
  try {
    const raw =
      typeof origin === 'string'
        ? origin
        : origin && typeof (origin as { origin?: string }).origin === 'string'
          ? (origin as { origin: string }).origin
          : String(origin);
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isPlatformHost(host: string): boolean {
  const extra = (process.env.HARNESS_MODEL_HOST || '').toLowerCase().trim();
  if (extra && host === extra) return true;
  return host.includes('ainami.tech') || host.includes('harness-bench') || host === 'bench.local';
}

export function installProxyFromEnv(): void {
  const httpsProxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const httpProxy = process.env.HTTP_PROXY || process.env.http_proxy || '';
  const proxy = httpsProxy || httpProxy;
  if (!proxy) return;

  const caPath = process.env.NODE_EXTRA_CA_CERTS || process.env.SSL_CERT_FILE || '';
  let ca: Buffer | undefined;
  if (caPath) {
    try {
      ca = readFileSync(caPath);
    } catch {
      ca = undefined;
    }
  }

  let undici: UndiciModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    undici = require('undici') as UndiciModule;
  } catch (err) {
    diagNote(`未安装 undici，代理无法启用: ${describeError(err)}`);
    return;
  }

  const tls = ca ? { requestTls: { ca }, proxyTls: { ca } } : {};
  try {
    const proxyAgent = new undici.ProxyAgent({ uri: proxy, ...tls });
    const directAgent = new undici.Agent(ca ? { connect: { ca } } : {});

    class RouterAgent extends undici.Dispatcher {
      override dispatch(opts: AnyRecord, handler: unknown): boolean {
        const host = hostOf(opts.origin);
        const viaProxy = isPlatformHost(host);
        // 分流日志只记一次，避免刷屏
        if (!logged.has(host)) {
          logged.add(host);
          diagNote(`路由 ${host || 'unknown'} → ${viaProxy ? '代理' : '直连'}`);
        }
        return viaProxy
          ? proxyAgent.dispatch(opts, handler)
          : directAgent.dispatch(opts, handler);
      }

      override close(): Promise<void> {
        return Promise.all([proxyAgent.close(), directAgent.close()]).then(() => undefined);
      }

      override destroy(): Promise<void> {
        return Promise.all([proxyAgent.destroy(), directAgent.destroy()]).then(() => undefined);
      }
    }

    const logged = new Set<string>();
    undici.setGlobalDispatcher(new RouterAgent());
    diagNote(`代理已启用（RouterAgent）ca=${ca ? ca.length : 0}B`);
    return;
  } catch (err) {
    diagNote(`RouterAgent 初始化失败: ${describeError(err)}`);
  }
}
