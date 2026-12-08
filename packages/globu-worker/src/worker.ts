import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Io } from "../../globu-cli/src/cli/index.js";
import { defaultRevision, GitError, stopOnGitError } from "../../globu-core/src/git.js";
import {
  type GitEnv,
  gitAuthEnv,
  type RefResult,
  type ResolvedShard,
  resolveActive,
  resolveAll,
  resolveRefs,
  sameRepo,
  WORKER_RUN_ENV
} from "../../globu-core/src/index.js";
import { type Blocker, backgroundRules, bashRules, renderBrief } from "./brief.js";
import { claimMark, firstClaim, RELEASED } from "./claim.js";
import {
  backgroundEnv,
  type ClaudeSummary,
  claudeArgs,
  implementPrompt,
  progressOf,
  repairPrompt,
  reviewPrompt,
  summarizeStream
} from "./claude.js";
import {
  type CheckSettings,
  DEFAULT_MODEL,
  profileOf,
  projectFor,
  projectOf,
  requireProject,
  type Secrets,
  type ServedProject,
  type Settings,
  scrubbedEnv,
  settingsFor,
  type WorkerConfig
} from "./config.js";
import { type EventType, emit, type Said, type WorkerEvent } from "./events.js";
import { MachineProblem, machineFailure, type Runner, runOrThrow } from "./exec.js";
import { forgetFiled } from "./filed.js";
import { AWAY_MS, GAP_MESSAGE } from "./gaps.js";
import { type Carried, fileFollowUps, followUpSection, handbackQuestion, parseOutcome, unmet } from "./handback.js";
import { GLOBAL_IDENTITY, gitIdentity } from "./identity.js";
import { blockersOf, type JiraClient, type JiraHit, type JiraIssue, type JiraUser, matchesStatus } from "./jira.js";
import { COMPANIONS_ENV, launcherDir, WORKER_SCRIPT, withDirOnPath, writeLaunchers } from "./launcher.js";
import { exclusiveHold, type Hold, lockDir } from "./lock.js";
import { log, scrub, tail } from "./logger.js";
import { mergedIssues, recordMerged } from "./merged.js";
import { type Notice, noticeOf, notify, oneLine } from "./notify.js";
import {
  CHECK_TOOLS,
  CHECK_TURNS,
  checkInput,
  checkPrompt,
  checkSection,
  type OutcomeCheck,
  outcomeNotes,
  parseCheck
} from "./outcome-check.js";
import { deliveryShards, layoutOf, othersOf, searchJql, setupShards, targetOf } from "./projects.js";
import {
  type FollowUpState,
  followUpState,
  type PullRead,
  type PullRequest,
  pullOf,
  readPullRequest,
  repoOf,
  settledPullRequest,
  settledPullRequests,
  UNKNOWN_READS
} from "./pulls.js";
import { extractRefs } from "./refs.js";
import { type Review, readReview, reviewBrief, reviewedMark } from "./reviews.js";
import {
  type DeniedCall,
  deniedCalls,
  endRun,
  followingUp,
  isTerminal,
  loadRun,
  loadRuns,
  modelName,
  newRun,
  newRunId,
  pruneRuns,
  type RunRecord,
  type RunState,
  removeLinks,
  removeTree,
  runModel,
  runsDir,
  type StoredRun,
  saveRun,
  spentOn,
  type UnpostedComment
} from "./runs.js";
import { NO_SHELL, setupShell } from "./shell.js";
import { settledStamps } from "./stamps.js";
import { currentUsage, holdReason, overLimit, recordUsage, resetTime } from "./subscription.js";

export type WorkerDeps = {
  config: WorkerConfig;
  secrets: Secrets;
  home: string;
  claudeConfigDir: string;
  jira: JiraClient;
  run: Runner;
  io: Io;
  now: () => Date;
  wait: (ms: number) => Promise<void>;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  session?: boolean;
  onRun?: (record: RunRecord) => void;
  onPlan?: (plan: PlanEntry[]) => void;
  onFollowUps?: (rows: FollowUpRow[]) => void;
};
export type LimitHold = {
  kind: "day cap" | "subscription limit";
  reason: string;
  line: string;
  until: string;
  detail: Record<string, unknown>;
};
export type SaidHold = { current: LimitHold | null };
export type OnceOptions = { dryRun?: boolean; issue?: string; repair?: string; review?: string; hold?: SaidHold };
export type FollowUpRow = {
  run: string;
  key: string;
  url: string;
  number: number;
  summary: string;
  state: FollowUpState;
  repairable: boolean;
};
export type PlanBlocker = { key: string; status: string; pullRequests: string[] };
export type PlanEntry = {
  key: string;
  summary: string;
  shard: string | null;
  action: string;
  blockers?: PlanBlocker[];
};
export type OnceResult = { runs: RunRecord[]; plan: PlanEntry[] };

export type PresentShard = ResolvedShard & { path: string };
type Registry = { all: ResolvedShard[]; active: ResolvedShard[]; context: string | null };
export type Worktree = { shard: PresentShard; tree: string; branch: string; base: string; pushed: boolean };
export type Candidate = {
  issue: JiraIssue;
  project: ServedProject | null;
  shardId: string | null;
  profile: string | null;
  problem: string | null;
};
type Claimed = Candidate & { project: ServedProject };
type Prepared = {
  record: RunRecord;
  settings: Settings;
  dir: string;
  worktrees: Worktree[];
  target: Worktree;
  briefFile: string;
  handbackFile: string;
};
type Outcome = { timedOut: boolean; code: number | null; stderr: string; startError?: string; summary: ClaudeSummary };
export type ClaimResult = {
  record: RunRecord;
  dir: string;
  brief: string | null;
  tree: string | null;
  handback: string | null;
  companions: { id: string; tree: string }[];
  model: string | null;
};

export const SEARCH_LIMIT = 50;
export const OPEN_FOLLOW_UPS = new Set<FollowUpState>([
  "in review",
  "conflict",
  "checks failing",
  "needs human",
  "mergeability unknown"
]);
const ORIGIN = "origin/";

function persist(deps: WorkerDeps, dir: string, record: RunRecord): void {
  saveRun(dir, record);
  deps.onRun?.(structuredClone(record));
}

export function git(args: string[], cwd: string, auth: GitEnv = {}): string {
  const started = Date.now();
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...auth },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    log().debug("command", { command: "git", args, cwd, code: 0, ms: Date.now() - started });
    return stdout;
  } catch (err) {
    const failure = err as { status: number | null; stderr: string; code?: string };
    log().debug("command", {
      command: "git",
      args,
      cwd,
      code: failure.status,
      ms: Date.now() - started,
      stderr: tail(`${failure.stderr}`)
    });
    const machine = machineFailure("git", { code: failure.status, startError: failure.code });
    if (machine !== null) throw new MachineProblem(machine);
    const detail = `${failure.stderr}`.trim() || `exit code ${failure.status}`;
    throw new Error(scrub(`git ${args.join(" ")} failed: ${detail}`));
  }
}

function machineGit(error: GitError): string | null {
  return machineFailure("git", { code: error.status, startError: error.code });
}

export function stopOnMachineGit(): void {
  stopOnGitError((error) => machineGit(error) !== null);
}

export function registry(): Registry {
  const { shards: active, context } = resolveActive();
  return { all: resolveAll().shards, active, context };
}

function sameStatus(issue: JiraIssue, wanted: string): boolean {
  return matchesStatus({ id: issue.statusId, name: issue.status }, wanted);
}

function statusesOf(config: WorkerConfig, key: string): Settings["statuses"] {
  return settingsFor(config, requireProject(config, key)).statuses;
}

export function prioritized(hits: JiraHit[], label: string | undefined): string[] {
  const first = hits.filter((hit) => label !== undefined && hit.labels.includes(label));
  return [...first, ...hits.filter((hit) => !first.includes(hit))].map((hit) => hit.key);
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

export function deniedLine(denied: DeniedCall): string {
  const why = [denied.reason, denied.note].filter((part) => part !== undefined).join(" ");
  return why === "" ? oneLine(denied.call) : `${oneLine(denied.call)} - ${why}`;
}

function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)} min`;
}

function refLine(result: RefResult): string {
  const candidates = result.candidates.map((candidate) => candidate.ref).join(", ");
  return `- ${result.ref}: ${result.reason}${candidates === "" ? "" : ` (perhaps ${candidates})`}`;
}

export function projectProblem(
  project: ServedProject,
  shards: ResolvedShard[],
  home: string,
  session = false
): string | null {
  const { targets, secondary } = layoutOf(project, shards);
  for (const id of new Set([...targets, ...secondary])) {
    const shard = shards.find((candidate) => candidate.id === id);
    if (shard === undefined) return `shard "${id}" is not registered in ${home}`;
    if (!shard.present || shard.owner !== "user") {
      return `shard "${id}" needs an editable clone, run \`globu register <url> --path <dir>\` in ${home}`;
    }
    if (shard.mode === "read") return `shard "${id}" is read-only on this machine, the worker cannot write to it`;
    if (!session && secondary.includes(id) && shard.mode !== "write") {
      const role =
        project.legacy === undefined ? `shard "${id}" of project ${project.name}` : `companion shard "${id}"`;
      return `${role} must be in write mode, run \`globu set ${id} --mode write\``;
    }
  }
  return null;
}

export function checkShards(config: WorkerConfig, home: string): void {
  const { shards } = resolveAll();
  for (const project of config.projects) {
    const problem = projectProblem(project, shards, home);
    if (problem !== null) throw new Error(problem);
  }
}

function sessionProblem(deps: WorkerDeps, project: ServedProject): string | null {
  return projectProblem(project, resolveAll().shards, deps.home, true);
}

async function sessionIdentityProblem(deps: WorkerDeps, project: ServedProject): Promise<string | null> {
  const { shards } = resolveAll();
  const { targets, secondary } = layoutOf(project, shards);
  const missing: string[] = [];
  for (const id of new Set([...targets, ...secondary])) {
    const clone = shards.find((shard) => shard.id === id)?.path as string;
    if ((await gitIdentity(deps.run, clone, scrubbedEnv(deps.env))) === null) missing.push(id);
  }
  if (missing.length === 0) return null;
  return `git has no author identity for commits in ${missing.join(", ")}: a session commits with this machine's git config, so set ${GLOBAL_IDENTITY}, since git.author applies only to the runs the worker starts`;
}

