# AGENTS.md

本文件是 `dsh-mini-agent` 的开发约定，所有人和所有 AI 编码工具都必须遵守。

## 1. 模块封闭与对外出口

- **`src/services/index.ts` 是服务层唯一的对外出口。** 新增对外能力时，必须在 `index.ts` 里显式 `export`，上层（controllers / routes / cli / bench）只能从 `./services` 引用，禁止直接深入具体文件。
- 每个模块的依赖只允许放在该模块内部，不得反向依赖上层（`cli.ts`、`bench.ts`、`controllers` 都不能被 `services` 引用），否则会产生架构负债。
- 框架代码不得引用与本模块无关的外部内容。

## 2. 核心逻辑改动边界

- 尽量不改动 Agent 核心循环（`src/services/agent.ts` 的 `runAgentTurn`）。确需改动时，先在此处写明**可改动范围**，再动代码。
- 当前允许扩展的边界：`RunAgentOptions` 增加可选项、常量默认值、提示词文本；不允许改变「规划 → 搜索 → 抓取 → 作答」的四段顺序。

## 3. 入口与输出契约

- 交互式入口：`src/cli.ts`，人可以看过程，装饰日志走 stderr。
- **评测入口：`src/bench.ts`，stdout 只允许输出一个 JSON 对象 `{ answer, outputs, trace }`**，日志一律走 stderr，退出码 0 / 非 0 严格区分成功失败。
- 任何入口都不得把 API Key、签名链接写进 stdout 或日志，脱敏统一走 `src/utils/sanitize.ts`。

## 4. 配置外置

- 密钥、模型名、搜索后端等易变配置**只放在 home 目录的隐藏文件里**（本项目用 `/root/.env`），不写进源码、不提交到 Git。
- 新增配置项时同步更新 `.env.example`，并在 `src/config/index.ts` 集中读取，禁止在业务代码里零散 `process.env.XXX`。

## 5. 提交纪律

- 精确 `git add <文件>`，禁止 `git add .`（家目录混有 `.ssh` / `.vscode-server` 等）。
- 每次提交前必须 `npx tsc --noEmit` 通过。
