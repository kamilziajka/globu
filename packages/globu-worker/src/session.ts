import type { WorkerEvent } from "./events.js";
import { outcomeNotes } from "./outcome-check.js";
import type { FollowUpState } from "./pulls.js";
import type { RunRecord, RunState } from "./runs.js";
import { branch, clip, gray, green, red, trunk } from "./tui.js";
import type { FollowUpRow, PlanEntry } from "./worker.js";

export type Repair = { id: string; outcome: string };
export type Pull = { url: string; name: string; state: FollowUpState; repairable: boolean; repairs: Repair[] };
export type Linked = { key: string; kind: "follow-up" | "blocker"; status: string; pullRequests: string[] };
export type Message = { slot: string; time: string; text: string };
export type Issue = {
  key: string;
  summary: string;
  state: string;
  detail: string;
  order: number;
  pulls: Pull[];
  linked: Linked[];
  messages: Message[];
};
export type Target = { id: string; key: string; action: "run" | "repair" | null; url?: string };
export type TreeView = { header: string; footer: string; selected?: string | null; opened?: Map<string, boolean> };
export type SessionList = {
  plan(entries: PlanEntry[], now: Date): string[];
  run(record: RunRecord): string[];
  followUps(entries: FollowUpRow[]): string[];
  event(event: WorkerEvent): string[];
  issues(): Issue[];
  pulls(): Pull[];
  targets(view: TreeView): Target[];
};

const RUN_STATES: Record<RunState, string> = {
  claimed: "preparing",
  resolving: "preparing",
  prepared: "preparing",
  running: "running",
  pushing: "pushing",
  "handed-back": "handed back",
  released: "released"
};
const REPAIR_OUTCOMES: Partial<Record<RunState, string>> = { "handed-back": "repaired", released: "failed" };
const BUSY = new Set(["preparing", "running", "pushing"]);
const ALARM = new Set(["conflict", "checks failing", "needs human"]);
const CLOSED = new Set(["merged", "closed"]);
export const OPEN_PULL_STATES = new Set([
  "in review",
  "conflict",
  "checks failing",
  "needs human",
  "mergeability unknown"
]);
const SETUP_MARKS: Record<string, string> = { started: "…", ok: "✔", failed: "✖", "timed out": "✖ timed out" };
const SUMMARY_WIDTH = 48;
const MESSAGES = 2;
const QUESTION = "question";
const QUESTION_SLOT = /^question$/;
const PROGRESS_SLOTS = /^(setup:|running$)/;

export function pullName(url: string): string {
  const parts = url.split(/[\\/]/);
  return `${parts.at(-3)}#${parts.at(-1)}`;
}

function clock(time: string): string {
  return time.slice(11, 16);
}

function planRow(entry: PlanEntry): { state: string; detail: string } {
  const { action } = entry;
  if (action.startsWith("would claim and run in ")) {
    return { state: "available", detail: action.slice("would claim and run in ".length) };
  }
  if (action.startsWith("would release: "))
    return { state: "not ready", detail: action.slice("would release: ".length) };
  if (action === "claimed") return { state: "preparing", detail: "" };
  if (action.startsWith("waiting on ")) return { state: "waiting", detail: "" };
  return { state: "skipped", detail: action.replace(/^skipped, /, "") };
}

function reviewState(issue: Issue): string {
  const alarm = issue.pulls.find((pull) => ALARM.has(pull.state));
  if (alarm !== undefined) return alarm.state;
  if (issue.pulls.some((pull) => !CLOSED.has(pull.state))) return "in review";
  return issue.pulls.some((pull) => pull.state === "merged") ? "merged" : "closed";
}

function asked(issue: Issue): boolean {
  return issue.messages.some((message) => message.slot === QUESTION);
}

function needsOwner(issue: Issue): boolean {
  return issue.pulls.some((pull) => ALARM.has(pull.state)) || (issue.state === "released" && asked(issue));
}

function settled(issue: Issue): boolean {
  return CLOSED.has(issue.state) || (issue.state === "released" && !asked(issue));
}

