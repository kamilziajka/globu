import path from "node:path";
import { stripVTControlCharacters as plain } from "node:util";
import { describe, expect, it } from "vitest";
import { register } from "../../globu-core/src/index.js";
import { captureIo, initRepo, tempDir, write } from "../../testing/index.js";
import { loadWorkerConfig } from "./config.js";
import { emit } from "./events.js";
import type { Runner } from "./exec.js";
import type { JiraClient, JiraIssue } from "./jira.js";
import { newRun } from "./runs.js";
import { type Key, narrating, PICK_KEYS, parseMode, type ReadKey, start } from "./start.js";
import { recordUsage } from "./subscription.js";
import { CLEAR, HIDE_CURSOR, SHOW_CURSOR } from "./tui.js";
import { once, type WorkerDeps } from "./worker.js";

const NOW = new Date("2026-11-13T10:42:00.000Z");

function issue(key: string, summary: string): JiraIssue {
  return {
    key,
    summary,
    description: "",
    labels: ["repo:backend"],
    status: "Ready for delivery",
    statusId: "1",
    assignee: null,
    comments: [],
    fields: {}
  };
}

function jira(issues: JiraIssue[], overrides: Partial<JiraClient> = {}): JiraClient {
  const store = new Map(issues.map((entry) => [entry.key, structuredClone(entry)]));
  const get = (key: string) => store.get(key) as JiraIssue;
  return {
    myself: async () => ({ accountId: "bot", displayName: "Bot" }),
    search: async () =>
      [...store.values()]
        .filter((entry) => entry.assignee === null && !entry.labels.includes("agent-blocked"))
        .map((entry) => ({ key: entry.key, labels: entry.labels })),
    issue: async (key) => structuredClone(get(key)),
    assign: async (key, accountId) => {
      get(key).assignee = accountId;
    },
    transitionTo: async (key, status) => {
      get(key).status = status;
    },
    comment: async (key, body) => {
      get(key).comments.push({ author: "Bot", created: "", body });
    },
    addLabel: async (key, label) => {
      get(key).labels.push(label);
    },
    removeLabel: async () => {},
    setField: async () => {},
    remoteLink: async () => {},
    createIssue: async () => "MR-100",
    linkIssues: async () => {},
    issueTypes: async () => [],
    linkTypes: async () => [],
    permissions: async () => ({}),
    ...overrides
  };
}

const idle: Runner = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });

function deps(client: JiraClient): { worker: WorkerDeps; io: ReturnType<typeof captureIo> } {
  const root = tempDir();
  const home = process.env.GLOBU_HOME as string;
  const remote = initRepo(path.join(root, "remotes/backend"), { "README.md": "backend\n" });
  register({ locator: `file://${remote}`, cwd: root, dest: path.join(home, "work/backend") });
  const config = loadWorkerConfig(
    write(
      root,
      "worker.yaml",
      `
jira:
  site: https://acme.atlassian.net
  jql: project = MR
  claimedStatus: Delivery
  releasedStatus: Ready for delivery
  repository:
    labelPrefix: "repo:"
shards:
  deliverable: [backend]
limits:
  concurrent: 3
  perShard: 3
`
    )
  );
  const io = captureIo(root);
  const worker: WorkerDeps = {
    config,
    secrets: { jiraEmail: "bot@acme.example", jiraToken: "t", githubToken: null },
    home,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR as string,
    jira: client,
    run: idle,
    io,
    now: () => NOW,
    wait: async () => {},
    env: { PATH: process.env.PATH }
  };
  return { worker, io };
}

function screen() {
  const frames: string[] = [];
  return { frames, write: (text: string) => frames.push(text) };
}

function keys(...presses: Key[]): { readKey: ReadKey; read: () => number } {
  let count = 0;
  return {
    read: () => count,
    readKey: async () => {
      count += 1;
      return presses.shift() ?? "quit";
    }
  };
}

const cycleOnce = async (inner: WorkerDeps): Promise<boolean> => {
  await once(inner);
  return false;
};

