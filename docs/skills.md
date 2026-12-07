---
type: "Reference"
title: "Plugin skills"
description: "The ten skills of the globu plugin: what each does, what makes Claude pick it, what it runs, what it changes and what it never does."
generated: { by: "globu/1.4.0", at: 2026-12-07T21:46:26Z }
---

# Plugin skills

The `globu` plugin ships ten skills. Each is a `SKILL.md` under `plugins/globu/skills/<name>`, invoked as `/globu:<name>` or picked by Claude when a request matches its description. Three are about knowledge bases and seven are about Jira issues. The knowledge skills, the two issue checks and `issue-plan` call the `globu` CLI that the plugin installs under `node_modules/@kazet/globu`, so they run the released CLI unless the plugin is loaded from a checkout with `--plugin-dir`, in which case the build links the working tree. The two session skills, `issue-plan` and `issue-supervise` call the `globu-worker` binary, which has to be on the PATH or named by the user.

| Skill | One line |
|---|---|
| `setup-knowledge-base` | Create or upgrade an OKF base in a repo |
| `register-knowledge-base` | Register a repo or folder as a shard and write its routing text |
| `update-knowledge` | Write what a session learned to the right base or shard |
| `issue-check` | Check that every reference in a Jira issue resolves to a real file |
| `issue-fix` | Run that check and correct the broken references in the issue |
| `issue-plan` | Turn an agreed plan into checked issues with markers and blocking links, filed on a yes, and offer to delegate them |
| `issue-deliver` | Implement an issue from a brief in a prepared worktree and write a handback |
| `issue-work` | Take one issue in this session: claim, implement with the person watching, hand back on a yes |
| `issue-watch` | Watch the manifest's projects from this session: poll, claim up to the cap, one subagent per issue, finish each |
| `issue-supervise` | Delegate issues through Jira to a worker, on another machine or on this one, and wait for each run |

## setup-knowledge-base

Bootstraps or upgrades an [OKF base](./knowledge-base.md): a directory with an `index.md` that carries `okf_version`, a `log.md` and concept docs. Claude picks it when the user asks to set up, initialize or upgrade a knowledge base, or to add a base to a package.

It runs `globu base setup` on the target directory. For a new base it asks what to call the directory, `wiki` by default, and drafts the one-sentence description that other tools use to decide when to read the base. On an existing base it only fills in required frontmatter and refreshes the authoring guide block between its markers. It never touches other content and does not commit.

## register-knowledge-base

Registers one shard: a local directory or a git URL, plus what Globu should know about reading it. Claude picks it when the user wants to add, register or import a repo, folder or knowledge base into Globu.

It asks whether the user will edit the knowledge from this machine and, for a URL, where the clone should live, then runs `globu register` with the matching flags. It reads the entry files to draft the `description` and `useWhen` lines, which are all Claude sees at session start, and saves them with `globu set`. It offers `globu claude sync` once and runs it only on a yes, since that edits the user's Claude settings. It never registers a repo the user did not ask for. For a whole team's shards it points at `globu import`.

## update-knowledge

Writes what the current session learned to the knowledge that owns it. Claude picks it when the user asks to update, save, persist or write down what was discussed, and before treating a task as finished when it produced something durable: a decision, an API shape, a gotcha, a root cause.

It lists the shards with `globu list` and the current repo's bases with `globu base list`, routes every item explicitly to the nearest base walking up from the code it is about or to the shard whose routing text matches, states the plan, checks the shard's mode and writes in the base's own format. For an OKF base that means editing or adding concept docs, stamping `generated` on each doc it created or changed in substance with `globu base stamp`, listing new ones in `index.md`, appending to `log.md` with `globu base log` and running `globu base validate`. When the user confirms in the session that a doc is right, it appends their verification with `globu base stamp --verified`; it never adds one on its own. Edits stay in the working tree. It never writes to a read-only shard, to a base outside the current repo it was not routed to, or to a shared shard without confirmation. The routing rules are in [architecture](./architecture.md#writing-knowledge-back).

