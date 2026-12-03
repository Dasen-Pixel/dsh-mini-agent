import readline from 'node:readline/promises';
import { runAgentTurn } from './services/agent';
import { deepseekSearch, extractImages } from './services/search';
import { config } from './config';
import { C, Spinner, banner, section, rule, statusLine } from './cli/ui';

function printHelp(): void {
  console.log('');
  console.log(C.cyan + '可用指令' + C.reset);
  console.log('  直接输入问题        → agent 自动判断：搜索 → 按需抓取网页 → 作答');
  console.log('  /search <关键词>    → 只调用 web-search，打印结构化结果');
  console.log('  /fetch <网址>       → 只调用 web-fetch，抓取网页正文（Markdown）');
  console.log('  /help               → 显示本帮助');
  console.log('  /exit               → 退出');
  console.log('');
}

/** 打印图片直链区块（终端不能渲染图片，但直链可直接复制到浏览器打开） */
function printImages(images: string[]): void {
  if (images.length === 0) return;
  console.log('');
  console.log(C.yellow + '🖼 图片直链（复制到浏览器打开即可看图）' + C.reset);
  images.forEach((url, i) => {
    console.log(C.yellow + '  ' + (i + 1) + '. ' + url + C.reset);
  });
}

/** 打印工具调用统计，便于现场演示时说明链路 */
function printStats(turn: {
  search: { resultCount: number } | null;
  fetchStats: { ok: number; failed: number };
  images: string[];
}): void {
  const parts: string[] = [];
  if (turn.search) parts.push('搜索 ' + turn.search.resultCount + ' 条');
  parts.push('抓取成功 ' + turn.fetchStats.ok + ' 条');
  parts.push('失败 ' + turn.fetchStats.failed + ' 条');
  parts.push('图片 ' + turn.images.length + ' 张');
  statusLine(parts);
}

async function handleChat(question: string): Promise<void> {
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
          // 并发抓取：逐条结果在下方结果区打印，这里不打断加载动画
          break;
        case 'answer:start':
          spinner.start('🤖 正在生成回答…');
          break;
      }
    },
  });

  spinner.stop(C.green + '✓' + C.reset, '完成');

  // —— 结果区 ——
  if (!turn.plan.needSearch) {
    console.log(C.gray + '● 本轮不需要联网（模型判断可直接回答）' + C.reset);
  }

  if (turn.search) {
    section('web-search');
    console.log(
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
        console.log(
          C.green +
            '▶ ' +
            f.durationMs +
            ' ms · ' +
            f.chars +
            ' 字 · ' +
            f.images.length +
            ' 图 · ' +
            f.url +
            C.reset,
        );
      } else {
        console.log(C.red + '✗ 抓取失败 · ' + f.url + ' · ' + (f.error ?? '') + C.reset);
      }
    }
  }

  rule();
  console.log(turn.answer);
  rule();
  printStats(turn);
  printImages(turn.images);
  console.log('');
}

async function handleSearch(keyword: string): Promise<void> {
  const spinner = new Spinner();
  spinner.start('🔍 正在搜索：' + keyword);
  const startedAt = Date.now();
  const results = await deepseekSearch.search({ query: keyword, count: 5 });
  spinner.stop(
    C.green + '✓' + C.reset,
    `web-search · ${Date.now() - startedAt} ms · ${results.length} 条结果`,
  );

  section('搜索结果');
  results.forEach((r, i) => {
    console.log('[' + (i + 1) + '] ' + r.title);
    console.log('    ' + r.url);
    console.log('    ' + (r.summary || r.snippet || '').slice(0, 200));
    console.log('');
  });
  rule();
}

async function handleFetch(url: string): Promise<void> {
  const spinner = new Spinner();
  spinner.start('📄 正在抓取网页…');
  const startedAt = Date.now();
  const page = await deepseekSearch.fetchPage(url);
  const images = extractImages(page.content, url);
  spinner.stop(
    C.green + '✓' + C.reset,
    `web-fetch · ${Date.now() - startedAt} ms · ${page.content.length} 字 · ${images.length} 图`,
  );

  section('网页正文');
  console.log('标题：' + page.title);
  console.log('');
  console.log(page.content.slice(0, 1500));
  console.log('');
  rule();
  printImages(images);
  console.log('');
}

async function main(): Promise<void> {
  banner(config.llm.model);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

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
          console.log(C.red + '用法：/search 关键词' + C.reset);
          continue;
        }
        await handleSearch(keyword);
        continue;
      }

      if (raw.startsWith('/fetch ')) {
        const url = raw.slice('/fetch '.length).trim();
        if (!/^https?:\/\//i.test(url)) {
          console.log(C.red + '用法：/fetch https://example.com/page' + C.reset);
          continue;
        }
        await handleFetch(url);
        continue;
      }

      await handleChat(raw);
    } catch (err) {
      console.log('');
      console.log(C.red + '调用失败：' + (err instanceof Error ? err.message : String(err)) + C.reset);
      console.log('');
    }
  }

  rl.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
