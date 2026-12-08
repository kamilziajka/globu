import path from "node:path";
import { reportConflictsInRepo } from "../packages/knowledge-base/src/conflicts.ts";

process.exitCode = reportConflictsInRepo(path.join(import.meta.dirname, ".."), console.error);
