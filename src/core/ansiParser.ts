export interface AnsiSegment {
  text: string;
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
}

export interface AnsiState {
  color?: string;
  backgroundColor?: string;
  bold: boolean;
}

const ANSI_COLORS: Record<number, string> = {
  30: '#64748b',
  31: '#f87171',
  32: '#4ade80',
  33: '#facc15',
  34: '#60a5fa',
  35: '#c084fc',
  36: '#22d3ee',
  37: '#e2e8f0',
  90: '#94a3b8',
  91: '#fca5a5',
  92: '#86efac',
  93: '#fde047',
  94: '#93c5fd',
  95: '#d8b4fe',
  96: '#67e8f9',
  97: '#ffffff',
};

const ANSI_BG_COLORS: Record<number, string> = {
  40: '#0f172a',
  41: 'rgba(185, 28, 28, 0.45)',
  42: 'rgba(21, 128, 61, 0.45)',
  43: 'rgba(161, 98, 7, 0.45)',
  44: 'rgba(29, 78, 216, 0.45)',
  45: 'rgba(126, 34, 206, 0.45)',
  46: 'rgba(14, 116, 144, 0.45)',
  47: 'rgba(226, 232, 240, 0.25)',
  100: 'rgba(71, 85, 105, 0.5)',
  101: 'rgba(239, 68, 68, 0.45)',
  102: 'rgba(34, 197, 94, 0.45)',
  103: 'rgba(234, 179, 8, 0.45)',
  104: 'rgba(59, 130, 246, 0.45)',
  105: 'rgba(168, 85, 247, 0.45)',
  106: 'rgba(6, 182, 212, 0.45)',
  107: 'rgba(255, 255, 255, 0.3)',
};

const ANSI_SGR_SOURCE = '\\x1b\\[([0-9;]*)m';
const INCOMPLETE_CSI_TAIL_REGEX = /\x1b(?:\[[0-9;]*)?$/;
const MAX_PENDING_ESCAPE_LEN = 32;

function applySgrCodes(state: AnsiState, rawParams: string): void {
  const codes = rawParams ? rawParams.split(';').map((c) => (c === '' ? 0 : Number(c))) : [0];
  for (const code of codes) {
    if (Number.isNaN(code)) continue;
    if (code === 0) {
      state.color = undefined;
      state.backgroundColor = undefined;
      state.bold = false;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 22) {
      state.bold = false;
    } else if (code === 39) {
      state.color = undefined;
    } else if (code === 49) {
      state.backgroundColor = undefined;
    } else if (ANSI_COLORS[code]) {
      state.color = ANSI_COLORS[code];
    } else if (ANSI_BG_COLORS[code]) {
      state.backgroundColor = ANSI_BG_COLORS[code];
    }
  }
}

/**
 * 带跨行状态的 ANSI SGR 流式解析器：
 * - 保留前景色、背景色、粗体状态，解决固件多行日志只在首行发颜色码的问题；
 * - 缓存行尾被串口分包/超时切段劈开的不完整 ESC 序列，在下一次输入时无缝续接。
 */
export class AnsiStreamParser {
  private state: AnsiState = { bold: false };
  private pendingEscape = '';

  reset(): void {
    this.state = { bold: false };
    this.pendingEscape = '';
  }

  getState(): AnsiState {
    return { ...this.state };
  }

  parse(input: string): AnsiSegment[] {
    const combined = this.pendingEscape + input;
    this.pendingEscape = '';

    let body = combined;
    const tailMatch = INCOMPLETE_CSI_TAIL_REGEX.exec(combined);
    if (tailMatch && tailMatch[0].length <= MAX_PENDING_ESCAPE_LEN) {
      this.pendingEscape = tailMatch[0];
      body = combined.slice(0, tailMatch.index);
    }

    const segments: AnsiSegment[] = [];
    const regex = new RegExp(ANSI_SGR_SOURCE, 'g');
    let lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = regex.exec(body)) !== null) {
      if (match.index > lastIndex) {
        segments.push({
          text: body.slice(lastIndex, match.index),
          color: this.state.color,
          backgroundColor: this.state.backgroundColor,
          bold: this.state.bold,
        });
      }
      applySgrCodes(this.state, match[1]);
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < body.length) {
      segments.push({
        text: body.slice(lastIndex),
        color: this.state.color,
        backgroundColor: this.state.backgroundColor,
        bold: this.state.bold,
      });
    }

    return segments.length > 0 ? segments : [{ text: '' }];
  }
}

export function parseAnsiText(input: string): AnsiSegment[] {
  const parser = new AnsiStreamParser();
  return parser.parse(input);
}

export function stripAnsi(input: string): string {
  return input.replace(new RegExp(ANSI_SGR_SOURCE, 'g'), '');
}