export function markerShard(issue: JiraIssue, config: WorkerConfig): string | null {
  const marker = config.jira.repository;
  if ("labelPrefix" in marker) {
    const label = issue.labels.find((candidate) => candidate.startsWith(marker.labelPrefix));
    return label === undefined ? null : label.slice(marker.labelPrefix.length);
  }
  const value = issue.fields[marker.field];
  if (typeof value === "string") return value;
  const option = (value as { value?: unknown } | null)?.value;
  return typeof option === "string" ? option : null;
}

export function carriedFrom(issue: JiraIssue, config: WorkerConfig): Carried {
  const own = [config.jira.eligibleLabel, config.jira.blockedLabel, config.jira.priorityLabel];
  const labels = issue.labels.filter((label) => !own.includes(label));
  const marker = config.jira.repository;
  const shard = markerShard(issue, config);
  if ("labelPrefix" in marker || shard === null) return { labels };
  const value = typeof issue.fields[marker.field] === "string" ? shard : { value: shard };
  return { labels, fields: { [marker.field]: value } };
}

export function candidateOf(deps: WorkerDeps, issue: JiraIssue): Candidate {
  const project = projectFor(deps.config, issue.key);
  const shardId = markerShard(issue, deps.config);
  if (project === null) return { issue, project, shardId, profile: null, problem: null };
  const target = targetOf(project, shardId, resolveAll().shards);
  const profile = profileOf(deps.config, project, issue.labels);
  return { issue, project, shardId: target.shard, profile: profile.name, problem: target.problem ?? profile.problem };
}

export function modelLine(config: WorkerConfig, candidate: Candidate): string | null {
  const { project, shardId, profile } = candidate;
  const { model } = settingsFor(config, project as ServedProject, shardId ?? undefined, profile).claude;
  if (profile === null) return model ?? null;
  return `${model ?? DEFAULT_MODEL} from the profile ${profile}`;
}

function issueText(issue: JiraIssue): string {
  return [issue.summary, issue.description, ...issue.comments.map((comment) => comment.body)].join("\n");
}

function resolveIssue(issue: JiraIssue, shard: PresentShard, reg: Registry) {
  const extracted = extractRefs(
    issueText(issue),
    reg.all.map((candidate) => ({ id: candidate.id, repo: candidate.source.repo }))
  );
  const report = resolveRefs(
    [...extracted.gating, ...extracted.informational],
    reg.all,
    reg.active,
    shard.path,
    reg.context
  );
  const gating = report.refs.filter((result) => extracted.gating.includes(result.ref));
  const informational = report.refs.filter((result) => !extracted.gating.includes(result.ref));
  return { gating, informational, failing: gating.filter((result) => !result.ok) };
}

function inRunTree(result: RefResult, worktrees: Worktree[]): RefResult {
  const worktree = worktrees.find((entry) => entry.shard.id === result.shard);
  if (worktree === undefined || result.location === null) return result;
  return { ...result, location: path.join(worktree.tree, path.relative(worktree.shard.path, result.location)) };
}

function footer(record: RunRecord, now: Date): string {
  const github = record.identity.github === null ? "" : `, GitHub ${record.identity.github}`;
  const elapsed = minutes(now.getTime() - new Date(record.startedAt).getTime());
  const model = modelName(record);
  const on = model === null ? "" : ` on ${model}`;
  if (record.driver === "session") {
    return `Run ${record.id} as ${record.identity.jira}${github} from a Claude Code session${on}, ${elapsed}.`;
  }
  const denied = deniedCalls(record);
  const segments = (record.segments ?? 1) > 1 ? ` in ${record.segments} segments` : "";
  const api = record.apiMs ? `, ${minutes(record.apiMs)} of it in the model API` : "";
  const check =
    record.check === undefined
      ? ""
      : ` Handback check: ${record.check.verdict}, ${record.check.costUsd.toFixed(2)} USD.`;
  const lines = [
    `Run ${record.id} as ${record.identity.jira}${github}${on}: ${record.turns} turns${segments}, ${record.costUsd.toFixed(2)} USD, ${elapsed}${api}. Blocked writes: ${record.blocked.length}. Denied tool calls: ${denied.length}.${check}`,
    ...record.blocked.map((text) => `- ${text}`),
    ...denied.map((entry) => `- denied ${deniedLine(entry)}`)
  ];
  return lines.join("\n");
}

function emitFor(deps: WorkerDeps, record: RunRecord, type: EventType, fields: Record<string, unknown> = {}) {
  return emit(type, { run: record.id, key: record.key, ...fields }, deps.now()) as WorkerEvent;
}

function withModel(record: RunRecord, fields: Record<string, unknown>): Record<string, unknown> {
  const model = modelName(record);
  return model === null ? fields : { ...fields, model };
}

async function tell(deps: WorkerDeps, record: RunRecord, event: WorkerEvent): Promise<void> {
  const notice = noticeOf(deps.config, event);
  if (record.driver === "worker" && notice !== null) await notify(deps, notice);
}

function readHandback(file: string): string | null {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  return text === "" ? null : text;
}

function handbackPart(handback: string | null): string {
  return handback === null ? "" : `The run's handback:\n\n${handback}\n\n---\n\n`;
}

async function release(
  deps: WorkerDeps,
  record: RunRecord,
  told: string,
  handback: string | null = null
): Promise<RunRecord> {
  const { jira, config, io } = deps;
  const reason = scrub(told);
  record.state = "released";
  record.reason = reason;
  endRun(record, deps.now());
  const question = handback === null ? null : handbackQuestion(handback);
  const event = emitFor(
    deps,
    record,
    "released",
    withModel(record, {
      reason,
      environment: record.environment === true,
      ...(question === null ? {} : { question })
    })
  );
  const machine = record.environment
    ? `\n\nThis is a problem with the worker's machine, not with the issue, so it is not labelled ${config.jira.blockedLabel} and the worker stops until the machine is fixed.`
    : "";
  try {
    await jira.transitionTo(record.key, statusesOf(config, record.key).released);
    await jira.assign(record.key, null);
    if (!record.environment) await jira.addLabel(record.key, config.jira.blockedLabel);
  } catch (err) {
    log().error("releasing failed", { run: record.id, key: record.key, error: (err as Error).message });
    io.err(`${record.key}: releasing failed: ${(err as Error).message}`);
  }
  const body = `${RELEASED}${reason}${machine}\n\n${handbackPart(handback)}${footer(record, deps.now())}`;
  await postComments(deps, record, [{ on: "issue", target: record.key, body }]);
  await tell(deps, record, event);
  return record;
}

async function standDown(deps: WorkerDeps, record: RunRecord, taken: BranchTaken): Promise<RunRecord> {
  record.state = "released";
  record.reason = taken.message;
  endRun(record, deps.now());
  const event = emitFor(deps, record, "released", withModel(record, { reason: taken.message, environment: false }));
  const body = `The Globu worker did not deliver this run: another run delivered to the same branch, \`${taken.branch}\`, first. The issue's status, assignee and labels are left as they are.\n\n${footer(record, deps.now())}`;
  await postComments(deps, record, [{ on: "issue", target: record.key, body }]);
  await tell(deps, record, event);
  return record;
}

async function failed(deps: WorkerDeps, record: RunRecord, err: unknown): Promise<RunRecord> {
  if (err instanceof BranchTaken) {
    const during = err.committed.getTime() >= new Date(record.startedAt).getTime();
    if (err.open || during) return await standDown(deps, record, err);
    return await release(
      deps,
      record,
      `the branch ${err.branch} already exists on the remote with commits from an earlier attempt, last committed ${err.committed.toISOString()}; delete it there and move the issue back to be picked up again`
    );
  }
  return await release(deps, record, failureOf(record, err));
}

async function claim(deps: WorkerDeps, issue: JiraIssue, me: JiraUser, run: string): Promise<boolean> {
  const { jira, config } = deps;
  const { claimed } = statusesOf(config, issue.key);
  const mark = claimMark(run);
  await jira.comment(issue.key, mark.body);
  if (!firstClaim((await jira.issue(issue.key)).comments, mark.token)) return false;
  await jira.assign(issue.key, me.accountId);
  if (!sameStatus(issue, claimed)) await jira.transitionTo(issue.key, claimed);
  const after = await jira.issue(issue.key);
  return after.assignee === me.accountId && sameStatus(after, claimed);
}

export function fetchShard(shard: PresentShard): boolean {
  const auth = gitAuthEnv(shard.source.repo);
  git(["fetch", "--quiet"], shard.path, auth);
  return git(["ls-remote", "--heads", "origin"], shard.path, auth) !== "";
}

export function addWorktree(shard: PresentShard, tree: string, branch: string): Worktree {
  const base = defaultRevision(shard.path);
  if (!base.startsWith(ORIGIN)) throw new Error(`${shard.path} has no origin/HEAD, clone it again`);
  git(["worktree", "add", "--quiet", tree, "-b", branch, base], shard.path);
  return { shard, tree, branch, base, pushed: false };
}

function storedWorktrees(worktrees: Worktree[]): RunRecord["worktrees"] {
  return worktrees.map(({ shard, tree, branch, base }) => ({ shard: shard.id, tree, branch, base }));
}

function restoreWorktrees(record: RunRecord): Worktree[] {
  const reg = registry();
  return record.worktrees.map((stored) => ({
    ...stored,
    shard: reg.all.find((entry) => entry.id === stored.shard) as PresentShard,
    pushed: false
  }));
}

function commitsOn(worktree: Worktree): number {
  return Number(git(["rev-list", "--count", `${worktree.base}..HEAD`], worktree.tree));
}

function attemptGit(args: string[], cwd: string): boolean {
  try {
    git(args, cwd);
    return true;
  } catch {
    return false;
  }
}

