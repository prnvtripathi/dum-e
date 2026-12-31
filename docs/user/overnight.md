# Overnight tasks

The `overnight` workflow builds up to five small tasks while you are away, one at a time, and leaves each one that passes its checks and a review by a second model on a branch of its own. It merges nothing and pushes nothing: you read the branches in the morning and merge them yourself.

## This is not a sandbox

The agents and your checks run on the computer that runs the server, under your account. Checks get a clean checkout, a short list of environment variables, an empty home folder and ports of their own, and what they start is ended afterwards. That prevents accidents. It does not stop code from reading your files or using the network, and a process that detaches itself fully survives. Use a separate machine for work you do not trust, and protect `main` on GitHub.

## Turn it on

It stays off until you do all three:

1. Turn on **Settings → Labs → Workflows** ([Workflows](./workflows.md)). Also turn on every deny list group ([Deny list](./deny-list.md)).
2. Copy [`workflows/overnight.ts` and `workflows/overnight/`](https://github.com/prnvtripathi/dum-e/tree/main/workflows) from Dum-E's repository into `~/.dume/workflows/`.
3. Press **Start** on the question each night. Only an answer given in the app counts. Without one in 12 hours, nothing runs.

It runs on macOS and Linux. On a Mac, keep the computer awake with `caffeinate -s` and keep it plugged in.

## Write the night's input

Add the repository to Dum-E as a project first. It needs a remote (the secret scan asks what a push would add), and it cannot be Dum-E's own repository.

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
      "needs": [1],
      "mayChange": ["package.json"]
    }
  ]
}
```

```sh
dume workflow start overnight --key "$(date +%F)" --input "$(cat tonight.json)"
```

| Field       | Meaning                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builder`   | The Claude or Codex instance, as named in Settings, and the model                                                                                                       |
| `reviewer`  | The instance and model that reads each change. Another model than the builder's                                                                                         |
| `setup`     | Commands run before the checks, on a fresh checkout each time                                                                                                           |
| `checks`    | Commands that must all pass. An agent saying it is done counts for nothing                                                                                              |
| `needs`     | The number of one earlier task. This task starts from its branch                                                                                                        |
| `mayChange` | Protected files this task may change, as paths from the repository's root                                                                                               |
| `base`      | What the tasks start from. The project folder's current commit by default                                                                                               |
| `remote`    | The remote the secret scan compares against, `origin` by default                                                                                                        |
| `limits`    | `taskMinutes` 120, `turnMinutes` 60, `checkMinutes` 20, `nightHours` 8, and the quota caps in percent: `session` 80 (5-hour limit) and `longer` 70 (weekly and monthly) |

The `--key` names the run: starting again with the same key does not start a second one.

## Before it asks

It runs your setup and checks on the unchanged code, confirms both agents may work unattended, reads their quota and tries the secret scan. If any of these fails, the run stops at once with the reason.

A check command ended by a signal from outside, as when the server is shutting down, is run once more before it counts against the task.

## Review and fixes

When a task's checks pass, the reviewer reads the change in a worktree of its own, at that commit. It reports each problem with a file, a line, how to reproduce it, and whether it blocks. Failed checks, changes to protected files and blocking findings go back to the builder in the same thread, at most twice for a task. Each fix is checked in full and reviewed again.

A task is parked instead when its two rounds are used up, the same check fails the same way twice, a fix makes no new commit, or there is no finished review of the commit that was checked. The reviewer changes nothing: if the task's branch or the builder's files change during a review, the task is parked and the branch is put back. Review worktrees and their `overnight-review/` branches are kept like other agent worktrees.

A key found by the secret scan, in a commit, in what a check printed or in a review, parks the task at once. No agent is sent it.

`taskMinutes` covers all of a task's rounds, not counting waits for quota.

## Protected files

A task that changes one of these is parked unless `mayChange` names the file: existing tests, snapshots and fixtures; CI files; agent instructions; test, lint and build settings; files that run at install, setup or in Git; links and submodules; and the `scripts` (also `jest` and `vitest`) parts of an existing `package.json`. Renames, deletes and mode changes count. New test files are welcome. Scripts that your commands call by path are not covered.

## The morning

The run's result lists each task:

- **reviewed**: its branch, `overnight-task/<date>-<number>`, passed its checks and review. Read it, with any findings that did not block, and merge it.
- **parked**: something was wrong or in doubt, with the reason. Its branch and thread are kept.
- **skipped**: it needs a task that was parked.
- **not_run**: the night ran out of hours or quota.

Each task that was built also says how many fix rounds it used.

A 5-hour limit that resets before the night ends is waited out. Rename or delete the old `overnight-task/` branches before a second night on the same date. [Stop everything](./stop-everything.md) pauses the night. Cancelling a run lets a check that is already running finish.

## Try it without cost

In a development copy of Dum-E, add `"trial": true` and use the Replay (dev) agent: `"builder": { "instanceId": "devReplay", "model": "worker" }` and `"reviewer": { "instanceId": "devReplay", "model": "reviewer" }`. Both follow `.dume-worker.json` in the repository instead of thinking. A review's prompt starts with `Review: <title>`, so put the rules for reviews above the rules for builds. A trial lets that agent, and nothing else, past the unattended-work check. All other checks still apply.
