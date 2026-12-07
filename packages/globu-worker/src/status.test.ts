import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadManifest, register, saveManifest } from "../../globu-core/src/index.js";
import { captureIo, initRepo, tempDir, write } from "../../testing/index.js";
import { workerMain } from "./cli.js";
import { HELD_EXIT, NOT_RUNNING_EXIT, statusLines, UNKNOWN_EXIT, workerStatus } from "./status.js";

const NOW = new Date("2026-12-07T15:00:00.000Z");
const SINCE = "2026-12-07T14:00:00.000Z";

function home(): string {
  return process.env.GLOBU_HOME as string;
}

function configure(limits = ""): void {
  const root = tempDir();
  for (const shard of ["backend", "sandbox"]) {
    const remote = initRepo(path.join(root, "remotes", shard), { "README.md": `${shard}\n` });
    register({ locator: `file://${remote}`, cwd: root, dest: path.join(home(), "work", shard) });
  }
  saveManifest({
    ...loadManifest(),
    projects: {
      mercastra: { shards: ["backend"], jira: "MR", worker: { statuses: { claimed: "Delivery", released: "To Do" } } },
      sandbox: { shards: ["sandbox"], jira: "SB", worker: { statuses: { claimed: "Doing", released: "Open" } } }
    }
  });
  write(home(), "worker.yaml", `version: 2\njira:\n  site: https://acme.atlassian.net\n${limits}`);
}

function lock(fields: object): void {
  write(home(), "worker.lock", JSON.stringify(fields));
}

function running(): void {
  lock({ pid: process.pid, host: os.hostname(), holder: "globu-worker run", since: SINCE });
}

function events(...lines: object[]): void {
  const text = lines.map((line, index) => JSON.stringify({ level: "info", msg: "m", seq: index + 1, ...line }));
  write(home(), "logs/worker-2026-12-07.log", `${text.join("\n")}\n`);
}

function status(env: NodeJS.ProcessEnv = {}) {
  return workerStatus({ home: home(), env, now: () => NOW });
}

async function cli(argv: string[], now: (() => Date) | null = () => NOW) {
  const io = captureIo(tempDir());
  const overrides = { signals: new EventEmitter(), now: now ?? undefined };
  const code = await workerMain(argv, io, { GLOBU_HOME: home() }, overrides);
  return { code, out: io.stdout };
}

