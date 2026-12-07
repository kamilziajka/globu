import type { JiraIssue } from "./jira.js";

export type CheckVerdict = "agrees" | "disagrees" | "not run";
export type OutcomeCheck = { verdict: CheckVerdict; costUsd: number; report: string };
export type CheckDiff = { shard: string; file: string };

export const CHECK_TOOLS = ["Read", "Grep", "Glob"];
export const CHECK_TURNS = 20;

const VERDICT_RE = /^[\s>*_#-]*verdict[\s*_]*:[\s*_]*(agrees|disagrees)\b/im;

export function checkInput(issue: JiraIssue, handback: string): string {
  return [
    `# ${issue.key}: ${issue.summary}`,
    "",
    "## Issue description",
    "",
    issue.description.trim() || "(empty)",
    "",
    "## Handback of the run",
    "",
    handback.trim(),
    ""
  ].join("\n");
}

export function checkPrompt(inputFile: string, diffs: CheckDiff[]): string {
  const files = diffs.map((diff) => `- ${diff.file}: the diff of the run's commits in ${diff.shard}`).join("\n");
  return [
    "You check a coding run's handback against its issue. You did not write the change and you change nothing.",
    `Read ${inputFile}: the issue and the run's handback, whose Summary starts with the run's own Outcome line. Then read the diffs:`,
    files,
    "Take the acceptance criteria from the issue: its acceptance criteria or Done when section, else what its summary and description ask for. For each criterion decide met, not met or cannot tell from the diff alone, and name the file and hunk in the diff that shows it.",
    "Answer in plain Markdown without headings. The first line is `Verdict: agrees` when the handback's Outcome line holds, `Verdict: disagrees` when it does not. Then one bullet per criterion: `- met|not met|cannot tell: <criterion> (<file and place in the diff>)`. When you disagree, add one sentence on why. Keep it short."
  ].join("\n");
}

export function parseCheck(result: string | null): Pick<OutcomeCheck, "verdict" | "report"> | null {
  const text = result?.trim() ?? "";
  const match = VERDICT_RE.exec(text);
  if (match === null) return null;
  return { verdict: match[1].toLowerCase() as CheckVerdict, report: text };
}

export function checkSection(check: OutcomeCheck): string {
  const body =
    check.verdict === "not run"
      ? `Not run: ${check.report}. The outcome above is the run's own claim and was not checked.`
      : check.report;
  return `## Handback check\n\n${body}\n\n`;
}

export function outcomeNotes(outcome: unknown, verdict: unknown): string[] {
  const notes = typeof outcome === "string" ? [outcome] : [];
  return verdict === "disagrees" ? [...notes, "the check disagrees"] : notes;
}
