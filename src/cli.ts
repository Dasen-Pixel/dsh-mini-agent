import readline from 'node:readline/promises';
import { runAgentTurn, type AgentTurn } from './services/agent';
import { deepseekSearch, extractImages } from './services/search';
import { config } from './config';
import { C, Spinner, banner, section, rule, statusLine, log, setVerbose } from './cli/ui';

/**
 * 输出约定（供自动测评调用）：
 * - stdout 只写答案正文（或 --json 时的结构化 JSON）
 * - 横幅、阶段日志、统计等全部走 stderr，不影响答案读取
 */

function writeOut(text: string): void {
  process.stdout.write(text + '\n');
}

function printHelp(): void {
  log('');
  log(C.cyan + '可用指令' + C.reset);
  log('  直接输入问题        → agent 自动判断：搜索 → 按需抓取网页 → 作答');
  log('  /search <关键词>    → 只调用 web-search，打印结构化结果');
  log('  /fetch <网址>       → 只调用 web-fetch，抓取网页正文（Markdown）');
  log('  /help               → 显示本帮助');
  log('  /exit               → 退出');
  log('');
  log(C.gray + '非交互用法（可被脚本/测评程序调用）：' + C.reset);
  log('  tsx src/cli.ts "问题"            → 单次问答，答案写 stdout');
  log('  tsx src/cli.ts "问题" --json     → 输出结构化 JSON');
  log('  tsx src/cli.ts "问题" --quiet    → 只输出答案，无任何日志');
  log('');
}

/** 打印图片直链区块（终端不能渲染图片，但直链可直接复制到浏览器打开） */
function printImages(images: string[]): void {
  if (images.length === 0) return;
  log('');
  log(C.yellow + '🖼 图片直链（复制到浏览器打开即可看图）' + C.reset);
  images.forEach((url, i) => {
    log(C.yellow + '  ' + (i + 1) + '. ' + url + C.reset);
  });
}

/** 打印工具调用统计，便于现场演示时说明链路 */
function printStats(turn: AgentTurn): void {
  const parts: string[] = [];
  if (turn.search) parts.push('搜索 ' + turn.search.resultCount + ' 条');
  parts.push('抓取成功 ' + turn.fetchStats.ok + ' 条');
  parts.push('失败 ' + turn.fetchStats.failed + ' 条');
  parts.push('图片 ' + turn.images.length + ' 张');
  parts.push('模型 ' + turn.model);
  statusLine(parts);
}

/** 跑一轮 agent，过程日志全部走 stderr，返回结构化结果 */
async function runTurn(question: string): Promise<AgentTurn> {
  const spinner = new Spinner();

  const turn = await runAgentTurn(question, {
    onEvent: (e) => {
      switch (e.type) {
        case 'plan:start':
          spinner.start('规划检索策略…');
          break;
        case 'plan:done':
          spinner.stop(C.green + '✓' + C.reset, '检索策略已确定');
          break;
        case 'search:start':
          spinner.start('🔍 正在搜索：' + e.query);
          break;
        case 'search:done':
          spinner.stop(
            C.green + '✓' + C.reset,
            `web-search · ${e.meta.durationMs} ms · ${e.meta.resultCount} 条结果`,
          );
          break;
        case 'fetch:start':
          spinner.start(`📄 正在抓取 ${e.count} 篇网页…`);
          break;
        case 'fetch:done':
          // 抓取逐条结果在下方结果区统一打印，不打断加载动画
          break;
        case 'answer:start':
          spinner.start('🤖 正在生成回答…');
          break;
      }
    },
  });

  spinner.stop(C.green + '✓' + C.reset, '完成');

  // —— 结果区（stderr）——
  if (!turn.plan.needSearch) {
    log(C.gray + '● 本轮不需要联网（模型判断可直接回答）' + C.reset);
  }

  if (turn.search) {
    section('web-search');
    log(
      C.green +
        '▶ ' +
        turn.search.durationMs +
        ' ms · ' +
        turn.search.resultCount +
        ' 条结果 · ' +
        turn.search.provider +
        C.reset,
    );
  }

  if (turn.fetches.length > 0) {
    section('web-fetch');
    for (const f of turn.fetches) {
      if (f.ok) {
        log(
          C.green +
            '▶ ' +
            f.durationMs +
            ' ms · ' +
            f.chars +
            ' 字 · ' +
            f.images.length +
            ' 图 · ' +
            (f.via ? '[' + f.via + '] ' : '') +
            f.url +
            C.reset,
        );
      } else {
        log(C.red + '✗ 抓取失败 · ' + f.url + ' · ' + (f.error ?? '') + C.reset);
      }
    }
  }

  printStats(turn);
  printImages(turn.images);
  return turn;
}

/** 输出答案：默认纯文本写 stdout，--json 时输出结构化结果 */
function emitAnswer(question: string, turn: AgentTurn, jsonMode: boolean): void {
  if (jsonMode) {
    const payload = {
      question,
      answer: turn.answer,
      model: turn.model,
      plan: turn.plan,
      sources: (turn.search?.results ?? []).map((r, i) => ({
        index: i + 1,
        title: r.title,
        url: r.url,
        site: r.site_name,
      })),
      images: turn.images,
      stats: {
        searchMs: turn.search?.durationMs ?? 0,
        resultCount: turn.search?.resultCount ?? 0,
        fetchOk: turn.fetchStats.ok,
        fetchFailed: turn.fetchStats.failed,
        imageCount: turn.images.length,
      },
    };
    writeOut(JSON.stringify(payload, null, 2));
    return;
  }
  writeOut(turn.answer);
}

