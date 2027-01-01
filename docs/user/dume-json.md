# Project configuration (`dume.json`) and actions

Check a `dume.json` file into your repository root to share project actions (setup, dev, test, and cleanup scripts), worktree defaults, icons, and multi-repo settings with everyone opening the repo in Dum-E.

## Inheritance order

Settings that `dume.json` can declare resolve in this order (first non-inherited value wins):

1. **Project override** in Settings
2. **Environment setting** in Settings
3. **`dume.json`** in the repository
4. **Built-in default**

## Schema reference

```json
{
  "iconPath": "assets/logo.svg",
  "defaultThreadEnvMode": "worktree",
  "worktreeSubmodules": "top-level",
  "worktreeSparsePatternsPath": ".dume/sparse-checkout",
  "ignoreRepositories": ["vendor/big"],
  "scripts": [
    {
      "name": "Setup",
      "command": "pnpm install",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "icon": "play",
      "previewUrl": "http://localhost:3000",
      "autoOpenPreview": true,
      "stopOnSettle": true
    },
    {
      "name": "Clean",
      "command": "cargo clean",
      "icon": "build",
      "runOnSettle": true
    }
  ]
}
```

### Top-level fields

| Field                        | Values / Description                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).                                                                                                               |
| `defaultThreadEnvMode`       | `"local"` or `"worktree"` — default workspace mode for new threads.                                                                                                                           |
| `worktreeSubmodules`         | `"recursive"` (default), `"top-level"`, or `"none"`.                                                                                                                                          |
| `worktreeSparsePatternsPath` | Repo-relative path to a Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).                                                                                                        |
| `ignoreRepositories`         | Repo-relative paths to exclude in [multi-repo projects](./multi-repo-projects.md).                                                                                                            |
| `worktreeLayout`             | Custom `{ "create": "...", "remove": "..." }` commands for multi-repo or custom worktrees (requires approval; see [Custom worktree layout](./multi-repo-projects.md#custom-worktree-layout)). |
| `scripts`                    | Up to 50 project actions (see below).                                                                                                                                                         |

## Project actions (`scripts`)

Import `dume.json` scripts or define local actions in **Settings → Projects → Actions** (run them from the thread details panel, command palette, or [keybindings](./keybindings.md) via `script.<id>.run`).

| Field                 | Description                                                                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Display name in the actions menu.                                                                                                                                                             |
| `command`             | Shell command run in a Dum-E terminal at the project root.                                                                                                                                    |
| `icon`                | `"play"` (default), `"test"`, `"lint"`, `"configure"`, `"build"`, or `"debug"`.                                                                                                               |
| `runOnWorktreeCreate` | Runs automatically when a new worktree is created. Skipped for agent-initiated worktrees below **Full access**.                                                                               |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first.                                                                  |
| `stopOnSettle`        | Stops this action's terminal and child processes when its thread settles.                                                                                                                     |
| `runOnSettle`         | Runs in the thread's worktree whenever the thread settles (skipped in main checkouts). Settle scripts run one at a time across the server. Terminal closes on success, stays open on failure. |
| `previewUrl`          | Opens this URL in the in-app browser when the script runs (desktop only).                                                                                                                     |
| `autoOpenPreview`     | Automatically opens the browser panel at `previewUrl` on script start.                                                                                                                        |

A project can have one `runOnWorktreeCreate` action and one `runOnSettle` action. Saving or importing another one in Settings moves the role to it. To run several commands at either point, combine them in one action.

> Note: In multi-repo projects, only the project folder's `dume.json` is read—nested repo `dume.json` files are ignored.

## A port for each worktree

Two worktrees of one project cannot both run a dev server on the same port. In a Git worktree, Dum-E sets `DUME_WORKTREE_PORT` in terminals, project actions, and agents. Each worktree has its own number, and it stays the same after a restart. The main folder has none, so give a fallback:

```json
{ "name": "Dev", "command": "PORT=${DUME_WORKTREE_PORT:-3000} npm run dev" }
```

Moving a worktree gives it a new port. If the project folder is not itself a repository, a new worktree of it gets no port at the task folder.

Each worktree owns ten ports in a row, starting at that number. For several servers, add to it:

```json
{
  "name": "Dev",
  "command": "PORT=${DUME_WORKTREE_PORT:-3000} API_PORT=$((${DUME_WORKTREE_PORT:-3000} + 1)) npm run dev"
}
```

Your project must use the variable: Dum-E does not set `PORT` or edit your configuration. The examples are for POSIX shells; in PowerShell read `$env:DUME_WORKTREE_PORT`. OpenCode 2 agents, and agents on an OpenCode server that you run yourself, do not get the variable, because that server serves them from its own environment. Their terminals and project actions still do.
