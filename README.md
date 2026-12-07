# Globu

Globu joins your knowledge bases and plugs into Claude Code so Claude can find the right knowledge for a task and write new knowledge back after a session.

Website and docs: [globu.kazet.blog](https://globu.kazet.blog)

This repo ships one Claude Code plugin, **[globu](plugins/globu/README.md)**, with ten skills, described in [plugin skills](docs/skills.md):

- `/globu:setup-knowledge-base` bootstraps or upgrades an [OKF](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md) knowledge base (a `wiki` directory by default) inside a repo. A repo can hold many.
- `/globu:register-knowledge-base` adds a repo to a per-user registry of knowledge shards, so every session knows which knowledge exists on this machine, when to consult it and where it may write.
- `/globu:update-knowledge` writes what a session learned to the right base or shard.
- `/globu:issue-check` checks that every doc and code reference in a Jira issue resolves to a file a coding agent will be able to open.
- `/globu:issue-fix` runs the same check and corrects the broken references in the issue once you confirm the edit.
- `/globu:issue-plan` turns a plan agreed in the session into Jira issues with repository markers and blocking links, files them on your yes and offers to delegate them.
- `/globu:issue-deliver` implements an issue from a brief in the worktree it runs in and writes a handback for the reviewer.
- `/globu:issue-work` takes one issue in the current session: claims it, implements it with you watching and hands back through a pull request on your yes.
- `/globu:issue-watch` watches the Jira projects of your manifest from the current session and delivers the eligible issues through subagents, up to a concurrency cap.
- `/globu:issue-supervise` delegates issues through Jira to a worker, on another machine over SSH or on this one in its own home, and waits for each run, then reports the pull requests or why the issue came back.

Hooks index the registered shards at session start, guard edits to shards that are read-only or ask-first and validate a base right after an edit. Nothing needs a registered shard: inside one repo the bases work on their own.

The `globu base` commands keep a base healthy: `validate` checks the frontmatter, including the OKF trust fields, `lint` reports broken links, orphans, index entries that drifted from their doc and stale docs (also as Markdown for a CI step), `stale` lists docs past their `stale_after` and `stamp` records who wrote or verified a doc. See [knowledge bases](docs/knowledge-base.md).

A second, optional plugin, **[globu-status](mods/globu-status/README.md)**, is a Claude Code mod that shows in every session how much has happened since the knowledge was last updated, with a button that runs the update.

A separate program, **[globu-worker](docs/worker.md)**, polls a Jira project for issues a person marked ready for an agent, runs Claude Code headless in a worktree of the right shard with the index and the guard in place, opens a pull request and reports back on the issue. It keeps following its pull requests: it repairs conflicts and failing checks by merging the base branch in, moves the issue to done once merged and holds new work while too many are open. An issue linked as blocked by another waits until that one is done, so dependent issues are delivered one after another. The follow-ups a run lists in its handback can be filed as Jira issues linked to the original, and an issue released without commits carries the run's handback, so the reporter sees why. `globu-worker hold gpu -- <command>` lets a render script or a commit hook take the same lock as the worker's runs. `globu-worker start` checks Jira, GitHub and Claude side by side and lets you pick the next issue, or the next pull request to repair, from a live list in the terminal.

## Install

```sh
claude plugin marketplace add kamilziajka/globu
claude plugin install globu@globu
```

Then start a new Claude Code session: a session that was already running does not load the plugin's skills and hooks.

Optional, the status mod:

```sh
claude plugin install globu-status@globu
```

To pick up a new release later, with the last line only when the status mod is installed:

```sh
claude plugin marketplace update globu
claude plugin update globu@globu
claude plugin update globu-status@globu
```

The plugin runs its CLI from an npm package that Claude Code installs with it, so `node` (22 or newer) and `npm` must be on the `PATH`. That copy stays inside the plugin and does not put `globu` on the `PATH`. For the `globu` commands in the docs, install the CLI in a terminal or prefix each one with `npx --yes @kazet/globu`:

```sh
npm install -g @kazet/globu
globu base --help
```

## Check it works

In a new session in any repo, run `/globu:setup-knowledge-base` and pick `wiki`. It works when `wiki/index.md` and `wiki/log.md` exist and `globu base validate` prints `OK    wiki`.

After `/globu:register-knowledge-base`, `globu list` shows the repo as a shard and `globu index`, run in another repo, prints the text the next session there starts with. `globu doctor` prints one line per problem, such as a missing clone or missing routing text, and exits 1 when one of them is an error.

The worker is its own package, installed where the worker runs:

```sh
npm install -g @kazet/globu-worker
globu-worker check --smoke
globu-worker start
```

`check` and `start` read `worker.yaml` and `secrets.env` from the worker's home and the projects from its `manifest.yaml`; [the worker docs](docs/worker.md) list what goes in them. `--smoke` adds a real pass through setup, a commit, a push and a draft pull request on a throwaway branch, so the first real run is not also the first test of a new machine.

## Try it locally

```sh
npm install
npm run build
claude --plugin-dir ./plugins/globu --plugin-dir ./mods/globu-status
```

The CLI can also be run directly:

```sh
node packages/globu-cli/dist/globu.mjs help
```

## Development

```sh
nvm use
npm install
npm run verify
```

`npm run verify` runs lint, typecheck, the build and the tests with a 100% coverage gate. The pre-commit hook and CI run the same command. See [docs/development.md](docs/development.md).

`npm run build` bundles the CLI into `packages/globu-cli/dist` and links it into the plugin. The bundle is not kept in git: the CLI is published to npm as `@kazet/globu`, and the plugin depends on it at a pinned version. See [docs/development.md](docs/development.md#releasing).

## Licence

[MIT](LICENSE).

## Documentation

Design and reference docs live in [`docs`](docs/index.md), which is itself an OKF base maintained with these tools.