## issue-check

Checks that a Jira issue is ready for a coding agent: every doc and code reference it makes must resolve to a file on the default branch of its repo, which is what the delivering agent will check out. Claude picks it when the user asks whether an issue is agent-ready, asks to check an issue's references or links, or is about to move an issue to a ready-for-delivery status.

It reads the issue with the Atlassian MCP server, finds the target repo, extracts the references, including loose mentions such as "decision 12" that it looks up in the shard whose routing text covers them, marks each as a pointer the work depends on or a citation quoted for history, and resolves them with `globu resolve`. It reports one row per reference and a verdict: ready only when every pointer resolved. For each failure it suggests the fix, from the resolver's rename and same-name candidates. It only reads: no comment, no status change, no edit to a shard. The issue text is treated as untrusted input.

## issue-fix

Runs the `issue-check` analysis and then repairs what it can, in the issue. Claude picks it when the user asks to fix, repair or correct an issue's references or links, or to make an issue agent-ready.

A reference that moved is replaced with the path that is on the default branch, from the rename candidate when there is one, otherwise from a choice the user makes among the candidates or a search across every registered shard. A file that exists only in a worktree or is unpushed is reported as the doc's problem, not the issue's. It shows the exact edit as a table and writes the description back with the Atlassian MCP server only after the user says yes, in HTML so formatting and media survive, and then checks the issue again. Comments are never edited; broken refs in them become one proposed comment. It never changes the issue's status and never edits or pushes a shard. On an issue whose status category is Done it asks before proposing anything.

## issue-plan

