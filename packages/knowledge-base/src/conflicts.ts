import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const OPEN = "<<<<<<< ";
const CLOSE = ">>>>>>> ";
const SEPARATOR = "=======";
const SKIPPED_DIRS = new Set(["node_modules", "dist"]);
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

function fenceOf(line: string): string | null {
  return FENCE_RE.exec(line)?.[1] ?? null;
}

function closesFence(fence: string, open: string): boolean {
  return fence[0] === open[0] && fence.length >= open.length;
}

function codeBlocks(lines: string[]): number[][] {
  const blocks: number[][] = [];
  let open: string | null = null;
  lines.forEach((line, index) => {
    const fence = fenceOf(line);
    if (open !== null) {
      blocks[blocks.length - 1].push(index);
      if (fence !== null && closesFence(fence, open)) open = null;
    } else if (fence !== null) {
      blocks.push([index]);
      open = fence;
    }
  });
  return blocks;
}

function completeConflicts(lines: string[], block: number[]): number[] {
  const found: number[] = [];
  let openAt = -1;
  let separatorAt = -1;
  for (const index of block) {
    const line = lines[index];
    if (line.startsWith(OPEN)) {
      openAt = index;
      separatorAt = -1;
    } else if (line === SEPARATOR && openAt >= 0) {
      separatorAt = index;
    } else if (line.startsWith(CLOSE) && separatorAt >= 0) {
      found.push(openAt + 1, separatorAt + 1, index + 1);
      openAt = -1;
      separatorAt = -1;
    }
  }
  return found;
}

export function conflictMarkerLines(text: string, markdown: boolean): number[] {
  const lines = text.split(/\r?\n/);
  const blocks = markdown ? codeBlocks(lines) : [];
  const skipped = new Set(blocks.flat());
  const found = blocks.flatMap((block) => completeConflicts(lines, block));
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
  return found.sort((a, b) => a - b);
}

function hasCloseAfter(lines: string[], from: number, skipped: Set<number>): boolean {
  return lines.some((line, index) => index > from && !skipped.has(index) && line.startsWith(CLOSE));
}

export function conflictsInFiles(root: string, files: string[]): string[] {
  return files.flatMap((file) => {
    if (file.split("/").some((part) => SKIPPED_DIRS.has(part))) return [];
    const full = path.join(root, file);
    if (!fs.existsSync(full)) return [];
    const text = fs.readFileSync(full, "utf8");
    if (text.includes("\0")) return [];
    return conflictMarkerLines(text, false).map((line) => `${file}:${line}: git conflict marker`);
  });
}

export function conflictsInRepo(root: string): string[] {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  return conflictsInFiles(root, files);
}

export function reportConflictsInRepo(root: string, print: (message: string) => void): number {
  const found = conflictsInRepo(root);
  for (const message of found) print(message);
  return found.length > 0 ? 1 : 0;
}
