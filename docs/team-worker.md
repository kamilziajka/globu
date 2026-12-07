---
type: "Runbook"
title: "A worker that belongs to a team"
description: "A recipe for a globu-worker that is not tied to a person: bot accounts in Jira and GitHub, an API key, secrets.env, the team manifest, a service, notifications to a channel and who may hand it issues"
generated: { by: "globu/1.4.0", at: 2026-12-07T16:20:21Z }
---

# A worker that belongs to a team

The worker described in [globu-worker](./worker.md) usually runs on its owner's desk, as the owner, on the owner's Claude subscription. This recipe sets up one that belongs to nobody: it acts in Jira and GitHub under accounts of its own, bills an API key and runs on a machine where no person works. Nothing below needs a feature the worker lacks: its [own homes](./worker.md#its-own-homes), `claude.configDir: own` and `git.author` were made for this.

The recipe has not yet been followed from a clean machine to a merged pull request. Until it has, treat each step as the intended setup and [the gaps](#known-gaps) as what a first run is expected to find.

Out of scope: several workers serving one Jira project (the claim is a read-back that is enough for one worker only), a queue between workers and a hosted service.

## 1. The accounts

### Jira

Create an Atlassian account for the worker, such as `agent@acme.example`, with a product license for Jira, and an API token for it at id.atlassian.com. Its token goes into `JIRA_API_TOKEN` and its email into `JIRA_EMAIL`.

Give it a role in each served project whose permission scheme grants:

| Permission | Used for |
|---|---|
| Browse projects | The search, reading an issue back after the claim, its links and blockers |
| Assignable user and Assign issues | Assigning a claimed issue to itself and unassigning a released one |
| Transition issues | `statuses.claimed`, `released`, `done` and `partial` |
| Edit issues | Adding `jira.blockedLabel` on a release, and the labels and marker of `delegate` |
| Add comments | The handback, the release reason and the merge comments |
| Create issues and Link issues | [Follow-up issues](./worker.md#follow-up-issues) and `file`, only when `followUps` is on |

`globu-worker check` searches as the account and checks the last row through Jira's `mypermissions`. It does not check the others yet, see [the gaps](#known-gaps), so the first claim is where a missing one shows.

### GitHub

Create a machine user, such as `acme-agent`, and add it to the organisation with write access to every repository a run can land in and read access to the other shards. A fine-grained personal access token of that user goes into `GH_TOKEN`. It needs, on those repositories:

| Permission | Used for |
|---|---|
| Contents: read and write | Clones, fetches, the push and deleting a merged branch |
| Pull requests: read and write | `gh pr create`, `gh pr view` and the repair comments |
| Issues: read and write | Creating the `partial` label and adding `needs-human` |
| Checks and Commit statuses: read | Seeing failing checks for a [repair](./worker.md#following-its-pull-requests) |
| Metadata: read | Required by GitHub for any of the above |

When the shards that are only read live in repositories the machine user should not see, give their clones a token of their own in `GLOBU_GIT_TOKEN`, see [clones with a token](./unattended-runs.md#clones-with-a-token).

The commits of a run carry `git.author` in `worker.yaml`. Use the machine user's name and its GitHub noreply email (`<id>+acme-agent@users.noreply.github.com`) so the commits link to the account that pushed them. Branch protection that requires a review keeps every merge with a person.

### Claude

Create an API key in the Anthropic Console, in a workspace of its own so its spend can be capped and read apart from everyone else's. Put it in `ANTHROPIC_API_KEY`. With the key set the runs bill the API, `limits.subscription` stops applying and `limits.dayUsd` is the cap the worker enforces; set a workspace spend limit in the Console above it as the hard stop. No `claude` login is made on the machine.

## 2. The machine

A Linux server or virtual machine with a user of its own, here `globu`, that no person logs in as. It needs Node at the version of `.nvmrc` of this repository, git, the GitHub CLI `gh` and Claude Code, plus whatever the `setup` commands of the served projects run, such as `npm ci`.

```bash
sudo useradd --create-home --shell /bin/bash globu
```

```bash
sudo -iu globu npm install -g @kazet/globu-worker @kazet/globu @anthropic-ai/claude-code
```

Everything below runs as that user. The worker's home is `~/.globu/worker` of that user, its default, and the shell commands need the two variables the worker sets for itself:

```bash
export GLOBU_HOME=~/.globu/worker CLAUDE_CONFIG_DIR=~/.globu/worker/claude
```

A container in place of the machine waits on an image of the worker, which does not exist yet. Until it does, the same steps run in any image that has the programs above, with `GLOBU_HOME` on a volume so runs, `merged.json` and `followups.json` survive a restart.

## 3. secrets.env

`$GLOBU_HOME/secrets.env`, readable by the `globu` user alone:

```bash
JIRA_EMAIL=agent@acme.example
JIRA_API_TOKEN=...
GH_TOKEN=github_pat_...
ANTHROPIC_API_KEY=sk-ant-...
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
```

```bash
chmod 600 ~/.globu/worker/secrets.env
```

The worker passes only `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` on to Claude and strips the Jira and GitHub secrets from every run, see [secrets](./worker.md#secrets). A variable of another name, such as `SLACK_WEBHOOK_URL`, reaches `notify.command`.

## 4. The manifest from a team repository

The shards and projects come from the team manifest, kept in a repository as [unattended runs](./unattended-runs.md#the-team-manifest) describes. The project in it carries the `jira` key and the `worker` block of [projects, in the manifest](./worker.md#projects-in-the-manifest), so the team reviews changes to the statuses and setup commands like any other change.

```bash
globu import https://github.com/acme/product.git --project team --yes
```

```bash
globu sync
```

```bash
globu claude sync
```

The worker clones each shard of a served project that has no clone yet into `work/<id>` at its next start. A change to the team manifest reaches the machine only with `globu import --yes`, which refreshes every recorded import.

Install the plugin into the worker's Claude config dir, so `check` finds the `issue-deliver` skill at the worker's version:

```bash
claude plugin marketplace add https://github.com/kamilziajka/globu.git
```

```bash
claude plugin install globu@globu
```

Upgrade it together with the worker: `npm install -g` leaves the plugin where it was, and `check` fails when the two differ.

## 5. worker.yaml

```yaml
version: 2
jira:
  site: https://acme.atlassian.net
projects: [team]
defaults:
  claude: { maxBudgetUsd: 5 }
  git:
    author: { name: acme-agent, email: 1234567+acme-agent@users.noreply.github.com }
  github: { labels: [agent] }
limits:
  concurrent: 1
  dayUsd: 40
  openPullRequests: 5
claude:
  configDir: own
notify:
  command: ./notify.sh "$@"
keepAwake: false
```

`claude.configDir: own` is the default and the only right value here: there is no person's `~/.claude` to share. `keepAwake: false`, since a server does not sleep on an idle timer. The `agent` label must exist in each repository.

Then, in order:

```bash
globu-worker check
```

```bash
globu-worker check --smoke
```

```bash
globu-worker once --dry-run
```

`check --smoke` pushes a branch and opens and closes a draft pull request in each repository as the machine user, so the token, the commit hooks and the label are proven before the first issue.

## 6. Notifications to a channel

The `notify.command` runs in the worker's home with the event, the key and the URL, see [notifications](./worker.md#notifications). `notify.sh` posts them to a Slack channel through an incoming webhook. The message goes through `jq` so its quotes and newlines cannot break the JSON:

```bash
#!/bin/sh
jq -n --arg text "$GLOBU_MESSAGE" '{text: $text}' |
  curl -sf -X POST -H "Content-Type: application/json" -d @- "$SLACK_WEBHOOK_URL"
```

```bash
chmod 700 ~/.globu/worker/notify.sh
```

A Microsoft Teams or Google Chat webhook takes the same shape with its own body. The channel is where the team learns that a pull request waits for review, that an issue was released with a question and that the worker stopped for a machine problem.

## 7. The service

`/etc/systemd/system/globu-worker.service`:

```ini
[Unit]
Description=globu-worker
After=network-online.target
Wants=network-online.target

[Service]
User=globu
WorkingDirectory=/home/globu/.globu/worker
ExecStart=/usr/bin/env globu-worker run
Restart=on-failure
RestartSec=60
RestartPreventExitStatus=69
KillSignal=SIGTERM
TimeoutStopSec=1h

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now globu-worker
```

`RestartPreventExitStatus=69` keeps systemd from restarting into a [machine problem](./worker.md#a-run), which the channel hears about as `stopped`. `SIGTERM` lets the current cycle finish, and `TimeoutStopSec` gives it the time of a run. `journalctl -u globu-worker` shows [the service log](./worker.md#the-service-log), and `sudo -iu globu globu-worker status` says whether it cycles and what holds it. `ExecStart` needs the `PATH` where npm put the global binaries; with a Node version manager, name the full path instead.

## 8. Who may hand it issues

The worker takes any issue that matches [the search](./worker.md#the-search), so whoever can make an issue match it can spend the API key and open pull requests as the machine user. Two settings in Jira decide who that is:

- **The ready status.** Set `statuses.ready` in the project to a status, such as `Ready for delivery`, and add a condition to the workflow transition into it that allows only a group, such as `agent-dispatchers`. This is the gate Jira enforces.
- **The eligibility label.** Labels in Jira can be added by anyone with Edit issues, so `agent-eligible` alone is not a gate. It marks intent; the status is the permission.

`globu-worker delegate` adds the label and the marker as the account that runs it, and does not move the status: a dispatcher still makes that transition. The issue's reporter and the person who moved it are in the Jira history, and the pull request footer names the accounts the worker acted as.

## 9. The first issue

Pick a small issue in one repository, give it the marker and the label, move it into the ready status as a dispatcher, then watch:

```bash
globu-worker events --follow --issue TEAM-1
```

The run should end in a channel message with the pull request, a pull request opened by the machine user with commits by `git.author`, and after the review a merge that moves the issue to `statuses.done` and deletes the branch.

## Known gaps

Found while writing the recipe, each a candidate item for the worker:

- **No container image.** Step 2 names the programs by hand. An image with Node, git, `gh`, Claude Code, the worker and the plugin at matching versions would make the machine one command.
- **`check` tests only two Jira permissions.** It checks Create issues and Link issues for follow-ups but not Assign, Transition, Edit issues or Add comments, so a bot account missing one fails at its first claim instead of in `check`.
- **The team manifest is read once.** The worker does not refresh its imports, so a change to the team's `worker` block or shards reaches the machine only when someone runs `globu import --yes` there.
- **No shipped service definition.** The systemd unit above lives only in these docs.
- **Notifications need a script.** A channel webhook takes JSON, and `GLOBU_MESSAGE` has to be escaped by the command; a JSON body in the environment would remove the `jq` step.
- **The eligibility gate is Jira's.** The worker cannot itself refuse an issue that someone outside a group made eligible; it relies on the workflow condition of step 8.
