/**
 * Harness Bench 标准入口。
 *
 * 由 Runner 在本地逐题启动：
 *   tsx src/bench.ts --baseurl <模型地址> --key <令牌> --work <中间目录> --outputs <产物目录> "题目原文"
 *
 * 约定（接入文档）：
 * - 成功时以状态码 0 退出，stdout 只写一个 UTF-8 JSON 对象：{ answer, outputs, trace }
 * - 日志一律走 stderr
 * - 输出与日志中不得出现凭据、带签名的链接
 */
import fs from 'node:fs';
import path from 'node:path';
import { runAgentTurn, type AgentEvent } from './services/agent';
import { chatOpenAI, type ChatFn } from './services/llm';
import { redact, registerSecret, sanitizeUrl } from './utils';

type TraceRole = 'user' | 'assistant' | 'tool';

interface TraceEntry {
  seq: number;
  turn: number;
  time: number;
  role: TraceRole;
  content: string;
}

interface BenchArgs {
  baseUrl: string;
  key: string;
  work: string;
  outputs: string;
  model: string;
  question: string;
}

/** Runner 明确下发的四个参数 */
const KNOWN_FLAGS = new Set(['baseurl', 'key', 'work', 'outputs', 'model']);

function parseArgs(argv: string[]): BenchArgs {
  const flags = new Map<string, string>();
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const matched = /^--([A-Za-z0-9_-]+)(?:=(.*))?$/.exec(token);
    if (!matched) {
      rest.push(token);
      continue;
    }
    const name = matched[1].toLowerCase();
    const value = matched[2];
    if (!KNOWN_FLAGS.has(name)) {
      // 未知开关（可能是 Runner 自己的标记）直接忽略，不当成题目内容
      continue;
    }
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
    work: flags.get('work') ?? '',
    outputs: flags.get('outputs') ?? '',
    model: flags.get('model') || process.env.BENCH_MODEL || 'deepseek-chat',
    question: rest.join(' ').trim(),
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

/** 把题目压成检索词：去掉图片、链接与客套话 */
function buildQuery(prompt: string): string {
  const cleaned = prompt
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/请(你)?(帮我)?(搜索一下|搜索|查一下|查询|检索|找一下|找找)/g, ' ')
    .replace(/[「」“”"'`]/g, '')
    .replace(/[（）()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const query = cleaned.length > 80 ? cleaned.slice(0, 80) : cleaned;
  return query || prompt.slice(0, 80);
}

/** 产物目录里的文件，返回相对路径（统一用 / 分隔） */
function listOutputs(dir: string): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return files;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2));

  // 令牌一旦登记，后续所有日志与输出都会被替换成 ***
  registerSecret(args.key);

  if (!args.question) {
    process.stderr.write('[bench] 缺少题目参数\n');
    process.exitCode = 1;
    return;
  }
  if (args.work) fs.mkdirSync(args.work, { recursive: true });
  if (args.outputs) fs.mkdirSync(args.outputs, { recursive: true });

  const trace: TraceEntry[] = [];
  let seq = 0;
  const push = (role: TraceRole, content: string): void => {
    trace.push({ seq: seq++, turn: 1, time: Date.now(), role, content: redact(content) });
  };

  push('user', args.question);

  const promptImages = extractPromptImages(args.question);
  const query = buildQuery(args.question);

  const llm: ChatFn = (messages, system) =>
    chatOpenAI(messages, system, {
      baseUrl: args.baseUrl,
      apiKey: args.key,
      model: args.model,
      maxTokens: 1200,
    });

  // 把检索动作如实写进 trace：评测会同时校验结果准确性与轨迹合规性
  const onEvent = (event: AgentEvent): void => {
    if (event.type === 'search:done') {
      push(
        'tool',
        'search ' +
          JSON.stringify({
            query: event.meta.query,
            provider: event.meta.provider,
            results: event.meta.resultCount,
            ms: event.meta.durationMs,
          }),
      );
    } else if (event.type === 'fetch:done') {
      push(
        'tool',
        'fetch ' +
          JSON.stringify({
            url: sanitizeUrl(event.meta.url),
            ok: event.meta.ok,
            chars: event.meta.chars,
            via: event.meta.via ?? '',
            ms: event.meta.durationMs,
            error: event.meta.error ? event.meta.error.slice(0, 200) : undefined,
          }),
      );
    }
  };

  const turn = await runAgentTurn(args.question, {
    llm,
    skipPlan: true,
    queryHint: query,
    defaultFetchCount: 3,
    maxResults: 5,
    maxPageChars: 3000,
    maxSnippetChars: 500,
    images: promptImages,
    onEvent,
    extraSystem:
      '本题为自动评测：第一行必须是可直接比对的最终答案（数值、名称或一句结论），不要复述问题；依据最多 3 条，不要输出链接清单。',
  });

  const answer = turn.answer.trim();
  push('assistant', answer);

  const outputs = listOutputs(args.outputs);

  process.stdout.write(JSON.stringify({ answer, outputs, trace }) + '\n');

  if (args.work) {
    const meta = {
      question: redact(args.question),
      query,
      model: args.model,
      elapsedMs: Date.now() - startedAt,
      resultCount: turn.search?.resultCount ?? 0,
      fetchOk: turn.fetchStats.ok,
      fetchFailed: turn.fetchStats.failed,
      promptImages: promptImages.length,
      answerChars: answer.length,
      outputs,
    };
    fs.writeFileSync(
      path.join(args.work, 'bench-meta.json'),
      JSON.stringify(meta, null, 2),
      'utf8',
    );
    process.stderr.write(`[bench] 完成，总耗时 ${Date.now() - startedAt}ms\n`);
  }

  process.exitCode = 0;
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[bench] 运行失败: ${redact(message)}\n`);
  process.exitCode = 1;
});
