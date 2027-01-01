# Overnight tasks

The `overnight` workflow builds up to twelve small tasks while you are away, up to three at once, and combines each one that passes its checks and a review by a second model into a branch named `overnight/<date>`. It also pushes each combined task's own branch and opens a [pull request](#pull-requests) for it. It merges nothing and leaves your other branches alone: you decide in the morning.

## This is not a sandbox

The agents and your checks run on the computer that runs the server, under your account. Checks get a clean checkout, a short list of environment variables, an empty home folder and ports of their own, and what they start is ended afterwards. That prevents accidents. It does not stop code from reading your files or using the network, and a process that detaches itself fully survives. Use a separate machine for work you do not trust, and protect `main` on GitHub.

## Turn it on

It stays off until you do all three:

1. Turn on **Settings → Labs → Workflows** ([Workflows](./workflows.md)). Also turn on every deny list group ([Deny list](./deny-list.md)).
2. Nothing to copy: while Workflows is on, Dum-E writes `overnight.ts`, `overnight/`, `tasks.ts` and `rule.ts` into `~/.dume/workflows/` and keeps them up to date. If you change one of them, Dum-E leaves all of them as they are; delete the changed file to get Dum-E's again.
3. Press **Start** on the question each night. Only an answer given in the app counts. Without one in 12 hours, nothing runs.

It runs on macOS and Linux. On a Mac, keep the computer awake with `caffeinate -s` and keep it plugged in.

## Plan it by talking

