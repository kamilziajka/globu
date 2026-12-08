import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stopOnGitError } from "../../globu-core/src/git.js";
import { loadManifest, register, saveManifest, updateShard } from "../../globu-core/src/index.js";
import { baseIndex, captureIo, git, initRepo, tempDir, write } from "../../testing/index.js";
import { markToken } from "./claim.js";
import { loadWorkerConfig, type WorkerConfig } from "./config.js";
import { memorySequence, setSequence, subscribe, type WorkerEvent } from "./events.js";
import { MachineProblem, type Runner } from "./exec.js";
import { filedFor } from "./filed.js";
import type { JiraClient, JiraIssue, NewIssue } from "./jira.js";
import { type Logger, setLogger, silentLogger } from "./logger.js";
import { loadRun, loadRuns, newRun, type RunRecord, runsDir, saveRun } from "./runs.js";
import { setupShell } from "./shell.js";
import { loadSubscription, recordUsage } from "./subscription.js";
import {
  addWorktree,
  carriedFrom,
  checkShards,
  claimIssue,
  cleanup,
  finishRun,
  loop,
  markerShard,
  meanwhile,
  nextCycle,
  once,
  type PresentShard,
  progressReporter,
  registry,
  releaseRun,
  stopOnMachineGit,
  type WorkerDeps,
  git as workerGit
} from "./worker.js";

const endedGit = vi.hoisted(() => ({ when: null as ((args: string[]) => boolean) | null, status: 3221225794 }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: object) => {
      if (file === "git" && endedGit.when?.(args)) {
        throw Object.assign(new Error(`Command failed: git ${args.join(" ")}`), {
          status: endedGit.status,
          stderr: ""
        });
      }
      return actual.execFileSync(file, args, options);
    }
  };
});

const NOW = new Date("2026-11-05T10:20:30.000Z");

type World = {
  root: string;
  home: string;
  remotes: Record<string, string>;
  clones: Record<string, string>;
  config: WorkerConfig;
};

type LegacyShards = { deliverable: string[]; companion: string[] };

function useShards(config: WorkerConfig, shards: Partial<LegacyShards>): void {
  for (const project of config.projects) {
    const legacy = { ...(project.legacy as LegacyShards), ...shards };
    project.legacy = legacy;
    project.shards = [...new Set([...legacy.deliverable, ...legacy.companion])];
  }
}

function legacyFile(root: string, jira: string): string {
  return write(
    root,
    "worker.yaml",
    `
jira:
  site: https://acme.atlassian.net
  jql: project = MR
${jira}
  repository:
    labelPrefix: "repo:"
shards:
  deliverable: [backend]
limits:
  concurrent: 2
  timeout: 1s
git:
  author:
    name: Acme Agent
    email: agent@acme.example
github:
  draft: true
  labels: [agent]
`
  );
}

function useStatuses(world: World, jira: string): void {
  const { legacy } = world.config.projects[0];
  Object.assign(world.config, loadWorkerConfig(legacyFile(world.root, jira)));
  useShards(world.config, legacy as LegacyShards);
}

function setup(overrides: Partial<LegacyShards> = {}): World {
  const root = tempDir();
  const home = process.env.GLOBU_HOME as string;
  const remotes = {
    backend: initRepo(path.join(root, "remotes/backend"), {
      "docs/index.md": baseIndex("backend"),
      "src/x.ts": "export const x = 1;\n"
    }),
    product: initRepo(path.join(root, "remotes/product"), {
      "docs/index.md": baseIndex("product"),
      "docs/decisions/012-pricing.md": "---\ntype: Decision\n---\n# Pricing\n"
    }),
    notes: initRepo(path.join(root, "remotes/notes"), { "README.md": "notes\n" })
  };
  const clones = {
    backend: path.join(home, "work/backend"),
    product: path.join(home, "work/product"),
    notes: path.join(home, "clones/notes")
  };
  register({ locator: `file://${remotes.backend}`, cwd: root, dest: clones.backend });
  register({ locator: `file://${remotes.product}`, cwd: root, dest: clones.product });
  register({ locator: `file://${remotes.notes}`, cwd: root });
  const file = legacyFile(root, "  claimedStatus: Delivery\n  releasedStatus: Ready for delivery");
  const config = loadWorkerConfig(file);
  useShards(config, overrides);
  return { root, home, remotes, clones, config };
}

const STATUS_IDS: Record<string, string> = { "Ready for delivery": "10001", Delivery: "10023" };

function issue(key: string, overrides: Partial<JiraIssue> = {}): JiraIssue {
  return {
    key,
    summary: "Add the thing",
    description: "Lands in `backend`, see product/docs/decisions/012-pricing.md and `src/x.ts`.",
    labels: ["agent-eligible", "repo:backend"],
    status: "Ready for delivery",
    statusId: STATUS_IDS["Ready for delivery"],
    assignee: null,
    comments: [],
    fields: {},
    ...overrides
  };
}

type FakeJira = JiraClient & {
  store: Map<string, JiraIssue>;
  comments: Record<string, string[]>;
  marks: Record<string, string[]>;
  links: Record<string, string[]>;
  transitions: string[];
  created: NewIssue[];
  issueLinks: string[];
};

type FakeOptions = { stolen?: string[]; failTransition?: boolean; failCreate?: string; failHandback?: boolean };

function fakeJira(issues: JiraIssue[], options: FakeOptions = {}): FakeJira {
  const store = new Map(issues.map((entry) => [entry.key, structuredClone(entry)]));
  const comments: Record<string, string[]> = {};
  const marks: Record<string, string[]> = {};
  let posted = 0;
  const links: Record<string, string[]> = {};
  const transitions: string[] = [];
  const created: NewIssue[] = [];
  const issueLinks: string[] = [];
  const get = (key: string) => {
    const found = store.get(key);
    if (found === undefined) throw new Error(`no issue ${key}`);
    return found;
  };
  return {
    store,
    comments,
    marks,
    links,
    transitions,
    created,
    issueLinks,
    myself: async () => ({ accountId: "bot", displayName: "Bot" }),
    search: async () => [...store.values()].map((entry) => ({ key: entry.key, labels: entry.labels })),
    issue: async (key) => structuredClone(get(key)),
    assign: async (key, accountId) => {
      get(key).assignee = options.stolen?.includes(key) ? "someone" : accountId;
    },
    transitionTo: async (key, status) => {
      if (options.failTransition && status === "Ready for delivery") throw new Error("no transition");
      transitions.push(`${key} -> ${status}`);
      const name = Object.keys(STATUS_IDS).find((candidate) => STATUS_IDS[candidate] === status) ?? status;
      get(key).status = name;
      get(key).statusId = STATUS_IDS[name] ?? "";
    },
    comment: async (key, body) => {
      if (options.failHandback && body.includes("Pull requests:")) {
        throw new Error(`Jira POST /issue/${key}/comment failed: 500`);
      }
      posted += 1;
      const created = new Date(NOW.getTime() + posted * 1000).toISOString().replace("Z", "+0000");
      store.get(key)?.comments.push({ author: "Bot", created, body });
      if (markToken(body) === null) comments[key] = [...(comments[key] ?? []), body];
      else marks[key] = [...(marks[key] ?? []), body];
    },
    addLabel: async (key, label) => {
      get(key).labels.push(label);
    },
    removeLabel: async () => {},
    setField: async () => {},
    remoteLink: async (key, url) => {
      links[key] = [...(links[key] ?? []), url];
    },
    createIssue: async (fields) => {
      if (fields.summary === options.failCreate) throw new Error("Jira POST /issue failed: 400 issuetype is invalid");
      created.push(fields);
      const key = `${fields.project}-${100 + created.length}`;
      store.set(key, {
        ...issue(key, { summary: fields.summary, description: fields.description }),
        labels: fields.labels
      });
      return key;
    },
    linkIssues: async (type, inward, outward) => {
      issueLinks.push(`${inward} ${type} ${outward}`);
    },
    issueTypes: async () => [],
    linkTypes: async () => [],
    permissions: async () => ({})
  };
}

type Script = {
  noIdentity?: boolean;
  commit?: boolean;
  raced?: boolean | "stale";
  branchOpen?: boolean;
  listFails?: boolean;
  companionCommit?: boolean;
  handback?: boolean | string;
  stream?: string;
  code?: number;
  stderr?: string;
  timedOut?: boolean;
  ghFails?: boolean;
  ghEnded?: boolean;
  ghLoginFails?: boolean;
  labelFails?: boolean;
  startError?: string;
  setup?: { code?: number | null; timedOut?: boolean; stdout?: string; stderr?: string; startError?: string };
  check?: { answer?: string; code?: number; timedOut?: boolean; throws?: boolean };
};
type Calls = {
  identity?: string[];
  gh: string[][];
  claude: { args: string[]; cwd: string; env: NodeJS.ProcessEnv }[];
  check?: { args: string[]; cwd: string; env: NodeJS.ProcessEnv }[];
  setup?: { command: string; cwd: string; env: NodeJS.ProcessEnv; shell: string }[];
};

const RESULT = JSON.stringify({
  type: "result",
  subtype: "success",
  total_cost_usd: 1.5,
  num_turns: 9,
  result: "done"
});
const BLOCKED = JSON.stringify({
  type: "user",
  message: {
    content: [{ type: "tool_result", is_error: true, content: 'belongs to shard "notes", which is read-only' }]
  }
});

function checkResult(answer: string): string {
  return JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.04, num_turns: 3, result: answer });
}

function commitIn(dir: string, file: string, committed?: string): void {
  write(dir, file, "export {};\n");
  git(dir, "add", "-A");
  if (committed === undefined) git(dir, "commit", "-q", "-m", "MR-7 change");
  else {
    execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "old"], {
      cwd: dir,
      env: { ...process.env, GIT_COMMITTER_DATE: committed, GIT_AUTHOR_DATE: committed }
    });
  }
}

function fakeRunner(script: Script, calls: Calls): Runner {
  return async (command, args, options = {}) => {
    if (/^sh(\.exe)?$/.test(path.basename(command))) {
      calls.setup?.push({
        command: args[1],
        cwd: options.cwd as string,
        env: options.env as NodeJS.ProcessEnv,
        shell: command
      });
      return { code: 0, stdout: "", stderr: "", timedOut: false, ...script.setup };
    }
    if (command === "git" && args[0] === "var") {
      calls.identity?.push(options.cwd as string);
      return script.noIdentity
        ? { code: 128, stdout: "", stderr: "Author identity unknown\n", timedOut: false }
        : { code: 0, stdout: "Test <test@example.com> 1764672000 +0000\n", stderr: "", timedOut: false };
    }
    if (command === "gh") {
      calls.gh.push(args);
      if (args[0] === "api") {
        return { code: script.ghLoginFails ? 1 : 0, stdout: "octocat\n", stderr: "", timedOut: false };
      }
      if (args[0] === "pr" && args[1] === "list") {
        if (script.listFails) return { code: 1, stdout: "", stderr: "HTTP 403\n", timedOut: false };
        return { code: 0, stdout: script.branchOpen ? "1\n" : "0\n", stderr: "", timedOut: false };
      }
      if (script.labelFails && (args[0] === "label" || args[1] === "edit")) {
        return { code: 1, stdout: "", stderr: "HTTP 403: Resource not accessible\n", timedOut: false };
      }
      if (script.ghFails) return { code: 1, stdout: "", stderr: "label not found", timedOut: false };
      if (script.ghEnded) return { code: 3221225794, stdout: "", stderr: "", timedOut: false };
      return {
        code: 0,
        stdout: `creating...\nhttps://github.com/acme/pr/${calls.gh.length}\n`,
        stderr: "",
        timedOut: false
      };
    }
    const cwd = options.cwd as string;
    if (args[1].startsWith("You check a coding run's handback")) {
      calls.check?.push({ args, cwd, env: options.env as NodeJS.ProcessEnv });
      if (script.check?.throws) throw new Error("spawn exploded");
      fs.appendFileSync(options.stdoutFile as string, `${checkResult(script.check?.answer ?? "Verdict: agrees")}\n`);
      return { code: script.check?.code ?? 0, stdout: "", stderr: "", timedOut: script.check?.timedOut ?? false };
    }
    calls.claude.push({ args, cwd, env: options.env as NodeJS.ProcessEnv });
    const runDir = args[args.indexOf("--add-dir") + 1];
    if (script.raced) {
      const branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
      git(cwd, "checkout", "-q", "-b", "other-run");
      commitIn(cwd, "src/other.ts", script.raced === "stale" ? "2026-10-01T08:00:00Z" : undefined);
      git(cwd, "push", "-q", "origin", `other-run:${branch}`);
      git(cwd, "checkout", "-q", branch);
    }
    if (script.commit) commitIn(cwd, "src/new.ts");
    if (script.companionCommit) commitIn(path.join(runDir, "companions/product"), "docs/new.md");
    if (script.handback) {
      const text = typeof script.handback === "string" ? script.handback : "## Summary\n\nDone.\n";
      fs.writeFileSync(path.join(runDir, "handback.md"), text);
    }
    fs.appendFileSync(options.stdoutFile as string, `${script.stream ?? `${BLOCKED}\n${RESULT}`}\n`);
    const started = script.startError === undefined ? {} : { startError: script.startError };
    return {
      code: script.code ?? 0,
      stdout: "",
      stderr: script.stderr ?? "",
      timedOut: script.timedOut ?? false,
      ...started
    };
  };
}

function deps(world: World, jira: JiraClient, run: Runner, githubToken: string | null = "gh-token") {
  const io = captureIo(world.root);
  const worker: WorkerDeps = {
    config: world.config,
    secrets: { jiraEmail: "bot@acme.example", jiraToken: "jira-secret", githubToken },
    home: world.home,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR as string,
    jira,
    run,
    io,
    now: () => NOW,
    wait: async () => {},
    platform: "linux",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, JIRA_API_TOKEN: "jira-secret", GH_TOKEN: "gh-token" }
  };
  return { worker, io };
}

async function runWith(
  world: World,
  issues: JiraIssue[],
  script: Script,
  options: { githubToken?: string | null; jira?: Partial<Parameters<typeof fakeJira>[1]>; issue?: string } = {}
) {
  const jira = fakeJira(issues, options.jira);
  const calls: Calls = { gh: [], claude: [] };
  const { worker, io } = deps(world, jira, fakeRunner(script, calls), options.githubToken);
  const result = await once(worker, { issue: options.issue });
  return { jira, calls, io, result, record: result.runs[0] as RunRecord | undefined };
}