export function cleanup(worktrees: Worktree[]): void {
  for (const worktree of worktrees) {
    removeLinks(worktree.tree);
    const removed = attemptGit(["worktree", "remove", "--force", worktree.tree], worktree.shard.path);
    fs.rmSync(worktree.tree, { recursive: true, force: true });
    if (!removed) attemptGit(["worktree", "prune"], worktree.shard.path);
    if (!worktree.pushed) attemptGit(["branch", "-D", worktree.branch], worktree.shard.path);
  }
}

export function authorEnv({ author }: Settings["git"]): NodeJS.ProcessEnv {
  if (author === undefined) return {};
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email
  };
}

const REJECTED = /\[rejected\].*\((fetch first|non-fast-forward)\)/;

export class BranchTaken extends Error {
  readonly branch: string;
  readonly committed: Date;
  readonly open: boolean;

  constructor(branch: string, committed: Date, open: boolean) {
    super(`another run delivered to the branch ${branch}`);
    this.branch = branch;
    this.committed = committed;
    this.open = open;
  }
}

function remoteCommitted(worktree: Worktree, auth: GitEnv): Date {
  git(["fetch", "--quiet", "origin", worktree.branch], worktree.tree, auth);
  return new Date(git(["log", "-1", "--format=%cI", "FETCH_HEAD"], worktree.tree));
}

export async function openPullRequest(
  deps: WorkerDeps,
  worktree: Worktree,
  title: string,
  bodyFile: string,
  token: string,
  github: Settings["github"]
): Promise<string> {
  const auth = gitAuthEnv(worktree.shard.source.repo, { token });
  try {
    git(["push", "--quiet", "-u", "origin", worktree.branch], worktree.tree, auth);
  } catch (err) {
    if (!REJECTED.test((err as Error).message)) throw err;
    const listed = await deps.run(
      "gh",
      ["pr", "list", "--head", worktree.branch, "--state", "open", "--json", "number", "--jq", "length"],
      { cwd: worktree.tree, env: { ...deps.env, GH_TOKEN: token } }
    );
    const open = listed.code !== 0 || Number(listed.stdout.trim()) > 0;
    let committed: Date;
    try {
      committed = remoteCommitted(worktree, auth);
    } catch {
      throw new BranchTaken(worktree.branch, deps.now(), true);
    }
    throw new BranchTaken(worktree.branch, committed, open);
  }
  worktree.pushed = true;
  const args = [
    "pr",
    "create",
    "--head",
    worktree.branch,
    "--base",
    worktree.base.slice(ORIGIN.length),
    "--title",
    title,
    "--body-file",
    bodyFile,
    ...(github.draft ? ["--draft"] : []),
    ...github.labels.flatMap((label) => ["--label", label])
  ];
  const output = await runOrThrow(deps.run, "gh", args, { cwd: worktree.tree, env: { ...deps.env, GH_TOKEN: token } });
  return output.split("\n").at(-1) as string;
}

const PARTIAL_LABEL = "partial";

async function labelPartial(deps: WorkerDeps, record: RunRecord, url: string, cwd: string, token: string) {
  const env = { ...deps.env, GH_TOKEN: token };
  const description = "Merging it leaves the issue open";
  await deps.run("gh", ["label", "create", PARTIAL_LABEL, "--color", "FBCA04", "--description", description], {
    cwd,
    env
  });
  const added = await deps.run("gh", ["pr", "edit", url, "--add-label", PARTIAL_LABEL], { cwd, env });
  if (added.code !== 0) {
    log().warn("partial label not added", {
      run: record.id,
      key: record.key,
      pullRequest: url,
      error: tail(added.stderr)
    });
  }
}

function environmentProblem(record: RunRecord, reason: string): string {
  record.environment = true;
  return reason;
}

function failureOf(record: RunRecord, err: unknown): string {
  const { message } = err as Error;
  if (err instanceof MachineProblem) return environmentProblem(record, message);
  const machine = err instanceof GitError ? machineGit(err) : null;
  return machine === null ? `worker error: ${message}` : environmentProblem(record, machine);
}

export async function runSetup(
  deps: WorkerDeps,
  record: RunRecord,
  worktrees: Worktree[],
  settings: Settings
): Promise<string | null> {
  const steps = worktrees.flatMap((worktree) =>
    (settings.setup[worktree.shard.id] ?? []).map((command) => ({ worktree, command }))
  );
  if (steps.length === 0) return null;
  const shell = setupShell(deps.env, deps.platform ?? process.platform);
  if (shell === null) return environmentProblem(record, NO_SHELL);
  for (const { worktree, command } of steps) {
    const step = { shard: worktree.shard.id, command };
    emitFor(deps, record, "setup", { ...step, outcome: "started" });
    const result = await deps.run(shell, ["-c", command], {
      cwd: worktree.tree,
      env: { ...scrubbedEnv(deps.env), ...authorEnv(settings.git), GLOBU_HOME: deps.home },
      timeoutMs: settings.timeout
    });
    const passed = result.code === 0 && !result.timedOut;
    emitFor(deps, record, "setup", { ...step, outcome: passed ? "ok" : result.timedOut ? "timed out" : "failed" });
    if (passed) continue;
    const start = machineFailure(shell, result);
    if (start !== null)
      return environmentProblem(record, `setup command "${command}" in ${worktree.shard.id}: ${start}`);
    const outcome = result.timedOut ? "timed out" : `exited with ${result.code}`;
    return `setup command "${command}" in ${worktree.shard.id} ${outcome}:\n${tail(`${result.stdout.trim()}\n${result.stderr.trim()}`)}`;
  }
  return null;
}

function blockers(deps: WorkerDeps, issue: JiraIssue, stored: StoredRun[]): Blocker[] {
  const found = blockersOf(issue, deps.config.jira.blockingLinks);
  if (found.length === 0) return [];
  const merged = mergedIssues(deps.home, stored);
  return found.map((blocker) => {
    const own = stored
      .map(({ record }) => record)
      .filter(
        (record) => record.key === blocker.key && record.repairOf === undefined && record.state === "handed-back"
      );
    const known = merged[blocker.key];
    const pullRequests = [
      ...new Set([...own.flatMap((record) => record.pullRequests), ...(known?.pullRequests ?? [])])
    ];
    return { ...blocker, pullRequests, resolved: blocker.done || known !== undefined };
  });
}

export function waitingOn(deps: WorkerDeps, issue: JiraIssue, stored: StoredRun[]): Blocker[] {
  return blockers(deps, issue, stored).filter((blocker) => !blocker.resolved);
}

async function prepare(
  deps: WorkerDeps,
  candidate: Claimed,
  record: RunRecord,
  dir: string,
  worktrees: Worktree[]
): Promise<Prepared | null> {
  const { config } = deps;
  const { issue, project, profile, problem } = candidate;
  persist(deps, dir, record);
  if (problem !== null) {
    await release(deps, record, problem);
    return null;
  }
  const shardId = candidate.shardId as string;
  record.shard = shardId;
  if (profile !== null) record.profile = profile;
  record.state = "resolving";
  persist(deps, dir, record);
  const reg = registry();
  const find = (id: string) => reg.all.find((entry) => entry.id === id) as PresentShard;
  const shard = find(shardId);
  const settings = settingsFor(config, project, shardId, profile);
  const resolved = resolveIssue(issue, shard, reg);
  if (resolved.failing.length > 0) {
    const lines = resolved.failing.map(refLine).join("\n");
    await release(deps, record, `references that are not on the default branch:\n${lines}`);
    return null;
  }

  const otherShards = othersOf(project, shardId, reg.all).map(find);
  for (const entry of [shard, ...otherShards]) {
    if (!fetchShard(entry)) {
      await release(
        deps,
        record,
        `the repository of shard "${entry.id}" has no commits, push a first commit to its default branch`
      );
      return null;
    }
  }

  const branch = `${settings.git.branchPrefix}${issue.key}-${slug(issue.summary)}`;
  record.branch = branch;
  const target = addWorktree(shard, path.join(dir, "tree"), branch);
  worktrees.push(target);
  for (const other of otherShards) {
    worktrees.push(addWorktree(other, path.join(dir, "companions", other.id), branch));
  }
  record.worktrees = storedWorktrees(worktrees);
  persist(deps, dir, record);
  const setupIn = setupShards(
    project,
    shardId,
    otherShards.map((other) => other.id)
  );
  const prepared = worktrees.filter((worktree) => setupIn.includes(worktree.shard.id));
  const failedSetup = await runSetup(deps, record, prepared, settings);
  if (failedSetup !== null) {
    await release(deps, record, failedSetup);
    return null;
  }

  const hadSetup = (id: string) => setupIn.includes(id) && (settings.setup[id] ?? []).length > 0;
  const briefFile = path.join(dir, "brief.md");
  const handbackFile = path.join(dir, "handback.md");
  fs.writeFileSync(
    briefFile,
    renderBrief({
      issue,
      site: config.jira.site,
      shard: shardId,
      tree: target.tree,
      branch,
      setup: hadSetup(shardId),
      others: worktrees.slice(1).map(({ shard: other, tree }) => ({ id: other.id, tree, setup: hadSetup(other.id) })),
      refs: resolved.gating.map((result) => inRunTree(result, worktrees)),
      informational: resolved.informational.map((result) => inRunTree(result, worktrees)),
      blockers: blockers(deps, issue, loadRuns(deps.home)),
      allowedTools: settings.claude.allowedTools,
      timeout: record.driver === "session" ? undefined : settings.timeout,
      handbackFile,
      followUps: settings.followUps !== undefined
    })
  );
  record.state = "prepared";
  persist(deps, dir, record);
  return { record, settings, dir, worktrees, target, briefFile, handbackFile };
}

async function execute(deps: WorkerDeps, prepared: Prepared): Promise<Outcome> {
  const { record, settings, dir, worktrees, target, briefFile, handbackFile } = prepared;
  const prompt = implementPrompt(settings.claude.skill, briefFile, handbackFile);
  return await runClaude(deps, record, dir, target.tree, prompt, settings, worktrees.slice(1));
}