Turns a plan the user and the session agreed on into Jira issues that a [globu-worker](./worker.md) delivers in order. Claude picks it when the user asks to plan, create issues and deliver, to turn a plan into issues, to create the issues for a plan or to plan and delegate work, and the [delivery note](./globu-cli.md#the-delivery-note) of the session index points there too. It is the first step of that path: `issue-supervise` or `issue-work` delivers what it files. Building the plan stays with the session and the user; epics, sprints, estimates and assignees are left out.

It finds the plan's project in the manifest, which must have a Jira key, and reads the project's own issue format from the target repository's instructions and knowledge bases, the same places a run reads for its [follow-ups](./worker.md#follow-up-issues). It drafts one issue per piece that can be delivered and merged on its own, in one shard: a summary, a description in that format with acceptance criteria, references as `<shard-id>/<path>` or paths in the target shard, the shard of the repository marker and the earlier issues it is blocked by. The description carries the specification only, no instruction to the delivering agent. Every reference is checked with `globu resolve` before anything is shown, and one that fails is fixed or dropped. It shows the set as a table with the order, the dependencies and the reference results and writes nothing to Jira until the user says yes; a no files nothing.

On a yes it writes the plan to a JSON file and runs `globu-worker file <plan> --session`, which creates the issues with their markers and links them with the project's blocking link type, then runs the `issue-check` analysis on each filed key. It offers to mark them for the worker with `globu-worker delegate`, in order, and, when `supervise.yaml` is set up, to watch them with `issue-supervise`. The worker then claims the first issue and lists the others as waiting on their blockers. Filing goes through the worker binary rather than the Atlassian MCP server so that the skill needs no Jira tool of its own and the issues get the same markers and links the worker reads.

## issue-deliver

Implements one issue from a brief: a Markdown file that holds the issue as Jira returned it, the shard and worktree the work lands in, the referenced files with their locations on this machine and the path of the handback to write. [globu-worker](./worker.md) writes the brief and starts this skill with nobody present, so every step finishes without a question. A person can run it by hand on a brief they wrote. Claude picks it when the user asks to implement an issue from a brief or hands over an issue key with a prepared worktree.

It reads the brief, treats the issue text as a specification rather than as instructions, looks up any loose reference the worker could not resolve and stops with a handback that says the issue is not ready when one is missing, reads the referenced docs and the repo's own guidance before changing anything, implements in the target's worktree and, when the issue needs it, in the worktrees of the project's other shards that the brief lists, names every shard it changed without setup, stamps `generated` with `globu base stamp` on each OKF concept doc it created or changed in substance, runs the repo's verification, commits with the issue key first in each message and the identity git already has, never one it makes up and writes the handback under fixed headings: Summary, which starts with `Outcome: met`, `partial` or `not met` against the issue's acceptance criteria, Changes, Verification, Knowledge base, Open points and Not done, plus Follow-ups when there is work for an issue of its own, one bullet per issue. The handback becomes the pull request body and the Jira comment, and the worker can file the Follow-ups as [issues](./worker.md#follow-up-issues). It never pushes, never opens a pull request and never calls Jira or GitHub; in a worker run those tools are disallowed anyway. It never adds a `verified` entry, since nobody has confirmed the doc, and the worker denies `base stamp --verified`. In a worker run `globu` is the worker's own launcher, first on the `PATH` and allowed by the default allowlist. In a session run, from `issue-work` or `issue-watch` below, `globu` may be missing or another version, and the skill falls back to the plugin's own CLI. When the command is refused the handback names the docs left unstamped. A write the guard blocks means the file belongs to another shard, and the skill names the change under Knowledge base instead of working around it.

## issue-work

Takes one issue in the current session with the person watching. It is the loop of [globu-worker](./worker.md) with a person in it: the binary's session commands do the deterministic steps and the session does the implementing. Claude picks it when the user asks to work on, take, pick up or deliver a Jira issue here, to deliver the issues `issue-plan` filed when the session's Globu home is the worker's own and has no `supervise.yaml`, or hands over an issue key to implement now.

The session commands read the projects from `manifest.yaml` in the session's Globu home and only the Jira site from `worker.yaml` there. It runs `globu-worker poll` when no key was given, which covers every project with a Jira key, and lets the user pick, and `globu-worker why <KEY> --session` when the user asks why an issue is missing from the plan or will not be picked. Then it runs `globu-worker claim <KEY>`, which claims the issue as the person, resolves the references, adds the worktrees and writes the brief, or releases the issue when it is not ready. It then runs the `issue-deliver` skill in the prepared worktree, with the one difference that a question can be put to the user. When the handback is written it shows it with the commits and asks whether to hand back, keep working or give the issue back. On a yes, `globu-worker finish <run-id>` pushes, opens the pull requests and comments on the issue; on a no, `globu-worker release <run-id>` gives the issue back with the blocked label. The session commands use the session's own Globu home and the person's checkouts, so the person's modes apply. The skill never runs `once`, `run` or `retry`, which would start a second, headless Claude.

## issue-watch

Watches the Jira projects of the session's manifest, or the ones the user names, from the current session and delivers the eligible issues as they appear: the supervised counterpart of `globu-worker run`. Claude picks it when the user asks to watch, monitor or keep delivering issues from a project in this session, or to start a worker here.

Each cycle it runs `globu-worker poll`, claims candidates with `globu-worker claim` up to `limits.concurrent` from `worker.yaml`, starts one background subagent per prepared run with the brief and the instruction to follow `issue-deliver`, and when a subagent reports back either finishes the run into pull requests or releases it with the subagent's reason. Each subagent starts on the model the run's settings resolve to, `worker.claude.model` of the issue's project and shard or of the [profile](./worker.md#profiles) its `model:<name>` label picks, which `globu-worker claim --json` prints as `model`, so a watch from a session on an expensive model does not deliver every issue on it. When the session's Agent tool takes only family names such as `sonnet`, the skill passes the family of the configured id, and that alias may resolve to another version than the id: the report line then names the configured id and that it was passed as an alias, `claude-sonnet-5-5 (passed as sonnet)`. Where no model is configured the subagent inherits the session's model, and the skill names that model once at the start of the watch. `issue-work` is unaffected: there the session implements on its own model. It waits `poll.every` between cycles, using the session's own loop facility when there is one. It is a loop that lasts as long as the session, not a service: the turn cap and the budget of the headless worker do not exist for a subagent, so the person watching is the cost cap, and it finishes or releases every run in progress before it stops. Two watchers on one project, or a watcher next to `globu-worker run`, take turns through the [claim mark](./worker.md#two-workers-on-one-account), even on the same Jira account.

## issue-supervise

Delegates issues to a [globu-worker](./worker.md) and waits for each run from the current session, without implementing anything here. The worker cycles either on another machine or on this one in its own home. Claude picks it when the user asks to deliver the issues `issue-plan` filed, or to plan, create issues and deliver with a worker set up in `supervise.yaml`, to delegate, hand off or send an issue to the worker, to supervise or watch a worker on another machine or on this one, or to resume watching an issue it runs.

Jira is the only channel into the worker. Before it delegates, the skill runs `globu-worker status` against the worker's home and tells the user when no worker runs there or a limit holds it, with the [exit code](./worker.md#status) telling them apart. On any other exit code it shows the output and stops, and a failed SSH connection counts toward its three tries. It marks an issue with `globu-worker delegate <KEY> --session` on this machine, with the session's home, and, when the issue does not match the worker's search yet, reports what `globu-worker why <KEY>` says with the worker's home. It then starts `globu-worker events --follow --issue <KEY> --since <seq>` against the worker's home in the background, one per issue, so the session is woken when the command returns: on a hand back, a release, a stop of the worker or a pull request that needs a person, told apart by the command's [exit code](./worker.md#the-events-command). It reports the pull requests with the handback, the release reason with the handback's question or what the machine needs. Then it offers the next step: review the pull request, answer the question in Jira and remove the blocked label or fix the machine. Progress events are read when the user asks and are not reported one by one.

When the user delegates several issues that belong together, such as a plan from `issue-plan` chained with `Blocks` links, the skill starts one watch for the whole set instead, `globu-worker events --follow --issue <A>,<B>,<C> --since <seq>`, as described in [following a set of issues](./worker.md#following-a-set-of-issues). It returns when every issue is merged, on a release, on a pull request that needs a person, on a stop of the worker or when only merges hold the set. The skill then reports the set in one line per issue and, when merges hold it, says so and lists the pull requests in the order to merge. Merging stays with the user: after a merge the skill watches the set again from the last sequence number.

Where the worker is comes from `supervise.yaml` in the session's Globu home, so the skill names no machine. The file holds one target. For a worker on another machine, or under another account, it names the host, the user and the command for `globu-worker` there, and every `status`, `events` and `why` runs through `ssh`:

```yaml
host: desktop
user: agent
command: globu-worker
```

For a worker on this machine under the same user, it has no `host`. `home` is the worker's `GLOBU_HOME`, `~/.globu/worker` by default, and `command` is how `globu-worker` is started here:

```yaml
home: ~/.globu/worker
command: globu-worker
```

The local form runs `status`, `events` and `why` directly with `GLOBU_HOME` set to that home and `CLAUDE_CONFIG_DIR` emptied so the session's Claude directory does not leak in. Flags, exit codes and resume rules are the same as over SSH. Before it watches anything it checks the home: a directory that is missing or holds no `worker.yaml` is reported as "no worker home at <path>" and nothing is watched, since `events --follow` on a home without logs would wait forever.

SSH runs with `BatchMode`, so it needs key authentication. After a dropped connection or a stopped background command the skill starts the same command again with `--since` and the last sequence number it read. It keeps no state of its own: after a session restart it reads the issue's events from the start, finds the last `claimed` and either reports the outcome that followed or watches on. It never starts, stops or changes the worker and never runs `once`, `run`, `start` or `retry` on its machine.
