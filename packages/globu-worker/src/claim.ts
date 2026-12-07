import { randomBytes } from "node:crypto";
import os from "node:os";
import type { JiraComment } from "./jira.js";

export const CLAIM_WINDOW_MS = 10 * 60_000;
const MARK = /^Claimed by the Globu worker on .+ for run \S+ \(claim ([0-9a-f]+)\)\.$/;

export const RELEASED = "Released by the Globu worker: ";
const HANDED_BACK = /^Pull requests:\s*$[\s\S]*^Run \S+ as /m;

export type ClaimMark = { token: string; body: string };

export function endsAttempt(body: string): boolean {
  return body.startsWith(RELEASED) || HANDED_BACK.test(body);
}

export function claimMark(run: string, host = os.hostname(), token = randomBytes(6).toString("hex")): ClaimMark {
  return { token, body: `Claimed by the Globu worker on ${host} for run ${run} (claim ${token}).` };
}

export function markToken(body: string): string | null {
  return MARK.exec(body.trim())?.[1] ?? null;
}

export function firstClaim(comments: JiraComment[], token: string): boolean {
  let winner: JiraComment | null = null;
  for (const comment of comments) {
    const mark = markToken(comment.body);
    if (mark === null) {
      if (endsAttempt(comment.body)) winner = null;
      continue;
    }
    const won = winner === null || Date.parse(comment.created) - Date.parse(winner.created) >= CLAIM_WINDOW_MS;
    if (won) winner = comment;
    if (mark === token) return won;
  }
  return false;
}
