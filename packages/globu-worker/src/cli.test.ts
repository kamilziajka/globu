import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters as plain } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { loadManifest, register, saveManifest } from "../../globu-core/src/index.js";
import { captureIo, initRepo, tempDir, write } from "../../testing/index.js";
import { workerMain } from "./cli.js";
import { type Runner, spawnRunner } from "./exec.js";
import type { JiraClient, JiraIssue } from "./jira.js";

const CONFIG = `
jira:
  site: https://acme.atlassian.net
  jql: project = MR
  claimedStatus: Delivery
  releasedStatus: Ready for delivery
  repository:
    labelPrefix: "repo:"
shards:
  deliverable: [backend]
poll:
  every: 1s
`;

function env(): NodeJS.ProcessEnv {
  return {
    GLOBU_HOME: process.env.GLOBU_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    JIRA_EMAIL: "bot@acme.example",
    JIRA_API_TOKEN: "secret"
  };
}

function prepare(): string {
  const root = tempDir();
  const home = process.env.GLOBU_HOME as string;
  const remote = initRepo(path.join(root, "remotes/backend"), { "README.md": "backend\n" });
  register({ locator: `file://${remote}`, cwd: root, dest: path.join(home, "work/backend") });
  write(home, "worker.yaml", CONFIG);
  return root;
}

const STAMP = "2026-11-15T20:30:12.000Z";
const AT = new Date(STAMP);
const INIT = JSON.stringify({ type: "system", subtype: "init", model: "m", skills: ["globu:issue-deliver"] });
const RESULT = JSON.stringify({ type: "result", is_error: false, result: "OK", total_cost_usd: 0.08 });

const healthy: Runner = async (command) => ({
  code: 0,
  stdout: command === "gh" ? "octocat\n" : command === "claude" ? `${INIT}\n${RESULT}\n` : "",
  stderr: "",
  timedOut: false
});

function withGithub(): NodeJS.ProcessEnv {
  return { ...env(), GH_TOKEN: "gh-token" };
}

function quiet() {
  return { signals: new EventEmitter() };
}

function idleJira(onSearch: () => void = () => {}): JiraClient {
  return {
    myself: async () => ({ accountId: "bot", displayName: "Bot" }),
    search: async () => {
      onSearch();
      return [];
    },
    issue: async (key) => {
      throw new Error(`no ${key}`);
    },
    assign: async () => {},
    transitionTo: async () => {},
    comment: async () => {},
    addLabel: async () => {},
    removeLabel: async () => {},
    setField: async () => {},
    remoteLink: async () => {},
    createIssue: async () => "MR-100",
    linkIssues: async () => {},
    issueTypes: async () => [],
    linkTypes: async () => [],
    permissions: async () => ({})
  };
}

function sessionJira(): JiraClient {
  const stored: JiraIssue = {
    key: "MR-1",
    summary: "Add the thing",
    description: "",
    labels: ["repo:backend"],
    status: "To Do",
    statusId: "1",
    assignee: null,
    comments: [],
    fields: {}
  };
  return {
    ...idleJira(),
    search: async () => [{ key: "MR-1", labels: [] }],
    issue: async () => structuredClone(stored),
    assign: async (_key, accountId) => {
      stored.assignee = accountId;
    },
    transitionTo: async (_key, status) => {
      stored.status = status;
    },
    comment: async (_key, body) => {
      stored.comments.push({ author: "Bot", created: "", body });
    }
  };
}