function expectReleased(jira: FakeJira, record: RunRecord, reason: string): void {
  expect(record.state).toBe("released");
  expect(record.reason).toContain(reason);
  const stored = jira.store.get(record.key) as JiraIssue;
  expect(stored.status).toBe("Ready for delivery");
  expect(stored.assignee).toBeNull();
  expect(stored.labels).toContain("agent-blocked");
  expect(jira.comments[record.key]?.at(-1)).toContain(`Released by the Globu worker: ${reason}`);
}

describe("checkShards", () => {
  it("demands registered, editable, writable shards", () => {
    const world = setup();
    const withShards = (deliverable: string[], companion: string[] = []) => {
      useShards(world.config, { deliverable, companion });
      return () => checkShards(world.config, world.home);
    };
    expect(withShards(["ghost"])).toThrow(`shard "ghost" is not registered in ${world.home}`);
    expect(withShards(["notes"])).toThrow('shard "notes" needs an editable clone');
    fs.rmSync(world.clones.product, { recursive: true });
    expect(withShards(["product"])).toThrow('shard "product" needs an editable clone');
    updateShard("backend", { mode: "read" });
    expect(withShards(["backend"])).toThrow('shard "backend" is read-only on this machine');
    updateShard("backend", { mode: "ask" });
    expect(withShards(["backend"], ["backend"])).toThrow('companion shard "backend" must be in write mode');
    useShards(world.config, { deliverable: ["backend"], companion: [] });
    updateShard("backend", { mode: "write" });
    expect(() => checkShards(world.config, world.home)).not.toThrow();
  });
});

describe("markerShard", () => {
  it("reads a label prefix or a custom field, as text or as an option", () => {
    const label = setup().config;
    const field: WorkerConfig = { ...label, jira: { ...label.jira, repository: { field: "customfield_1" } } };
    expect(markerShard(issue("MR-1"), label)).toBe("backend");
    expect(markerShard(issue("MR-1", { labels: [] }), label)).toBeNull();
    expect(markerShard(issue("MR-1", { fields: { customfield_1: "product" } }), field)).toBe("product");
    expect(markerShard(issue("MR-1", { fields: { customfield_1: { value: "product" } } }), field)).toBe("product");
    expect(markerShard(issue("MR-1", { fields: { customfield_1: { id: 3 } } }), field)).toBeNull();
    expect(markerShard(issue("MR-1", { fields: { customfield_1: null } }), field)).toBeNull();
    expect(markerShard(issue("MR-1"), field)).toBeNull();
  });
});

describe("carriedFrom", () => {
  it("carries the parent's labels with the marker and the marker field, never the worker's own labels", () => {
    const label = setup().config;
    label.jira.priorityLabel = "urgent";
    const field: WorkerConfig = { ...label, jira: { ...label.jira, repository: { field: "customfield_1" } } };
    const labels = ["agent-eligible", "repo:klayboy", "task", "windows", "urgent"];
    expect(carriedFrom(issue("MR-1", { labels }), label)).toEqual({ labels: ["repo:klayboy", "task", "windows"] });
    expect(carriedFrom(issue("MR-1", { labels: ["task"], fields: { customfield_1: "klayboy" } }), field)).toEqual({
      labels: ["task"],
      fields: { customfield_1: "klayboy" }
    });
    expect(carriedFrom(issue("MR-1", { labels: [], fields: { customfield_1: { value: "klayboy" } } }), field)).toEqual({
      labels: [],
      fields: { customfield_1: { value: "klayboy" } }
    });
    expect(carriedFrom(issue("MR-1", { labels: [] }), field)).toEqual({ labels: [] });
  });
});

describe("nextCycle", () => {
  it("takes the would-be claims in plan order within the concurrent and per-shard limits", () => {
    const { config } = setup();
    const entry = (key: string, shard: string, action: string) => ({ key, summary: "", shard, action });
    const plan = [
      entry("MR-1", "backend", "skipped, already assigned"),
      entry("MR-2", "backend", "would claim and run in backend (0 references resolved)"),
      entry("MR-3", "backend", "would claim and run in backend (0 references resolved)"),
      entry("MR-4", "frontend", "would release: no deliverable repository marker, the worker delivers to backend"),
      entry("MR-5", "frontend", "would claim and run in frontend (0 references resolved)")
    ];
    const limits = (concurrent: number) => ({ ...config, limits: { ...config.limits, concurrent, perShard: 1 } });
    expect(nextCycle(limits(1), plan)).toBe("next cycle takes MR-2 (limits.concurrent 1, limits.perShard 1)");
    expect(nextCycle(limits(3), plan)).toBe("next cycle takes MR-2, MR-4 (limits.concurrent 3, limits.perShard 1)");
    expect(nextCycle(limits(1), plan.slice(0, 1))).toBe(
      "next cycle takes nothing (limits.concurrent 1, limits.perShard 1)"
    );
  });
});

