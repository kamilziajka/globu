import { stripVTControlCharacters as plain } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { WorkerEvent } from "./events.js";
import { newRun, type RunRecord } from "./runs.js";
import { pullName, renderTree, sessionList } from "./session.js";
import { green, red } from "./tui.js";
import type { FollowUpRow, PlanEntry } from "./worker.js";

const NOW = new Date("2026-11-15T12:39:00.000Z");
const PULL = "https://github.com/acme/globu-sandbox/pull/7";
const DOCS = "https://github.com/acme/kb/pull/2";

function run(key: string, patch: Partial<RunRecord>): RunRecord {
  return { ...newRun(key, NOW, { jira: "Bot", github: null }), ...patch };
}

function event(type: string, key: string | undefined, more: object, time = "2026-11-15T12:41:00.000Z"): WorkerEvent {
  return { seq: 1, time, type, key, ...more } as WorkerEvent;
}

function entry(key: string, action: string, more: Partial<PlanEntry> = {}): PlanEntry {
  return { key, summary: `Summary of ${key}`, shard: "backend", action, ...more };
}

function row(key: string, url: string, state: FollowUpRow["state"], repairable = false): FollowUpRow {
  return { run: "r", key, url, number: 7, summary: `Pull of ${key}`, state, repairable };
}

function tree(list: ReturnType<typeof sessionList>, view: object = {}): string[] {
  return plain(renderTree(list, { header: "head", footer: "foot", ...view }))
    .split("\n")
    .slice(2, -3);
}