function urgency(issue: Issue): number {
  if (needsOwner(issue)) return 0;
  if (BUSY.has(issue.state)) return 1;
  if (settled(issue)) return 6;
  const at = ["in review", "handed back", "available", "waiting"].indexOf(issue.state);
  return at === -1 ? 5 : Math.max(at, 1) + 1;
}

function setMessage(issue: Issue, slot: string, time: string, text: string): string[] {
  if (issue.messages.some((message) => message.slot === slot && message.text === text)) return [];
  const all = [...issue.messages.filter((message) => message.slot !== slot), { slot, time, text }];
  const question = all.filter((message) => message.slot === QUESTION);
  issue.messages = [...question, ...all.filter((message) => message.slot !== QUESTION).slice(-MESSAGES)];
  return [`${issue.key} > ${text.split("\n")[0]}`];
}

function dropMessages(issue: Issue, slots: RegExp): void {
  issue.messages = issue.messages.filter((message) => !slots.test(message.slot));
}

function setPull(issue: Issue, url: string, state: FollowUpState, repairable: boolean): string[] {
  const name = pullName(url);
  const known = issue.pulls.find((pull) => pull.url === url);
  const changed = known?.state !== state;
  if (known === undefined) issue.pulls.push({ url, name, state, repairable, repairs: [] });
  else Object.assign(known, { state, repairable });
  return changed ? [`${issue.key} > ${name} ${state}`] : [];
}

function setLinked(issue: Issue, linked: Linked): string[] {
  const known = issue.linked.find((entry) => entry.key === linked.key && entry.kind === linked.kind);
  if (known === undefined) issue.linked.push(linked);
  else if (known.status === linked.status) return [];
  else Object.assign(known, linked);
  return [`${issue.key} > ${linked.key} ${linked.status}`];
}

