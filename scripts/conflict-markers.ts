import { execFileSync } from "node:child_process";
import path from "node:path";
import { conflictsInFiles } from "../packages/knowledge-base/src/conflicts.ts";

const root = path.join(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const found = conflictsInFiles(root, files);
for (const message of found) console.error(message);
if (found.length > 0) process.exitCode = 1;
