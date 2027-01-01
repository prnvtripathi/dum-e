# Telegram remote control

Send `/status` to see what a Dum-E server is doing, and `/stop` to [stop everything](./stop-everything.md), from your
phone. The server asks Telegram for messages, so it needs no public address. One bot controls one server, for one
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

- `/status` shows the night, how many threads are running, how many questions and approvals are open, quota, and
  whether everything is stopped.
- `/stop` is the same Stop everything as in the app. Only the app or `dume stop-all --release` can release it.

A command more than 5 minutes old, for example one sent while the computer was asleep, is not run. The bot asks first,
with a button that works once, for 12 hours. Commands other than `/stop` are limited to 10 a minute.

Messages from other accounts, groups and forwarded messages are ignored. `/stop` appears in the
[decision log](./decision-log.md) as Telegram.

## What Telegram can see

Telegram can read bot chats. Replies hold counts and quota only, with no project names or thread titles. Before text
leaves, Dum-E removes keys of common shapes. It cannot recognise a plain password.

## Disconnect

Press **Disconnect**, or run `dume telegram disconnect`. It works even when Telegram is unreachable, ends every button
and deletes the token. Running threads go on. If the token may have leaked, also replace it in BotFather.

If the page says another program uses the bot, stop that program and press **Reconnect**.
