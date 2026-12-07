---
name: issue-watch
description: Watch the Jira projects of this machine's Globu manifest from this session and deliver the eligible issues as they appear. Polls with globu-worker on the configured interval, claims up to the concurrency cap, runs one subagent per issue with the issue-deliver skill and finishes each into a pull request. Use when the user asks to watch, monitor or keep delivering issues from a project in this session, or to start a worker here.
---

# Watch the projects from this session

The supervised counterpart of `globu-worker run`. The binary polls, claims, prepares and hands back. This session implements, through one subagent per issue, and the person can stop at any time. Every run is recorded in the session's Globu home under `runs/`.

This is a supervised loop, not a service. It lasts as long as the session and stops when the session stops. The hard caps the headless worker gets from `claude -p`, the turn cap and the budget, do not exist for a subagent, so the person watching is the cost cap. For an unattended loop use `globu-worker run`.

Each subagent runs on the model the run's settings resolve to, `worker.claude.model` of the issue's project and shard or of the profile its `model:<name>` label picks, which `globu-worker claim --json` prints as `model`. Where none is configured, a subagent inherits this session's model. At the start of the watch, say once which model this session runs on and that runs without a configured model inherit it.

## Set-up

Same binary, secrets and files as `issue-work` (`../issue-work/SKILL.md`): the projects come from `manifest.yaml` in the session's Globu home, `~/.globu` unless `GLOBU_HOME` is set, and `worker.yaml` there needs only the Jira site. Read `limits.concurrent` and `poll.every` from that `worker.yaml`; they are 1 and `60s` when it does not set them. The user may override both when invoking the skill, and may name the projects to watch, for example "watch MR, two at a time, every five minutes". Without a name, watch every project the poll returns.

## Loop

1. **Poll.** `globu-worker poll --json`. Every plan entry whose action starts with `would claim` is a candidate, in the order the search returned them. When the user named projects, keep only the entries whose key starts with one of their Jira keys. An entry that reads `skipped, shard "<id>" needs an editable clone` belongs to a project this machine has no checkout for: report it once and leave it.
2. **Claim.** For each candidate while fewer than `limits.concurrent` runs are in progress: `globu-worker claim <KEY> --json`. A claim that comes back released is reported and skipped. A claim that fails with `<KEY> is claimed by someone else` lost to another worker or watcher: skip it and leave the issue alone. A claim that fails because git has no author identity is reported and ends the loop, since every claim on this machine would fail the same way.
3. **Delegate.** For each prepared run start one subagent in the background with the brief path, the tree path, the handback path and the `companions`, the worktrees of the project's other shards, and the instruction to run the `issue-deliver` skill in that tree exactly as the skill says: never push, never call Jira or GitHub, end by writing the handback. Give the subagent no secrets. When the claim's `model` is not null, start the subagent on that model: pass it as the subagent's model, and when the tool takes only family names such as `opus`, `sonnet` or `haiku`, pass the family the configured id names, such as `sonnet` for `claude-sonnet-5-5`, and remember that it was passed as an alias: a family alias may resolve to another version than the configured id. When the tool cannot take that model at all, release the run with the reason rather than run it on another. When `model` is null, leave the model unset so the subagent inherits this session's. Keep the run id and the model with the subagent.
4. **Collect.** When a subagent reports back: if the handback exists and the tree has commits, `globu-worker finish <run-id> --json` and report the pull requests. Otherwise `globu-worker release <run-id> --reason "<the subagent's reason>"`. Add `--model <model-id>` to either when the session knows the exact model id the subagent ran on, such as the claim's `model` when the subagent was started on that exact id; never guess one.
5. **Report.** One line per run as it completes: key, the model it ran on, state and the pull requests or the reason. When the model was passed as a family alias, name the configured id and that it was passed as that alias, such as `claude-sonnet-5-5 (passed as sonnet)`.
6. **Wait.** Sleep `poll.every` and go to step 1, with the session's own loop facility when it has one, such as a scheduled wake-up or `/loop`. Without one, ask the user to say "again" and poll on that.
7. **Stop** when the user says so. Finish or release every run in progress before ending. Never leave a run prepared.

## Notes

- Two watchers on one project, or a watcher next to `globu-worker run` on the same project, may share a Jira account: `globu-worker claim` leaves a claim mark and only the first mark wins, so a claim that fails with `claimed by someone else` is skipped, not released.
- The day cost cap of `worker.yaml` is not enforced here. The person is the cap.
- A subagent that asks a question has nobody to answer it. Brief it to decide and to name the decision under Open points in the handback.