describe("sessionList", () => {
  it("names a pull request after its repository and number", () => {
    expect(pullName(PULL)).toBe("globu-sandbox#7");
    expect(pullName("file://C:\\remotes\\backend/pull/7")).toBe("backend#7");
  });

  it("turns a plan into issues, with blockers as children and a held resource as a message", () => {
    const list = sessionList();
    const blockers = [{ key: "MR-1", status: "In Review", pullRequests: [PULL, DOCS] }];
    const plan = [
      entry("MR-2", "would claim and run in backend (2 references resolved)"),
      entry("MR-3", "would release: 1 of 2 references missing"),
      entry("MR-4", "skipped, already assigned"),
      entry("MR-5", "waiting on MR-1 (In Review)", { blockers }),
      entry("MR-6", "waiting on gpu (held by render, pid 4)"),
      entry("MR-7", "claimed")
    ];
    expect(list.plan(plan, NOW)).toEqual(["MR-5 > MR-1 In Review", "MR-6 > waiting on gpu (held by render, pid 4)"]);
    expect(list.plan(plan, NOW)).toEqual([]);
    list.followUps([row("MR-1", PULL, "in review")]);
    expect(
      tree(list, {
        opened: new Map([
          ["MR-5", true],
          ["MR-6", true]
        ])
      })
    ).toEqual([
      "MR-7  Summary of MR-7  preparing",
      "MR-1  Pull of MR-1     in review  1 PR",
      "MR-2  Summary of MR-2  available  backend (2 references resolved)",
      "MR-5  Summary of MR-5  waiting",
      "└─ MR-1 (In Review), globu-sandbox#7 in review, kb#2",
      "MR-6  Summary of MR-6  waiting",
      "└─ 12:39 waiting on gpu (held by render, pid 4)",
      "MR-3  Summary of MR-3  not ready  1 of 2 references missing",
      "MR-4  Summary of MR-4  skipped    already assigned"
    ]);
    const later = [
      entry("MR-5", "waiting on MR-1 (Done)", { blockers: [{ ...blockers[0], status: "Done" }] }),
      entry("MR-6", "would claim and run in backend (0 references resolved)"),
      entry("MR-7", "skipped, already assigned")
    ];
    expect(list.plan(later, NOW)).toEqual(["MR-5 > MR-1 Done"]);
    expect(list.plan([entry("MR-5", "would claim and run in backend (0 references resolved)")], NOW)).toEqual([]);
    expect(tree(list).slice(0, 3)).toEqual([
      "MR-7  Summary of MR-7  preparing",
      "MR-1  Pull of MR-1     in review  1 PR",
      "MR-5  Summary of MR-5  available  backend (0 references resolved)"
    ]);
  });

  it("follows a run through its steps and keeps at most two messages, the newer replacing the older", () => {
    const list = sessionList();
    list.plan([entry("MR-1", "claimed")], NOW);
    expect(list.run(run("MR-1", { state: "running" }))).toEqual([]);
    expect(list.plan([entry("MR-1", "skipped, already assigned")], NOW)).toEqual([]);
    expect(list.event(event("setup", "MR-1", { command: "npm ci", outcome: "started" }))).toEqual([
      "MR-1 > setup: npm ci …"
    ]);
    expect(list.event(event("setup", "MR-1", { command: "npm ci", outcome: "ok" }))).toEqual([
      "MR-1 > setup: npm ci ✔"
    ]);
    expect(list.event(event("setup", "MR-1", { command: "npm ci", outcome: "ok" }))).toEqual([]);
    expect(list.event(event("running", "MR-1", { tree: "/t" }))).toEqual([]);
    const at = "2026-11-15T12:47:00.000Z";
    expect(list.event(event("running", "MR-1", { turns: 22, costUsd: 0.31 }, at))).toEqual([
      "MR-1 > claude running, 22 turns, 0.31 USD"
    ]);
    expect(tree(list)).toEqual([
      "MR-1  Summary of MR-1  running  since 12:39 UTC",
      "├─ 12:41 setup: npm ci ✔",
      "└─ 12:47 claude running, 22 turns, 0.31 USD"
    ]);
    list.event(event("notify-failed", "MR-1", { error: "exited with 1" }, at));
    expect(tree(list).slice(1)).toEqual([
      "├─ 12:47 claude running, 22 turns, 0.31 USD",
      "└─ 12:47 notification failed: exited with 1"
    ]);
    expect(list.event(event("cycle", undefined, {}))).toEqual([]);
    expect(list.event(event("claimed", "MR-1", {}))).toEqual([]);
    expect(list.event(event("setup", "MR-404", { command: "x", outcome: "failed" }))).toEqual([]);
    expect(list.run(run("MR-1", { state: "pushing" }))).toEqual([]);
    expect(tree(list)[0]).toBe("MR-1  Summary of MR-1  pushing  since 12:39 UTC");
  });

  it("shows a handed back issue once, with its pull requests, repairs and follow-ups below it", () => {
    const list = sessionList();
    const handed = run("MR-1", {
      state: "handed-back",
      outcome: "partial",
      pullRequests: [PULL, DOCS],
      followUpIssues: ["MR-9"]
    });
    list.run(run("MR-1", { state: "running" }));
    list.event(event("setup", "MR-1", { command: "npm ci", outcome: "timed out" }));
    expect(list.run(handed)).toEqual([
      "MR-1 > globu-sandbox#7 in review",
      "MR-1 > kb#2 in review",
      "MR-1 > MR-9 filed"
    ]);
    expect(list.run(handed)).toEqual([]);
    expect(tree(list)).toEqual(["MR-1    in review  partial, 2 PRs, 1 follow-up"]);
    list.run({ ...handed, outcome: "met", check: { verdict: "disagrees", costUsd: 0.04 } });
    expect(tree(list)).toEqual(["MR-1    in review  met, the check disagrees, 2 PRs, 1 follow-up"]);
    list.run(handed);
    expect(list.followUps([row("MR-1", PULL, "conflict", true), row("MR-1", DOCS, "in review")])).toEqual([
      "MR-1 > globu-sandbox#7 conflict"
    ]);
    expect(list.followUps([row("MR-1", PULL, "conflict", true)])).toEqual([]);
    const repair = run("MR-1", { id: "repair-1", repairOf: handed.id, state: "running", pullRequests: [PULL] });
    expect(list.run(repair)).toEqual(["MR-1 > globu-sandbox#7 repair 1 running"]);
    expect(list.run(repair)).toEqual([]);
    expect(list.run({ ...repair, state: "released", reason: "conflicts are left unresolved\nmore" })).toEqual([
      "MR-1 > globu-sandbox#7 repair 1 failed: conflicts are left unresolved"
    ]);
    expect(list.run({ ...repair, id: "repair-2", state: "handed-back" })).toEqual([
      "MR-1 > globu-sandbox#7 repair 2 repaired"
    ]);
    expect(tree(list)).toEqual([
      "MR-1  Pull of MR-1  conflict  partial",
      `├─ globu-sandbox#7 conflict  ${PULL}`,
      "│  ├─ repair 1 failed: conflicts are left unresolved",
      "│  └─ repair 2 repaired",
      `├─ kb#2 in review  ${DOCS}`,
      "└─ follow-up MR-9"
    ]);
    expect(list.pulls().map((pull) => [pull.name, pull.state, pull.repairable])).toEqual([
      ["globu-sandbox#7", "conflict", true],
      ["kb#2", "in review", false]
    ]);
    list.followUps([row("MR-1", PULL, "merged"), row("MR-1", DOCS, "closed")]);
    expect(tree(list)).toEqual(["MR-1  Pull of MR-1  merged  partial, 2 PRs, 1 follow-up"]);
    list.followUps([row("MR-1", PULL, "closed")]);
    expect(tree(list)[0]).toContain("closed");
  });

  it("puts a repair of a pull request it had not seen under a new issue, also while the issue runs", () => {
    const list = sessionList();
    const repair = run("MR-1", { repairOf: "r", state: "claimed", pullRequests: [PULL] });
    expect(list.run(repair)).toEqual(["MR-1 > globu-sandbox#7 in review", "MR-1 > globu-sandbox#7 repair 1 running"]);
    list.run(run("MR-2", { state: "running" }));
    list.followUps([row("MR-2", DOCS, "checks failing", true)]);
    expect(tree(list)[0]).toBe("MR-2  Pull of MR-2  running    since 12:39 UTC");
    expect(list.run(run("MR-3", { state: "handed-back", pullRequests: [DOCS] }))).toEqual(["MR-3 > kb#2 in review"]);
    expect(tree(list).slice(2)).toEqual(["MR-1                in review  1 PR", "MR-3                in review  1 PR"]);
    list.run(run("MR-2", { id: "repair-9", repairOf: "r", state: "running", pullRequests: [DOCS] }));
    expect(tree(list)[0]).toBe("MR-2  Pull of MR-2  running    since 12:39 UTC");
  });

  it("shows a release with its reason in full and the handback's question, and orders issues by urgency", () => {
    const list = sessionList();
    list.plan([entry("MR-2", "would claim and run in backend (0 references resolved)")], NOW);
    list.run(
      run("MR-3", { state: "released", reason: "setup failed:\nnpm ERR!", endedAt: "2026-11-15T12:51:00.000Z" })
    );
    list.run(run("MR-4", { state: "running" }));
    list.event(event("released", "MR-4", { reason: "the run made no commits" }));
    list.event(event("released", "MR-4", { question: "Create hello.js here or wait for MR-2?" }));
    list.event(event("branch-deleted", "MR-3", { branch: "agent/MR-3" }));
    expect(
      list.run(
        run("MR-4", { state: "released", reason: "the run made no commits", endedAt: "2026-11-15T12:50:00.000Z" })
      )
    ).toEqual([]);
    list.run(run("MR-5", { state: "running" }));
    list.followUps([row("MR-6", PULL, "in review")]);
    expect(tree(list, { selected: "MR-3" })).toEqual([
      "  MR-4                   released",
      '  ├─ 12:41 "Create hello.js here or wait for MR-2?"',
      "  └─ 12:50 the run made no commits",
      "  MR-5                   running    since 12:39 UTC",
      "  MR-6  Pull of MR-6     in review  1 PR",
      "○ MR-2  Summary of MR-2  available  backend (0 references resolved)",
      "● MR-3                   released",
      "  ├─ 12:51 setup failed:",
      "  │  npm ERR!",
      "  └─ 12:41 branch deleted"
    ]);
    expect(tree(list, { selected: null }).at(-1)).toBe("  MR-3                   released   2 notes");
  });

  it("keeps the question of a release when two newer messages arrive", () => {
    const list = sessionList();
    list.run(run("MR-4", { state: "running" }));
    list.event(event("released", "MR-4", { question: "Here or there?" }));
    list.run(run("MR-4", { state: "released", reason: "no commits", endedAt: "2026-11-15T12:50:00.000Z" }));
    list.event(event("notify-failed", "MR-4", { error: "spawn ENOENT" }));
    list.event(event("branch-deleted", "MR-4", { branch: "agent/MR-4" }));
    expect(tree(list)).toEqual([
      "MR-4    released",
      '├─ 12:41 "Here or there?"',
      "├─ 12:41 notification failed: spawn ENOENT",
      "└─ 12:41 branch deleted"
    ]);
  });

  it("forgets the question of an earlier release when the issue runs again or is released without one", () => {
    const list = sessionList();
    const released = run("MR-4", { state: "released", reason: "no commits", endedAt: "2026-11-15T12:50:00.000Z" });
    const ask = () => list.event(event("released", "MR-4", { question: "Here or there?" }));
    list.run(run("MR-4", { state: "running" }));
    ask();
    list.run(released);
    expect(tree(list).join("\n")).toContain('12:41 "Here or there?"');
    list.run(run("MR-4", { state: "running" }));
    expect(tree(list).join("\n")).not.toContain("Here or there?");
    ask();
    list.event(event("released", "MR-4", { reason: "no commits" }));
    list.run(released);
    expect(tree(list)).toEqual(["MR-4    released  1 note"]);
  });
});

