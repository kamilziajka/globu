import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../testing/index.js";
import {
  ATTENTION_EXIT,
  emit,
  fileSequence,
  MERGE_EXIT,
  memorySequence,
  RELEASED_EXIT,
  STOPPED_EXIT,
  setSequence
} from "./events.js";
import { fileLogger, setLogger, silentLogger } from "./logger.js";
import { applyEvent, type SetEntry, summarize, summaryLines, watchSet } from "./watch-set.js";

const NOW = new Date("2026-11-15T12:00:00.000Z");
const CHAIN = ["MR-1", "MR-2", "MR-3"];

afterEach(() => {
  setLogger(silentLogger);
  setSequence(memorySequence());
});

function storing() {
  const home = tempDir();
  const logs = path.join(home, "logs");
  setLogger(fileLogger({ dir: logs, level: "error", secrets: [], now: () => NOW }));
  setSequence(fileSequence(home));
  return logs;
}

function say(type: Parameters<typeof emit>[0], fields: Record<string, unknown> = {}): number {
  return (emit(type, fields, NOW) as { seq: number }).seq;
}

async function watching(
  logs: string,
  options: { since?: number; issues?: string[]; json?: boolean },
  rounds: (() => void)[] = []
) {
  const lines: string[] = [];
  let round = 0;
  const code = await watchSet(
    {
      logs,
      now: () => NOW,
      out: (line) => lines.push(line),
      wait: async () => {
        rounds[round]?.();
        round += 1;
      },
      stopped: () => round > rounds.length
    },
    { issues: CHAIN, json: false, ...options }
  );
  const events = lines.filter((line) => /^\d+ /.test(line));
  const summary = lines.filter((line) => !/^\d+ /.test(line));
  const last = Number(events.at(-1)?.split(" ")[0] ?? options.since ?? 0);
  return { code, events, summary, last };
}

