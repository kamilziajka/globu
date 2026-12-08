import { runOrThrow } from "./exec.js";
import type { WorkerDeps } from "./worker.js";

export type Checks = "passing" | "failing" | "pending" | "none";
export type PullRequest = {
  url: string;
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeable: string;
  head: string;
  base: string;
  checks: Checks;
  failing: string[];
};
export type FollowUpState =
  | "in review"
  | "conflict"
  | "checks failing"
  | "needs human"
  | "mergeability unknown"
  | "merged"
  | "closed";

type RollupEntry = {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
};
type RawPullRequest = {
  url: string;
  number: number;
  title: string;
  state: PullRequest["state"];
  mergeable: string;
  headRefName: string;
  baseRefName: string;
  statusCheckRollup: RollupEntry[] | null;
};

const FIELDS = "url,number,title,state,mergeable,headRefName,baseRefName,statusCheckRollup";
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const DONE = new Set(["COMPLETED", "SUCCESS", "FAILURE", "ERROR", "NEUTRAL", "SKIPPED"]);

function outcome(entry: RollupEntry): string {
  return entry.conclusion ?? entry.state ?? entry.status ?? "";
}

export function parsePullRequest(raw: RawPullRequest): PullRequest {
  const rollup = raw.statusCheckRollup ?? [];
  const failing = rollup
    .filter((entry) => FAILED.has(outcome(entry)))
    .map((entry) => `${entry.name ?? entry.context}: ${entry.detailsUrl ?? entry.targetUrl ?? "no link"}`);
  const pending = rollup.some((entry) => !FAILED.has(outcome(entry)) && !DONE.has(entry.status ?? outcome(entry)));
  const checks: Checks =
    rollup.length === 0 ? "none" : failing.length > 0 ? "failing" : pending ? "pending" : "passing";
  return {
    url: raw.url,
    number: raw.number,
    title: raw.title,
    state: raw.state,
    mergeable: raw.mergeable,
    head: raw.headRefName,
    base: raw.baseRefName,
    checks,
    failing
  };
}

export async function readPullRequest(deps: WorkerDeps, url: string, token: string): Promise<PullRequest> {
  const output = await runOrThrow(deps.run, "gh", ["pr", "view", url, "--json", FIELDS], {
    env: { ...deps.env, GH_TOKEN: token }
  });
  return parsePullRequest(JSON.parse(output) as RawPullRequest);
}

export const UNKNOWN_READS = 4;
export const UNKNOWN_WAIT_MS = 5_000;

export type PullRead = PullRequest | Error;

function unsettled(pull: PullRead): boolean {
  return !(pull instanceof Error) && pull.state === "OPEN" && pull.mergeable === "UNKNOWN";
}

export function pullOf(read: Map<string, PullRead>, url: string): PullRequest {
  const pull = read.get(url) as PullRead;
  if (pull instanceof Error) throw pull;
  return pull;
}

export async function settledPullRequests(
  deps: WorkerDeps,
  urls: string[],
  token: string,
  reads = UNKNOWN_READS
): Promise<Map<string, PullRead>> {
  const pulls = new Map<string, PullRead>();
  let pending = [...new Set(urls)];
  for (let read = 1; ; read += 1) {
    for (const url of pending) {
      pulls.set(url, await readPullRequest(deps, url, token).catch((err: Error) => err));
    }
    pending = pending.filter((url) => unsettled(pulls.get(url) as PullRead));
    if (pending.length === 0 || read >= reads) return pulls;
    await deps.wait(UNKNOWN_WAIT_MS);
  }
}

export async function settledPullRequest(deps: WorkerDeps, url: string, token: string): Promise<PullRequest> {
  return pullOf(await settledPullRequests(deps, [url], token), url);
}

export function followUpState(pull: PullRequest, needsHuman: boolean): FollowUpState {
  if (pull.state === "MERGED") return "merged";
  if (pull.state === "CLOSED") return "closed";
  if (needsHuman) return "needs human";
  if (pull.mergeable === "CONFLICTING") return "conflict";
  if (pull.checks === "failing") return "checks failing";
  if (pull.mergeable === "UNKNOWN") return "mergeability unknown";
  return "in review";
}

export function repoOf(url: string): string {
  return url.replace(/\/pull\/\d+.*$/, "");
}
