import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadManifest, register, saveManifest } from "../../globu-core/src/index.js";
import { captureIo, type GitServer, git, initRepo, serveGit, tempDir, write } from "../../testing/index.js";
import { workerMain } from "./cli.js";
import { type Runner, spawnRunner } from "./exec.js";
import type { JiraClient, JiraIssue } from "./jira.js";

const TOKEN = "ghp_leakcheck0123456789";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const HEADER = `Basic ${BASIC}`;
const REFUSED = `Basic ${Buffer.from("x-access-token:other").toString("base64")}`;
const INIT = JSON.stringify({ type: "system", subtype: "init", model: "m", skills: ["globu:issue-deliver"] });
const RESULT = JSON.stringify({ type: "result", is_error: false, result: "OK", total_cost_usd: 0.08 });

let server: GitServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...extra,
    GLOBU_HOME: process.env.GLOBU_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    PATH: process.env.PATH,
    JIRA_EMAIL: "bot@acme.example",
    JIRA_API_TOKEN: "jira-secret",
    GH_TOKEN: TOKEN,
    GLOBU_GIT_TOKEN: TOKEN
  };
}

async function serveBackend(authorization: string): Promise<string> {
  const root = tempDir();
  const source = initRepo(path.join(root, "source"), { "README.md": "backend\n" });
  git(root, "clone", "-q", "--bare", source, path.join(root, "served", "backend.git"));
  server = await serveGit(path.join(root, "served"), authorization);
  return server.url("backend.git");
}