describe("renderTree", () => {
  it("says when nothing matches", () => {
    expect(plain(renderTree(sessionList(), { header: "head", footer: "foot" }))).toBe(
      "head\n\nNo issues match the JQL right now.\n\nfoot\n"
    );
  });

  it("clips long summaries, marks what Enter acts on and offers repairable pull requests of open issues only", () => {
    const list = sessionList();
    const long = "A summary that goes on and on well past the width of its column";
    list.plan([entry("MR-1", "would claim and run in backend (0 references resolved)", { summary: long })], NOW);
    list.followUps([row("MR-2", PULL, "conflict", true), row("MR-3", DOCS, "merged")]);
    const selected = `MR-2 ${PULL}`;
    expect(list.targets({ header: "", footer: "", selected })).toEqual([
      { id: "MR-2", key: "MR-2", action: null },
      { id: selected, key: "MR-2", action: "repair", url: PULL },
      { id: "MR-1", key: "MR-1", action: "run" },
      { id: "MR-3", key: "MR-3", action: null }
    ]);
    const opened = new Map([
      ["MR-2", false],
      ["MR-3", true]
    ]);
    expect(list.targets({ header: "", footer: "", selected: "MR-2", opened }).map((target) => target.id)).toEqual([
      "MR-2",
      "MR-1",
      "MR-3"
    ]);
    const rendered = renderTree(list, { header: "head", footer: "foot", selected });
    expect(plain(rendered).split("\n").slice(2, -3)).toEqual([
      "  MR-2  Pull of MR-2                                      conflict",
      `● └─ globu-sandbox#7 conflict  ${PULL}`,
      "○ MR-1  A summary that goes on and on well past the wid…  available  backend (0 references resolved)",
      "  MR-3  Pull of MR-3                                      merged     1 PR"
    ]);
    expect(tree(list, { selected: "MR-2", opened })).toEqual([
      "● MR-2  Pull of MR-2                                      conflict   1 PR",
      "○ MR-1  A summary that goes on and on well past the wid…  available  backend (0 references resolved)",
      "  MR-3  Pull of MR-3                                      merged",
      `  └─ kb#2 merged  ${DOCS}`
    ]);
    expect(tree(list, { selected: null })[1]).toBe(`○ └─ globu-sandbox#7 conflict  ${PULL}`);
  });

  it("paints nothing green without a selection and keeps the red of a pull request that needs a person", () => {
    const list = sessionList();
    list.followUps([row("MR-2", PULL, "conflict", true)]);
    list.run(run("MR-5", { state: "running" }));
    list.event(event("setup", "MR-5", { command: "npm ci", outcome: "ok" }));
    vi.stubEnv("FORCE_COLOR", "1");
    const rendered = renderTree(list, { header: "head", footer: "foot" });
    const colours = [red(`└─ globu-sandbox#7 conflict  ${PULL}`), green("x").split("x")[0]];
    vi.unstubAllEnvs();
    expect(plain(rendered)).toContain("└─ 12:41 setup: npm ci ✔");
    expect(rendered).toContain(colours[0]);
    expect(rendered).not.toContain(colours[1]);
  });
});