export const PROGRESS_MS = 30_000;

export async function meanwhile<T>(everyMs: number, tick: () => void, work: Promise<T>): Promise<T> {
  const timer = setInterval(tick, everyMs);
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
}

export function progressReporter(deps: WorkerDeps, record: RunRecord, streamFile: string): () => void {
  let said = 0;
  return () => {
    const progress = progressOf(fs.readFileSync(streamFile, "utf8"));
    if (progress.turns === said) return;
    said = progress.turns;
    emitFor(deps, record, "running", progress);
  };
}

async function runClaude(
  deps: WorkerDeps,
  record: RunRecord,
  dir: string,
  cwd: string,
  prompt: string,
  settings: Settings,
  companions: Worktree[]
): Promise<Outcome> {
  const { claude } = settings;
  const streamFile = path.join(dir, "claude.jsonl");
  fs.writeFileSync(streamFile, "");
  record.state = "running";
  record.model = runModel(claude.model, null);
  persist(deps, dir, record);
  emitFor(deps, record, "running", withModel(record, { tree: cwd }));
  const platform = deps.platform ?? process.platform;
  const bin = launcherDir(deps.home);
  writeLaunchers(bin, process.execPath, WORKER_SCRIPT, platform);
  const env = {
    ...scrubbedEnv(deps.env),
    ...authorEnv(settings.git),
    ...backgroundEnv(settings.timeout),
    GLOBU_HOME: deps.home,
    CLAUDE_CONFIG_DIR: deps.claudeConfigDir,
    [WORKER_RUN_ENV]: "1",
    [COMPANIONS_ENV]: companions.map((worktree) => worktree.tree).join(path.delimiter)
  };
  const result = await meanwhile(
    PROGRESS_MS,
    progressReporter(deps, record, streamFile),
    deps.run(
      "claude",
      claudeArgs({
        prompt,
        runDir: dir,
        maxTurns: claude.maxTurns,
        maxBudgetUsd: claude.maxBudgetUsd,
        allowedTools: claude.allowedTools,
        model: claude.model,
        pluginDir: claude.pluginDir
      }),
      {
        cwd,
        env: withDirOnPath(env, bin, platform),
        timeoutMs: settings.timeout,
        stdoutFile: streamFile
      }
    )
  );
  const summary = summarizeStream(
    fs.readFileSync(streamFile, "utf8"),
    claude.allowedTools,
    deps.config.claude.configDir === "user"
  );
  record.model = runModel(claude.model, summary.model);
  record.costUsd = summary.costUsd;
  record.turns = summary.turns;
  record.blocked = summary.blocked;
  record.denied = summary.denied;
  record.durationMs = summary.durationMs;
  record.apiMs = summary.apiMs;
  record.segments = summary.segments;
  if (summary.usage.length > 0) recordUsage(deps.home, summary.usage, deps.now());
  return {
    timedOut: result.timedOut,
    code: result.code,
    stderr: result.stderr,
    startError: result.startError,
    summary
  };
}

async function askCheck(
  deps: WorkerDeps,
  prepared: Prepared,
  check: CheckSettings,
  issue: JiraIssue,
  handback: string
): Promise<OutcomeCheck> {
  const dir = path.join(prepared.dir, "check");
  fs.mkdirSync(dir, { recursive: true });
  const diffs = prepared.worktrees
    .filter((worktree) => commitsOn(worktree) > 0)
    .map((worktree) => {
      const file = path.join(dir, `${worktree.shard.id}.diff`);
      git(["diff", `--output=${file}`, `${worktree.base}..HEAD`], worktree.tree);
      return { shard: worktree.shard.id, file };
    });
  const inputFile = path.join(dir, "issue.md");
  fs.writeFileSync(inputFile, checkInput(issue, handback));
  const streamFile = path.join(dir, "claude.jsonl");
  fs.writeFileSync(streamFile, "");
  const result = await deps.run(
    "claude",
    claudeArgs({
      prompt: checkPrompt(inputFile, diffs),
      runDir: dir,
      maxTurns: CHECK_TURNS,
      maxBudgetUsd: check.maxBudgetUsd,
      allowedTools: CHECK_TOOLS,
      model: check.model
    }),
    {
      cwd: dir,
      env: {
        ...scrubbedEnv(deps.env),
        GLOBU_HOME: deps.home,
        CLAUDE_CONFIG_DIR: deps.claudeConfigDir,
        [WORKER_RUN_ENV]: "1"
      },
      timeoutMs: check.timeout,
      stdoutFile: streamFile
    }
  );
  const summary = summarizeStream(fs.readFileSync(streamFile, "utf8"));
  const costUsd = summary.costUsd;
  if (result.timedOut) return { verdict: "not run", costUsd, report: `timed out after ${minutes(check.timeout)}` };
  if (result.code !== 0) {
    const report = machineFailure("claude", result) ?? `claude exited with ${result.code}`;
    return { verdict: "not run", costUsd, report };
  }
  const parsed = parseCheck(summary.result);
  if (parsed === null) return { verdict: "not run", costUsd, report: "its answer had no Verdict line" };
  return { ...parsed, costUsd };
}

async function checkOutcome(
  deps: WorkerDeps,
  prepared: Prepared,
  check: CheckSettings,
  issue: JiraIssue,
  handback: string
): Promise<OutcomeCheck> {
  const { record } = prepared;
  let found: OutcomeCheck;
  try {
    found = await askCheck(deps, prepared, check, issue, handback);
  } catch (err) {
    found = { verdict: "not run", costUsd: 0, report: (err as Error).message };
  }
  record.check = { verdict: found.verdict, costUsd: found.costUsd };
  persist(deps, prepared.dir, record);
  const fields = { run: record.id, key: record.key, verdict: found.verdict, costUsd: found.costUsd };
  if (found.verdict === "not run") log().warn("check not run", { ...fields, reason: found.report });
  else log().info("checked", fields);
  return found;
}

async function conclude(deps: WorkerDeps, prepared: Prepared, outcome: Outcome | null): Promise<RunRecord> {
  const { config, jira } = deps;
  const { record, settings, dir, worktrees, target, handbackFile } = prepared;
  const project = requireProject(config, record.key);
  const commits = commitsOn(target);
  const unstarted = outcome === null ? null : machineFailure("claude", outcome);
  if (unstarted !== null) return await release(deps, record, environmentProblem(record, unstarted));
  const written = readHandback(handbackFile);
  if (outcome?.timedOut) {
    return await release(deps, record, `timed out after ${minutes(settings.timeout)}`, written);
  }
  if (outcome?.summary.subtype === "error_max_turns") {
    return await release(deps, record, `stopped at the turn cap of ${settings.claude.maxTurns}`, written);
  }
  if (commits === 0) {
    const failed = outcome !== null && outcome.code !== 0;
    const detail = failed ? `, claude exited with ${outcome.code}: ${outcome.stderr.trim()}` : "";
    return await release(deps, record, `the run made no commits${detail}`, written);
  }

  record.state = "pushing";
  persist(deps, dir, record);
  emitFor(deps, record, "pushing");
  const token = deps.secrets.githubToken;
  if (token === null) throw new Error("set GH_TOKEN to push branches and open pull requests");
  const handback = written ?? `The run wrote no handback. Its last message:\n\n${outcome?.summary.result ?? "(none)"}`;
  const met = parseOutcome(handback);
  if (met !== null) record.outcome = met;
  const issue = await jira.issue(record.key);
  const checked =
    settings.check === undefined || record.driver !== "worker"
      ? ""
      : checkSection(await checkOutcome(deps, prepared, settings.check, issue, handback));
  const title = `${issue.key}: ${issue.summary}`;
  for (const worktree of worktrees) {
    if (commitsOn(worktree) === 0) continue;
    const bodyFile = path.join(dir, `pull-request-${worktree.shard.id}.md`);
    fs.writeFileSync(bodyFile, `${handback}\n\n${checked}---\n\n${footer(record, deps.now())}\n`);
    const { github } = worktree === target ? settings : settingsFor(config, project, worktree.shard.id);
    const url = await openPullRequest(deps, worktree, title, bodyFile, token, github);
    record.pullRequests.push(url);
    if (unmet(met)) await labelPartial(deps, record, url, worktree.tree, token);
  }
  const filed = await fileFollowUps(
    jira,
    settings.followUps,
    deps.home,
    issue.key,
    record.id,
    handback,
    carriedFrom(issue, config)
  );
  const keys = filed.flatMap((entry) => (entry.key === null ? [] : [entry.key]));
  if (keys.length > 0) record.followUpIssues = keys;
  const links = record.pullRequests.map((url) => `- ${url}`).join("\n");
  const section = followUpSection(filed);
  const body = `${handback}\n\n${checked}---\n\n${section}Pull requests:\n${links}\n\n${footer(record, deps.now())}`;
  record.state = "handed-back";
  endRun(record, deps.now());
  await deliver(deps, dir, record, [
    { on: "issue", target: issue.key, body },
    ...record.pullRequests.map((url) => ({
      on: "link" as const,
      target: issue.key,
      url,
      title: `Pull request for ${issue.key}`
    }))
  ]);
  forgetFiled(deps.home, issue.key);
  const event = emitFor(
    deps,
    record,
    "handed-back",
    withModel(record, {
      pullRequests: record.pullRequests,
      outcome: met,
      ...(record.check === undefined ? {} : { check: record.check.verdict }),
      ...(keys.length > 0 ? { followUps: keys } : {})
    })
  );
  await tell(deps, record, event);
  return record;
}

function discard(dir: string, worktrees: Worktree[]): void {
  cleanup(worktrees);
  fs.rmSync(path.join(dir, "companions"), { recursive: true, force: true });
}

async function runOne(deps: WorkerDeps, candidate: Claimed, record: RunRecord, dir: string): Promise<RunRecord> {
  const worktrees: Worktree[] = [];
  try {
    const prepared = await prepare(deps, candidate, record, dir, worktrees);
    if (prepared === null) return record;
    const outcome = await execute(deps, prepared);
    return await conclude(deps, prepared, outcome);
  } catch (err) {
    return await failed(deps, record, err);
  } finally {
    discard(dir, worktrees);
    persist(deps, dir, record);
  }
}