describe("start", () => {
  it("parses the mode", () => {
    expect(parseMode("pick")).toBe("pick");
    expect(parseMode("auto")).toBe("auto");
    expect(() => parseMode("fast")).toThrow('invalid mode "fast", use pick or auto');
  });

  it("in auto mode without a terminal runs one issue per cycle and prints the cycle's own lines, as run does", async () => {
    const { worker, io } = deps(jira([issue("MR-1", "First"), issue("MR-2", "Second")]));
    await start(worker, { mode: "auto", untilStopped: cycleOnce });
    expect(io.stdout.trim().split("\n")).toEqual(["MR-1\tclaimed", "MR-1\treleased: the run made no commits"]);
  });

  it("without a terminal prints one line per change of a child, named after its issue, and stops listening after", async () => {
    const { worker, io } = deps(jira([]));
    const url = "https://github.com/acme/globu-sandbox/pull/5";
    const record = { ...newRun("MR-4", NOW, { jira: "Bot", github: null }), state: "running" as const };
    const row = { run: record.id, key: "MR-4", url, number: 5, summary: "Four", repairable: false };
    const result = await narrating(worker, async (inner) => {
      inner.onPlan?.([{ key: "MR-4", summary: "Four", shard: "backend", action: "waiting on gpu (held by render)" }]);
      inner.onRun?.(record);
      emit("setup", { key: "MR-4", command: "npm ci", outcome: "ok" }, NOW);
      inner.onFollowUps?.([{ ...row, state: "in review" }]);
      inner.onFollowUps?.([{ ...row, state: "merged" }]);
      emit("branch-deleted", { key: "MR-4", branch: "agent/MR-4" }, NOW);
      return "done";
    });
    emit("branch-deleted", { key: "MR-4", branch: "agent/MR-4-other" }, NOW);
    emit("setup", { key: "MR-4", command: "npm test", outcome: "ok" }, NOW);
    expect(result).toBe("done");
    expect(io.stdout.trim().split("\n")).toEqual([
      "2026-11-13T10:42:00.000Z MR-4 > waiting on gpu (held by render)",
      "2026-11-13T10:42:00.000Z MR-4 > setup: npm ci ✔",
      "2026-11-13T10:42:00.000Z MR-4 > globu-sandbox#5 in review",
      "2026-11-13T10:42:00.000Z MR-4 > globu-sandbox#5 merged",
      "2026-11-13T10:42:00.000Z MR-4 > branch deleted"
    ]);
  });

  it("in auto mode on a terminal redraws the table with the day's spend", async () => {
    const { worker } = deps(jira([issue("MR-1", "First")]));
    const view = screen();
    const checks = [
      { name: "jira", ok: true, detail: "as Bot", short: "Bot" },
      { name: "claude", ok: true, detail: "answers", short: "claude-test" }
    ];
    await start(worker, {
      mode: "auto",
      screen: { ...view, columns: 30 },
      checks,
      untilStopped: cycleOnce
    });
    const last = plain(view.frames.at(-1) as string);
    expect(last.startsWith(plain(CLEAR))).toBe(true);
    expect(last).toContain("globu-worker in auto mode on https://acme.atlassian.net, one issue at a time");
    expect(last).toContain("MR-1  First  released  1 note");
    expect(last).toContain("Spent today 0.00 of 40.00 USD, 0 of 5 pull requests open.");
    expect(last).toContain("Ctrl+C stops after the current run");
    expect(last.split("\n")[1]).toBe("✔ jira Bot   ✔ claude claude-…");

    const window = { window: "five_hour", utilization: 0.15, resetsAt: "2026-11-13T14:00:00.000Z" };
    recordUsage(worker.home, [window, { ...window, window: "seven_day", utilization: 0.6 }], NOW);
    await start(worker, { mode: "auto", screen: view, untilStopped: cycleOnce });
    expect(plain(view.frames.at(-1) as string)).toContain(
      "Spent today 0.00 of 40.00 USD, subscription five-hour 15 %, seven-day 60 % of 70 %, 0 of 5 pull requests open."
    );
  });

  it("in pick mode moves the selection with the arrows, runs the selected issue on Enter and polls again", async () => {
    const { worker } = deps(jira([issue("MR-1", "First"), issue("MR-2", "Second")]));
    const view = screen();
    const input = keys("other", "down", "down", "up", "enter", "left", "right", "refresh", "quit");
    await start(worker, { mode: "pick", screen: view, readKey: input.readKey, untilStopped: async () => false });
    expect(input.read()).toBe(9);
    expect(view.frames[0]).toBe(HIDE_CURSOR);
    expect(view.frames.at(-1)).toBe(SHOW_CURSOR);
    const frames = view.frames.slice(1, -1).map(plain);
    expect(frames.every((frame) => frame.startsWith(plain(CLEAR)))).toBe(true);
    const selections = frames.map((frame) => /● (MR-\d)/.exec(frame)?.[1] ?? null);
    expect(selections).toContain("MR-2");
    expect(frames.some((frame) => frame.includes("Running MR-2..."))).toBe(true);
    expect(frames[0]).toContain("Polling Jira and GitHub...");
    const last = frames.at(-1) as string;
    expect(frames.some((frame) => frame.includes("● MR-1  First   available  backend (0 references resolved)"))).toBe(
      true
    );
    expect(frames.some((frame) => frame.includes("● MR-2  Second  released   1 note"))).toBe(true);
    expect(last).toContain("○ MR-1  First   available  backend (0 references resolved)");
    expect(last).toContain("● MR-2  Second  released\n  └─ 10:42 the run made no commits");
    expect(last).toContain(PICK_KEYS);
    expect(last).toContain("Spent today 0.00 of 40.00 USD, 0 of 5 pull requests open.");
  });

  it("ignores the arrows and Enter when nothing is available", async () => {
    const { worker } = deps(jira([]));
    const view = screen();
    const input = keys("enter", "down", "quit");
    await start(worker, { mode: "pick", screen: view, readKey: input.readKey, untilStopped: async () => false });
    expect(input.read()).toBe(3);
    expect(plain(view.frames.at(-2) as string)).toContain("No issues match the JQL right now.");
  });

  it("shows a failed poll and a failed run as a notice until the next key", async () => {
    let polls = 0;
    const client = jira([issue("MR-1", "First")], {
      search: async () => {
        polls += 1;
        if (polls === 1) throw new Error("Jira is down");
        return [{ key: "MR-1", labels: [] }];
      },
      assign: async () => {
        throw new Error("no permission to assign");
      }
    });
    const { worker } = deps(client);
    const view = screen();
    const input = keys("refresh", "enter", "quit");
    await start(worker, { mode: "pick", screen: view, readKey: input.readKey, untilStopped: async () => false });
    const frames = view.frames.map(plain);
    expect(frames.some((frame) => frame.includes("Polling failed: Jira is down"))).toBe(true);
    expect(frames.at(-2)).toContain("MR-1: no permission to assign");
  });
});
