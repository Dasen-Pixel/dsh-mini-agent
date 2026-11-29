import dotenv from 'dotenv';

dotenv.config();

/**
 * 集中管理环境变量，避免在代码各处散落 process.env 读取。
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
    baseUrl: process.env.LLM_BASE_URL ?? 'http://8.148.145.113:3000',
    model: process.env.LLM_MODEL ?? 'deepseek-v4.1-flash',
  },
};
