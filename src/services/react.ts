import { chatWithTools, visionChat, type ChatFn, type OpenAIEndpoint, type ToolCall, type ToolDef, type ToolMessage } from './llm';
import { fetchPageAcross, type SearchResult } from './search';
import { fetchPageWithCookie, fetchPageRaw } from './fetcher';
import { firecrawlScrape } from './firecrawl';
import { describeError, diagNote } from '../utils/diag';
import { hasToolTalk, isFenceLine, stripFences } from '../utils/answerText';

/**
 * 标准 ReAct 工具调用循环。
 *
 * 为什么必须这样写：Harness Bench 的轨迹是**从请求里还原**的 ——
 * 只有当模型在对话里真的输出 tool_calls、我们再把结果作为 tool 消息回填，
 * 平台才能在 Trace 里记出「工具 web_search(...) / web_fetch(...)」。
 * 如果代码自己偷偷发搜索请求，平台看不到任何工具调用，轨迹就是空的。
 */

/** 单题最多几步工具往返（还有 deadline 兜底，到点就停） */
const MAX_STEPS = 6;

/** 读图时下载图片的 UA */
const IMG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** 工具定义：只给检索类工具，不提供 bash / 文件读写（避免被随机题目诱导操作本机文件） */
const TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        '联网搜索。返回若干条结果（标题、链接、摘要、时间）。需要事实、数据、新闻、人物背景时使用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词，保留关键实体，30 字以内' },
          limit: { type: 'integer', description: '返回条数，默认 6，最多 10' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description:
        '抓取指定网址的正文（自动处理登录墙与反爬站点的兜底通道）。搜索结果摘要不足、或需要核对原始出处时使用。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要抓取的 http(s) 网址' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_image',
      description:
        '读取一张图片里的文字或图表内容（多模态看图）。当网页正文没写答案、但页面配图/榜单图片/折线图/截图中可能有答案时使用（图片直链来自抓取结果里的【页面图片】）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '图片的 http(s) 直链' },
          question: { type: 'string', description: '要从图片里读取什么（默认沿用题目）' },
        },
        required: ['url'],
      },
    },
  },
];

export interface ReActToolEvent {
  name: string;
  args: Record<string, unknown>;
  result: string;
  durationMs: number;
}

export interface ReActOptions {
  question: string;
  endpoint: OpenAIEndpoint;
  system: string;
  /** 收尾用的系统提示（不描述工具，明确“只能依据资料作答”）；缺省用 system */
  finalSystem?: string;
  /** 每轮工具执行完回调，用来把 web_search / web_fetch 写进轨迹 */
  onTool: (event: ReActToolEvent) => void;
  /** 检索阶段截止时间戳（毫秒），到点不再开新一轮工具调用 */
  deadline: number;
  /** 整题硬截止（含收尾），默认 deadline + 10s */
  hardDeadline?: number;
  /** 单次抓取超时 */
  fetchTimeoutMs?: number;
  /** 单条工具结果最多回填多少字，控制上下文体积 */
  toolResultChars?: number;
}

export interface ReActResult {
  answer: string;
  steps: number;
  toolCalls: number;
  searchHits: number;
  fetchOk: number;
  fetchFailed: number;
}

/** 只允许 http(s)，并拦截本机/内网地址：即使模型胡乱填 URL 也不会碰到本机文件或内网服务 */
function isPublicHttpUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (['localhost', '127.0.0.1', '0.0.0.0', '::1', 'metadata.google.internal'].includes(host)) return false;
  if (/^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(host)) return false;
  return true;
}

function formatSearchResults(items: SearchResult[], maxChars: number): string {
  if (items.length === 0) return '未检索到结果。';
  const lines: string[] = [];
  items.forEach((r, i) => {
    const when = r.date ? ` | 时间: ${String(r.date).slice(0, 10)}` : '';
    const body = (r.summary || r.snippet || r.content || '').replace(/\s+/g, ' ').slice(0, 400);
    lines.push(`[${i + 1}] ${r.title}${when}`);
    lines.push(`URL: ${r.url}`);
    lines.push(`摘要: ${body}`);
  });
  return lines.join('\n').slice(0, maxChars);
}

