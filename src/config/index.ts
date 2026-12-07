import dotenv from 'dotenv';

dotenv.config();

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
