import { randomBytes } from "node:crypto";
import os from "node:os";
import type { JiraComment } from "./jira.js";

export const CLAIM_WINDOW_MS = 10 * 60_000;
const MARK = /^Claimed by the Globu worker on .+ for run \S+ \(claim ([0-9a-f]+)\)\.$/;

export type ClaimMark = { token: string; body: string };

export function claimMark(run: string, host = os.hostname(), token = randomBytes(6).toString("hex")): ClaimMark {
  return { token, body: `Claimed by the Globu worker on ${host} for run ${run} (claim ${token}).` };
}

export function markToken(body: string): string | null {
  return MARK.exec(body.trim())?.[1] ?? null;
}

export function firstClaim(comments: JiraComment[], token: string): boolean {
  const own = comments.findIndex((comment) => markToken(comment.body) === token);
  if (own === -1) return false;
  const before = comments[own - 1];
  if (before === undefined || markToken(before.body) === null) return true;
  return Date.parse(comments[own].created) - Date.parse(before.created) > CLAIM_WINDOW_MS;
}
