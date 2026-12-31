# Source control

Dum-E integrates with GitHub to clone/publish repos, review and merge pull requests, manage issues, and watch CI.

## Connect an account

Install Git and authenticate on the machine running your Dum-E server (for remote environments, do this on the remote machine), then click **Rescan** in **Settings → Source control & issues**.

| Host                | Setup                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **GitHub**          | 1) Save a token in **Settings → Source control & issues → GitHub**, 2) set `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise), or 3) sign in with [GitHub CLI](https://cli.github.com/) 2.81.0+ (`gh auth login`; use `--hostname` for Enterprise). Pick accounts or disable hosts in Settings when multiple `gh` logins exist. |
| **Cursor Origin**   | Install [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` (`origin auth setup-git` if push prompts for credentials). Uses private HTTPS repos; GitHub-mirrored PRs stay on GitHub.                                                                                                                              |
| **TanStack Source** | Save a token in Settings, set `SRC_TOKEN`, or run `src auth login --web`. Supports live CI logs, private PRs on public repos, and issues.                                                                                                                                                                                                  |

### Several GitHub accounts

With more than one `gh` login on a host, pick a login per repository owner (such as your company's organization) under **Settings → Source control & issues → GitHub**, and per repository in a project's **Source control** settings. A repository's choice wins over its owner's, then the host's account, then the active `gh` login; a login `gh` no longer holds falls through to the next. A saved token or `GH_TOKEN` still wins over every choice. Choices are set on web and desktop.

The choice covers Dum-E's own GitHub reads and writes, and agents: Codex, Claude, Antigravity, OpenCode, and ACP registry agents get the chosen login's token as `GH_TOKEN` on github.com and GHE.com, so `gh` in their session acts as that account. External OpenCode servers keep their own credentials, and on GitHub Enterprise Server agents keep `gh`'s login for that host. A provider instance that sets its own `GH_TOKEN` or `GITHUB_TOKEN` keeps it. Claude picks up a changed choice on its next turn; other agents keep the token they started with until their session restarts, so stop the thread or restart the server after changing an account. Git clone, fetch, and push keep using Git's own credentials.

Update the server and every connected client before using these choices: an older client can drop them when it changes a host's account.

## Show Git actions

Web and desktop hide **Git actions** by default, even after an update if you have no saved preference. To show the row, turn on **Git actions** in the thread details card's right-click menu or in **Settings → Appearance → Thread details**.

Select **Cancel** during **Push** or **Commit & push** to stop the action. This keeps any completed commits and won't undo a push the remote already accepted.

### Secret scan before a push

Before Dum-E pushes, it reads the added lines and messages of every commit the push would add, looking for common key types (GitHub, Anthropic, OpenAI, AWS, Google, Stripe, Slack, npm and others, and private key files). If something matches, nothing is pushed, no pull request opens and the commit stays on your machine. The message names the type, file, line and commit, never the key.

Remove the key from the commit, not only from the latest version, and replace it if it is real. For a false match, choose **Push anyway**: it allows exactly the matches listed, for that push. Agents see the same list but cannot allow it. Publishing to a new repository scans every commit it sends, even ones another remote already has, until a push there succeeds; if publishing stops, push from Git actions.

It does not catch passwords or keys with no fixed shape. It skips uncommitted files, Git LFS files and binary files (those with NUL bytes, which includes UTF-16 text), and it does not read file names, author names or tag messages, including the message of an annotated tag that `push.followTags` sends along. Commits that a remote-tracking branch already has are not read again, even if that remote's address has changed, unless the remote pushes to a different repository than it fetches from. Over 100 matches cannot be allowed in the app: fix them, or push from a terminal.

Dum-E pushes the commit it read, so a `pre-push` hook gets the commit ID, not the branch name, as the local ref. If Git is set to push submodules along (`submodule.recurse` or `push.recurseSubmodules=on-demand`), push the submodule's commits first. Pushes from a terminal or an agent's own shell are not scanned, so also turn on [GitHub push protection](https://docs.github.com/en/code-security/secret-scanning/introduction/about-push-protection).

### Link commits to threads

Turn on **Add the thread to commits** in **Settings → Source Control**, for all projects or one. It is off by default. Commits made with the commit button then end with a line such as:

```
Dume-Thread: 0b507eb3-310b-4228-b722-142be6bd2571 (claude, claude-opus-5-6)
```

The line is part of the commit, so in a public repository it is public. It holds the thread ID, the agent and the model, and no title, prompt, link, machine or account name. The ID opens nothing without access to your server. A model you added yourself shows as `custom`, as does an OpenCode or ACP model that Dum-E does not know by name. A device without permission to read threads adds no line and sees no thread.

In the diff panel's **Commits** menu, **Open thread** opens the thread that made a commit. The menu says so instead when the thread was deleted or is on another machine.

Some commits get no line: those an agent makes in its own shell, and those from threads whose ID could contain a name, such as sessions imported from an agent's history and some threads that agents create or delegate.

## Start, clone, or publish a project

- **New project**: Run **New project** from the command palette (`Cmd/Ctrl+K`) or **Add Project** to initialize a new Git repo in `~/.dume/projects/<slug>` with a README, icon, and first commit (optionally creating a private GitHub repo).
- **Clone**: Use **Add Project** to pick a GitHub repository or paste a Git URL or web page URL. Cloning runs in the background so you can draft your first prompt immediately; falls back to HTTPS if SSH auth fails, and to SSH if GitHub HTTPS auth fails. Enable **Clone into host folders** (**Settings → Threads**) for `ghq`-style `<host>/<owner>/<repo>` paths.
- **Publish**: For a local repo without a remote, choose **Publish Repository** in [Git actions](#show-git-actions) to create the remote, add `origin`, and push commits.

## Review turn changes

A turn's diff shows only that turn's own edits, commits, and conflict fixes—excluding unrelated files brought in by a pull, merge, or rebase. Use the branch comparison to view everything changed against your base branch.

- **Commits view**: Switch the Diff pane source picker to **Commits** to inspect the latest 100 local commits one by one.
- **Commit links**: Links to local commits open in the Diff pane (follows **Settings → Diffs → Open pull requests in Dum-E**; `Cmd/Ctrl+Click` opens in browser).
- **Multi-repo projects**: Use the repository picker in the Diff pane and expand per-repo rows in thread details. See [Projects with several repositories](./multi-repo-projects.md).

## Create, review, and merge pull requests

- **Create**: Commit, push, and open PRs from a thread's [Git actions](#show-git-actions). Configure AI-generated commit/PR writing style in **Settings → Source control & issues → Commits & pull requests** (**Repository conventions** or **Custom instructions**).
- **Review**: Open **Pull requests** to inspect diffs, comments, checks, commits, and request reviewers. Draft line comments stay local until submitted. If new commits are pushed while you review, click **Load new commits** before merging or submitting.
- **Saved views**: Save and update filter/sort setups under **Views → Save current view** (stored per device).
- **Mark files viewed**: Check off files in the **Code** tab to collapse them (reopens as **Changed** on new pushes). Syncs natively with GitHub; stored on your Dum-E server for other hosts.
- **Quick actions & options**:
  - Enable **Remove agent credits when merging** in **Settings → Source control & issues** to strip recognized agent co-author/generated-by trailers on GitHub merge/squash commits (keeps human co-authors).
  - Hold `Shift` in the GitHub PR list to drag-close multiple PRs (`Esc` cancels).
  - GitHub supports auto-merge, approving fork workflows and opening revert PRs.

### Review guides (beta)

Turn on **Settings → Source control & issues → Review guides** to add a **Guide** tab to pull requests. Click **Write guide** to have Claude or Codex read the PR in a temporary read-only checkout and produce an ordered tour of the change (highlighting **Look closely** spots and grouping mechanical changes at the end).

- Customize emphasis/ordering via **Review guide instructions** in **Settings → Source control & issues** (project-overridable).
- On web, select lines in any stop to add review comments or ask an agent about that stop.
- Agents can also generate guides for multiple PRs when asked. Choose **Rewrite guide** from the PR's **⋯** menu after new pushes.

### Pull request sharing across environments

Disabled by default. In **Settings → Environments → Pull request sharing**, opt in trusted environments to **Read PRs** or **Read and act** so review reads/actions can route through another connected environment signed into the same account on the same host (credentials never leave their machines). Enable on both source and target environments; only grant **Read and act** to environments you control.

## Linked pull requests and watching

Threads can link multiple PRs (even across repos on the same host). Creating a PR via Git actions, `gh pr create`, `glab mr create`, or an agent's `link_pull_request` links it automatically; manage links from **Linked items** or the command palette.
For a custom review URL, give the agent the full URL, repository path, and numeric review ID.
Without a supported hosting integration, the link is saved but its status cannot be tracked.

- **Agent PR tools**: Agents can read, open, update, comment on, and merge PRs in the thread's repo using your configured sign-in (refusing merges if the head moved since last read).
- **Watch / babysit a PR**: Ask an agent to watch or babysit a PR (or toggle it in **Linked items** / click the eye icon in thread details). The server checks watched PRs every 2 minutes. It wakes the agent when a check fails or needs maintainer approval, required checks pass, someone else comments or reviews, a conflict appears, the PR leaves the merge queue, or the PR merges or closes.
  - Watched threads stay in the **Working** section while checks run (or until merge/close if the agent is waiting to act) and never auto-settle.
  - Watching stops automatically on merge/close, Stop, settle/archive, 10 comment-only wakes in a row, or 8 consecutive read failures. Subagents cannot watch PRs—the parent thread watches instead.

## GitHub stacks

The Pull requests page displays stack layer positions and navigation:

- **Merge stack**: Merges the selected PR and every open layer below it together, respecting branch rules and merge queues.
- **Rebase stack**: Updates remote branches bottom-to-top without modifying your local checkout (may rewrite history and restart checks).

## Issues

Open **Issues** from the sidebar utility row or **Open issues** in the command palette to browse, filter, search, save views, comment, edit, and transition issues on GitHub.

- **Link to threads**: Click **Link to this thread** on an issue beside a thread (or let agents call `link_issue`) to track it in **Linked items**.
- Remote issue writes require the `source-control:write` scope.

## Troubleshooting

- **Not authenticated**: Run the host's CLI login on the server and click **Rescan**.
- **GitHub verification fails**: Upgrade `gh` to 2.81.0+ or save a token in Settings.
- **Push fails**: Check Git SSH/HTTPS credentials separately from API auth.
- **Push stopped: possible secret**: See [Secret scan before a push](#secret-scan-before-a-push).
- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so Dum-E clears `GIT_ASKPASS` for them. If a helper that never opens a dialog or waits for input supplies your credentials, set `DUME_GIT_PRESERVE_ASKPASS=1` in the server's environment (for the background service, in [`service.env`](./background-service.md#configure-the-service-environment)).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.
