# Deny list

The deny list blocks a short list of actions that agents should not take on their own, in every permission mode,
including Full access.

It prevents accidents and does not stop every route: a script that runs a blocked command still gets through. It does
not protect you from an agent that has been hijacked.

## Which agents are covered

**Settings → Deny list** shows each agent on the machine against each group, with the reason where the cover is not
complete:

- **Blocked**: every call Dum-E can see is checked.
- **Partly**: some routes get through.
- **Not enforced**: nothing is checked.
- **Not checked yet**: the agent has not run since the server started. Start a turn with it to check. Codex on Windows
  is not enforced whether or not it has run.
- **Off**: you turned the group off.

Tools from MCP servers are not checked for any agent.

- **Claude**: its command and file tools are checked, though a recursive search can still reach a `.env` file. Claude in
  bare mode (`--bare` or `CLAUDE_CODE_SIMPLE`) is not enforced, because bare mode turns the check off.
- **Codex**: commands and file changes are checked, but not text typed into a program that is already running, and its
  review guides can read `.env` files. Codex on Windows is not enforced.
- **OpenCode**: only the wording of a command or file name is matched, so other ways of writing it get through, and only
  `main` and `master` count as protected branches.
- **Antigravity and other ACP agents**: not enforced.

One unprotected session is enough for an agent to show as not enforced, until that session ends. An older server shows
no table.

## Turn a group on or off

Open **Settings → Deny list**, or search for a group's name in Settings or the command palette. All groups are on to
start with. Turn one off when you want an agent to do that work, such as editing `AGENTS.md`. A change applies to
running Claude and Codex sessions at once, and to OpenCode from its next turn.

The switches belong to the environment whose server runs the agent, not to one project. Changing them needs permission
to change that environment's settings, and a [managed policy](./managed-policy.md) can lock them. Update an older
server to get them.

## What is blocked

| Group                        | Blocked                                                                                                                                                          | Still allowed                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Force push                   | `git push` with `--force`, `-f`, `--force-with-lease` or `+branch`                                                                                               | Normal pushes                                                                                                                  |
| Protected branches           | Pushing to or deleting `main`, `master` or the repository's default branch, including a plain `git push` while on one                                            | Pushing other branches, opening pull requests                                                                                  |
| Destroying infrastructure    | `terraform`, `tofu`, `pulumi` and `cdk` destroy, `kubectl delete`, `helm uninstall`, delete and terminate commands in `aws`, `gcloud` and `az`, `gh repo delete` | Plan, apply, read                                                                                                              |
| Reading credential files     | `.env` files, agent login files, Dum-E's own secrets, and in the home folder: private keys in `~/.ssh`, `.npmrc`, cloud, GitHub and `.netrc` credentials         | `.env.example`, a project's `.npmrc`, keys kept elsewhere, apps that load their own `.env`, files handed over by a secret card |
| Editing agent rules or hooks | `AGENTS.md`, `CLAUDE.md`, settings and hooks in `.claude`, `.codex` and `.opencode`, Git hooks                                                                   | Reading them                                                                                                                   |

Dum-E's own settings and the workflow files in `~/.dume/workflows` stay protected against agent edits while any group is
on. Workflow files run inside the server, so an agent cannot add, change or remove one. A folder or file set with
`DUME_WORKFLOWS` is protected as well. OpenCode only catches it from a project outside that folder. Dum-E's own Git
buttons are not affected.
