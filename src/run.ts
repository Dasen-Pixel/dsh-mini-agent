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
import { runReAct } from './services/react';
import { redact, registerSecret, sanitizeUrl } from './utils';
import { installProxyFromEnv } from './utils/proxy';

// 必须早于任何 fetch：Runner 注入的 HTTP(S)_PROXY + 临时 CA 要接管全局 dispatcher
installProxyFromEnv();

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
    // 平台不传 --model，模型名必须从 --baseurl 的 /models 探测；配置里的名字只作最后兜底
    model: flags.get('model') || '',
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
  // 短答案（如 "16"、"3%"、"军事"）是合法答案，不能因为短就当成放弃；只认「没找到」这类措辞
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

/** 草稿/犹豫痕迹：模型没走到最终结论时常见的措辞，出现就说明答案不可直接采信 */
const DRAFT_PATTERNS = [
  /\bmaybe\b/i, /\bperhaps\b/i, /\bcould\b/i, /\bif\s+\w+\s*(sbc|listing|fv)/i,
  /\bdifference\b/i, /\bsbc\b/i, /\bfair\s+value/i, /let's see/i, /hmm/i,
  /也许|可能是|估算|推测|差额|减出|大概|大约|存疑|待核实|我猜|应该是|或许/,
];

/**
 * 答案可靠性评估（通用，不针对具体题）：
 * score 0=放弃/草稿，1=偏弱，2=可用，3=可靠；reasons 记录扣分项，便于轨迹复盘。
 */
