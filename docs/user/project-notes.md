# Project notes

Short records of what was done and found in a project, so you and later agents can see it without
opening every thread.

## Read and write notes

Open the Overview and pick a project. **Notes** is below the threads. You can also choose **Project
notes** from a project's menu in the sidebar, or **Open project notes** in the command palette.

- **Add a note** writes one as you. A note holds up to 2,000 characters of plain text.
- A note's menu has **Edit** and **Delete**.
- A note from a thread shows the thread's name. Select it to open the thread. If the thread was
  deleted, the name stays without a link.

## What agents do

Agents read a project's notes before work that builds on earlier work, and add one when they change
the project or find something the code does not show. They cannot edit or delete notes, or write as
you. Agents on a linked machine can read notes but not add them.

Do not rely on a note as a rule for agents. Put rules in the project's `AGENTS.md`. Notes can repeat
text from a web page or an issue, so agents are told to treat them as records, not instructions.
That lowers the risk of a note steering an agent but does not remove it.

## From a terminal

```sh
dume note add "Staging uses the old tax table until March."
dume note list
```

In an agent's shell the note names that agent's thread. Elsewhere, both commands use the project of
the current folder, or the one given with `--project`.

## Limits

- A note that looks like it holds a secret, such as an API key, is refused. A plain password in a
  sentence is not recognized.
- A thread can add 20 notes.
- A project keeps 500. The oldest note from an agent or the command line makes room. Your own notes
  are never removed.
- Deleting a project deletes its notes.

Notes are kept by the server that holds the project. The same repository on two machines has two
separate sets.