Copy [`skills/dume-overnight/SKILL.md`](https://github.com/prnvtripathi/dum-e/tree/main/skills/dume-overnight) from Dum-E's repository into your agent's skills folder (`~/.claude/skills/dume-overnight/` for Claude, `~/.agents/skills/dume-overnight/` for Codex). Then ask an agent in the project to plan tonight. It asks a few questions, agrees a short plan with you, writes the input and starts the run. You still press **Start** yourself.

## Pick tasks from your sources

The `tasks` workflow lists GitHub issues with a label, and notes from a folder, and asks you which to take into tonight's plan. It starts no agent and no night.

Name the sources for a project in [`settings.json`](#settings-for-every-night). Either one can be left out:

```json
{
  "projects": {
    "/Users/you/code/shop-api": {
      "sources": { "label": "overnight", "folder": "/Users/you/Notes/shop-api ideas" }
    }
  }
}
```

Then ask for "tonight's tasks from my sources" in a thread with the planning skill, or run it yourself:

```sh
dume workflow start tasks --key "tasks-$(date +%F)-1" --input '{"project":"/Users/you/code/shop-api"}'
```

Open **Workflows**, read the question, choose **Pick** and give the numbers. Only an answer given in the app counts, and it waits 12 hours. The result holds the items you picked, as they were shown.

- **Issues:** open ones with the label, oldest first, up to 10. Each is shown with its description and then its comments, of which the oldest are left out when they do not all fit. Up to 1,000 labelled issues are read. Nothing is commented on or closed, so an issue shows again until you close it or remove the label.
- **Notes:** up to 10 `.md` files straight inside the folder, by name. No subfolders, dot-files or links. Nothing is moved or changed. A first line that is a heading becomes the title.
- **Shown in full or not offered.** Text over 4,000 characters, or holding something like a key, is listed without it and cannot be picked. At most 10 are offered, notes before issues.

A label is not an approval: an issue form can add one by itself, and an author can edit the text afterwards. Your pick is the approval, and **Start** is still a second one. `dume workflow show --json` and `dume workflow questions` hold every item, also the ones you did not pick. Plan in Auto mode, not Full access, since picked text reaches the planning agent.

## Write the night's input

Add the repository to Dum-E as a project first. Git needs your `user.name` and `user.email` there, for the merge commits. It needs a remote (the secret scan asks what a push would add). Dum-E's own repository works too: tasks are built and checked apart from the app you are running, which is never restarted or updated.

```json
{
  "project": "/Users/you/code/shop-api",
  "builder": { "instanceId": "claudeAgent", "model": "claude-sonnet-5-6" },
  "reviewer": { "instanceId": "codex", "model": "gpt-6.1" },
  "setup": ["pnpm install --frozen-lockfile"],
  "tasks": [
    {
      "title": "Fix empty cart total",
      "text": "The total of an empty cart is NaN. Make it 0 and add a test.",
      "checks": ["pnpm test", "pnpm lint"]
    },
    {
      "title": "Export button",
      "text": "Add a CSV export button to the cart page.",
      "checks": ["pnpm test"],
      "proof": "screenshot",
      "needs": [1],
      "mayChange": ["package.json"]
    },
    {
      "title": "Try the checkout",
      "text": "Start the app with `pnpm dev`. Try an empty cart, one item and removing the last one.",
      "kind": "test",
      "checks": [],
      "proof": "screenshot"
    }
  ]
}
```

```sh
dume workflow start overnight --key "$(date +%F)-1" --input "$(cat tonight.json)"
```

`builder` and `reviewer` may be left out when your settings file names them.

| Field            | Meaning                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builder`        | The Claude or Codex instance, as named in Settings, and the model. Not Claude Haiku, which asks before each file edit                                                   |
| `reviewer`       | The instance and model that reads each change. Another model than the builder's                                                                                         |
| `setup`          | Commands run before the checks, on a fresh checkout each time                                                                                                           |
| `checks`         | Commands that must all pass. An agent saying it is done counts for nothing                                                                                              |
| `kind`           | `test` for a [test task](#test-tasks), which has `"checks": []`                                                                                                         |
| `proof`          | `screenshot` or `recording`: [proof](#proof) the task must have before it is ready                                                                                      |
| `needs`          | Numbers of earlier tasks. All must be combined first, and this task starts from their work and nothing else                                                             |
| `mayChange`      | Protected files this task may change, as paths from the repository's root                                                                                               |
| `base`           | What the tasks start from. The project folder's current commit by default                                                                                               |
| `remote`         | The remote the secret scan compares against, `origin` by default                                                                                                        |
| `limits`         | `taskMinutes` 120, `turnMinutes` 60, `checkMinutes` 20, `nightHours` 8, and the quota caps in percent: `session` 80 (5-hour limit) and `longer` 70 (weekly and monthly) |
| `threadLinks`    | `false` leaves the build thread's ID off the merge commits                                                                                                              |
| `pullRequests`   | `false` pushes nothing and opens no pull requests                                                                                                                       |
| `writtenSummary` | `false` leaves out the model's line about the night, and sends nothing for it                                                                                           |

`limits` also takes `points`, 10 by default. No turn starts once a weekly or monthly limit is that many points above where it was when the night began, so one night cannot use up most of a week. Your other use of the account in those hours counts too. `longer` still holds, and 100 turns `points` off. If a limit could not be read at the start, only `longer` applies to it.

The `--key` names the run: starting again with the same key returns that run and starts nothing, even one that stopped. Use a fresh key for each try: `-1`, then `-2`.

## Settings for every night

Put what you would repeat each night in `~/.dume/workflows/overnight/settings.json`. Agents cannot change it while the deny list is on, and copying a new version of the workflow over the folder leaves it alone. Every field is optional. With no file, a night goes by its input alone.

```json
{
  "builder": { "instanceId": "claudeAgent", "model": "claude-sonnet-5-6" },
  "reviewer": {
    "instanceId": "codex",
    "model": "gpt-6.1",
    "fallback": { "instanceId": "claudeAgent", "model": "claude-opus-5-6" }
  },
  "limits": { "nightHours": 6, "session": 70, "longer": 60, "points": 8 },
  "mayAssume": ["Names of new files and tests", "Wording of error messages"],
  "projects": {
    "/Users/you/code/shop-api": {
      "setup": ["pnpm install --frozen-lockfile"],
      "checks": ["pnpm test", "pnpm lint"],
      "protect": ["src/prices.ts"],
      "never": ["migrations/", "infra/"]
    }
  }
}
```

| Field                 | Meaning                                                                                    | Against the night's input                |
| --------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `builder`, `reviewer` | The models. `fallback` is taken if the first fails its check or quota before you are asked | The input wins, and has no fallback      |
| `limits`              | `nightHours`, `session`, `longer` and `points`                                             | The lower number wins                    |
| `setup`, `checks`     | Commands for one project                                                                   | The input's `setup` wins. All checks run |
| `protect`             | Files or folders protected like the ones [below](#protected-files)                         | `mayChange` can allow a file             |
| `never`               | Files or folders no task may change                                                        | Nothing can allow it                     |
| `mayAssume`           | What a builder decides without asking                                                      | Only from this file                      |

A project is its repository's folder, as an absolute path, and covers that repository's worktrees too. `protect` and `never` take paths from the repository's root, not patterns: `infra/` covers everything inside. Letter case is ignored.

The file is read once, before the question, which shows what came of it. A later edit does not change a night that is waiting or running. A field that is unknown or wrong, or a project whose folder is gone, stops the run and names it.

## Before it asks

It runs your setup and checks on the unchanged code, confirms both agents may work unattended, reads their quota and tries the secret scan. If any of these fails, the run stops at once with the reason.

A check command ended by a signal from outside, as when the server is shutting down, is run once more before it counts against the task.

If the server crashes during a check, what the check started keeps running until the next check on that computer, which ends it.

The question lists the tasks, their checks and the night's limits, then each task's text in full, as written. A character you would not see, or that reorders text, shows as its code, such as `⟨U+202E⟩`.

## Review and fixes

When a task's checks pass, the reviewer reads the change in a worktree of its own, at that commit. It reports each problem with a file, a line, how to reproduce it, and whether it blocks. Failed checks, changes to protected files and blocking findings go back to the builder in the same thread, at most twice for a task. Each fix is checked in full and reviewed again.

A task is parked instead when its two rounds are used up, the same check fails the same way twice, a fix makes no new commit, or there is no finished review of the commit that was checked. The reviewer changes nothing: if the task's branch or the builder's files change during a review, the task is parked and the branch is put back. Review worktrees and their `overnight-review/` branches are kept like other agent worktrees.

A key found by the secret scan, in a commit, in what a check printed or in a review, parks the task at once. No agent is sent it.

`taskMinutes` covers all of a task's rounds, not counting waits for quota.

## The night's branch

Each reviewed task is merged into `overnight/<date>` with a merge commit of its own. Setup, that task's checks and the checks of every task already on the branch run on the merged code first, and only then does the branch move. A conflict or a failed check parks the task and leaves the branch as it was. So does finding the branch checked out, or moved by anyone else.

Each merge commit ends with `Dume-Thread: workflow:<id>`, which opens the build thread ([commit links](./source-control.md)). The ID says nothing about you, but it is public once you push.

## Tasks at once

Tasks that need nothing of each other are built together, in groups. The next group starts when the whole group is done. How many start depends on the fuller of the two accounts' 5-hour limits: three under 70%, two from 70%. They are merged into the night's branch one at a time, in order.

## Proof

A task with `proof` is not ready on its checks and review alone. After the review passes, an agent of the builder's model runs the app in a fresh worktree and saves screenshots with Dum-E's browser tools, and a recording if asked. The reviewer opens the screenshots and says whether they show the task done. Only files those tools saved in that agent's thread count. A task with none, or with ones the reviewer rejects, is parked.

It shows that something was captured; whether it is right is the reviewer's judgement. The reviewer does not watch the recording, which is for you.

## Test tasks

A task with `"kind": "test"` changes nothing. An agent of the builder's model works through what its `text` asks and reports what works and each bug, and the reviewer's model says whether all of it was covered. There are no checks, commit or pull request, and bugs are left for you or another night. If it has `proof`, a report without those files is parked. A test task may need an earlier one and tests its work; nothing may need a test task.

## Pull requests

Once a task is combined, the night pushes its branch and opens a pull request against the default branch, then waits up to an hour for CI. A task that needs one other is opened against that task's branch. One that needs several is opened against the default branch and shows their commits until they merge.

A failing CI goes back to the builder, within the same two fix rounds. A task whose CI still fails is not listed as ready. If a pull request cannot be opened, the task stays on the night's branch and the result says why.

Pushing runs your repository's CI on code an agent wrote, with whatever that CI can reach. Merging a pull request during the night moves the default branch, which [stops the night](#if-main-moves). To push nothing, set `"pullRequests": false`.

## If `main` moves

The night notes where the default branch is, here and on the remote, and looks again after every agent turn. If either has moved, even by your own push, the night stops: it says from which commit to which, and combines nothing more. This notices a change and cannot prevent one. If the remote cannot be read, the night goes on, and the result says `main` is not confirmed unchanged.

## Protected files

A task that changes a path under your `never` is parked whatever `mayChange` says. Otherwise, a task that changes one of these, or a path under your `protect`, is parked unless `mayChange` names the file: existing tests, snapshots and fixtures; CI files; agent instructions; test, lint and build settings; files that run at install, setup or in Git; links and submodules; and the `scripts` (also `jest` and `vitest`) parts of an existing `package.json`. Renames, deletes and mode changes count. New test files are welcome. Scripts that your commands call by path are not covered.

## The morning

The last night shows at the top of the [Overview](./overview.md), one card for each machine that had one: what waits on your decision, what is ready (the order to review it in), what failed or did not run, and whether the branch is merged. A task opens its build thread and the title opens the run. The card stays for three days after the night, or until a newer one. Nights before the newest are listed under it as **Earlier nights**, up to five from those three days, and each opens its report. A squash merge counts as merged. If `main` has changed the same lines since, Git cannot tell, and the card does not say.

A night waiting for **Start** can be read and started from its card. **Open report** shows the pull requests in the order to merge them, charts of outcomes, timing, change size and the 5-hour limit, and each task's checks, review findings and [proof](#proof). If Dum-E's Telegram alerts are on, the morning message lists the pull requests too.

The card also shows:

- **Size**: the files and lines each task's own branch changes, not the merge.
- **Used**: the tokens of the night's own threads, by model, and each account's weekly limit before and after. "At least" means a turn reported no numbers or not all of them. A limit that cannot be read is left out. "About" or "at least" an amount "at API prices" is what those tokens would cost at public API prices, worked out when the night ends and saved with it. On a subscription you do not pay it. "API price unknown" means there was nothing to price with. Nights saved by an earlier version show no price. Hover or focus the line for each model and account.
- **A line written by a model**: the reviewer's model says in one sentence how the night went. It changes no count or group.
- **Notes**: what a task's builder added to the [project notes](./project-notes.md), cut short.

### What is sent for the line

The reviewer's provider is sent the run's summary (the branch, each task's title and status, the first line of why one was not combined, and whether `main` moved), how many findings each task left open, and up to three notes from each builder. No code or diff is sent, and the writer has no tools. It is asked only while that account is under your quota caps. If any of this looks like it holds a key, nothing is sent; if the answer does, the line is dropped. To turn it off, add `"writtenSummary": false` to the night's input.

The run's result starts with a summary, then the night's branch and its commit, whether `main` is confirmed unchanged, and each task:

- **combined**: on `overnight/<date>`. Its findings that did not block are listed.
- **parked**: something was wrong or in doubt, with the reason. Its branch, `overnight-task/<date>-<number>`, and thread are kept.
- **skipped**: it needs a task that was not combined.
- **not_run**: the night ran out of hours or quota, or stopped because `main` moved.

Each task that was built also says how many fix rounds it used.

A 5-hour limit that resets before the night ends is waited out, and the quota caps are read again before the agent goes on. Rename or delete the old `overnight` branches before a second night on the same date. [Stop everything](./stop-everything.md) pauses the night. Cancelling a run lets a check that is already running finish.

### Merge it

Read what each task added, then merge:

```sh
git log --first-parent -p --diff-merges=first-parent main..overnight/<date>
git switch main
git merge --no-ff overnight/<date>
```

Or push the branch and open a pull request.

### Drop one task

Each task is one merge commit, so revert that commit on the night's branch before you merge it:

```sh
git switch overnight/<date>
git log --first-parent --oneline main..
git revert -m 1 <that task's merge commit>
```

Also drop the tasks that needed it, newest first. The night checked the branch with all its tasks, so run your checks again afterwards.

## Try it without cost

In a development copy of Dum-E, add `"trial": true` and use the Replay (dev) agent: `"builder": { "instanceId": "devReplay", "model": "worker" }` and `"reviewer": { "instanceId": "devReplay", "model": "reviewer" }`. Both follow `.dume-worker.json` in the repository instead of thinking. A review's prompt starts with `Review: <title>`, so put the rules for reviews above the rules for builds. A trial lets that agent, and nothing else, past the unattended-work check. All other checks still apply. A trial pushes nothing and opens no pull requests unless you also set `"pullRequests": true`.