async function runSearch(query: string, limit: number): Promise<{ text: string; count: number }> {
  const { searchAcross } = await import('./search');
  const run = await searchAcross(query, Math.min(Math.max(limit, 1), 10), query);
  const items = run.results ?? [];
  return { text: formatSearchResults(items, 6000), count: items.length };
}

/** 把页内链接 / 配图线索拼成简短附录（控制字数，避免撑爆工具结果） */
function formatHints(info: { links?: Array<{ text: string; url: string }>; images?: string[] }): string {
  const out: string[] = [];
  if (info.links && info.links.length > 0) {
    out.push(
      '【页面内链接】' +
        info.links
          .slice(0, 8)
          .map((l) => `${l.text.slice(0, 48)} → ${l.url}`)
          .join(' | ')
          .slice(0, 900),
    );
  }
  if (info.images && info.images.length > 0) {
    out.push(
      '【页面图片】' +
        info.images
          .slice(0, 5)
          .join(' | ')
          .slice(0, 700) +
        '\n（若正文没有答案，可用 read_image 读取图片里的文字/图表）',
    );
  }
  return out.length > 0 ? '\n' + out.join('\n') : '';
}

/** 从微博链接里取出帖子 id（纯数字、12 位以上）；不是微博链接返回空串 */
function weiboMid(url: string): string {
  try {
    const u = new URL(url);
    if (!/(^|\.)weibo\.(com|cn)$/i.test(u.hostname)) return '';
    const m = u.pathname.match(/(\d{12,})/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/** 新浪镜像页抓取：返回原始文本与页面线索（含配图直链）；拿不到返回 null */
async function tryWeiboMirror(
  mid: string,
  left: () => number,
  withTimeout: <T>(task: Promise<T>, ms?: number) => Promise<T>,
  focus = '',
): Promise<{ text: string; hints: string } | null> {
  try {
    const mirrorUrl = `https://www.sina.cn/news/detail/${mid}.html`;
    const mp = await withTimeout(fetchPageAcross(mirrorUrl), left());
    let mtext = mp.content || '';
    let mhints = '';
    try {
      const mraw = await withTimeout(fetchPageRaw(mirrorUrl, Math.max(1000, Math.min(3000, left())), focus), left());
      if (mraw.text.length > mtext.length) mtext = mraw.text;
      mhints = formatHints(mraw);
    } catch {
      /* 镜像直抓失败不影响 */
    }
    return { text: mtext, hints: mhints };
  } catch {
    return null;
  }
}

async function runFetch(url: string, timeoutMs: number, focus = ''): Promise<{ text: string; ok: boolean }> {
  const stopAt = Date.now() + timeoutMs;
  // 三个阶段共享同一份时间预算：之前每个阶段都拿满 8s，外层 9s 工具超时一到，
  // cookie 直抓 / firecrawl 兜底根本没机会跑，只会得到一个「抓取超时」。
  const left = (): number => Math.max(400, stopAt - Date.now());
  const withTimeout = async <T>(task: Promise<T>, _ms?: number): Promise<T> =>
    Promise.race([
      task,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error('抓取超时')), left())),
    ]);

  try {
    const page = await withTimeout(fetchPageAcross(url));
    let content = page.content;
    let hints = '';
    // 直抓原始 HTML 补两样 DeepSeek fetch 会丢掉的东西：
    // ① 正文里的列表/表格常被正文抽取算法丢掉（返回很短），此时用直抓的纯文本替换；
    // ② 页内「完整日志 / 下一页 / 更多」链接和配图直链（榜单图片等）→ 拼到结果末尾供后续跟进。
    try {
      const raw = await withTimeout(fetchPageRaw(url, Math.max(1200, Math.min(4000, left())), focus), left());
      if (raw.text.length > content.length + 200) content = raw.text;
      hints = formatHints(raw);
    } catch {
      /* 直抓失败不影响主结果 */
    }
    // 微博帖子：榜单/名单常放在配图里，主站抓取拿不到配图直链；
    // 新浪镜像页 sina.cn/news/detail/<mid>.html 带同一份正文与配图直链 → 自动补抓一份，把图片线索并进来
    const wbMid = weiboMid(url);
    if (wbMid) {
      const m = await tryWeiboMirror(wbMid, left, withTimeout, focus);
      if (m) {
        if (m.hints.includes('【页面图片】')) hints += m.hints;
        if (m.text.length > content.length + 100) content = m.text;
      }
    }
    // 线索放最前面：工具结果超过 4000 字会被截断（只留开头），放在末尾会被整段切掉
    return { text: `标题: ${page.title}\nURL: ${url}${hints}\n\n正文:\n${content}`, ok: true };
  } catch {
    // 微博主站经常直接抓失败（反爬/超时）：先试新浪镜像页，拿到就返回
    const wbMid = weiboMid(url);
    if (wbMid) {
      const m = await tryWeiboMirror(wbMid, left, withTimeout, focus);
      if (m) {
        return {
          text: `标题: 微博镜像页\nURL: ${url}${m.hints.includes('【页面图片】') ? m.hints : ''}\n\n正文:\n${m.text}`,
          ok: true,
        };
      }
    }
    try {
      const page = await withTimeout(fetchPageWithCookie(url), left());
      return { text: `标题: ${page.title}\nURL: ${url}\n\n${page.content}`, ok: true };
    } catch {
      try {
        const page = await withTimeout(firecrawlScrape(url), left());
        return { text: `标题: ${page.title}\nURL: ${url}\n\n${page.content}`, ok: true };
      } catch (err) {
        return { text: `抓取失败：${err instanceof Error ? err.message : String(err)}`, ok: false };
      }
    }
  }
}

