import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type GitEnv, gitAuthEnv } from "./auth.js";

export type Checkout = { root: string; commonDir: string };

const WORKTREE_PREFIX = "worktree ";

let stops: (error: GitError) => boolean = () => false;

export function stopOnGitError(test: (error: GitError) => boolean): void {
  stops = test;
}

export class GitError extends Error {
  readonly status: number | null;
  readonly code: string | undefined;
  readonly fatal: boolean;

  constructor(message: string, status: number | null, code: string | undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.fatal = stops(this);
  }
}

function passFatal(err: unknown): void {
  if ((err as GitError).fatal) throw err;
}

function git(args: string[], cwd?: string, auth: GitEnv = {}): string {
  try {
    return execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...auth },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch (err) {
    const { message, status = null, code } = err as Error & { status?: number | null; code?: string };
    throw new GitError(`git ${args.join(" ")} failed: ${message.trim()}`, status, code);
  }
}

export function isRepo(dir: string): boolean {
  try {
    return git(["rev-parse", "--is-inside-work-tree"], dir) === "true";
  } catch (err) {
    passFatal(err);
    return false;
  }
}

export function checkoutOf(dir: string): Checkout | null {
  try {
    const [root, commonDir] = git(
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      dir
    ).split("\n");
    return { root: path.resolve(root), commonDir: fs.realpathSync(commonDir) };
  } catch (err) {
    passFatal(err);
    return null;
  }
}

export function mainCheckout(dir: string): string {
  const [main, kind] = git(["worktree", "list", "--porcelain"], dir).split("\n");
  if (kind === "bare") return path.resolve(git(["rev-parse", "--show-toplevel"], dir));
  return fs.realpathSync(main.slice(WORKTREE_PREFIX.length));
}

export function worktreeRoots(dir: string): string[] {
  return git(["worktree", "list", "--porcelain"], dir)
    .split("\n")
    .filter((line) => line.startsWith(WORKTREE_PREFIX))
    .map((line) => path.resolve(line.slice(WORKTREE_PREFIX.length)));
}

export function defaultRevision(dir: string): string {
  try {
    return git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir);
  } catch (err) {
    passFatal(err);
    return "HEAD";
  }
}

export function hasPath(dir: string, revision: string, relPath: string): boolean {
  try {
    git(["cat-file", "-e", `${revision}:${relPath}`], dir);
    return true;
  } catch (err) {
    passFatal(err);
    return false;
  }
}

const MAX_RENAMES = 5;

function renameOf(dir: string, revision: string, relPath: string): string | null {
  const deletion = git(["log", revision, "--full-history", "--diff-filter=D", "--format=%H", "-1", "--", relPath], dir);
  if (deletion === "") return null;
  const fields = git(
    ["diff-tree", "-r", "-M", "-z", "--name-status", "--diff-filter=R", "--no-commit-id", deletion],
    dir
  ).split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    if (fields[index + 1] === relPath) return fields[index + 2];
  }
  return null;
}

export function renamedTo(dir: string, revision: string, relPath: string): string | null {
  try {
    let current = relPath;
    for (let hop = 0; hop < MAX_RENAMES; hop++) {
      const next = renameOf(dir, revision, current);
      if (next === null) return null;
      if (hasPath(dir, revision, next)) return next;
      current = next;
    }
    return null;
  } catch (err) {
    passFatal(err);
    return null;
  }
}

export function pathsNamed(dir: string, revision: string, name: string): string[] {
  const wanted = name.toLowerCase();
  try {
    return git(["ls-tree", "-r", "-t", "-z", "--name-only", revision], dir)
      .split("\0")
      .filter((entry) => path.posix.basename(entry).toLowerCase() === wanted);
  } catch (err) {
    passFatal(err);
    return [];
  }
}

export function remoteUrl(dir: string): string | null {
  try {
    return git(["remote", "get-url", "origin"], dir);
  } catch (err) {
    passFatal(err);
    const remotes = git(["remote"], dir).split("\n").filter(Boolean);
    return remotes.length === 1 ? git(["remote", "get-url", remotes[0]], dir) : null;
  }
}

export function headCommit(dir: string): string | null {
  try {
    return git(["rev-parse", "HEAD"], dir);
  } catch (err) {
    passFatal(err);
    return null;
  }
}

export function commitsBehind(dir: string): number {
  const revision = defaultRevision(dir);
  return revision === "HEAD" ? 0 : Number(git(["rev-list", "--count", `HEAD..${revision}`], dir));
}

export function clone(repoUrl: string, destDir: string, shallow: boolean, ref?: string): void {
  const depth = shallow ? ["--depth", "1"] : [];
  const branch = ref === undefined ? [] : ["--branch", ref];
  git(["clone", ...depth, ...branch, repoUrl, destDir], undefined, gitAuthEnv(repoUrl));
}

export function pull(dir: string, repoUrl: string | null): void {
  git(["pull", "--ff-only"], dir, gitAuthEnv(repoUrl));
}

export function fetch(dir: string): void {
  git(["fetch", "--quiet"], dir);
}
