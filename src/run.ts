/**
 * Harness Bench Runner 入口（协议见平台「接入 Agent」文档）。
 *
 * Runner 逐题启动本程序，参数固定为 6 个：
 *   <程序> --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
 *
 * 约定：
 * - 日志一律写 stderr；stdout 只输出一对 <hb_result> / </hb_result> 包裹的 JSON
 * - JSON 三个字段缺一不可：answer / outputs / trace
 * - trace 必须是本机绝对路径的 .jsonl 文件，每行一个完整对象，至少一条
 * - 输出与轨迹里不得出现凭据与带签名的链接
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { runAgentTurn, type AgentEvent } from './services/agent';
import { chatOpenAI, resolveModel, type ChatFn } from './services/llm';
import { redact, registerSecret, sanitizeUrl } from './utils';

type TraceRole = 'system' | 'user' | 'context' | 'assistant' | 'tool';

/** 严格校验：tool 记录只写 name / arguments / result，其余角色只写 content */
interface TraceRecord {
  seq: number;
  turn: number;
  time: number;
  role: TraceRole;
  content?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  result?: string;
  end_time?: number;
}

interface RunnerArgs {
  baseUrl: string;
  key: string;
  model: string;
  prompt: string;
}

/** Runner 下发的开关 */
const KNOWN_FLAGS = new Set(['baseurl', 'key', 'model']);

/**
 * 外层 exe 包装器会把原始 argv 写成 UTF-8 JSON 并设置 DSH_ARGV_FILE。
 * 题干里可能含引号和换行，走命令行会经历多层转义，读文件最稳。
 */
function readArgvFromFile(): string[] | null {
  const file = process.env.DSH_ARGV_FILE;
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return null;
  }
}

function parseArgs(argv: string[]): RunnerArgs {
  const flags = new Map<string, string>();
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const matched = /^--([A-Za-z0-9_-]+)(?:=(.*))?$/.exec(token);
    if (!matched) {
      // 固定子命令 prompt 不是题目内容
      if (token !== 'prompt') rest.push(token);
      continue;
    }
    const name = matched[1].toLowerCase();
    const value = matched[2];
    if (!KNOWN_FLAGS.has(name)) continue;
    if (value !== undefined) {
      flags.set(name, value);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags.set(name, argv[++i]);
    } else {
      flags.set(name, '');
    }
  }

  return {
    baseUrl: flags.get('baseurl') ?? '',
    key: flags.get('key') ?? '',
    model: flags.get('model') || config.bench.model,
    prompt: rest.join(' ').trim(),
  };
}

/** 题目里可能夹带图片：Markdown 图片语法 + 常见图片后缀的外链 */
function extractPromptImages(prompt: string): string[] {
  const found = new Set<string>();

  const mdRe = /!\[[^\]]*\]\(\s*([^)\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(prompt)) !== null) found.add(m[1]);

  const urlRe = /https?:\/\/[^\s)\]"'，。]+\.(?:png|jpe?g|gif|webp|bmp)(?:\?[^\s)\]"'，。]*)?/gi;
  while ((m = urlRe.exec(prompt)) !== null) found.add(m[0]);

  return Array.from(found);
}

/** 题目是否明确要图：只有要图才额外抓原始 HTML 找图片直链 */
function needsImages(prompt: string): boolean {
  return /图片|配图|照片|实拍|截图|截屏|画面|海报|logo|图标|image|photo|picture|screenshot/i.test(
    prompt,
  );
}

