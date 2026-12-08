import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadManifest, register, saveManifest } from "../../globu-core/src/index.js";
import { baseIndex, captureIo, initRepo, tempDir, write } from "../../testing/index.js";
import { loadWorkerConfig, type WorkerConfig } from "./config.js";
import type { JiraClient, JiraIssue, NewIssue } from "./jira.js";
import { fileIssues } from "./plan.js";
import type { WorkerDeps } from "./worker.js";

function setup(): { root: string; config: WorkerConfig } {
  const root = tempDir();
  const home = process.env.GLOBU_HOME as string;
  for (const id of ["backend", "frontend"]) {
    const remote = initRepo(path.join(root, `remotes/${id}`), { "docs/index.md": baseIndex(id) });
    register({ locator: `file://${remote}`, cwd: root, dest: path.join(home, `work/${id}`) });
  }
  saveManifest({
    ...loadManifest(),
    projects: {
      mercastra: {
        shards: ["backend", "frontend"],
        jira: "MR",
        worker: { statuses: { claimed: "Delivery", released: "To Do" } }
      },
      sandbox: {
        shards: ["frontend"],
        jira: "SB",
        worker: { statuses: { claimed: "Doing", released: "Open" }, followUps: { issueType: "Story" } }
      }
    }
  });
  const file = write(root, "worker.yaml", "version: 2\njira: { site: https://acme.atlassian.net }\n");
  return { root, config: loadWorkerConfig(file) };
}

type FakeJira = JiraClient & { store: Map<string, JiraIssue>; created: NewIssue[]; links: string[]; edits: string[] };

function fakeJira(): FakeJira {
  const store = new Map<string, JiraIssue>();
  const created: NewIssue[] = [];
  const links: string[] = [];
  const edits: string[] = [];
  const get = (key: string) => store.get(key) as JiraIssue;
  return {
    store,
    created,
    links,
    edits,
    myself: async () => ({ accountId: "bot", displayName: "Bot" }),
    search: async () => [],
    issue: async (key) => structuredClone(get(key)),
    assign: async () => {},
    transitionTo: async () => {},
    comment: async () => {},
    addLabel: async () => {},
    removeLabel: async () => {},
    setField: async (key, field, value) => {
      edits.push(`${key} ${field}=${value}`);
    },
    remoteLink: async () => {},
    async createIssue(issue) {
      created.push(issue);
      const key = `${issue.project}-${100 + created.length}`;
      store.set(key, {
        key,
        summary: issue.summary,
        description: issue.description,
        labels: issue.labels,
        status: "To Do",
        statusId: "1",
        assignee: null,
        comments: [],
        fields: { issuelinks: [] }
      });
      return key;
    },
    async linkIssues(type, inward, outward) {
      links.push(`${inward} ${type} ${outward}`);
      const status = { name: "To Do", statusCategory: { key: "new" } };
      (get(outward).fields.issuelinks as object[]).push({
        type: { name: type, inward: "is blocked by", outward: "blocks" },
        inwardIssue: { key: inward, fields: { summary: get(inward).summary, status } }
      });
    },
    issueTypes: async () => [],
    linkTypes: async () => [],
    permissions: async () => ({})
  };
}

function deps(root: string, config: WorkerConfig, jira: JiraClient) {
  const io = captureIo(root);
  const worker: WorkerDeps = {
    config,
    secrets: { jiraEmail: "bot@acme.example", jiraToken: "t", githubToken: "gh-token" },
    home: process.env.GLOBU_HOME as string,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR as string,
    jira,
    run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    io,
    now: () => new Date("2026-12-07T09:00:00.000Z"),
    wait: async () => {},
    env: { PATH: process.env.PATH }
  };
  return { worker, io };
}

const THREE = {
  project: "MR",
  issueType: "Task",
  issues: [
    { summary: "Add the endpoint", description: "Add it.", repo: "backend" },
    { summary: "Call the endpoint", description: "Call it.", repo: "frontend", labels: ["ux"], blockedBy: [1] },
    { summary: "Document the endpoint", description: "Write it.", repo: "backend", blockedBy: [2] }
  ]
};

function planFile(root: string, plan: object): string {
  return write(root, "plan.json", JSON.stringify(plan));
}

