import { describe, expect, it } from "vitest";
import { conflictMarkerLines } from "./conflicts.js";

const open = `${"<".repeat(7)} HEAD`;
const separator = "=".repeat(7);
const close = `${">".repeat(7)} origin/main`;

describe("conflictMarkerLines", () => {
  it("finds every line of a conflict block", () => {
    const text = ["a", open, "ours", separator, "theirs", close, "b"].join("\r\n");
    expect(conflictMarkerLines(text, false)).toEqual([2, 4, 6]);
  });

  it("finds a stray closing line on its own", () => {
    expect(conflictMarkerLines(["- entry", close, ""].join("\n"), true)).toEqual([2]);
  });

  it("leaves a separator that is not between an opening and a closing line", () => {
    expect(conflictMarkerLines(["Title", separator, "text"].join("\n"), true)).toEqual([]);
    expect(conflictMarkerLines([open, separator].join("\n"), true)).toEqual([1]);
    expect(conflictMarkerLines([separator, close].join("\n"), true)).toEqual([2]);
    expect(conflictMarkerLines(["<".repeat(7), ">".repeat(7)].join("\n"), false)).toEqual([]);
  });

  it("skips markers inside fenced code blocks of Markdown", () => {
    const text = ["```text", open, separator, close, "~~~", "````", "~~~~", open, close, "~~~~"].join("\n");
    expect(conflictMarkerLines(text, true)).toEqual([]);
    expect(conflictMarkerLines(text, false)).toEqual([2, 3, 4, 8, 9]);
  });

  it("checks lines after a fence closes and inside an unclosed fence does not", () => {
    expect(conflictMarkerLines(["```", "x", "```", close].join("\n"), true)).toEqual([4]);
    expect(conflictMarkerLines(["```", close].join("\n"), true)).toEqual([]);
  });
});
