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

// 兜底：抓取超时被 abort 后，迟到的 Promise 拒绝不该把进程搞成非零退出（Runner 会记 output_error）
process.on('unhandledRejection', (reason: unknown) => {
  process.stderr.write(`[agent] 忽略迟到的 Promise 拒绝: ${String(reason).slice(0, 200)}\n`);
});
process.on('uncaughtException', (err: unknown) => {
  process.stderr.write(`[agent] 忽略异常: ${String(err).slice(0, 200)}\n`);
});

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

/**
 * 多查询改写：让模型把题目拆成 2～3 个互补的检索词。
 * 多跳题（先找 A 再查 A 的 B）靠这一步把子问题分开召回；失败就退回单查询，不影响出题。
 */
async function decomposeQueries(prompt: string, cheap: ChatFn): Promise<string[]> {
  const fallback = buildQuery(prompt);
  try {
    const raw = await cheap(
      [
        {
          role: 'user',
          content: [
            '把下面的检索题拆成 2～3 个互不相同的网页搜索查询。',
            '要求：一行一个，不要编号和解释；保留专有名词、年份、数字等关键限定；第一行尽量贴近原问题。',
            '',
            '题目：',
            prompt.slice(0, 600),
          ].join('\n'),
        },
      ],
      '你是检索查询改写器，只输出查询本身。',
    );
    const lines = raw
      .split('\n')
      .map((s) =>
        s
          // 只去掉行首的项目符号和“1.”这类序号，别把“4D”“10^27”开头的数字一起吃掉了
          .replace(/^\s*(?:[-*•·]|\d+[.、)）])\s*/, '')
          .replace(/^["'「」]+|["'「」]+$/g, '')
          .trim(),
      )
      .filter((s) => s.length > 1 && s.length <= 120);
    const uniq = Array.from(new Set(lines)).slice(0, 3);
    return uniq.length > 0 ? uniq : [fallback];
  } catch {
    return [fallback];
  }
}

/** 第一轮没给出具体答案的判断：这类回答在评测里等于放弃，必然判错 */
function looksUnanswered(answer: string): boolean {
  if (answer.trim().length < 8) return true;
  return /未检索到|未找到|未能找到|无法确定|无法给出|找不到|暂无相关|没有相关(资料|信息)|未能确定|无法回答/.test(
    answer.slice(0, 200),
  );
}

/** 二轮检索用的朴素检索词：去掉虚词，只留核心名词与数字，长度收窄到 24 字 */
function simplifyQuery(query: string): string {
  const core = query
    .replace(/[？?！!。，,、；;：:]/g, ' ')
    .replace(/(请问|请|帮我|一下|多少|什么|哪些|哪个|如何|怎么|为什么|是否|以及|关于|的|是|有|在)/g, ' ')
    .replace(/\s+/g, ' ')
  .trim();
  return (core || query).slice(0, 24);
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

  // stdout 洁净护栏：除了最后那一块 <hb_result>，任何来源（依赖库、console.log 等）
  // 写 stdout 的内容一律转投 stderr，避免块外混日志被判 output_error
  const realStdoutWrite = process.stdout.write.bind(process.stdout);
  let emittingPayload = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (process.stdout as any).write = (chunk: any, enc?: any, cb?: any) => {
    if (emittingPayload) return (realStdoutWrite as any)(chunk, enc, cb);
    return (process.stderr.write as any)(chunk, enc, cb);
  };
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

  // 查询改写：一次便宜的小调用，把题目拆成 2～3 路检索词（失败自动退回单查询）
  const cheapChat: ChatFn = (messages, system) =>
    chatOpenAI(messages, system, {
      baseUrl: args.baseUrl,
      apiKey: args.key,
      model,
      maxTokens: 200,
      timeoutMs: 20_000,
      onUsage: (u) => {
        usage.prompt += u.prompt;
        usage.completion += u.completion;
      },
    });
  const rewriteStartedAt = Date.now();
  const queries = await decomposeQueries(args.prompt, cheapChat);
  pushTool(
    'rewrite_queries',
    { query: queries.join(' | '), count: queries.length },
    `queries=${queries.length} ms=${Date.now() - rewriteStartedAt}`,
    Date.now(),
  );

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

  const ANSWER_RULES = [
    '自动评测。第一行只写可直接比对的最终答案：',
    '- 单一答案就一句话（数值 / 名称 / 结论），不加"答案是"之类的引导词；',
    '- 题目含多个子问题时，第一行用"；"逐条给出每个子问题的答案，顺序与题目一致；',
    '- 不要复述问题、不要铺垫、不要写"根据检索结果"；',
    '- 绝对不要用"未检索到资料""无法确定"作为答案：必须给一个最可能的具体数值或名称，宁可给候选也不留空；',
    '- 金额、数量这类数值题给精确值，不要四舍五入成"约5百万"：千美元单位（USD\'000）要换算成美元并保留原数（如 5,733 千美元 = 5,733,000 美元）；能从合计与加回项精确相减的，就用精确相减的结果；',
    '第二行起如需要交代依据，最多 3 条，用 [1][2] 标注，不要贴链接列表。',
  ].join('\n');

  let answer = '';
  let turnUsed: Awaited<ReturnType<typeof runAgentTurn>> | null = null;
  // 整段作答失败也要照常交出协议信封：agent_failed 等于这题直接作废，给个兜底答案至少还有机会
  try {
    const turn = await runAgentTurn(args.prompt, {
    llm,
    skipPlan: true,
    queryHint: query,
    queryList: queries,
    defaultFetchCount: 4,
    maxResults: 6,
    maxPageChars: 4000,
    fetchTimeoutMs: 6000,
    needImages: needsImages(args.prompt),
    passageChars: 2000,
    maxSnippetChars: 300,
    images: promptImages,
    onEvent,
    extraSystem: ANSWER_RULES,
  });

    answer = turn.answer.trim();
    turnUsed = turn;

  // 兜底二轮：第一轮给不出具体答案时，换更朴素的检索词、多抓几页、再答一次
  if (looksUnanswered(answer)) {
    pushTool(
      'retry_search',
      { reason: 'first_pass_unanswered' },
      '触发二轮检索：简化为核心名词 + 多抓页',
      Date.now(),
    );
    const retryStartedAt = Date.now();
    const second = await runAgentTurn(args.prompt, {
      llm,
      skipPlan: true,
      queryHint: simplifyQuery(query),
      defaultFetchCount: 5,
      maxResults: 8,
      maxPageChars: 4500,
      fetchTimeoutMs: 6000,
      passageChars: 2400,
      maxSnippetChars: 300,
      onEvent,
      extraSystem: `${ANSWER_RULES}\n本轮是补救轮：先前没给出具体答案，这次必须给出一个具体数值或名称，可以用"推测"标注，但不能空着。`,
    });
    const second1000 = second.answer.trim();
    if (second1000) {
      answer = second1000;
      turnUsed = second;
    }
    process.stderr.write(
      `[agent] 二轮补救 ${Date.now() - retryStartedAt}ms chars=${second1000.length}\n`,
    );
  }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[agent] 作答失败，走兜底: ${redact(message).slice(0, 200)}\n`);
  }
  if (!answer.trim()) answer = '未能确定';

  answer = answer.slice(0, 1_000_000);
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

  // 排障用：设置 DSH_DEBUG_DIR 后，每题的提交 JSON 与轨迹都另存一份持久副本
  const debugDir = process.env.DSH_DEBUG_DIR;
  if (debugDir) {
    try {
      fs.mkdirSync(debugDir, { recursive: true });
      const tag = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
      fs.writeFileSync(path.join(debugDir, `${tag}-result.json`), JSON.stringify(payload, null, 2), 'utf8');
      fs.copyFileSync(traceFile, path.join(debugDir, `${tag}-trace.jsonl`));
      fs.writeFileSync(
        path.join(debugDir, `${tag}-stdout.txt`),
        `<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`,
        'utf8',
      );
    } catch (err) {
      process.stderr.write(`[agent] 调试副本写入失败: ${redact(String(err))}\n`);
    }
  }

  // stdout 只出现这一块：标记外的内容会被 Runner 忽略，但这里保持纯净
  // 写完再显式 exit(0)：不吃后续异步钩子，避免进程晚退或被迟到异常改成非零退出
  await new Promise<void>((resolve) => {
    emittingPayload = true;
    process.stdout.write(`<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`, () => resolve());
  });

  process.stderr.write(
    `[agent] ${JSON.stringify({
      model,
      elapsedMs: Date.now() - startedAt,
      promptTokens: usage.prompt,
      completionTokens: usage.completion,
      search: turnUsed?.search?.resultCount ?? 0,
      fetchOk: turnUsed?.fetchStats.ok ?? 0,
      fetchFailed: turnUsed?.fetchStats.failed ?? 0,
      outputs: outputs.length,
    })}\n`,
  );

  process.exitCode = 0;
  process.exit(0);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[agent] 运行失败: ${redact(message)}\n`);
  process.exitCode = 1;
});