async function handleSearch(keyword: string, jsonMode: boolean): Promise<void> {
  const spinner = new Spinner();
  spinner.start('🔍 正在搜索：' + keyword);
  const startedAt = Date.now();
  const results = await deepseekSearch.search({ query: keyword, count: 8 });
  const durationMs = Date.now() - startedAt;
  spinner.stop(
    C.green + '✓' + C.reset,
    `web-search · ${durationMs} ms · ${results.length} 条结果`,
  );

  if (jsonMode) {
    writeOut(
      JSON.stringify(
        {
          query: keyword,
          durationMs,
          results: results.map((r, i) => ({
            index: i + 1,
            title: r.title,
            url: r.url,
            site: r.site_name,
            snippet: r.snippet,
            summary: r.summary,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  section('搜索结果');
  results.forEach((r, i) => {
    log('[' + (i + 1) + '] ' + r.title);
    log('    ' + r.url);
    log('    ' + (r.summary || r.snippet || '').slice(0, 200));
    log('');
  });
  let out = '';
  results.forEach((r, i) => {
    out += `[${i + 1}] ${r.title}\n${r.url}\n`;
  });
  writeOut(out.trim());
}

async function handleFetch(url: string, jsonMode: boolean): Promise<void> {
  const spinner = new Spinner();
  spinner.start('📄 正在抓取网页…');
  const startedAt = Date.now();
  const page = await deepseekSearch.fetchPage(url);
  const images = extractImages(page.content, url);
  const durationMs = Date.now() - startedAt;
  spinner.stop(
    C.green + '✓' + C.reset,
    `web-fetch · ${durationMs} ms · ${page.content.length} 字 · ${images.length} 图`,
  );

  if (jsonMode) {
    writeOut(
      JSON.stringify(
        {
          url,
          title: page.title,
          chars: page.content.length,
          images,
          content: page.content,
        },
        null,
        2,
      ),
    );
    return;
  }

  section('网页正文');
  log('标题：' + page.title);
  log('');
  writeOut(page.content);
  printImages(images);
}

interface CliOptions {
  json: boolean;
  quiet: boolean;
}

function parseArgs(argv: string[]): { flags: CliOptions; positional: string[] } {
  const flags: CliOptions = { json: false, quiet: false };
  const positional: string[] = [];
  for (const a of argv) {
    if (a === '--json') flags.json = true;
    else if (a === '--quiet' || a === '-q') flags.quiet = true;
    else if (a === '--help' || a === '-h') flags.quiet = true;
    else if (a.startsWith('--')) continue;
    else positional.push(a);
  }
  return { flags, positional };
}

async function runOnce(question: string, opts: CliOptions): Promise<void> {
  // --json 隐含 quiet：日志一律不输出，保持输出纯净
  setVerbose(!(opts.json || opts.quiet));
  log('模式 one-shot · 问题：' + question);

  if (question.startsWith('/search ')) {
    await handleSearch(question.slice('/search '.length).trim(), opts.json);
    return;
  }
  if (question.startsWith('/fetch ')) {
    await handleFetch(question.slice('/fetch '.length).trim(), opts.json);
    return;
  }

  const turn = await runTurn(question);
  emitAnswer(question, turn, opts.json);
}

async function interactive(): Promise<void> {
  banner(config.llm.model, '交互对话（readline）');
  printHelp();

  // prompt 写 stderr，保证 stdout 只有答案
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });

  for (;;) {
    const raw = (await rl.question(C.cyan + '› ' + C.reset)).trim();
    if (raw === '') continue;

    if (raw === '/exit' || raw === '/quit') break;
    if (raw === '/help') {
      printHelp();
      continue;
    }

    try {
      if (raw.startsWith('/search ')) {
        const keyword = raw.slice('/search '.length).trim();
        if (keyword === '') {
          log(C.red + '用法：/search 关键词' + C.reset);
          continue;
        }
        await handleSearch(keyword, false);
        continue;
      }

      if (raw.startsWith('/fetch ')) {
        const url = raw.slice('/fetch '.length).trim();
        if (!/^https?:\/\//i.test(url)) {
          log(C.red + '用法：/fetch https://example.com/page' + C.reset);
          continue;
        }
        await handleFetch(url, false);
        continue;
      }

      const turn = await runTurn(raw);
      rule();
      writeOut(turn.answer);
      rule();
      log('');
    } catch (err) {
      log('');
      log(C.red + '调用失败：' + (err instanceof Error ? err.message : String(err)) + C.reset);
      log('');
    }
  }

  rl.close();
}

async function main(): Promise<void> {
  const { flags, positional } = parseArgs(process.argv.slice(2));

  if (positional.length > 0) {
    await runOnce(positional.join(' '), flags);
    return;
  }
  await interactive();
}

main().catch((err) => {
  process.stderr.write(['错误：', err instanceof Error ? err.message : String(err), '\n'].join(''));
  process.exit(1);
});
