# dsh-backend · 最小形态 Agent（web-search + web-fetch）

基于 Express 4 + TypeScript 的后端 Agent 骨架，复刻 dsh 的最小形态：
**模型先判断是否需要联网 → 调用 web-search 检索 → 按需调用 web-fetch 抓取网页正文 → 生成带来源标注的回答**。

支持两种调用方式：命令行对话（`npm run chat`）与 HTTP 接口（`/api/search`、`/api/fetch`、`/api/chat`）。

## 功能清单

| 能力 | 说明 | 入口 |
| --- | --- | --- |
| web-search | 调用 DeepSeek `/v1/tools/search` 检索网页，返回标题、链接、摘要 | CLI `/search`、`POST /api/search` |
| web-fetch | 调用 DeepSeek `/v1/tools/fetch` 抓取网页，转为 Markdown 正文 | CLI `/fetch`、`POST /api/fetch` |
| 最小 Agent 循环 | 两段式：规划（是否搜索、是否抓取）→ 执行工具 → 作答 | CLI 直接提问、`POST /api/chat` |

## 快速开始

```bash
npm install
cp .env.example .env   # 填入下面两个 key
npm run chat           # 命令行对话
```

`.env` 需要两项：

```env
# 对话模型（Anthropic Messages 协议，走中转网关）
LLM_API_KEY=sk-xxx
LLM_BASE_URL=http://8.148.145.113:3000
LLM_MODEL=deepseek-v4.1-flash

# 搜索 / 抓取（DeepSeek 官方 tools 接口）
DEEPSEEK_API_KEY=sk-xxx
DEEPSEEK_BASE_URL=https://api.deepseek.com
```

## 命令行演示

```bash
npm run chat
```

```
> 帮我查一下 DeepSeek 网页抓取接口怎么计费，要具体价格

● web-search {"query":"DeepSeek tools fetch 计费"}
▶ web-search · 1203 ms · 5 条结果 · deepseek
● web-fetch {"url":["https://api-docs.deepseek.com/..."]}
▶ web-fetch · 860 ms · 4213 字 · https://api-docs.deepseek.com/...
------------------------------------------------------------
（模型基于搜索结果与网页正文作答，并标注 [1] [2] 来源）
```

CLI 内置指令：

- `/search <关键词>`：只调用 web-search
- `/fetch <url>`：只调用 web-fetch
- `/help`、`/exit`

## HTTP 接口

```bash
# 健康检查
curl http://localhost:3000/api/health

# web-search
curl -X POST http://localhost:3000/api/search \
  -H "Content-Type: application/json" \
  -d '{"query":"DeepSeek tools fetch 计费","count":5}'

# web-fetch
curl -X POST http://localhost:3000/api/fetch \
  -H "Content-Type: application/json" \
  -d '{"url":"https://api-docs.deepseek.com/zh-cn/guides/search/"}'

# 最小 Agent 对话（两段式）
curl -X POST http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"今天杭州天气怎么样"}'
```

## 目录结构

```
src/
├── cli.ts                  # 命令行对话入口（npm run chat）
├── server.ts / app.ts      # HTTP 服务
├── config/                 # 环境变量集中读取
├── controllers/            # 请求解析：search / fetch / chat
├── routes/                 # 路由注册
├── services/
│   ├── llm.ts              # 对话模型（Anthropic Messages 协议）
│   ├── search.ts           # DeepSeek Search / Fetch 封装
│   └── agent.ts            # 最小 Agent 循环：规划 → 工具 → 作答
├── middlewares/            # 错误处理、404
├── utils/httpClient.ts     # 原生 fetch 封装（超时 / 统一 JSON / 错误抛出）
└── types/                  # 公共类型
```

## Agent 执行流程

```
用户输入
   │
   ▼
[规划] LLM 判断 needSearch / needFetch / query
   │
   ├─ needSearch=true → web-search (/v1/tools/search) → 搜索结果 1~5 条
   │                                            │
   │                                    needFetch=true
   │                                            ▼
   │                       web-fetch (/v1/tools/fetch) 抓取前 1~3 条
   ▼                                            │
[作答] LLM 汇总「搜索结果 + 网页正文」，标注 [1][2] 来源输出
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run chat` | 命令行 Agent 对话 |
| `npm run dev` | 开发模式（tsx 热重载） |
| `npm run build` | 编译到 `dist/` |
| `npm run lint` | ESLint 检查 |

## 说明

- 搜索与抓取按 DeepSeek 官方计费，仅成功请求计费（Search / Fetch 均为 5 元 / 千次）。
- `.env` 已被 `.gitignore` 排除，请勿提交真实密钥。
