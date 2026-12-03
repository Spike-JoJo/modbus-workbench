export interface AnsiSegment {
  text: string;
  color?: string;
  bold?: boolean;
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

const ANSI_REGEX = /\x1b\[([0-9;]*)m/g;

export function parseAnsiText(input: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let lastIndex = 0;
  let currentColor: string | undefined;
  let bold = false;

  let match: RegExpExecArray | null;
  while ((match = ANSI_REGEX.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: input.slice(lastIndex, match.index),
        color: currentColor,
        bold,
      });
    }

    const codes = match[1] ? match[1].split(';').map((c) => Number(c)) : [0];
    for (const code of codes) {
      if (code === 0) {
        currentColor = undefined;
        bold = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 22) {
        bold = false;
      } else if (code === 39) {
        currentColor = undefined;
      } else if (ANSI_COLORS[code]) {
        currentColor = ANSI_COLORS[code];
      }
    }

    lastIndex = ANSI_REGEX.lastIndex;
  }

  if (lastIndex < input.length) {
    segments.push({
      text: input.slice(lastIndex),
      color: currentColor,
      bold,
    });
  }

  return segments.length > 0 ? segments : [{ text: input }];
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}
