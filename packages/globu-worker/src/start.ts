import { type Check, checksLine } from "./check.js";
import { subscribe } from "./events.js";
import { loadRuns, spentOn } from "./runs.js";
import {
  OPEN_PULL_STATES,
  pullName,
  renderTree,
  type SessionList,
  sessionList,
  type Target,
  type TreeView
} from "./session.js";
import { currentUsage, usageLine } from "./subscription.js";
import { CLEAR, clip, gray, HIDE_CURSOR, type Screen, SHOW_CURSOR, widthOf } from "./tui.js";
import { followUps, once, type WorkerDeps } from "./worker.js";

export type Key = "up" | "down" | "left" | "right" | "enter" | "refresh" | "quit" | "other";
export type ReadKey = () => Promise<Key>;
export type Mode = "pick" | "auto";
export type StartOptions = {
  mode: Mode;
  screen?: Screen;
  readKey?: ReadKey;
  checks?: Check[];
  wait?: (ms: number) => Promise<void>;
  untilStopped: (deps: WorkerDeps) => Promise<boolean>;
};

export const PICK_KEYS = "↑↓ select   →← open or close   ⏎ run or repair   r refresh   q quit";
const never = () => new Promise<void>(() => {});
export const AUTO_KEYS = "Ctrl+C stops after the current run";

export function parseMode(value: string): Mode {
  if (value === "pick" || value === "auto") return value;
  throw new Error(`invalid mode "${value}", use pick or auto`);
}

function listening(deps: WorkerDeps, list: SessionList, changed: (lines: string[]) => void) {
  const worker: WorkerDeps = {
    ...deps,
    onPlan: (plan) => changed(list.plan(plan, deps.now())),
    onRun: (record) => changed(list.run(record)),
    onFollowUps: (rows) => changed(list.followUps(rows))
  };
  return { worker, leave: subscribe((event) => changed(list.event(event))) };
}

export async function narrating<T>(deps: WorkerDeps, work: (worker: WorkerDeps) => Promise<T>): Promise<T> {
  const say = (lines: string[]) => {
    for (const line of lines) deps.io.out(`${deps.now().toISOString()} ${line}`);
  };
  const { worker, leave } = listening(deps, sessionList(), say);
  try {
    return await work(worker);
  } finally {
    leave();
  }
}

/** Runs the session list; true when auto mode stopped for a problem of the machine. */
export async function start(deps: WorkerDeps, options: StartOptions): Promise<boolean> {
  const { mode } = options;
  const one = { ...deps.config, limits: { ...deps.config.limits, concurrent: 1 } };
  if (options.screen === undefined) return await narrating({ ...deps, config: one }, options.untilStopped);
  const screen = options.screen;
  const list = sessionList();
  const opened = new Map<string, boolean>();
  let notice = "";
  let status = "";
  let selected: string | null = null;
  const title = `globu-worker in ${mode} mode on ${deps.config.jira.site}, one issue at a time`;
  const checks = options.checks ?? [];
  const access = (width: number) => (checks.length === 0 ? "" : `\n${gray(clip(checksLine(checks), width))}`);
  const tree = (): TreeView =>
    mode === "pick" ? { header: "", footer: "", selected, opened } : { header: "", footer: "" };
  const show = () => {
    const now = deps.now();
    const spent = spentOn(loadRuns(deps.home), now).toFixed(2);
    const extra = [status, notice].filter((text) => text !== "").map((text) => ` ${text}`);
    const pulls = list.pulls();
    const open = pulls.filter((pull) => OPEN_PULL_STATES.has(pull.state)).length;
    const fix = pulls.filter((pull) => pull.repairable).length;
    const counts = `${open} of ${deps.config.limits.openPullRequests} pull requests open${fix === 0 ? "" : `, ${fix} need a fix`}`;
    const usage = usageLine(currentUsage(deps.home, deps.env, now), deps.config.limits.subscription);
    const subscription = usage === "" ? "" : `, ${usage}`;
    const spend = `Spent today ${spent} of ${deps.config.limits.dayUsd.toFixed(2)} USD${subscription}, ${counts}.${extra.join("")}`;
    const footer = `${spend}\n${gray(mode === "pick" ? PICK_KEYS : AUTO_KEYS)}`;
    const header = `${title}${access(widthOf(screen))}`;
    screen.write(`${CLEAR}${renderTree(list, { ...tree(), header, footer })}`);
  };
  const quiet = { ...deps, config: one, io: { ...deps.io, out: () => {} } };
  const { worker, leave } = listening(quiet, list, show);
  const pick = async (): Promise<boolean> => {
    const readKey = options.readKey as ReadKey;
    const wait = options.wait ?? never;
    let pending: Promise<Key> | null = null;
    let tick: Promise<"tick"> | null = null;
    const nextEvent = async (): Promise<Key | "tick"> => {
      pending ??= readKey();
      tick ??= wait(deps.config.poll.every).then(() => "tick" as const);
      const event = await Promise.race([pending, tick]);
      if (event === "tick") tick = null;
      else pending = null;
      return event;
    };
    const refresh = async () => {
      await once(worker, { dryRun: true });
      await followUps(worker, true);
    };
    const attempt = async (work: () => Promise<unknown>, label: string) => {
      try {
        await work();
      } catch (err) {
        notice = `${label}: ${(err as Error).message}`;
      }
    };
    screen.write(HIDE_CURSOR);
    try {
      for (;;) {
        status = "Polling Jira and GitHub...";
        show();
        await attempt(refresh, "Polling failed");
        status = "";
        for (;;) {
          const targets = list.targets(tree());
          const ids = targets.map((target) => target.id);
          const ready = targets.findIndex((target) => target.action !== null);
          const known = ids.indexOf(selected as string);
          const at = Math.max(known === -1 ? ready : known, 0);
          const chosen: Target | undefined = targets[at];
          selected = chosen?.id ?? null;
          show();
          const key = await nextEvent();
          if (key === "tick") {
            await attempt(refresh, "Polling failed");
            continue;
          }
          notice = "";
          if (key === "quit") return false;
          if (key === "refresh") break;
          if (chosen === undefined) continue;
          if (key === "enter" && chosen.action !== null) {
            const { url } = chosen;
            status = url === undefined ? `Running ${chosen.key}...` : `Repairing ${pullName(url)}...`;
            show();
            const options = url === undefined ? { issue: chosen.key } : { repair: url };
            await attempt(() => once(worker, options), chosen.key);
            break;
          }
          if (key === "left" || key === "right") opened.set(chosen.key, key === "right");
          if (key === "left") selected = chosen.key;
          const step = key === "up" ? -1 : key === "down" ? 1 : 0;
          if (step !== 0) selected = ids[(at + step + ids.length) % ids.length];
        }
      }
    } finally {
      screen.write(SHOW_CURSOR);
    }
  };
  try {
    return mode === "auto" ? await options.untilStopped(worker) : await pick();
  } finally {
    leave();
  }
}