/** 把题目压成检索词：去掉图片、链接与客套话 */
function buildQuery(prompt: string): string {
  const cleaned = prompt
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/请(你)?(帮我)?(搜索一下|搜索|查一下|查询|检索|找一下|找找)/g, ' ')
    .replace(/[「」“”"'`]/g, ' ')
    .replace(/[（）()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const query = cleaned.length > 80 ? cleaned.slice(0, 80) : cleaned;
  return query || prompt.slice(0, 80);
}

/** 找答案里提到的产物文件名，把本题真实生成的文件报给平台 */
function collectOutputs(dir: string, startedAt: number, traceFile: string, answer: string) {
  const out: Array<{ path: string; content: string }> = [];
  if (!fs.existsSync(dir)) return out;
  const traceAbs = path.resolve(traceFile);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    if (path.resolve(full) === traceAbs) continue;
    if (entry.name.startsWith('.') || entry.name.endsWith('.meta.json')) continue;
    if (full === traceAbs) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    // 只提交本题运行期间写出的文件，避免把 Runner 自己的文件当产物
    if (stat.mtimeMs + 1000 < startedAt) continue;
    if (stat.size === 0) continue;
    const mentioned = answer.includes(entry.name);
    out.push({
      path: entry.name,
      content: mentioned ? `本题生成的产物：${entry.name}` : entry.name,
    });
  }
  return out;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const args = parseArgs(readArgvFromFile() ?? process.argv.slice(2));

  // 凭据一旦登记，后续所有日志与输出都会被替换成 ***
  registerSecret(args.key);

  if (!args.prompt) {
    process.stderr.write('[agent] 缺少 prompt 子命令后的题干\n');
    process.exitCode = 1;
    return;
  }

  const cwd = process.cwd();
  const traceFile = path.join(cwd, 'agent-trace.jsonl');
  const records: TraceRecord[] = [];
  let seq = 0;
  const next = (): number => seq++;

  const pushText = (role: TraceRole, content: string): void => {
    records.push({ seq: next(), turn: 1, time: Date.now(), role, content: redact(content) });
  };
  const pushTool = (
    name: string,
    toolArgs: Record<string, unknown>,
    result: string,
    endTime: number,
  ): void => {
    records.push({
      seq: next(),
      turn: 1,
      time: Date.now(),
      role: 'tool',
      name,
      arguments: toolArgs,
      result: redact(result),
      end_time: endTime,
    });
  };

  pushText('user', args.prompt);

  const promptImages = extractPromptImages(args.prompt);
  const query = buildQuery(args.prompt);

  const usage = { prompt: 0, completion: 0 };
  const model = args.model || (await resolveModel(args.baseUrl, args.key));

  const llm: ChatFn = (messages, system) =>
    chatOpenAI(messages, system, {
      baseUrl: args.baseUrl,
      apiKey: args.key,
      model,
      maxTokens: 700,
      onUsage: (u) => {
        usage.prompt += u.prompt;
        usage.completion += u.completion;
      },
    });

  // 检索动作如实写进轨迹：评测会同时校验答案准确性与轨迹合规性
  const onEvent = (event: AgentEvent): void => {
    if (event.type === 'search:done') {
      const meta = event.meta;
      pushTool(
        'search',
        { query: meta.query, provider: meta.provider, limit: meta.resultCount },
        `raw=${meta.rawCount} results=${meta.resultCount} ms=${meta.durationMs}`,
        Date.now(),
      );
    } else if (event.type === 'fetch:done') {
      const meta = event.meta;
      pushTool(
        'fetch_page',
        { url: sanitizeUrl(meta.url) },
        meta.ok
          ? `ok chars=${meta.chars} via=${meta.via ?? ''} ms=${meta.durationMs}`
          : `failed ${meta.error ? meta.error.slice(0, 160) : ''} ms=${meta.durationMs}`,
        Date.now(),
      );
    }
  };

  const turn = await runAgentTurn(args.prompt, {
    llm,
    skipPlan: true,
    queryHint: query,
    defaultFetchCount: 3,
    maxResults: 5,
    maxPageChars: 4000,
    fetchTimeoutMs: 6000,
    needImages: needsImages(args.prompt),
    passageChars: 1600,
    maxSnippetChars: 300,
    images: promptImages,
    onEvent,
    extraSystem:
      '自动评测：第一行只写可直接比对的最终答案，不要解释、不要复述问题；依据最多 2 条。',
  });

  const answer = turn.answer.trim().slice(0, 1_000_000);
  pushText('assistant', answer);

  // 轨迹落盘：UTF-8，每行一个完整对象，不允许空行
  fs.writeFileSync(
    traceFile,
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );

  const outputs = collectOutputs(cwd, startedAt, traceFile, answer);

  const payload = {
    answer,
    outputs,
    trace: path.resolve(traceFile),
  };

  // stdout 只出现这一块：标记外的内容会被 Runner 忽略，但这里保持纯净
  process.stdout.write(`<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`);

  process.stderr.write(
    `[agent] ${JSON.stringify({
      model,
      elapsedMs: Date.now() - startedAt,
      promptTokens: usage.prompt,
      completionTokens: usage.completion,
      search: turn.search?.resultCount ?? 0,
      fetchOk: turn.fetchStats.ok,
      fetchFailed: turn.fetchStats.failed,
      outputs: outputs.length,
    })}\n`,
  );

  process.exitCode = 0;
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[agent] 运行失败: ${redact(message)}\n`);
  process.exitCode = 1;
});
