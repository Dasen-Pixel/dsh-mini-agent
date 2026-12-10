import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

/**
 * Runner 在每题的临时目录里启动 Agent，cwd 里没有 .env。
 * 依次尝试：显式指定 → 当前目录 → 仓库根目录（src/config 与 dist/config 上两级都指向根）。
 */
const envCandidates = [
  process.env.DSH_ENV_FILE,
  path.resolve(process.cwd(), '.env'),
  path.resolve(__dirname, '../../.env'),
].filter((p): p is string => typeof p === 'string' && p !== '');

const envFile = envCandidates.find((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});
if (envFile) dotenv.config({ path: envFile });

/** 搜索后端名：deepseek = 官方 /v1/tools/search，agent2api = 自建网关聚合，firecrawl = 带 markdown 正文的网页搜索 */
export type SearchBackend = 'deepseek' | 'agent2api' | 'firecrawl';

function parseBackends(raw: string | undefined): SearchBackend[] {
  const defaults: SearchBackend[] = ['agent2api', 'deepseek'];
  if (!raw) return defaults;
  const list = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is SearchBackend => s === 'deepseek' || s === 'agent2api' || s === 'firecrawl');
  return list.length > 0 ? list : defaults;
}

/**
 * 集中管理环境变量，避免在代码各处散落 process.env 读取。
 * 密钥这类易变配置只放 home 目录的隐藏文件（.env），不进仓库。
 */
export const config = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV ?? 'development',
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com',
  },
  /** Agent2API 自建网关：聚合 Tavily / WorkBuddy 等搜索来源 */
  agent2api: {
    apiKey: process.env.A2A_API_KEY ?? '',
    baseUrl: (process.env.A2A_BASE_URL ?? 'http://127.0.0.1:3065').replace(/\/+$/, ''),
  },
  /** 搜索后端编排：默认两路并行，任一路失败不影响出结果 */
  search: {
    backends: parseBackends(process.env.SEARCH_BACKENDS),
    /** parallel = 并发取并集后去重；fallback = 按顺序取第一个有结果的 */
    mode: (process.env.SEARCH_MODE ?? 'parallel') === 'fallback' ? 'fallback' : 'parallel',
  },
  /** Firecrawl：搜索即带整页 markdown，财报表格这类“只有 PDF 里才有”的数字靠它 */
  firecrawl: {
    apiKey: process.env.FIRECRAWL_API_KEY ?? '',
    baseUrl: (process.env.FIRECRAWL_BASE_URL ?? 'https://api.firecrawl.dev/v2').replace(/\/+$/, ''),
  },
  llm: {
    apiKey: process.env.LLM_API_KEY ?? '',
    baseUrl: process.env.LLM_BASE_URL ?? 'https://api.deepseek.com/anthropic',
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
  },
  /** Harness Bench 评测时的默认模型名（Runner 未传 --model 时使用） */
  bench: {
    model: process.env.BENCH_MODEL ?? 'deepseek-chat',
  },
};
