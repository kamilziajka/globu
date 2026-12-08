import { describe, expect, it } from "vitest";
import { initRepo, tempDir, write } from "../../testing/index.js";
import { conflictMarkerLines, conflictsInFiles, conflictsInRepo, reportConflictsInRepo } from "./conflicts.js";

const open = `${"<".repeat(7)} HEAD`;
const separator = "=".repeat(7);
const close = `${">".repeat(7)} origin/main`;

describe("conflictMarkerLines", () => {
  it("finds every line of a conflict block", () => {
    const text = ["a", open, "ours", separator, "theirs", close, "b"].join("\r\n");
    expect(conflictMarkerLines(text, false)).toEqual([2, 4, 6]);
  });

  it("finds a stray closing line on its own", () => {
    expect(conflictMarkerLines(["- entry", close, ""].join("\n"), true)).toEqual([2]);
  });

  it("leaves a separator that is not between an opening and a closing line", () => {
    expect(conflictMarkerLines(["Title", separator, "text"].join("\n"), true)).toEqual([]);
    expect(conflictMarkerLines([open, separator].join("\n"), true)).toEqual([1]);
    expect(conflictMarkerLines([separator, close].join("\n"), true)).toEqual([2]);
    expect(conflictMarkerLines(["<".repeat(7), ">".repeat(7)].join("\n"), false)).toEqual([]);
  });

  it("skips single marker lines and incomplete blocks inside fenced code blocks of Markdown", () => {
    const text = ["```text", open, "~~~", "````", "~~~~", separator, close, open, close, "~~~~"].join("\n");
    expect(conflictMarkerLines(text, true)).toEqual([]);
    expect(conflictMarkerLines(text, false)).toEqual([2, 6, 7, 8, 9]);
  });

  it("finds a complete conflict block inside a fenced code block of Markdown", () => {
    const text = [close, "```text", "a", open, "ours", separator, "theirs", close, "```"].join("\n");
    expect(conflictMarkerLines(text, true)).toEqual([1, 4, 6, 8]);
    const reopened = ["~~~", open, open, separator, close, close, "~~~"].join("\n");
    expect(conflictMarkerLines(reopened, true)).toEqual([3, 4, 5]);
  });

  it("checks lines after a fence closes and inside an unclosed fence does not", () => {
    expect(conflictMarkerLines(["```", "x", "```", close].join("\n"), true)).toEqual([4]);
    expect(conflictMarkerLines(["```", close].join("\n"), true)).toEqual([]);
  });
});

describe("conflictsInFiles", () => {
  it("names the file and line of every marker in a text file, fenced code blocks included", () => {
    const dir = tempDir();
    write(dir, "src/a.ts", ["const a = 1;", open, "const b = 2;", separator, "const b = 3;", close, ""].join("\n"));
    write(dir, "docs/note.md", ["```", open, "```", ""].join("\n"));
    write(dir, "clean.txt", "fine\n");
    write(dir, "image.bin", `\0${close}\n`);
    write(dir, "node_modules/x/index.js", `${close}\n`);
    write(dir, "pkg/dist/out.js", `${close}\n`);
    const files = [
      "src/a.ts",
      "docs/note.md",
      "clean.txt",
      "image.bin",
      "node_modules/x/index.js",
      "pkg/dist/out.js",
      "deleted.txt"
    ];
    expect(conflictsInFiles(dir, files)).toEqual([
      "src/a.ts:2: git conflict marker",
      "src/a.ts:4: git conflict marker",
      "src/a.ts:6: git conflict marker",
      "docs/note.md:2: git conflict marker"
    ]);
  });
});

describe("conflictsInRepo", () => {
  it("checks the files git tracks and no others", () => {
    const dir = initRepo(tempDir(), { "tracked file.md": `${close}\n`, "clean.txt": "fine\n" });
    write(dir, "untracked.txt", `${close}\n`);
    expect(conflictsInRepo(dir)).toEqual(["tracked file.md:1: git conflict marker"]);
    expect(conflictsInRepo(initRepo(tempDir(), { "clean.txt": "fine\n" }))).toEqual([]);
  });
});

describe("reportConflictsInRepo", () => {
  it("prints every marker and returns 1, or prints nothing and returns 0", () => {
    const printed: string[] = [];
    const dirty = initRepo(tempDir(), { "a.md": `${close}\n`, "b.txt": `${open}\n` });
    expect(reportConflictsInRepo(dirty, (message) => printed.push(message))).toBe(1);
    expect(printed).toEqual(["a.md:1: git conflict marker", "b.txt:1: git conflict marker"]);
    const clean = initRepo(tempDir(), { "clean.txt": "fine\n" });
    expect(reportConflictsInRepo(clean, (message) => printed.push(message))).toBe(0);
    expect(printed).toHaveLength(2);
  });
});
