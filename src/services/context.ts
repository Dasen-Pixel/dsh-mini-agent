/**
 * 上下文压缩：在不增加任何模型调用的前提下，把「爬到的全文」压成「问题的答案所在段落」。
 *
 * 榜单按「输入 token 升序」排序，而抓到的网页动辄几千字，整篇喂进去绝大多数是噪声。
 * 这里用纯本地的 IDF 打分挑句子：零额外 token，零额外耗时。
 */

/** 中文虚词 / 疑问字：成对出现时直接丢弃，避免「的网」「在哪」这类噪声 gram */
const STOP_CHARS = new Set(
  (
    '的了是在和与及或而但也就都把被让给对从到为以于其这那有个中上下不没很更最还又再' +
    '我你他她它我们你们他们自己什么怎样如何哪里哪个谁哪些哪些吗呢吧啊呀嘛哦' +
    '请问帮查找搜一下关于以及这些那些这样那样这么那么可以能够应该需要' +
    '一二三四五六七八九十两多多少少几几年月日时分秒'
  ).split(''),
);

/** 疑问 / 指令类 gram：不是实体，不该参与打分 */
const NOISE_GRAMS = new Set([
  '什么', '怎么', '怎样', '如何', '哪里', '哪个', '哪些', '多少', '多少', '是否',
  '请问', '帮我', '查找', '搜索', '一下', '关于', '以及', '这些', '那些',
  '这样', '那样', '这么', '那么', '可以', '能够', '应该', '需要', '为什',
  '么叫', '么是',
]);

const EN_STOP = new Set(
  (
    'the a an is are was were of to and or in on for with as by at be this that it ' +
    'from not but if then than which what who how why when where can could should would'
  ).split(' '),
);

/** 切开句子：中英标点 + 换行，保留分隔符便于还原 */
function splitSentences(text: string): string[] {
  const raw = text.split(/(?<=[。！？；!?;\n])/);
  return raw.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** 从问题里抽取「实词 gram」，作为相关性打分的字典 */
function queryGrams(query: string): string[] {
  const grams = new Set<string>();

  // 英文单词与数字串
  const latin = query.match(/[A-Za-z][A-Za-z0-9._-]*|\d+(?:\.\d+)?/g) ?? [];
  for (const word of latin) {
    const lower = word.toLowerCase();
    if (lower.length >= 2 && !EN_STOP.has(lower)) grams.add(lower);
  }

  // 中文连续串切成 2-gram / 3-gram
  const cjkRuns = query.match(/[\u4e00-\u9fa5]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) continue;
    for (const size of [3, 2]) {
      for (let i = 0; i + size <= run.length; i++) {
        const gram = run.slice(i, i + size);
        if (NOISE_GRAMS.has(gram)) continue;
        // 组成 gram 的字全是虚词，说明不是实体
        if (Array.from(gram).every((ch) => STOP_CHARS.has(ch))) continue;
        grams.add(gram);
      }
    }
  }

  return Array.from(grams);
}

interface ScoredSentence {
  page: number;
  index: number;
  text: string;
  score: number;
}

/**
 * 从多篇正文里挑出与问题最相关的句子，凑到总预算。
 * 打分用 IDF：只在少数句子里出现的词权重更高，能压住「报道」「记者」这类高频词。
 */
function scoreSentences(
  pages: string[],
  grams: string[],
): ScoredSentence[] {
  const perPage: string[][] = pages.map((content) => splitSentences(content));
  const total = perPage.reduce((sum, list) => sum + list.length, 0);

  // 统计每个 gram 出现在多少句里
  const df = new Map<string, number>();
  for (const list of perPage) {
    for (const sentence of list) {
      const lower = sentence.toLowerCase();
      for (const gram of grams) {
        if (lower.includes(gram)) df.set(gram, (df.get(gram) ?? 0) + 1);
      }
    }
  }

  const scored: ScoredSentence[] = [];
  perPage.forEach((list, page) => {
    list.forEach((text, index) => {
      const lower = text.toLowerCase();
      let score = 0;
      for (const gram of grams) {
        const hit = df.get(gram) ?? 0;
        if (hit > 0 && lower.includes(gram)) {
          // 出现得越少，单次命中越值钱
          score += Math.log(1 + total / hit);
        }
      }
      // 过短的句子（标题、栏目名）扣权，避免选出一堆碎句
      if (text.length < 12) score *= 0.5;
      if (score > 0) scored.push({ page, index, text, score });
    });
  });

  return scored;
}

export interface PassageSource {
  title: string;
  url: string;
  content: string;
}

/**
 * 把多篇网页正文压缩成「答案所在段落」。
 * 返回的文本按页归组，句子保持原文顺序，并带上下文邻句。
 *
 * @param pages 抓取成功的网页
 * @param query 用户问题（或检索词）
 * @param totalBudget 全部页码合计的字符预算
 */