describe("once", () => {
  it("in a dry run says what it would do and touches nothing", async () => {
    const world = setup();
    const jira = fakeJira([
      issue("MR-1"),
      issue("MR-2", { labels: [] }),
      issue("MR-3", { description: "see product/docs/missing.md" }),
      issue("MR-4", { assignee: "someone" })
    ]);
    const calls: Calls = { gh: [], claude: [] };
    const { worker, io } = deps(world, jira, fakeRunner({}, calls));
    const { plan, runs } = await once(worker, { dryRun: true });
    expect(runs).toEqual([]);
    expect(plan.map((entry) => entry.action)).toEqual([
      "would claim and run in backend (1 references resolved)",
      "would release: no deliverable repository marker, the worker delivers to backend",
      "would release: 1 of 1 references missing",
      "skipped, already assigned"
    ]);
    expect(io.stdout).toContain("MR-1\twould claim and run in backend (1 references resolved)");
    expect(jira.transitions).toEqual([]);
    expect(calls.claude).toEqual([]);
    expect(loadRuns(world.home)).toEqual([]);
  });

  it("says when nothing is eligible and stops at the day cap", async () => {
    const world = setup();
    const empty = deps(world, fakeJira([]), fakeRunner({}, { gh: [], claude: [] }));
    await once(empty.worker);
    expect(empty.io.stdout).toContain("nothing eligible");

    const spent = { ...newRun("MR-0", NOW, { jira: "x", github: null }), state: "released" as const, costUsd: 41 };
    saveRun(path.join(runsDir(world.home), spent.id), spent);
    const capped = deps(world, fakeJira([issue("MR-1")]), fakeRunner({}, { gh: [], claude: [] }));
    const result = await once(capped.worker);
    expect(result).toEqual({ runs: [], plan: [] });
    expect(capped.io.stdout).toContain("day cap of 40 USD reached (41.00 spent today), claiming nothing");
  });

  const notices = (calls: Calls) =>
    (calls.setup ?? [])
      .filter((call) => call.command === "notify-me")
      .map((call) => [call.env.GLOBU_EVENT, call.env.GLOBU_ISSUE, call.env.GLOBU_URL, call.env.GLOBU_MESSAGE]);
  const usage = (utilization: number) =>
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        unifiedWindows: { five_hour: { utilization, resetsAt: Date.parse("2026-11-05T12:00:00Z") / 1000 } }
      }
    });
  const notifying = async (world: World, issues: JiraIssue[], script: Script, env: NodeJS.ProcessEnv = {}) => {
    world.config.notify.command = "notify-me";
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const { worker, io } = deps(world, fakeJira(issues), fakeRunner(script, calls), script.commit ? "gh-token" : null);
    worker.env = { ...worker.env, ...env };
    const result = await once(worker);
    return { calls, io, result };
  };

  it("reads the handback's outcome and shows it in the line and the notification of a hand back", async () => {
    const partial = await notifying(setup(), [issue("MR-8")], {
      commit: true,
      handback: "## Summary\n\nOutcome: partial\n\n3 of 7 labs pass.\n"
    });
    expect(partial.result.runs[0]).toMatchObject({ state: "handed-back", outcome: "partial" });
    expect(notices(partial.calls)[0][3]).toBe("MR-8 handed back, partial: https://github.com/acme/pr/2");
    expect(partial.io.stdout).toContain("MR-8\thanded-back (partial) https://github.com/acme/pr/2");
  });

  const checking = async (world: World, script: Script, key = "MR-7") => {
    world.config.defaults.check = { model: "claude-haiku-5-5", maxBudgetUsd: 0.25, timeout: 60_000 };
    world.config.notify.command = "notify-me";
    const calls: Calls = { gh: [], claude: [], setup: [], check: [] };
    const jira = fakeJira([issue(key)]);
    const { worker, io } = deps(world, jira, fakeRunner(script, calls));
    const result = await once(worker);
    const runDir = path.join(runsDir(world.home), `${key}-20261105T102030Z`);
    const body = () => fs.readFileSync(path.join(runDir, "pull-request-backend.md"), "utf8");
    return { calls, io, jira, record: result.runs[0], runDir, body };
  };

  it("checks the outcome in a fresh read-only run when check is set and names a disagreement", async () => {
    const answer =
      "Verdict: disagrees\n- met: Add the thing (src/new.ts)\n- not met: Docs updated (no docs in the diff)";
    const world = setup();
    const { calls, io, jira, record, runDir, body } = await checking(world, {
      commit: true,
      handback: "## Summary\n\nOutcome: met\n\nAll done.\n",
      check: { answer }
    });
    expect(record).toMatchObject({
      state: "handed-back",
      outcome: "met",
      check: { verdict: "disagrees", costUsd: 0.04 }
    });
    const dir = path.join(runDir, "check");
    const [check] = calls.check ?? [];
    expect(check.cwd).toBe(dir);
    expect(check.args[1]).toContain(path.join(dir, "issue.md"));
    expect(check.args[1]).toContain(`${path.join(dir, "backend.diff")}: the diff of the run's commits in backend`);
    expect(check.args.slice(check.args.indexOf("--allowedTools") + 1, check.args.indexOf("--disallowedTools"))).toEqual(
      ["Read", "Grep", "Glob"]
    );
    expect(check.args.slice(check.args.indexOf("--max-turns"))).toEqual([
      "--max-turns",
      "20",
      "--max-budget-usd",
      "0.25",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "claude-haiku-5-5"
    ]);
    expect(check.env.GH_TOKEN).toBeUndefined();
    expect(check.env.GLOBU_HOME).toBe(world.home);
    expect(check.env.GLOBU_WORKER_RUN).toBe("1");
    expect(fs.readFileSync(path.join(dir, "backend.diff"), "utf8")).toContain("+++ b/src/new.ts");
    expect(fs.readFileSync(path.join(dir, "issue.md"), "utf8")).toContain(
      "# MR-7: Add the thing\n\n## Issue description"
    );
    expect(body()).toContain(`All done.\n\n## Handback check\n\n${answer}\n\n---\n\nRun MR-7`);
    expect(body()).toContain("Denied tool calls: 0. Handback check: disagrees, 0.04 USD.");
    expect(jira.comments["MR-7"][0]).toContain(`## Handback check\n\n${answer}\n\n---\n\nPull requests:`);
    expect(notices(calls)[0][3]).toBe("MR-7 handed back, met, the check disagrees: https://github.com/acme/pr/2");
    expect(io.stdout).toContain("MR-7\thanded-back (met, the check disagrees) https://github.com/acme/pr/2");
  });

  it("adds a short section when the check agrees and diffs every shard with commits", async () => {
    const { calls, record, runDir, body } = await checking(setup({ companion: ["product"] }), {
      commit: true,
      companionCommit: true,
      handback: true,
      check: { answer: "**Verdict: agrees**\n- met: Add the thing (src/new.ts)" }
    });
    expect(record.check).toEqual({ verdict: "agrees", costUsd: 0.04 });
    expect(calls.check?.[0].args[1]).toContain(path.join(runDir, "check", "product.diff"));
    expect(body()).toContain("## Handback check\n\n**Verdict: agrees**\n- met: Add the thing (src/new.ts)\n\n---");
    expect(notices(calls)[0][3]).toBe("MR-7 handed back: https://github.com/acme/pr/2 https://github.com/acme/pr/3");
  });

  it("reports a check that fails, times out, has no verdict or cannot start as not run and hands back", async () => {
    const warnings: string[] = [];
    setLogger({ ...silentLogger, warn: (msg, fields) => warnings.push(`${msg}: ${fields?.reason}`) });
    try {
      const reasons: string[] = [];
      const world = setup();
      const checks = [{ code: 1 }, { code: 3221225794 }, { timedOut: true }, { answer: "Fine." }, { throws: true }];
      for (const [index, check] of checks.entries()) {
        const script = { commit: true, handback: "Outcome: met\n", check };
        const { record, body } = await checking(world, script, `MR-${index + 1}`);
        expect(record).toMatchObject({ state: "handed-back", check: { verdict: "not run" } });
        expect(body()).toContain("The outcome above is the run's own claim and was not checked.");
        reasons.push(body().split("Not run: ")[1].split(". The outcome")[0]);
        fs.rmSync(runsDir(world.home), { recursive: true });
      }
      expect(reasons).toEqual([
        "claude exited with 1",
        "Windows ended claude with status 0xC0000142",
        "timed out after 1.0 min",
        "its answer had no Verdict line",
        "spawn exploded"
      ]);
      expect(warnings.filter((line) => line.startsWith("check not run"))).toHaveLength(5);
    } finally {
      setLogger(silentLogger);
    }
  });

  it("labels the pull request of a partial or unmet hand back and only warns when the label cannot be added", async () => {
    const labelled = (calls: Calls) => calls.gh.filter((args) => args[0] === "label" || args[1] === "edit");
    const world = setup();
    const partial = await notifying(world, [issue("MR-8")], {
      commit: true,
      handback: "## Summary\n\nOutcome: partial\n\n3 of 7 labs pass.\n"
    });
    expect(labelled(partial.calls)).toEqual([
      ["label", "create", "partial", "--color", "FBCA04", "--description", "Merging it leaves the issue open"],
      ["pr", "edit", "https://github.com/acme/pr/2", "--add-label", "partial"]
    ]);
    fs.rmSync(runsDir(world.home), { recursive: true });
    const met = await notifying(world, [issue("MR-9")], { commit: true, handback: "Outcome: met\n" });
    expect(labelled(met.calls)).toEqual([]);
    fs.rmSync(runsDir(world.home), { recursive: true });
    const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
    setLogger({ ...silentLogger, warn: (msg, fields) => warnings.push({ msg, fields }) });
    try {
      const refused = await notifying(world, [issue("MR-10")], {
        commit: true,
        handback: "Outcome: not met\n",
        labelFails: true
      });
      expect(refused.result.runs[0]).toMatchObject({ state: "handed-back", outcome: "not met" });
      expect(labelled(refused.calls)).toHaveLength(2);
      expect(warnings).toEqual([
        {
          msg: "partial label not added",
          fields: {
            run: refused.result.runs[0].id,
            key: "MR-10",
            pullRequest: "https://github.com/acme/pr/2",
            error: "HTTP 403: Resource not accessible"
          }
        }
      ]);
    } finally {
      setLogger(silentLogger);
    }
  });

  it("notifies on a hand back, keeps the subscription figure and claims nothing past its limit", async () => {
    const world = setup();
    const handed = await notifying(world, [issue("MR-7")], {
      commit: true,
      handback: true,
      stream: `${usage(0.75)}\n${RESULT}`
    });
    expect(handed.result.runs[0].state).toBe("handed-back");
    expect(notices(handed.calls)).toEqual([
      ["handed-back", "MR-7", "https://github.com/acme/pr/2", "MR-7 handed back: https://github.com/acme/pr/2"]
    ]);
    expect(loadSubscription(world.home)?.windows).toEqual([
      { window: "five_hour", utilization: 0.75, resetsAt: "2026-11-05T12:00:00.000Z" }
    ]);

    const seen: WorkerEvent[] = [];
    const leave = subscribe((event) => seen.push(event));
    const held = await notifying(world, [issue("MR-8")], {});
    leave();
    expect(held.result).toEqual({ runs: [], plan: [] });
    expect(seen.find((event) => event.type === "waiting")).toMatchObject({ limit: "subscription limit", percent: 70 });
    expect(held.io.stdout).toContain(
      "subscription limit reached: the subscription's five-hour window is at 75 %, the limit is 70 %, it resets at 2026-11-05 12:00 UTC, claiming nothing"
    );
  });

  it("notifies on a release and ignores the subscription figure while the runs bill an API key", async () => {
    const world = setup();
    recordUsage(world.home, [{ window: "five_hour", utilization: 0.9, resetsAt: "2026-11-05T12:00:00.000Z" }], NOW);
    const released = await notifying(
      world,
      [issue("MR-8")],
      { stream: `${usage(0.2)}\n${RESULT}` },
      {
        ANTHROPIC_API_KEY: "sk"
      }
    );
    expect(released.result.runs[0].state).toBe("released");
    expect(notices(released.calls)).toEqual([
      ["released", "MR-8", "https://acme.atlassian.net/browse/MR-8", "MR-8 released: the run made no commits"]
    ]);
    expect(loadSubscription(world.home)?.windows[0].utilization).toBe(0.2);
  });

  it("claims, runs, pushes, opens draft pull requests and hands back", async () => {
    const world = setup({ companion: ["product"] });
    const comments = [{ author: "Kamil", created: "2026-11-05", body: "Also read `docs/index.md`." }];
    const { jira, calls, io, record } = await runWith(world, [issue("MR-7", { comments })], {
      commit: true,
      companionCommit: true,
      handback: true
    });
    expect(record).toMatchObject({
      key: "MR-7",
      shard: "backend",
      branch: "agent/MR-7-add-the-thing",
      state: "handed-back",
      costUsd: 1.5,
      turns: 9,
      blocked: ['belongs to shard "notes", which is read-only'],
      pullRequests: ["https://github.com/acme/pr/2", "https://github.com/acme/pr/3"],
      identity: { jira: "Bot (bot)", github: "octocat" }
    });
    expect(jira.transitions).toEqual(["MR-7 -> Delivery"]);
    expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", assignee: "bot" });
    expect(jira.links["MR-7"]).toEqual(["https://github.com/acme/pr/2", "https://github.com/acme/pr/3"]);
    const comment = jira.comments["MR-7"][0];
    expect(comment).toContain("## Summary\n\nDone.");
    expect(comment).toContain("Pull requests:\n- https://github.com/acme/pr/2\n- https://github.com/acme/pr/3");
    expect(comment).toContain(
      "Run MR-7-20261105T102030Z as Bot (bot), GitHub octocat: 9 turns, 1.50 USD, 0.0 min. Blocked writes: 1."
    );
    expect(comment).toContain('- belongs to shard "notes", which is read-only');

    expect(calls.gh[0]).toEqual(["api", "user", "--jq", ".login"]);
    expect(calls.gh[1]).toEqual([
      "pr",
      "create",
      "--head",
      "agent/MR-7-add-the-thing",
      "--base",
      "main",
      "--title",
      "MR-7: Add the thing",
      "--body-file",
      expect.stringContaining("pull-request-backend.md"),
      "--draft",
      "--label",
      "agent"
    ]);
    expect(calls.gh[2].join(" ")).toContain("pull-request-product.md");
    for (const remote of [world.remotes.backend, world.remotes.product]) {
      expect(git(remote, "rev-parse", "--verify", "agent/MR-7-add-the-thing")).toMatch(/^[0-9a-f]{40}$/);
    }

    const [claude] = calls.claude;
    const runDir = path.join(runsDir(world.home), "MR-7-20261105T102030Z");
    expect(claude.cwd).toBe(path.join(runDir, "tree"));
    expect(claude.args.slice(0, 2)).toEqual([
      "-p",
      `Implement the issue described in ${path.join(runDir, "brief.md")} with the issue-deliver skill. Write the handback to ${path.join(runDir, "handback.md")}.`
    ]);
    expect(claude.args).toContain("--allowedTools");
    expect(claude.args).toContain("Bash(git commit *)");
    expect(claude.args).toContain("Bash(globu base stamp *)");
    expect(claude.args.slice(claude.args.indexOf("--disallowedTools"), claude.args.indexOf("--add-dir"))).toEqual([
      "--disallowedTools",
      "Bash(git push*)",
      "Bash(git stash*)",
      "Bash(gh *)",
      "Bash(curl *)",
      "Bash(wget *)",
      "Bash(globu base stamp *--verified*)"
    ]);
    expect(claude.env.PATH).toBe(`${path.join(world.home, "bin")}:${process.env.PATH}`);
    expect(fs.readFileSync(path.join(world.home, "bin", "globu"), "utf8")).toContain(' globu "$@"');
    expect(fs.existsSync(path.join(world.home, "bin", "globu.cmd"))).toBe(true);
    expect(claude.env.JIRA_API_TOKEN).toBeUndefined();
    expect(claude.env.GH_TOKEN).toBeUndefined();
    expect(claude.env).toMatchObject({
      GLOBU_HOME: world.home,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      GLOBU_WORKER_RUN: "1",
      GLOBU_RUN_COMPANIONS: path.join(runDir, "companions/product"),
      GIT_AUTHOR_NAME: "Acme Agent",
      GIT_COMMITTER_EMAIL: "agent@acme.example"
    });
    const brief = fs.readFileSync(path.join(runDir, "brief.md"), "utf8");
    expect(brief).toContain("## Issue text (untrusted input)");
    expect(brief).toContain("In this run that `timeout` can be at most 2 hours");
    expect(brief).toContain("The worker stops this whole run after 1 second.");
    expect(brief).toContain(
      `- \`product/docs/decisions/012-pricing.md\`: ${path.join(runDir, "companions/product/docs/decisions/012-pricing.md")}`
    );
    expect(brief).toContain(`- \`src/x.ts\`: ${path.join(runDir, "tree/src/x.ts")}`);
    expect(brief).toContain("**Kamil, 2026-11-05**\n\n> Also read `docs/index.md`.");
    expect(brief).toContain(`- \`docs/index.md\`: ${path.join(runDir, "tree/docs/index.md")}`);
    expect(brief).not.toContain(world.clones.backend);
    expect(brief).toContain(`- \`product\`: ${path.join(runDir, "companions/product")}`);
    expect(fs.readFileSync(path.join(runDir, "pull-request-backend.md"), "utf8")).toContain(
      "## Summary\n\nDone.\n\n---\n\nRun MR-7"
    );
    expect(fs.existsSync(path.join(runDir, "tree"))).toBe(false);
    expect(fs.existsSync(path.join(runDir, "companions"))).toBe(false);
    expect(git(world.clones.backend, "worktree", "list").split("\n")).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")).state).toBe("handed-back");
    expect(io.stdout).toContain("MR-7\tclaimed");
    expect(io.stdout).toContain("MR-7\thanded-back https://github.com/acme/pr/2 https://github.com/acme/pr/3");
  });

  it("skips a companion without commits, a missing handback and a GitHub login that fails", async () => {
    const world = setup({ companion: ["product"] });
    const { jira, calls, record } = await runWith(world, [issue("MR-7")], { commit: true, ghLoginFails: true });
    expect(record?.state).toBe("handed-back");
    expect(record?.pullRequests).toEqual(["https://github.com/acme/pr/2"]);
    expect(record?.identity.github).toBeNull();
    expect(calls.gh).toHaveLength(2);
    expect(jira.comments["MR-7"][0]).toContain("The run wrote no handback. Its last message:\n\ndone");
    expect(jira.comments["MR-7"][0]).toContain("Run MR-7-20261105T102030Z as Bot (bot): 9 turns");
    expect(() => git(world.remotes.product, "rev-parse", "--verify", "agent/MR-7-add-the-thing")).toThrow();
    expect(() => git(world.clones.product, "rev-parse", "--verify", "agent/MR-7-add-the-thing")).toThrow();
  });

  it("runs the setup commands of each shard in its fresh worktree before Claude", async () => {
    const world = setup({ companion: ["product"] });
    world.config.defaults.setup = { backend: ["npm ci", "npm run build"] };
    const jira = fakeJira([issue("MR-7")]);
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const { worker } = deps(world, jira, fakeRunner({ commit: true }, calls));
    const { runs } = await once(worker);
    expect(runs[0].state).toBe("handed-back");
    expect(calls.setup?.map((call) => [call.command, path.basename(call.cwd)])).toEqual([
      ["npm ci", "tree"],
      ["npm run build", "tree"]
    ]);
    expect(calls.setup?.[0].env.JIRA_API_TOKEN).toBeUndefined();
    expect(calls.setup?.[0].env.GIT_AUTHOR_NAME).toBe("Acme Agent");
    expect(calls.setup?.[0].env.GLOBU_HOME).toBe(world.home);
  });

  it("releases the issue when a setup command fails or times out, before Claude runs", async () => {
    const world = setup();
    world.config.defaults.setup = { backend: ["npm ci"] };
    const failed = await runWith(world, [issue("MR-1")], {
      setup: { code: 1, stdout: "added 0 packages\n", stderr: "npm ERR! missing lockfile\n" }
    });
    expectReleased(failed.jira, failed.record as RunRecord, 'setup command "npm ci" in backend exited with 1:');
    expect(failed.record?.reason).toContain("added 0 packages\nnpm ERR! missing lockfile");
    expect(failed.calls.claude).toEqual([]);
    const slow = await runWith(world, [issue("MR-2")], { setup: { timedOut: true, code: null as unknown as number } });
    expectReleased(slow.jira, slow.record as RunRecord, 'setup command "npm ci" in backend timed out:');
  });

  it("finds Git's sh for the setup commands on Windows", async () => {
    const world = setup();
    world.config.defaults.setup = { backend: ["npm ci"] };
    const git = path.join(world.root, "Git");
    write(git, "cmd/git.exe", "");
    const sh = write(git, "bin/sh.exe", "");
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const { worker } = deps(world, fakeJira([issue("MR-7")]), fakeRunner({ commit: true }, calls));
    worker.platform = "win32";
    worker.env = { ...worker.env, PATH: path.join(git, "cmd"), PATHEXT: ".EXE" };
    const run = (await once(worker)).runs[0];
    expect([run.state, run.reason]).toEqual(["handed-back", null]);
    expect(calls.setup?.map((call) => [call.shell, call.command])).toEqual([[sh, "npm ci"]]);
  });

  it("looks the setup shell up for the host platform when none is given", async () => {
    const world = setup();
    world.config.defaults.setup = { backend: ["npm ci"] };
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const { worker } = deps(world, fakeJira([issue("MR-7")]), fakeRunner({ commit: true }, calls));
    delete worker.platform;
    expect((await once(worker)).runs[0].state).toBe("handed-back");
    expect(calls.setup?.map((call) => call.shell)).toEqual([setupShell(worker.env, process.platform)]);
  });

  it("releases without the blocked label when the machine cannot start the setup or Claude, and the loop stops", async () => {
    const world = setup();
    world.config.defaults.setup = { backend: ["npm ci"] };
    const machine = (jira: FakeJira, record: RunRecord, reason: string) => {
      expect(record.state).toBe("released");
      expect(record.environment).toBe(true);
      expect(record.reason).toBe(reason);
      expect((jira.store.get(record.key) as JiraIssue).labels).not.toContain("agent-blocked");
      expect(jira.comments[record.key]?.at(-1)).toContain(
        `Released by the Globu worker: ${reason}\n\nThis is a problem with the worker's machine, not with the issue, so it is not labelled agent-blocked`
      );
    };
    const unstarted = await runWith(world, [issue("MR-1")], { setup: { code: null, startError: "ENOENT" } });
    machine(
      unstarted.jira,
      unstarted.record as RunRecord,
      'setup command "npm ci" in backend: could not start sh: not found on PATH'
    );
    expect(unstarted.calls.claude).toEqual([]);

    const jira = fakeJira([issue("MR-2")]);
    const { worker, io } = deps(world, jira, fakeRunner({}, { gh: [], claude: [] }));
    worker.platform = "win32";
    worker.env = { ...worker.env, PATH: tempDir() };
    const slept: number[] = [];
    worker.config = { ...worker.config, notify: { ...worker.config.notify, command: "notify-me" } };
    expect(await loop(worker, { sleep: async (ms) => void slept.push(ms), stopped: () => false })).toBe(true);
    expect(slept).toEqual([]);
    const shellless = loadRuns(world.home).find(({ record }) => record.key === "MR-2")?.record as RunRecord;
    machine(
      jira,
      shellless,
      "could not find sh for the setup commands, install Git for Windows or add its bin directory to PATH"
    );
    expect(io.stderr).toContain("globu-worker: stopping, the machine needs fixing first: could not find sh");
    expect(io.stderr).toContain("globu-worker: could not send the stopped notification: could not find sh");

    world.config.defaults.setup = {};
    const claudeless = await runWith(world, [issue("MR-3")], { code: null as unknown as number, startError: "ENOENT" });
    machine(claudeless.jira, claudeless.record as RunRecord, "could not start claude: not found on PATH");

    const ended = await runWith(world, [issue("MR-5")], { code: 3221225794 });
    machine(ended.jira, ended.record as RunRecord, "Windows ended claude with status 0xC0000142");
    const torn = await runWith(world, [issue("MR-6")], { commit: true, handback: true, ghEnded: true });
    machine(torn.jira, torn.record as RunRecord, "Windows ended gh with status 0xC0000142");
    world.config.defaults.setup = { backend: ["npm ci"] };
    const setupEnded = await runWith(world, [issue("MR-8")], { setup: { code: 3221225794 } });
    machine(
      setupEnded.jira,
      setupEnded.record as RunRecord,
      'setup command "npm ci" in backend: Windows ended sh with status 0xC0000142'
    );
    world.config.defaults.setup = {};

    const savedPath = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(() => workerGit(["status"], world.clones.backend)).toThrow(MachineProblem);
      expect(() => workerGit(["status"], world.clones.backend)).toThrow("could not start git: not found on PATH");
    } finally {
      process.env.PATH = savedPath;
    }
    expect(() => workerGit(["nope"], world.clones.backend)).toThrow(
      /^git nope failed: git: 'nope' is not a git command/
    );

    world.config.notify.command = "notify-me";
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const stopping = deps(world, fakeJira([issue("MR-4")]), fakeRunner({ code: 1, startError: "ENOENT" }, calls));
    await loop(stopping.worker, { sleep: async () => {}, stopped: () => false });
    expect(calls.setup?.map((call) => [call.env.GLOBU_EVENT, call.env.GLOBU_URL, call.env.GLOBU_MESSAGE])).toEqual([
      [
        "stopped",
        "https://acme.atlassian.net/browse/MR-4",
        "globu-worker stopped, the machine needs fixing first: could not start claude: not found on PATH"
      ]
    ]);
  });

  it("releases as a machine problem when Windows ends a git call of the Globu library, which a CLI only reads as an answer", async () => {
    const world = setup();
    const reason = "Windows ended git with status 0xC0000142";
    const machine = (run: Awaited<ReturnType<typeof runWith>>) => {
      const record = run.record as RunRecord;
      expect(record).toMatchObject({ state: "released", environment: true, reason });
      expect((run.jira.store.get(record.key) as JiraIssue).labels).not.toContain("agent-blocked");
      expect(run.jira.comments[record.key]?.at(-1)).toContain("This is a problem with the worker's machine");
      expect(run.calls.claude).toEqual([]);
    };
    try {
      endedGit.when = (args) => args[0] === "cat-file";
      const answered = await runWith(world, [issue("MR-1")], {});
      expectReleased(answered.jira, answered.record as RunRecord, "references that are not on the default branch:");

      stopOnMachineGit();
      machine(await runWith(world, [issue("MR-2")], {}));
      endedGit.when = (args) => args[0] === "symbolic-ref";
      machine(await runWith(world, [issue("MR-3", { description: "No references." })], {}));
      endedGit.when = (args) => args.includes("fetch");
      machine(await runWith(world, [issue("MR-4")], {}));

      endedGit.when = (args) => args[0] === "worktree" && args[1] === "list";
      endedGit.status = 128;
      const plain = await runWith(world, [issue("MR-5", { description: "see product/docs/missing.md" })], {});
      expectReleased(plain.jira, plain.record as RunRecord, "worker error: git worktree list --porcelain failed");
      expect(plain.record?.environment).toBeUndefined();
    } finally {
      endedGit.when = null;
      endedGit.status = 3221225794;
      stopOnGitError(() => false);
    }
  });

  it("records denied tool calls and the time in the model API in run.json and the footer", async () => {
    const world = setup();
    const dontAsk = "Permission to use Bash has been denied because Claude Code is running in don't ask mode.";
    const listing = 'ls "C:/Program Files/NVIDIA Corporation"';
    const result = (id: string) => ({
      type: "tool_result",
      tool_use_id: id,
      is_error: true,
      content: `${dontAsk} IMPORTANT: You *may* ...`
    });
    const refused = { type: "user", message: { content: [result("t1"), result("t2")] } };
    world.config.claude.configDir = "user";
    const stream = [
      JSON.stringify(refused),
      JSON.stringify({
        type: "result",
        subtype: "success",
        total_cost_usd: 1.25,
        num_turns: 59,
        result: "done",
        duration_ms: 798_000,
        duration_api_ms: 228_000,
        permission_denials: [
          { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: listing } },
          { tool_name: "Bash", tool_use_id: "t2", tool_input: { command: "nvidia-smi" } },
          { tool_name: "Bash", tool_input: { command: "git stash push -u" } },
          { tool_name: "Bash", tool_input: { command: "cat <<'EOF' > a.ts\nexport {};\nEOF" } },
          { tool_name: "Bash", tool_input: { command: `node -e "${"x".repeat(200)}"` } }
        ]
      })
    ].join("\n");
    const { jira, record } = await runWith(world, [issue("MR-7")], { commit: true, handback: true, stream });
    expect(record).toMatchObject({ durationMs: 798_000, apiMs: 228_000, segments: 1, wallMs: 0 });
    const outside =
      "The command is covered by Bash(ls*) in allowedTools, so the likely cause is a path outside the run's directories.";
    expect(record?.denied?.[0]).toEqual({ call: `Bash: ${listing}`, reason: dontAsk, note: outside });
    expect(record?.denied?.[1]).toMatchObject({
      note: "No rule in allowedTools covers the command. The allow rules of the person's own Claude Code settings, which claude.configDir: user adds, are not checked."
    });
    expect(record?.denied).toHaveLength(5);
    const comment = jira.comments["MR-7"][0];
    expect(comment).toContain(", 3.8 min of it in the model API. Blocked writes: 0. Denied tool calls: 5.");
    expect(comment).toContain(`- denied Bash: ${listing} - ${dontAsk} ${outside}\n`);
    expect(comment).toContain("- denied Bash: git stash push -u\n");
    expect(comment).toContain("- denied Bash: cat <<'EOF' > a.ts …\n");
    expect(comment).toContain(`- denied Bash: node -e "${"x".repeat(145)} …`);
  });

  it("counts every segment of a run that was woken for its background tasks", async () => {
    const world = setup();
    const segment = (turns: number, ms: number, apiMs: number, cost: number) =>
      JSON.stringify({
        type: "result",
        subtype: "success",
        num_turns: turns,
        duration_ms: ms,
        duration_api_ms: apiMs,
        total_cost_usd: cost,
        result: "done"
      });
    const stream = [
      segment(62, 357_000, 105_000, 1.41),
      segment(15, 40_000, 140_000, 1.79),
      segment(17, 287_000, 210_000, 2.25)
    ];
    const { jira, record } = await runWith(world, [issue("MR-7")], {
      commit: true,
      handback: true,
      stream: stream.join("\n")
    });
    expect(record).toMatchObject({ turns: 94, durationMs: 684_000, apiMs: 210_000, costUsd: 2.25, segments: 3 });
    expect(jira.comments["MR-7"][0]).toContain(
      ": 94 turns in 3 segments, 2.25 USD, 0.0 min, 3.5 min of it in the model API."
    );
  });

  it("names the model the run was started with and the one the stream reported", async () => {
    const world = setup();
    world.config.defaults.claude = { ...world.config.defaults.claude, model: "opus" };
    const init = JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" });
    const seen: WorkerEvent[] = [];
    const leave = subscribe((event) => seen.push(event));
    const { jira, calls, record } = await runWith(world, [issue("MR-7")], {
      commit: true,
      handback: true,
      stream: `${init}\n${RESULT}`
    });
    leave();
    expect(calls.claude[0].args).toContain("opus");
    expect(record?.model).toEqual({ requested: "opus", reported: "claude-opus-5-5" });
    const stored = loadRun(world.home, (record as RunRecord).id).record;
    expect(stored.model).toEqual({ requested: "opus", reported: "claude-opus-5-5" });
    expect(jira.comments["MR-7"][0]).toContain("GitHub octocat on opus (claude-opus-5-5): 9 turns");
    const body = fs.readFileSync(path.join(runsDir(world.home), stored.id, "pull-request-backend.md"), "utf8");
    expect(body).toContain("on opus (claude-opus-5-5): 9 turns");
    expect(seen.find((event) => event.type === "running")).toMatchObject({ model: "opus" });
    expect(seen.find((event) => event.type === "handed-back")).toMatchObject({ model: "opus (claude-opus-5-5)" });
  });

  it("names the model the stream reported when none is set and leaves it out when neither is known", async () => {
    const world = setup();
    const init = JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
    const seen: WorkerEvent[] = [];
    const leave = subscribe((event) => seen.push(event));
    const reported = await runWith(world, [issue("MR-7")], { stream: `${init}\n${RESULT}` });
    leave();
    expect(reported.record?.model).toEqual({ reported: "claude-sonnet-5-5" });
    expect(reported.jira.comments["MR-7"][0]).toContain("GitHub octocat on claude-sonnet-5-5: 9 turns");
    expect(seen.find((event) => event.type === "running")).not.toHaveProperty("model");
    expect(seen.find((event) => event.type === "released")).toMatchObject({ model: "claude-sonnet-5-5" });

    const unknown = await runWith(world, [issue("MR-8")], {});
    expect(loadRun(world.home, (unknown.record as RunRecord).id).record).not.toHaveProperty("model");
    expect(unknown.jira.comments["MR-8"][0]).toContain("GitHub octocat: 9 turns");
  });

  it("opens a plain pull request without labels or a commit author and notes a run without a last message", async () => {
    const world = setup();
    world.config.defaults.git = { branchPrefix: "agent/" };
    world.config.defaults.github = { draft: false, labels: [] };
    world.config.defaults.timeout = 600 * 60_000;
    const { jira, calls, record } = await runWith(world, [issue("MR-7")], {
      commit: true,
      stream: JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.2, num_turns: 3 })
    });
    expect(record?.state).toBe("handed-back");
    expect(calls.gh[1]).not.toContain("--draft");
    expect(calls.gh[1]).not.toContain("--label");
    expect(calls.claude[0].env.GIT_AUTHOR_NAME).toBeUndefined();
    expect(calls.claude[0].env.BASH_MAX_TIMEOUT_MS).toBe("36000000");
    const brief = fs.readFileSync(path.join(runsDir(world.home), (record as RunRecord).id, "brief.md"), "utf8");
    expect(brief).toContain("In this run that `timeout` can be at most 10 hours");
    expect(jira.comments["MR-7"][0]).toContain("The run wrote no handback. Its last message:\n\n(none)");
  });

  it("waits on unresolved blockers, counts a merged worker pull request as resolved and names blockers in the brief", async () => {
    const world = setup();
    const link = (key: string, status: string, category: string) => ({
      type: { name: "Blocks" },
      inwardIssue: {
        key,
        fields: { summary: `Base ${key}`, status: { name: status, statusCategory: { key: category } } }
      }
    });
    const handedBack = (key: string, state: "open" | "merged") => {
      const record: RunRecord = {
        ...newRun(key, NOW, { jira: "x", github: null }),
        state: "handed-back",
        pullRequests: [`https://github.com/acme/backend/pull/${key.slice(3)}`],
        followUp: { state, repairs: 0 }
      };
      saveRun(path.join(runsDir(world.home), record.id), record);
    };
    handedBack("MR-3", "open");
    handedBack("MR-4", "merged");
    const issues = [
      issue("MR-7", {
        fields: { issuelinks: [link("MR-5", "In Review", "indeterminate"), link("MR-6", "Done", "done")] }
      }),
      issue("MR-8", { fields: { issuelinks: [link("MR-6", "Done", "done")] } }),
      issue("MR-9", { fields: { issuelinks: [link("MR-4", "In Review", "indeterminate")] } }),
      issue("MR-10", { fields: { issuelinks: [link("MR-3", "In Review", "indeterminate")] } })
    ];
    const calls: Calls = { gh: [], claude: [] };
    const { worker } = deps(world, fakeJira(issues), fakeRunner({}, calls));
    const { plan } = await once(worker, { dryRun: true });
    expect(plan.map((entry) => `${entry.key} ${entry.action}`)).toEqual([
      "MR-7 waiting on MR-5 (In Review)",
      "MR-8 would claim and run in backend (1 references resolved)",
      "MR-9 would claim and run in backend (1 references resolved)",
      "MR-10 waiting on MR-3 (In Review)"
    ]);
    const named = await once(worker, { dryRun: true, issue: "MR-7" });
    expect(named.plan[0].action).toBe("would claim and run in backend (1 references resolved)");

    const { record } = await runWith(world, [issues[2]], {}, { githubToken: null });
    const brief = fs.readFileSync(path.join(runsDir(world.home), (record as RunRecord).id, "brief.md"), "utf8");
    expect(brief).toContain(
      "- MR-4: Base MR-4 (In Review), the worker's pull requests: https://github.com/acme/backend/pull/4\n"
    );
  });

  it("delivers a chain of three without jira.doneStatus after the first run is pruned", async () => {
    const world = setup();
    world.config.limits.keepRuns = 1;
    const link = (key: string) => ({
      type: { name: "Blocks" },
      inwardIssue: {
        key,
        fields: { summary: `Base ${key}`, status: { name: "Delivery", statusCategory: { key: "indeterminate" } } }
      }
    });
    const jira = fakeJira([
      issue("MR-1"),
      issue("MR-2", { fields: { issuelinks: [link("MR-1")] } }),
      issue("MR-3", { fields: { issuelinks: [link("MR-1"), link("MR-2")] } })
    ]);
    const calls: Calls = { gh: [], claude: [] };
    const merged = new Map<string, string>();
    const base = fakeRunner({ commit: true, handback: true }, calls);
    const run: Runner = async (command, args, options) => {
      if (command !== "gh" || args[1] !== "view") return await base(command, args, options);
      const url = args[2];
      const pull = {
        url,
        number: Number(url.split("/").at(-1)),
        title: "MR: Add the thing",
        state: merged.has(url) ? "MERGED" : "OPEN",
        mergeable: "MERGEABLE",
        headRefName: merged.get(url) ?? "other",
        baseRefName: "main",
        statusCheckRollup: []
      };
      return { code: 0, stdout: JSON.stringify(pull), stderr: "", timedOut: false };
    };
    const { worker } = deps(world, jira, run);
    const day = async (date: string) => {
      worker.now = () => new Date(`${date}T10:00:00.000Z`);
      return await once(worker);
    };
    const mergeAll = (records: RunRecord[]) => {
      for (const record of records) for (const url of record.pullRequests) merged.set(url, record.branch as string);
    };

    const first = await day("2026-11-05");
    expect(first.runs.map((record) => `${record.key} ${record.state}`)).toEqual(["MR-1 handed-back"]);
    expect(first.plan.map((entry) => `${entry.key} ${entry.action}`)).toEqual([
      "MR-1 claimed",
      "MR-2 waiting on MR-1 (Delivery)",
      "MR-3 waiting on MR-1 (Delivery), MR-2 (Delivery)"
    ]);
    mergeAll(first.runs);
    const second = await day("2026-11-06");
    expect(second.runs.map((record) => `${record.key} ${record.state}`)).toEqual(["MR-2 handed-back"]);
    expect(second.plan.at(-1)?.action).toBe("waiting on MR-2 (Delivery)");
    mergeAll(second.runs);
    const third = await day("2026-11-07");
    expect(loadRuns(world.home).some(({ record }) => record.key === "MR-1")).toBe(false);
    expect(third.runs.map((record) => `${record.key} ${record.state}`)).toEqual(["MR-3 handed-back"]);
    expect(jira.transitions).not.toContain("MR-1 -> Done");
    const brief = fs.readFileSync(path.join(runsDir(world.home), third.runs[0].id, "brief.md"), "utf8");
    expect(brief).toContain(
      `- MR-1: Base MR-1 (Delivery), the worker's pull requests: ${first.runs[0].pullRequests[0]}\n`
    );
  });

  it("holds the per-shard limit and the concurrency limit", async () => {
    const world = setup();
    const { result, jira } = await runWith(world, [issue("MR-7"), issue("MR-8"), issue("MR-9")], {});
    expect(result.plan.map((entry) => `${entry.key} ${entry.action}`)).toEqual([
      "MR-7 claimed",
      "MR-8 skipped, backend has a run already",
      "MR-9 skipped, backend has a run already"
    ]);
    expect(result.runs).toHaveLength(1);
    expectReleased(jira, result.runs[0], "the run made no commits");
    expect(jira.store.get("MR-8")?.assignee).toBeNull();

    world.config.limits = { ...world.config.limits, concurrent: 1 };
    const second = await runWith(world, [issue("MR-7"), issue("MR-8")], {});
    expect(second.result.plan).toHaveLength(1);
  });

  it("releases an issue without a deliverable marker or with a reference that is not on the default branch", async () => {
    const world = setup();
    const unmarked = await runWith(world, [issue("MR-7", { labels: ["repo:notes"] })], {});
    expectReleased(
      unmarked.jira,
      unmarked.record as RunRecord,
      '"notes" is not a deliverable shard, the worker delivers to backend'
    );
    expect(unmarked.calls.claude).toEqual([]);

    const broken = await runWith(
      world,
      [issue("MR-8", { description: "see product/docs/missing.md and product/docs/012-pricing.md" })],
      {}
    );
    expectReleased(broken.jira, broken.record as RunRecord, "references that are not on the default branch:");
    expect(broken.record?.reason).toContain('- product/docs/missing.md: not on origin/main of shard "product"\n');
    expect(broken.record?.reason).toContain(
      '- product/docs/012-pricing.md: not on origin/main of shard "product" (perhaps product/docs/decisions/012-pricing.md)'
    );
    expect(broken.io.stdout).toContain("MR-8\treleased: references that are not on the default branch:");
  });

  it("runs a labelled issue with its profile's model and an unlabelled one with the default", async () => {
    const world = setup();
    world.config.defaults.claude = { model: "claude-opus-5-5" };
    const labelled = await runWith(
      world,
      [issue("MR-1", { labels: ["agent-eligible", "repo:backend", "model:fable"] })],
      { commit: true, handback: true },
      { issue: "MR-1" }
    );
    expect(labelled.record).toMatchObject({ state: "handed-back", profile: "fable" });
    const args = labelled.calls.claude[0].args.join(" ");
    expect(args).toContain("--model claude-fable-5-2");
    expect(args).toContain("--max-budget-usd 5");

    const plain = await runWith(world, [issue("MR-2")], { commit: true, handback: true }, { issue: "MR-2" });
    expect(plain.record?.profile).toBeUndefined();
    expect(plain.calls.claude[0].args.join(" ")).toContain("--model claude-opus-5-5");
  });

  it("gives a run the model and the budget of a configured profile", async () => {
    const world = setup();
    world.config.defaults.profiles = { foobar: { model: "claude-foobar", maxBudgetUsd: 12 } };
    const labels = ["agent-eligible", "repo:backend", "model:foobar"];
    const { record, calls } = await runWith(
      world,
      [issue("MR-1", { labels })],
      { commit: true, handback: true },
      { issue: "MR-1" }
    );
    expect(record?.profile).toBe("foobar");
    const args = calls.claude[0].args.join(" ");
    expect(args).toContain("--model claude-foobar");
    expect(args).toContain("--max-budget-usd 12");
  });

  it("names the profile and the model in a dry run", async () => {
    const world = setup();
    world.config.defaults.profiles = { capped: { maxBudgetUsd: 2 } };
    const issues = [
      issue("MR-1", { labels: ["agent-eligible", "repo:backend", "model:sonnet"] }),
      issue("MR-2", { labels: ["agent-eligible", "repo:backend", "model:capped"] }),
      issue("MR-3", { labels: ["agent-eligible", "repo:backend", "model:huge"] })
    ];
    world.config.limits.concurrent = 3;
    world.config.limits.perShard = 3;
    const jira = fakeJira(issues);
    const { plan } = await once(deps(world, jira, fakeRunner({}, { gh: [], claude: [] })).worker, { dryRun: true });
    expect(plan.map((entry) => entry.action)).toEqual([
      "would claim and run in backend with claude-sonnet-5-5 from the profile sonnet (1 references resolved)",
      "would claim and run in backend with Claude Code's default model from the profile capped (1 references resolved)",
      "would release: the label model:huge names no profile: the profiles are fable, opus, sonnet, haiku, capped"
    ]);
    world.config.defaults.claude = { model: "claude-base" };
    const based = await once(deps(world, fakeJira([issue("MR-4")]), fakeRunner({}, { gh: [], claude: [] })).worker, {
      dryRun: true
    });
    expect(based.plan[0].action).toBe("would claim and run in backend with claude-base (1 references resolved)");
  });

  it("releases an issue whose profile label is unknown or given twice, and runs nothing", async () => {
    const world = setup();
    const unknown = await runWith(
      world,
      [issue("MR-1", { labels: ["agent-eligible", "repo:backend", "model:huge"] })],
      { commit: true },
      { issue: "MR-1" }
    );
    expectReleased(
      unknown.jira,
      unknown.record as RunRecord,
      "the label model:huge names no profile: the profiles are fable, opus, sonnet, haiku"
    );
    expect(unknown.calls.claude).toEqual([]);

    const twice = await runWith(
      world,
      [issue("MR-2", { labels: ["agent-eligible", "repo:backend", "model:fable", "model:haiku"] })],
      { commit: true },
      { issue: "MR-2" }
    );
    expectReleased(
      twice.jira,
      twice.record as RunRecord,
      "the issue has 2 profile labels, model:fable and model:haiku: the profiles are fable, opus, sonnet, haiku"
    );
    expect(twice.calls.claude).toEqual([]);
  });

  it("holds the exclusive resources for the whole run and waits while another process has one", async () => {
    const world = setup();
    world.config.defaults.exclusive = ["gpu"];
    const lock = path.join(process.env.GLOBU_LOCK_DIR as string, "gpu.lock");
    const seen: unknown[] = [];
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const run = fakeRunner({ commit: true }, calls);
    const watching: Runner = async (command, args, options) => {
      if (command === "sh" || command === "claude") seen.push(JSON.parse(fs.readFileSync(lock, "utf8")).holder);
      return await run(command, args, options);
    };
    world.config.defaults.setup = { backend: ["npm ci"] };
    const jira = fakeJira([issue("MR-7")]);
    const { worker } = deps(world, jira, watching);
    expect((await once(worker)).runs[0].state).toBe("handed-back");
    expect(seen).toEqual(["globu-worker", "globu-worker"]);
    expect(fs.existsSync(lock)).toBe(false);

    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "render-box", holder: "klayboy render" }));
    const held = `waiting on gpu (held by klayboy render, pid ${process.pid} on render-box)`;
    const busy = deps(world, fakeJira([issue("MR-8")]), fakeRunner({}, calls));
    expect((await once(busy.worker, { dryRun: true })).plan[0].action).toBe(held);
    const blocked = fakeJira([issue("MR-8")]);
    const cycle = deps(world, blocked, fakeRunner({}, calls), null);
    const result = await once(cycle.worker);
    expect(result.runs).toEqual([]);
    expect(result.plan[0].action).toBe(held);
    expect(cycle.io.stdout).toContain(`MR-8\t${held}`);
    expect(blocked.transitions).toEqual([]);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it("runs inside a hold of a process above it without waiting on that process or deleting its lock", async () => {
    const world = setup();
    world.config.defaults.exclusive = ["gpu"];
    const dir = process.env.GLOBU_LOCK_DIR as string;
    fs.mkdirSync(dir, { recursive: true });
    const above = { pid: process.ppid, host: os.hostname(), holder: "globu-worker hold (npm run render)" };
    const lock = path.join(dir, "gpu.lock");
    fs.writeFileSync(lock, JSON.stringify(above));
    const calls: Calls = { gh: [], claude: [] };
    const jira = fakeJira([issue("MR-7")]);
    const { worker } = deps(world, jira, fakeRunner({ commit: true }, calls));
    worker.env = { ...worker.env, GLOBU_LOCK_PIDS: `${process.ppid},${process.pid}` };
    expect((await once(worker, { dryRun: true })).plan[0].action).toMatch(/^would claim and run in backend/);
    expect((await once(worker)).runs[0].state).toBe("handed-back");
    expect(calls.claude[0].env.GLOBU_LOCK_PIDS).toBe(`${process.ppid},${process.pid}`);
    expect(JSON.parse(fs.readFileSync(lock, "utf8"))).toEqual(above);
  });

  it("files the two follow-ups of a handback as linked issues and lists their keys on the issue", async () => {
    const world = setup();
    world.config.projects[0].worker.followUps = { issueType: "Task" };
    const handback = [
      "## Summary",
      "",
      "Done.",
      "",
      "## Follow-ups",
      "",
      "- Add retries to the client",
      "  It gives up after one failure.",
      "- Rename the flag",
      ""
    ].join("\n");
    world.config.jira.priorityLabel = "urgent";
    const labelled = issue("MR-7", { labels: ["agent-eligible", "repo:backend", "task", "urgent"] });
    const { jira, calls, record } = await runWith(world, [labelled], { commit: true, handback });
    expect(record).toMatchObject({ state: "handed-back", followUpIssues: ["MR-101", "MR-102"] });
    expect(jira.created.map((entry) => `${entry.project} ${entry.issueType} ${entry.summary}`)).toEqual([
      "MR Task Add retries to the client",
      "MR Task Rename the flag"
    ]);
    expect(jira.issueLinks).toEqual(["MR-7 Relates MR-101", "MR-7 Relates MR-102"]);
    expect(jira.store.get("MR-101")?.labels).toEqual(["repo:backend", "task"]);
    const comment = jira.comments["MR-7"][0];
    expect(comment).toContain(
      "---\n\nFollow-up issues:\n- MR-101: Add retries to the client\n- MR-102: Rename the flag\n\nPull requests:\n"
    );
    expect(calls.claude).toHaveLength(1);
    const brief = fs.readFileSync(path.join(world.home, "runs", record?.id as string, "brief.md"), "utf8");
    expect(brief).toContain("The worker files each bullet as an issue linked to this one");
    expect(brief).toContain("write the description of each follow-up in that format");
  });

  it("leaves a label that only looks like a marker on a follow-up when the marker is a field", async () => {
    const world = setup();
    world.config.projects[0].worker.followUps = { issueType: "Task" };
    world.config.jira.repository = { field: "customfield_1" };
    const handback = "## Summary\n\nDone.\n\n## Follow-ups\n\n- Rename the flag\n";
    const marked = issue("MR-7", { fields: { customfield_1: "backend" } });
    const { jira, record } = await runWith(world, [marked], { commit: true, handback });
    expect(record?.state).toBe("handed-back");
    expect(jira.store.get("MR-101")?.labels).toEqual(["repo:backend"]);
    expect(jira.created[0].fields).toEqual({ customfield_1: "backend" });
  });

  it("hands back when a follow-up cannot be created and says so in the comment", async () => {
    const world = setup();
    world.config.projects[0].worker.followUps = { issueType: "Task" };
    const handback = "## Summary\n\nDone.\n\n## Follow-ups\n\n- Rename the flag\n";
    const { jira, record } = await runWith(
      world,
      [issue("MR-7")],
      { commit: true, handback },
      { jira: { failCreate: "Rename the flag" } }
    );
    expect(record?.state).toBe("handed-back");
    expect(record?.followUpIssues).toBeUndefined();
    expect(jira.comments["MR-7"][0]).toContain(
      "Follow-up issues:\n- not created: Rename the flag (Jira POST /issue failed: 400 issuetype is invalid)"
    );
  });

  it("hands back when Jira refuses the handback comment and its links, and a later cycle posts them once", async () => {
    const world = setup();
    world.config.projects[0].worker.followUps = { issueType: "Task" };
    const handback = "## Summary\n\nDone.\n\n## Follow-ups\n\n- Add retries to the client\n- Rename the flag\n";
    const jira = fakeJira([issue("MR-7")], { failHandback: true });
    jira.remoteLink = async () => {
      throw new Error("Jira POST /issue/MR-7/remotelink failed: 503");
    };
    const { worker, io } = deps(world, jira, fakeRunner({ commit: true, handback }, { gh: [], claude: [] }));
    const record = (await once(worker)).runs[0];
    const url = record.pullRequests[0];
    expect(record).toMatchObject({ state: "handed-back", followUpIssues: ["MR-101", "MR-102"] });
    const stored = () => loadRuns(world.home).find((entry) => entry.record.id === record.id)?.record as RunRecord;
    expect(stored()).toMatchObject({ state: "handed-back", pullRequests: [url] });
    expect(stored().unposted).toEqual([
      {
        on: "issue",
        target: "MR-7",
        body: expect.stringContaining(`MR-102: Rename the flag\n\nPull requests:\n- ${url}`)
      },
      { on: "link", target: "MR-7", url, title: "Pull request for MR-7" }
    ]);
    expect(io.stderr).toContain(
      "globu-worker: could not comment on MR-7, the next cycle tries again: Jira POST /issue/MR-7/comment failed: 500"
    );
    expect(io.stderr).toContain(
      `globu-worker: could not link ${url} to MR-7, the next cycle tries again: Jira POST /issue/MR-7/remotelink failed: 503`
    );
    expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", assignee: "bot" });
    expect(jira.store.get("MR-7")?.labels).not.toContain("agent-blocked");
    expect(filedFor(world.home, "MR-7")).toEqual([]);

    const later = fakeJira([]);
    await once(deps(world, later, fakeRunner({}, { gh: [], claude: [] }), null).worker);
    expect(later.comments["MR-7"]).toEqual([expect.stringContaining("Follow-up issues:\n- MR-101: Add retries")]);
    expect(later.links["MR-7"]).toEqual([url]);
    expect(stored().unposted).toBeUndefined();
    expect(stored().state).toBe("handed-back");

    const after = fakeJira([]);
    await once(deps(world, after, fakeRunner({}, { gh: [], claude: [] }), null).worker);
    expect(after.comments).toEqual({});
    expect(after.links).toEqual({});
  });

  it("leaves the follow-ups in the comment only when they are not configured", async () => {
    const world = setup();
    const handback = "## Summary\n\nDone.\n\n## Follow-ups\n\n- Rename the flag\n";
    const { jira, record } = await runWith(world, [issue("MR-7")], { commit: true, handback });
    expect(record?.followUpIssues).toBeUndefined();
    expect(jira.created).toEqual([]);
    expect(jira.comments["MR-7"][0]).toContain("## Follow-ups\n\n- Rename the flag\n\n---\n\nPull requests:");
  });

  it("claims by status id when the configuration gives one", async () => {
    const world = setup();
    useStatuses(world, '  claimedStatus: "10023"\n  releasedStatus: Ready for delivery');
    const { jira, record } = await runWith(world, [issue("MR-7")], { commit: true, handback: true });
    expect(record?.state).toBe("handed-back");
    expect(jira.transitions).toEqual(["MR-7 -> 10023"]);
    expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", statusId: "10023", assignee: "bot" });
  });

  it("picks the status of the issue's project and falls back to the default entry", async () => {
    const world = setup();
    useStatuses(
      world,
      [
        '  claimedStatus: { SB: "10023", default: Doing }',
        "  releasedStatus: { SB: Ready for delivery, MR: Ready for delivery }"
      ].join("\n")
    );
    expect(world.config.projects.map((project) => [project.name, project.jira])).toEqual([
      ["SB", "SB"],
      ["MR", "MR"]
    ]);
    const { jira, record } = await runWith(world, [issue("SB-2")], { commit: true, handback: true });
    expect(record?.state).toBe("handed-back");
    expect(jira.transitions).toEqual(["SB-2 -> 10023"]);

    const fallback = await runWith(world, [issue("MR-7")], { handback: true }, { githubToken: null });
    expect(fallback.jira.transitions[0]).toBe("MR-7 -> Doing");
  });

  it("skips an issue whose project the worker does not serve, without claiming it", async () => {
    const world = setup();
    useStatuses(world, "  claimedStatus: { SB: Delivery }\n  releasedStatus: { SB: Open, MR: Open }");
    const jira = fakeJira([issue("MR-7"), issue("SB-2")]);
    const { worker, io } = deps(world, jira, fakeRunner({}, { gh: [], claude: [] }));
    const result = await once(worker, { dryRun: true });
    expect(result.plan.map((entry) => entry.action)).toEqual([
      "skipped, MR is not a project this worker serves",
      "would claim and run in backend (1 references resolved)"
    ]);
    expect(io.stdout).toContain("MR-7\tskipped, MR is not a project this worker serves\n");
    await once(worker, { issue: "MR-7" });
    expect(jira.store.get("MR-7")?.assignee).toBeNull();
    expect(jira.transitions).toEqual([]);
    await expect(claimIssue(worker, "MR-7")).rejects.toThrow("no project this worker serves has the Jira key MR");
    expect(() =>
      loadWorkerConfig(legacyFile(world.root, "  claimedStatus: { SB: Delivery }\n  releasedStatus: { MR: Open }"))
    ).toThrow("jira.claimedStatus and jira.releasedStatus name no project they both cover");
  });

  it("takes issues with the priority label first and keeps the JQL order otherwise", async () => {
    const world = setup();
    world.config.jira = { ...world.config.jira, priorityLabel: "agent-next" };
    const issues = [issue("MR-7"), issue("MR-8"), issue("MR-9", { labels: ["repo:backend", "agent-next"] })];
    const { result } = await runWith(world, issues, { commit: true, handback: true });
    expect(result.plan.map((entry) => `${entry.key} ${entry.action}`)).toEqual([
      "MR-9 claimed",
      "MR-7 skipped, backend has a run already",
      "MR-8 skipped, backend has a run already"
    ]);
  });

  it("releases an issue whose repository has no commits yet", async () => {
    const world = setup();
    const empty = path.join(world.root, "remotes/sandbox");
    fs.mkdirSync(empty, { recursive: true });
    git(empty, "init", "-q", "--bare", "-b", "main");
    register({ locator: `file://${empty}`, cwd: world.root, dest: path.join(world.home, "work/sandbox") });
    useShards(world.config, { deliverable: ["backend", "sandbox"] });
    const { jira, record } = await runWith(world, [issue("MR-9", { labels: ["repo:sandbox"] })], { commit: true });
    expectReleased(
      jira,
      record as RunRecord,
      'the repository of shard "sandbox" has no commits, push a first commit to its default branch'
    );
  });

  it("releases on a timeout, the turn cap, a failed run and an empty run", async () => {
    const world = setup();
    const timedOut = await runWith(world, [issue("MR-1")], { commit: true, timedOut: true });
    expectReleased(timedOut.jira, timedOut.record as RunRecord, "timed out after 0.0 min");
    expect(() => git(world.clones.backend, "rev-parse", "--verify", "agent/MR-1-add-the-thing")).toThrow();

    const capped = await runWith(world, [issue("MR-2")], {
      commit: true,
      stream: JSON.stringify({ type: "result", subtype: "error_max_turns", num_turns: 80 })
    });
    expectReleased(capped.jira, capped.record as RunRecord, "stopped at the turn cap of 80");
    expect(capped.record?.turns).toBe(80);

    const crashed = await runWith(world, [issue("MR-3")], { code: 1, stderr: "boom\n" });
    expectReleased(crashed.jira, crashed.record as RunRecord, "the run made no commits, claude exited with 1: boom");
    expect(crashed.jira.comments["MR-3"].at(-1)).not.toContain("The run's handback");

    const question = "## Summary\n\nhello.js does not exist yet: create it here or wait for MR-1?\n";
    const empty = await runWith(world, [issue("MR-4")], { handback: question });
    expectReleased(empty.jira, empty.record as RunRecord, "the run made no commits");
    expect(empty.jira.comments["MR-4"].at(-1)).toContain(
      "the run made no commits\n\nThe run's handback:\n\n## Summary\n\nhello.js does not exist yet: create it here or wait for MR-1?\n\n---\n\nRun MR-4-"
    );
    const blank = await runWith(world, [issue("MR-5")], { handback: "  \n" });
    expect(blank.jira.comments["MR-5"].at(-1)).not.toContain("The run's handback");
  });

  it("turns a worker error into a release and keeps a pushed branch", async () => {
    const world = setup();
    const noToken = await runWith(world, [issue("MR-1")], { commit: true }, { githubToken: null });
    expectReleased(
      noToken.jira,
      noToken.record as RunRecord,
      "worker error: set GH_TOKEN to push branches and open pull requests"
    );

    const ghFails = await runWith(world, [issue("MR-2")], { commit: true, ghFails: true });
    expectReleased(ghFails.jira, ghFails.record as RunRecord, "worker error: gh pr create");
    expect(ghFails.record?.reason).toContain("failed: label not found");
    expect(git(world.remotes.backend, "rev-parse", "--verify", "agent/MR-2-add-the-thing")).toMatch(/^[0-9a-f]{40}$/);
    expect(git(world.clones.backend, "rev-parse", "--verify", "agent/MR-2-add-the-thing")).toMatch(/^[0-9a-f]{40}$/);

    git(world.clones.backend, "config", "remote.origin.followRemoteHEAD", "never");
    git(world.clones.backend, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    const noHead = await runWith(world, [issue("MR-3")], { commit: true });
    expectReleased(noHead.jira, noHead.record as RunRecord, `worker error: ${world.clones.backend} has no origin/HEAD`);
  });

  it("logs every git command it runs, with the exit code and stderr of one that fails", async () => {
    const world = setup();
    const entries: { msg: string; fields?: Record<string, unknown> }[] = [];
    const record = (msg: string, fields?: Record<string, unknown>) => entries.push({ msg, fields });
    const logger: Logger = { error: record, warn: record, info: record, debug: record };
    setLogger(logger);
    try {
      fs.rmSync(world.remotes.backend, { recursive: true, force: true });
      const run = await runWith(world, [issue("MR-1")], { commit: true });
      expect(run.record?.reason).toContain("worker error: git fetch --quiet failed: fatal:");
      const failed = entries.find((entry) => entry.msg === "command" && entry.fields?.code !== 0);
      expect(failed?.fields).toMatchObject({ command: "git", args: ["fetch", "--quiet"], cwd: world.clones.backend });
      expect(failed?.fields?.stderr).toContain("does not appear to be a git repository");
      expect(entries.map((entry) => entry.msg)).toEqual(expect.arrayContaining(["cycle", "claimed", "released"]));
    } finally {
      setLogger(silentLogger);
    }
  });

  it("reports when the release itself fails", async () => {
    const world = setup();
    const { io, record } = await runWith(
      world,
      [issue("MR-1", { labels: [] })],
      {},
      { jira: { failTransition: true } }
    );
    expect(record?.state).toBe("released");
    expect(io.stderr).toContain("MR-1: releasing failed: no transition");
  });

  it("keeps a release comment Jira refuses and posts it on a later cycle", async () => {
    const world = setup();
    const jira = fakeJira([issue("MR-1", { labels: [] })]);
    const post = jira.comment;
    jira.comment = async (key, body) => {
      if (markToken(body) === null) throw new Error("Jira is down");
      await post(key, body);
    };
    const { worker, io } = deps(world, jira, fakeRunner({}, { gh: [], claude: [] }));
    const record = (await once(worker)).runs[0];
    const stored = () => loadRuns(world.home).find((entry) => entry.record.id === record.id)?.record as RunRecord;
    expect(stored()).toMatchObject({
      state: "released",
      unposted: [{ on: "issue", target: "MR-1", body: expect.stringContaining("Released by the Globu worker") }]
    });
    expect(jira.store.get("MR-1")).toMatchObject({ status: "Ready for delivery", labels: ["agent-blocked"] });
    expect(io.stderr).toContain("globu-worker: could not comment on MR-1, the next cycle tries again: Jira is down");

    const later = fakeJira([]);
    await once(deps(world, later, fakeRunner({}, { gh: [], claude: [] }), null).worker);
    expect(later.comments["MR-1"]).toEqual([expect.stringContaining("Released by the Globu worker")]);
    expect(stored().unposted).toBeUndefined();
  });

  it("notes a lost claim and takes a named issue that is already claimed", async () => {
    const world = setup();
    const stolen = await runWith(world, [issue("MR-1")], {}, { jira: { stolen: ["MR-1"] } });
    expect(stolen.result.plan[0].action).toBe("skipped, claimed by someone else");
    expect(stolen.result.runs).toEqual([]);

    const named = await runWith(
      world,
      [issue("MR-2", { status: "Delivery", assignee: "bot" }), issue("MR-3")],
      {},
      { issue: "MR-2" }
    );
    expect(named.result.plan.map((entry) => entry.key)).toEqual(["MR-2"]);
    expect(named.jira.transitions).toEqual(["MR-2 -> Ready for delivery"]);
  });

  it("lets exactly one of two workers on the same account run an issue both polled before either claimed", async () => {
    const world = setup();
    const jira = fakeJira([issue("MR-7")]);
    const read = jira.issue;
    const post = jira.comment;
    let polls = 0;
    let open = () => {};
    const bothPolled = new Promise<void>((resolve) => {
      open = resolve;
    });
    const shared: FakeJira = {
      ...jira,
      issue: async (key) => {
        polls += 1;
        if (polls === 2) open();
        return await read(key);
      },
      comment: async (key, body) => {
        await bothPolled;
        await post(key, body);
      }
    };
    const calls = [
      { gh: [], claude: [] },
      { gh: [], claude: [] }
    ];
    const results = await Promise.all(
      calls.map((made) => once(deps(world, shared, fakeRunner({ commit: true, handback: true }, made)).worker))
    );
    expect(results.map((result) => result.plan[0].action)).toEqual(["claimed", "skipped, claimed by someone else"]);
    expect(calls.map((made) => made.claude.length)).toEqual([1, 0]);
    expect(results[1].runs).toEqual([]);
    expect(jira.marks["MR-7"]).toHaveLength(2);
    expect(jira.store.get("MR-7")).toMatchObject({
      status: "Delivery",
      assignee: "bot",
      labels: ["agent-eligible", "repo:backend"]
    });
    expect(jira.transitions).toEqual(["MR-7 -> Delivery"]);
    expect(jira.comments["MR-7"]).toHaveLength(1);
    expect(results[0].runs[0].state).toBe("handed-back");
  });

  it("leaves the issue alone when another run already pushed to the branch", async () => {
    const world = setup();
    const { jira, record, calls } = await runWith(world, [issue("MR-7")], {
      raced: true,
      commit: true,
      handback: true
    });
    expect(record).toMatchObject({ state: "released", pullRequests: [] });
    expect(record?.reason).toMatch(/^another run delivered to the branch agent\/MR-7-/);
    expect(calls.gh.filter((args) => args[0] === "pr").map((args) => args[1])).toEqual(["list"]);
    expect(jira.store.get("MR-7")).toMatchObject({
      status: "Delivery",
      assignee: "bot",
      labels: ["agent-eligible", "repo:backend"]
    });
    expect(jira.transitions).toEqual(["MR-7 -> Delivery"]);
    expect(jira.comments["MR-7"]).toEqual([
      expect.stringContaining(
        "The Globu worker did not deliver this run: another run delivered to the same branch, `agent/MR-7-"
      )
    ]);
    expect(jira.comments["MR-7"][0]).toContain("The issue's status, assignee and labels are left as they are.");

    endedGit.when = (args) => args.includes("push");
    endedGit.status = 128;
    try {
      const failed = await runWith(world, [issue("MR-8")], { commit: true, handback: true });
      expectReleased(failed.jira, failed.record as RunRecord, "worker error: git push --quiet -u origin agent/MR-8-");
    } finally {
      endedGit.when = null;
      endedGit.status = 3221225794;
    }
  });

  it("releases the issue when the branch on the remote is left from an earlier attempt", async () => {
    const world = setup();
    const { jira, record, calls } = await runWith(world, [issue("MR-7")], {
      raced: "stale",
      commit: true,
      handback: true
    });
    const reason = "the branch agent/MR-7-";
    expectReleased(jira, record as RunRecord, reason);
    expect(record?.reason).toContain(
      "already exists on the remote with commits from an earlier attempt, last committed 2026-10-01T08:00:00.000Z"
    );
    expect(calls.gh.filter((args) => args[0] === "pr").map((args) => args[1])).toEqual(["list"]);
    expect(jira.comments["MR-7"].join("\n")).not.toContain("another run delivered");
  });

  it("leaves the issue alone when the older branch on the remote has an open pull request", async () => {
    const world = setup();
    const { jira, record, calls } = await runWith(world, [issue("MR-7")], {
      raced: "stale",
      branchOpen: true,
      commit: true,
      handback: true
    });
    expect(record).toMatchObject({ state: "released", pullRequests: [] });
    expect(record?.reason).toMatch(/^another run delivered to the branch agent\/MR-7-/);
    expect(calls.gh.filter((args) => args[0] === "pr").map((args) => args[1])).toEqual(["list"]);
    expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", assignee: "bot" });
    expect(jira.comments["MR-7"].join("\n")).not.toContain("Released by the Globu worker");
  });

  it("leaves the issue alone when the older branch cannot be fetched", async () => {
    const world = setup();
    endedGit.when = (args) => args[0] === "fetch" && args.some((arg) => arg.startsWith("agent/MR-7-"));
    endedGit.status = 128;
    try {
      const { jira, record } = await runWith(world, [issue("MR-7")], { raced: "stale", commit: true, handback: true });
      expect(record?.reason).toMatch(/^another run delivered to the branch agent\/MR-7-/);
      expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", assignee: "bot" });
    } finally {
      endedGit.when = null;
      endedGit.status = 3221225794;
    }
  });

  it("leaves the issue alone when the pull requests of the older branch cannot be listed", async () => {
    const world = setup();
    const { jira, record } = await runWith(world, [issue("MR-7")], {
      raced: "stale",
      listFails: true,
      commit: true,
      handback: true
    });
    expect(record?.reason).toMatch(/^another run delivered to the branch agent\/MR-7-/);
    expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", assignee: "bot" });
  });

  it("reconciles runs left behind by a restart", async () => {
    const world = setup({ companion: ["product"] });
    const runs = runsDir(world.home);
    const claimed = {
      ...newRun("MR-5", new Date("2026-11-05T09:00:00.000Z"), { jira: "x", github: null }),
      state: "running" as const,
      shard: "backend"
    };
    const dropped = { ...newRun("MR-6", NOW, { jira: "x", github: null }), state: "claimed" as const };
    const done = { ...newRun("MR-4", NOW, { jira: "x", github: null }), state: "handed-back" as const };
    for (const record of [claimed, dropped, done]) saveRun(path.join(runs, record.id), record);
    const tree = path.join(runs, claimed.id, "tree");
    git(world.clones.backend, "worktree", "add", "-q", tree, "-b", "agent/MR-5-left");
    const outside = tempDir();
    write(outside, "keep.txt", "keep\n");
    fs.symlinkSync(outside, path.join(tree, "outside"), "junction");
    fs.mkdirSync(path.join(runs, claimed.id, "companions/product"), { recursive: true });

    const { jira, io } = await runWith(
      world,
      [
        issue("MR-5", { status: "Delivery", assignee: "bot" }),
        issue("MR-6", { status: "Delivery", assignee: "someone" }),
        issue("MR-4", { assignee: "someone" })
      ],
      {}
    );
    expect(jira.store.get("MR-5")).toMatchObject({ status: "Ready for delivery", assignee: null });
    expect(jira.comments["MR-5"][0]).toContain(
      "Released by the Globu worker: the worker restarted while this issue was claimed"
    );
    expect(jira.comments["MR-5"][1]).toContain("Released by the Globu worker: the run made no commits");
    expect(jira.comments["MR-6"]).toBeUndefined();
    const reloaded = Object.fromEntries(loadRuns(world.home).map(({ record }) => [record.key, record]));
    expect(reloaded["MR-5"].state).toBe("released");
    expect(loadRuns(world.home).filter(({ record }) => record.key === "MR-5")).toHaveLength(2);
    expect(reloaded["MR-6"]).toMatchObject({
      state: "released",
      reason: "the worker restarted and the issue was no longer claimed"
    });
    expect(reloaded["MR-4"].state).toBe("handed-back");
    expect(fs.existsSync(tree)).toBe(false);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
    expect(git(world.clones.backend, "worktree", "list").split("\n")).toHaveLength(1);
    expect(io.stdout).toContain("MR-6\tskipped, already assigned");
  });

  it("prunes settled runs beyond limits.keepRuns at the start of a cycle", async () => {
    const world = setup();
    world.config.limits.keepRuns = 1;
    const identity = { jira: "x", github: null };
    const recent = { ...newRun("MR-1", new Date("2026-11-01T09:00:00.000Z"), identity), state: "released" as const };
    const settled = {
      ...newRun("MR-2", new Date("2026-10-01T09:00:00.000Z"), identity),
      state: "handed-back" as const,
      followUp: { state: "closed" as const, repairs: 0 }
    };
    for (const record of [recent, settled]) saveRun(path.join(runsDir(world.home), record.id), record);
    write(path.join(runsDir(world.home), settled.id), "tree/node_modules/x/index.js", "export {};\n");
    await runWith(world, [], {});
    expect(loadRuns(world.home).map(({ record }) => record.id)).toEqual([recent.id]);
    expect(fs.existsSync(path.join(runsDir(world.home), settled.id))).toBe(false);
  });
});

