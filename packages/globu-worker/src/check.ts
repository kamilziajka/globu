import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { gitAuthEnv, resolveAll } from "../../globu-core/src/index.js";
import { VERSION } from "../../knowledge-base/src/index.js";
import { LONGEST_TIMEOUT_MS } from "./claude.js";
import {
  DEFAULT_MODEL,
  defaultClaude,
  type FollowUpSettings,
  profilesFor,
  projectOf,
  scrubbedEnv,
  settingsFor,
  type WorkerConfig
} from "./config.js";
import { notStarted } from "./exec.js";
import { GLOBAL_IDENTITY, gitIdentity } from "./identity.js";
import { isStatusId, type JiraIssueType } from "./jira.js";
import { log, scrub } from "./logger.js";
import { deliveryShards, layoutOf, overrideNotes, searchJql } from "./projects.js";
import { isTerminal, loadRuns } from "./runs.js";
import { NO_SHELL, setupShell } from "./shell.js";
import { authorEnv, checkShards, type WorkerDeps } from "./worker.js";

export type Check = { name: string; ok: boolean; detail: string; short?: string; warn?: boolean };
type Found = { detail: string; short: string };

const CLAUDE_CHECK_TIMEOUT = 120_000;

export async function attempt(name: string, probe: () => Promise<string | Found> | string | Found): Promise<Check> {
  try {
    const found = await probe();
    const check = typeof found === "string" ? { name, ok: true, detail: found } : { name, ok: true, ...found };
    log().debug("check", check);
    return check;
  } catch (err) {
    const check = { name, ok: false, detail: (err as Error).message };
    log().warn("check", check);
    return check;
  }
}

export function checksLine(checks: Check[]): string {
  const mark = (check: Check) => (!check.ok ? "✖" : check.warn ? "!" : "✔");
  return checks.map((check) => `${mark(check)} ${check.name} ${check.short ?? ""}`.trimEnd()).join("   ");
}

export function formatCheck(check: Check): string {
  const word = !check.ok ? "FAIL" : check.warn ? "warn" : "ok  ";
  return `${word}  ${check.name}: ${check.detail}`;
}

const CLOCK_WARN_MS = 60_000;
const CLOCK_FAIL_MS = 600_000;
const CLOCK_DISTURBS =
  "which shifts the reset time of the subscription limit, the age of claim marks and the age of a branch against the run's start";

function skewText(skewMs: number): string {
  const seconds = Math.round(Math.abs(skewMs) / 1000);
  const amount = seconds < 120 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;
  return `${amount} ${skewMs < 0 ? "behind" : "ahead of"} Jira's`;
}