const CHILD_STATES: Record<ChildKind, Partial<Record<RunState, string>>> = {
  repair: { "handed-back": "repaired", released: "repair failed" },
  review: { "handed-back": "reviewed", released: "review failed" }
};

function describe(record: RunRecord): string {
  const reason = record.reason === null ? "" : `: ${record.reason.split("\n")[0]}`;
  const notes = outcomeNotes(record.outcome, record.check?.verdict);
  const met = notes.length === 0 ? "" : ` (${notes.join(", ")})`;
  const state = record.repairOf === undefined ? record.state : CHILD_STATES[kindOf(record)][record.state];
  return `${record.key}\t${state}${met}${reason}${record.pullRequests.map((url) => ` ${url}`).join("")}`;
}

function pullNumber(record: RunRecord): string {
  return `#${record.pullRequests[0].split("/").at(-1)}`;
}

export async function claimIssue(deps: WorkerDeps, key: string): Promise<ClaimResult> {
  const { jira, io, home } = deps;
  await postUnposted(deps);
  const me = await jira.myself();
  const identity = { jira: `${me.displayName} (${me.accountId})`, github: await githubLogin(deps) };
  const issue = await jira.issue(key);
  const candidate = candidateOf(deps, issue);
  const { project } = candidate;
  if (project === null) throw new Error(`no project this worker serves has the Jira key ${projectOf(key)}`);
  const unusable = sessionProblem(deps, project) ?? (await sessionIdentityProblem(deps, project));
  if (unusable !== null) throw new Error(unusable);
  const record = newRun(key, deps.now(), identity, "session");
  if (!(await claim(deps, issue, me, record.id))) throw new Error(`${key} is claimed by someone else`);
  const dir = path.join(runsDir(home), record.id);
  const worktrees: Worktree[] = [];
  let prepared: Prepared | null = null;
  try {
    prepared = await prepare(deps, { ...candidate, project }, record, dir, worktrees);
  } catch (err) {
    await release(deps, record, failureOf(record, err));
  } finally {
    if (prepared === null) discard(dir, worktrees);
    persist(deps, dir, record);
  }
  io.out(prepared === null ? describe(record) : `${key}\tprepared ${dir}`);
  const companions = prepared === null ? [] : prepared.worktrees.slice(1);
  return {
    record,
    dir,
    brief: prepared === null ? null : prepared.briefFile,
    tree: prepared === null ? null : prepared.target.tree,
    handback: prepared === null ? null : prepared.handbackFile,
    companions: companions.map((worktree) => ({ id: worktree.shard.id, tree: worktree.tree })),
    model: prepared?.settings.claude.model ?? null
  };
}

function preparedRun(deps: WorkerDeps, id: string): Prepared {
  const { dir, record } = loadRun(deps.home, id);
  if (record.state !== "prepared") throw new Error(`run ${id} is ${record.state}, only a prepared run can be finished`);
  const worktrees = restoreWorktrees(record);
  const project = requireProject(deps.config, record.key);
  return {
    record,
    settings: settingsFor(deps.config, project, record.shard as string, record.profile),
    dir,
    worktrees,
    target: worktrees[0],
    briefFile: path.join(dir, "brief.md"),
    handbackFile: path.join(dir, "handback.md")
  };
}

export async function finishRun(deps: WorkerDeps, id: string, model?: string): Promise<RunRecord> {
  await postUnposted(deps);
  const prepared = preparedRun(deps, id);
  const { record, dir, worktrees } = prepared;
  record.model = runModel(undefined, model);
  try {
    await conclude(deps, prepared, null);
  } catch (err) {
    await failed(deps, record, err);
  } finally {
    discard(dir, worktrees);
    persist(deps, dir, record);
  }
  deps.io.out(describe(record));
  return record;
}

export async function releaseRun(deps: WorkerDeps, id: string, reason: string, model?: string): Promise<RunRecord> {
  await postUnposted(deps);
  const { dir, record } = loadRun(deps.home, id);
  if (isTerminal(record.state)) throw new Error(`run ${id} is already ${record.state}`);
  record.model = runModel(undefined, model);
  const worktrees = restoreWorktrees(record);
  await release(deps, record, reason);
  discard(dir, worktrees);
  persist(deps, dir, record);
  deps.io.out(describe(record));
  return record;
}

async function reconcile(deps: WorkerDeps, me: JiraUser): Promise<void> {
  const { config, jira } = deps;
  const stale = loadRuns(deps.home).filter(({ record }) => !isTerminal(record.state));
  if (stale.length === 0) return;
  for (const { dir, record } of stale) {
    removeTree(path.join(dir, "tree"));
    removeTree(path.join(dir, "companions"));
    const issue = await jira.issue(record.key);
    const restarted = (what: string) => (record.reason === null ? what : `${record.reason} (then ${what})`);
    const project = projectFor(config, record.key);
    const claimed = project === null ? null : settingsFor(config, project).statuses.claimed;
    if (record.repairOf !== undefined) {
      record.state = "released";
      record.reason = restarted(`the worker restarted during this ${kindOf(record)}`);
      endRun(record, deps.now());
    } else if (claimed !== null && issue.assignee === me.accountId && sameStatus(issue, claimed)) {
      await release(deps, record, restarted("the worker restarted while this issue was claimed"));
    } else {
      record.state = "released";
      record.reason = restarted("the worker restarted and the issue was no longer claimed");
      endRun(record, deps.now());
    }
    persist(deps, dir, record);
  }
  const { shards } = resolveAll();
  for (const id of deliveryShards(config, shards)) {
    const shard = shards.find((candidate) => candidate.id === id) as PresentShard;
    git(["worktree", "prune"], shard.path);
  }
}

async function githubLogin(deps: WorkerDeps): Promise<string | null> {
  const token = deps.secrets.githubToken;
  if (token === null) return null;
  const result = await deps.run("gh", ["api", "user", "--jq", ".login"], { env: { ...deps.env, GH_TOKEN: token } });
  return result.code === 0 ? result.stdout.trim() : null;
}

function openRuns(home: string): StoredRun[] {
  return loadRuns(home).filter(({ record }) => followingUp(record));
}

function deleteBranch(deps: WorkerDeps, record: RunRecord, pull: PullRequest, token: string): void {
  if (pull.state !== "MERGED" || pull.head !== record.branch) return;
  const branch = pull.head;
  try {
    const shard = shardOf(pull.url);
    const auth = gitAuthEnv(shard.source.repo, { token });
    git(["fetch", "--quiet", "--prune"], shard.path, auth);
    if (git(["branch", "--remotes", "--list", `origin/${branch}`], shard.path) !== "") {
      git(["push", "--quiet", "origin", "--delete", branch], shard.path, auth);
    }
    if (git(["branch", "--list", branch], shard.path) !== "") git(["branch", "-D", branch], shard.path);
    emitFor(deps, record, "branch-deleted", { branch, pullRequest: pull.url });
  } catch (err) {
    log().warn("deleting the branch failed", {
      run: record.id,
      branch,
      pullRequest: pull.url,
      error: tail((err as Error).message)
    });
  }
}

function partialNote(record: RunRecord, status: string | undefined): string {
  const moved = status === undefined ? "" : ` and moves to ${status}`;
  const keys = record.followUpIssues ?? [];
  const rest = keys.length === 0 ? "What is left is in its handback." : `What is left is filed as ${keys.join(", ")}.`;
  return `The merge was partial: the run handed back with Outcome: ${record.outcome}, so ${record.key} stays open${moved}. ${rest}`;
}

function settledLine(key: string, merged: boolean, partial: boolean, status: string | undefined, urls: string): string {
  if (!merged) return `${key}\tclosed without merging ${urls}`;
  if (partial) return `${key}\tmerged, partial so it stays open ${urls}`;
  return status === undefined ? `${key}\tmerged ${urls}` : `${key}\tmerged, moved to ${status} ${urls}`;
}

async function settle(deps: WorkerDeps, stored: StoredRun, pulls: PullRequest[], token: string): Promise<void> {
  const { record, dir } = stored;
  const merged = pulls.some((pull) => pull.state === "MERGED");
  const partial = merged && unmet(record.outcome);
  const urls = pulls.map((pull) => pull.url).join(" ");
  record.followUp = { repairs: record.followUp?.repairs ?? 0, state: merged ? "merged" : "closed" };
  const project = projectFor(deps.config, record.key);
  const statuses = project === null ? undefined : settingsFor(deps.config, project).statuses;
  const status = partial ? statuses?.partial : statuses?.done;
  if (merged && status !== undefined) await deps.jira.transitionTo(record.key, status);
  const fields = { pullRequests: record.pullRequests };
  emitFor(deps, record, merged ? "merged" : "closed", partial ? { ...fields, outcome: record.outcome } : fields);
  deps.io.out(settledLine(record.key, merged, partial, status, urls));
  for (const pull of pulls) deleteBranch(deps, record, pull, token);
  if (merged && !partial) recordMerged(deps.home, loadRuns(deps.home), record.key, record.pullRequests, deps.now());
  const note = partial ? `Merged: ${urls}\n\n${partialNote(record, status)}` : `Merged: ${urls}`;
  const body = merged ? note : `Closed without merging: ${urls}`;
  await deliver(deps, dir, record, [{ on: "issue", target: record.key, body }]);
}

const ALARM_EVENTS: Partial<Record<FollowUpState, EventType>> = {
  conflict: "conflict",
  "checks failing": "checks-failing"
};

function noteAlarm(deps: WorkerDeps, record: RunRecord, url: string, state: FollowUpState): boolean {
  const { [url]: known, ...others } = record.alarms ?? {};
  const type = ALARM_EVENTS[state];
  if (known === type) return false;
  if (type !== undefined) emitFor(deps, record, type, { pullRequest: url });
  const alarms = type === undefined ? others : { ...others, [url]: type };
  if (Object.keys(alarms).length > 0) record.alarms = alarms;
  else delete record.alarms;
  return true;
}

