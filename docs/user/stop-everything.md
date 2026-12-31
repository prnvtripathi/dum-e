# Stop everything

`dume stop-all` stops every agent on one Dum-E server and keeps new work from starting until a person releases it. Run it on the machine that runs the server:

```bash
dume stop-all
dume stop-all --release
```

The stop is saved, so restarting Dum-E does not release it. If Dum-E is not running, `stop-all` saves the stop and Dum-E starts stopped.

## While stopped

- Running turns are stopped, pending approvals close as cancelled, and agent processes are closed.
- Queued messages stay held. New messages, launches, delegations and webhook runs are refused.
- Usage-limit resume is switched off on stopped threads, and their pull request watches end.

The command lists what it stopped. It exits with an error if anything did not stop or the server did not answer.

## Releasing

Releasing starts nothing. Open a thread and send a message, or resume its queue, when you want it to continue.

An agent can run `dume stop-all` from its shell. That is allowed, since stopping fails safe.

Only a person can release: `--release` is refused in a shell that belongs to one of the server's own threads, and no agent tool releases a stop.

## What it cannot stop

- A request already sent to a model provider.
- Your own terminals and apps.
- A process that detached itself fully from its agent.
- Threads on another machine. Run `stop-all` there too. A thread handed to another machine that has not confirmed it stopped is listed.

Importing an agent's history can still open its process while stopped. It runs no turn.

Two notices are dropped, not held: the one for a launched thread that ends while stopped, and the one telling a thread its steer was not read.
