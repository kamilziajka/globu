import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir, write } from "../../testing/index.js";
import {
  ATTENTION_EXIT,
  emit,
  fileSequence,
  formatEvent,
  memorySequence,
  parseIssues,
  parseSince,
  parseTypes,
  RELEASED_EXIT,
  readEvents,
  STOPPED_EXIT,
  setSequence,
  subscribe,
  type WatchOptions,
  type WorkerEvent,
  watchEvents
} from "./events.js";
import { fileLogger, setLogger, silentLogger } from "./logger.js";

const NOW = new Date("2026-11-15T12:00:00.000Z");
const NEXT_DAY = new Date("2026-11-16T00:00:05.000Z");

afterEach(() => {
  setLogger(silentLogger);
  setSequence(memorySequence());
});

function storing(home: string, level: "error" | "info" = "error", secrets: string[] = []) {
  const logs = path.join(home, "logs");
  let clock = NOW;
  setLogger(fileLogger({ dir: logs, level, secrets, now: () => clock }));
  setSequence(fileSequence(home));
  return {
    logs,
    at: (now: Date) => {
      clock = now;
    }
  };
}

function watching(logs: string, options: Partial<WatchOptions>, during: (round: number) => void = () => {}) {
  const lines: string[] = [];
  let round = 0;
  let stopped = false;
  const code = watchEvents(
    {
      logs,
      now: () => NOW,
      out: (line) => lines.push(line),
      wait: async () => {
        round += 1;
        if (round > 5) stopped = true;
        during(round);
      },
      stopped: () => stopped
    },
    { follow: false, until: [], json: false, ...options }
  );
  return { lines, code };
}

