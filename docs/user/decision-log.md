# Decision log

**Settings → Decision log** keeps what was allowed, denied or blocked on a machine, newest first,
even after the thread is deleted. It is also in the command palette. Each machine keeps its own log,
and seeing it needs permission to change settings.

It records:

- approvals allowed or denied, and questions answered or dismissed (for a secret card, only that a
  value was given)
- permission mode changes on a thread
- deny list blocks in Claude and Codex
- changes to the deny list, run limits or the Workflows switch
- Stop everything and release
- threads stopped by a run limit
- pushes the secret scan blocked, and **Push anyway**
- workflow questions answered or withdrawn

Open a row to see the saved text. Filter by kind or project, and use **Export** to save what you
filtered, one JSON object per line.

## Who decided

A signed-in app shows its name. This is the device, not the person holding it. An agent's tool call
names its thread. A `dume` command is shown as the command line: a person and an agent's shell cannot
be told apart. A rule is named after the deny list group, run limit or secret scan. The device that
stopped everything is text the caller sends, so it shows as "Said to be". When the server was told
nothing, the row says "Not known".

## What is kept

Commands are saved as written, up to 2,000 characters (answers up to 500). Keys of common shapes are
removed before saving. **A plain password in a command stays.** File changes list file names, never
contents. Entries stay one year, at most 20,000, oldest first. Commands from deleted threads stay
until then. There is no clear button. The log is not tamper-proof: an agent with Full access runs as
you and could change the database file. Agents have no tool to read or write it.

## What is missing

- Calls that never asked: most of Full access, and what Auto mode or an agent's own rules allowed by
  themselves.
- Repeats covered by "for this session" or "always". Only the first answer is here.
- Blocks inside OpenCode, Antigravity and other agents, MCP tools, and pushes made outside Dum-E.
- Settings files changed by hand, and anything from before the log existed.
