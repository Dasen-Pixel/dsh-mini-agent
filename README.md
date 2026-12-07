# dsh-mini-agent · 最小形态检索 Agent

基于 Express 4 + TypeScript 的后端 Agent，复刻 dsh 的最小形态：
**判断是否需要联网 → web-search 检索 → web-fetch 抓取正文 → 生成带 `[1][2]` 来源标注的回答**。

提供三套入口，互不干扰：

| 入口 | 用途 | 命令 |
| --- | --- | --- |
| 交互式 CLI | 人看过程、演示 | `npm run chat` |
| one-shot CLI | 脚本调用、快速验证 | `tsx src/cli.ts "问题" [--json] [--quiet]` |
| **Harness Bench** | 课程榜单评测（Runner 调用） | `tsx src/bench.ts --baseurl … --key … --work … --outputs … "题目"` |

## 功能清单

| 能力 | 说明 |
| --- | --- |
| web-search | 调用 DeepSeek `/v1/tools/search`，返回标题、链接、摘要 |
| web-fetch | 调用 DeepSeek `/v1/tools/fetch`，网页转 Markdown 正文 |
| 句级上下文压缩 | 按问题给正文句子打 IDF 分，只喂答案所在段落 |
| 搜索结果去重 | 同链接、同稿件转载只留一条，省输入 token |
| 图片直链提取 | 正文 Markdown + 原始 HTML（`og:image` / `<img>`）兜底，仅在题目要图时触发 |
| Cookie 免登录抓取 | DeepSeek fetch 失败时，按域名匹配 `.cookies.json` 自建抓取 |
| 多模态输入 | 题目可带一张或多张图片，按 `image_url` 送入模型 |
| 评测轨迹 trace | 逐条记录 user / tool / assistant，供过程合规性校验 |

## 快速开始

```bash
npm install
cp .env.example .env   # 填入 key
npm run chat
```

`.env` 只需两类配置（易变的密钥统一放 home 目录隐藏文件，不进仓库）：

```env
# 对话模型（Anthropic 兼容端点，零代码切换厂商）
LLM_API_KEY=sk-xxx
LLM_BASE_URL=https://api.deepseek.com/anthropic
LLM_MODEL=deepseek-chat

# 搜索 / 抓取（DeepSeek 官方 tools 接口）
DEEPSEEK_API_KEY=sk-xxx
DEEPSEEK_BASE_URL=https://api.deepseek.com
```

## 命令行

```bash
# 交互模式
npm run chat

# one-shot：答案走 stdout，过程日志走 stderr
npx tsx src/cli.ts "御坂美琴为什么被叫作炮姐"

# 结构化输出
npx tsx src/cli.ts "御坂美琴为什么被叫作炮姐" --json
# → { question, answer, model, plan, sources[], images[], stats }

# 零日志，只输出答案
npx tsx src/cli.ts "问题" --quiet
```

交互模式内置指令：`/search <关键词>`、`/fetch <url>`、`/help`、`/exit`。

## Harness Bench 评测入口

Runner 在本机逐题启动本程序，参数含义：

| 参数 | 含义 |
| --- | --- |
| `--baseurl` | 模型地址，程序自己拼 `/chat/completions`（兼容 `/v1` 前缀） |
| `--key` | 模型令牌，只用于当次请求，不落盘 |
| `--work` | 中间文件目录（写入 `bench-meta.json`） |
| `--outputs` | 产物目录，目录内文件会以相对路径写进 `outputs` |
| 位置参数 | 题目原文，整段作为一个参数，可能含图片链接 |

**输出契约**：成功退出码 0，stdout 只有一个 UTF-8 JSON 对象；日志一律 stderr；凭据与签名参数会先脱敏。

