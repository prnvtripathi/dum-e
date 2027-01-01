# Telegram remote control

From your phone, see what a Dum-E server is doing, [stop everything](./stop-everything.md), get alerts and answer
agents. The server asks Telegram for messages, so it needs no public address. One bot controls one server, for one
Telegram account.

## Connect

1. In Telegram, ask `@BotFather` for a new bot and copy its token.
2. Open **Settings → Telegram**, paste the token and press **Connect**. With several servers, pick the server first.
3. Press **Pair**, then open the link (or scan the code) on your phone and press **Start**. The link works once and for
   5 minutes.
4. The app shows the account that used the link. Press **Confirm** only if it is yours.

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

## Answering

- **A question** with one part: press a choice, or reply to that message in your own words.
- **A permission request** to run a command: **Allow once** or **Deny**, when the whole command fits the message.
  Turn off **Allow commands from Telegram** to leave only **Deny**.
- Everything else says to answer in the app: file changes, other tools, questions with several parts, secret cards,
  Dum-E's push requests, workflow questions, a night's Start, and any thread with Full access. Buttons with commands
  are offered for Claude and Codex.

Buttons work once, for 12 hours, and stop working when the request is answered in the app. A reply more than 5 minutes
old is not sent until you confirm it. Answers appear in the [decision log](./decision-log.md) as Telegram.

## What Telegram can see

Telegram can read bot chats. Messages about allowed projects hold project names, thread titles, questions, the command
of a permission request with its folder, and a night's task titles and summary. Before text leaves, Dum-E removes keys
of common shapes. It cannot recognise a plain password, and a quoted line of code can get through.

## Disconnect

Press **Disconnect**, or run `dume telegram disconnect`. It works even when Telegram is unreachable, ends every button
and deletes the token. Running threads go on. If the token may have leaked, also replace it in BotFather.

If the page says another program uses the bot, stop that program and press **Reconnect**.
