/**
 * 答案净化公用工具：把模型「不像答案」的输出识别出来。
 *
 * 2026-12-31 老师群里点名的问题（我们自己 12-17 的 trace 里也出现过一次）：
 * 1) 模型把工具调用语法当正文吐出来 —— DeepSeek 的 DSML 标记：
 *      <｜｜ calls> <｜｜ invoke name="web_search"> <｜｜ parameter name="query">…
 *    以及 <tool_call>、</invoke> 这类标签。这是调用格式被网关/模型错乱成纯文本，不是答案。
 * 2) 模型把答案包在 ```markdown 代码块里 —— 只取第一行会得到 "```markdown" 这种垃圾答案。
 * 3) 模型写小作文（几百上千字）—— 自动评测只比对结论，长答案既烧 token 又容易判错。
 */

/** 正文里是否残留工具调用语法（DSML 标记 / invoke、parameter 标签 / <tool_call> 等） */
export function hasToolTalk(text: string): boolean {
  if (!text) return false;
  return (
    /DSML/i.test(text) ||
    // DeepSeek 的 <｜｜...> 标记（全角或半角竖线，可能被转义成带空格的形式）
    /[<＜]\s*[｜|]/.test(text) ||
    /[｜|]\s*[>＞]/.test(text) ||
    // XML 风格的函数调用标签
    /<\/?(?:tool_call|tool_calls|invoke|parameter|function_calls|function_call)\b/i.test(text) ||
    /\binvoke\s+name\s*=/i.test(text) ||
    /<\s*parameter\s+name\s*=/i.test(text)
  );
}

/** 代码块围栏行：``` / ```markdown / ~~~ 等 */
export function isFenceLine(line: string): boolean {
  return /^\s*(?:```|~~~)/.test(line);
}

/** 去掉正文里的代码块围栏（行内的 ```markdown 也一起去掉），供答案净化使用 */
export function stripFences(text: string): string {
  return text.replace(/`{3,}[A-Za-z0-9_+.-]*/g, '');
}