describe("worker events", () => {
  it("numbers events in memory and hands them to subscribers until they leave", () => {
    setSequence(memorySequence());
    const seen: WorkerEvent[] = [];
    const leave = subscribe((event) => seen.push(event));
    const first = emit("claimed", { key: "MR-7" }, NOW);
    emit("cycle", { eligible: [] }, NOW, { stored: false });
    leave();
    emit("claimed", { key: "MR-8" }, NOW);
    expect(first).toEqual({ seq: 1, time: NOW.toISOString(), type: "claimed", key: "MR-7" });
    expect(seen).toEqual([first]);
  });

  it("writes every event to the day's log whatever the level, with the old message names", () => {
    const home = tempDir();
    const { logs } = storing(home);
    emit("handed-back", { key: "MR-7", run: "r1", pullRequests: ["https://x/pull/1"] }, NOW);
    emit("waiting", { limit: "day cap" }, NOW, { msg: "day cap reached", level: "warn" });
    emit("cycle", { dryRun: true }, NOW, { stored: false });
    const lines = fs
      .readFileSync(path.join(logs, "worker-2026-11-15.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([
      {
        time: NOW.toISOString(),
        level: "info",
        msg: "handed back",
        seq: 1,
        type: "handed-back",
        key: "MR-7",
        run: "r1",
        pullRequests: ["https://x/pull/1"]
      },
      { time: NOW.toISOString(), level: "warn", msg: "day cap reached", seq: 2, type: "waiting", limit: "day cap" }
    ]);
  });

  it("keeps the sequence rising across restarts and days, and survives a damaged counter", () => {
    const home = tempDir();
    const first = fileSequence(home);
    expect([first(), first()]).toEqual([1, 2]);
    const restarted = fileSequence(home);
    expect(restarted()).toBe(3);
    expect(first()).toBe(4);
    write(home, "events.seq", "not a number");
    expect(restarted()).toBe(4);
    expect(fileSequence(path.join(home, "fresh"))()).toBe(1);
    expect(fs.readdirSync(path.join(home, "fresh"))).toEqual(["events.seq"]);
  });

  it("reads back the day's events, or every day's after a sequence number, skipping other lines", () => {
    const home = tempDir();
    const { logs, at } = storing(home, "info", ["s3cret-token"]);
    expect(readEvents(logs, { from: null })).toEqual([]);
    emit("claimed", { key: "MR-7" }, NOW);
    emit("setup", { key: "MR-7", run: "r1", command: "npm ci --token s3cret-token", outcome: "ok" }, NOW);
    fs.appendFileSync(path.join(logs, "worker-2026-11-15.log"), 'not json\nnull\n{"msg":"command","args":["git"]}\n');
    write(home, "logs/notes.txt", JSON.stringify({ seq: 99, type: "claimed" }));
    at(NEXT_DAY);
    emit("claimed", { key: "MR-8" }, NEXT_DAY);
    emit("stopped", { key: "MR-8", reason: "git is missing", machine: true }, NEXT_DAY);
    const all = readEvents(logs, { from: null });
    expect(all.map((event) => [event.seq, event.type, event.key])).toEqual([
      [1, "claimed", "MR-7"],
      [2, "setup", "MR-7"],
      [3, "claimed", "MR-8"],
      [4, "stopped", "MR-8"]
    ]);
    expect(all[1]).toEqual({
      seq: 2,
      time: NOW.toISOString(),
      type: "setup",
      key: "MR-7",
      run: "r1",
      command: "npm ci --token [redacted]",
      outcome: "ok"
    });
    expect(readEvents(logs, { from: "2026-11-16" }).map((event) => event.seq)).toEqual([3, 4]);
    expect(readEvents(logs, { from: null, since: 2 }).map((event) => event.seq)).toEqual([3, 4]);
    expect(readEvents(logs, { from: null, issues: ["MR-7"] }).map((event) => event.seq)).toEqual([1, 2, 4]);
    expect(readEvents(logs, { from: null, issues: ["MR-7", "MR-8"] }).map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(parseIssues("MR-7, MR-8,,MR-7")).toEqual(["MR-7", "MR-8"]);
    expect(() => parseIssues(",")).toThrow('no issue key in ","');
  });

  it("prints an event as one line, quoting values with spaces", () => {
    const event = { seq: 7, time: NOW.toISOString(), type: "setup", key: "MR-7", run: "r1", command: "npm ci", n: 2 };
    expect(formatEvent(event as WorkerEvent)).toBe(`7 ${NOW.toISOString()} MR-7 setup command="npm ci" n=2`);
    expect(formatEvent({ seq: 8, time: NOW.toISOString(), type: "cycle", outcome: "ok" })).toBe(
      `8 ${NOW.toISOString()} - cycle outcome=ok`
    );
  });

  it("parses event types and sequence numbers and refuses others", () => {
    expect(parseTypes("released, handed-back,")).toEqual(["released", "handed-back"]);
    expect(() => parseTypes("released,done")).toThrow('unknown event type "done"');
    expect(parseSince("12")).toBe(12);
    expect(() => parseSince("-1")).toThrow('invalid sequence number "-1"');
  });

  it("prints the stored events once and returns", async () => {
    const home = tempDir();
    const { logs } = storing(home);
    emit("claimed", { key: "MR-7" }, NOW);
    const text = watching(logs, {});
    expect(await text.code).toBe(0);
    expect(text.lines).toEqual([`1 ${NOW.toISOString()} MR-7 claimed`]);
    const json = watching(logs, { json: true });
    await json.code;
    expect(json.lines.map((line) => JSON.parse(line))).toEqual([
      { seq: 1, time: NOW.toISOString(), type: "claimed", key: "MR-7" }
    ]);
  });

  it("follows new events over midnight without a gap or a repeat, and ends with the code of the outcome", async () => {
    const home = tempDir();
    const { logs, at } = storing(home);
    emit("claimed", { key: "MR-7" }, NOW);
    const watch = watching(logs, { follow: true, issues: ["MR-7"], until: ["handed-back", "released"] }, (round) => {
      if (round === 1) emit("running", { key: "MR-7", turns: 3 }, NOW);
      if (round === 2) {
        emit("claimed", { key: "MR-9" }, NOW);
        at(NEXT_DAY);
        emit("pushing", { key: "MR-7" }, NEXT_DAY);
      }
      if (round === 3) emit("handed-back", { key: "MR-7", pullRequests: ["u"] }, NEXT_DAY);
    });
    expect(await watch.code).toBe(0);
    expect(watch.lines.map((line) => line.split(" ")[0])).toEqual(["1", "2", "4", "5"]);
  });

  it("resumes after a sequence number and names a release, a pull request for a person and a stop by exit code", async () => {
    const home = tempDir();
    const { logs } = storing(home);
    emit("claimed", { key: "MR-7" }, NOW);
    emit("released", { key: "MR-7", reason: "no commits" }, NOW);
    emit("conflict", { key: "MR-7", pullRequest: "u" }, NOW);
    emit("stopped", { key: "MR-8", reason: "git is missing", machine: true }, NOW);
    const until = ["released", "conflict", "stopped", "handed-back"] as WatchOptions["until"];
    const released = watching(logs, { since: 0, issues: ["MR-7"], until });
    expect(await released.code).toBe(RELEASED_EXIT);
    expect(released.lines).toHaveLength(2);
    expect(await watching(logs, { since: 2, issues: ["MR-7"], until }).code).toBe(ATTENTION_EXIT);
    expect(await watching(logs, { since: 3, issues: ["MR-7"], until }).code).toBe(STOPPED_EXIT);
    const idle = watching(logs, { since: 4, follow: true, until });
    expect(await idle.code).toBe(0);
    expect(idle.lines).toEqual([]);
  });

  it("reads on only from the day of the last stored event, whatever issue it belongs to", async () => {
    const home = tempDir();
    const { logs, at } = storing(home);
    const until = ["handed-back", "released"] as WatchOptions["until"];
    const empty = watching(logs, { since: 0, follow: true, until });
    expect(await empty.code).toBe(0);
    expect(empty.lines).toEqual([]);
    emit("claimed", { key: "MR-9" }, NOW);
    at(NEXT_DAY);
    emit("claimed", { key: "MR-9" }, NEXT_DAY);
    const watch = watching(logs, { since: 0, follow: true, issues: ["MR-7"], until }, (round) => {
      if (round !== 1) return;
      at(NOW);
      emit("handed-back", { key: "MR-7" }, NOW);
      at(NEXT_DAY);
      emit("released", { key: "MR-7", reason: "no commits" }, NEXT_DAY);
    });
    expect(await watch.code).toBe(RELEASED_EXIT);
    expect(watch.lines.map((line) => line.split(" ")[0])).toEqual(["4"]);
  });
});
