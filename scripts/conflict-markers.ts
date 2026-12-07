import path from "node:path";
import { conflictsInRepo } from "../packages/knowledge-base/src/conflicts.ts";

const found = conflictsInRepo(path.join(import.meta.dirname, ".."));
for (const message of found) console.error(message);
if (found.length > 0) process.exitCode = 1;