type FollowUpRead = { rows: FollowUpRow[]; read: Map<string, PullRead> };

export async function followUps(deps: WorkerDeps, apply: boolean): Promise<FollowUpRow[]> {
  return (await readFollowUps(deps, apply)).rows;
}

async function readFollowUps(deps: WorkerDeps, apply: boolean): Promise<FollowUpRead> {
  const token = deps.secrets.githubToken;
  if (token === null) return { rows: [], read: new Map() };
  const rows: FollowUpRow[] = [];
  const runs = openRuns(deps.home);
  const urls = runs.flatMap(({ record }) => record.pullRequests);
  const read = await settledPullRequests(deps, urls, token, apply ? UNKNOWN_READS : 1);
  for (const stored of runs) {
    const { record } = stored;
    const repairs = record.followUp?.repairs ?? 0;
    const needsHuman = record.followUp?.state === "needs-human";
    const project = projectFor(deps.config, record.key);
    const limit = project === null ? 0 : settingsFor(deps.config, project).repairs;
    const pulls = record.pullRequests.map((url) => pullOf(read, url));
    for (const pull of pulls) {
      const state = followUpState(pull, needsHuman);
      if (apply && state === "mergeability unknown") {
        log().warn("mergeability unknown", { run: record.id, key: record.key, pullRequest: pull.url });
        deps.io.out(`${record.key}\t${pull.url} ${state} after ${UNKNOWN_READS} reads, no repair this cycle`);
      }
      const repairable = (state === "conflict" || state === "checks failing") && repairs < limit;
      const summary = pull.title.replace(`${record.key}: `, "");
      rows.push({ run: record.id, key: record.key, url: pull.url, number: pull.number, summary, state, repairable });
      if (apply && noteAlarm(deps, record, pull.url, state)) saveRun(stored.dir, record);
    }
    if (apply && pulls.every((pull) => pull.state !== "OPEN")) await settle(deps, stored, pulls, token);
  }
  deps.onFollowUps?.(structuredClone(rows));
  return { rows, read };
}

function noteGap(deps: WorkerDeps, paused: Date): void {
  const resumed = deps.now();
  if (resumed.getTime() - paused.getTime() - deps.config.poll.every <= AWAY_MS) return;
  const [from, to] = [paused.toISOString(), resumed.toISOString()];
  log().warn(GAP_MESSAGE, { from, to });
  deps.io.out(
    `${GAP_MESSAGE}: nothing ran from ${resetTime(from)} to ${resetTime(to)}, the machine was asleep or the worker was suspended`
  );
}

async function settlingMeanwhile<T>(deps: WorkerDeps, work: Promise<T>): Promise<T> {
  const ended = Promise.allSettled([work]).then(() => true);
  const workEnded = async (): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const planned = deps.now();
    const interval = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), deps.config.poll.every);
    });
    const over = await Promise.race([interval, ended]);
    clearTimeout(timer);
    noteGap(deps, planned);
    return over;
  };
  const settling = (async () => {
    while (!(await workEnded())) {
      try {
        await followUps(deps, true);
      } catch (err) {
        log().warn("settling failed", { error: (err as Error).message });
      }
    }
  })();
  try {
    return await work;
  } finally {
    await settling;
  }
}

function authorArgs({ author }: Settings["git"]): string[] {
  return author === undefined ? [] : ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`];
}

function conflictedFiles(tree: string): string[] {
  return git(["diff", "--name-only", "--diff-filter=U"], tree)
    .split("\n")
    .filter((line) => line !== "");
}

function settleStampConflicts(tree: string, settings: Settings): string[] {
  const conflicted = conflictedFiles(tree);
  const docs = conflicted.filter((file) => file.endsWith(".md") && fs.existsSync(path.join(tree, file)));
  const settled = docs.filter((file) => {
    const text = settledStamps(fs.readFileSync(path.join(tree, file), "utf8"));
    if (text !== null) fs.writeFileSync(path.join(tree, file), text);
    return text !== null;
  });
  if (settled.length === 0) return conflicted;
  git(["add", "--", ...settled], tree);
  const left = conflictedFiles(tree);
  if (left.length === 0) git([...authorArgs(settings.git), "commit", "--quiet", "--no-edit", "--no-verify"], tree);
  return left;
}

function repairBrief(
  pull: PullRequest,
  original: string,
  conflicted: string[],
  handbackFile: string,
  settings: Settings
): string {
  const files = conflicted.length === 0 ? "none" : conflicted.map((file) => `- ${file}`).join("\n");
  const checks = pull.failing.length === 0 ? "none" : pull.failing.map((line) => `- ${line}`).join("\n");
  return [
    `# Repair ${pull.url}`,
    "",
    `The branch \`${pull.head}\` is checked out here with \`origin/${pull.base}\` merged into it, the merge left uncommitted when it conflicted.`,
    "Keep what the pull request set out to do and fit it to what changed on the base branch. Do not rebase, do not push.",
    "",
    bashRules(settings.claude.allowedTools),
    ...backgroundRules(settings.claude.allowedTools, settings.timeout),
    "",
    "## Conflicted files",
    "",
    files,
    "",
    "## Failing checks",
    "",
    checks,
    "",
    "## The original run",
    "",
    `The brief and the handback of the run that opened this pull request are in \`${original}\` (\`brief.md\`, \`handback.md\`).`,
    "",
    `Write what you did to \`${handbackFile}\`.`,
    ""
  ].join("\n");
}

function checkoutPull(
  deps: WorkerDeps,
  record: RunRecord,
  dir: string,
  shard: PresentShard,
  pull: PullRequest,
  worktrees: Worktree[],
  settings: Settings
): string {
  fetchShard(shard);
  const tree = path.join(dir, "tree");
  git(["worktree", "add", "--quiet", "-B", pull.head, tree, `${ORIGIN}${pull.head}`], shard.path);
  worktrees.push({ shard, tree, branch: pull.head, base: `${ORIGIN}${pull.head}`, pushed: true });
  record.worktrees = storedWorktrees(worktrees);
  persist(deps, dir, record);
  try {
    git([...authorArgs(settings.git), "merge", "--no-edit", `${ORIGIN}${pull.base}`], tree);
  } catch (err) {
    if (err instanceof MachineProblem) throw err;
  }
  return tree;
}

function unfinished(record: RunRecord, tree: string, outcome: Outcome, settings: Settings): string | null {
  const unstarted = machineFailure("claude", outcome);
  if (unstarted !== null) return environmentProblem(record, unstarted);
  if (outcome.timedOut) return `timed out after ${minutes(settings.timeout)}`;
  if (conflictedFiles(tree).length > 0) return "conflicts are left unresolved";
  if (fs.existsSync(git(["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"], tree))) {
    return "the merge was not committed";
  }
  return null;
}

function pushPull(deps: WorkerDeps, record: RunRecord, dir: string, worktree: Worktree, token: string): void {
  record.state = "pushing";
  persist(deps, dir, record);
  const auth = gitAuthEnv(worktree.shard.source.repo, { token });
  git(["push", "--quiet", "origin", worktree.branch], worktree.tree, auth);
}

async function attemptRepair(
  deps: WorkerDeps,
  record: RunRecord,
  dir: string,
  shard: PresentShard,
  pull: PullRequest,
  original: string,
  worktrees: Worktree[],
  token: string,
  settings: Settings
): Promise<string | null> {
  const tree = checkoutPull(deps, record, dir, shard, pull, worktrees, settings);
  const conflicted = settleStampConflicts(tree, settings);
  if (conflicted.length > 0 || pull.checks === "failing") {
    const failedSetup = await runSetup(deps, record, worktrees, settings);
    if (failedSetup !== null) return failedSetup;
    const briefFile = path.join(dir, "brief.md");
    const handbackFile = path.join(dir, "handback.md");
    fs.writeFileSync(briefFile, repairBrief(pull, original, conflicted, handbackFile, settings));
    const outcome = await runClaude(deps, record, dir, tree, repairPrompt(briefFile, handbackFile), settings, []);
    const problem = unfinished(record, tree, outcome, settings);
    if (problem !== null) return problem;
  }
  if (commitsOn(worktrees[0]) === 0) return "the repair made no commits";
  pushPull(deps, record, dir, worktrees[0], token);
  return null;
}

type Reviewed = { problem: string | null; handback: string };

async function attemptReview(
  deps: WorkerDeps,
  record: RunRecord,
  dir: string,
  shard: PresentShard,
  pull: PullRequest,
  review: Review,
  original: string,
  worktrees: Worktree[],
  token: string,
  settings: Settings
): Promise<Reviewed> {
  const tree = checkoutPull(deps, record, dir, shard, pull, worktrees, settings);
  const conflicted = settleStampConflicts(tree, settings);
  const failedSetup = await runSetup(deps, record, worktrees, settings);
  if (failedSetup !== null) return { problem: failedSetup, handback: "" };
  const briefFile = path.join(dir, "brief.md");
  const handbackFile = path.join(dir, "handback.md");
  const rules = [
    bashRules(settings.claude.allowedTools),
    ...backgroundRules(settings.claude.allowedTools, settings.timeout)
  ];
  fs.writeFileSync(briefFile, reviewBrief({ pull, review, conflicted, original, handbackFile, rules }));
  const outcome = await runClaude(deps, record, dir, tree, reviewPrompt(briefFile, handbackFile), settings, []);
  const handback = readHandback(handbackFile);
  const problem = unfinished(record, tree, outcome, settings);
  if (problem !== null) return { problem, handback: "" };
  if (handback === null) return { problem: "the review run wrote no handback", handback: "" };
  if (commitsOn(worktrees[0]) > 0) pushPull(deps, record, dir, worktrees[0], token);
  return { problem: null, handback };
}

async function noteRepair(deps: WorkerDeps, url: string, token: string, body: string, label?: string): Promise<void> {
  const env = { ...deps.env, GH_TOKEN: token };
  await runOrThrow(deps.run, "gh", ["pr", "comment", url, "--body", body], { env });
  if (label !== undefined) await deps.run("gh", ["pr", "edit", url, "--add-label", label], { env });
}