export function sessionList(): SessionList {
  const issues = new Map<string, Issue>();
  const issueOf = (key: string, summary = ""): Issue => {
    const known = issues.get(key);
    const issue = known ?? {
      key,
      summary,
      state: "",
      detail: "",
      order: issues.size,
      pulls: [],
      linked: [],
      messages: []
    };
    issues.set(key, issue);
    if (summary !== "") issue.summary = summary;
    return issue;
  };
  const ordered = () => [...issues.values()].sort((a, b) => urgency(a) - urgency(b) || a.order - b.order);
  const repaired = (record: RunRecord): string[] => {
    const issue = issueOf(record.key);
    const url = record.pullRequests[0];
    const changes = issue.pulls.some((pull) => pull.url === url) ? [] : setPull(issue, url, "in review", false);
    const pull = issue.pulls.find((entry) => entry.url === url) as Pull;
    if (!BUSY.has(issue.state)) issue.state = reviewState(issue);
    const outcome = REPAIR_OUTCOMES[record.state] ?? "running";
    const reason = record.state === "released" ? `: ${(record.reason as string).split("\n")[0]}` : "";
    const known = pull.repairs.find((repair) => repair.id === record.id);
    if (known?.outcome === `${outcome}${reason}`) return changes;
    if (known === undefined) pull.repairs.push({ id: record.id, outcome: `${outcome}${reason}` });
    else known.outcome = `${outcome}${reason}`;
    const number = pull.repairs.findIndex((repair) => repair.id === record.id) + 1;
    return [...changes, `${issue.key} > ${pull.name} repair ${number} ${outcome}${reason}`];
  };
  return {
    plan: (entries, now) => {
      for (const issue of issues.values()) issue.order += entries.length;
      return entries.flatMap((entry, index) => {
        const issue = issueOf(entry.key, entry.summary);
        if (BUSY.has(issue.state)) return [];
        Object.assign(issue, planRow(entry), { order: index });
        const blockers = entry.blockers ?? [];
        issue.linked = issue.linked.filter(
          (linked) => linked.kind !== "blocker" || blockers.some((blocker) => blocker.key === linked.key)
        );
        const changes = blockers.flatMap((blocker) => setLinked(issue, { ...blocker, kind: "blocker" }));
        if (issue.state !== "waiting" || blockers.length > 0) {
          dropMessages(issue, /^waiting$/);
          return changes;
        }
        return setMessage(issue, "waiting", now.toISOString(), entry.action);
      });
    },
    run: (record) => {
      if (record.repairOf !== undefined) return repaired(record);
      const issue = issueOf(record.key);
      issue.state = RUN_STATES[record.state];
      if (record.state === "released") {
        issue.detail = "";
        dropMessages(issue, PROGRESS_SLOTS);
        setMessage(issue, "release", record.endedAt as string, record.reason as string);
        return [];
      }
      if (record.state !== "handed-back") {
        dropMessages(issue, QUESTION_SLOT);
        issue.detail = `since ${clock(record.startedAt)} UTC`;
        return [];
      }
      issue.detail = outcomeNotes(record.outcome, record.check?.verdict).join(", ");
      dropMessages(issue, PROGRESS_SLOTS);
      const changes = record.pullRequests.flatMap((url) =>
        issue.pulls.some((pull) => pull.url === url) ? [] : setPull(issue, url, "in review", false)
      );
      issue.state = reviewState(issue);
      const filed = (record.followUpIssues ?? []).flatMap((key) =>
        setLinked(issue, { key, kind: "follow-up", status: "filed", pullRequests: [] })
      );
      return [...changes, ...filed];
    },
    followUps: (entries) =>
      entries.flatMap((entry) => {
        const issue = issueOf(entry.key, entry.summary);
        const changes = setPull(issue, entry.url, entry.state, entry.repairable);
        if (!BUSY.has(issue.state)) issue.state = reviewState(issue);
        return changes;
      }),
    event: (event) => {
      const issue = event.key === undefined ? undefined : issues.get(event.key);
      if (issue === undefined) return [];
      if (event.type === "setup") {
        const text = `setup: ${event.command} ${SETUP_MARKS[event.outcome as string]}`;
        return setMessage(issue, `setup:${event.command}`, event.time, text);
      }
      if (event.type === "running" && event.turns !== undefined) {
        const text = `claude running, ${event.turns} turns, ${(event.costUsd as number).toFixed(2)} USD`;
        return setMessage(issue, "running", event.time, text);
      }
      if (event.type === "released") {
        dropMessages(issue, QUESTION_SLOT);
        return event.question === undefined ? [] : setMessage(issue, QUESTION, event.time, `"${event.question}"`);
      }
      if (event.type === "notify-failed") {
        return setMessage(issue, "notify", event.time, `notification failed: ${event.error}`);
      }
      if (event.type === "branch-deleted") return setMessage(issue, "branch", event.time, "branch deleted");
      return [];
    },
    issues: ordered,
    pulls: () => [...issues.values()].flatMap((issue) => issue.pulls),
    targets: (view) =>
      ordered().flatMap((issue) => {
        const own: Target = { id: issue.key, key: issue.key, action: issue.state === "available" ? "run" : null };
        if (!expanded(issue, view)) return [own];
        const repairs = issue.pulls
          .filter((pull) => pull.repairable)
          .map((pull): Target => ({ id: `${issue.key} ${pull.url}`, key: issue.key, action: "repair", url: pull.url }));
        return [own, ...repairs];
      })
  };
}

function expanded(issue: Issue, view: TreeView): boolean {
  const chosen = view.opened?.get(issue.key);
  if (chosen !== undefined) return chosen;
  return view.selected?.split(" ")[0] === issue.key || BUSY.has(issue.state) || needsOwner(issue);
}

type Child = { text: string; depth: 0 | 1; id?: string; alarm?: boolean; faint?: boolean };

