import { describe, expect, it } from "vitest";
import type { JiraIssue } from "./jira.js";
import { checkInput, checkPrompt, checkSection, outcomeNotes, parseCheck } from "./outcome-check.js";

const ISSUE: JiraIssue = {
  key: "MR-7",
  summary: "Add the thing",
  description: "## Acceptance criteria\n\n- The thing exists.\n",
  labels: [],
  status: "Delivery",
  statusId: "1",
  assignee: null,
  comments: [],
  fields: {}
};

describe("outcome check", () => {
  it("gives the check the issue and the handback, and the diffs by path", () => {
    expect(checkInput(ISSUE, "## Summary\n\nOutcome: met\n")).toBe(
      "# MR-7: Add the thing\n\n## Issue description\n\n## Acceptance criteria\n\n- The thing exists.\n\n## Handback of the run\n\n## Summary\n\nOutcome: met\n"
    );
    expect(checkInput({ ...ISSUE, description: " " }, "x")).toContain("## Issue description\n\n(empty)\n");
    const prompt = checkPrompt("/run/check/issue.md", [
      { shard: "backend", file: "/run/check/backend.diff" },
      { shard: "docs", file: "/run/check/docs.diff" }
    ]);
    expect(prompt).toContain("Read /run/check/issue.md:");
    expect(prompt).toContain(
      "- /run/check/backend.diff: the diff of the run's commits in backend\n- /run/check/docs.diff: the diff of the run's commits in docs"
    );
    expect(prompt).toContain("`Verdict: agrees`");
  });

  it("reads the verdict wherever its Markdown puts it and nothing without one", () => {
    expect(parseCheck("  Verdict: agrees\n- met: a (x.ts)\n")).toEqual({
      verdict: "agrees",
      report: "Verdict: agrees\n- met: a (x.ts)"
    });
    expect(parseCheck("**Verdict:** Disagrees\n- not met: b")?.verdict).toBe("disagrees");
    expect(parseCheck("All good.")).toBeNull();
    expect(parseCheck(null)).toBeNull();
  });

  it("writes the section and the notes a disagreement adds", () => {
    expect(checkSection({ verdict: "agrees", costUsd: 0.01, report: "Verdict: agrees" })).toBe(
      "## Handback check\n\nVerdict: agrees\n\n"
    );
    expect(checkSection({ verdict: "not run", costUsd: 0, report: "timed out after 10.0 min" })).toBe(
      "## Handback check\n\nNot run: timed out after 10.0 min. The outcome above is the run's own claim and was not checked.\n\n"
    );
    expect(outcomeNotes("met", "disagrees")).toEqual(["met", "the check disagrees"]);
    expect(outcomeNotes(undefined, "disagrees")).toEqual(["the check disagrees"]);
    expect(outcomeNotes("partial", "agrees")).toEqual(["partial"]);
    expect(outcomeNotes(null, undefined)).toEqual([]);
  });
});
