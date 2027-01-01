# Run limits

Run limits end work that goes on too long without you. Change them in **Settings → Threads → Run limits**. Each server has its own set, for every thread on it. Changing them needs permission to change settings.

| Limit             | Default | At the limit                     |
| ----------------- | ------- | -------------------------------- |
| Working time      | 4 hours | The thread is stopped            |
| Turns without you | 50      | The next turn does not start     |
| Tokens per thread | Off     | The next turn does not start     |
| Agents at once    | 6       | A new start is refused, or waits |

Switch a limit off to remove it.

## What each counts

Time, turns and tokens are counted per thread, from your last message in it. In a thread a workflow, schedule or agent started, they count from its first message.

- **Working time** is the time an agent's turn is running. Time spent waiting for your answer or approval, for a usage limit, while everything is stopped, or while Dum-E or your computer is off does not count.
- **Turns without you** are turns you did not send: wake-ups, continuations, and messages from agents, schedules and workflows. A thread compacted while idle does not count.
- **Tokens** are input and output tokens that finished turns reported, cached input included. Claude, Codex and OpenCode report them. Antigravity and other agents may not. A turn that reports nothing adds nothing, and a stopped turn may report only part. Subagents built into an agent may be missing.
- **Agents at once** are threads with a turn starting or running, delegated and workflow agents included. An agent's built-in subagents are not counted.

## When a limit is reached

The thread shows which limit was reached and holds its queue. The agent limit is different: see below. For time, turns and tokens, Dum-E stops the thread as **Stop** does, which also stops its delegated tasks and ends its pull request watches.

To go on, send a message in the thread. That starts its counts again, and the held messages follow. Resuming the queue without a message starts only your own held messages.

To give one thread more room, choose **No time or turn limit for 24 hours**, in the thread when it reaches one of those limits, in the menu on its name at the top, or in the command palette. The thread then shows until when, with **Turn off** to end it early. Choosing it again starts the 24 hours again. Its token limit, the agent limit and **Stop everything** still hold, and the change is in the [decision log](./decision-log.md). It needs permission to change settings, and an agent cannot do it. It does not start a stopped thread by itself: send a message or resume its queue.

At the agent limit nothing is stopped. A new start that you or an agent ask for is refused, so start it again once an agent finishes. Work that nobody is waiting on goes on by itself when a place frees, oldest first, even after a restart: a delegated result, a notification, a pull request watch, a resume after a usage limit or a restart, and a message already in a thread's queue. Stop and **Stop everything** end that wait. A workflow step waits for a place for up to its own time limit.

[Stop everything](./stop-everything.md) ends all work at once.
