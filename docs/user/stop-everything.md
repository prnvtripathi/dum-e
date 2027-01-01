# Stop everything

Stop everything stops every agent on a Dum-E server and keeps new work from starting until a person releases it.

## In the app

Press **Stop everything** at the bottom of the sidebar, run it from the command palette, or press `Cmd+Option+.` (`Ctrl+Alt+.` on Windows and Linux). You can change the shortcut in **Settings > Keybindings**.

Each server has its own stop. With one server it stops at once. With several, you choose this machine or all of them, and the app lists what happened on each, including any it could not reach.

While a server is stopped, every page shows a banner. **Release…** in that banner says what goes on, and releases after you confirm. It is shown only to a connection that may change the server's settings. Nothing else in the app releases a stop.

## From a terminal

`dume stop-all` stops one server. Run it on the machine that runs that server:

```bash
dume stop-all
dume stop-all --release
```

The stop is saved, so restarting Dum-E does not release it. If Dum-E is not running, `stop-all` saves the stop and Dum-E starts stopped.

With [Telegram](./telegram.md) connected, `/stop` does the same from your phone. It cannot release.

## While stopped

- Running turns are stopped, pending approvals close as cancelled, and agent processes are closed.
- Queued messages stay held. New messages, launches and delegations are refused.
- Schedules do not run and their gate scripts are ended. A run that comes due is marked missed.
- Webhooks are refused with a `503` and logged. Deliveries Dum-E was still holding are dropped.
- Workflows are off: none move, and they cannot be started, answered or cancelled until release. A code step that was running is cut off. Their runs can still be read, and the [Overview](./overview.md) shows a night in progress as paused.
- Worktree setup and settle scripts that are running are ended, and new ones are refused.
- Usage-limit resume is switched off on stopped threads, and their pull request watches end.

The command says what it stopped and how many workflows it paused. It exits with an error if anything did not stop or the server did not answer.

## Releasing

Release from the banner or with `dume stop-all --release`. Releasing starts no thread. Open a thread and send a message, or resume its queue, when you want it to continue.

Some things go on by themselves:

- Schedules run from their next slot. What came due while stopped is not run.
- Workflows go on. A cut off code step runs again from its start. A workflow that was waiting for a usage limit continues its thread once the limit has reset. One that was waiting on an agent pauses, and you resume it.
- Pull request watches that were not ended go on.

Workflows you had turned off in Settings stay off.

An agent can run `dume stop-all` from its shell. That is allowed, since stopping fails safe.

Only a person can release: `--release` is refused in a shell that belongs to one of the server's own threads, and no agent tool releases a stop.

## What it cannot stop

- A request already sent to a model provider.
- Your own terminals and apps.
- A process that detached itself fully from its agent.
- Threads on another machine. Run `stop-all` there too. A thread handed to another machine that has not confirmed it stopped is listed.

Importing an agent's history can still open its process while stopped. It runs no turn.

Two notices are dropped, not held: the one for a launched thread that ends while stopped, and the one telling a thread its steer was not read.
