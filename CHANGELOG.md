# Changelog

What changed in each Dum-E release, newest first. Numbers link to pull requests.

## 1.1.1 (unreleased)

### Before you update

- On a Mac, install this version by hand one last time: download the new `.dmg`. Later versions install from the **Update** button.

### Updates

- **[Update button on a Mac](docs/user/updating.md#update-the-mac-app):** downloads the new version, checks it, replaces the app and reopens it. If the new version does not start, the old one comes back. The database is copied first.
- **No surprise restarts on a Mac:** while agents or a workflow are running, the restart waits for your click.

## 1.1.0 (2027-01-01)

Agents you can limit, stop and leave alone overnight, and a way to follow them from your phone.

### Before you update

- This version upgrades the database, and 1.0.0 may not open it afterwards. Back up `~/.dume/userdata` first.
- On a Mac, download the new `.dmg`. The app is unsigned, so it cannot update itself.
- The deny list is on from the start. Turn groups off in **Settings → Deny list**.
- Agents can no longer write in `~/.dume/workflows` while any deny list group is on. Add or change workflow files yourself, or in **Workflows → Definitions**.
- To use overnight runs, rules or task sources, turn on **Settings → Labs → Workflows** and copy the files from [`workflows/`](workflows/) into `~/.dume/workflows/`.

### Safety

- **[Deny list](docs/user/deny-list.md):** blocks force pushes, pushes to protected branches, destroying infrastructure, reading credential files and editing agent rules, in every permission mode. Covers Claude, Codex and OpenCode, and shows what is really enforced for each agent. ([#8], [#9], [#11], [#13])
- **Closed workflows folder:** agents cannot add, change or remove workflow files, because those run inside the server. ([#51])
- **Secret scan:** a push from Dum-E stops when it contains a secret. ([#14])
- **Pairing:** an agent's shell cannot pair a new device. ([#10])
- **[Decision log](docs/user/decision-log.md):** keeps what was allowed, denied and blocked, and who decided. Exports as JSONL. ([#32])

### Limits and stopping

- **[Stop everything](docs/user/stop-everything.md):** a button, a shortcut and `dume stop-all` stop every agent, schedule, workflow and webhook until you release it. ([#16], [#22], [#23])
- **[Run limits](docs/user/run-limits.md):** limits for working time, turns, tokens and agents at once. **Resume** says which limit holds the queue. ([#27], [#47])
- **Usage limits:** workflows wait for a reset and can check quota before a task. Dum-E says why Claude's limits could not be read. ([#17], [#18], [#19])

### Overnight work

- **[Overnight runs](docs/user/overnight.md):** up to five tasks, each built, checked, reviewed by a second model and fixed, then combined into `overnight/<date>`. Nothing is pushed. ([#21], [#24], [#25], [#26], [#48])
- **Planning:** plan a night by talking, and keep settings for every night. ([#29], [#41])
- **Task sources:** pick tasks from labelled GitHub issues or a folder of notes. ([#43])
- **Morning report:** last night's results, change sizes and cost on Overview. ([#30], [#31])
- **[Approved rules](docs/user/rules.md):** turn a correction into a rule for your agents, in words you approve. ([#44])

### Telegram

- **[Telegram remote control](docs/user/telegram.md):** connect a bot, see `/status`, and stop everything with `/stop`. ([#34])
- Answer approvals and questions, with quiet hours and alert levels. ([#37])
- Start, plan, steer and finish tasks, and open their pull requests. ([#39], [#42], [#46])

### Everyday use

- **[Overview](docs/user/overview.md):** what needs you, what is running and what finished since yesterday. ([#7])
- **Plan first:** hold an agent to planning, then press **Implement** on its plan. ([#33], [#36], [#38], [#49])
- **[Costs](docs/user/usage.md):** what a thread, project and night is worth at API prices. ([#35], [#40], [#45])
- **[Project notes](docs/user/project-notes.md):** notes that you and your agents can write. ([#28], [#49])
- **Worktree ports:** each worktree has ports of its own. ([#12])
- **Commit links:** go from a commit to the thread that made it. ([#15])
- **New look:** Dum-E's own colours, icons, font and a live mascot. ([#5])

### Development and releases

- A free Replay model that does small real jobs. ([#20])
- Releases no longer wait for the Mac build. ([#4])

Known gaps are in [PLAN.md](PLAN.md#known-gaps-to-fill).

## 1.0.0 (2026-12-31)

The first release of Dum-E, a personal fork of [T3 Code](https://github.com/pingdotgg/t3code).

- **Trimmed down:** web and desktop, with Claude, Codex, OpenCode and Antigravity. The mobile apps, hosted relay, marketing site, telemetry, and other agents and Git hosts are gone. ([#1])
- **Renamed:** the command is `dume` and data lives in `~/.dume`. Nothing is migrated from T3 Code. ([#2])
- **Installers:** for Mac (Apple silicon), Windows and Linux. ([#3])

[#1]: https://github.com/prnvtripathi/dum-e/pull/1
[#2]: https://github.com/prnvtripathi/dum-e/pull/2
[#3]: https://github.com/prnvtripathi/dum-e/pull/3
[#4]: https://github.com/prnvtripathi/dum-e/pull/4
[#5]: https://github.com/prnvtripathi/dum-e/pull/5
[#7]: https://github.com/prnvtripathi/dum-e/pull/7
[#8]: https://github.com/prnvtripathi/dum-e/pull/8
[#9]: https://github.com/prnvtripathi/dum-e/pull/9
[#10]: https://github.com/prnvtripathi/dum-e/pull/10
[#11]: https://github.com/prnvtripathi/dum-e/pull/11
[#12]: https://github.com/prnvtripathi/dum-e/pull/12
[#13]: https://github.com/prnvtripathi/dum-e/pull/13
[#14]: https://github.com/prnvtripathi/dum-e/pull/14
[#15]: https://github.com/prnvtripathi/dum-e/pull/15
[#16]: https://github.com/prnvtripathi/dum-e/pull/16
[#17]: https://github.com/prnvtripathi/dum-e/pull/17
[#18]: https://github.com/prnvtripathi/dum-e/pull/18
[#19]: https://github.com/prnvtripathi/dum-e/pull/19
[#20]: https://github.com/prnvtripathi/dum-e/pull/20
[#21]: https://github.com/prnvtripathi/dum-e/pull/21
[#22]: https://github.com/prnvtripathi/dum-e/pull/22
[#23]: https://github.com/prnvtripathi/dum-e/pull/23
[#24]: https://github.com/prnvtripathi/dum-e/pull/24
[#25]: https://github.com/prnvtripathi/dum-e/pull/25
[#26]: https://github.com/prnvtripathi/dum-e/pull/26
[#27]: https://github.com/prnvtripathi/dum-e/pull/27
[#28]: https://github.com/prnvtripathi/dum-e/pull/28
[#29]: https://github.com/prnvtripathi/dum-e/pull/29
[#30]: https://github.com/prnvtripathi/dum-e/pull/30
[#31]: https://github.com/prnvtripathi/dum-e/pull/31
[#32]: https://github.com/prnvtripathi/dum-e/pull/32
[#33]: https://github.com/prnvtripathi/dum-e/pull/33
[#34]: https://github.com/prnvtripathi/dum-e/pull/34
[#35]: https://github.com/prnvtripathi/dum-e/pull/35
[#36]: https://github.com/prnvtripathi/dum-e/pull/36
[#37]: https://github.com/prnvtripathi/dum-e/pull/37
[#38]: https://github.com/prnvtripathi/dum-e/pull/38
[#39]: https://github.com/prnvtripathi/dum-e/pull/39
[#40]: https://github.com/prnvtripathi/dum-e/pull/40
[#41]: https://github.com/prnvtripathi/dum-e/pull/41
[#42]: https://github.com/prnvtripathi/dum-e/pull/42
[#43]: https://github.com/prnvtripathi/dum-e/pull/43
[#44]: https://github.com/prnvtripathi/dum-e/pull/44
[#45]: https://github.com/prnvtripathi/dum-e/pull/45
[#46]: https://github.com/prnvtripathi/dum-e/pull/46
[#47]: https://github.com/prnvtripathi/dum-e/pull/47
[#48]: https://github.com/prnvtripathi/dum-e/pull/48
[#49]: https://github.com/prnvtripathi/dum-e/pull/49
[#51]: https://github.com/prnvtripathi/dum-e/pull/51
