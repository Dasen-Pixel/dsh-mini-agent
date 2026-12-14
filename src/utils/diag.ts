/**
 * 轻量排障日志：Runner 不展示 Agent 的 stderr，需要把关键链路写进固定文件。
 * 仅当设置了 DSH_DIAG_FILE 或默认路径可写时才写，失败静默。
 */
import fs from 'node:fs';

export function diagNote(message: string): void {
  const file = process.env.DSH_DIAG_FILE || '/root/agent-diag.log';
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch {
    /* 忽略 */
  }
}

/** 从错误里挖出最内层 cause，TLS/DNS 失败的信息通常在 cause 里 */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur; i += 1) {
    if (cur instanceof Error) {
      parts.push(`${cur.name}: ${cur.message}`);
      cur = (cur as { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(' <- ');
}
