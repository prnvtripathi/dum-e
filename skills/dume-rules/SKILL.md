---
name: dume-rules
description: Suggest one lasting rule when the user corrects you, and let Dum-E's `rule` workflow ask them to approve it. Use when the user corrects something that will come up again ("no, we use pnpm here", "stop adding comments like that"), or says "remember that".
---

# Suggest a rule

When the user corrects something that will come up again, or says "remember that", suggest **one** rule before you end the turn. Finish the work first, then mention in a sentence that you asked.

- If a test or lint rule could enforce it, suggest that instead, and start no rule.
- Never in unattended work: a night, a workflow step, or a task nobody is watching.
- Nothing for a one-off ("use blue here") or for something the instruction files already say.

You only suggest. Dum-E writes the file after the user approves the words **in the app**. Never answer the question with `dume workflow signal`, and never edit `AGENTS.md` or `CLAUDE.md` yourself to add the rule.

## Write the rule

One line, 200 characters at most, that a stranger to this conversation can follow: what to do, and where it holds. No key, token or password, and no `@file` import.

## Start

Save the input with your file-writing tool, outside the repository, so no shell reads the text:

```json
{
  "project": "/Users/you/code/shop-api",
  "rule": "Use pnpm, never npm, in this repository.",
  "said": "no, we use pnpm here",
  "thread": "the-thread-id"
}
```

- `project`: the project's main checkout, not your worktree. This prints it: `git worktree list --porcelain | head -n 1`.
- `said`: the user's correction in their words, a few of them. It is shown to them as your claim.
- `thread`: `$DUME_THREAD_ID`. Leave the field out if it is empty.

Save a second file holding the project's path on one line and the rule on the next. The key comes from it, so that a rule the user rejected is not asked again:

```sh
dume workflow start rule --key "rule-$(git hash-object /tmp/rule-key.txt)" --input "$(cat /tmp/rule.json)" --json
```

Use file names of your own, as other threads write to `/tmp` too. Then end your turn: do not wait for the answer. If the command says workflows are off or there is no `rule` workflow, tell the user what is missing and the rule you would have suggested.

A run that stopped says why in `dume workflow show <runId>`. A used key returns the old run and asks nothing: that is the point. Do not reword a rejected rule to ask again.