async function postOne(deps: WorkerDeps, comment: UnpostedComment): Promise<void> {
  if (comment.on === "issue") return await deps.jira.comment(comment.target, comment.body);
  if (comment.on === "link") return await deps.jira.remoteLink(comment.target, comment.url, comment.title);
  const token = deps.secrets.githubToken;
  if (token === null) throw new Error("set GH_TOKEN to comment on pull requests");
  await noteRepair(deps, comment.target, token, comment.body, comment.label);
}

async function postComments(deps: WorkerDeps, record: RunRecord, comments: UnpostedComment[] = []): Promise<void> {
  const unposted: UnpostedComment[] = [];
  for (const comment of [...(record.unposted ?? []), ...comments]) {
    try {
      await postOne(deps, comment);
    } catch (err) {
      const error = (err as Error).message;
      const what = comment.on === "link" ? `link ${comment.url} to ${comment.target}` : `comment on ${comment.target}`;
      unposted.push(comment);
      log().warn("comment not posted", { run: record.id, key: record.key, target: comment.target, error });
      deps.io.err(`globu-worker: could not ${what}, the next cycle tries again: ${error}`);
    }
  }
  if (unposted.length > 0) record.unposted = unposted;
  else delete record.unposted;
}

async function deliver(deps: WorkerDeps, dir: string, record: RunRecord, comments: UnpostedComment[]): Promise<void> {
  record.unposted = [...(record.unposted ?? []), ...comments];
  persist(deps, dir, record);
  await postComments(deps, record);
  persist(deps, dir, record);
}

async function postUnposted(deps: WorkerDeps): Promise<void> {
  for (const { dir, record } of loadRuns(deps.home)) {
    if (record.unposted === undefined) continue;
    await postComments(deps, record);
    saveRun(dir, record);
  }
}

function shardOf(url: string): PresentShard {
  const shard = registry().all.find((entry) => sameRepo(entry.source.repo, repoOf(url))) as PresentShard | undefined;
  if (shard === undefined) throw new Error(`no registered shard has the repository of ${url}`);
  return shard;
}

function childSettings(deps: WorkerDeps, original: RunRecord, shard: PresentShard): Settings {
  return settingsFor(deps.config, requireProject(deps.config, original.key), shard.id, original.profile);
}

type ChildKind = "repair" | "review";

function kindOf(record: RunRecord): ChildKind {
  return record.review === true ? "review" : "repair";
}

function childRun(
  deps: WorkerDeps,
  original: RunRecord,
  shard: PresentShard,
  url: string,
  identity: RunRecord["identity"],
  kind: ChildKind
) {
  const earlier = loadRuns(deps.home).filter(
    (stored) => stored.record.repairOf === original.id && kindOf(stored.record) === kind
  );
  const attempt = earlier.length + 1;
  const record = newRun(original.key, deps.now(), identity);
  record.id = newRunId(`${original.key}-${kind}-${attempt}`, deps.now());
  record.repairOf = original.id;
  if (kind === "review") record.review = true;
  record.shard = shard.id;
  if (original.profile !== undefined) record.profile = original.profile;
  record.pullRequests = [url];
  const dir = path.join(runsDir(deps.home), record.id);
  persist(deps, dir, record);
  return { record, dir, attempt };
}

export async function reviewPullRequest(
  deps: WorkerDeps,
  url: string,
  identity: RunRecord["identity"]
): Promise<RunRecord | null> {
  const token = deps.secrets.githubToken;
  if (token === null) throw new Error("set GH_TOKEN to act on reviews");
  const original = openRuns(deps.home).find(({ record }) => record.pullRequests.includes(url));
  if (original === undefined) throw new Error(`${url} is not a pull request of a handed-back run of this worker`);
  const shard = shardOf(url);
  const settings = childSettings(deps, original.record, shard);
  const pull = await readPullRequest(deps, url, token);
  if (pull.state !== "OPEN") throw new Error(`${url} is ${pull.state.toLowerCase()}, only an open one can be reviewed`);
  const review = await readReview(deps, url, token);
  if (review.inline.length === 0 && review.comments.length === 0) {
    deps.io.out(`${original.record.key}\tno review comments to answer on ${url}`);
    return null;
  }
  const { record, dir, attempt } = childRun(deps, original.record, shard, url, identity, "review");
  record.branch = pull.head;
  emitFor(deps, record, "review", {
    pullRequest: url,
    attempt,
    comments: review.inline.length + review.comments.length
  });
  const worktrees: Worktree[] = [];
  let reviewed: Reviewed;
  try {
    reviewed = await attemptReview(deps, record, dir, shard, pull, review, original.dir, worktrees, token, settings);
  } catch (err) {
    reviewed = { problem: failureOf(record, err), handback: "" };
  } finally {
    discard(dir, worktrees);
  }
  endRun(record, deps.now());
  const run = footer(record, deps.now());
  const { problem, handback } = reviewed;
  if (problem === null) {
    record.state = "handed-back";
    emitFor(deps, record, "reviewed", { pullRequest: url });
    await deliver(deps, dir, record, [
      { on: "pull", target: url, body: `${reviewedMark(review.readTo)}\n\n${handback}\n\n---\n\n${run}` },
      { on: "issue", target: record.key, body: `Acted on the review of ${url}.\n\n${handback}\n\n---\n\n${run}` }
    ]);
  } else {
    record.state = "released";
    record.reason = problem;
    emitFor(deps, record, "review-failed", { pullRequest: url, reason: problem });
    const body = `The Globu worker could not act on the review of ${url}: ${problem}. Nothing was pushed and its findings are still open.\n\n${run}`;
    await deliver(deps, dir, record, [
      { on: "pull", target: url, body },
      { on: "issue", target: record.key, body }
    ]);
  }
  persist(deps, dir, record);
  return record;
}

export async function repairPullRequest(
  deps: WorkerDeps,
  url: string,
  identity: RunRecord["identity"],
  known?: PullRequest
): Promise<RunRecord> {
  const token = deps.secrets.githubToken;
  if (token === null) throw new Error("set GH_TOKEN to repair pull requests");
  const original = openRuns(deps.home).find(({ record }) => record.pullRequests.includes(url));
  if (original === undefined) throw new Error(`no open run of the worker has ${url}`);
  const shard = shardOf(url);
  const settings = childSettings(deps, original.record, shard);
  const failures = original.record.followUp?.repairs ?? 0;
  const { record, dir, attempt } = childRun(deps, original.record, shard, url, identity, "repair");
  emitFor(deps, record, "repair", { pullRequest: url, attempt });
  const worktrees: Worktree[] = [];
  let problem: string | null;
  try {
    const pull = known ?? (await settledPullRequest(deps, url, token));
    record.branch = pull.head;
    problem = await attemptRepair(deps, record, dir, shard, pull, original.dir, worktrees, token, settings);
  } catch (err) {
    problem = failureOf(record, err);
  } finally {
    discard(dir, worktrees);
  }
  endRun(record, deps.now());
  const run = footer(record, deps.now());
  if (problem === null) {
    record.state = "handed-back";
    emitFor(deps, record, "repaired", { pullRequest: url });
    await deliver(deps, dir, record, [
      { on: "pull", target: url, body: `Repaired by the Globu worker.\n\n${run}` },
      { on: "issue", target: record.key, body: `Repaired ${url}.\n\n${run}` }
    ]);
  } else {
    record.state = "released";
    record.reason = problem;
    const repairs = record.environment ? failures : failures + 1;
    const exhausted = repairs >= settings.repairs;
    emitFor(deps, record, "repair-failed", { pullRequest: url, reason: problem, exhausted });
    const next = exhausted ? "It needs a person now." : "The worker will try again.";
    const body = `The Globu worker could not repair this pull request: ${problem}. ${next}\n\n${run}`;
    original.record.followUp = { repairs, state: exhausted ? "needs-human" : "open" };
    persist(deps, original.dir, original.record);
    await deliver(deps, dir, record, [
      { on: "pull", target: url, body, ...(exhausted ? { label: "needs-human" } : {}) },
      { on: "issue", target: record.key, body }
    ]);
    if (exhausted) await tell(deps, record, emitFor(deps, record, "needs-human", { pullRequest: url }));
  }
  persist(deps, dir, record);
  return record;
}

export function unserved(key: string): string {
  return `skipped, ${projectOf(key)} is not a project this worker serves`;
}

export function dryRunAction(config: WorkerConfig, candidate: Candidate): string {
  const { issue, project, shardId, problem } = candidate;
  if (project === null) return unserved(issue.key);
  if (problem !== null) return `would release: ${problem}`;
  const reg = registry();
  const shard = reg.all.find((entry) => entry.id === shardId) as PresentShard;
  const { failing, gating } = resolveIssue(issue, shard, reg);
  if (failing.length > 0) return `would release: ${failing.length} of ${gating.length} references missing`;
  const model = modelLine(config, candidate);
  const using = model === null ? "" : ` with ${model}`;
  return `would claim and run in ${shardId}${using} (${gating.length} references resolved)`;
}

export type ProjectHolds = {
  take(project: ServedProject): string | null;
  busy(project: ServedProject): string | null;
  release(): void;
};

export function projectHolds(deps: WorkerDeps, holder: string): ProjectHolds {
  const holds = new Map<string, Hold>();
  const taken = new Set<string>();
  const wanted = (project: ServedProject) => settingsFor(deps.config, project).exclusive;
  const holdOf = (project: ServedProject): Hold => {
    const known = holds.get(project.name);
    if (known !== undefined) return known;
    const names = wanted(project).filter((name) => !taken.has(name));
    const hold = exclusiveHold(names, lockDir(), holder, deps.now, deps.env);
    holds.set(project.name, hold);
    return hold;
  };
  return {
    take(project) {
      const held = holdOf(project).take();
      if (held === null) for (const name of wanted(project)) taken.add(name);
      return held;
    },
    busy: (project) => holdOf(project).busy(),
    release() {
      for (const hold of holds.values()) hold.release();
    }
  };
}

