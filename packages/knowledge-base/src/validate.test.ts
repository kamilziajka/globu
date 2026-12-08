import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { baseIndex, tempDir, write } from "../../testing/index.js";
import { validateBase, validateRepo } from "./validate.js";

function basenames(errors: { file: string; message: string }[]): string[] {
  return errors.map((err) => `${path.basename(err.file)}: ${err.message}`);
}

describe("validateBase", () => {
  it("passes a base whose concept docs all have a type", () => {
    const root = tempDir();
    write(root, "docs/index.md", baseIndex("demo"));
    write(root, "docs/log.md", "# log\n");
    write(root, "docs/topics/good.md", '---\ntype: "Note"\n---\n\nFine.\n');
    write(root, "docs/diagram.png", "not markdown");
    expect(validateBase(path.join(root, "docs")).errors).toEqual([]);
  });

  it("reports every structural problem", () => {
    const root = tempDir();
    write(root, "docs/index.md", "# no frontmatter\n");
    write(root, "docs/a-bare.md", "No frontmatter here.\n");
    write(root, "docs/b-empty-type.md", '---\ntype: " "\n---\n');
    write(root, "docs/c-no-type.md", "---\ntitle: x\n---\n");
    write(root, "docs/d-broken.md", "---\nkey: [unclosed\n---\n");
    const errors = basenames(validateBase(path.join(root, "docs")).errors);
    expect(errors[0]).toBe("index.md: index.md is missing `okf_version`");
    expect(errors[1]).toBe("a-bare.md: missing YAML frontmatter block");
    expect(errors[2]).toBe("b-empty-type.md: missing or empty required `type` field");
    expect(errors[3]).toBe("c-no-type.md: missing or empty required `type` field");
    expect(errors[4]).toMatch(/^d-broken.md: unparseable YAML frontmatter: /);
    expect(errors).toHaveLength(5);
  });

  it("warns about malformed optional fields without failing the base", () => {
    const root = tempDir();
    write(root, "docs/index.md", baseIndex("demo"));
    write(root, "docs/fresh.md", '---\ntype: "Note"\nstale_after: 2027-04-01T00:00:00Z\n---\n');
    write(root, "docs/old.md", '---\ntype: "Note"\nstatus: final\nverified: "2026-10-09"\n---\n');
    write(root, "docs/untyped.md", "---\nstale_after: soon\n---\n");
    const result = validateBase(path.join(root, "docs"));
    expect(basenames(result.errors)).toEqual(["untyped.md: missing or empty required `type` field"]);
    expect(basenames(result.warnings)).toEqual([
      'old.md: `verified` should be a mapping or a list of `{ by, at }`, got "2026-10-09"',
      'old.md: `status` should be draft, stable or deprecated, got "final"',
      'untyped.md: `stale_after` should be an ISO 8601 datetime with an offset, such as 2026-11-05T08:00:00Z, got "soon"'
    ]);
    expect(validateRepo(root).warnings).toHaveLength(3);
  });

  it.skipIf(process.platform === "win32")(
    "reports a dangling Markdown symlink on its file, a log.md included, and does not throw",
    () => {
      const root = tempDir();
      const docs = path.join(root, "docs");
      write(root, "docs/index.md", baseIndex("demo"));
      fs.symlinkSync(path.join(root, "gone.md"), path.join(docs, "dangling.md"));
      fs.symlinkSync(path.join(root, "gone.md"), path.join(docs, "log.md"));
      const errors = basenames(validateBase(docs).errors);
      expect(errors).toHaveLength(2);
      expect(errors[0]).toMatch(/^dangling\.md: unparseable YAML frontmatter: ENOENT/);
      expect(errors[1]).toMatch(/^log\.md: cannot be read: ENOENT/);
    }
  );

  it("reports git conflict markers in any Markdown file of the base, outside fenced code", () => {
    const open = `${"<".repeat(7)} HEAD`;
    const close = `${">".repeat(7)} origin/main`;
    const separator = "=".repeat(7);
    const root = tempDir();
    write(root, "docs/index.md", baseIndex("demo"));
    write(root, "docs/log.md", `# log\n\n- 2026-12-07: entry\n${close}\n`);
    write(
      root,
      "docs/merged.md",
      `---\ntype: "Note"\n${open}\nstatus: draft\n${separator}\nstatus: stable\n${close}\n---\n`
    );
    write(root, "docs/shown.md", `---\ntype: "Note"\n---\n\n\`\`\`text\n${open}\n\`\`\`\n`);
    write(
      root,
      "docs/shared.md",
      `---\ntype: "Note"\n---\n\n\`\`\`text\n${open}\nours\n${separator}\ntheirs\n${close}\n\`\`\`\n`
    );
    const errors = basenames(validateBase(path.join(root, "docs")).errors);
    expect(errors[0]).toMatch(/^merged.md: unparseable YAML frontmatter: /);
    expect(errors.slice(1)).toEqual([
      "log.md: git conflict marker at line 4",
      "merged.md: git conflict marker at line 3",
      "merged.md: git conflict marker at line 5",
      "merged.md: git conflict marker at line 7",
      "shared.md: git conflict marker at line 6",
      "shared.md: git conflict marker at line 8",
      "shared.md: git conflict marker at line 10"
    ]);
  });

  it("passes a base whose only marker line is an example inside a fenced code block", () => {
    const root = tempDir();
    write(root, "docs/index.md", baseIndex("demo"));
    write(root, "docs/shown.md", `---\ntype: "Note"\n---\n\n\`\`\`text\n${"<".repeat(7)} HEAD\n\`\`\`\n`);
    expect(validateBase(path.join(root, "docs")).errors).toEqual([]);
  });

  it("reports a missing index", () => {
    const docsDir = path.join(tempDir(), "docs");
    expect(basenames(validateBase(docsDir).errors)).toEqual(["index.md: missing required index.md"]);
  });
});

describe("validateRepo", () => {
  it("validates every base under a directory", () => {
    const root = tempDir();
    write(root, "docs/index.md", baseIndex("root"));
    write(root, "pkg/docs/index.md", baseIndex("pkg"));
    write(root, "pkg/docs/bad.md", "bare\n");
    const { results, errors } = validateRepo(root);
    expect(results.map((result) => result.errors.length)).toEqual([0, 1]);
    expect(errors).toHaveLength(1);
  });

  it("validates a base directory passed directly", () => {
    const root = tempDir();
    write(root, "wiki/index.md", baseIndex("root"));
    expect(validateRepo(path.join(root, "wiki")).errors).toEqual([]);
  });

  it("fails when there is no base", () => {
    const root = tempDir();
    expect(validateRepo(root)).toEqual({
      results: [],
      errors: [{ file: root, message: "no OKF bases found" }],
      warnings: []
    });
  });
});