describe("globu-worker", () => {
  it("prints help and the version", async () => {
    const io = captureIo(tempDir());
    expect(await workerMain(["--help"], io, {}, quiet())).toBe(0);
    expect(io.stdout).toContain("once [options]");
    expect(io.stdout).toContain("GLOBU_HOME defaults to ~/.globu/worker");
    expect(io.stdout).toContain("hold needs no home or worker.yaml");
    const version = captureIo(tempDir());
    expect(await workerMain(["--version"], version, {}, quiet())).toBe(0);
    expect(version.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect(await workerMain(["nope"], captureIo(tempDir()), {}, quiet())).toBe(1);
  });

  it("refuses the interactive homes and starts without a configuration", async () => {
    const io = captureIo(tempDir());
    expect(await workerMain(["once"], io, { GLOBU_HOME: path.join(os.homedir(), ".globu") }, quiet())).toBe(1);
    expect(io.stderr).toContain("globu-worker: GLOBU_HOME points at");
    const missing = captureIo(tempDir());
    expect(await workerMain(["once"], missing, env(), quiet())).toBe(1);
    expect(missing.stderr).toContain("globu-worker: no worker configuration at");
  });

  it("runs Claude in the user's home only when claude.configDir says user", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    const user = path.join(os.homedir(), ".claude");
    const refused = captureIo(root);
    expect(await workerMain(["once"], refused, { ...env(), CLAUDE_CONFIG_DIR: user }, quiet())).toBe(1);
    expect(refused.stderr).toContain(
      `globu-worker: CLAUDE_CONFIG_DIR points at ${user}, which belongs to interactive sessions, set claude.configDir to user`
    );

    write(home, "worker.yaml", `${CONFIG}claude:\n  configDir: user\n`);
    const shared = tempDir();
    const homes: (string | undefined)[] = [];
    const run: Runner = async (command, args, options) => {
      if (command === "claude") homes.push(options?.env?.CLAUDE_CONFIG_DIR);
      return await healthy(command, args, options);
    };
    const io = captureIo(root);
    const overrides = { ...quiet(), jira: idleJira(), run };
    expect(await workerMain(["check"], io, { ...withGithub(), CLAUDE_CONFIG_DIR: shared }, overrides)).toBe(0);
    expect(homes).toEqual([shared]);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(shared);
  });

  it("reads the registry from the default home when GLOBU_HOME is unset", async () => {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GLOBU_HOME: process.env.GLOBU_HOME };
    const fakeHome = tempDir();
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      const io = captureIo(fakeHome);
      expect(await workerMain(["once"], io, { JIRA_EMAIL: "b", JIRA_API_TOKEN: "s" }, quiet())).toBe(1);
      expect(io.stderr).toContain(`no worker configuration at ${path.join(fakeHome, ".globu/worker/worker.yaml")}`);
      expect(process.env.GLOBU_HOME).toBe(path.join(fakeHome, ".globu/worker"));
    } finally {
      process.env.HOME = saved.HOME;
      process.env.USERPROFILE = saved.USERPROFILE;
      process.env.GLOBU_HOME = saved.GLOBU_HOME;
    }
  });

  it("builds its Jira client from the configuration and checks the shards before calling it", async () => {
    const root = prepare();
    write(process.env.GLOBU_HOME as string, "worker.yaml", CONFIG.replace("[backend]", "[ghost]"));
    const io = captureIo(root);
    expect(await workerMain(["once"], io, env(), quiet())).toBe(1);
    expect(io.stderr).toContain('globu-worker: shard "ghost" is not registered');
  });

  it("serves the projects of the home's manifest with a version 2 worker.yaml, without a warning", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    saveManifest({
      ...loadManifest(),
      projects: {
        acme: { shards: ["backend"], jira: "MR", worker: { statuses: { claimed: "Delivery", released: "To Do" } } }
      }
    });
    write(home, "worker.yaml", "version: 2\njira: { site: https://acme.atlassian.net }\n");
    const searched: string[] = [];
    const jira = {
      ...idleJira(),
      search: async (jql: string) => {
        searched.push(jql);
        return [];
      }
    };
    const io = captureIo(root);
    expect(await workerMain(["once", "--dry-run"], io, env(), { ...quiet(), jira })).toBe(0);
    expect(io).toMatchObject({ stdout: "nothing eligible\n", stderr: "" });
    expect(searched).toEqual([
      '((project = "MR" AND statusCategory != Done)) AND labels = "agent-eligible" AND labels != "agent-blocked" AND assignee is EMPTY ORDER BY created ASC'
    ]);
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
    const headless = captureIo(root);
    expect(await workerMain(["why", "MR-1"], headless, env(), { ...quiet(), jira })).toBe(1);
    expect(headless.stderr).toContain('shard "unsynced" needs an editable clone');
    const session = captureIo(root);
    expect(await workerMain(["poll"], session, env(), { ...quiet(), jira })).toBe(0);
    expect(session).toMatchObject({ stdout: "nothing eligible\n", stderr: "" });
    write(home, "worker.yaml", "version: 2\njira: { site: https://acme.atlassian.net }\nprojects: [ghost]\n");
    const bad = captureIo(root);
    expect(await workerMain(["once", "--dry-run"], bad, env(), { ...quiet(), jira })).toBe(1);
    expect(bad.stderr).toContain('serves the project "ghost", which manifest.yaml does not define');
  });

  it("runs one cycle and prints the result as JSON on request", async () => {
    const root = prepare();
    const io = captureIo(root);
    expect(await workerMain(["once", "--dry-run"], io, env(), { ...quiet(), jira: idleJira() })).toBe(0);
    expect(io.stdout).toBe("nothing eligible\n");
    const json = captureIo(root);
    expect(await workerMain(["once", "--json"], json, env(), { ...quiet(), jira: idleJira() })).toBe(0);
    expect(JSON.parse(json.stdout.split("\n").slice(1).join("\n"))).toEqual({ runs: [], plan: [] });
    const repair = captureIo(root);
    const args = ["once", "--repair", "https://github.com/acme/backend/pull/9"];
    expect(await workerMain(args, repair, env(), { ...quiet(), jira: idleJira() })).toBe(1);
    expect(repair.stderr).toContain("set GH_TOKEN to repair pull requests");
    const review = captureIo(root);
    const reviewArgs = ["once", "--review", "https://github.com/acme/backend/pull/9"];
    expect(await workerMain(reviewArgs, review, env(), { ...quiet(), jira: idleJira() })).toBe(1);
    expect(review.stderr).toContain("set GH_TOKEN to act on reviews");
    const url = "https://github.com/acme/backend/pull/9";
    const both = captureIo(root);
    const bothArgs = ["once", "--repair", url, "--review", url];
    expect(await workerMain(bothArgs, both, env(), { ...quiet(), jira: idleJira() })).toBe(1);
    expect(both.stderr).toContain("--repair and --review cannot be used together");
    for (const flag of ["--repair", "--review"]) {
      const dry = captureIo(root);
      expect(await workerMain(["once", "--dry-run", flag, url], dry, env(), { ...quiet(), jira: idleJira() })).toBe(1);
      expect(dry.stderr).toContain("--dry-run cannot be used with --repair or --review, which always act");
    }
  });

  it("serves a session with poll, claim, finish and release", async () => {
    const root = prepare();
    const jira = sessionJira();
    const poll = captureIo(root);
    expect(await workerMain(["poll"], poll, env(), { ...quiet(), jira })).toBe(0);
    expect(poll.stdout).toBe("MR-1\twould claim and run in backend (0 references resolved)\n");
    const pollJson = captureIo(root);
    expect(await workerMain(["poll", "--json"], pollJson, env(), { ...quiet(), jira })).toBe(0);
    expect(JSON.parse(pollJson.stdout.split("\n").slice(1).join("\n")).plan).toHaveLength(1);
    const at = (second: number) => ({ now: () => new Date(`2026-11-07T10:00:0${second}.000Z`) });
    const claim = captureIo(root);
    expect(await workerMain(["claim", "MR-1", "--json"], claim, env(), { ...quiet(), jira, ...at(1) })).toBe(0);
    const result = JSON.parse(claim.stdout.split("\n").slice(1).join("\n"));
    expect(result.record.state).toBe("prepared");
    expect(result.tree).toBe(path.join(result.dir, "tree"));
    const finish = captureIo(root);
    expect(await workerMain(["finish", result.record.id], finish, env(), { ...quiet(), jira })).toBe(0);
    expect(finish.stdout).toBe("MR-1\treleased: the run made no commits\n");

    const runId = (io: { stdout: string }) =>
      io.stdout.split("\t")[1].replace("prepared ", "").trim().split(/[/\\]/).at(-1) as string;
    const second = captureIo(root);
    expect(await workerMain(["claim", "MR-1"], second, env(), { ...quiet(), jira, ...at(2) })).toBe(0);
    const finishJson = captureIo(root);
    expect(await workerMain(["finish", runId(second), "--json"], finishJson, env(), { ...quiet(), jira })).toBe(0);
    expect(JSON.parse(finishJson.stdout.split("\n").slice(1).join("\n")).state).toBe("released");

    const third = captureIo(root);
    expect(await workerMain(["claim", "MR-1"], third, env(), { ...quiet(), jira, ...at(3) })).toBe(0);
    const release = captureIo(root);
    expect(
      await workerMain(["release", runId(third), "--reason", "x", "--json"], release, env(), { ...quiet(), jira })
    ).toBe(0);
    expect(JSON.parse(release.stdout.split("\n").slice(1).join("\n")).reason).toBe("x");

    const fourth = captureIo(root);
    expect(await workerMain(["claim", "MR-1"], fourth, env(), { ...quiet(), jira, ...at(4) })).toBe(0);
    const plain = captureIo(root);
    expect(await workerMain(["release", runId(fourth), "--reason", "y"], plain, env(), { ...quiet(), jira })).toBe(0);
    expect(plain.stdout).toBe("MR-1\treleased: y\n");
    const twice = captureIo(root);
    expect(await workerMain(["release", runId(fourth), "--reason", "y"], twice, env(), { ...quiet(), jira })).toBe(1);
    expect(twice.stderr).toContain("is already released");
    const done = captureIo(root);
    expect(await workerMain(["finish", runId(fourth), "--json"], done, env(), { ...quiet(), jira })).toBe(1);
    expect(done.stderr).toContain("only a prepared run can be finished");
  });

  it("explains, delegates and retries an issue, in the worker's home or the session's", async () => {
    const root = prepare();
    const jira = sessionJira();
    const json = (io: { stdout: string }) => JSON.parse(io.stdout.slice(io.stdout.indexOf("\n{") + 1));
    const explain = captureIo(root);
    expect(await workerMain(["why", "MR-1"], explain, env(), { ...quiet(), jira })).toBe(0);
    expect(explain.stdout).toContain("verdict\tthe next cycle claims it\n");
    const explainJson = captureIo(root);
    expect(await workerMain(["why", "MR-1", "--json"], explainJson, env(), { ...quiet(), jira })).toBe(0);
    expect(json(explainJson).picked).toBe(true);

    const delegated = captureIo(root);
    expect(await workerMain(["delegate", "MR-1", "--repo", "backend"], delegated, env(), { ...quiet(), jira })).toBe(0);
    expect(delegated.stdout).toBe("MR-1\tdelegated to backend, matches jira.jql\n");
    const delegatedJson = captureIo(root);
    const args = ["delegate", "MR-1", "--repo", "backend", "--json"];
    expect(await workerMain(args, delegatedJson, env(), { ...quiet(), jira })).toBe(0);
    expect(json(delegatedJson)).toEqual({ key: "MR-1", shard: "backend", matches: true });

    const retried = captureIo(root);
    expect(await workerMain(["retry", "MR-1"], retried, env(), { ...quiet(), jira, run: healthy })).toBe(0);
    expect(retried.stdout).not.toContain("removed agent-blocked");
    const retriedJson = captureIo(root);
    expect(await workerMain(["retry", "MR-1", "--json"], retriedJson, env(), { ...quiet(), jira, run: healthy })).toBe(
      0
    );
    expect(json(retriedJson).plan).toHaveLength(1);

    const sessionHome = tempDir();
    const elsewhere = { ...env(), GLOBU_HOME: sessionHome };
    const session = captureIo(root);
    expect(await workerMain(["why", "MR-1", "--session"], session, elsewhere, { ...quiet(), jira })).toBe(1);
    expect(session.stderr).toContain(`no worker configuration at ${path.join(sessionHome, "worker.yaml")}`);
    const sessionDelegate = captureIo(root);
    const sessionArgs = ["delegate", "MR-1", "--repo", "backend", "--session"];
    expect(await workerMain(sessionArgs, sessionDelegate, elsewhere, { ...quiet(), jira })).toBe(1);
    expect(sessionDelegate.stderr).toContain(`no worker configuration at ${path.join(sessionHome, "worker.yaml")}`);
  });

  it("files the issues of a plan, in the worker's home or the session's", async () => {
    const root = prepare();
    const plan = {
      project: "MR",
      issueType: "Task",
      issues: [{ summary: "Add it", description: "Add it.", repo: "backend" }]
    };
    const first = write(root, "first.json", JSON.stringify(plan));
    const filed = captureIo(root);
    expect(await workerMain(["file", first], filed, env(), { ...quiet(), jira: idleJira() })).toBe(0);
    expect(filed.stdout).toBe("MR-100\tfiled: Add it\n");
    const second = write(root, "second.json", JSON.stringify(plan));
    const filedJson = captureIo(root);
    expect(await workerMain(["file", second, "--json"], filedJson, env(), { ...quiet(), jira: idleJira() })).toBe(0);
    expect(JSON.parse(filedJson.stdout.slice(filedJson.stdout.indexOf("{"))).issues[0]).toMatchObject({
      key: "MR-100",
      shard: "backend"
    });
    const elsewhere = { ...env(), GLOBU_HOME: tempDir() };
    const session = captureIo(root);
    expect(await workerMain(["file", first, "--session"], session, elsewhere, { ...quiet(), jira: idleJira() })).toBe(
      1
    );
    expect(session.stderr).toContain("no worker configuration at");
  });

  it("logs at the level of the flag, the environment or info, and refuses an unknown one", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    const now = () => new Date("2026-11-13T08:00:00.000Z");
    const file = path.join(home, "logs/worker-2026-11-13.log");
    const read = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
    const quietLevel = { ...env(), GLOBU_LOG_LEVEL: "error" };
    expect(
      await workerMain(["once", "--dry-run"], captureIo(root), quietLevel, { ...quiet(), jira: idleJira(), now })
    ).toBe(0);
    expect(read()).toBe("");
    expect(await workerMain(["once", "--dry-run"], captureIo(root), env(), { ...quiet(), jira: idleJira(), now })).toBe(
      0
    );
    const lines = () =>
      read()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    expect(lines()).toMatchObject([
      { level: "warn", msg: expect.stringContaining("is a version 1 worker.yaml") },
      { level: "info", msg: "cycle", dryRun: true, eligible: [] }
    ]);
    const args = ["--log-level", "warn", "once", "--dry-run"];
    expect(await workerMain(args, captureIo(root), env(), { ...quiet(), jira: idleJira(), now })).toBe(0);
    expect(lines().map((line) => line.level)).toEqual(["warn", "info", "warn"]);
    const bad = captureIo(root);
    expect(await workerMain(["--log-level", "loud", "once"], bad, env(), quiet())).toBe(1);
    expect(bad.stderr).toContain('globu-worker: invalid log level "loud"');
  });

  it("reads secrets.env from the home, lets the environment win and passes only the Claude credential to claude", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    const file = write(
      home,
      "secrets.env",
      "JIRA_EMAIL=file@acme.example\nJIRA_API_TOKEN=file-token\nANTHROPIC_API_KEY=sk-file-key\n"
    );
    fs.chmodSync(file, 0o640);
    const seen: NodeJS.ProcessEnv[] = [];
    const run: Runner = async (command, _args, options = {}) => {
      if (command === "claude") seen.push(options.env as NodeJS.ProcessEnv);
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    const given = {
      GLOBU_HOME: home,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      JIRA_API_TOKEN: "env-token",
      GLOBU_LOCK_PIDS: "4242"
    };
    const io = captureIo(root);
    const args = ["--log-level", "debug", "once", "--issue", "MR-1"];
    expect(await workerMain(args, io, given, { ...quiet(), jira: sessionJira(), run })).toBe(0);
    const modes = process.platform !== "win32";
    const legacy = `globu-worker: ${path.join(home, "worker.yaml")} is a version 1 worker.yaml: `;
    expect(io.stderr.split("\n").map((line) => line.slice(0, legacy.length))).toEqual([
      ...(modes ? [`globu-worker: ${file} is readable by others, run chmod 600 on it`.slice(0, legacy.length)] : []),
      legacy,
      ""
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0].ANTHROPIC_API_KEY).toBe("sk-file-key");
    expect(seen[0].JIRA_API_TOKEN).toBeUndefined();
    expect(seen[0].JIRA_EMAIL).toBeUndefined();
    expect([seen[0].GIT_TERMINAL_PROMPT, seen[0].GCM_INTERACTIVE]).toEqual(["0", "never"]);
    expect(seen[0].GLOBU_LOCK_PIDS).toBe(`4242,${process.pid}`);
    expect(process.env.GIT_TERMINAL_PROMPT).toBe("0");
    const logs = fs
      .readdirSync(path.join(home, "logs"))
      .map((name) => fs.readFileSync(path.join(home, "logs", name), "utf8"));
    expect(logs.join("").includes("readable by others")).toBe(modes);
    expect(logs.join("")).not.toContain("sk-file-key");
  });

  it("takes several --issue keys one after another, past a release and a failure, and exits with the worst", async () => {
    const root = prepare();
    const stored = new Map(
      ["MR-1", "MR-2"].map((key) => [
        key,
        {
          key,
          summary: `Work ${key}`,
          description: "",
          labels: ["repo:backend"],
          status: "To Do",
          statusId: "1",
          assignee: null as string | null,
          comments: [] as JiraIssue["comments"],
          fields: {}
        }
      ])
    );
    const known = (key: string) => {
      const issue = stored.get(key);
      if (issue === undefined) throw new Error(`no ${key}`);
      return issue;
    };
    const jira: JiraClient = {
      ...idleJira(),
      issue: async (key) => structuredClone(known(key)),
      assign: async (key, accountId) => {
        known(key).assignee = accountId;
      },
      transitionTo: async (key, status) => {
        known(key).status = status;
      },
      comment: async (key, body) => {
        known(key).comments.push({ author: "Bot", created: "", body });
      }
    };
    const run: Runner = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });
    const io = captureIo(root);
    const args = ["once", "--issue", "MR-1,MR-9", "--issue", "MR-2,MR-1", "--json"];
    expect(await workerMain(args, io, env(), { ...quiet(), jira, run })).toBe(1);
    expect(io.stdout.match(/^MR-\d\t\w+/gm)).toEqual([
      "MR-1\tclaimed",
      "MR-1\treleased",
      "MR-2\tclaimed",
      "MR-2\treleased"
    ]);
    expect(io.stderr).toContain("globu-worker: MR-9: no MR-9");
    const json = JSON.parse(io.stdout.slice(io.stdout.indexOf("{\n")));
    const runs: { key: string; endedAt: string; startedAt: string }[] = json.runs;
    expect(runs.map((record) => record.key)).toEqual(["MR-1", "MR-2"]);
    expect(runs[0].endedAt <= runs[1].startedAt).toBe(true);
    expect(json.plan.map((entry: { key: string }) => entry.key)).toEqual(["MR-1", "MR-2"]);

    const empty = captureIo(root);
    expect(await workerMain(["once", "--issue", " ,"], empty, env(), { ...quiet(), jira, run })).toBe(1);
    expect(empty.stderr).toContain('no issue key in " ,"');

    const both = captureIo(root);
    const repair = ["once", "--issue", "MR-1,MR-2", "--repair", "https://github.com/acme/backend/pull/9"];
    expect(await workerMain(repair, both, env(), { ...quiet(), jira, run })).toBe(1);
    expect(both.stderr).toContain("option '--repair <url>' cannot be used with option '--issue <keys>'");
    const reviewed = captureIo(root);
    const review = ["once", "--issue", "MR-1", "--review", "https://github.com/acme/backend/pull/9"];
    expect(await workerMain(review, reviewed, env(), { ...quiet(), jira, run })).toBe(1);
    expect(reviewed.stderr).toContain("option '--review <url>' cannot be used with option '--issue <keys>'");
  });

  it("checks the configuration and every access, and exits 1 when one fails", async () => {
    const missing = captureIo(tempDir());
    expect(await workerMain(["check"], missing, env(), quiet())).toBe(1);
    expect(missing.stdout).toMatch(/^FAIL {2}configuration: no worker configuration at .*worker\.yaml\n$/);

    const root = prepare();
    const ok = captureIo(root);
    expect(await workerMain(["check"], ok, withGithub(), { ...quiet(), jira: idleJira(), run: healthy })).toBe(0);
    expect(ok.stdout.split("\n").map((line) => line.split(":")[0])).toEqual([
      "ok    configuration",
      "ok    shards",
      "ok    setup",
      "ok    git",
      "ok    jira",
      "ok    github",
      "ok    profiles",
      "ok    claude",
      ""
    ]);

    const frames: string[] = [];
    let ticks = 0;
    const terminal = {
      ...quiet(),
      jira: idleJira(),
      run: healthy,
      screen: { write: (text: string) => frames.push(text), columns: 200 },
      every: (tick: () => void) => {
        ticks += 1;
        tick();
        return () => {};
      }
    };
    expect(await workerMain(["check"], captureIo(root), withGithub(), terminal)).toBe(0);
    expect(ticks).toBe(1);
    const shown = plain(frames.join(""));
    expect(shown).toContain("✔ configuration: ");
    expect(shown).toContain("✔ github: as octocat");

    const noGithub = captureIo(root);
    expect(await workerMain(["check"], noGithub, env(), { ...quiet(), jira: idleJira(), run: healthy })).toBe(1);
    expect(noGithub.stdout).toContain("FAIL  github: set GH_TOKEN");
  });

  it("runs the smoke test after the checks pass and skips it when one fails", async () => {
    const root = prepare();
    const smoke = captureIo(root);
    const options = { ...quiet(), jira: idleJira(), run: healthy };
    expect(await workerMain(["check", "--smoke"], smoke, withGithub(), options)).toBe(0);
    expect(smoke.stdout).toMatch(/\nok {4}smoke backend: 0 setup commands, a commit as .* opened as a draft/);

    const frames: string[] = [];
    const screen = { write: (text: string) => frames.push(text), columns: 300 };
    expect(await workerMain(["check", "--smoke"], captureIo(root), withGithub(), { ...options, screen })).toBe(0);
    expect(plain(frames.join(""))).toContain("✔ smoke backend: 0 setup commands");

    const brokenCommit: Runner = async (command, args, opts) =>
      command === "git" && args[0] === "commit"
        ? { code: 1, stdout: "", stderr: "hook failed", timedOut: false }
        : await healthy(command, args, opts);
    const failing = captureIo(root);
    expect(await workerMain(["check", "--smoke"], failing, withGithub(), { ...options, run: brokenCommit })).toBe(1);
    expect(failing.stdout).toContain("FAIL  smoke backend: git commit failed:\nhook failed");

    const skipped = captureIo(root);
    expect(await workerMain(["check", "--smoke"], skipped, env(), options)).toBe(1);
    expect(skipped.stdout).toContain("smoke test skipped, fix the failing checks first");
    expect(skipped.stdout).not.toContain("smoke backend");
  });

  it("does not start the loop when a check fails", async () => {
    const root = prepare();
    const io = captureIo(root);
    expect(await workerMain(["run"], io, env(), { ...quiet(), jira: idleJira(), run: healthy })).toBe(1);
    expect(io.stdout).toContain("FAIL  github: set GH_TOKEN");
    expect(io.stdout).not.toContain("nothing eligible");
  });

  it("clones missing shards from shards.repos and hands the git token from secrets.env to Globu", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    const frontend = initRepo(path.join(root, "remotes/frontend"), { "README.md": "frontend\n" });
    const config = CONFIG.replace("[backend]", `[backend, frontend]\n  repos:\n    frontend: file://${frontend}`);
    write(home, "worker.yaml", config);
    write(home, "secrets.env", "GLOBU_GIT_TOKEN=git-file-token\nGLOBU_GIT_USER=oauth2\n");
    fs.chmodSync(path.join(home, "secrets.env"), 0o600);
    try {
      const io = captureIo(root);
      expect(await workerMain(["once", "--dry-run"], io, env(), { ...quiet(), jira: idleJira() })).toBe(0);
      expect(io.stdout.split("\n")[0]).toBe(
        `registered frontend from file://${frontend} in ${path.join(home, "work/frontend")}`
      );
      expect(process.env.GLOBU_GIT_TOKEN).toBe("git-file-token");
      expect(process.env.GLOBU_GIT_USER).toBe("oauth2");
    } finally {
      delete process.env.GLOBU_GIT_TOKEN;
      delete process.env.GLOBU_GIT_USER;
    }
  });

  it("starts in pick mode on a terminal and in auto mode otherwise, after the checks", async () => {
    const bad = captureIo(tempDir());
    expect(await workerMain(["start", "--mode", "fast"], bad, env(), quiet())).toBe(1);
    expect(bad.stderr).toContain('globu-worker: invalid mode "fast", use pick or auto');
    const noTerminal = captureIo(tempDir());
    expect(await workerMain(["start", "--mode", "pick"], noTerminal, env(), quiet())).toBe(1);
    expect(noTerminal.stderr).toContain("pick mode needs a terminal, use --mode auto");

    const root = prepare();
    const failing = captureIo(root);
    expect(await workerMain(["start"], failing, env(), { ...quiet(), jira: idleJira(), run: healthy })).toBe(1);
    expect(failing.stdout).toContain("FAIL  github: set GH_TOKEN");

    const frames: string[] = [];
    const interactive = {
      ...quiet(),
      jira: idleJira(),
      run: healthy,
      screen: { write: (text: string) => frames.push(text) },
      readKey: async () => "quit" as const
    };
    expect(await workerMain([], captureIo(root), withGithub(), interactive)).toBe(0);
    expect(plain(frames.join(""))).toContain("✔ claude: m (the default, set claude.model to choose) answers");
    expect(plain(frames.at(-2) as string)).toContain("globu-worker in pick mode");

    const signals = new EventEmitter();
    const auto = captureIo(root);
    const jira = idleJira(() => signals.emit("SIGTERM"));
    expect(await workerMain(["start"], auto, withGithub(), { jira, signals, run: healthy, now: () => AT })).toBe(0);
    expect(auto.stdout.trim().split("\n").slice(-2)).toEqual([
      `${STAMP} stopping after the current cycle`,
      `${STAMP} nothing eligible`
    ]);
  });

  it("says which issues the next cycle takes in a dry run", async () => {
    const root = prepare();
    const io = captureIo(root);
    expect(await workerMain(["once", "--dry-run"], io, env(), { ...quiet(), jira: sessionJira() })).toBe(0);
    expect(io.stdout.trim().split("\n").at(-1)).toBe("next cycle takes MR-1 (limits.concurrent 1, limits.perShard 1)");
  });

  it("refuses to cycle on a home another globu-worker cycles on, and lets a dry run through", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    const lock = path.join(home, "worker.lock");
    const holder = { pid: process.pid, host: os.hostname(), holder: "globu-worker start --mode pick" };
    fs.writeFileSync(lock, JSON.stringify(holder));
    const refused = captureIo(root);
    expect(await workerMain(["once"], refused, env(), { ...quiet(), jira: idleJira() })).toBe(1);
    expect(refused.stderr).toContain(
      `globu-worker: another globu-worker cycles on ${home}: worker (held by globu-worker start --mode pick, pid ${process.pid}`
    );
    expect(await workerMain(["once", "--dry-run"], captureIo(root), env(), { ...quiet(), jira: idleJira() })).toBe(0);
    fs.rmSync(lock);
    expect(await workerMain(["once"], captureIo(root), env(), { ...quiet(), jira: idleJira() })).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("keeps the machine awake while a command cycles, unless keepAwake is off", async () => {
    const root = prepare();
    const home = process.env.GLOBU_HOME as string;
    const calls: string[] = [];
    const awake = (platform: NodeJS.Platform, onProblem: (problem: string) => void) => {
      calls.push(`awake on ${platform}`);
      onProblem("caffeinate could not start: ENOENT");
      return () => void calls.push("released");
    };
    const io = captureIo(root);
    const overrides = { ...quiet(), jira: idleJira(() => calls.push("cycle")), awake };
    expect(await workerMain(["once"], io, env(), { ...overrides, platform: "win32" })).toBe(0);
    expect(calls).toEqual(["awake on win32", "cycle", "released"]);
    expect(io.stderr).toContain("globu-worker: cannot keep the machine awake, caffeinate could not start: ENOENT");

    expect(await workerMain(["once", "--dry-run"], captureIo(root), env(), overrides)).toBe(0);
    write(home, "worker.yaml", `${CONFIG}keepAwake: false\n`);
    expect(await workerMain(["once"], captureIo(root), env(), overrides)).toBe(0);
    expect(calls).toEqual(["awake on win32", "cycle", "released", "cycle", "cycle"]);

    write(home, "worker.yaml", CONFIG);
    expect(await workerMain(["once"], captureIo(root), env(), overrides)).toBe(0);
    expect(calls.slice(5)).toEqual([`awake on ${process.platform}`, "cycle", "released"]);
  });

  it("exits 69 when run or start --mode auto stops for a problem of the machine", async () => {
    const root = prepare();
    const claudeless: Runner = async (command, args, options) =>
      command === "claude" && args.includes("--permission-mode")
        ? { code: null as unknown as number, stdout: "", stderr: "", timedOut: false, startError: "ENOENT" }
        : await healthy(command, args, options);
    for (const argv of [["run"], ["start", "--mode", "auto"]]) {
      const io = captureIo(root);
      const overrides = { ...quiet(), jira: sessionJira(), run: claudeless };
      expect(await workerMain(argv, io, withGithub(), { ...overrides, now: () => AT })).toBe(69);
      expect(io.stderr).toContain(
        `${STAMP} globu-worker: stopping, the machine needs fixing first: could not start claude`
      );
      expect(io.stdout).toContain(`${STAMP} MR-1\tclaimed\n`);
    }
  });

  it("holds a resource for the length of a command without a worker configuration", async () => {
    const io = captureIo(tempDir());
    const command = ["--", process.execPath, "-e", "process.exit(4)"];
    expect(await workerMain(["hold", "gpu", ...command], io, process.env, quiet())).toBe(4);
    const windows = { ...quiet(), platform: "win32" as const, now: () => new Date() };
    expect(await workerMain(["hold", "gpu", "--wait", "5s", ...command], io, process.env, windows)).toBe(4);
    expect(io.stderr).toBe("");
    expect(fs.readdirSync(process.env.GLOBU_LOCK_DIR as string)).toEqual([]);
    const bad = captureIo(tempDir());
    expect(await workerMain(["hold", "../gpu", ...command], bad, process.env, quiet())).toBe(1);
    expect(bad.stderr).toContain('globu-worker: invalid resource "../gpu"');
    expect(await workerMain(["hold", "gpu"], captureIo(tempDir()), process.env, quiet())).toBe(1);
  });

  it("writes a diagnostics archive to the given path or a timestamped one in the current directory", async () => {
    const home = process.env.GLOBU_HOME as string;
    write(home, "secrets.env", "GH_TOKEN=ghp_from_file\n");
    write(
      home,
      "logs/worker-2026-11-13.log",
      'ghp_from_file\n{"msg":"resumed after a gap","from":"2026-11-13T01:00:00.000Z","to":"2026-11-13T07:30:00.000Z"}\n'
    );
    const run: Runner = async (command, args, options) =>
      command === "tar"
        ? spawnRunner(command, args, options)
        : { code: 0, stdout: "x 1\n", stderr: "", timedOut: false };
    const cwd = tempDir();
    const named = captureIo(cwd);
    const now = () => new Date("2026-11-13T10:42:07.000Z");
    expect(await workerMain(["diagnostics"], named, env(), { ...quiet(), run, now })).toBe(0);
    const archive = path.join(cwd, "globu-worker-diagnostics-20261113T104207Z.tar.gz");
    expect(named.stdout).toBe(
      [
        `wrote ${archive} with 3 files: logs/worker-2026-11-13.log, environment.txt, summary.txt`,
        "gap\tthe worker paused 2026-11-13 01:00 UTC to 2026-11-13 07:30 UTC (6 h 30 min), the machine was asleep or the worker was suspended",
        ""
      ].join("\n")
    );
    expect(fs.existsSync(archive)).toBe(true);
    const given = captureIo(cwd);
    expect(await workerMain(["diagnostics", "--out", "d.tgz"], given, env(), { ...quiet(), run })).toBe(0);
    expect(given.stdout).toContain(`wrote ${path.join(cwd, "d.tgz")} with 3 files`);
    const real = captureIo(cwd);
    expect(await workerMain(["diagnostics"], real, env(), quiet())).toBe(0);
    expect(real.stdout).toMatch(/^wrote .*globu-worker-diagnostics-\d{8}T\d{6}Z\.tar\.gz with 3 files/);
  });

  it("prints the events of the log without a worker.yaml or secrets, and follows until a signal or an outcome", async () => {
    const cwd = tempDir();
    const home = process.env.GLOBU_HOME as string;
    const bare = { GLOBU_HOME: home };
    const line = (seq: number, type: string, key: string, more: object = {}) =>
      `${JSON.stringify({ time: STAMP, level: "info", msg: type, seq, type, key, ...more })}\n`;
    const log = path.join(home, "logs/worker-2026-11-15.log");
    write(home, "logs/worker-2026-11-14.log", line(1, "claimed", "MR-6"));
    write(home, "logs/worker-2026-11-15.log", line(2, "claimed", "MR-7") + line(3, "claimed", "MR-8"));
    const now = () => AT;

    const today = captureIo(cwd);
    expect(await workerMain(["events"], today, bare, { ...quiet(), now })).toBe(0);
    expect(today.stdout).toBe(`2 ${STAMP} MR-7 claimed\n3 ${STAMP} MR-8 claimed\n`);
    const since = captureIo(cwd);
    expect(await workerMain(["events", "--since", "0", "--issue", "MR-6", "--json"], since, bare, quiet())).toBe(0);
    expect(JSON.parse(since.stdout)).toEqual({ time: STAMP, seq: 1, type: "claimed", key: "MR-6" });

    const real = captureIo(cwd);
    expect(await workerMain(["events"], real, bare, quiet())).toBe(0);
    expect(real.stdout).toBe("");

    const followed = captureIo(cwd);
    const wait = async () => fs.appendFileSync(log, line(4, "released", "MR-7", { reason: "no commits" }));
    const follow = ["events", "--follow", "--issue", "MR-7"];
    expect(await workerMain(follow, followed, bare, { ...quiet(), now, wait })).toBe(10);
    expect(followed.stdout).toBe(`2 ${STAMP} MR-7 claimed\n4 ${STAMP} MR-7 released reason="no commits"\n`);
    const chosen = captureIo(cwd);
    const until = ["events", "--follow", "--issue", "MR-7", "--until", "claimed"];
    expect(await workerMain(until, chosen, bare, { ...quiet(), now })).toBe(0);
    expect(chosen.stdout).toBe(`2 ${STAMP} MR-7 claimed\n`);
    const set = captureIo(cwd);
    const both = ["events", "--follow", "--since", "1", "--issue", "MR-7, MR-8,MR-7"];
    expect(await workerMain(both, set, bare, { ...quiet(), now })).toBe(10);
    expect(set.stdout).toBe(
      [
        `2 ${STAMP} MR-7 claimed`,
        `3 ${STAMP} MR-8 claimed`,
        `4 ${STAMP} MR-7 released reason="no commits"`,
        "MR-7 released: no commits",
        "MR-8 running",
        ""
      ].join("\n")
    );

    const signals = new EventEmitter();
    const stopped = captureIo(cwd);
    const started = Date.now();
    const pending = workerMain(["events", "--follow", "--since", "4"], stopped, bare, { signals, now });
    setTimeout(() => signals.emit("SIGTERM"), 50);
    expect(await pending).toBe(0);
    expect(Date.now() - started).toBeLessThan(900);
    expect(stopped.stdout).toBe("");
    const early = new EventEmitter();
    const idle = workerMain(["events", "--follow", "--since", "4"], captureIo(cwd), bare, {
      signals: early,
      now,
      wait: () => new Promise((resolve) => setTimeout(resolve, 5))
    });
    early.emit("SIGINT");
    expect(await idle).toBe(0);

    const refused = captureIo(cwd);
    expect(await workerMain(["events", "--until", "done"], refused, bare, quiet())).toBe(1);
    expect(refused.stderr).toContain('unknown event type "done"');
    expect(await workerMain(["events", "--since", "x"], refused, bare, quiet())).toBe(1);
    expect(refused.stderr).toContain('invalid sequence number "x"');
    expect(await workerMain(["events", "--issue", " ,"], refused, bare, quiet())).toBe(1);
    expect(refused.stderr).toContain('no issue key in " ,"');
  });

  it("loops until a signal arrives, during a cycle or during the pause", async () => {
    const root = prepare();
    const signals = new EventEmitter();
    const during = captureIo(root);
    const jira = idleJira(() => signals.emit("SIGINT"));
    expect(await workerMain(["run"], during, withGithub(), { jira, signals, run: healthy, now: () => AT })).toBe(0);
    expect(during.stdout.split("\n").slice(7).join("\n")).toBe(
      `${STAMP} stopping after the current cycle\n${STAMP} nothing eligible\n`
    );

    const later = new EventEmitter();
    const paused = captureIo(root);
    const started = Date.now();
    const overrides = { jira: idleJira(), signals: later, run: healthy, now: () => AT };
    const pending = workerMain(["run"], paused, withGithub(), overrides);
    setTimeout(() => later.emit("SIGTERM"), 50);
    expect(await pending).toBe(0);
    expect(Date.now() - started).toBeLessThan(900);
    expect(paused.stdout.split("\n").slice(7).join("\n")).toBe(
      `${STAMP} nothing eligible\n${STAMP} stopping after the current cycle\n`
    );
  });

  it.each([["run"], ["start", "--mode", "auto"]])(
    "keeps polling with %s after a cycle that runs and after one that claims nothing",
    async (...argv) => {
      const root = prepare();
      const signals = new EventEmitter();
      let cycles = 0;
      const jira: JiraClient = {
        ...sessionJira(),
        search: async (_jql, max) => {
          if (max === 1) return [];
          cycles += 1;
          if (cycles === 3) signals.emit("SIGTERM");
          return cycles === 1 ? [{ key: "MR-1", labels: [] }] : [];
        }
      };
      expect(await workerMain(argv, captureIo(root), withGithub(), { jira, signals, run: healthy })).toBe(0);
      expect(cycles).toBe(3);
    }
  );

  it("pauses on a timer that holds the process and ends it when a signal stops the loop", async () => {
    const root = prepare();
    const signals = new EventEmitter();
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const clearTimer = vi.spyOn(globalThis, "clearTimeout");
    const pending = workerMain(["run"], captureIo(root), withGithub(), { jira: idleJira(), signals, run: healthy });
    const pause = await vi.waitFor(() => {
      const found = setTimer.mock.calls.findIndex((call) => call[1] === 1000);
      expect(found).toBeGreaterThanOrEqual(0);
      return setTimer.mock.results[found].value as NodeJS.Timeout;
    });
    expect(pause.hasRef()).toBe(true);
    signals.emit("SIGTERM");
    expect(await pending).toBe(0);
    expect(clearTimer).toHaveBeenCalledWith(pause);
    setTimer.mockRestore();
    clearTimer.mockRestore();
  });
});
