import type { Runner } from "./exec.js";

const IDENT_VARIABLES = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"];
const IDENT_DATE_RE = / \d+ [+-]\d{4}$/;

export const GLOBAL_IDENTITY = "user.name and user.email with git config --global";

export async function gitIdentity(run: Runner, cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const found: string[] = [];
  for (const variable of IDENT_VARIABLES) {
    const result = await run("git", ["var", variable], { cwd, env });
    if (result.code !== 0) return null;
    found.push(result.stdout.trim().replace(IDENT_DATE_RE, ""));
  }
  return found[0];
}
