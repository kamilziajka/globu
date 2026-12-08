import {
  ATTENTION_EXIT,
  concerns,
  day,
  FOLLOW_MS,
  formatEvent,
  MERGE_EXIT,
  RELEASED_EXIT,
  STOPPED_EXIT,
  storedEvents,
  type WatchDeps,
  type WorkerEvent
} from "./events.js";
import { type HandbackOutcome, unmet } from "./handback.js";

export type SetState =
  | "unseen"
  | "running"
  | "queued"
  | "waiting"
  | "handed-back"
  | "checks-failing"
  | "attention"
  | "released"
  | "merged"
  | "partial"
  | "closed";

export type SetEntry = {
  key: string;
  state: SetState;
  pullRequests: string[];
  on?: string[] | string;
  reason?: string;
  pullRequest?: string;
};

export type SetSummary = { issues: SetEntry[]; held: boolean; merge: string[] };
export type SetOptions = { since?: number; issues: string[]; json: boolean };

const RUNNING = new Set(["claimed", "setup", "running", "pushing", "repair", "review"]);
const BACK_IN_REVIEW = new Set(["repaired", "reviewed", "review-failed"]);
const ATTENTION = new Set(["conflict", "needs-human"]);
const DONE = new Set<SetState>(["merged", "closed"]);

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

export function applyEvent(entry: SetEntry, event: WorkerEvent): void {
  const { type } = event;
  if (RUNNING.has(type)) entry.state = "running";
  else if (type === "waiting") {
    entry.state = Array.isArray(event.on) ? "waiting" : "queued";
    entry.on = Array.isArray(event.on) ? strings(event.on) : String(event.on);
  } else if (type === "handed-back") {
    entry.state = "handed-back";
    entry.pullRequests = strings(event.pullRequests);
  } else if (BACK_IN_REVIEW.has(type)) entry.state = "handed-back";
  else if (type === "checks-failing" || (type === "repair-failed" && event.exhausted !== true))
    entry.state = "checks-failing";
  else if (ATTENTION.has(type) || type === "repair-failed") {
    entry.state = "attention";
    entry.pullRequest = String(event.pullRequest);
  } else if (type === "released") {
    entry.state = "released";
    entry.reason = String(event.reason);
  } else if (type === "merged" && unmet(event.outcome as HandbackOutcome)) entry.state = "partial";
  else if (type === "merged" || type === "closed") entry.state = type;
}

function waitedOn(entries: SetEntry[]): Set<string> {
  return new Set(entries.flatMap((entry) => (entry.state === "waiting" ? strings(entry.on) : [])));
}

function heldKeys(entries: SetEntry[]): Set<string> {
  const held = new Set(entries.filter((entry) => entry.state === "handed-back").map((entry) => entry.key));
  const waiting = entries.filter((entry) => entry.state === "waiting");
  let grown = true;
  while (grown) {
    grown = false;
    for (const entry of waiting) {
      if (held.has(entry.key) || !strings(entry.on).every((key) => held.has(key))) continue;
      held.add(entry.key);
      grown = true;
    }
  }
  return held;
}

export function summarize(entries: SetEntry[]): SetSummary {
  const open = entries.filter((entry) => !DONE.has(entry.state));
  const holding = heldKeys(open);
  const held = open.some((entry) => entry.state === "handed-back") && open.every((entry) => holding.has(entry.key));
  const blockers = waitedOn(entries);
  const merge = open
    .filter((entry) => entry.state === "handed-back")
    .sort((a, b) => Number(blockers.has(b.key)) - Number(blockers.has(a.key)))
    .map((entry) => entry.key);
  return { issues: entries.map((entry) => ({ ...entry })), held, merge };
}

function entryLine(entry: SetEntry): string {
  const { key } = entry;
  switch (entry.state) {
    case "unseen":
      return `${key} not seen by the worker yet`;
    case "running":
      return `${key} running`;
    case "queued":
      return `${key} queued behind ${entry.on}`;
    case "waiting":
      return `${key} waiting on ${strings(entry.on).join(", ")}`;
    case "handed-back":
      return `${key} handed back, waiting for your merge: ${entry.pullRequests.join(" ")}`;
    case "checks-failing":
      return `${key} checks failing, the worker repairs it`;
    case "attention":
      return `${key} needs a person: ${entry.pullRequest}`;
    case "released":
      return `${key} released: ${entry.reason}`;
    case "merged":
      return `${key} merged`;
    case "partial":
      return `${key} merged as partial, the issue stays open`;
    case "closed":
      return `${key} closed without a merge`;
  }
}

export function summaryLines(summary: SetSummary): string[] {
  const lines = summary.issues.map(entryLine);
  if (summary.held) lines.push(`held only by merges, merge in this order: ${summary.merge.join(", ")}`);
  return lines;
}

function outcome(event: WorkerEvent, entries: SetEntry[], wasHeld: boolean): number | null {
  if (event.type === "stopped") return STOPPED_EXIT;
  if (event.type === "released") return RELEASED_EXIT;
  if (ATTENTION.has(event.type)) return ATTENTION_EXIT;
  if (entries.every((entry) => DONE.has(entry.state))) return 0;
  if (!wasHeld && summarize(entries).held) return MERGE_EXIT;
  return null;
}

export async function watchSet(deps: WatchDeps, options: SetOptions): Promise<number> {
  const entries: SetEntry[] = options.issues.map((key) => ({ key, state: "unseen", pullRequests: [] }));
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  let since = options.since ?? 0;
  let from = options.since === undefined ? day(deps.now().toISOString()) : null;
  let applied = 0;
  const finish = (code: number) => {
    const summary = summarize(entries);
    if (options.json) deps.out(JSON.stringify({ summary }));
    else for (const line of summaryLines(summary)) deps.out(line);
    return code;
  };
  for (;;) {
    const stored = storedEvents(deps.logs, from);
    const last = stored.at(-1);
    if (last !== undefined) from = day(last.time);
    for (const event of stored.filter((each) => each.seq > applied && concerns(each, options.issues))) {
      applied = event.seq;
      const wasHeld = summarize(entries).held;
      const entry = event.key === undefined ? undefined : byKey.get(event.key);
      if (entry !== undefined) applyEvent(entry, event);
      if (event.seq <= since) continue;
      since = event.seq;
      deps.out(options.json ? JSON.stringify(event) : formatEvent(event));
      const code = outcome(event, entries, wasHeld);
      if (code !== null) return finish(code);
    }
    if (deps.stopped()) return finish(0);
    await deps.wait(FOLLOW_MS);
  }
}
