import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { conflictMarkerLines } from "../packages/knowledge-base/src/conflicts.ts";

const SKIPPED_DIRS = new Set(["node_modules", "dist"]);

export function trackedFiles(root: string): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && !file.split("/").some((part) => SKIPPED_DIRS.has(part)));
}

export function findConflicts(root: string, files: string[]): string[] {
  return files.flatMap((file) => {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) return [];
    const text = fs.readFileSync(full, "utf8");
    if (text.includes("\0")) return [];
    return conflictMarkerLines(text, file.endsWith(".md")).map((line) => `${file}:${line}: git conflict marker`);
  });
}

if (import.meta.main) {
  const root = path.join(import.meta.dirname, "..");
  const found = findConflicts(root, trackedFiles(root));
  for (const message of found) console.error(message);
  if (found.length > 0) process.exitCode = 1;
}