/**
 * 读图：下载图片 → 以 data URL 交给 Runner 下发的多模态模型读取。
 * 图片可能来自微博/新浪等 CDN，带浏览器 UA 与对应 Referer 才能下下来。
 */
async function runImageRead(
  url: string,
  question: string,
  endpoint: OpenAIEndpoint,
  timeoutMs: number,
): Promise<{ text: string; ok: boolean }> {
  try {
    let origin = '';
    try {
      origin = new URL(url).origin + '/';
    } catch {
      /* ignore */
    }
    const res = await fetch(url, {
      headers: { 'User-Agent': IMG_UA, Accept: 'image/*,*/*;q=0.8', Referer: origin },
      signal: AbortSignal.timeout(Math.max(800, timeoutMs)),
    });
    if (!res.ok) return { text: `读图失败：图片下载 HTTP ${res.status}`, ok: false };
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (type && !/^image\//i.test(type) && !type.includes('octet-stream')) {
      return { text: `读图失败：该链接不是图片（${type.slice(0, 40)}）`, ok: false };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return { text: '读图失败：图片为空', ok: false };
    if (buf.length > 4_000_000) return { text: `读图失败：图片过大（${buf.length} 字节）`, ok: false };
    const mime = /^image\//i.test(type) ? type.split(';')[0] : 'image/jpeg';
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    const prompt = [
      '请仔细看这张图片，忠实读取其中的可见文字与图表信息（这通常是一张网页配图/榜单/折线图）。',
      '要求：文字、昵称、数字原样照抄（保留大小写、符号、标点）；有排名/榜单就按名次列出；有折线图就说清每条线的名称、各数据点位置与高低关系。',
      '不要猜测、不要编造图片里没有的内容；看不清就说明看不清。',
      question ? `需要回答的问题：${question}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const remain = Math.max(800, timeoutMs - 300);
    const text = await visionChat(endpoint, prompt, dataUrl, { timeoutMs: remain, maxTokens: 1400 });
    return { text: text.slice(0, 4000), ok: true };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return { text: '读图失败：读图超时', ok: false };
    return { text: `读图失败：${err instanceof Error ? err.message : String(err)}`, ok: false };
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}');
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 带超时的 Promise 竞速：任意一步超时就放弃，别让单次调用把整题限时吃光 */
function withTimeout<T>(task: Promise<T>, ms: number, label = '超时'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), Math.max(100, ms));
    task.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * 清掉模型模仿出来的「工具调用文本」：
 * 收尾时模型有时会把 [调用工具 web_fetch {"url": "] 这种半截 JSON 写进正文，
 * 这是它在沿用检索阶段的句式，不是答案 —— 必须丢弃，否则会原样提交给评测。
 */
function cleanFinalAnswer(raw: string): string {
  if (!raw) return '';
  // 模型把工具调用语法写进正文（DeepSeek DSML 标记 / <tool_call> / invoke 标签）：整段作废，
  // 让调用方换通道兜底 —— 这种文本交上去就是截图里那种「正文全是 <｜｜DSML｜｜…>」
  if (hasToolTalk(raw)) return '';
  const kept = stripFences(raw)
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !isFenceLine(line))
    .filter(
      (line) =>
        !/^[\[【]?\s*调用工具\b/.test(line) &&
        !/^[\[【]?\s*(?:web_search|web_fetch|read_image)\s*[{\[(（]/.test(line),
    );
  const text = kept.join('\n').trim();
  if (!text || /^[\s\[\]{}()（）"':,，。.\-—]+$/.test(text)) return '';
  if (/[\[【]\s*调用工具\b/.test(text)) return '';
  // 围栏被剥掉后如果整段只剩空壳（例如原文只有 ```）也按空处理
  if (!text.replace(/[`~]/g, '').trim()) return '';
  return text;
}

/** 把工具会话整理成「检索资料」纯文本（不出现工具调用句式，免得收尾模型照着模仿） */
function buildEvidence(messages: ToolMessage[], maxChars: number): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.trim()) {
      parts.push(`【资料${parts.length + 1}】\n${m.content.trim()}`);
    }
  }
  for (const m of messages) {
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      parts.push(`【检索笔记】\n${m.content.trim()}`);
    }
  }
  const full = parts.join('\n\n');
  if (full.length <= maxChars) return full;
  // 超出预算时**头尾都保留**：开头是题干后第一批核心检索结果，末尾是临到截止前才抓到的页面；
  // 只留尾（上一版的改法）会把最早搜到的关键资料整段丢掉，只留头又会丢最后一批抓取结果。
  const headLen = Math.floor(maxChars * 0.35);
  const tailLen = maxChars - headLen - 20;
  return full.slice(0, headLen) + '\n\n……（中间资料略）……\n\n' + full.slice(full.length - tailLen);
}

/** 收尾：强制模型基于已有资料给结论（不给工具、禁止输出调用工具句式） */
async function finalize(
  question: string,
  messages: ToolMessage[],
  system: string,
  endpoint: OpenAIEndpoint,
  cheap: ChatFn,
  budgetMs: number,
): Promise<string> {
  const stopAt = Date.now() + Math.max(1500, budgetMs);
  let convoAnswer = '';

  // 0) 先把「最后一步的工具结果」交回原会话 —— 否则平台 trace 里最后一批 tool 事件
  //    的 result_received 是 false（走的是全新的摘要提示，会话里从没回填过）。
  //    这一步关掉思考（thinking=disabled）：1s 上下就能拿到一版来自原会话的候选答案。
  try {
    const left = Math.max(800, stopAt - Date.now());
    const r = await chatWithTools(
      [
        ...messages,
        {
          role: 'user',
          content: '检索到此结束。请直接基于以上资料给出最终答案：只输出一行答案本身，不要写依据、来源或解释，不要用代码块包裹，不要输出任何标签，不要再调用任何工具。',
        },
      ],
      [],
      {
        ...endpoint,
        timeoutMs: Math.min(endpoint.timeoutMs ?? 15_000, left),
        deadlineAt: stopAt,
        thinking: 'disabled',
      },
      system,
    );
    convoAnswer = cleanFinalAnswer(r.content);
  } catch {
    /* 候选拿不到不影响后面 */
  }

  // 1) 纯文本资料摘要 → cheap 模型（思考模式全开，质量最好）
  const evidence = buildEvidence(messages, 12000);
  if (evidence) {
    try {
      const prompt = [
        `题目：${question}`,
        '',
        '以下是从网上检索到的资料：',
        evidence,
        '',
        '请结合资料直接给出最终答案：只输出一行答案本身（数值/名称/结论，多子问用"；"隔开），' +
          '不要写依据、来源、解释或检索过程，不要用代码块或反引号包裹，不要输出“调用工具”或任何函数调用格式，不要留空。',
      ].join('\n');
      const remaining = Math.max(800, stopAt - Date.now());
      // 把剩余时间当成本次调用的超时传下去：让请求自己的超时来中止（而不是外层 race 放弃后把请求晾在半空），
      // 请求不会还挂在网上、进程就退出了（实测那样会被平台记成「用量未知」）。
      const text = await cheap([{ role: 'user', content: prompt }], system, {
        timeoutMs: remaining,
        deadlineAt: stopAt,
      });
      const clean = cleanFinalAnswer(text);
      if (clean) return clean;
    } catch {
      /* 落到下面：用第 0 步的同会话候选兜底 */
    }
  }

  // 2) 摘要通道拿不到干净答案时，退回第 0 步从原会话里拿到的候选
  diagNote(`finalize 回落同会话候选: ${convoAnswer ? 'yes' : 'no'}`);
  return convoAnswer;
}

/**
 * 省 token：把早期步数的工具结果压成前 400 字摘要，只保留最近 keepRecent 条完整。
 * 6 步 ReAct 会把同一份长资料重复发 6 次，token 越滚越大（实测单题 10 万+）；
 * 压缩后上下文不再滚雪球，同时最近一步的新资料仍然完整。
 */
function shrinkOldToolResults(messages: ToolMessage[], keepRecent = 4, maxChars = 400): void {
  const toolIndexes = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  const cut = toolIndexes.length - keepRecent;
  for (let k = 0; k < cut; k++) {
    const i = toolIndexes[k];
    const content = String(messages[i].content ?? '');
    if (content.length > maxChars) {
      messages[i] = { ...messages[i], content: content.slice(0, maxChars) + '\n…（更早的资料已压缩，需要可再搜）' };
    }
  }
}

export async function runReAct(options: ReActOptions, cheap: ChatFn): Promise<ReActResult> {
  const { question, endpoint, system, onTool, deadline } = options;
  const finalSystem = options.finalSystem ?? system;
  const hardDeadline = options.hardDeadline ?? deadline + 10_000;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? 8000;
  const toolResultChars = options.toolResultChars ?? 4000;

  const messages: ToolMessage[] = [{ role: 'user', content: question }];
  let steps = 0;
  let toolCalls = 0;
  let searchHits = 0;
  let fetchOk = 0;
  let fetchFailed = 0;
  let imageCalls = 0;
  let lastContent = '';
  let timeNudge = 0;

  while (steps < MAX_STEPS && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 2_500) break;
    // 时间预算提示（借鉴公开同学 agent 的做法）：把剩余秒数告诉模型，避免它一直「再搜一次」把时间烧光。
    // 分两档各提醒一次：<35s 催收口，<15s 要求停工具直接作答。
    if (steps >= 1) {
      if (remaining < 15_000 && timeNudge < 2) {
        timeNudge = 2;
        messages.push({
          role: 'user',
          content: `（时间提示：只剩约 ${Math.max(1, Math.round(remaining / 1000))} 秒，立即停止调用工具，直接用已有资料输出最终答案。）`,
        });
      } else if (remaining < 35_000 && timeNudge < 1) {
        timeNudge = 1;
        messages.push({
          role: 'user',
          content: `（时间提示：剩余约 ${Math.round(remaining / 1000)} 秒，最多再调用 1 次工具，然后必须直接输出最终答案。）`,
        });
      }
    }
    steps += 1;
    // 给这次模型调用设一个上界：最多用到检索截止（chatWithTools 内部可能重试一次，所以对半）
    const callTimeout = Math.max(4_000, Math.min(endpoint.timeoutMs ?? 45_000, Math.floor(remaining / 2)));
    let res: Awaited<ReturnType<typeof chatWithTools>>;
    try {
      res = await chatWithTools(messages, TOOLS, { ...endpoint, timeoutMs: callTimeout }, system);
    } catch (err) {
      // 模型通道偶发失败（超时/限流）：别整题崩掉，带着已收集到的资料进收尾
      diagNote(`ReAct 第${steps}步模型调用失败: ${describeError(err)}`);
      break;
    }
    if (res.content.trim() && !hasToolTalk(res.content)) lastContent = res.content.trim();

    if (res.toolCalls.length === 0) {
      // 正文是模型模仿出来的工具调用语法（DSML/标签）时不是答案：进收尾，别原样交卷
      if (hasToolTalk(res.content)) {
        diagNote('ReAct 第' + steps + '步正文含工具调用语法(DSML)，丢弃并进收尾');
        break;
      }
      if (res.content.trim()) return { answer: res.content.trim(), steps, toolCalls, searchHits, fetchOk, fetchFailed };
      break;
    }

    // 已经到截止时间：不要再开始新一轮工具调用（否则一段慢抓取会把收尾时间吃光）
    if (Date.now() >= deadline) break;

    // 把模型的调用原样回填，平台据此还原工具事件
    messages.push({ role: 'assistant', content: res.content || null, tool_calls: res.toolCalls });

    for (const call of res.toolCalls) {
      toolCalls += 1;
      const startedAt = Date.now();
      const args = parseArgs(call.function.arguments);
      let text = '';
      // 单次工具调用的硬上限：最多 9s（或到检索截止为止），避免慢后端把整题限时拖死
      const toolBudget = Math.max(1500, Math.min(9_000, deadline - startedAt));

      if (call.function.name === 'web_search') {
        const query = String(args.query ?? '').trim();
        const limit = Number(args.limit ?? 6) || 6;
        if (!query) {
          text = '缺少 query 参数。';
        } else {
          try {
            const r = await withTimeout(runSearch(query, limit), toolBudget, '检索超时');
            text = r.text;
            searchHits += r.count;
          } catch (err) {
            text = `检索失败：${err instanceof Error ? err.message : String(err)}`;
          }
        }
        onTool({ name: 'web_search', args: { query, limit }, result: text.slice(0, 300), durationMs: Date.now() - startedAt });
      } else if (call.function.name === 'web_fetch') {
        const url = String(args.url ?? '').trim();
        if (!isPublicHttpUrl(url)) {
          text = '只允许抓取公网 http(s) 地址。';
          fetchFailed += 1;
        } else {
          try {
            const r = await withTimeout(
              runFetch(url, Math.min(fetchTimeoutMs, toolBudget), question),
              toolBudget,
              '抓取超时',
            );
            text = r.text;
            if (r.ok) fetchOk += 1;
            else fetchFailed += 1;
          } catch (err) {
            text = `抓取超时或失败：${err instanceof Error ? err.message : String(err)}`;
            fetchFailed += 1;
          }
        }
        onTool({ name: 'web_fetch', args: { url }, result: text.slice(0, 200), durationMs: Date.now() - startedAt });
      } else if (call.function.name === 'read_image') {
        const url = String(args.url ?? '').trim();
        const q = String(args.question ?? '').trim().slice(0, 200);
        if (!isPublicHttpUrl(url)) {
          text = '只允许读取公网 http(s) 图片地址。';
        } else if (imageCalls >= 3) {
          // 网关多模态偶发空正文；不限次的话模型会反复重试把时间/额度耗光
          text = '本题读图次数已达上限，不要再调用 read_image，请直接基于已有文字资料作答。';
        } else {
          imageCalls += 1;
          // 读图比普通抓取慢（下载 + 多模态推理）：允许最多 14s，但不能越过收尾兜底时间
          const imgBudget = Math.max(2000, Math.min(14_000, hardDeadline - startedAt - 2500));
          try {
            const r = await withTimeout(
              runImageRead(url, q || question, endpoint, imgBudget - 200),
              imgBudget,
              '读图超时',
            );
            text = r.ok ? r.text : `${r.text}（读图失败，不要重复调用 read_image）`;
            if (!r.ok && !/^读图失败/.test(text)) text = `读图失败：${text}`;
          } catch (err) {
            text = `读图超时或失败：${err instanceof Error ? err.message : String(err)}（不要重复调用 read_image）`;
          }
        }
        onTool({
          name: 'read_image',
          args: { url: url.slice(0, 300), question: q },
          result: text.slice(0, 300),
          durationMs: Date.now() - startedAt,
        });
      } else {
        text = `未知工具：${call.function.name}`;
      }

      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: text.slice(0, toolResultChars),
      });
    }
    // 省 token：下一步之前把更早步数的工具结果压短，避免整段上下文重复发送
    shrinkOldToolResults(messages, 4, 400);
  }

  // 步数/时间用尽：强制收敛成答案，绝不交空
  const leftover = Math.max(1200, hardDeadline - Date.now());
  const answer = await finalize(question, messages, finalSystem, endpoint, cheap, leftover);
  if (answer) return { answer, steps, toolCalls, searchHits, fetchOk, fetchFailed };

  // 收尾拿不到干净答案时，退回模型在检索轮里说过的最后一句人话
  const cleanLast = cleanFinalAnswer(lastContent);
  if (cleanLast) return { answer: cleanLast, steps, toolCalls, searchHits, fetchOk, fetchFailed };

  return { answer: '', steps, toolCalls, searchHits, fetchOk, fetchFailed };
}