export function clockCheck(skewMs: number): Check {
  const off = Math.abs(skewMs);
  const detail = `the machine's clock is ${skewText(skewMs)}`;
  if (off <= CLOCK_WARN_MS) {
    const check = { name: "clock", ok: true, detail, short: "in sync" };
    log().debug("check", check);
    return check;
  }
  const short = skewText(skewMs).replace(/ Jira's$/, "");
  const check =
    off > CLOCK_FAIL_MS
      ? { name: "clock", ok: false, detail: `${detail}, ${CLOCK_DISTURBS}, set the clock or its time source` }
      : { name: "clock", ok: true, warn: true, detail: `${detail}, ${CLOCK_DISTURBS}`, short };
  log().warn("check", check);
  return check;
}

async function jiraProbe(deps: WorkerDeps, onSkew: (skewMs: number) => void): Promise<Found> {
  const me = await deps.jira.myself();
  const served = me.date === undefined ? Number.NaN : Date.parse(me.date);
  if (!Number.isNaN(served)) onSkew(deps.now().getTime() - served);
  const { config } = deps;
  const found = await deps.jira.search(searchJql(config), 1);
  const search = config.jira.jql === undefined ? "the generated search" : "the JQL";
  const matches = found.length === 0 ? "matches nothing now" : "matches issues";
  const detail = [`${config.jira.site} as ${me.displayName}, ${search} ${matches}`, ...overrideNotes(config)];
  return { detail: detail.join(", "), short: me.displayName };
}

async function githubProbe(deps: WorkerDeps): Promise<Found> {
  const token = deps.secrets.githubToken;
  if (token === null) throw new Error("set GH_TOKEN to push branches and open pull requests");
  const login = await deps.run("gh", ["api", "user", "--jq", ".login"], { env: { ...deps.env, GH_TOKEN: token } });
  if (login.code !== 0) throw new Error(`gh api user failed: ${login.stderr.trim()}`);
  const { shards } = resolveAll();
  const ids = deliveryShards(deps.config, shards);
  const targets = shards.filter((shard) => ids.includes(shard.id));
  for (const shard of targets) {
    const repo = shard.source.repo;
    if (repo === null) throw new Error(`shard "${shard.id}" has no repository URL, the worker cannot push to it`);
    const remote = await deps.run("git", ["ls-remote", "--heads", repo], {
      env: { ...deps.env, ...gitAuthEnv(repo, { token }, deps.env) }
    });
    if (remote.code !== 0) throw new Error(scrub(`cannot read ${repo} with GH_TOKEN: ${remote.stderr.trim()}`));
  }
  const name = login.stdout.trim();
  return { detail: `as ${name}, ${targets.length} repositories the worker delivers to readable`, short: name };
}

type LoadedPlugin = { name: string; version?: string; source?: string };
type InitEvent = {
  type: string;
  subtype?: string;
  skills?: string[];
  model?: string;
  plugins?: LoadedPlugin[];
  mcp_servers?: { name: string }[];
};
type ResultEvent = { type: string; is_error: boolean; result: string; total_cost_usd: number };

const PLUGIN = "globu";

const ClaudeSettings = z.object({
  hooks: z.record(z.string(), z.unknown()).default({}),
  permissions: z.object({ allow: z.array(z.string()).default([]) }).prefault({})
});

function claudeSettings(dir: string): z.infer<typeof ClaudeSettings> {
  try {
    return ClaudeSettings.parse(JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")));
  } catch {
    return ClaudeSettings.parse({});
  }
}

function outdatedPlugin(deps: WorkerDeps, plugin: LoadedPlugin): string {
  const { pluginDir } = defaultClaude(deps.config);
  const fix =
    pluginDir === undefined
      ? `update it with \`claude plugin marketplace update\` and \`claude plugin update ${plugin.source ?? plugin.name}\`, both with CLAUDE_CONFIG_DIR=${deps.claudeConfigDir}`
      : "point claude.pluginDir at the plugin of the worker's version";
  const where = pluginDir ?? deps.claudeConfigDir;
  return `the ${PLUGIN} plugin in ${where} is ${plugin.version} and the worker is ${VERSION}, ${fix}`;
}

function loadedWith(deps: WorkerDeps, init: InitEvent): string {
  const plugins = (init.plugins ?? []).map((plugin) => [plugin.name, plugin.version].filter(Boolean).join(" "));
  const servers = (init.mcp_servers ?? []).map((server) => server.name);
  const settings = claudeSettings(deps.claudeConfigDir);
  const hooks = Object.keys(settings.hooks);
  const { allow } = settings.permissions;
  const parts = [
    ...(plugins.length > 0 ? [`plugins ${plugins.join(", ")}`] : []),
    ...(servers.length > 0 ? [`MCP servers ${servers.join(", ")}`] : []),
    ...(hooks.length > 0 ? [`settings.json hooks on ${hooks.join(", ")}`] : []),
    ...(allow.length > 0
      ? [`${allow.length} settings.json allow rules on top of claude.allowedTools (${allow.join(", ")})`]
      : [])
  ];
  return parts.length === 0 ? "" : `, a run loads ${parts.join("; ")}`;
}

function longTimeouts(config: WorkerConfig): string[] {
  const named = config.projects.flatMap((project) =>
    [undefined, ...Object.keys(project.worker.shards ?? {})].map((shard) => ({
      where: shard === undefined ? `project ${project.name}` : `shard ${shard} of project ${project.name}`,
      timeout: settingsFor(config, project, shard).timeout
    }))
  );
  const over = named.filter(({ timeout }) => timeout > LONGEST_TIMEOUT_MS);
  if (over.length === 0) return [];
  const where = over.map(({ where, timeout }) => `${where} (${Math.round(timeout / 3_600_000)} hours)`).join(", ");
  const note = `the timeout of ${where} is above the ${LONGEST_TIMEOUT_MS} ms, about 596 hours, that Claude Code allows a background command, so a run there has to split work that takes longer`;
  log().warn("timeout above the background limit", { where });
  return [note];
}

function profilesProbe(config: WorkerConfig): Found {
  const { labelPrefix } = config.jira.profile;
  const lines = config.projects.map((project) => {
    const profiles = Object.entries(profilesFor(config, project));
    const empty = profiles.filter(([, profile]) => Object.keys(profile).length === 0).map(([name]) => name);
    if (empty.length > 0) {
      throw new Error(`project ${project.name}: the profile ${empty.join(" and ")} sets nothing, give it a model`);
    }
    const models = profiles.map(([name]) => {
      const { model } = settingsFor(config, project, undefined, name).claude;
      return `${labelPrefix}${name} ${model ?? DEFAULT_MODEL}`;
    });
    return `project ${project.name}: ${models.join(", ")}`;
  });
  const names = new Set(config.projects.flatMap((project) => Object.keys(profilesFor(config, project))));
  return { detail: lines.join("; "), short: `${names.size} profiles` };
}

async function claudeProbe(deps: WorkerDeps): Promise<Found> {
  const claude = defaultClaude(deps.config);
  const args = [
    "-p",
    "Reply with OK.",
    "--max-turns",
    "1",
    "--output-format",
    "stream-json",
    "--verbose",
    ...(claude.model === undefined ? [] : ["--model", claude.model]),
    ...(claude.pluginDir === undefined ? [] : ["--plugin-dir", claude.pluginDir])
  ];
  const result = await deps.run("claude", args, {
    cwd: deps.home,
    env: { ...scrubbedEnv(deps.env), GLOBU_HOME: deps.home, CLAUDE_CONFIG_DIR: deps.claudeConfigDir },
    timeoutMs: CLAUDE_CHECK_TIMEOUT
  });
  const events = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as InitEvent & ResultEvent);
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  const end = events.find((event) => event.type === "result");
  if (result.code !== 0 || end === undefined || end.is_error) {
    const reason = end === undefined ? result.stderr.trim() || `exit code ${result.code}` : end.result;
    throw new Error(`claude -p failed in ${deps.claudeConfigDir}: ${reason}`);
  }
  const skill = (init?.skills ?? []).find((name) => name === claude.skill || name.endsWith(`:${claude.skill}`));
  if (init === undefined || skill === undefined) {
    throw new Error(`the ${claude.skill} skill is not loaded, install the globu plugin or set claude.pluginDir`);
  }
  const plugin = (init.plugins ?? []).find((entry) => skill === `${entry.name}:${claude.skill}`);
  if (plugin?.name === PLUGIN && plugin.version !== undefined && plugin.version !== VERSION) {
    throw new Error(outdatedPlugin(deps, plugin));
  }
  const cost = end.total_cost_usd.toFixed(2);
  const model = init.model as string;
  const chosen = claude.model === undefined ? `${model} (the default, set claude.model to choose)` : model;
  return {
    detail: [
      `${chosen} answers in ${deps.claudeConfigDir} with the ${claude.skill} skill (${cost} USD)${loadedWith(deps, init)}`,
      ...longTimeouts(deps.config)
    ].join(", "),
    short: model
  };
}

function leftoverTrees(home: string): string[] {
  const trees = loadRuns(home)
    .filter(({ dir, record }) => isTerminal(record.state) && fs.existsSync(path.join(dir, "tree")))
    .map(({ dir }) => path.join(dir, "tree"));
  if (trees.length === 0) return [];
  const note = `settled runs left their worktree behind, delete ${trees.join(" and ")}`;
  log().warn("leftover trees", { trees });
  return [note];
}

function shardsProbe(deps: WorkerDeps): Found {
  checkShards(deps.config, deps.home);
  const ids = deliveryShards(deps.config, resolveAll().shards).join(", ");
  return { detail: [ids, ...leftoverTrees(deps.home)].join(", "), short: ids };
}

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PLAIN_NAME_RE = /^[\w.+-]+$/;
const LONG_PATHS = "core.longpaths is off, deep node_modules paths can fail: git config --global core.longpaths true";

function setupPrograms(config: WorkerConfig): string[] {
  const words = config.projects
    .flatMap((project) => Object.values(settingsFor(config, project).setup).flat())
    .map(
      (command) =>
        command
          .trim()
          .split(/\s+/)
          .find((word) => !ASSIGNMENT_RE.test(word)) ?? ""
    )
    .filter((word) => PLAIN_NAME_RE.test(word));
  return [...new Set(words)];
}

async function longPathsNote(deps: WorkerDeps): Promise<string[]> {
  const result = await deps.run("git", ["config", "--get", "core.longpaths"], { env: deps.env });
  return result.stdout.trim() === "true" ? [] : [LONG_PATHS];
}

async function setupProbe(deps: WorkerDeps): Promise<Found> {
  const platform = deps.platform ?? process.platform;
  const notes = platform === "win32" ? await longPathsNote(deps) : [];
  const programs = setupPrograms(deps.config);
  if (programs.length === 0) return { detail: ["no setup commands", ...notes].join(", "), short: "none" };
  const shell = setupShell(deps.env, platform);
  if (shell === null) throw new Error(NO_SHELL);
  const missing: string[] = [];
  for (const program of programs) {
    const result = await deps.run(shell, ["-c", 'command -v "$1"', "sh", program], {
      cwd: deps.home,
      env: { ...scrubbedEnv(deps.env), GLOBU_HOME: deps.home }
    });
    const start = notStarted(shell, result);
    if (start !== null) throw new Error(start);
    if (result.code !== 0) missing.push(program);
  }
  if (missing.length > 0) throw new Error(`${shell} cannot find ${missing.join(", ")} for the setup commands`);
  return { detail: [`${shell} finds ${programs.join(", ")}`, ...notes].join(", "), short: programs.join(", ") };
}

const NO_IDENTITY = `set git.author in the defaults of worker.yaml or in the project, or ${GLOBAL_IDENTITY}`;

async function gitProbe(deps: WorkerDeps): Promise<Found> {
  const { config } = deps;
  const { shards } = resolveAll();
  const identities = new Set<string>();
  const missing = new Set<string>();
  for (const project of config.projects) {
    const { targets, secondary } = layoutOf(project, shards);
    for (const id of new Set([...targets, ...secondary])) {
      const clone = shards.find((shard) => shard.id === id)?.path;
      const cwd = clone && fs.existsSync(clone) ? clone : deps.home;
      const env = { ...scrubbedEnv(deps.env), ...authorEnv(settingsFor(config, project, id).git) };
      const identity = await gitIdentity(deps.run, cwd, env);
      if (identity === null) missing.add(id);
      else identities.add(identity);
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `git has no author identity for the commits of a run in ${[...missing].join(", ")}: ${NO_IDENTITY}`
    );
  }
  if (identities.size === 0) return { detail: "no shard to commit in", short: "none" };
  const names = [...identities].map((identity) => identity.replace(/ <.*$/, ""));
  return { detail: `a run commits as ${[...identities].join(", ")}`, short: [...new Set(names)].join(", ") };
}

const FOLLOW_UP_PERMISSIONS: Record<string, string> = { CREATE_ISSUES: "Create issues", LINK_ISSUES: "Link issues" };
const PROJECT_SAMPLE = 50;

type FollowUpTarget = { key: string; settings: FollowUpSettings };

function followUpSettings(config: WorkerConfig): { jira: string | null; settings: FollowUpSettings }[] {
  return config.projects.flatMap((project) => {
    const settings = settingsFor(config, project).followUps;
    return settings === undefined ? [] : [{ jira: project.jira, settings }];
  });
}

async function followUpTargets(deps: WorkerDeps): Promise<FollowUpTarget[]> {
  const { config } = deps;
  const entries = followUpSettings(config);
  const named = entries.flatMap(({ jira, settings }) => (jira === null ? [] : [{ key: jira, settings }]));
  const rest = entries.find((entry) => entry.jira === null);
  if (rest === undefined) return named;
  const hits = await deps.jira.search(searchJql(config), PROJECT_SAMPLE);
  const served = new Set(config.projects.map((project) => project.jira));
  const found = [...new Set(hits.map((hit) => projectOf(hit.key)))].filter((key) => !served.has(key));
  const sampled = found.map((key) => ({ key, settings: rest.settings }));
  return [...named, ...sampled].sort((a, b) => a.key.localeCompare(b.key));
}

async function followUpProject(deps: WorkerDeps, { key: project, settings }: FollowUpTarget): Promise<JiraIssueType> {
  const wanted = settings.issueType;
  const [types, granted] = await Promise.all([
    deps.jira.issueTypes(project),
    deps.jira.permissions(project, Object.keys(FOLLOW_UP_PERMISSIONS))
  ]);
  const type = types.find((candidate) => (isStatusId(wanted) ? candidate.id : candidate.name) === wanted);
  if (type === undefined) {
    const names = types.map((candidate) => `${candidate.name} (${candidate.id})`).join(", ") || "none";
    throw new Error(`${project} has no issue type "${wanted}", available: ${names}`);
  }
  const missing = Object.keys(FOLLOW_UP_PERMISSIONS).filter((key) => !granted[key]);
  if (missing.length > 0) {
    const names = missing.map((key) => FOLLOW_UP_PERMISSIONS[key]).join(" and ");
    const noun = missing.length === 1 ? "permission" : "permissions";
    throw new Error(`the worker's Jira user lacks the ${names} ${noun} in ${project}`);
  }
  return type;
}

async function linkTypesProbe(deps: WorkerDeps, linkTypes: string[]): Promise<void> {
  const names = await deps.jira.linkTypes();
  const missing = linkTypes.filter((linkType) => !names.includes(linkType));
  if (missing.length > 0) {
    const quoted = missing.map((linkType) => `"${linkType}"`).join(", ");
    throw new Error(`Jira has no link type ${quoted}, available: ${names.join(", ") || "none"}`);
  }
}

async function followUpsProbe(deps: WorkerDeps): Promise<Found> {
  const targets = await followUpTargets(deps);
  const linkTypes = [...new Set(followUpSettings(deps.config).map(({ settings }) => settings.linkType))];
  const [link, ...types] = await Promise.allSettled([
    linkTypesProbe(deps, linkTypes),
    ...targets.map((target) => followUpProject(deps, target))
  ]);
  const failed = [link, ...types].flatMap((result) =>
    result.status === "rejected" ? [(result.reason as Error).message] : []
  );
  if (failed.length > 0) throw new Error(failed.join("; "));
  const found = (types as PromiseFulfilledResult<JiraIssueType>[]).map((result) => result.value);
  const projects = targets.map((target) => target.key);
  const resolved = found.map((type, index) => `${type.name} (${type.id}) in ${projects[index]}`);
  const parts =
    projects.length === 0
      ? ["issue type and permissions not checked, the JQL matches no issue now and issueType names no project"]
      : [`issue type ${resolved.join(", ")}`, `Create issues and Link issues granted in ${projects.join(", ")}`];
  const names = [...new Set(found.map((type) => type.name))];
  return {
    detail: [...parts, `link type ${linkTypes.join(", ")}`].join(", "),
    short: [...names, ...linkTypes].join(", ")
  };
}

export const CHECK_NAMES = ["shards", "setup", "git", "jira", "follow-ups", "github", "profiles", "claude"];

export function checkNames(config: WorkerConfig): string[] {
  return followUpSettings(config).length === 0 ? CHECK_NAMES.filter((name) => name !== "follow-ups") : CHECK_NAMES;
}

export async function checkAccess(deps: WorkerDeps, onCheck: (check: Check) => void = () => {}): Promise<Check[]> {
  let skew: number | null = null;
  const probes: Record<string, () => Promise<Found> | Found> = {
    shards: () => shardsProbe(deps),
    setup: () => setupProbe(deps),
    git: () => gitProbe(deps),
    jira: () =>
      jiraProbe(deps, (ms) => {
        skew = ms;
      }),
    "follow-ups": () => followUpsProbe(deps),
    github: () => githubProbe(deps),
    profiles: () => profilesProbe(deps.config),
    claude: () => claudeProbe(deps)
  };
  const results = await Promise.all(
    checkNames(deps.config).map(async (name) => {
      const check = await attempt(name, probes[name]);
      onCheck(check);
      if (name !== "jira" || skew === null) return [check];
      const clock = clockCheck(skew);
      onCheck(clock);
      return [check, clock];
    })
  );
  return results.flat();
}
