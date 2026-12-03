/**
 * CLI 终端展示层：配色、加载动画（Spinner）、横幅与排版辅助函数。
 * 仅服务于命令行界面，不涉及业务逻辑。
 */

export const C = {
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
  reset: '\x1b[0m',
} as const;

/** Braille 旋转帧，比 |/-\ 更细腻 */
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * 阶段加载动画。
 * - 交互终端（TTY）：在同一行刷新旋转帧 + 阶段文案，结束时落定一行结果。
 * - 非交互环境（管道 / 测试脚本）：不渲染动画，stop 时打印一行静态文案，避免输出乱码。
 */
export class Spinner {
  private timer: NodeJS.Timeout | null = null;
  private frame = 0;
  private text = '';
  private readonly tty: boolean;

  constructor() {
    this.tty = process.stdout.isTTY === true;
  }

  /** 开始加载；可在运行中用 update 切换文案 */
  start(text: string): void {
    this.text = text;
    if (!this.tty) return;
    if (this.timer) clearInterval(this.timer);
    this.frame = 0;
    this.timer = setInterval(() => this.render(), 80);
    this.render();
  }

  /** 运行中切换阶段文案 */
  update(text: string): void {
    this.text = text;
  }

  /** 结束加载，落定一行 `symbol text` */
  stop(symbol: string, text?: string): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      // 清掉上一行动画残留
      process.stdout.write('\r' + ' '.repeat(Math.max(0, this.text.length + 4)) + '\r');
    }
    const line = symbol + ' ' + (text ?? this.text);
    console.log(line);
  }

  private render(): void {
    const glyph = FRAMES[this.frame % FRAMES.length];
    this.frame++;
    process.stdout.write('\r' + glyph + ' ' + this.text);
  }
}

/** 顶部横幅：项目名 + 模型 / 搜索源 / 工具 / 命令一览 */
export function banner(model: string): void {
  console.log('');
  console.log(C.cyan + '▓▒░ dsh-mini-agent v1.0.0 · 检索问答 Agent' + C.reset);
  console.log(
    C.gray + '  模型 ' + model + ' · 搜索源 deepseek · 工具 web-search / web-fetch' + C.reset,
  );
  console.log(
    C.gray + '  命令 /help 帮助 · /search 关键词 · /fetch 网址 · /exit 退出' + C.reset,
  );
  rule();
}

/** 小节标题，如「▶ web-search」 */
export function section(title: string): void {
  console.log('');
  console.log(C.cyan + '▶ ' + title + C.reset);
}

/** 灰色分隔线 */
export function rule(width = 56): void {
  console.log(C.gray + '─'.repeat(width) + C.reset);
}

/** 底部状态行：耗时 / 条数 / 模型等汇总信息 */
export function statusLine(parts: string[]): void {
  if (parts.length === 0) return;
  console.log(C.gray + '—— ' + parts.join(' · ') + C.reset);
}