function children(issue: Issue, all: Pull[]): Child[] {
  const stateOf = (url: string) => all.find((pull) => pull.url === url)?.state;
  const pulls = issue.pulls.flatMap((pull): Child[] => [
    {
      text: `${pull.name} ${pull.state}  ${pull.url}`,
      depth: 0,
      alarm: ALARM.has(pull.state),
      faint: CLOSED.has(pull.state),
      ...(pull.repairable ? { id: `${issue.key} ${pull.url}` } : {})
    },
    ...pull.repairs.map((repair, index): Child => ({ text: `repair ${index + 1} ${repair.outcome}`, depth: 1 }))
  ]);
  const linked = issue.linked.map((entry): Child => {
    if (entry.kind === "follow-up") return { text: `follow-up ${entry.key}`, depth: 0 };
    const own = entry.pullRequests.map((url) => [pullName(url), stateOf(url)].filter(Boolean).join(" "));
    return { text: [`${entry.key} (${entry.status})`, ...own].join(", "), depth: 0 };
  });
  const messages = issue.messages.map(
    (message): Child => ({ text: `${clock(message.time)} ${message.text}`, depth: 0 })
  );
  return [...pulls, ...linked, ...messages];
}

function count(amount: number, one: string): string[] {
  return amount === 0 ? [] : [`${amount} ${one}${amount === 1 ? "" : "s"}`];
}

function counts(issue: Issue): string {
  return [
    ...count(issue.pulls.length, "PR"),
    ...count(issue.linked.filter((entry) => entry.kind === "blocker").length, "blocker"),
    ...count(issue.linked.filter((entry) => entry.kind === "follow-up").length, "follow-up"),
    ...count(issue.messages.length, "note")
  ].join(", ");
}

function marker(view: TreeView, id: string | undefined, actionable: boolean): string {
  if (view.selected === undefined) return "";
  if (id !== undefined && id === view.selected) return `${green("●")} `;
  return actionable ? `${gray("○")} ` : "  ";
}

function childLines(issue: Issue, view: TreeView, all: Pull[]): string[] {
  const rows = children(issue, all);
  return rows.flatMap((child, index) => {
    const rest = rows.slice(index + 1);
    const last = !rest.some((later) => later.depth === 0);
    const lastRepair = rest.length === 0 || rest[0].depth === 0;
    const lead = child.depth === 0 ? branch(last) : `${trunk(last)}${branch(lastRepair)}`;
    const under = child.depth === 0 ? trunk(last) : `${trunk(last)}${trunk(lastRepair)}`;
    const paint =
      child.id !== undefined && child.id === view.selected
        ? green
        : child.alarm
          ? red
          : child.faint
            ? gray
            : (text: string) => text;
    return child.text.split("\n").map((line, at) => {
      const mark = at === 0 ? marker(view, child.id, child.id !== undefined) : marker(view, undefined, false);
      return `${mark}${paint(`${at === 0 ? lead : under}${line}`)}`;
    });
  });
}

export function renderTree(list: SessionList, view: TreeView): string {
  const issues = list.issues();
  const { header, footer } = view;
  if (issues.length === 0) return `${header}\n\nNo issues match the JQL right now.\n\n${footer}\n`;
  const all = list.pulls();
  const width = (pick: (issue: Issue) => string) => Math.max(...issues.map((issue) => pick(issue).length));
  const keyWidth = width((issue) => issue.key);
  const summaryWidth = width((issue) => clip(issue.summary, SUMMARY_WIDTH));
  const stateWidth = width((issue) => issue.state);
  const lines = issues.flatMap((issue) => {
    const open = expanded(issue, view);
    const detail = open ? issue.detail : [issue.detail, counts(issue)].filter((part) => part !== "").join(", ");
    const columns = [
      issue.key.padEnd(keyWidth),
      clip(issue.summary, SUMMARY_WIDTH).padEnd(summaryWidth),
      issue.state.padEnd(stateWidth),
      detail
    ];
    const text = columns.join("  ").trimEnd();
    const paint =
      issue.key === view.selected ? green : needsOwner(issue) ? red : settled(issue) ? gray : (line: string) => line;
    const own = `${marker(view, issue.key, issue.state === "available")}${paint(text)}`;
    return open ? [own, ...childLines(issue, view, all)] : [own];
  });
  return `${header}\n\n${lines.join("\n")}\n\n${footer}\n`;
}