function nextDay(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

export function limitHold(deps: Pick<WorkerDeps, "config" | "home" | "env" | "now">): LimitHold | null {
  const { config, home } = deps;
  const now = deps.now();
  const spent = spentOn(loadRuns(home), now);
  if (spent >= config.limits.dayUsd) {
    const reason = `day cap of ${config.limits.dayUsd} USD reached (${spent.toFixed(2)} spent today)`;
    const detail = { capUsd: config.limits.dayUsd, spentUsd: spent };
    return { kind: "day cap", reason, line: `${reason}, claiming nothing`, until: nextDay(now), detail };
  }
  const limit = config.limits.subscription;
  const usage = overLimit(currentUsage(home, deps.env, now), limit);
  if (usage === null) return null;
  const reason = `subscription limit reached: ${holdReason(usage, limit)}`;
  const detail = { ...usage, percent: limit };
  return { kind: "subscription limit", reason, line: `${reason}, claiming nothing`, until: usage.resetsAt, detail };
}

export async function once(deps: WorkerDeps, options: OnceOptions = {}): Promise<OnceResult> {
  const holds = projectHolds(deps, "globu-worker");
  try {
    return await cycle(deps, options, holds);
  } finally {
    holds.release();
  }
}

async function cycle(deps: WorkerDeps, options: OnceOptions, holds: ProjectHolds): Promise<OnceResult> {
  const { config, jira, io, home } = deps;
  if (!deps.session) checkShards(config, home);
  const me = await jira.myself();
  const identity = { jira: `${me.displayName} (${me.accountId})`, github: null as string | null };
  const dryRun = options.dryRun === true;
  if (!dryRun) {
    await postUnposted(deps);
    await reconcile(deps, me);
    const pruned = pruneRuns(home, config.limits.keepRuns, deps.now());
    if (pruned.length > 0) emit("pruned", { runs: pruned, keep: config.limits.keepRuns }, deps.now());
    identity.github = await githubLogin(deps);
  }
  const say = (type: EventType, fields: Record<string, unknown>, said: Said = {}) =>
    emit(type, fields, deps.now(), { ...said, stored: !dryRun });
  const asked = options.repair ?? options.review;
  const hold = limitHold(deps);
  const said = options.hold?.current ?? null;
  if (options.hold !== undefined) options.hold.current = hold;
  if (hold !== null) {
    if (said?.line !== hold.line) {
      say("waiting", { ...hold.detail, limit: hold.kind }, { msg: `${hold.kind} reached`, level: "warn" });
      io.out(hold.line);
    }
    if (!dryRun && options.issue === undefined && asked === undefined) await followUps(deps, true);
    return { runs: [], plan: [] };
  }
  if (said !== null) {
    say("resumed", { limit: said.kind }, { msg: "hold over" });
    io.out(`the ${said.kind} no longer holds, claiming again`);
  }
  if (asked !== undefined) {
    const kind: ChildKind = options.repair === undefined ? "review" : "repair";
    const original = openRuns(home).find(({ record }) => record.pullRequests.includes(asked));
    const project = original === undefined ? null : projectFor(config, original.record.key);
    const held = project === null ? null : holds.take(project);
    if (held !== null) {
      io.out(`${kind} waiting on ${held}`);
      return { runs: [], plan: [] };
    }
    const record =
      kind === "repair"
        ? await repairPullRequest(deps, asked, identity)
        : await reviewPullRequest(deps, asked, identity);
    if (record === null) return { runs: [], plan: [] };
    io.out(describe(record));
    return { runs: [record], plan: [] };
  }
  const repaired: RunRecord[] = [];
  if (!dryRun && options.issue === undefined) {
    const { rows, read } = await readFollowUps(deps, true);
    for (const row of rows.filter((entry) => entry.repairable).slice(0, config.limits.concurrent)) {
      const held = holds.take(requireProject(config, row.key));
      if (held !== null) {
        io.out(`repairs waiting on ${held}`);
        break;
      }
      const current = await readPullRequest(deps, row.url, deps.secrets.githubToken as string).catch(
        (err: Error) => err
      );
      if (current instanceof Error) {
        log().warn("pull request not read", {
          run: row.run,
          key: row.key,
          pullRequest: row.url,
          reason: current.message
        });
        io.out(`${row.key}\t${row.url} could not be read, no repair this cycle`);
        continue;
      }
      if (current.state !== "OPEN") {
        io.out(`${row.key}\t${row.url} is no longer open, no repair`);
        continue;
      }
      const record = await repairPullRequest(deps, row.url, identity, pullOf(read, row.url));
      io.out(describe(record));
      repaired.push(record);
    }
    const open = rows.filter((row) => OPEN_FOLLOW_UPS.has(row.state)).length;
    if (open >= config.limits.openPullRequests) {
      say("waiting", { limit: "open pull requests", open, cap: config.limits.openPullRequests }, { msg: "holding" });
      io.out(`holding new issues: ${open} pull requests open, the cap is ${config.limits.openPullRequests}`);
      return { runs: repaired, plan: [] };
    }
  }
  const slots = config.limits.concurrent - repaired.length;
  const keys =
    options.issue === undefined
      ? prioritized(await jira.search(searchJql(config), SEARCH_LIMIT), config.jira.priorityLabel)
      : [options.issue];
  say("cycle", { dryRun, eligible: keys });
  const picked: (Claimed & { record: RunRecord })[] = [];
  const plan: PlanEntry[] = [];
  const stored = loadRuns(home);
  for (const key of keys) {
    if (picked.length >= slots) break;
    const issue = await jira.issue(key);
    const candidate = candidateOf(deps, issue);
    const { project } = candidate;
    const entry: PlanEntry = { key, summary: issue.summary, shard: candidate.shardId, action: "" };
    plan.push(entry);
    const waiting = waitingOn(deps, issue, stored);
    const unusable = deps.session && project !== null ? sessionProblem(deps, project) : null;
    if (project === null) {
      entry.action = unserved(key);
      log().info("skipped", { key, reason: "its project is not served" });
    } else if (unusable !== null) {
      entry.action = `skipped, ${unusable}`;
    } else if (options.issue === undefined && issue.assignee !== null) {
      entry.action = "skipped, already assigned";
    } else if (options.issue === undefined && waiting.length > 0) {
      entry.action = `waiting on ${waiting.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}`;
      entry.blockers = waiting.map(({ key: blocker, status, pullRequests }) => ({
        key: blocker,
        status,
        pullRequests
      }));
      say("waiting", { key, on: waiting.map((blocker) => blocker.key) });
    } else if (picked.filter((other) => other.shardId === candidate.shardId).length >= config.limits.perShard) {
      entry.action = `skipped, ${candidate.shardId} has a run already`;
    } else {
      const held = dryRun ? holds.busy(project) : holds.take(project);
      if (held !== null) {
        entry.action = `waiting on ${held}`;
        say("waiting", { key, on: held });
      } else if (dryRun) {
        entry.action = dryRunAction(config, candidate);
      } else {
        const record = newRun(key, deps.now(), identity);
        if (await claim(deps, issue, me, record.id)) {
          entry.action = "claimed";
          say("claimed", { key });
          picked.push({ ...candidate, project, record });
        } else {
          entry.action = "skipped, claimed by someone else";
        }
      }
    }
  }
  deps.onPlan?.(structuredClone(plan));
  if (keys.length === 0) io.out("nothing eligible");
  if (slots === 0) {
    const pulls = repaired.map(pullNumber).join(", ");
    for (const key of keys.slice(0, config.limits.concurrent)) {
      io.out(`${key}\twaiting on a slot, taken by the repair of ${pulls}`);
    }
  }
  for (const entry of plan) io.out(`${entry.key}\t${entry.action}`);
  const runs = await settlingMeanwhile(
    deps,
    Promise.all(
      picked.map(({ record, ...candidate }) => runOne(deps, candidate, record, path.join(runsDir(home), record.id)))
    )
  );
  for (const record of runs) io.out(describe(record));
  return { runs: [...repaired, ...runs], plan };
}

export function nextCycle(config: WorkerConfig, plan: PlanEntry[]): string {
  const { concurrent, perShard } = config.limits;
  const taken: PlanEntry[] = [];
  for (const entry of plan) {
    if (taken.length >= concurrent) break;
    if (!entry.action.startsWith("would ")) continue;
    if (taken.filter((other) => other.shard === entry.shard).length >= perShard) continue;
    taken.push(entry);
  }
  const keys = taken.length === 0 ? "nothing" : taken.map((entry) => entry.key).join(", ");
  return `next cycle takes ${keys} (limits.concurrent ${concurrent}, limits.perShard ${perShard})`;
}

export type LoopOptions = { sleep: (ms: number) => Promise<void>; stopped: () => boolean };

function interrupted(deps: WorkerDeps): boolean {
  emit("stopped", { reason: "interrupted", machine: false }, deps.now(), { msg: "stopped", level: "info" });
  return false;
}

export async function loop(deps: WorkerDeps, options: LoopOptions): Promise<boolean> {
  const hold: SaidHold = { current: null };
  for (;;) {
    try {
      const broken = (await once(deps, { hold })).runs.find((record) => record.environment);
      if (broken !== undefined) {
        const event = emitFor(deps, broken, "stopped", { reason: broken.reason, machine: true });
        deps.io.err(`globu-worker: stopping, the machine needs fixing first: ${broken.reason}`);
        const problem = await notify(deps, noticeOf(deps.config, event) as Notice);
        if (problem !== null) deps.io.err(`globu-worker: could not send the stopped notification: ${problem}`);
        return true;
      }
    } catch (err) {
      log().error("cycle failed", { error: (err as Error).message });
      deps.io.err(`globu-worker: ${(err as Error).message}`);
    }
    if (options.stopped()) return interrupted(deps);
    const paused = deps.now();
    await options.sleep(deps.config.poll.every);
    if (options.stopped()) return interrupted(deps);
    noteGap(deps, paused);
  }
}
