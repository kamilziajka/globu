import fs from "node:fs";
import path from "node:path";
import { type Fields, type Level, log } from "./logger.js";

export const EVENT_TYPES = [
  "cycle",
  "claimed",
  "waiting",
  "resumed",
  "setup",
  "running",
  "pushing",
  "handed-back",
  "released",
  "conflict",
  "checks-failing",
  "merged",
  "closed",
  "branch-deleted",
  "repair",
  "repaired",
  "repair-failed",
  "review",
  "reviewed",
  "review-failed",
  "needs-human",
  "stopped",
  "pruned",
  "notify-failed"
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type WorkerEvent = Fields & { seq: number; time: string; type: EventType; key?: string; run?: string };
export type Said = { msg?: string; level?: Level; stored?: boolean };
export type Sequence = () => number;
export type Listener = (event: WorkerEvent) => void;

const MESSAGES: Partial<Record<EventType, string>> = {
  "handed-back": "handed back",
  "branch-deleted": "branch deleted",
  "repair-failed": "repair failed",
  "review-failed": "review failed",
  "notify-failed": "notify failed",
  stopped: "stopping"
};
const EVENT_LEVELS: Partial<Record<EventType, Level>> = {
  "repair-failed": "warn",
  "review-failed": "warn",
  "notify-failed": "warn",
  stopped: "error"
};
const SEQUENCE_FILE = "events.seq";
const LOG_PREFIX = "worker-";
const LOG_SUFFIX = ".log";

export const FOLLOW_MS = 1000;
export const RELEASED_EXIT = 10;
export const ATTENTION_EXIT = 11;
export const MERGE_EXIT = 12;
export const STOPPED_EXIT = 69;
export const OUTCOME_TYPES: EventType[] = ["handed-back", "released", "stopped", "needs-human", "conflict"];
const EXIT_CODES: Partial<Record<EventType, number>> = {
  released: RELEASED_EXIT,
  "needs-human": ATTENTION_EXIT,
  conflict: ATTENTION_EXIT,
  "checks-failing": ATTENTION_EXIT,
  stopped: STOPPED_EXIT
};

export function memorySequence(): Sequence {
  let last = 0;
  return () => {
    last += 1;
    return last;
  };
}

export function fileSequence(home: string): Sequence {
  const file = path.join(home, SEQUENCE_FILE);
  let last = 0;
  return () => {
    const stored = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) || 0 : 0;
    last = Math.max(last, stored) + 1;
    fs.mkdirSync(home, { recursive: true });
    const draft = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(draft, `${last}\n`);
    fs.renameSync(draft, file);
    return last;
  };
}

let sequence: Sequence = memorySequence();
const listeners = new Set<Listener>();

export function setSequence(next: Sequence): void {
  sequence = next;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emit(type: EventType, fields: Fields, now: Date, said: Said = {}): WorkerEvent | null {
  const level = said.level ?? EVENT_LEVELS[type] ?? "info";
  const msg = said.msg ?? MESSAGES[type] ?? type;
  if (said.stored === false) {
    log()[level](msg, fields);
    return null;
  }
  const event = { ...fields, seq: sequence(), time: now.toISOString(), type } as WorkerEvent;
  log()[level](msg, fields, { seq: event.seq, type });
  for (const listener of listeners) listener(event);
  return event;
}

export function parseTypes(value: string): EventType[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of names) {
    if (!(EVENT_TYPES as readonly string[]).includes(name)) {
      throw new Error(`unknown event type "${name}", use ${EVENT_TYPES.join(", ")}`);
    }
  }
  return names as EventType[];
}

export function parseSince(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`invalid sequence number "${value}"`);
  return Number(value);
}

function eventOf(line: string): WorkerEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const { level, msg, ...event } = (parsed ?? {}) as Fields;
  return typeof event.seq === "number" && typeof event.type === "string" ? (event as WorkerEvent) : null;
}

export type EventQuery = { since?: number; issues?: string[]; from: string | null };

export function day(date: string): string {
  return date.slice(0, 10);
}

export function parseIssues(value: string): string[] {
  const keys = value
    .split(",")
    .map((key) => key.trim())
    .filter((key) => key !== "");
  if (keys.length === 0) throw new Error(`no issue key in "${value}"`);
  return [...new Set(keys)];
}

export function storedEvents(logs: string, from: string | null): WorkerEvent[] {
  if (!fs.existsSync(logs)) return [];
  const first = from === null ? "" : `${LOG_PREFIX}${from}${LOG_SUFFIX}`;
  return fs
    .readdirSync(logs)
    .filter((name) => name.startsWith(LOG_PREFIX) && name.endsWith(LOG_SUFFIX) && name >= first)
    .sort()
    .flatMap((name) => fs.readFileSync(path.join(logs, name), "utf8").split("\n"))
    .flatMap((line) => eventOf(line) ?? [])
    .sort((a, b) => a.seq - b.seq);
}

export function concerns(event: WorkerEvent, issues: string[] | undefined): boolean {
  return issues === undefined || event.type === "stopped" || (event.key !== undefined && issues.includes(event.key));
}

function matching(events: WorkerEvent[], since: number | undefined, issues: string[] | undefined): WorkerEvent[] {
  return events.filter((event) => event.seq > (since ?? 0)).filter((event) => concerns(event, issues));
}

export function readEvents(logs: string, query: EventQuery): WorkerEvent[] {
  return matching(storedEvents(logs, query.from), query.since, query.issues);
}

function valueText(value: unknown): string {
  return typeof value === "string" && /^\S+$/.test(value) ? value : JSON.stringify(value);
}

export function formatEvent(event: WorkerEvent): string {
  const { seq, time, type, key, run, ...fields } = event;
  const details = Object.entries(fields).map(([name, value]) => `${name}=${valueText(value)}`);
  return [seq, time, key ?? "-", type, ...details].join(" ");
}

export type WatchOptions = { since?: number; issues?: string[]; follow: boolean; until: EventType[]; json: boolean };
export type WatchDeps = {
  logs: string;
  now: () => Date;
  out: (line: string) => void;
  wait: (ms: number) => Promise<void>;
  stopped: () => boolean;
};

export async function watchEvents(deps: WatchDeps, options: WatchOptions): Promise<number> {
  let since = options.since;
  let from = options.since === undefined ? day(deps.now().toISOString()) : null;
  for (;;) {
    const stored = storedEvents(deps.logs, from);
    const last = stored.at(-1);
    if (last !== undefined) from = day(last.time);
    for (const event of matching(stored, since, options.issues)) {
      deps.out(options.json ? JSON.stringify(event) : formatEvent(event));
      since = event.seq;
      if (options.until.includes(event.type)) return EXIT_CODES[event.type] ?? 0;
    }
    if (!options.follow || deps.stopped()) return 0;
    await deps.wait(FOLLOW_MS);
  }
}