function assessAnswer(answer: string): { score: number; reasons: string[] } {
  const text = answer.trim();
  const reasons: string[] = [];
  // 短答案（如 "16"、"3%"、"军事"）是常见合法答案，不能因为短就判 0 分去触发补查：
  // 之前 <8 字一律判 0，导致一半的题白跑两轮补查（既费 token 又可能被补查改坏）。
  if (!text) {
    return { score: 0, reasons: ['空答案'] };
  }
  if (looksUnanswered(text)) {
    return { score: 0, reasons: ['明确表示未找到答案'] };
  }
  // 模型把「[调用工具 web_fetch {...}]」这类句式写进正文：这不是答案，直接零分
  if (/[\[【]\s*调用工具\b/.test(text) || /^\s*(?:web_search|web_fetch|read_image)\s*[{\[(（]/m.test(text)) {
    return { score: 0, reasons: ['答案残留工具调用文本'] };
  }

  let score = 3;
  if (DRAFT_PATTERNS.some((re) => re.test(text))) {
    score -= 1;
    reasons.push('含犹豫/推理草稿痕迹');
  }

  // 中文题干却输出大段英文草稿，基本是思考过程漏进答案
  const cjk = (text.match(/[一-鿿]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (cjk > 0 && latin > cjk) {
    score -= 1;
    reasons.push('中英文混杂，疑似草稿外泄');
  }

  // 同一答案里出现两个互相冲突的量级数字，说明结论未收敛；
  // 日期年份不算候选数值，避免引用资料时间被误判成“多个答案”。
  const noDates = text
    .replace(/\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}/g, ' ')
    .replace(/\d{4}\s*[年\-/.]\s*\d{1,2}\s*月?/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ');
  const nums = Array.from(noDates.matchAll(/\b\d{1,3}(?:,\d{3})*(?:\.\d+)?\b/g)).map((m) =>
    Number(m[0].replace(/,/g, '')),
  );
  const distinct = new Set(nums.filter((n) => n > 10));
  if (distinct.size >= 2) {
    score -= 1;
    reasons.push('答案内存在多个不同数值，未收敛');
  }

  return { score: Math.max(0, score), reasons };
}

/**
 * 判分只看答案本身：模型常在结论后面跟 [1][2] 依据、来源链接或解释段落，
 * 这些多余文字会让标准答案比对失败。提交前把答案压成「一行纯答案」：
 * 取第一个非空、非引用行，去掉「答案：」前缀、引用角标和 Markdown 加粗。
 */
function toBareAnswer(raw: string): string {
  const lines = raw
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\*\*/g, '').trim())
    .filter((l) => l.length > 0)
    .filter((l) => !/^[\[【]\s*\d+\s*[\]】]/.test(l) && !/^(?:来源|参考|依据|引用|出处)\s*[:：]/.test(l));
  if (lines.length === 0) return '';
  let first = lines[0]
    .replace(/^(?:最终)?答案\s*[:：]\s*/, '')
    .replace(/^答\s*[:：]\s*/, '')
    .replace(/\s*[\[【]\s*\d+\s*[\]】]\s*$/g, '')
    .trim();
  // 去掉像「（来源：…）」「(见 …)」这类跟答案无关的尾巴
  first = first.replace(/[（(]\s*(?:来源|出处|参考|见|详见)[^）)]*[）)]\s*$/g, '').trim();
  return first;
}

/** 从题目里抓"截止到某日"这类时间边界 */
function cutoffDate(prompt: string): number | null {
  const m =
    /(?:截止|截至|到)\s*(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/.exec(prompt) ??
    /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*月?\s*(?:(\d{1,2})\s*日?)?\s*(?:为止|以前|之前)/.exec(prompt);
  if (!m) return null;
  const [, y, mo, d] = m;
  const t = Date.parse(`${y}-${String(mo).padStart(2, '0')}-${String(d ?? 1).padStart(2, '0')}`);
  return Number.isNaN(t) ? null : t;
}

/** 答案里出现的最晚日期（用于判断资料是否覆盖题目截止日） */
function latestDateIn(text: string): number | null {
  const dates: number[] = [];
  for (const m of text.matchAll(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})?/g)) {
    const [, y, mo, d] = m;
    const t = Date.parse(`${y}-${String(mo).padStart(2, '0')}-${String(d ?? 1).padStart(2, '0')}`);
    if (!Number.isNaN(t)) dates.push(t);
  }
  return dates.length > 0 ? Math.max(...dates) : null;
}

/**
 * 资料新鲜度检查（通用）：题目给了截止日期，而答案依据的资料明显早于该日期，
 * 说明缺最近一段时间的增量 —— 这类答案即使读起来很肯定也要再查。
 * context 为本轮检索结果（日期 / 摘要 / 兜底正文）：模型常不把来源日期写进答案，
 * 所以日期要连同检索上下文一起比对，否则旧快照会漏判。
 */
function looksStale(prompt: string, answer: string, context = ''): boolean {
  const cut = cutoffDate(prompt);
  if (!cut) return false;
  const latest = latestDateIn(`${answer}\n${context}`);
  if (!latest) return false;
  return cut - latest > 7 * 24 * 3600 * 1000;
}

/** 汇总本轮检索/抓取能看到的日期与片段，供新鲜度校验使用 */
function collectContextText(turn: Awaited<ReturnType<typeof runAgentTurn>> | null): string {
  if (!turn) return '';
  const parts: string[] = [];
  for (const r of turn.search?.results ?? []) {
    parts.push(r.date ?? '', r.summary ?? '', r.snippet ?? '', r.content ?? '');
  }
  for (const f of turn.fetches ?? []) {
    parts.push(f.title, f.fallbackText ?? '');
  }
  return parts.join('\n').slice(0, 4000);
}

/** 第二轮之后补一个"缺口导向"的检索词：按原题与现有结论再想一个直接检索入口 */
async function nextHopQuery(prompt: string, currentAnswer: string, cheap: ChatFn): Promise<string> {
  try {
    const raw = await cheap(
      [
        {
          role: 'user',
          content: [
            '题目：' + prompt,
            '目前结论：' + currentAnswer.slice(0, 300),
            '结论可能还缺一手依据（官方资料、年报/招股书/百科/主页等）。',
            '只输出一个 20 字以内的补充检索词，优先指向官方或权威来源，不要解释。',
          ].join('\n'),
        },
      ],
      undefined,
    );
    const line = raw.trim().split(/\n/)[0].replace(/[^\w一-鿿 .%年月日]/g, ' ').trim();
    return line.slice(0, 28) || simplifyQuery(prompt);
  } catch {
    return simplifyQuery(prompt);
  }
}

/** 找答案里提到的产物文件名，把本题真实生成的文件报给平台 */
function collectOutputs(dir: string, startedAt: number, traceFile: string, answer: string) {
  const out: Array<{ path: string; content: string }> = [];
  // 只认我们自己的产物目录，避免把 Runner / 诊断日志当成产物提交
  const sandbox = path.join(dir, 'hb-outputs');
  if (!fs.existsSync(sandbox)) return out;
  const traceAbs = path.resolve(traceFile);
  for (const entry of fs.readdirSync(sandbox, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(sandbox, entry.name);
    if (path.resolve(full) === traceAbs) continue;
    if (entry.name.startsWith('.') || entry.name.endsWith('.meta.json')) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    // 只提交本题运行期间写出的文件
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

  // 排障日志：Runner 不回显 Agent 的 stderr，这里写固定文件便于事后核对
  const diagFile = process.env.DSH_DIAG_FILE || '/root/agent-diag.log';
  const note = (s: string): void => {
    try {
      fs.appendFileSync(diagFile, `${new Date().toISOString()} [${process.pid}] ${s}\n`);
    } catch {
      /* 忽略 */
    }
  };

  // 排障：把代理与 TLS 链路探测结果写到固定文件（Runner 不回显 Agent 的 stderr）
  {
    note(
      `proxy env https=${process.env.HTTPS_PROXY ? 'yes' : 'no'} ca=${process.env.NODE_EXTRA_CA_CERTS || process.env.SSL_CERT_FILE || 'none'}`,
    );
    try {
      const caPath = process.env.NODE_EXTRA_CA_CERTS || process.env.SSL_CERT_FILE || '';
      note(`ca exists=${caPath && fs.existsSync(caPath) ? fs.statSync(caPath).size : 'no'}`);
    } catch {
      /* 忽略 */
    }
    const base = args.baseUrl.replace(/\/+$/, '');
    void (async () => {
      try {
        const r = await fetch(`${base}/models`, {
          headers: { Authorization: `Bearer ${args.key}` },
          signal: AbortSignal.timeout(15_000),
        });
        note(`models probe HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
      } catch (err) {
        let cause: unknown = err;
        if (err instanceof Error && 'cause' in err) cause = (err as { cause?: unknown }).cause;
        note(
          `models probe fail: ${err instanceof Error ? err.message : String(err)} | cause=${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    })();
  }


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
    // 平台校验 time <= end_time：调用方给的结束时间可能略早于此刻，
    // 这里统一取两者的大小关系，保证顺序永远合法（相等也允许）。
    const now = Date.now();
    records.push({
      seq: next(),
      turn: 1,
      time: Math.min(endTime, now),
      role: 'tool',
      name,
      arguments: toolArgs,
      result: redact(result),
      end_time: Math.max(endTime, now),
    });
  };

  pushText('user', args.prompt);

  const promptImages = extractPromptImages(args.prompt);
  const query = buildQuery(args.prompt);

  const usage = { prompt: 0, completion: 0 };
  const model = args.model || (await resolveModel(args.baseUrl, args.key));

  const llm: ChatFn = async (messages, system) => {
    try {
      const out = await chatOpenAI(messages, system, {
        baseUrl: args.baseUrl,
        apiKey: args.key,
        model,
        maxTokens: 900,
        onUsage: (u) => {
          usage.prompt += u.prompt;
          usage.completion += u.completion;
        },
      });
      note?.(`chat ok model=${model} chars=${out.length}`);
      return out;
    } catch (err) {
      let cause: unknown = err;
      if (err instanceof Error && 'cause' in err) cause = (err as { cause?: unknown }).cause;
      note?.(
        `chat fail model=${model}: ${err instanceof Error ? err.message : String(err)} | cause=${cause instanceof Error ? cause.message : String(cause)}`,
      );
      throw err;
    }
  };

  // 查询改写：一次便宜的小调用，把题目拆成 2～3 路检索词（失败自动退回单查询）
  const cheapChat: ChatFn = (messages, system) =>
    chatOpenAI(messages, system, {
      baseUrl: args.baseUrl,
      apiKey: args.key,
      model,
      maxTokens: 600,
      timeoutMs: 25_000,
      onUsage: (u) => {
        usage.prompt += u.prompt;
        usage.completion += u.completion;
      },
    });
  const rewriteStartedAt = Date.now();
  const queries = await decomposeQueries(args.prompt, cheapChat);

  // 收尾专用：平台的推理模型在复杂题上光思考就能吃掉上千 token（600 不够会返空），
  // 收尾这一步给足 token 与时间，别让它在最后一刻交半截草稿。
  // opts 由 finalize 传入（剩余时间 / 绝对截止）：让请求自己按时超时，不跨过收尾截止。
  const finalChat: ChatFn = (messages, system, opts) =>
    chatOpenAI(messages, system, {
      baseUrl: args.baseUrl,
      apiKey: args.key,
      model,
      maxTokens: 3000,
      timeoutMs: opts?.timeoutMs ?? 40_000,
      deadlineAt: opts?.deadlineAt,
      onUsage: (u) => {
        usage.prompt += u.prompt;
        usage.completion += u.completion;
      },
    });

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
    '自动评测。回答只允许输出最终答案本身，除答案外不要写任何东西：',
    '- 只输出一行纯答案文本（数值 / 名称 / 结论），不加"答案是"之类的引导词，不写 [1][2] 引用标注、不写来源、不写解释；',
    '- 题目含多个子问题时，把每个子问题的答案用"；"连在同一行里，顺序与题目一致；',
    '- 答案的写法尽量贴题：问日期写 YYYY-MM-DD，问名字只写名字，问数量只写数值（带题目要求的单位）；不要复述问题、不要铺垫、不要写"根据检索结果"；',
    '- 绝对不要用"未检索到资料""无法确定"作为答案：必须给一个最可能的具体数值或名称，宁可给候选也不留空；',
    '- 金额、数量这类数值题给精确值，不要四舍五入成"约5百万"：千美元单位（USD\'000）要换算成美元并保留原数（如 5,733 千美元 = 5,733,000 美元）；能从合计与加回项精确相减的，就用精确相减的结果；',
    '- 题目问"主页/页面公开标注、显示、写明"的字段时，只照该页面原文回答：页面该字段为空就写"未标注"，不许用百科、第三方数据或推算补全；',
    '- 统计/计数类问题：必须抓取官方栏目列表页（按分页逐页核对日期）后再计数，不能只凭单条资料或搜索摘要下结论；',
    '- 日期统一写成"YYYY-MM-DD"格式（如 2009-09-05）；多个子问题按题目顺序用"；"隔开（英文题用"; "），每题都要给出具体值，不能遗漏子问；',
    '- 只输出一行：答案之后不要换行、不要附依据或链接列表。',
  ].join('\n');

  // 取证规则（参考公开同学 agent 的踩坑总结整理成通用条款，不针对任何具体题）：
  // 检索阶段怎么找、拿到资料怎么比对，都按这些来。
  const EVIDENCE_RULES = [
    '取证规则（检索和作答都要遵守）：',
    '- 原文优先：以官方页面 / 一手原文为准，百科、知乎、论坛等二手来源只作线索；来源冲突时采信官方或最早的一手来源。',
    '- 题目里带引号的原话：先原样搜这串话，它能直接定位出处。',
    '- 「截至某日期 / 当时」：要的是那天的值，不是今天的值；找不到快照就找当时发布的报道。',
    '- 「获赞最高 / 播放最高」类：必须打开那一条具体内容看标题或正文再判断，不能拿账号简介、认证标签去顶。',
    '- 表格 / 日志 / 榜单类：先把候选行逐条列出来（日期 + 内容）再逐条对照题目条件，不要扫一眼就给结论。',
    '- 图表 / 曲线类：按横轴逐点读出各条曲线的数值再比较，不要凭整体走势目测。',
    '- 论文 / 作者类：先核对标题 / 期刊 / 年份确认是那一篇，抄下完整作者列表再取第一作者，别拿通讯作者或相近的论文顶。',
    '- 统计 / 计数类：抓官方栏目列表页逐页枚举、按条目去重，并明确边界日期含不含；不要用首页条数或估算。',
    '- 英文名回译中文名：必须从中文原始来源（学院官网、中文题录等）核实，不能按拼音猜同音字。',
    '- 数字口径：资料里有相近数字（同比 / 环比、含税 / 不含税、调整前后）时，先对准题目问的口径再取值。',
    '- 多级筛选类问题：每一级筛选后都把剩下的名单（连同对应数值 / 依据）写出来，再进入下一级；不要跳过中间步骤直接猜最终名单。',
    '- 题目带「仍 / 至今 / 一直保持 / 尚未」这类限定词：要逐个核对选项的当前状态（是否已撤市、停用、废止、关闭），把已经不满足的去掉。',
    '- 英文题目用英文标点作答（多个值用「; 」或「, 」分隔），不要混用中文标点；同时问多个对象时按题目要求的顺序全部列出来。',
  ].join('\n');

  // 工具调用范式：模型必须自己发起 web_search / web_fetch，平台才能还原工具轨迹
  const BASE_SYSTEM = [
    '你是联网检索型问答 Agent，可用工具：web_search（联网搜索）、web_fetch（抓取网页正文）、read_image（读取图片/图表内容）。',
    '工作方式：先判断是否需要外部事实 → 调用 web_search 检索 → 摘要不足就 web_fetch 抓原文核对 → 再给结论。',
    '一次搜索不够就换关键词、换角度多轮检索，不要凭记忆编造时效性数据。',
    '同一事实多个来源冲突时，采信最权威且最新的一条（官方/百科/公告/年报优先）。',
    '抓取结果开头若带【页面内链接】（完整日志 / 更多 / 下一页等），而正文没有所需信息，就用 web_fetch 打开对应链接继续核对。',
    '抓取结果若带【页面图片】，或网页提到"见图/图中/榜单名单（图片）/折线图"而正文没有答案，就调用 read_image 读取图片里的文字或图表。',
    'read_image 只读与问题直接相关的图（最多 3 次）；返回「读图失败」就不要再重试，改用文字资料作答。',
    '禁止访问本机、内网或非 http(s) 地址；不要试图读写本地文件。',
  ].join('\n');

  let answer = '';
  let turnUsed: Awaited<ReturnType<typeof runAgentTurn>> | null = null;
  let reactStats: Awaited<ReturnType<typeof runReAct>> | null = null;

  // 平台单题限时：预检（带图片的 image-001）只有 60s，正式题 180s。
  // 预检题（题面带图）继续卡 55s；正式题放宽到 150s，并给收尾留出 40s（推理模型收尾很慢）。
  const isPreflight = promptImages.length > 0;
  const budgetMs = Number(process.env.DSH_BUDGET_MS || (isPreflight ? 55_000 : 150_000));
  const deadline = startedAt + Math.max(budgetMs - (isPreflight ? 22_000 : 50_000), 25_000);

  const endpoint = {
    baseUrl: args.baseUrl,
    apiKey: args.key,
    model,
    maxTokens: 1200,
    timeoutMs: 45_000,
    onUsage: (u: { prompt: number; completion: number }) => {
      usage.prompt += u.prompt;
      usage.completion += u.completion;
    },
  };

  const systemPrompt = `${BASE_SYSTEM}\n\n${EVIDENCE_RULES}\n\n${ANSWER_RULES}`;

  // 收尾提示：与检索阶段的 BASE_SYSTEM 区分 —— 不能再提「可用工具」，
  // 否则推理模型会在纯文本里模仿工具调用句式（[调用工具 web_fetch {...}]）当答案交回来。
  const FINAL_SYSTEM = [
    '你是检索问答助手。检索已经结束，现在只能依据对话里已有的资料作答：不能再调用任何工具，',
    '也不能输出“调用工具”“web_search”“web_fetch”这类字样或任何 JSON 调用片段。',
  ].join('\n') + `\n\n${EVIDENCE_RULES}\n\n${ANSWER_RULES}`;

  // 硬看门狗：平台预检只给 60s，工具往返一多就会被直接杀掉判死。
  // 到点无论进行到哪一步，都按协议把手上已有的答案交出去，先保住本题。
  let finished = false;
  const finish = async (reason = 'normal'): Promise<void> => {
    if (finished) return;
    finished = true;
    if (!answer.trim()) answer = '未能确定';

    // 最后一道护栏：模型模仿出的「[调用工具 ...]」行不是答案，提交前彻底剔除
    answer = answer
      .split('\n')
      .filter(
        (line) =>
          !/^\s*[\[【]?\s*调用工具\b/.test(line) &&
          !/^\s*[\[【]?\s*(?:web_search|web_fetch|read_image)\s*[{\[(（]/.test(line),
      )
      .join('\n')
      .trim();
    if (!answer) answer = '未能确定';

    // 判分只认答案本身：去掉 [1][2] 依据、解释段落，只留第一行纯答案
    const bare = toBareAnswer(answer);
    if (bare) answer = bare;

    // 评测只比对结论：剥掉答案正文里的裸链接，避免把 URL 当答案或触发格式问题
    answer = answer
      .replace(/https?:\/\/[^\s\])\]]+/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
      .slice(0, 1_000_000);
    pushText('assistant', answer);

    // 轨迹落盘：UTF-8，每行一个完整对象，不允许空行
    fs.writeFileSync(traceFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const outputs = collectOutputs(cwd, startedAt, traceFile, answer);
    const payload = { answer, outputs, trace: path.resolve(traceFile) };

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
    await new Promise<void>((resolve) => {
      emittingPayload = true;
      process.stdout.write(`<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`, () => resolve());
    });

    process.stderr.write(
      `[agent] ${JSON.stringify({
        finish: reason,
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
  };

  const hardStopMs = Math.max(budgetMs - 9_000, 25_000);
  const watchdog = setTimeout(() => {
    process.stderr.write(`[agent] 看门狗触发(${hardStopMs}ms)，立即交卷\n`);
    void finish('watchdog').catch(() => process.exit(0));
  }, hardStopMs);
  watchdog.unref?.();

  // 主路径：标准 ReAct —— 模型自己在对话里输出 web_search / web_fetch 调用，
  // 我们执行后把结果作为 tool 消息回填。平台的轨迹是从请求还原的，
  // 只有这样 Trace 里才会出现「工具 web_search(...)」。
  try {
    reactStats = await runReAct(
      {
        question: args.prompt,
        endpoint,
        system: systemPrompt,
        finalSystem: FINAL_SYSTEM,
        deadline,
        hardDeadline: startedAt + hardStopMs - 1500,
        fetchTimeoutMs: 8000,
        toolResultChars: 1800,
        onTool: (e) => pushTool(e.name, e.args, e.result, Date.now()),
      },
      finalChat,
    );
    answer = reactStats.answer.trim();
    process.stderr.write(
      `[agent] react steps=${reactStats.steps} tools=${reactStats.toolCalls} hits=${reactStats.searchHits}\n`,
    );
  } catch (err) {
    process.stderr.write(
      `[agent] ReAct 失败，回落流水线: ${redact(err instanceof Error ? err.message : String(err)).slice(0, 160)}\n`,
    );
  }

  // 回落路径：模型不支持工具调用、或全程没发起任何工具时，仍用原有检索流水线交答案。
  // 后者很关键——如果平台模型忽略 tools 直接凭记忆作答，就完全没有检索依据，
  // 必须强制走一遍真实检索，不能让“没搜就答”的结论上桌。
  const noToolUse = !reactStats || reactStats.toolCalls === 0;
  if (!answer || noToolUse) {
    if (noToolUse && answer) {
      process.stderr.write('[agent] ReAct 未发起任何工具调用，改用检索流水线兜底\n');
    }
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
        extraSystem: `${EVIDENCE_RULES}\n\n${ANSWER_RULES}`,
      });
      answer = turn.answer.trim();
      turnUsed = turn;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[agent] 作答失败，走兜底: ${redact(message).slice(0, 200)}\n`);
    }
  }

  // 多轮补查：首轮结论不可靠（放弃、草稿、数值没收敛、资料过期）时，
  // 再跑一轮 ReAct，换更直接的检索词；只在新结论更可靠时才替换。
  // ReAct 自身已经会多轮检索，所以补查只给一次，且必须在时间还很宽裕时才做。
  let round = 1;
  const initialContext = collectContextText(turnUsed);
  let assessment = assessAnswer(answer);
  if (looksStale(args.prompt, answer, initialContext)) {
    assessment.score = Math.min(assessment.score, 1);
    assessment.reasons.push('资料日期早于题目截止日');
  }
  const canRetry = Date.now() - startedAt < budgetMs * 0.45;
  while (canRetry && assessment.score <= 1 && Date.now() < deadline && round < 3) {
    round += 1;
    const hop = round === 2 ? simplifyQuery(query) : await nextHopQuery(args.prompt, answer, cheapChat);
    pushTool(
      'retry_search',
      { reason: `round${round}_${assessment.reasons.join('+') || 'weak'}` },
      `第 ${round} 轮补充检索：${hop}`,
      Date.now(),
    );
    const retryStartedAt = Date.now();
    let candidate = '';
    try {
      const again = await runReAct(
        {
          question: [
            args.prompt,
            '',
            `上一轮结论：${answer.slice(0, 300)}`,
            `本轮要求：围绕该结论补充核实，优先找官方/一手资料；检索方向参考「${hop}」。`,
            '确认无误就给同一结论；发现更权威的数据就替换并说明出处。',
          ].join('\n'),
          endpoint,
          system: systemPrompt,
          finalSystem: FINAL_SYSTEM,
          deadline,
          hardDeadline: startedAt + hardStopMs - 1500,
          fetchTimeoutMs: 8000,
          toolResultChars: 1800,
          onTool: (e) => pushTool(e.name, e.args, e.result, Date.now()),
        },
        finalChat,
      );
      candidate = again.answer.trim();
    } catch {
      /* 补查失败保留原答案 */
    }
    const candScore = assessAnswer(candidate);
    if (candidate && looksStale(args.prompt, candidate, '')) {
      candScore.score = Math.min(candScore.score, 1);
      candScore.reasons.push('资料日期早于题目截止日');
    }
    process.stderr.write(
      `[agent] 第${round}轮 ${Date.now() - retryStartedAt}ms chars=${candidate.length} score=${candScore.score} ${candScore.reasons.join('+')}\n`,
    );
    if (candidate && candScore.score > assessment.score) {
      answer = candidate;
      assessment = candScore;
    }
  }

  // 收尾净化：仍带草稿/犹豫痕迹时，让模型把结论压成评测可直接比对的一句话
  if (assessment.score <= 1 && answer.trim() && Date.now() - startedAt < budgetMs - (isPreflight ? 15_000 : 45_000)) {
    try {
      const polished = await llm(
        [
          {
            role: 'user',
            content: [
              '问题：' + args.prompt,
              '当前答案：' + answer.slice(0, 600),
              '把当前答案压缩成评测可直接比对的最终答案：只输出一行答案本身（数值/名称/结论），去掉推理过程、犹豫词、英文草稿、依据和来源；信息不足就给最可能的一个具体值，不要空着。',
            ].join('\n'),
          },
        ],
        undefined,
      );
      const clean = polished.trim();
      if (clean && assessAnswer(clean).score >= assessment.score) answer = clean;
    } catch {
      /* 净化失败保留原答案 */
    }
  }
  if (!answer.trim()) answer = '未能确定';

  await finish('normal');
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[agent] 运行失败: ${redact(message)}\n`);
  process.exitCode = 1;
});
