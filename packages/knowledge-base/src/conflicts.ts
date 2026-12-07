const OPEN = "<<<<<<< ";
const CLOSE = ">>>>>>> ";
const SEPARATOR = "=======";
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

function fenceOf(line: string): string | null {
  return FENCE_RE.exec(line)?.[1] ?? null;
}

function closesFence(fence: string, open: string): boolean {
  return fence[0] === open[0] && fence.length >= open.length;
}

function codeLines(lines: string[]): Set<number> {
  const inCode = new Set<number>();
  let open: string | null = null;
  lines.forEach((line, index) => {
    const fence = fenceOf(line);
    if (open !== null) {
      inCode.add(index);
      if (fence !== null && closesFence(fence, open)) open = null;
    } else if (fence !== null) {
      inCode.add(index);
      open = fence;
    }
  });
  return inCode;
}

export function conflictMarkerLines(text: string, markdown: boolean): number[] {
  const lines = text.split(/\r?\n/);
  const skipped = markdown ? codeLines(lines) : new Set<number>();
  const found: number[] = [];
  let lastOpen = -1;
  lines.forEach((line, index) => {
    if (skipped.has(index)) return;
    if (line.startsWith(OPEN)) {
      lastOpen = index;
      found.push(index + 1);
    } else if (line.startsWith(CLOSE)) {
      found.push(index + 1);
    } else if (line === SEPARATOR && lastOpen >= 0 && hasCloseAfter(lines, index, skipped)) {
      found.push(index + 1);
    }
  });
  return found;
}

function hasCloseAfter(lines: string[], from: number, skipped: Set<number>): boolean {
  return lines.some((line, index) => index > from && !skipped.has(index) && line.startsWith(CLOSE));
}
