import fs from "node:fs";
import path from "node:path";
import { readManifestFile } from "../../globu-core/src/index.js";
import { loadWorkerConfig, type WorkerConfig, withSecretsFile, workerConfigPath } from "./config.js";
import { readEvents, STOPPED_EXIT, type WorkerEvent } from "./events.js";
import { isStale, type Lock, lockFile, readLock } from "./lock.js";
import { resetTime } from "./subscription.js";
import { limitHold } from "./worker.js";

export const HOME_LOCK = "worker";
export const HELD_EXIT = 75;
export const NOT_RUNNING_EXIT = STOPPED_EXIT;
export const UNKNOWN_EXIT = 1;

export type State = "claiming" | "held" | "unknown" | "not running";
export type StatusHold = { kind: string; reason: string; until: string | null; since?: string };
export type WorkerStatus = {
  home: string;
  state: State;
  running: boolean;
  lock: Lock | null;
  staleLock: Lock | null;
  projects: string[] | null;
  configError?: string;
  limitError?: string;
  lastCycle: string | null;
  holds: StatusHold[];
  stop: { time: string; reason: string; machine: boolean; key?: string } | null;
};
export type StatusDeps = { home: string; env: NodeJS.ProcessEnv; now: () => Date };

const OPEN_PULL_REQUESTS = "open pull requests";

function cycled(event: WorkerEvent): boolean {
  return event.type === "cycle" || (event.type === "waiting" && event.key === undefined);
}

function openPullRequestHold(last: WorkerEvent | undefined, lock: Lock | null): StatusHold | null {
  if (last === undefined || last.type !== "waiting" || last.limit !== OPEN_PULL_REQUESTS) return null;
  if (lock?.since !== undefined && last.time < lock.since) return null;
  const reason = `${last.open} pull requests open, the cap is ${last.cap}`;
  return { kind: OPEN_PULL_REQUESTS, reason, until: null, since: last.time };
}

function firstLine(err: unknown): string {
  return (err as Error).message.split("\n")[0];
}

function lastStop(events: WorkerEvent[]): WorkerStatus["stop"] {
  const stop = events.filter((event) => event.type === "stopped").at(-1);
  if (stop === undefined || events.some((event) => cycled(event) && event.seq > stop.seq)) return null;
  const found = { time: stop.time, reason: String(stop.reason), machine: stop.machine === true };
  return stop.key === undefined ? found : { ...found, key: stop.key };
}

export function workerStatus(deps: StatusDeps): WorkerStatus {
  const { home } = deps;
  const file = lockFile(home, HOME_LOCK);
  const present = fs.existsSync(file);
  const found = present ? readLock(file) : null;
  const stale = isStale(found);
  const running = present && !stale;
  const lock = running ? found : null;
  const events = readEvents(path.join(home, "logs"), { from: null });
  const cycles = events.filter(cycled);
  const holds: StatusHold[] = [];
  let config: WorkerConfig | null = null;
  let configError: string | undefined;
  let limitError: string | undefined;
  try {
    config = loadWorkerConfig(workerConfigPath(home), () => readManifestFile(path.join(home, "manifest.yaml")));
  } catch (err) {
    configError = firstLine(err);
  }
  if (config !== null) {
    try {
      const env = withSecretsFile(deps.env, home).env;
      const limit = limitHold({ config, home, env, now: deps.now });
      if (limit !== null) holds.push({ kind: limit.kind, reason: limit.reason, until: limit.until });
    } catch (err) {
      limitError = firstLine(err);
    }
  }
  const open = running ? openPullRequestHold(cycles.at(-1), lock) : null;
  if (open !== null) holds.push(open);
  const unknown = configError !== undefined || limitError !== undefined;
  const state: State = !running ? "not running" : holds.length > 0 ? "held" : unknown ? "unknown" : "claiming";
  return {
    home,
    state,
    running,
    lock,
    staleLock: stale ? found : null,
    projects: config === null ? null : config.projects.map((project) => project.name),
    ...(configError === undefined ? {} : { configError }),
    ...(limitError === undefined ? {} : { limitError }),
    lastCycle: cycles.at(-1)?.time ?? null,
    holds,
    stop: running ? null : lastStop(events)
  };
}

export function statusExit(status: WorkerStatus): number {
  if (status.state === "not running") return NOT_RUNNING_EXIT;
  if (status.state === "unknown") return UNKNOWN_EXIT;
  return status.state === "held" ? HELD_EXIT : 0;
}

function lockText(lock: Lock): string {
  const since = lock.since === undefined ? "" : ` since ${lock.since}`;
  return `${lock.holder ?? "another process"}, pid ${lock.pid} on ${lock.host}${since}`;
}

function holdText(hold: StatusHold): string {
  if (hold.until === null) return `${hold.kind}: ${hold.reason}, since ${hold.since}`;
  if (hold.kind === "day cap") return `${hold.reason}, it resets at ${resetTime(hold.until)}`;
  return hold.reason;
}

function workerLine(status: WorkerStatus): string {
  if (status.running) {
    return status.lock === null ? "running, worker.lock holds no readable lock" : `running ${lockText(status.lock)}`;
  }
  return status.staleLock === null
    ? "not running"
    : `not running, worker.lock of ${lockText(status.staleLock)} is stale`;
}

function verdict(status: WorkerStatus): string {
  if (status.state === "not running") return "not running";
  if (status.state === "claiming") return "cycling and claiming";
  if (status.state === "unknown") return "cycling, whether a limit holds it is unknown";
  const [first] = status.holds;
  return first.until === null
    ? `cycling, held by the ${first.kind}`
    : `cycling, held by the ${first.kind} until ${resetTime(first.until)}`;
}

export function statusLines(status: WorkerStatus): string[] {
  const projects = status.projects === null ? `unknown, ${status.configError}` : status.projects.join(", ");
  const lines = [
    `worker\t${workerLine(status)}`,
    `home\t${status.home}`,
    `projects\t${projects}`,
    `last cycle\t${status.lastCycle ?? "none in the logs"}`
  ];
  if (status.limitError !== undefined) lines.push(`limits\tunknown, ${status.limitError}`);
  for (const hold of status.holds) lines.push(`hold\t${holdText(hold)}`);
  if (status.stop !== null) {
    const why = status.stop.machine ? "for a machine problem" : "on a signal";
    lines.push(`stopped\t${status.stop.time} ${why}: ${status.stop.reason}`);
  }
  lines.push(verdict(status));
  return lines;
}
