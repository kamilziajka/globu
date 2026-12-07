import os from "node:os";
import { describe, expect, it } from "vitest";
import { CLAIM_WINDOW_MS, claimMark, firstClaim, markToken } from "./claim.js";
import type { JiraComment } from "./jira.js";

function at(minute: number, body: string): JiraComment {
  const created = new Date(Date.UTC(2026, 11, 7, 15, minute, 0)).toISOString().replace("Z", "+0000");
  return { author: "Bot", created, body };
}

describe("claimMark", () => {
  it("names the host and the run and carries a token of its own", () => {
    const mark = claimMark("MR-7-20261207T153258Z", "mac.local", "a1b2c3");
    expect(mark).toEqual({
      token: "a1b2c3",
      body: "Claimed by the Globu worker on mac.local for run MR-7-20261207T153258Z (claim a1b2c3)."
    });
    const fresh = claimMark("MR-7-20261207T153258Z");
    expect(fresh.body).toContain(`on ${os.hostname()} for run`);
    expect(fresh.token).toMatch(/^[0-9a-f]{12}$/);
    expect(fresh.token).not.toBe(claimMark("MR-7-20261207T153258Z").token);
  });

  it("reads the token back from a mark and from nothing else", () => {
    expect(markToken(`${claimMark("MR-7-x", "desk", "ff00").body}\n`)).toBe("ff00");
    expect(markToken("Released by the Globu worker: (claim ff00).")).toBeNull();
  });
});

describe("firstClaim", () => {
  const own = claimMark("MR-7-x", "mac", "aa").body;
  const other = claimMark("MR-7-y", "desk", "bb").body;

  it("accepts a mark that no recent mark of another worker comes right before", () => {
    expect(firstClaim([at(0, own)], "aa")).toBe(true);
    expect(firstClaim([at(0, other), at(1, "Released by the Globu worker: x"), at(2, own)], "aa")).toBe(true);
    expect(firstClaim([at(0, other), at(0 + CLAIM_WINDOW_MS / 60_000 + 1, own)], "aa")).toBe(true);
    expect(firstClaim([at(0, own), at(0, other)], "aa")).toBe(true);
  });

  it("refuses when another mark came first or its own mark is missing", () => {
    expect(firstClaim([at(0, other), at(0, own)], "aa")).toBe(false);
    expect(firstClaim([at(0, other), at(0, own)], "bb")).toBe(true);
    expect(firstClaim([at(0, other)], "aa")).toBe(false);
  });

  it("keeps the window open across comments that do not end an attempt", () => {
    const between = [at(0, other), at(1, "Looks good to me."), at(2, own)];
    expect(firstClaim(between, "bb")).toBe(true);
    expect(firstClaim(between, "aa")).toBe(false);
    const handback =
      "## Summary\n\nDone.\n\n---\n\nPull requests:\n- https://github.com/o/r/pull/1\n\nRun MR-7-y as Bot: 3 turns.";
    expect(firstClaim([at(0, other), at(1, handback), at(2, own)], "aa")).toBe(true);
    expect(firstClaim([at(0, other), at(1, "Pull requests:\n- none yet"), at(2, own)], "aa")).toBe(false);
  });

  it("lets a mark exactly ten minutes after the winner win and one a minute earlier lose", () => {
    expect(CLAIM_WINDOW_MS).toBe(10 * 60_000);
    expect(firstClaim([at(0, other), at(9, own)], "aa")).toBe(false);
    expect(firstClaim([at(0, other), at(10, own)], "aa")).toBe(true);
  });

  it("counts only marks that won, so a stale mark holds an issue for the window and no longer", () => {
    const lost = claimMark("MR-7-z", "mac", "cc").body;
    expect(firstClaim([at(0, other), at(5, lost), at(9, own)], "aa")).toBe(false);
    expect(firstClaim([at(0, other), at(5, lost), at(11, own)], "aa")).toBe(true);
  });
});
