import { CLAUDE_SECRET_VARIABLES, scrubbedEnv, type WorkerConfig } from "./config.js";
import { emit, type WorkerEvent } from "./events.js";
import { notStarted, type Runner } from "./exec.js";
import { log, tail } from "./logger.js";
import { outcomeNotes } from "./outcome-check.js";
import { NO_SHELL, setupShell } from "./shell.js";

export type NotifyEvent = "handed-back" | "released" | "needs-human" | "stopped";
export type Notice = { event: NotifyEvent; key: string; url: string; message: string };
export type NotifyDeps = {
  config: WorkerConfig;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  run: Runner;
  home: string;
  now: () => Date;
};

const LINE_LIMIT = 160;

export function oneLine(text: string): string {
  const first = text.split("\n")[0];
  return first.length < text.length || first.length > LINE_LIMIT ? `${first.slice(0, LINE_LIMIT)} …` : first;
}

export function issueUrl(config: WorkerConfig, key: string): string {
  return `${config.jira.site.replace(/\/+$/, "")}/browse/${key}`;
}

export function noticeOf(config: WorkerConfig, event: WorkerEvent): Notice | null {
  const key = event.key as string;
  if (event.type === "handed-back") {
    const pulls = event.pullRequests as string[];
    const met = outcomeNotes(event.outcome, event.check)
      .map((note) => `, ${note}`)
      .join("");
    return { event: event.type, key, url: pulls[0], message: `${key} handed back${met}: ${pulls.join(" ")}` };
  }
  if (event.type === "released" && event.environment !== true) {
    const message = `${key} released: ${oneLine(event.reason as string)}`;
    return { event: event.type, key, url: issueUrl(config, key), message };
  }
  if (event.type === "needs-human") {
    const url = event.pullRequest as string;
    return { event: event.type, key, url, message: `${key} needs a person: ${url}` };
  }
  if (event.type === "stopped" && event.machine === true) {
    const message = `globu-worker stopped, the machine needs fixing first: ${oneLine(event.reason as string)}`;
    return { event: event.type, key, url: issueUrl(config, key), message };
  }
  return null;
}

function notifyEnv(env: NodeJS.ProcessEnv, notice: Notice): NodeJS.ProcessEnv {
  const copy = scrubbedEnv(env);
  for (const name of CLAUDE_SECRET_VARIABLES) delete copy[name];
  return {
    ...copy,
    GLOBU_EVENT: notice.event,
    GLOBU_ISSUE: notice.key,
    GLOBU_URL: notice.url,
    GLOBU_MESSAGE: notice.message
  };
}

async function attempt(deps: NotifyDeps, command: string, notice: Notice): Promise<string | null> {
  const shell = setupShell(deps.env, deps.platform ?? process.platform);
  if (shell === null) return NO_SHELL;
  const result = await deps.run(shell, ["-c", command, "globu-worker", notice.event, notice.key, notice.url], {
    cwd: deps.home,
    env: notifyEnv(deps.env, notice),
    timeoutMs: deps.config.notify.timeout
  });
  if (result.timedOut) return "timed out";
  if (result.code === 0) return null;
  return notStarted(shell, result) ?? `exited with ${result.code}: ${tail(result.stderr.trim())}`;
}

/** Runs notify.command for the notice: null when it ran or none is set, otherwise why it could not. */
export async function notify(deps: NotifyDeps, notice: Notice): Promise<string | null> {
  const { command } = deps.config.notify;
  if (command === undefined) return null;
  const fields = { event: notice.event, key: notice.key, url: notice.url };
  let problem: string | null;
  try {
    problem = await attempt(deps, command, notice);
  } catch (err) {
    problem = (err as Error).message;
  }
  if (problem === null) log().info("notified", fields);
  else emit("notify-failed", { ...fields, error: problem }, deps.now());
  return problem;
}