describe("globu-worker status", () => {
  it("names the command, pid and start time of a worker that cycles and claims, and exits 0", async () => {
    configure();
    running();
    events({ time: "2026-12-07T14:59:00.000Z", type: "cycle", eligible: [] });
    const { code, out } = await cli(["status"]);
    expect(code).toBe(0);
    expect(out.split("\n")).toEqual([
      `worker\trunning globu-worker run, pid ${process.pid} on ${os.hostname()} since ${SINCE}`,
      `home\t${home()}`,
      "projects\tmercastra, sandbox",
      "last cycle\t2026-12-07T14:59:00.000Z",
      "cycling and claiming",
      ""
    ]);
    const json = await cli(["status", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({
      home: home(),
      state: "claiming",
      running: true,
      lock: { pid: process.pid, host: os.hostname(), holder: "globu-worker run", since: SINCE },
      staleLock: null,
      projects: ["mercastra", "sandbox"],
      lastCycle: "2026-12-07T14:59:00.000Z",
      holds: [],
      stop: null
    });
  });

  it("says the worker is not running without a lock, or with one a dead pid left", async () => {
    const empty = await cli(["status"]);
    expect(empty.code).toBe(NOT_RUNNING_EXIT);
    expect(empty.out).toBe(
      [
        "worker\tnot running",
        `home\t${home()}`,
        `projects\tunknown, no worker configuration at ${path.join(home(), "worker.yaml")}`,
        "last cycle\tnone in the logs",
        "not running",
        ""
      ].join("\n")
    );
    configure();
    lock({ pid: 2147483646, host: os.hostname() });
    const stale = status();
    expect(stale.state).toBe("not running");
    expect((await cli(["status"], null)).code).toBe(NOT_RUNNING_EXIT);
    expect(stale.staleLock).toEqual({ pid: 2147483646, host: os.hostname() });
    expect(statusLines(stale)[0]).toBe(
      `worker\tnot running, worker.lock of another process, pid 2147483646 on ${os.hostname()} is stale`
    );
  });

  it("names the stop of the loop for a machine problem until a later cycle", () => {
    configure();
    events(
      { time: "2026-12-07T13:00:00.000Z", type: "cycle", eligible: ["MR-1"] },
      {
        time: "2026-12-07T13:05:00.000Z",
        type: "stopped",
        key: "MR-1",
        reason: "could not start claude",
        machine: true
      }
    );
    const stopped = status();
    expect(stopped.stop).toEqual({
      time: "2026-12-07T13:05:00.000Z",
      reason: "could not start claude",
      machine: true,
      key: "MR-1"
    });
    expect(statusLines(stopped)).toContain(
      "stopped\t2026-12-07T13:05:00.000Z for a machine problem: could not start claude"
    );
    events(
      { time: "2026-12-07T13:05:00.000Z", type: "stopped", reason: "interrupted", machine: false },
      { time: "2026-12-07T13:10:00.000Z", type: "claimed", key: "MR-2" }
    );
    expect(statusLines(status())).toContain("stopped\t2026-12-07T13:05:00.000Z on a signal: interrupted");
    events(
      { time: "2026-12-07T13:05:00.000Z", type: "stopped", reason: "interrupted", machine: false },
      { time: "2026-12-07T13:10:00.000Z", type: "cycle", eligible: [] }
    );
    expect(status().stop).toBeNull();
  });

  it("names the day cap and when it ends", async () => {
    configure("limits:\n  dayUsd: 1\n");
    running();
    write(home(), "runs/MR-1-x/run.json", JSON.stringify({ startedAt: "2026-12-07T10:00:00.000Z", costUsd: 1.5 }));
    const { code, out } = await cli(["status"]);
    expect(code).toBe(HELD_EXIT);
    expect(out).toContain("hold\tday cap of 1 USD reached (1.50 spent today), it resets at 2026-12-08 00:00 UTC\n");
    expect(out).toContain("cycling, held by the day cap until 2026-12-08 00:00 UTC\n");
  });

  it("names the subscription window and its reset, unless the runs bill the API", () => {
    configure();
    running();
    const window = { window: "five_hour", utilization: 0.8, resetsAt: "2026-12-07T18:00:00.000Z" };
    write(home(), "subscription.json", JSON.stringify({ seenAt: SINCE, windows: [window] }));
    const held = status();
    expect(held.state).toBe("held");
    expect(held.holds).toEqual([
      {
        kind: "subscription limit",
        reason:
          "subscription limit reached: the subscription's five-hour window is at 80 %, the limit is 70 %, it resets at 2026-12-07 18:00 UTC",
        until: "2026-12-07T18:00:00.000Z"
      }
    ]);
    expect(statusLines(held).slice(-2)).toEqual([
      `hold\t${held.holds[0].reason}`,
      "cycling, held by the subscription limit until 2026-12-07 18:00 UTC"
    ]);
    write(home(), "secrets.env", "ANTHROPIC_API_KEY=key\n");
    fs.chmodSync(path.join(home(), "secrets.env"), 0o600);
    expect(status().state).toBe("claiming");
  });

  it("names the open pull request cap when the last cycle of this worker held on it", () => {
    configure();
    running();
    const cap = { type: "waiting", limit: "open pull requests", open: 5, cap: 5 };
    events({ time: "2026-12-07T14:30:00.000Z", ...cap });
    const held = status();
    expect(held.holds).toEqual([
      {
        kind: "open pull requests",
        reason: "5 pull requests open, the cap is 5",
        until: null,
        since: "2026-12-07T14:30:00.000Z"
      }
    ]);
    expect(statusLines(held).slice(-2)).toEqual([
      "hold\topen pull requests: 5 pull requests open, the cap is 5, since 2026-12-07T14:30:00.000Z",
      "cycling, held by the open pull requests"
    ]);
    events({ time: "2026-12-07T13:30:00.000Z", ...cap });
    expect(status().state).toBe("claiming");
    events({ time: "2026-12-07T14:30:00.000Z", type: "waiting", limit: "day cap" });
    expect(status().state).toBe("claiming");
    lock({ pid: process.pid, host: os.hostname() });
    events({ time: "2026-12-07T13:30:00.000Z", ...cap });
    expect(status().holds).toHaveLength(1);
  });

  it("prints why the limits could not be read and does not report a clean state", async () => {
    configure();
    running();
    write(home(), "subscription.json", "{ not json");
    const { code, out } = await cli(["status"]);
    expect(code).toBe(UNKNOWN_EXIT);
    const lines = out.split("\n");
    expect(lines.find((line) => line.startsWith("limits\tunknown, "))).toMatch(/JSON/);
    expect(lines.at(-2)).toBe("cycling, whether a limit holds it is unknown");
    expect((await cli(["status", "--json"])).out).toContain('"limitError"');
    fs.rmSync(path.join(home(), "worker.lock"));
    expect((await cli(["status"])).code).toBe(NOT_RUNNING_EXIT);
  });

  it("does not report a clean state while a running worker's worker.yaml cannot be read", () => {
    running();
    const unread = status();
    expect(unread.state).toBe("unknown");
    expect(unread.configError).toContain("no worker configuration");
  });

  it("reads the manifest of the home it is given and leaves GLOBU_HOME as it found it", () => {
    configure();
    const before = process.env.GLOBU_HOME;
    const other = tempDir();
    fs.copyFileSync(path.join(home(), "manifest.yaml"), path.join(other, "manifest.yaml"));
    fs.copyFileSync(path.join(home(), "worker.yaml"), path.join(other, "worker.yaml"));
    fs.rmSync(path.join(home(), "manifest.yaml"));
    const elsewhere = workerStatus({ home: other, env: {}, now: () => NOW });
    expect(elsewhere.projects).toEqual(["mercastra", "sandbox"]);
    expect(process.env.GLOBU_HOME).toBe(before);
  });

  it("counts a lock it cannot read as a worker that runs", () => {
    configure();
    write(home(), "worker.lock", "");
    events({ time: "2026-12-07T13:30:00.000Z", type: "waiting", limit: "open pull requests", open: 5, cap: 5 });
    const unreadable = status();
    expect(unreadable.running).toBe(true);
    expect(unreadable.state).toBe("held");
    expect(statusLines(unreadable)[0]).toBe("worker\trunning, worker.lock holds no readable lock");
  });
});
