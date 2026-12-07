import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Io } from "../../globu-cli/src/cli/index.js";
import { appendLog, generatedActor, stampDocs, stampTime } from "../../knowledge-base/src/index.js";

export const LAUNCHER_COMMAND = "globu";
export const WORKER_SCRIPT = fileURLToPath(import.meta.url);
export const COMPANIONS_ENV = "GLOBU_RUN_COMPANIONS";

const STAMP_USAGE = "usage: globu base stamp <files...>";
const LOG_USAGE = "usage: globu base log <docsDir> <date> <entries...> [--title <text>]";
const ONLY = `a worker run has only \`globu base stamp <files...>\` and \`globu base log <docsDir> <date> <entries...>\` from Globu`;
const NO_VERIFIED = "`globu base stamp --verified` is not available in a worker run: a verification needs a person";

export function launcherDir(home: string): string {
  return path.join(home, "bin");
}

function shQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

export function shLauncher(node: string, script: string, platform: NodeJS.Platform): string {
  const forShell = (file: string) => (platform === "win32" ? file.replaceAll("\\", "/") : file);
  return `#!/bin/sh\nexec ${shQuote(forShell(node))} ${shQuote(forShell(script))} ${LAUNCHER_COMMAND} "$@"\n`;
}

export function cmdLauncher(node: string, script: string): string {
  return `@"${node}" "${script}" ${LAUNCHER_COMMAND} %*\r\n`;
}

function writeIfChanged(file: string, content: string): void {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current !== content) fs.writeFileSync(file, content, { mode: 0o755 });
}

export function writeLaunchers(dir: string, node: string, script: string, platform: NodeJS.Platform): void {
  fs.mkdirSync(dir, { recursive: true });
  writeIfChanged(path.join(dir, LAUNCHER_COMMAND), shLauncher(node, script, platform));
  writeIfChanged(path.join(dir, `${LAUNCHER_COMMAND}.cmd`), cmdLauncher(node, script));
}

export function withDirOnPath(env: NodeJS.ProcessEnv, dir: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const current = env[key];
  const delimiter = platform === "win32" ? ";" : ":";
  return { ...env, [key]: current ? `${dir}${delimiter}${current}` : dir };
}

function refused(io: Io, message: string): number {
  io.err(message);
  return 2;
}

function attempt(io: Io, action: () => string): number {
  try {
    io.out(action());
    return 0;
  } catch (err) {
    io.err(`globu: ${(err as Error).message}`);
    return 1;
  }
}

function stamp(rest: string[], io: Io): number {
  if (rest.includes("--verified")) return refused(io, NO_VERIFIED);
  const option = rest.find((arg) => arg.startsWith("-"));
  if (option !== undefined) return refused(io, `unknown option ${option}, ${STAMP_USAGE}`);
  if (rest.length === 0) return refused(io, STAMP_USAGE);
  const at = stampTime();
  return attempt(io, () =>
    stampDocs(
      rest.map((file) => path.resolve(io.cwd, file)),
      "generated",
      () => ({ by: generatedActor(), at })
    )
      .map((result) => `${result.field}\t${path.relative(io.cwd, result.file)}\t${result.by}\t${result.at}`)
      .join("\n")
  );
}

function companionRoots(env: NodeJS.ProcessEnv): string[] {
  return (env[COMPANIONS_ENV] ?? "")
    .split(path.delimiter)
    .filter((tree) => path.isAbsolute(tree) && fs.existsSync(tree))
    .map((tree) => fs.realpathSync(tree));
}

function log(rest: string[], io: Io, env: NodeJS.ProcessEnv): number {
  const at = rest.indexOf("--title");
  const title = at === -1 ? undefined : rest[at + 1];
  const args = at === -1 ? rest : [...rest.slice(0, at), ...rest.slice(at + 2)];
  const option = args.find((arg) => arg.startsWith("--"));
  if (option !== undefined) return refused(io, `unknown option ${option}, ${LOG_USAGE}`);
  if (args.length < 3 || (at !== -1 && title === undefined)) return refused(io, LOG_USAGE);
  const [docsDir, date, ...entries] = args as [string, string, ...string[]];
  const root = fs.realpathSync(io.cwd);
  const dir = path.resolve(root, docsDir);
  const real = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
  const held = fs.statSync(real, { throwIfNoEntry: false })?.isDirectory() === true;
  const linked = held && fs.lstatSync(path.join(real, "log.md"), { throwIfNoEntry: false })?.isSymbolicLink() === true;
  const inside = [root, ...companionRoots(env)].some((tree) => real === tree || real.startsWith(`${tree}${path.sep}`));
  if (linked || !inside) return refused(io, `${docsDir} is outside the run's worktree and its companion worktrees`);
  return attempt(io, () => `updated ${path.relative(root, appendLog(real, date, entries, title))}`);
}

export function launcherMain(args: string[], io: Io, env: NodeJS.ProcessEnv = {}): number {
  if (args[0] === "base" && args[1] === "stamp") return stamp(args.slice(2), io);
  if (args[0] === "base" && args[1] === "log") return log(args.slice(2), io, env);
  return refused(io, ONLY);
}
