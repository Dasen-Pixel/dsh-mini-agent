import readline from 'node:readline/promises';
import { runAgentTurn } from './services/agent';
import { deepseekSearch } from './services/search';

const GREEN = '\x1b[32m';
const CYAN = '\x1b[36m';
const GRAY = '\x1b[90m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

function printHelp(): void {
  console.log('');
  console.log(CYAN + '可用指令' + RESET);
  console.log('  直接输入问题        → agent 自动判断：搜索 → 按需抓取网页 → 作答');
  console.log('  /search <关键词>    → 只调用 web-search，打印结构化结果');
  console.log('  /fetch <网址>       → 只调用 web-fetch，抓取网页正文（Markdown）');
  console.log('  /help               → 显示本帮助');
  console.log('  /exit               → 退出');
  console.log('');
}

function line(char: string = '-'): void {
  console.log(GRAY + char.repeat(60) + RESET);
}

async function handleChat(question: string): Promise<void> {
  const turn = await runAgentTurn(question);

  if (turn.plan.needSearch) {
    console.log(GREEN + '● web-search ' + JSON.stringify({ query: turn.plan.query }) + RESET);
  } else {
    console.log(GRAY + '● 本轮不需要联网（模型判断可直接回答）' + RESET);
  }

  if (turn.search) {
    console.log(
      GREEN + '▶ web-search · ' + turn.search.durationMs + ' ms · ' + turn.search.resultCount + ' 条结果 · ' + turn.search.provider + RESET,
    );
  }

  if (turn.fetches.length > 0) {
    console.log(GREEN + '● web-fetch ' + JSON.stringify({ url: turn.fetches.map((f) => f.url) }) + RESET);
    for (const f of turn.fetches) {
      if (f.ok) {
        console.log(GREEN + '▶ web-fetch · ' + f.durationMs + ' ms · ' + f.chars + ' 字 · ' + f.url + RESET);
      } else {
        console.log(RED + '▶ web-fetch 失败 · ' + f.url + ' · ' + (f.error ?? '') + RESET);
      }
    }
  }

  line();
  console.log(turn.answer);
  line();
  console.log('');
}

async function handleSearch(keyword: string): Promise<void> {
  console.log(GREEN + '● web-search ' + JSON.stringify({ query: keyword }) + RESET);
  const startedAt = Date.now();
  const results = await deepseekSearch.search({ query: keyword, count: 5 });
  console.log(GREEN + '▶ web-search · ' + (Date.now() - startedAt) + ' ms · ' + results.length + ' 条结果' + RESET);
  line();
  results.forEach((r, i) => {
    console.log('[' + (i + 1) + '] ' + r.title);
    console.log('    ' + r.url);
    console.log('    ' + (r.summary || r.snippet || '').slice(0, 200));
    console.log('');
  });
  line();
}

async function handleFetch(url: string): Promise<void> {
  console.log(GREEN + '● web-fetch ' + JSON.stringify({ url }) + RESET);
  const startedAt = Date.now();
  const page = await deepseekSearch.fetchPage(url);
  console.log(GREEN + '▶ web-fetch · ' + (Date.now() - startedAt) + ' ms · ' + page.content.length + ' 字' + RESET);
  line();
  console.log('标题：' + page.title);
  console.log('');
  console.log(page.content.slice(0, 1500));
  console.log('');
  line();
}

async function main(): Promise<void> {
  console.log(CYAN + 'dsh-backend · 最小形态 Agent CLI' + RESET);
  console.log('工具：web-search · web-fetch · 命令行对话');
  printHelp();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  for (;;) {
    const raw = (await rl.question('> ')).trim();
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
          console.log(RED + '用法：/search 关键词' + RESET);
          continue;
        }
        await handleSearch(keyword);
        continue;
      }

      if (raw.startsWith('/fetch ')) {
        const url = raw.slice('/fetch '.length).trim();
        if (!/^https?:\/\//i.test(url)) {
          console.log(RED + '用法：/fetch https://example.com/page' + RESET);
          continue;
        }
        await handleFetch(url);
        continue;
      }

      await handleChat(raw);
    } catch (err) {
      console.log('');
      console.log(RED + '调用失败：' + (err instanceof Error ? err.message : String(err)) + RESET);
      console.log('');
    }
  }

  rl.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
