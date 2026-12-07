import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir, write } from "../packages/testing/index.js";
import { findConflicts, trackedFiles } from "../scripts/conflict-markers.ts";

const open = `${"<".repeat(7)} HEAD`;
const separator = "=".repeat(7);
const close = `${">".repeat(7)} origin/main`;

function repo(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "."], { cwd: dir });
  return dir;
}

describe("conflict marker check", () => {
  it("names the file and line of every marker in a tracked text file", () => {
    const dir = repo({
      "src/a.ts": ["const a = 1;", open, "const b = 2;", separator, "const b = 3;", close, ""].join("\n"),
      "docs/note.md": ["```", open, "```", ""].join("\n"),
      "clean.txt": "fine\n",
      "image.bin": `\0${close}\n`,
      "node_modules/x/index.js": `${close}\n`,
      "pkg/dist/out.js": `${close}\n`
    });
    const files = trackedFiles(dir);
    expect(files).not.toContain("node_modules/x/index.js");
    expect(files).not.toContain("pkg/dist/out.js");
    expect(findConflicts(dir, [...files, "deleted.txt"])).toEqual([
      "src/a.ts:2: git conflict marker",
      "src/a.ts:4: git conflict marker",
      "src/a.ts:6: git conflict marker"
    ]);
  });

  it("passes this repository", () => {
    const root = path.join(import.meta.dirname, "..");
    expect(findConflicts(root, trackedFiles(root))).toEqual([]);
  });
});