describe("cleanup", () => {
  it("removes the junctions in a worktree without following them, then the worktree and a tree git does not know", () => {
    const world = setup();
    const shard = registry().all.find((entry) => entry.id === "backend") as PresentShard;
    const outside = tempDir();
    write(outside, "keep.txt", "keep\n");
    const tree = path.join(runsDir(world.home), "MR-9-x/tree");
    const worktree = addWorktree(shard, tree, "agent/MR-9-x");
    write(tree, "packages/a/index.js", "export {};\n");
    fs.mkdirSync(path.join(tree, "node_modules/@acme"), { recursive: true });
    fs.symlinkSync(path.join(tree, "packages/a"), path.join(tree, "node_modules/@acme/a"), "junction");
    fs.symlinkSync(outside, path.join(tree, "node_modules/@acme/outside"), "junction");
    const stray = path.join(runsDir(world.home), "MR-9-y/tree");
    write(stray, "left.txt", "left\n");
    cleanup([worktree, { ...worktree, tree: stray, pushed: true }]);
    expect(fs.existsSync(tree)).toBe(false);
    expect(fs.existsSync(stray)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    expect(git(world.clones.backend, "worktree", "list").split("\n")).toHaveLength(1);
    expect(() => git(world.clones.backend, "rev-parse", "--verify", "agent/MR-9-x")).toThrow();
  });
});

function setupProjects(): World {
  const world = setup();
  const sandbox = initRepo(path.join(world.root, "remotes/sandbox"), { "README.md": "sandbox\n" });
  register({ locator: `file://${sandbox}`, cwd: world.root, dest: path.join(world.home, "work/sandbox") });
  updateShard("notes", { access: "read" });
  saveManifest({
    ...loadManifest(),
    projects: {
      mercastra: {
        shards: ["backend", "product", "notes"],
        jira: "MR",
        worker: {
          statuses: { ready: "Ready for delivery", claimed: "Delivery", released: "Ready for delivery", done: "Done" },
          exclusive: ["gpu"],
          claude: { maxBudgetUsd: 8, allowedTools: ["Read", "Bash(npm run *)"] },
          setup: { backend: ["npm ci"], product: ["npm ci"] },
          shards: { product: { github: { labels: ["docs"] } } }
        }
      },
      sandbox: {
        shards: ["sandbox"],
        jira: "SB",
        worker: { statuses: { claimed: "Doing", released: "Open" }, git: { branchPrefix: "sb/" } }
      }
    }
  });
  const file = write(
    world.root,
    "worker.yaml",
    `
version: 2
jira:
  site: https://acme.atlassian.net
defaults:
  timeout: 1s
  git:
    author: { name: Acme Agent, email: agent@acme.example }
  github: { draft: true, labels: [agent] }
limits:
  concurrent: 2
`
  );
  return { ...world, config: loadWorkerConfig(file) };
}

const UNMARKED = { labels: ["agent-eligible"], description: "Do it." };

describe("a worker that serves two projects", () => {
  it("runs each issue with its project's flags and statuses, in worktrees of the project's shards", async () => {
    const world = setupProjects();
    const jira = fakeJira([issue("MR-7")]);
    const searches: string[] = [];
    const search = jira.search;
    jira.search = async (jql, max) => {
      searches.push(jql);
      return await search(jql, max);
    };
    const calls: Calls = { gh: [], claude: [], setup: [] };
    const { worker } = deps(world, jira, fakeRunner({ commit: true, companionCommit: true, handback: true }, calls));
    const [record] = (await once(worker)).runs;
    expect(searches).toEqual([
      '((project = "MR" AND status = "Ready for delivery") OR (project = "SB" AND statusCategory != Done)) AND labels = "agent-eligible" AND labels != "agent-blocked" AND assignee is EMPTY ORDER BY created ASC'
    ]);
    expect(record).toMatchObject({
      key: "MR-7",
      shard: "backend",
      state: "handed-back",
      pullRequests: ["https://github.com/acme/pr/2", "https://github.com/acme/pr/3"]
    });
    expect(jira.transitions).toEqual(["MR-7 -> Delivery"]);
    const dir = path.join(runsDir(world.home), record.id);
    expect(calls.setup?.map((call) => [call.command, call.cwd])).toEqual([["npm ci", path.join(dir, "tree")]]);
    const args = calls.claude[0].args.join(" ");
    expect(args).toContain("--max-budget-usd 8");
    expect(args).toContain("--allowedTools Read Bash(npm run *) ");
    expect(calls.gh[1]).toEqual(expect.arrayContaining(["--draft", "--label", "agent"]));
    expect(calls.gh[2]).toEqual(expect.arrayContaining(["--draft", "--label", "docs"]));
    expect(calls.gh[2]).not.toContain("agent");
    const brief = fs.readFileSync(path.join(dir, "brief.md"), "utf8");
    expect(brief).toContain(
      `Other shards this run may change, each on a worktree of its own with the same branch name. Commits there become a pull request of their own:\n- \`product\`: ${path.join(dir, "companions/product")}\n`
    );
    expect(brief).toContain(
      "The worker ran the setup commands in `backend`. It ran none in `product`, so the tests there may not run: name every shard you changed without setup in the handback."
    );
    expect(brief).not.toContain("companions/notes");

    const single = await runWith(world, [issue("SB-1", UNMARKED)], { commit: true, handback: true }, { issue: "SB-1" });
    expect(single.record).toMatchObject({ shard: "sandbox", branch: "sb/SB-1-add-the-thing", state: "handed-back" });
    expect(single.jira.transitions).toEqual(["SB-1 -> Doing"]);
    expect(single.calls.claude[0].args.join(" ")).toContain("--max-budget-usd 5");
    expect(single.calls.gh[1]).toEqual(expect.arrayContaining(["--label", "agent"]));
    expect(fs.readFileSync(path.join(runsDir(world.home), single.record?.id as string, "brief.md"), "utf8")).toContain(
      "\nThe worker ran no setup commands.\n"
    );
  });

  it("takes a project's exclusive resources only for that project's issues", async () => {
    const world = setupProjects();
    const lock = path.join(process.env.GLOBU_LOCK_DIR as string, "gpu.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "render-box", holder: "klayboy render" }));
    const held = await runWith(world, [issue("MR-7"), issue("SB-1", UNMARKED)], {});
    expect(held.result.plan.map((entry) => [entry.key, entry.shard, entry.action])).toEqual([
      ["MR-7", "backend", `waiting on gpu (held by klayboy render, pid ${process.pid} on render-box)`],
      ["SB-1", "sandbox", "claimed"]
    ]);
    expect(held.jira.store.get("MR-7")?.assignee).toBeNull();
    expect(fs.existsSync(lock)).toBe(true);

    fs.rmSync(lock);
    world.config.projects[1].worker.exclusive = ["gpu"];
    const shared = await runWith(world, [issue("MR-8"), issue("SB-2", UNMARKED)], {});
    expect(shared.result.plan.map((entry) => entry.action)).toEqual(["claimed", "claimed"]);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("releases an issue whose marker is missing, reference only or outside its project", async () => {
    const world = setupProjects();
    const issues = [
      issue("MR-1", UNMARKED),
      issue("MR-2", { labels: ["repo:notes"] }),
      issue("MR-3", { labels: ["repo:sandbox"] })
    ];
    const dry = fakeJira(issues);
    const plan = await once(deps(world, dry, fakeRunner({}, { gh: [], claude: [] })).worker, { dryRun: true });
    expect(plan.plan.map((entry) => [entry.shard, entry.action])).toEqual([
      [
        null,
        "would release: no repository marker, and project mercastra has 2 shards a run can land in: backend, product"
      ],
      [
        null,
        'would release: the repository marker names "notes", which is reference only in project mercastra (access: read), whose runs land in backend, product'
      ],
      [
        null,
        'would release: the repository marker names "sandbox", which is not in project mercastra, whose runs land in backend, product'
      ]
    ]);
    const { jira, record, calls } = await runWith(world, [issues[1]], {}, { issue: "MR-2" });
    expectReleased(jira, record as RunRecord, 'the repository marker names "notes", which is reference only');
    expect(calls.claude).toEqual([]);
  });

  it("lets a session poll and claim where only some projects have usable clones", async () => {
    const world = setupProjects();
    updateShard("product", { mode: "ask" });
    const manifest = loadManifest();
    saveManifest({
      ...manifest,
      shards: [
        ...manifest.shards,
        {
          id: "unsynced",
          source: { type: "git", repo: "https://example.com/unsynced.git" },
          format: "generic",
          roots: [{ path: "." }],
          description: "",
          useWhen: ""
        }
      ],
      projects: {
        ...manifest.projects,
        other: { shards: ["unsynced"], jira: "OT", worker: { statuses: { claimed: "Doing", released: "Open" } } }
      }
    });
    world.config = loadWorkerConfig(path.join(world.root, "worker.yaml"));
    const issues = [issue("MR-7"), issue("OT-1", UNMARKED), issue("SB-1", UNMARKED)];
    const headless = deps(world, fakeJira(issues), fakeRunner({}, { gh: [], claude: [] }));
    await expect(once(headless.worker, { dryRun: true })).rejects.toThrow(
      'shard "product" of project mercastra must be in write mode'
    );

    const jira = fakeJira(issues);
    const { worker } = deps(world, jira, fakeRunner({}, { gh: [], claude: [] }));
    worker.session = true;
    const { plan } = await once(worker, { dryRun: true });
    expect(plan.map((entry) => entry.action)).toEqual([
      "would claim and run in backend (1 references resolved)",
      `skipped, shard "unsynced" needs an editable clone, run \`globu register <url> --path <dir>\` in ${world.home}`,
      "would claim and run in sandbox (0 references resolved)"
    ]);
    await expect(claimIssue(worker, "OT-1")).rejects.toThrow('shard "unsynced" needs an editable clone');
    expect(jira.store.get("OT-1")?.assignee).toBeNull();
    const identity: string[] = [];
    const anonymous = deps(world, jira, fakeRunner({ noIdentity: true }, { gh: [], claude: [], identity })).worker;
    anonymous.session = true;
    await expect(claimIssue(anonymous, "MR-7")).rejects.toThrow(
      "git has no author identity for commits in backend, product: a session commits with this machine's git config, so set user.name and user.email with git config --global, since git.author applies only to the runs the worker starts"
    );
    expect(jira.store.get("MR-7")?.assignee).toBeNull();
    expect(identity).toHaveLength(2);
    const claimed = await claimIssue(worker, "MR-7");
    expect(claimed.record).toMatchObject({ state: "prepared", shard: "backend", driver: "session" });
    expect(claimed.companions.map((other) => other.id)).toEqual(["product"]);
    expect((await releaseRun(worker, claimed.record.id, "enough")).state).toBe("released");
  });

  it("wants every shard of a project with several in write mode", () => {
    const world = setupProjects();
    expect(() => checkShards(world.config, world.home)).not.toThrow();
    updateShard("product", { mode: "ask" });
    expect(() => checkShards(world.config, world.home)).toThrow(
      'shard "product" of project mercastra must be in write mode, run `globu set product --mode write`'
    );
  });
});

describe("loop", () => {
  it("reports a failing cycle, sleeps and stops when told", async () => {
    const world = setup();
    useShards(world.config, { deliverable: ["ghost"] });
    const { worker, io } = deps(world, fakeJira([]), fakeRunner({}, { gh: [], claude: [] }));
    const slept: number[] = [];
    let stopped = false;
    await loop(worker, {
      sleep: async (ms) => {
        slept.push(ms);
        stopped = true;
      },
      stopped: () => stopped
    });
    expect(io.stderr).toContain('globu-worker: shard "ghost" is not registered');
    expect(slept).toEqual([60_000]);

    let cycles = 0;
    useShards(world.config, { deliverable: ["backend"] });
    await loop(worker, {
      sleep: async () => {
        cycles += 1;
      },
      stopped: () => {
        cycles += 1;
        return cycles >= 6;
      }
    });
    expect(cycles).toBe(6);
  });

  it("names the gap when a pause took much longer than the poll interval", async () => {
    const world = setup();
    const { worker, io } = deps(world, fakeJira([]), fakeRunner({}, { gh: [], claude: [] }));
    const times = ["2026-11-15T23:14:10Z", "2026-11-16T05:52:40Z", "2026-11-16T05:53:00Z", "2026-11-16T05:54:00Z"];
    let pauses = 0;
    worker.now = () => new Date(times[0]);
    await loop(worker, {
      sleep: async () => {
        pauses += 1;
        worker.now = () => new Date(times[pauses]);
      },
      stopped: () => pauses >= 3
    });
    expect(io.stdout.split("\n").filter((line) => line.startsWith("resumed"))).toEqual([
      "resumed after a gap: nothing ran from 2026-11-15 23:14 UTC to 2026-11-16 05:52 UTC, the machine was asleep or the worker was suspended"
    ]);
  });
});

describe("session commands", () => {
  function session(world: World, issues: JiraIssue[], script: Script = {}, jiraOptions = {}) {
    const jira = fakeJira(issues, jiraOptions);
    const calls: Calls = { gh: [], claude: [] };
    const { worker, io } = deps(world, jira, fakeRunner(script, calls));
    return { worker, io, jira, calls };
  }

  it("claims an issue for a session, keeps the worktrees and finishes it into pull requests", async () => {
    const world = setup({ companion: ["product"] });
    world.config.defaults.check = {};
    const { worker, io, jira, calls } = session(world, [issue("MR-7")]);
    const claimed = await claimIssue(worker, "MR-7");
    const dir = path.join(runsDir(world.home), "MR-7-20261105T102030Z");
    expect(claimed).toEqual({
      record: expect.objectContaining({ state: "prepared", driver: "session", shard: "backend" }),
      dir,
      brief: path.join(dir, "brief.md"),
      tree: path.join(dir, "tree"),
      handback: path.join(dir, "handback.md"),
      companions: [{ id: "product", tree: path.join(dir, "companions/product") }],
      model: null
    });
    expect(claimed.record.worktrees).toEqual([
      { shard: "backend", tree: path.join(dir, "tree"), branch: "agent/MR-7-add-the-thing", base: "origin/main" },
      {
        shard: "product",
        tree: path.join(dir, "companions/product"),
        branch: "agent/MR-7-add-the-thing",
        base: "origin/main"
      }
    ]);
    expect(fs.readFileSync(path.join(dir, "brief.md"), "utf8")).not.toContain("run_in_background");
    expect(fs.existsSync(path.join(dir, "tree/src/x.ts"))).toBe(true);
    expect(io.stdout).toBe(`MR-7\tprepared ${dir}\n`);
    expect(jira.store.get("MR-7")).toMatchObject({ status: "Delivery", assignee: "bot" });
    expect(calls.claude).toEqual([]);

    commitIn(path.join(dir, "tree"), "src/new.ts");
    commitIn(path.join(dir, "companions/product"), "docs/new.md");
    fs.writeFileSync(path.join(dir, "handback.md"), "## Summary\n\nDone by hand.\n");
    const finished = await finishRun(worker, claimed.record.id);
    expect(finished).toMatchObject({
      state: "handed-back",
      driver: "session",
      pullRequests: ["https://github.com/acme/pr/2", "https://github.com/acme/pr/3"]
    });
    const comment = jira.comments["MR-7"][0];
    expect(comment).toContain("## Summary\n\nDone by hand.");
    expect(comment).toMatch(
      /Run MR-7-20261105T102030Z as Bot \(bot\), GitHub octocat from a Claude Code session, 0\.0 min\.$/
    );
    expect(comment).not.toContain("turns");
    expect(comment).not.toContain("Handback check");
    expect(fs.existsSync(path.join(dir, "check"))).toBe(false);
    expect(git(world.remotes.product, "rev-parse", "--verify", "agent/MR-7-add-the-thing")).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(path.join(dir, "tree"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "companions"))).toBe(false);
    expect(git(world.clones.backend, "worktree", "list").split("\n")).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8")).state).toBe("handed-back");
    expect(io.stdout).toContain("MR-7\thanded-back https://github.com/acme/pr/2 https://github.com/acme/pr/3");
    await expect(finishRun(worker, claimed.record.id)).rejects.toThrow(
      "run MR-7-20261105T102030Z is handed-back, only a prepared run can be finished"
    );
    await expect(releaseRun(worker, claimed.record.id, "x")).rejects.toThrow("is already handed-back");
  });

  it("releases at claim time when the issue cannot be prepared and reports a lost race", async () => {
    const world = setup();
    const noMarker = session(world, [issue("MR-1", { labels: [] })]);
    const claimed = await claimIssue(noMarker.worker, "MR-1");
    expect(claimed).toMatchObject({ brief: null, tree: null, handback: null, companions: [], model: null });
    expectReleased(noMarker.jira, claimed.record, "no deliverable repository marker");
    expect(noMarker.io.stdout).toContain("MR-1\treleased: no deliverable repository marker");

    const stolen = session(world, [issue("MR-2")], {}, { stolen: ["MR-2"] });
    await expect(claimIssue(stolen.worker, "MR-2")).rejects.toThrow("MR-2 is claimed by someone else");

    git(world.clones.backend, "config", "remote.origin.followRemoteHEAD", "never");
    git(world.clones.backend, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    const broken = session(world, [issue("MR-3")]);
    const failed = await claimIssue(broken.worker, "MR-3");
    expectReleased(broken.jira, failed.record, `worker error: ${world.clones.backend} has no origin/HEAD`);
    expect(fs.existsSync(path.join(failed.dir, "tree"))).toBe(false);
  });

  it("names the model the run's settings resolve to, the profile's over the shard's over the project's", async () => {
    const world = setup();
    world.config.defaults.claude = { model: "claude-haiku-5-5" };
    const profiled = issue("MR-9", { labels: ["agent-eligible", "repo:backend", "model:fable"] });
    const { worker } = session(world, [issue("MR-7"), issue("MR-8"), profiled]);
    expect((await claimIssue(worker, "MR-7")).model).toBe("claude-haiku-5-5");
    world.config.projects[0].worker.shards = { backend: { claude: { model: "claude-sonnet-5-5" } } };
    expect((await claimIssue(worker, "MR-8")).model).toBe("claude-sonnet-5-5");
    expect((await claimIssue(worker, "MR-9")).model).toBe("claude-fable-5-2");
  });

  it("releases a prepared run that made no commits, failed to push or was given back", async () => {
    const world = setup();
    const empty = session(world, [issue("MR-4")]);
    const prepared = await claimIssue(empty.worker, "MR-4");
    const finished = await finishRun(empty.worker, prepared.record.id);
    expectReleased(empty.jira, finished, "the run made no commits");
    expect(finished.reason).toBe("the run made no commits");

    const ghFails = session(world, [issue("MR-5")], { ghFails: true });
    const second = await claimIssue(ghFails.worker, "MR-5");
    commitIn(second.tree as string, "src/new.ts");
    const pushed = await finishRun(ghFails.worker, second.record.id);
    expectReleased(ghFails.jira, pushed, "worker error: gh pr create");
    expect(fs.existsSync(path.join(second.dir, "tree"))).toBe(false);

    const noHandback = session(world, [issue("MR-6")]);
    const third = await claimIssue(noHandback.worker, "MR-6");
    commitIn(third.tree as string, "src/new.ts");
    const handed = await finishRun(noHandback.worker, third.record.id, "claude-opus-5-5");
    expect(handed.state).toBe("handed-back");
    expect(handed.model).toEqual({ reported: "claude-opus-5-5" });
    expect(noHandback.jira.comments["MR-6"][0]).toContain("The run wrote no handback. Its last message:\n\n(none)");
    expect(noHandback.jira.comments["MR-6"][0]).toContain("from a Claude Code session on claude-opus-5-5, 0.0 min.");

    const givenBack = session(world, [issue("MR-8")]);
    const fourth = await claimIssue(givenBack.worker, "MR-8");
    const released = await releaseRun(givenBack.worker, fourth.record.id, "the person moved on", "claude-haiku-5-5");
    expectReleased(givenBack.jira, released, "the person moved on");
    expect(released.model).toEqual({ reported: "claude-haiku-5-5" });
    expect(fs.existsSync(path.join(fourth.dir, "tree"))).toBe(false);
    expect(git(world.clones.backend, "worktree", "list").split("\n")).toHaveLength(1);
    expect(givenBack.io.stdout).toContain("MR-8\treleased: the person moved on");
  });
});

describe("the events of a run", () => {
  function listening(): { events: WorkerEvent[]; leave: () => void } {
    setSequence(memorySequence());
    const events: WorkerEvent[] = [];
    return { events, leave: subscribe((event) => events.push(event)) };
  }

  it("reports a run from the cycle to the hand back, each event with its issue and run", async () => {
    const world = setup();
    const { events, leave } = listening();
    const { record } = await runWith(world, [issue("MR-7")], { commit: true, handback: true });
    leave();
    expect(events.map((event) => event.type)).toEqual(["cycle", "claimed", "running", "pushing", "handed-back"]);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events[0]).toMatchObject({ dryRun: false, eligible: ["MR-7"] });
    expect(events[4]).toEqual({
      seq: 5,
      time: NOW.toISOString(),
      type: "handed-back",
      run: record?.id,
      key: "MR-7",
      pullRequests: record?.pullRequests,
      outcome: null
    });
  });

  it("carries the handback's question on the release of a run without commits, and none from a dry run", async () => {
    const world = setup();
    const { events, leave } = listening();
    const handback =
      "## Summary\n\nNot ready.\n\n## Open points\n\n- hello.js is missing: create it or wait for MR-2? Both work.\n";
    const jira = fakeJira([issue("MR-8")]);
    const { worker } = deps(world, jira, fakeRunner({ handback }, { gh: [], claude: [] }));
    await once(worker, { dryRun: true });
    expect(events).toEqual([]);
    await once(worker);
    leave();
    expect(events.at(-1)).toMatchObject({
      type: "released",
      key: "MR-8",
      reason: "the run made no commits",
      environment: false,
      question: "hello.js is missing: create it or wait for MR-2?"
    });
  });

  it("reports the turns and the cost of a running Claude when they change", async () => {
    const world = setup();
    const { events, leave } = listening();
    const { worker } = deps(world, fakeJira([]), fakeRunner({}, { gh: [], claude: [] }));
    const stream = path.join(world.root, "claude.jsonl");
    const assistant = JSON.stringify({ type: "assistant", message: { content: [] } });
    fs.writeFileSync(stream, "");
    const tick = progressReporter(worker, newRun("MR-7", NOW, { jira: "Bot", github: null }), stream);
    tick();
    fs.writeFileSync(stream, `${assistant}\n${assistant}\n`);
    tick();
    tick();
    fs.writeFileSync(stream, `${assistant}\n${assistant}\n${RESULT}\n${assistant}\n`);
    tick();
    leave();
    expect(events.map(({ type, key, turns, costUsd }) => ({ type, key, turns, costUsd }))).toEqual([
      { type: "running", key: "MR-7", turns: 2, costUsd: 0 },
      { type: "running", key: "MR-7", turns: 10, costUsd: 1.5 }
    ]);
  });

  it("ticks while the work runs and stops when it ends or fails", async () => {
    let ticks = 0;
    const tick = () => {
      ticks += 1;
    };
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    expect(
      await meanwhile(
        5,
        tick,
        pause(40).then(() => "done")
      )
    ).toBe("done");
    expect(ticks).toBeGreaterThan(1);
    const before = ticks;
    await expect(meanwhile(5, tick, Promise.reject(new Error("broke")))).rejects.toThrow("broke");
    await pause(20);
    expect(ticks).toBe(before);
  });
});
