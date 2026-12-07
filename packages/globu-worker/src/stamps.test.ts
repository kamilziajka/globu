import { describe, expect, it } from "vitest";
import { settledStamps } from "./stamps.js";

const EARLY = 'generated: { by: "globu/1.4.0", at: 2026-12-07T10:00:00Z }';
const LATE = 'generated: { by: "globu/1.4.0", at: 2026-12-07T22:00:00Z }';

function doc(ours: string, theirs: string, body = "# Doc\n"): string {
  return ["---", "type: concept", "<<<<<<< HEAD", ours, "=======", theirs, ">>>>>>> origin/main", "---", body].join(
    "\n"
  );
}

describe("settledStamps", () => {
  it("keeps the later generated line on either side", () => {
    const settled = ["---", "type: concept", LATE, "---", "# Doc\n"].join("\n");
    expect(settledStamps(doc(EARLY, LATE))).toBe(settled);
    expect(settledStamps(doc(LATE, EARLY))).toBe(settled);
  });

  it("reads a diff3 base section", () => {
    const text = ["---", "<<<<<<< HEAD", LATE, "||||||| base", "generated: {}", "=======", EARLY, ">>>>>>> x", "---"];
    expect(settledStamps(text.join("\n"))).toBe(["---", LATE, "---"].join("\n"));
  });

  it("leaves a verified line to Claude, since either side can hold entries the other lacks", () => {
    const ours = 'verified: [{ by: "kim", at: 2026-12-01T10:00:00Z }, { by: "lee", at: 2026-12-03T10:00:00Z }]';
    const theirs = 'verified: [{ by: "kim", at: 2026-12-01T10:00:00Z }, { by: "sam", at: 2026-12-05T10:00:00Z }]';
    expect(settledStamps(doc(ours, theirs))).toBeNull();
    expect(settledStamps(doc(theirs, ours))).toBeNull();
  });

  it("settles a file with CRLF line ends", () => {
    const text = doc(EARLY, LATE).replaceAll("\n", "\r\n");
    expect(settledStamps(text)).toBe(["---", "type: concept", LATE, "---", "# Doc\r\n"].join("\r\n"));
  });

  it("leaves everything else to Claude", () => {
    expect(settledStamps(`# Doc\n${doc(EARLY, LATE)}`)).toBeNull();
    expect(settledStamps(doc(`${EARLY}\ntitle: A`, LATE))).toBeNull();
    expect(settledStamps(doc(EARLY, `${LATE}\ntitle: B`))).toBeNull();
    expect(settledStamps(doc("title: A", "title: B"))).toBeNull();
    expect(settledStamps(doc(EARLY, LATE.replace("generated", "verified")))).toBeNull();
    expect(settledStamps(doc(EARLY, "generated: { by: x }"))).toBeNull();
    expect(settledStamps(doc("generated: { by: x }", LATE))).toBeNull();
    expect(settledStamps(doc(EARLY, LATE, "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n"))).toBeNull();
    expect(settledStamps("---\ntype: concept\n---\n# Doc\n")).toBeNull();
  });
});