function config(repos = ""): void {
  write(
    process.env.GLOBU_HOME as string,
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
${repos}`
  );
}

function registerServed(url: string): void {
  const home = process.env.GLOBU_HOME as string;
  const local = initRepo(path.join(tempDir(), "backend"), { "README.md": "backend\n" });
  const clone = path.join(home, "work/backend");
  register({ locator: `file://${local}`, cwd: home, dest: clone });
  git(clone, "remote", "set-url", "origin", url);
  const manifest = loadManifest();
  saveManifest({
    ...manifest,
    shards: manifest.shards.map((shard) => ({ ...shard, source: { type: "git", repo: url } }))
  });
  config();
}

function recordingJira(): JiraClient & { comments: string[] } {
  const stored: JiraIssue = {
    key: "MR-1",
    summary: "Add the thing",
    description: "",
    labels: ["agent-eligible", "repo:backend"],
    status: "Ready for delivery",
    statusId: "1",
    assignee: null,
    comments: [],
    fields: {}
  };
  const comments: string[] = [];
  return {
    comments,
    myself: async () => ({ accountId: "bot", displayName: "Bot" }),
    search: async () => [{ key: "MR-1", labels: stored.labels }],
    issue: async () => structuredClone(stored),
    assign: async (_key, accountId) => {
      stored.assignee = accountId;
    },
    transitionTo: async (_key, status) => {
      stored.status = status;
    },
    comment: async (_key, body) => {
      comments.push(body);
      stored.comments.push({ author: "Bot", created: new Date().toISOString(), body });
    },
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

const committing: Runner = async (command, args, options = {}) => {
  if (command === "git" || command === "tar") return spawnRunner(command, args, options);
  if (command === "claude" && options.stdoutFile !== undefined && !args[1].startsWith("You check")) {
    write(options.cwd as string, "src/new.ts", "export {};\n");
    git(options.cwd as string, "add", "-A");
    git(options.cwd as string, "commit", "-q", "-m", "MR-1 change");
    fs.appendFileSync(options.stdoutFile as string, `${INIT}\n${RESULT}\n`);
  }
  return { code: 0, stdout: command === "gh" ? "octocat\n" : "", stderr: "", timedOut: false };
};

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).map((name) => path.join(dir, name));
}

function texts(dir: string): string[] {
  return filesUnder(dir)
    .filter((file) => fs.statSync(file).isFile())
    .map((file) => fs.readFileSync(file, "utf8"));
}

async function diagnostics(): Promise<string[]> {
  const cwd = tempDir();
  const io = captureIo(cwd);
  const signals = new EventEmitter();
  expect(await workerMain(["diagnostics", "--out", "d.tgz"], io, env(), { signals, run: committing })).toBe(0);
  const unpacked = tempDir();
  execFileSync("tar", ["-xzf", "d.tgz", "-C", unpacked], { cwd });
  return [io.stdout, io.stderr, ...texts(unpacked)];
}

function leaks(outputs: string[]): string[] {
  return outputs.flatMap((text) => [TOKEN, BASIC].filter((secret) => text.includes(secret)));
}

async function released(jira: ReturnType<typeof recordingJira>) {
  const home = process.env.GLOBU_HOME as string;
  const io = captureIo(tempDir());
  const signals = new EventEmitter();
  await workerMain(["once", "--issue", "MR-1"], io, env(), { signals, jira, run: committing });
  const runs = path.join(home, "runs");
  const record = filesUnder(runs).find((file) => path.basename(file) === "run.json") as string;
  const logs = texts(path.join(home, "logs")).join("");
  return { io, run: fs.readFileSync(record, "utf8"), logs };
}

describe("a failed git command that carried the worker's GitHub token", () => {
  it("keeps the token out of the release comment, stdout, run.json, the events and the diagnostics when a push fails", async () => {
    registerServed(await serveBackend(HEADER));
    const jira = recordingJira();
    const { io, run, logs } = await released(jira);
    expect(JSON.parse(run)).toMatchObject({ state: "released" });
    expect(JSON.parse(run).reason).toMatch(/^worker error: git push --quiet -u origin agent\/MR-1-\S+ failed: /);
    expect(jira.comments.at(-1)).toContain("Released by the Globu worker: worker error: git push");
    expect(io.stdout).toContain("released");
    expect(logs).toContain('"type":"released"');
    expect(server?.requests().some((line) => line.endsWith(HEADER))).toBe(true);
    expect(leaks([io.stdout, io.stderr, run, logs, ...jira.comments, ...(await diagnostics())])).toEqual([]);
  });

  it("keeps the token out of the same outputs when a fetch fails", async () => {
    registerServed(await serveBackend(REFUSED));
    const jira = recordingJira();
    const { io, run, logs } = await released(jira);
    expect(JSON.parse(run).reason).toMatch(/^worker error: git fetch --quiet failed: /);
    expect(jira.comments.at(-1)).toContain("Released by the Globu worker: worker error: git fetch");
    expect(logs).toContain('"type":"released"');
    expect(server?.requests().some((line) => line.endsWith(HEADER))).toBe(true);
    expect(leaks([io.stdout, io.stderr, run, logs, ...jira.comments, ...(await diagnostics())])).toEqual([]);
  });

  it("redacts the basic auth form of the git token for GLOBU_GIT_USER in a release reason", async () => {
    const user = Buffer.from(`oauth2:${TOKEN}`).toString("base64");
    registerServed(await serveBackend(`Basic ${user}`));
    const jira = recordingJira();
    const failing: Runner = async (command, args, options = {}) => {
      if (command === "git") return spawnRunner(command, args, options);
      if (command === "claude" && options.stdoutFile !== undefined) {
        fs.appendFileSync(options.stdoutFile, `${INIT}\n`);
        return { code: 1, stdout: "", stderr: `sent ${user}`, timedOut: false };
      }
      return { code: 0, stdout: command === "gh" ? "octocat\n" : "", stderr: "", timedOut: false };
    };
    const io = captureIo(tempDir());
    const signals = new EventEmitter();
    const extra = { GLOBU_GIT_USER: "oauth2" };
    await workerMain(["once", "--issue", "MR-1"], io, env(extra), { signals, jira, run: failing });
    const record = filesUnder(path.join(process.env.GLOBU_HOME as string, "runs")).find(
      (file) => path.basename(file) === "run.json"
    ) as string;
    const reason = JSON.parse(fs.readFileSync(record, "utf8")).reason;
    expect(reason).toBe("the run made no commits, claude exited with 1: sent [redacted]");
    expect(server?.requests().some((line) => line.endsWith(`Basic ${user}`))).toBe(true);
    expect([io.stdout, ...jira.comments].filter((text) => text.includes(user))).toEqual([]);
  });

  it("keeps the token out of stderr, the log and the diagnostics when the clone of a shard fails", async () => {
    const url = await serveBackend(REFUSED);
    config(`  repos:\n    backend: ${url}\n`);
    const io = captureIo(tempDir());
    const jira = recordingJira();
    const signals = new EventEmitter();
    expect(await workerMain(["once", "--issue", "MR-1"], io, env(), { signals, jira, run: committing })).toBe(1);
    expect(io.stderr).toContain(`could not clone ${url} for shard backend: git clone`);
    expect(server?.requests().some((line) => line.endsWith(HEADER))).toBe(true);
    const logs = texts(path.join(process.env.GLOBU_HOME as string, "logs")).join("");
    expect(leaks([io.stdout, io.stderr, logs, ...jira.comments, ...(await diagnostics())])).toEqual([]);
  });
});
