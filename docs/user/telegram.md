# Telegram remote control

From your phone, see what a Dum-E server is doing, [stop everything](./stop-everything.md), get alerts, answer
agents, start tasks and follow them up. The server asks Telegram for messages, so it needs no public address. One bot controls one server, for one
Telegram account.

## Connect

1. In Telegram, ask `@BotFather` for a new bot and copy its token.
2. Open **Settings → Telegram**, paste the token and press **Connect**. With several servers, pick the server first.
3. Press **Pair**, then open the link (or scan the code) on your phone and press **Start**. The link works once and for
   5 minutes.
4. The app shows the account that used the link. Press **Confirm** only if it is yours.
5. Press **Send a test message** to see that it arrives. It is sent in quiet hours too, and says why if it fails.

The same can be done for the first two steps in a terminal, on the server's machine:

```bash
dume telegram connect --token-file bot-token.txt
```

Delete the file afterwards. Agents cannot run this command or `dume telegram disconnect`.

The token is saved on the server and never shown again. A bot that has a webhook is used by something else, so Dum-E
refuses it and leaves the webhook alone.

## Commands

- `/status` shows the night, how many threads are running, how many questions and approvals are open, quota,
  whether everything is stopped, and the same two counts for each allowed project.
- `/stop` is the same Stop everything as in the app. Only the app or `dume stop-all --release` can release it.

A command more than 5 minutes old, for example one sent while the computer was asleep, is not run. The bot asks first,
with a button that works once, for 12 hours. Commands other than `/stop` are limited to 10 a minute.

Messages from other accounts, groups and forwarded messages are ignored. `/stop` appears in the
[decision log](./decision-log.md) as Telegram.

## Starting a task

Send `project: what to do`, for example `shop: fix the empty cart`. The project name is the one in the app, in any
case, and it must be ticked in the allowed list. The bot shows the project, agent, model, mode and your text, with
**Start now**, **Plan first** (for agents that can plan), **Tonight** and **Cancel**. Nothing starts before you tap, and what you saw is what starts.

- The task starts in a new worktree, with the project's default agent and mode. Full access becomes Auto, or Supervised
  when the agent has no Auto. A project without a Git repository runs in its folder.
- Starting needs **Allow requests from Telegram**. A stop and [run limits](./run-limits.md) apply as usual.
- At most 5 new tasks an hour. The buttons work for 12 hours.
- The bot tells you when the task first finishes or fails, unless the alert level is Only when stuck.

A name that is unknown, not allowed or used by two projects gets the same answer, which lists the allowed names.

### Plan first

The agent writes a plan and does not build yet. The bot sends the plan, cut to one message, with **Implement**, which
does what the app's button does, once. To ask for changes, reply to the plan.

### Tonight

**Tonight** starts nothing. It saves your text as a new note in the folder that the project's
[overnight settings](./overnight.md#pick-tasks-from-your-sources) name under `sources`, where the evening's task list finds
it, and you approve it in the app. Without such a folder there is no button. Text that holds something like a key is not
saved, and a folder that is a link is refused.

## Alerts

In **Settings → Telegram → Alerts**, tick the projects the phone may hear about. The list starts empty, and nothing
is sent about any other project. Times are the server machine's own.

| Alert level     | You get                                                                |
| --------------- | ---------------------------------------------------------------------- |
| Only when stuck | Questions, permission requests, and a night that is waiting or stopped |
| Balanced        | The above, and a silent morning report                                 |
| Everything      | The above with sound, ended turns, and quota above 90%                 |

Alerts wait while you are using Dum-E and during quiet hours (23:00 to 07:00 to start with). What is still open is
sent afterwards, and each alert is sent once.

**Offer a night's screenshots** is off to start with. Turned on, the morning report has a **Show screenshots** button.
A tap sends up to five of the pictures the night's agents saved, the newest of each task first. Screenshots can show
private data, and Dum-E cannot check them for keys. Recordings stay in the app.

If Telegram refuses messages, for example because you blocked the bot, Dum-E waits longer between tries and goes on
as soon as you write to the bot.

## Answering

- **A question**: press a choice, or reply to that message in your own words. Where several choices may fit, tap each
  one and then **Done**. A question with several parts comes as one message after another, and the agent gets your
  answers together after the last. Parts you answered here are not filled in if you go on in the app.
- **A workflow's question** that fits the message: press a choice. This needs **Allow requests from Telegram**.
- **A permission request** to run a command, change files or use an MCP tool: **Allow once** or **Deny**, when the whole
  command, diff or tool input fits the message. A longer change lists its files and their line counts.
  Turn off **Allow requests from Telegram** to leave only **Deny**. This works for Claude and Codex.
- Everything else says to answer in the app: notebook edits, forms and web pages from an MCP server, secret cards,
  Dum-E's push requests, a night's Start, a workflow's question with a choice that needs a reason, any thread with Full
  access, and anything that holds something like a key or characters you would not see.

Buttons work once, for 12 hours, and stop working when the request is answered in the app. A reply more than 5 minutes
old is not sent until you confirm it. Answers appear in the [decision log](./decision-log.md) as Telegram.

## Following up a thread

A message saying that a thread finished, failed, paused or needs you has buttons for it. Reply to the message to send
that thread instructions. A reply more than 5 minutes old is shown back to you and sent only when you tap **Send**.
Replying to a question still answers it.

- **Stop the agent** while it is working, like Stop in the app. Messages already queued wait.
- **Skip this task** instead of it, for a task that a night is building. The night goes on with the next one.
- **Resume** when a run limit or quota paused it.
- **Try again** when its last turn failed. It sends “Try that again.”
- **Open pull request** when it has changes in its own worktree. The bot shows the repository, branch, base and title
  first, because publishing can make them public. Nothing is published before you tap **Open**.

While a thread waits for a permission or an answer, **Stop the agent** (or **Skip this task**) is the only one of these.

These need **Allow requests from Telegram** and a project that is still allowed. A thread with Full access takes only
**Stop the agent**, and nothing sent from the phone raises a thread's mode. No pull request is opened from the default branch,
when the repository has a remote for another repository (such as a fork's upstream) or push hooks, or when the secret
scan finds something.

## What Telegram can see

Telegram can read bot chats. Messages about allowed projects hold project names, thread titles, questions, the command,
file changes or tool input of a permission request with its folder, a night's task titles and summary, and the text of a
plan. Before text leaves, Dum-E removes keys of common shapes. It cannot recognise a plain password, and a quoted line of
code can get through. Screenshots go only if you turned them on and tapped the button.

## Disconnect

Press **Disconnect**, or run `dume telegram disconnect`. It works even when Telegram is unreachable, ends every button
and deletes the token, your alert settings and the list of allowed projects. Running threads go on. If the token may have leaked, also replace it in BotFather.

If the page says another program uses the bot, stop that program and press **Reconnect**.
