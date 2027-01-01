# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                          |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask.              |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones. |
| **Full access**       | Runs commands and edits without approval prompts.                                         |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

## Plan first

Turn on **Plan first** to get a plan before the agent changes anything. It is the chip beside the permissions chip, in the composer's overflow menu on narrow screens, in the command palette, and `mod+alt+p`. It is offered for agents that make plan cards: Claude and Codex.

While a Claude or Codex thread is planning, the agent must ask before it changes a file, even in **Full access**. Claude writes its plan to a file in its own `plans` folder without asking.

- Both ask before they use a tool from an MCP server, unless the server marks that tool as read-only.
- Commands that your own Codex rules allow run in the read-only sandbox too. This needs the check behind the [deny list](./deny-list.md), which Codex does not run on Windows.
- A Codex subagent that started before planning cannot run commands or edit files until planning ends. Codex is told to start a new one.
- The switch stays on while you refine the plan. Turn it off to let the agent build, or press **Implement** on the plan. On a started thread this saves at once and clears the thread's **Needs you** entry. New threads start with it off.
- A message sent into a running turn joins that turn, so a change applies from the next one.
- If you pick an agent that cannot plan first while the switch is on, the chip says so and nothing is sent until you turn it off or pick another agent.
- The server you are connected to has to support it. With an older server there is no switch.

### Implement a plan

The newest plan card has **Implement with** and the model picked in the composer. To build with another model, pick it in the composer first. Implement sends the plan as a message in this thread, turns Plan first off, and keeps your unsent text and attachments.

- The menu beside it has **In a new thread**: a new thread named after the plan, in the same folder and branch, which opens once it starts. If it cannot start, it is removed and the plan stays as it was. Both are also in the command palette.
- A card says **Implemented** once built, and **Replaced** when a newer plan takes its place.
- It waits while the thread is working or has queued messages. With an older server there is no button.

## Remembering Dum-E tool approvals

When Codex asks to run a built-in Dum-E tool, such as starting a delegate, choose **Always allow in this project** to remember your approval for that tool and Codex instance. New threads in the same project use the saved approval.

Open **Settings → Tools → Dum-E tools** to revoke an approval. **Reset all** clears the approvals shown by your current filters.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using Dum-E's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), Dum-E prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, and Antigravity (account-dependent; falls back to Supervised if unavailable). Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). If its review or a command rule blocks an action without asking, the thread shows what was blocked and why. When Claude stops there instead of finding another way, the thread is marked **Needs you** and does not settle automatically until you open it (a delegated thread still settles; its parent gets the reason). An action refused by your own hook or a file path rule shows only as a failed tool call. In **Full access**, Claude's own settings can still require approval, and dangerous removals are blocked, as are PowerShell commands Claude can't check because they contain `using module`, `using assembly`, `#requires`, or `Import-DscResource`, which can load code. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts (except while planning, when it works read-only and asks), though managed network restrictions can still prompt unless commands were allowed for the session.
  Codex offers only the modes your organization's `requirements.toml` or device management allows. If it rules out `danger-full-access`, **Full access** is unavailable and a thread already set to it runs in **Supervised**; if it also rules out `read-only`, pick a mode Codex offers. This covers sandbox requirements only, not approval-policy requirements, and when Codex can't report its requirements every mode stays offered.
- **Antigravity**: May still send native approval prompts in **Full access**.
- **ACP Registry agents**: Dum-E answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
