const FIELD_RE = /^(generated|verified):\s/;
const AT_RE = /\bat:\s*"?([^",}\s]+)/g;
const FENCE_RE = /^﻿?---\r?$/;
const OPEN = "<<<<<<< ";
const BASE = "||||||| ";
const CLOSE = ">>>>>>> ";

function latest(line: string): number {
  const times = [...line.matchAll(AT_RE)].map((match) => Date.parse(match[1]));
  return times.length === 0 ? Number.NaN : Math.max(...times);
}

function laterStamp(ours: string[], theirs: string[]): string | null {
  if (ours.length !== 1 || theirs.length !== 1) return null;
  const field = FIELD_RE.exec(ours[0])?.[1];
  if (field === undefined || FIELD_RE.exec(theirs[0])?.[1] !== field) return null;
  const [mine, other] = [latest(ours[0]), latest(theirs[0])];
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