export function compressPages(
  pages: PassageSource[],
  query: string,
  totalBudget: number,
): string {
  if (pages.length === 0) return '';

  const grams = queryGrams(query);
  if (grams.length === 0) {
    // 抽不出实词时退回截断，保证不空手
    return pages
      .map((p, i) => `[正文${i + 1}] ${p.title}\n${p.content.slice(0, totalBudget)}`)
      .join('\n\n');
  }

  const scored = scoreSentences(
    pages.map((p) => p.content),
    grams,
  );

  // 贪心：按分降序取句，短句优先（同样信息量更省 token）
  const picked: ScoredSentence[] = [];
  let used = 0;
  const sorted = scored.sort((a, b) => b.score - a.score || a.text.length - b.text.length);
  for (const item of sorted) {
    if (used + item.text.length > totalBudget) continue;
    picked.push(item);
    used += item.text.length;
    if (used >= totalBudget * 0.98) break;
  }

  // 没有任何句子命中关键词：说明这页与问题无关，退回首页开头，别让上下文彻底空掉
  if (picked.length === 0) {
    const first = pages[0];
    return `[正文1] ${first.title}\n${first.content.slice(0, totalBudget)}`;
  }

  // 补邻句：单句常缺主语，带上前后一句让模型读得懂
  const byPage = new Map<number, Set<number>>();
  for (const item of picked) {
    const set = byPage.get(item.page) ?? new Set<number>();
    set.add(item.index);
    byPage.set(item.page, set);
  }
  let nearestBudget = used;
  for (const [page, set] of byPage) {
    const original = splitSentences(pages[page].content);
    const expanded = new Set(set);
    for (const index of set) {
      for (const near of [index - 1, index + 1]) {
        if (near >= 0 && near < original.length && !expanded.has(near)) {
          if (nearestBudget + original[near].length > totalBudget * 1.2) continue;
          expanded.add(near);
          nearestBudget += original[near].length;
        }
      }
    }
    byPage.set(page, expanded);
  }

  const blocks: string[] = [];
  for (const [page, set] of Array.from(byPage.entries()).sort((a, b) => a[0] - b[0])) {
    const original = splitSentences(pages[page].content);
    const lines = Array.from(set)
      .sort((a, b) => a - b)
      .map((i) => original[i])
      .filter(Boolean);
    blocks.push(`[正文${page + 1}] ${pages[page].title} (${pages[page].url})\n${lines.join('\n')}`);
  }

  // 数字摘录：PDF（尤其财报）抽出来的标签常丢，只剩一行行数字。
  // 这些行按关键词匹配不进正文，但对“金额/数量”类题是唯一证据，单独补一小块。
  const numeric: string[] = [];
  const numericBudget = 360;
  let numericUsed = 0;
  for (const page of pages) {
    const candidates = page.content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 2 && line.length <= 140)
      .filter((line) => (line.match(/-?\d[\d,.]*/g) ?? []).length >= 2)
      .filter((line) => !/^\d{1,3}$/.test(line));
    for (const line of candidates) {
      if (numericUsed + line.length > numericBudget) break;
      numeric.push(line);
      numericUsed += line.length + 1;
    }
    if (numericUsed + 40 > numericBudget) break;
  }
  if (numeric.length > 0) {
    blocks.push(`[数字摘录] 来自正文表中含多个数字的行，标签可能缺失\n${numeric.join('\n')}`);
  }
  return blocks.join('\n\n');
}

/** 归一化用于相似度比较：去标点空白，转小写 */
function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
}

function shingles(text: string, size = 4): Set<string> {
  const clean = normalize(text);
  const out = new Set<string>();
  for (let i = 0; i + size <= clean.length; i++) out.add(clean.slice(i, i + size));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * 搜索结果去重：同链接（忽略 #锚点）只留一条，摘要高度重复的转载稿也只留一条。
 * 少一条重复结果，就是少几百字喂给模型。
 */
export function dedupeResults<T extends { url: string; title: string; summary?: string; snippet?: string; content?: string }>(
  results: T[],
  threshold = 0.7,
): T[] {
  const kept: T[] = [];
  const seenUrls = new Set<string>();
  const signatures: Set<string>[] = [];

  for (const item of results) {
    const bare = item.url.split('#')[0];
    if (seenUrls.has(bare)) continue;
    seenUrls.add(bare);

    const body = `${item.title} ${item.summary || item.snippet || ''}`.slice(0, 600);
    const sig = shingles(body);
    if (signatures.some((prev) => jaccard(prev, sig) >= threshold)) continue;
    signatures.push(sig);
    kept.push(item);
  }

  return kept;
}
