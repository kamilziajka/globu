const STAMP_RE = /^generated:\s/;
const AT_RE = /\bat:\s*"?([^",}\s]+)/;
const FENCE_RE = /^﻿?---\r?$/;
const OPEN = "<<<<<<< ";
const BASE = "||||||| ";
const CLOSE = ">>>>>>> ";

function stampedAt(line: string): number {
  return Date.parse(AT_RE.exec(line)?.[1] ?? "");
}

function laterStamp(ours: string[], theirs: string[]): string | null {
  if (ours.length !== 1 || theirs.length !== 1) return null;
  if (!STAMP_RE.test(ours[0]) || !STAMP_RE.test(theirs[0])) return null;
  const [mine, other] = [stampedAt(ours[0]), stampedAt(theirs[0])];
  if (Number.isNaN(mine) || Number.isNaN(other)) return null;
  return other > mine ? theirs[0] : ours[0];
}

export function settledStamps(text: string): string | null {
  const lines = text.split("\n");
  if (!FENCE_RE.test(lines[0])) return null;
  const out = [lines[0]];
  let settled = 0;
  let i = 1;
  while (i < lines.length) {
    const line = lines[i];
    i += 1;
    if (!line.startsWith(OPEN)) {
      out.push(line);
      if (FENCE_RE.test(line)) break;
      continue;
    }
    const sides: string[][] = [[], [], []];
    let side = 0;
    for (; i < lines.length && !lines[i].startsWith(CLOSE); i += 1) {
      if (lines[i].startsWith(BASE)) side = 1;
      else if (lines[i].replace(/\r$/, "") === "=======") side = 2;
      else sides[side].push(lines[i]);
    }
    const kept = laterStamp(sides[0], sides[2]);
    if (kept === null) return null;
    out.push(kept);
    settled += 1;
    i += 1;
  }
  const rest = lines.slice(i);
  if (settled === 0 || rest.some((line) => line.startsWith(OPEN))) return null;
  return [...out, ...rest].join("\n");
}