```json
{
  "answer": "杭州（中国浙江省杭州市）。",
  "outputs": [],
  "trace": [
    { "seq": 0, "turn": 1, "time": 1796628015807, "role": "user", "content": "第19届亚运会在哪个城市举办？" },
    { "seq": 1, "turn": 1, "time": 1796628016517, "role": "tool", "content": "search {\"query\":\"第19届亚运会…\",\"results\":5,\"ms\":709}" },
    { "seq": 2, "turn": 1, "time": 1796628017182, "role": "tool", "content": "fetch {\"url\":\"https://…\",\"ok\":true,\"chars\":3403,\"ms\":665}" },
    { "seq": 3, "turn": 1, "time": 1796628018033, "role": "assistant", "content": "杭州（中国浙江省杭州市）。" }
  ]
}
```

评测版与演示版的差别，全部由 `RunAgentOptions` 控制，不改核心循环：

| 维度 | 做法 | 效果 |
| --- | --- | --- |
| 准确率 | 搜索 5 条 + 抓正文 3 篇，抓取量不打折 | 召回不降 |
| 输入 token | 抓到的全文**不整篇喂**，按问题做句级 IDF 打分，多篇合计只喂 1600 字精选段落；摘要压到 300 字；同稿转载去重 | 单题约 2400–2700 输入 token |
| 输出 token | 上限 700，提示词要求「第一行只给答案」 | 简单题 1–6 token |
| 耗时 | 跳过规划调用；3 篇并发抓取；单条抓取 6 秒硬超时 | 1–3 秒常态，慢站也不会挂死 |

榜单按「准确率 → 输入 token → 输出 token → 耗时」排序，这套预算是照排序规则调的，不是随手写的。

句级压缩在 `src/services/context.ts`，纯本地计算：零额外模型调用、零额外 token、零额外网络请求。

## 目录结构

```
src/
├── cli.ts                  # 交互式 + one-shot 命令行入口
├── bench.ts                # Harness Bench 评测入口（stdout 只输出 JSON）
├── cli/ui.ts               # 横幅、Spinner、日志（全部走 stderr）
├── server.ts / app.ts      # HTTP 服务
├── config/                 # 环境变量集中读取
├── controllers/            # 请求解析：search / fetch / chat
├── routes/                 # 路由注册
├── services/
│   ├── index.ts            # 服务层唯一对外出口
│   ├── llm.ts              # 对话模型（Anthropic 协议 + OpenAI /chat/completions + 多模态）
│   ├── search.ts           # DeepSeek Search / Fetch 封装、图片直链提取
│   ├── fetcher.ts          # Cookie 免登录抓取兜底
│   └── agent.ts            # Agent 循环：规划 → 工具 → 作答
├── middlewares/            # 错误处理、404
├── utils/
│   ├── httpClient.ts       # 原生 fetch 封装（超时 / 统一 JSON）
│   └── sanitize.ts         # 凭据与签名链接脱敏
└── types/                  # 公共类型
```

架构约定见 [AGENTS.md](./AGENTS.md)。

## Agent 执行流程

```
用户输入（可能带图片）
   │
   ▼
[规划] 判断 needSearch / needFetch / query     ← 评测版可跳过，直接给检索词
   │
   ├─ web-search (/v1/tools/search) → 5~8 条结果
   │            │
   │      needFetch=true
   │            ▼
   │   web-fetch (/v1/tools/fetch) 并发抓 2~3 条
   │            └─ 失败 → Cookie 自建抓取兜底 → 摘要兜底
   ▼
[作答] 汇总「搜索结果 + 网页正文 + 图片」，输出带 [1][2] 来源的答案
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run chat` | 交互式命令行 |
| `npm run ask` | one-shot 提问 |
| `npm run bench` | Harness Bench 入口 |
| `npm run dev` | 开发模式（tsx 热重载） |
| `npm run build` | 编译到 `dist/` |
| `npm run lint` | ESLint 检查 |

## 说明

- 搜索与抓取按 DeepSeek 官方计费，仅成功请求计费（5 元 / 千次）。
- `.env`、`.cookies.json` 均被 `.gitignore` 排除，请勿提交真实密钥。
