import { describe, expect, it } from "vitest";
import type { PullRequest } from "./pulls.js";
import { commentsPath, reviewBrief, reviewedMark, unanswered } from "./reviews.js";

describe("review comments", () => {
  it("reads the comment endpoints of a pull request and refuses another address", () => {
    const url = "https://github.com/acme/backend/pull/12";
    expect(commentsPath(url, "pulls")).toBe("repos/acme/backend/pulls/12/comments");
    expect(commentsPath(url, "issues")).toBe("repos/acme/backend/issues/12/comments");
    expect(() => commentsPath("https://github.com/acme/backend", "pulls")).toThrow(
      "https://github.com/acme/backend is not the address of a pull request"
    );
  });

  it("lists the conflicted files and says none where a review has no inline comment or no conversation comment", () => {
    const pull = {
      url: "https://github.com/acme/backend/pull/12",
      number: 12,
      title: "MR-7: Change x",
      state: "OPEN" as const,
      mergeable: "CONFLICTING",
      head: "agent/MR-7",
      base: "main",
      checks: "none" as const,
      failing: []
    };
    const brief = reviewBrief({
      pull,
      review: { inline: [], comments: [], readTo: "" },
      conflicted: ["src/x.ts"],
      original: "/runs/MR-7",
      handbackFile: "/runs/MR-7-review/handback.md",
      rules: ["Bash runs only..."]
    });
    expect(brief).toContain(
      "## Conflicted files\n\n- src/x.ts\n\n## Inline comments\n\nnone\n\n## Conversation comments\n\nnone\n"
    );
    expect(brief).toContain("Write the handback to `/runs/MR-7-review/handback.md`");
  });

  it("keeps the inline comments and the summary that came after what the worker's last review read", () => {
    const inline = [
      { id: 1, inReplyTo: null, path: "a.ts", line: 3, body: "old", created: "2026-11-13T09:00:00Z" },
      { id: 2, inReplyTo: null, path: "b.ts", line: null, body: "new", created: "2026-11-13T11:00:00Z" }
    ];
    const comments = [
      { body: `${reviewedMark("2026-11-13T09:30:00Z")}\n\nfirst`, created: "2026-11-13T10:00:00Z" },
      { body: `${reviewedMark("2026-11-13T07:00:00Z")}\n\nearlier`, created: "2026-11-13T08:00:00Z" },
      { body: "summary", created: "2026-11-13T11:00:00Z" }
    ];
    expect(unanswered(inline, comments)).toEqual({
      inline: [{ path: "b.ts", line: null, body: "new" }],
      comments: ["summary"],
      readTo: "2026-11-13T11:00:00Z"
    });
  });

  it("keeps every conversation comment nobody answered, in order, and quotes each in the brief", () => {
    const comments = [
      { body: "Please also rename y.", created: "2026-11-13T09:10:00Z" },
      { body: "## Review\n\nOne finding.", created: "2026-11-13T09:20:00Z" }
    ];
    const review = unanswered([], comments);
    expect(review.comments).toEqual(["Please also rename y.", "## Review\n\nOne finding."]);
    const brief = reviewBrief({
      pull: { url: "https://github.com/acme/backend/pull/12", head: "agent/MR-7", base: "main" } as PullRequest,
      review,
      conflicted: [],
      original: "/runs/MR-7",
      handbackFile: "/runs/MR-7-review/handback.md",
      rules: []
    });
    expect(brief).toContain(
      "## Conversation comments\n\n> Please also rename y.\n\n---\n\n> ## Review\n>\n> One finding.\n"
    );
  });

  it("keeps a comment written while a review run was working, before its marker", () => {
    const inline = [
      { id: 1, inReplyTo: null, path: "a.ts", line: 3, body: "read", created: "2026-11-13T09:00:00Z" },
      { id: 2, inReplyTo: null, path: "b.ts", line: 4, body: "during", created: "2026-11-13T09:40:00Z" }
    ];
    const comments = [
      { body: "read summary", created: "2026-11-13T09:00:00Z" },
      { body: "summary during the run", created: "2026-11-13T09:45:00Z" },
      { body: `${reviewedMark("2026-11-13T09:00:00Z")}\n\n## Fixed`, created: "2026-11-13T10:00:00Z" }
    ];
    expect(unanswered(inline, comments)).toEqual({
      inline: [{ path: "b.ts", line: 4, body: "during" }],
      comments: ["summary during the run"],
      readTo: "2026-11-13T10:00:00Z"
    });
  });
});