describe("fileIssues", () => {
  it("files a plan in order with markers and a blocking chain, then files nothing twice", async () => {
    const { root, config } = setup();
    const jira = fakeJira();
    const { worker, io } = deps(root, config, jira);
    const file = planFile(root, THREE);
    const result = await fileIssues(worker, file);
    expect(result.issues.map(({ key, shard, blockedBy, problems }) => ({ key, shard, blockedBy, problems }))).toEqual([
      { key: "MR-101", shard: "backend", blockedBy: [], problems: [] },
      { key: "MR-102", shard: "frontend", blockedBy: ["MR-101"], problems: [] },
      { key: "MR-103", shard: "backend", blockedBy: ["MR-102"], problems: [] }
    ]);
    expect(jira.created.map((issue) => [issue.issueType, issue.description, issue.labels])).toEqual([
      ["Task", "Add it.", ["repo:backend"]],
      ["Task", "Call it.", ["ux", "repo:frontend"]],
      ["Task", "Write it.", ["repo:backend"]]
    ]);
    expect(jira.links).toEqual(["MR-101 Blocks MR-102", "MR-102 Blocks MR-103"]);
    expect(io.stdout).toBe(
      [
        "MR-101\tfiled: Add the endpoint",
        "MR-102\tfiled: Call the endpoint",
        "MR-103\tfiled: Document the endpoint",
        "MR-102\tblocked by MR-101",
        "MR-103\tblocked by MR-102",
        ""
      ].join("\n")
    );
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.issues.map((entry: { key: string; linked: number[] }) => [entry.key, entry.linked])).toEqual([
      ["MR-101", []],
      ["MR-102", [1]],
      ["MR-103", [2]]
    ]);

    const again = deps(root, config, jira);
    await fileIssues(again.worker, file);
    expect(jira.created).toHaveLength(3);
    expect(jira.links).toHaveLength(2);
    expect(again.io.stdout).toContain("MR-101\tfiled before: Add the endpoint\n");
  });

  it("takes the issue type from followUps and needs no marker in a project with one shard", async () => {
    const { root, config } = setup();
    const jira = fakeJira();
    const { worker } = deps(root, config, jira);
    const plan = { project: "SB", issues: [{ summary: "One", description: "Do one." }] };
    const result = await fileIssues(worker, planFile(root, plan));
    expect(result).toEqual({
      project: "SB",
      issues: [{ position: 1, key: "SB-101", summary: "One", shard: "frontend", blockedBy: [], problems: [] }]
    });
    expect(jira.created[0]).toMatchObject({ issueType: "Story", labels: [] });
  });

  it("sets a field marker and reports a marker, a link or a chain Jira does not show", async () => {
    const { root, config } = setup();
    config.jira.repository = { field: "customfield_10042" };
    const jira = fakeJira();
    const setField = jira.setField;
    jira.setField = async (key, field, value) => {
      if (key === "MR-102") throw new Error("not on the screen");
      await setField(key, field, value);
    };
    const linkIssues = jira.linkIssues;
    jira.linkIssues = async (type, inward, outward) => {
      if (outward === "MR-103") throw new Error("no permission");
      await linkIssues(type, inward, outward);
    };
    const { worker, io } = deps(root, config, jira);
    const result = await fileIssues(worker, planFile(root, THREE));
    expect(jira.edits).toEqual(["MR-101 customfield_10042=backend", "MR-103 customfield_10042=backend"]);
    expect(jira.created[0].labels).toEqual([]);
    expect(result.issues[1].problems).toEqual(["repository marker not set: not on the screen"]);
    expect(result.issues[2].problems).toEqual([
      "not linked to MR-102: no permission",
      "Jira does not show it as blocked by MR-102"
    ]);
    expect(io.stdout).toContain("MR-103\tnot linked to MR-102: no permission\n");
  });

  it("keeps the keys filed so far when Jira refuses an issue", async () => {
    const { root, config } = setup();
    const jira = fakeJira();
    const create = jira.createIssue;
    jira.createIssue = async (issue) => {
      if (issue.summary === "Call the endpoint") throw new Error("Jira POST /issue failed: 400");
      return await create(issue);
    };
    const { worker } = deps(root, config, jira);
    const file = planFile(root, THREE);
    await expect(fileIssues(worker, file)).rejects.toThrow(
      `issue 2 not created: Jira POST /issue failed: 400\n${file} keeps the keys filed so far, file it again to go on`
    );
    expect(JSON.parse(fs.readFileSync(file, "utf8")).issues[0].key).toBe("MR-101");
    expect(jira.links).toEqual([]);
  });

  it("refuses a plan it cannot file before it creates anything", async () => {
    const { root, config } = setup();
    const jira = fakeJira();
    const { worker } = deps(root, config, jira);
    const refused = (plan: object) => fileIssues(worker, planFile(root, plan));
    await expect(refused({ project: "MR", issues: [] })).rejects.toThrow("issues: ");
    await expect(refused([])).rejects.toThrow("is not a plan of issues:\nroot: ");
    await expect(refused({ project: "MR", issues: [{ summary: "x", description: "y", extra: 1 }] })).rejects.toThrow(
      "is not a plan of issues"
    );
    await expect(refused({ ...THREE, project: "ZZ" })).rejects.toThrow(
      "no project this worker serves has the Jira key ZZ"
    );
    await expect(refused({ project: "MR", issues: THREE.issues })).rejects.toThrow(
      "the plan names no issueType and project mercastra has no followUps.issueType"
    );
    const backwards = { ...THREE, issues: [{ ...THREE.issues[0], blockedBy: [2] }, THREE.issues[1]] };
    await expect(refused(backwards)).rejects.toThrow("issue 1 is blocked by issue 2, which does not come before it");
    await expect(refused({ ...THREE, linkType: "Relates" })).rejects.toThrow(
      'link type "Relates" is not in jira.blockingLinks (Blocks), so no issue would wait'
    );
    const unmarked = { ...THREE, issues: [{ summary: "x", description: "y" }] };
    await expect(refused(unmarked)).rejects.toThrow(
      "issue 1: no repository marker, and project mercastra has 2 shards"
    );
    expect(jira.created).toEqual([]);
    expect((await refused({ ...THREE, linkType: "blocks" })).issues).toHaveLength(3);
  });
});
