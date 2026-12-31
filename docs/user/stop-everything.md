# Stop everything

`dume stop-all` stops every agent on one Dum-E server and keeps new work from starting until a person releases it. Run it on the machine that runs the server:

```bash
dume stop-all
dume stop-all --release
```

The stop is saved, so restarting Dum-E does not release it. If Dum-E is not running, `stop-all` saves the stop and Dum-E starts stopped.

## While stopped

- Running turns are stopped, pending approvals close as cancelled, and agent processes are closed.
- Queued messages stay held. New messages, launches and delegations are refused.
- Schedules do not run and their gate scripts are ended. A run that comes due is marked missed.
- Webhooks are refused with a `503` and logged. Deliveries Dum-E was still holding are dropped.
- Workflows are off: none move, and they cannot be started, answered or cancelled until release. A code step that was running is cut off.
- Worktree setup and settle scripts that are running are ended, and new ones are refused.
- Usage-limit resume is switched off on stopped threads, and their pull request watches end.

The command says what it stopped and how many workflows it paused. It exits with an error if anything did not stop or the server did not answer.

## Releasing

Releasing starts no thread. Open a thread and send a message, or resume its queue, when you want it to continue.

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