describe("watching a set of issues", () => {
  it("follows a chain through each merge, stopping where it waits for one and ending when all are merged", async () => {
    const logs = storing();
    const start = say("cycle", { eligible: 3 });
    say("claimed", { key: "MR-1" });
    say("waiting", { key: "MR-2", on: ["MR-1"] });
    say("waiting", { key: "MR-3", on: ["MR-2"] });
    say("claimed", { key: "MR-9" });
    const first = await watching(logs, { since: start }, [
      () => say("running", { key: "MR-1", turns: 4 }),
      () => say("handed-back", { key: "MR-1", pullRequests: ["https://x/pull/1"] })
    ]);
    expect(first.code).toBe(MERGE_EXIT);
    expect(first.events.map((line) => line.split(" ")[3])).toEqual([
      "claimed",
      "waiting",
      "waiting",
      "running",
      "handed-back"
    ]);
    expect(first.summary).toEqual([
      "MR-1 handed back, waiting for your merge: https://x/pull/1",
      "MR-2 waiting on MR-1",
      "MR-3 waiting on MR-2",
      "held only by merges, merge in this order: MR-1"
    ]);

    const second = await watching(logs, { since: first.last }, [
      () => {
        say("waiting", { key: "MR-2", on: ["MR-1"] });
        say("waiting", { key: "MR-3", on: ["MR-2"] });
      },
      () => {
        say("merged", { key: "MR-1", pullRequests: ["https://x/pull/1"] });
        say("claimed", { key: "MR-2" });
        say("waiting", { key: "MR-3", on: ["MR-2"] });
      },
      () => say("handed-back", { key: "MR-2", pullRequests: ["https://x/pull/2"] })
    ]);
    expect(second.code).toBe(MERGE_EXIT);
    expect(second.summary).toEqual([
      "MR-1 merged",
      "MR-2 handed back, waiting for your merge: https://x/pull/2",
      "MR-3 waiting on MR-2",
      "held only by merges, merge in this order: MR-2"
    ]);

    const third = await watching(logs, { since: second.last }, [
      () => {
        say("merged", { key: "MR-2" });
        say("claimed", { key: "MR-3" });
        say("handed-back", { key: "MR-3", pullRequests: ["https://x/pull/3"] });
      }
    ]);
    expect(third.code).toBe(MERGE_EXIT);
    expect(third.summary.at(-1)).toBe("held only by merges, merge in this order: MR-3");

    const last = await watching(logs, { since: third.last }, [() => say("merged", { key: "MR-3" })]);
    expect(last.code).toBe(0);
    expect(last.summary).toEqual(["MR-1 merged", "MR-2 merged", "MR-3 merged"]);
  });

  it("ends on a release with its reason and the state of the others", async () => {
    const logs = storing();
    say("handed-back", { key: "MR-1", pullRequests: ["https://x/pull/1"] });
    say("merged", { key: "MR-1" });
    say("claimed", { key: "MR-2" });
    say("waiting", { key: "MR-3", on: ["MR-2"] });
    const watch = await watching(logs, { since: 0 }, [() => say("released", { key: "MR-2", reason: "no commits" })]);
    expect(watch.code).toBe(RELEASED_EXIT);
    expect(watch.summary).toEqual(["MR-1 merged", "MR-2 released: no commits", "MR-3 waiting on MR-2"]);
  });

  it("ends on a pull request for a person and on a stop of the worker, as one issue does", async () => {
    const logs = storing();
    say("needs-human", { key: "MR-1", pullRequest: "https://x/pull/1" });
    const stop = say("stopped", { reason: "git is missing", machine: true });
    const human = await watching(logs, { since: 0 });
    expect(human.code).toBe(ATTENTION_EXIT);
    expect(human.summary).toEqual([
      "MR-1 needs a person: https://x/pull/1",
      "MR-2 not seen by the worker yet",
      "MR-3 not seen by the worker yet"
    ]);
    expect((await watching(logs, { since: stop - 1 })).code).toBe(STOPPED_EXIT);
  });

  it("reads today's log without a sequence number, prints JSON and returns on a signal", async () => {
    const logs = storing();
    const empty = await watching(logs, { since: 0, issues: ["MR-1", "MR-2"] });
    expect(empty.code).toBe(0);
    expect(empty.summary).toEqual(["MR-1 not seen by the worker yet", "MR-2 not seen by the worker yet"]);
    say("claimed", { key: "MR-1" });
    const watch = await watching(logs, { json: true, issues: ["MR-1", "MR-2"] });
    expect(watch.code).toBe(0);
    expect(watch.events).toEqual([]);
    expect(watch.summary.map((line) => JSON.parse(line))).toEqual([
      { seq: 1, time: NOW.toISOString(), type: "claimed", key: "MR-1" },
      {
        summary: {
          issues: [
            { key: "MR-1", state: "running", pullRequests: [] },
            { key: "MR-2", state: "unseen", pullRequests: [] }
          ],
          held: false,
          merge: []
        }
      }
    ]);
  });

  it("names every state an issue of the set can be in and orders the merges by what waits on them", () => {
    const entry = (key: string): SetEntry => ({ key, state: "unseen", pullRequests: [] });
    const [a, b, c, d, e, f] = ["A", "B", "C", "D", "E", "F"].map(entry);
    const at = (target: SetEntry, type: string, fields: Record<string, unknown> = {}) =>
      applyEvent(target, { seq: 1, time: NOW.toISOString(), type, ...fields } as never);
    at(a, "handed-back", { pullRequests: ["https://x/pull/1"] });
    at(b, "handed-back");
    at(c, "waiting", { on: ["B"] });
    expect(summarize([a, b, c]).merge).toEqual(["B", "A"]);
    at(d, "waiting", { on: "a run of shard globu" });
    at(e, "checks-failing", { pullRequest: "u" });
    at(f, "closed");
    expect(summarize([a, b, d]).held).toBe(false);
    at(b, "repair");
    expect(b.state).toBe("running");
    at(b, "repaired");
    at(b, "review");
    expect(b.state).toBe("running");
    at(b, "review-failed");
    expect(b.state).toBe("handed-back");
    at(b, "review");
    at(b, "reviewed");
    at(a, "conflict", { pullRequest: "https://x/pull/1" });
    at(a, "branch-deleted");
    expect(summaryLines(summarize([a, b, d, e, f]))).toEqual([
      "A needs a person: https://x/pull/1",
      "B handed back, waiting for your merge: ",
      "D queued behind a run of shard globu",
      "E checks failing, the worker repairs it",
      "F closed without a merge"
    ]);
    at(e, "repair-failed", { pullRequest: "u", exhausted: false });
    expect(e.state).toBe("checks-failing");
    at(e, "repair-failed", { pullRequest: "u", exhausted: true });
    expect(e.state).toBe("attention");
  });

  it("keeps watching after a partial merge, since the issue stays open", async () => {
    const logs = storing();
    const watch = await watching(logs, { since: 0, issues: ["MR-1", "MR-2"] }, [
      () => {
        say("merged", { key: "MR-1", pullRequests: ["https://x/pull/1"], outcome: "partial" });
        say("merged", { key: "MR-2", pullRequests: ["https://x/pull/2"] });
      },
      () => say("stopped", { reason: "a signal" })
    ]);
    expect(watch.code).toBe(STOPPED_EXIT);
    expect(watch.summary).toEqual(["MR-1 merged as partial, the issue stays open", "MR-2 merged"]);
  });

  it("reads a failed repair as failing checks until the repairs are exhausted", async () => {
    const logs = storing();
    say("claimed", { key: "MR-1" });
    say("waiting", { key: "MR-2", on: ["MR-1"] });
    const start = say("handed-back", { key: "MR-1", pullRequests: ["https://x/pull/1"] });
    const failing = await watching(logs, { since: start, issues: ["MR-1", "MR-2"] }, [
      () => {
        say("checks-failing", { key: "MR-1", pullRequest: "https://x/pull/1" });
        say("repair-failed", { key: "MR-1", pullRequest: "https://x/pull/1", reason: "tests", exhausted: false });
      },
      () => say("stopped", { reason: "a signal" })
    ]);
    expect(failing.code).toBe(STOPPED_EXIT);
    expect(failing.summary).toEqual(["MR-1 checks failing, the worker repairs it", "MR-2 waiting on MR-1"]);

    const exhausted = await watching(logs, { since: failing.last, issues: ["MR-1", "MR-2"] }, [
      () => {
        say("repair-failed", { key: "MR-1", pullRequest: "https://x/pull/1", reason: "tests", exhausted: true });
        say("needs-human", { key: "MR-1", pullRequest: "https://x/pull/1" });
      }
    ]);
    expect(exhausted.code).toBe(ATTENTION_EXIT);
    expect(exhausted.summary[0]).toBe("MR-1 needs a person: https://x/pull/1");
  });

  it("does not count an issue that waits on a key outside the set as held by merges", async () => {
    const logs = storing();
    const watch = await watching(logs, { since: 0, issues: ["MR-1", "MR-2"] }, [
      () => {
        say("handed-back", { key: "MR-1", pullRequests: ["https://x/pull/1"] });
        say("waiting", { key: "MR-2", on: ["MR-1", "OUT-7"] });
      },
      () => say("stopped", { reason: "a signal" })
    ]);
    expect(watch.code).toBe(STOPPED_EXIT);
    expect(watch.summary).toEqual([
      "MR-1 handed back, waiting for your merge: https://x/pull/1",
      "MR-2 waiting on MR-1, OUT-7"
    ]);
  });
});
