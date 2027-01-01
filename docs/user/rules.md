# Approved rules

Correct an agent once. It suggests one short rule, you approve the exact words in the app, and Dum-E writes them into your agents' instruction files. No agent writes the file.

## Turn it on

1. Turn on **Settings → Labs → Workflows** ([Workflows](./workflows.md)), and the deny list group for agent rules ([Deny list](./deny-list.md)).
2. Dum-E writes `rule.ts` into `~/.dume/workflows/` while Workflows is on ([overnight runs](./overnight.md#turn-it-on)).
3. Copy [`skills/dume-rules/SKILL.md`](https://github.com/prnvtripathi/dum-e/tree/main/skills/dume-rules) into your agent's skills folder (`~/.claude/skills/dume-rules/` for Claude, `~/.agents/skills/dume-rules/` for Codex).

The agent you correct suggests the rule, so it can forget to. Say "remember that" to ask.

## Approve it

The question appears under **Needs you**. It shows the rule, the files it would go into, and what the agent says you wrote.

| Choice              | What happens                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| **This project**    | Written to `AGENTS.md` at the root of the project's main checkout                              |
| **All my projects** | Written to `CLAUDE.md` in `~/.claude` and `AGENTS.md` in `~/.codex`, where those folders exist |
| **Other words…**    | Your text replaces the rule, and you are asked again with it                                   |
| **Reject**          | Nothing is written, and the same rule is not suggested again                                   |

Only an answer given in the app counts. An agent's answer asks again. After 7 days the question ends.

## What gets written

Rules sit in one marked section, one line each. The rest of the file is not touched. To change or remove a rule, edit the file.

```md
<!-- dume-rules -->

## Approved rules

- Use pnpm, never npm, in this repository.

<!-- /dume-rules -->
```

Claude reads `CLAUDE.md`. If the project has none, one is made holding `@AGENTS.md`. One that neither has that line nor links to `AGENTS.md` gets the rule too.

Codex reads an `AGENTS.override.md` instead of the `AGENTS.md` beside it, so a rule goes into that one too, or into that one alone in Codex's own folder. Dum-E does not make one.

With **All my projects**, each enabled Claude and Codex account gets the rule in its own folder, if you moved it with `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or the account's home setting. The question names every file. If one is added before you answer, you are asked again.

A project's rule is an ordinary uncommitted change. Worktrees and [overnight tasks](./overnight.md) start from commits, so they follow it once you commit.

## Limits

- One line of 200 characters, without hidden or direction-changing characters, keys, comment marks or `@` imports of files.
- 20 rules a file. When one is full, the question asks you to remove a rule and answer again.
- 3 open questions at a time. Later ones wait.
- Apart from a `CLAUDE.md` that links to `AGENTS.md`, a file that is a link is not written to.
- A rule is text an agent reads. It gives no permission: the permission mode, [deny list](./deny-list.md) and [run limits](./run-limits.md) do not read these files.
- With the deny list off, agents can edit these files and `rule.ts` themselves.
