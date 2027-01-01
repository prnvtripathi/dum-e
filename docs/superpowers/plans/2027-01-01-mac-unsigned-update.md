# Mac Unsigned Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On an ad hoc signed Mac build, the Update button downloads, verifies, installs and reopens the new release, and puts the old app back if that fails.

**Architecture:** A desktop service, `MacAppReplacement`, replaces Squirrel's part of the install. It prepares a verified copy beside the app, backs up the database, and starts a shell script that swaps the bundles after the app quits. `DesktopUpdates` picks it only for ad hoc Mac builds and keeps its states, markers and recovery.

**Tech Stack:** Effect, Electron 44, electron-updater 6.8.9, POSIX sh, macOS `ditto`, `codesign`, `plutil`, `osascript`, React.

**Spec:** [docs/superpowers/specs/2027-01-01-mac-unsigned-update-design.md](../specs/2027-01-01-mac-unsigned-update-design.md)

## Global Constraints

- Never touch `/Applications/Dum-E (Beta).app`, its processes, `~/.dume/userdata` or `~/Library/Application Support/dume`.
- Work in the worktree `dum-e-mac-update`, branch `feat/mac-unsigned-update`. Pass `--repo prnvtripathi/dum-e` to every `gh` call.
- No merge, tag, release or install without the user's word.
- Windows, Linux and signed Mac builds keep their behaviour. Existing update tests pass unedited, except for harness additions.
- Never remove or add `com.apple.quarantine`. Never call `spctl` to change anything. Never ask for an admin password.
- Use only tools that ship with macOS. `lipo` is not one of them.
- UI text goes through `<T>`, `gt` or `msg`. New contract fields use `Schema.optionalKey`.
- Tests follow `docs/internals/15_testing.md`: no sleeps, no polling, no timeout arguments.

## Review Focus

1. **The user opens Dum-E from the Dock while the script waits.** No swap under a running app; result `still-running`. Task 4.
2. **Spaces and brackets in `Dum-E (Beta).app`.** Every path survives. All fixtures in Tasks 3 and 4 use that name.
3. **The prepared copy is changed or deleted before the click.** Install refuses and the app keeps running. Tasks 3 and 5.
4. **A second update after a successful one.** The older kept app is replaced. Task 4.
5. **Later, then a newer release arrives.** The prepared copy becomes the newer one, never a mix. Task 3.

---

### Task 1: Share the database backup

**Files:**

- Create: `packages/shared/src/databaseBackup.ts`, plus its `./databaseBackup` export in `packages/shared/package.json`
- Modify: `apps/server/src/serviceLauncher.ts` (`backupDatabaseOnce` and its copy helpers)
- Test: `packages/shared/src/databaseBackup.test.ts`

**Interfaces:**

- Produces: `backupDatabaseFiles(input: { dbPath: string; backupDir: string; signal?: AbortSignal }): Promise<void>`. Writes `database` and, if present, `database-wal`, through `<backupDir>.staging` and a rename. Does nothing if `backupDir` exists. Also exports the helpers the launcher still uses: `copyDatabaseFile`, `copyWithoutOpening`, `runCp`, `syncFile`, `syncDirectory`, `pathExists`.

- [ ] **Step 1:** Write the test `copies committed rows that are still in the WAL`. With `node:sqlite`, open a temp database in WAL mode, set `wal_autocheckpoint = 0`, insert a row and keep the connection open. Call `backupDatabaseFiles`. Assert the row is readable from `backupDir/database`, no `.staging` folder is left, and a second call leaves the backup unchanged.
- [ ] **Step 2:** Run `vp test run packages/shared/src/databaseBackup.test.ts`. Expect FAIL, module not found.
- [ ] **Step 3:** Move the code without changing behaviour. `backupDatabaseOnce(baseDir, pending, signal)` becomes a call to `backupDatabaseFiles` with `databaseBackupDir(baseDir, pending.id)`.
- [ ] **Step 4:** In parallel, run the new test and `vp test run apps/server/src/serviceLauncher.test.ts`. Expect PASS.
- [ ] **Step 5:** Commit `refactor: share the database backup with the desktop app`.

### Task 2: Isolate mock-update builds

A packaged build ignores `DUME_DESKTOP_USER_DATA_DIR`, so today a test build would share its profile, Keychain entry and updater cache with the real app.

**Files:**

- Modify: `scripts/build-desktop-artifact.ts` (`createBuildConfig`), `apps/desktop/src/app/DesktopEnvironment.ts`, `apps/desktop/src/app/DesktopUserData.ts` and its callers, `apps/desktop/src/app/DesktopApp.ts`
- Test: `scripts/build-desktop-artifact.test.ts`, the existing `DesktopEnvironment` test

**Interfaces:**

- Produces: Mac builds made with `--mock-updates` have `appId` `com.dume.app.updatetest`, `productName` `Dum-E Update Test`, and no `protocols` or `CFBundleDocumentTypes`.
- Produces: with `DUME_DESKTOP_MOCK_UPDATES=true`, a packaged app honours `DUME_DESKTOP_USER_DATA_DIR` and adds Chromium's `use-mock-keychain` switch.

- [ ] **Step 1:** Add failing assertions: the mock Mac config has the values above; a normal Mac config still has `com.dume.app` and its protocols; the override applies to a packaged app in mock mode and is ignored without it.
- [ ] **Step 2:** Run both test files. Expect FAIL on the new assertions.
- [ ] **Step 3:** Implement. In mock mode also skip any runtime `setAsDefaultProtocolClient` call.
- [ ] **Step 4:** Run both again. Expect PASS.
- [ ] **Step 5:** Commit `test: keep mock-update Mac builds apart from the installed app`.

### Task 3: Check and prepare the new app

**Files:**

- Create: `apps/desktop/src/updates/MacAppReplacement.ts`
- Test: `apps/desktop/src/updates/MacAppReplacement.test.ts`

**Interfaces:**

- Consumes: `backupDatabaseFiles` (Task 1).
- Produces:

```ts
type MacReplaceBlock =
  | "translocated" | "disk-image" | "no-write-access" | "no-atomic-swap" | "other-feed";
type MacReplaceSupport =
  | { readonly _tag: "NotApplicable" } // not macOS, not packaged, or not ad hoc signed
  | { readonly _tag: "Blocked"; readonly reason: MacReplaceBlock }
  | { readonly _tag: "Supported" };
class MacReplaceError extends Schema.TaggedError // { reason, cause? }, message is user-facing
// reason: "checksum" | "unpack" | "wrong-app" | "wrong-version" | "wrong-architecture"
//       | "signature" | "disk-space" | "backup" | "helper"
class MacAppReplacement extends Context.Service // "@dume/desktop/updates/MacAppReplacement"
{
  support(input: { officialFeed: boolean }): Effect<MacReplaceSupport>;
  prepare(input: { version: string; zipPath: string; sha512s: ReadonlyArray<string> }): Effect<void, MacReplaceError>;
  recheck(version: string): Effect<void, MacReplaceError>;
  backupDatabase: Effect<void, MacReplaceError>;
}
```

Decisions:

- The app path is the real path of the bundle that holds the running executable. The work folder is `.dume-update` beside it; the prepared app is `.dume-update/next/<current bundle name>`.
- `support`: `codesign -dv` output contains `Signature=adhoc`, else `NotApplicable`. `/AppTranslocation/` in the path is `translocated`. Then create two folders in the work folder and swap them. A failed create is `disk-image` under `/Volumes/`, else `no-write-access`; an app bundle the user cannot write is also `no-write-access`. A failed swap is `no-atomic-swap`. Remove the two folders, and the work folder if it is empty.
- The swap command is exported as `MAC_SWAP_JXA` and used by Task 4: JXA that binds `renamex_np`, passes flag `2`, and **throws** on a non-zero result, since `osascript` otherwise exits 0.
- `prepare`: need free space of 4 times the zip, plus the database size and 1 GiB. Hash the zip and match one of `sha512s`. Empty `next`, run `ditto -x -k`, require exactly one top-level `.app` that is a real folder, rename it to the current bundle name, then run the checks in `recheck`.
- `recheck`: bundle ID equals the running app's; `CFBundleShortVersionString` equals `version`; the Mach-O header of `CFBundleExecutable` supports the host CPU (read it directly); `codesign --verify --deep --strict` exits 0. A properly signed app passes too, so a future signed release can be installed.
- `backupDatabase`: copies `<stateDir>/statev2.sqlite` to `<baseDir>/runtime/db-backup/app-<from version>-<epoch ms>`, then removes all but the two newest `app-*` folders. No database means nothing to do.

- [ ] **Step 1:** Write failing tests. Gate the describe block that needs `codesign` and `ditto` to macOS. Its fixture is a tiny ad hoc signed `Dum-E (Beta).app` whose executable is a copy of a small system binary. Tests:
  - `prepares a matching app`; then preparing a newer version leaves only that one.
  - one table: changed zip byte → `checksum`; other bundle ID → `wrong-app`; other version → `wrong-version`; x64-only executable header → `wrong-architecture`; a file changed after signing → `signature`. Each leaves the installed app's files unchanged.
  - `recheck refuses a prepared app that was changed or removed`.
  - `support` is `no-write-access` in a folder with mode 0555, `translocated` for such a path, `Supported` in a writable temp folder.
  - On every platform: `keeps the two newest app backups and leaves the service's alone`.
- [ ] **Step 2:** Run the file. Expect FAIL, module not found.
- [ ] **Step 3:** Implement the service with `ChildProcessSpawner` and `FileSystem`.
- [ ] **Step 4:** Run it on this Mac. Expect PASS, with no macOS test skipped.
- [ ] **Step 5:** Commit `feat(desktop): verify and prepare an update for unsigned Macs`.

### Task 4: The swap script

**Files:**

- Create: `apps/desktop/src/updates/macSwap.sh` (imported with `?raw`)
- Modify: `apps/desktop/src/updates/MacAppReplacement.ts`
- Test: `apps/desktop/src/updates/macSwap.test.ts`

**Interfaces:**

- Consumes: `MAC_SWAP_JXA` (Task 3).
- Produces, on `MacAppReplacement`:

```ts
beginSwap(version: string): Effect<void, MacReplaceError>; // returns once the script runs on its own
confirmStarted: Effect<void>;                              // writes the marker for this version
takeResult: Effect<Option<MacSwapFailure>>;                // reads and removes the script's result
type MacSwapFailure = "still-running" | "swap-refused" | "did-not-start" | "rollback-refused";
```

Decisions:

- State folder: `<baseDir>/runtime/mac-update/`, with the script, `pending` (target version), `started`, `result` and `log`. `beginSwap` clears old files first and starts `/bin/sh` detached with `PATH=/usr/bin:/bin`.
- Arguments: app, prepared app, kept app (`.dume-update/previous`, deliberately without `.app`), state folder, main PID, quit wait (60 s), start wait (60 s), then arguments for `open`.
- `open` arguments forward these variables if set: `DUME_HOME`, `DUME_PORT`, `DUME_DISABLE_AUTO_UPDATE`. In mock mode also `DUME_DESKTOP_USER_DATA_DIR`, `DUME_DESKTOP_MOCK_UPDATES`, `DUME_DESKTOP_MOCK_UPDATE_SERVER_PORT` and `HOME`.
- Order of work:
  1. Wait until the PID is gone and no process in `ps -axo args=` starts with `<app>/`. On timeout write `still-running`, and open the app if the PID is gone.
  2. Swap. On failure write `swap-refused` and open the app.
  3. Open the app and wait for `started`. If `open` fails, or time runs out with nothing running from the app, swap back, write `did-not-start` and open the old app. If something is still running, leave it alone.
  4. If swapping back fails, write `rollback-refused` and open the old app from where it is.
  5. Once `started` exists, replace `previous` with the old app.

- [ ] **Step 1:** Write failing tests that run the real script with waits of 1 s, a bundle named `Dum-E (Beta).app`, and stub `osascript` and `open` first on `PATH`, so they also run on Linux CI. Wait for the script to exit, then assert which version is at the app path, the result word, and what `open` was called with:
  - success keeps the old app in `previous`; a second run replaces it
  - swap refused; `open` fails; the app opens but never confirms and exits
  - a process running from the bundle → `still-running`, no swap
  - swapping back refused → the old app is opened from `next`
- [ ] **Step 2:** Run the file. Expect FAIL.
- [ ] **Step 3:** Write the script and the three methods.
- [ ] **Step 4:** Run it. Expect PASS. Add one macOS-only case with the real `osascript`.
- [ ] **Step 5:** Commit `feat(desktop): swap the app from a helper that can roll back`.

### Task 5: Use it in the updater

**Files:**

- Modify: `packages/contracts/src/ipc.ts`, `apps/desktop/src/updates/DesktopUpdates.ts`, `updateMachine.ts`, `remoteUpdateFlow.ts`, `DesktopRemoteUpdates.ts`, `updatesTestHarness.ts`, and the desktop layer wiring
- Test: `DesktopUpdates.test.ts`, `remoteUpdateFlow.test.ts`, `DesktopRemoteUpdates.test.ts`

**Interfaces:**

- Consumes: all of `MacAppReplacement`.
- Produces, as optional keys on `DesktopUpdateState`: `unsignedMac?: true`, `manualReason?: MacReplaceBlock`, `notAppliedReason?: MacSwapFailure`. Define both literal unions in `ipc.ts` and use them in the service.

Decisions:

- `configure` first calls `confirmStarted`, before the server starts, then `takeResult`. A result sets `notAppliedVersion` and `notAppliedReason` at once, without the 5-minute grace.
- `Blocked` turns on the existing `manualInstall` mode with `manualReason`. That also makes `canInstallUpdates` false, so other clients list this Mac as needing a manual update. A managed `feedUrl` counts as `other-feed`.
- `Supported` sets `unsignedMac`. The `update-downloaded` event only records the file and the `.zip` hashes from `files`. `downloadAvailableUpdate` runs `prepare` and only then reports `downloaded`. A failure is a download failure.
- Install: `recheck`, the existing markers, stop backends and tunnels, `backupDatabase`, `beginSwap`, then `ElectronApp.quit`. Skip `prepareInstall`, `keepMacAppName` and `quitAndInstall`. Any error goes through `recoverFailedInstall`, which restarts the server.
- After a rollback, a remote client retries its commit with a token the restarted app no longer knows. That must end as a failure naming the reason, and must not install again.

- [ ] **Step 1:** Add `macReplacement` options to the harness, default `NotApplicable`. Write failing tests:
  - `Supported`: download then install runs `prepare, recheck, stopBackend, backupDatabase, beginSwap, quit` in that order, with no `quitAndInstall`
  - failures of `prepare`, `recheck`, `backupDatabase` and `beginSwap` leave the app running, the server running and the message set
  - `Blocked` gives status `manual`, the reason, and `canInstallUpdates` false
  - a saved `did-not-start` result appears on the first state
  - a remote commit after a rollback fails with the reason and installs nothing
- [ ] **Step 2:** Run the three files in parallel. Expect the new cases to FAIL and the old ones to PASS.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them again with `vp run check apps/desktop packages/contracts`. Expect PASS.
- [ ] **Step 5:** Commit `feat(desktop): install updates on unsigned Macs`.

### Task 6: Warnings, countdown and messages

**Files:**

- Modify in `apps/web/src/components/`: `desktopUpdate.logic.ts`, `sidebar/SidebarUpdatePill.tsx`, `sidebar/useUpdateEverything.ts`, `sidebar/updateEverythingRun.tsx`, `sidebar/updateEverything.logic.ts`, `sidebar/SidebarUpdateCapsule.tsx`, `sidebar/UpdateEverythingDialog.tsx`, `settings/SettingsPanels.tsx`
- Modify: `apps/desktop/src/window/DesktopApplicationMenu.ts`
- Test: `desktopUpdate.logic.test.ts`, `sidebar/updateEverythingRun.test.ts`, `sidebar/updateEverything.logic.test.ts`

**Interfaces:**

- Consumes: the three state fields from Task 5, and `serverEnvironment.workflowCounts` (`active`).
- Produces: `waitForUpdateRestart(delayMs: number, hasRunningWork?: () => boolean): Promise<boolean>`, `restartForUpdateNow(): void`, run phase `"held"`, and `manualUpdateText(state, resolve): string`, which replaces `manualUpdateGuidance`.

Decisions:

- With `unsignedMac`, the sidebar button always opens the Update everything dialog, so an app-only update gets the countdown too.
- `hasRunningWork` is passed only with `unsignedMac`. If true when the countdown would start or end, the phase becomes `held`: the capsule says "Agents are working" with **Restart now** and **Later**. Nothing leaves `held` without a click.
- The dialog adds a line for active workflow runs on machines that restart. An overnight run is one of them.
- Copy for a blocked Mac, before "Open downloads":

| Reason            | Text                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `translocated`    | macOS is running Dum-E from a temporary place. Move Dum-E to Applications in Finder and open it again, or download the update. |
| `disk-image`      | Dum-E is running from the disk image. Drag it to Applications and open it from there, or download the update.                  |
| `no-write-access` | Your account can't replace Dum-E in this folder. Download the update instead.                                                  |
| `no-atomic-swap`  | Dum-E can't be replaced safely on this disk. Download the update instead.                                                      |
| `other-feed`      | This copy gets updates from another source, so it can't install them itself.                                                   |

- Copy after a failed install, in the "Update did not apply" notice:

| Reason             | Text                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `still-running`    | Dum-E did not close completely, so nothing was changed.                                                                                                              |
| `swap-refused`     | macOS did not allow Dum-E to be replaced. Check System Settings → Privacy & Security → App Management, or download the update.                                       |
| `did-not-start`    | The new version did not start, so the old one was put back. If macOS blocked it, download the update and choose Open Anyway in System Settings → Privacy & Security. |
| `rollback-refused` | The new version did not start and the old one could not be moved back. Download Dum-E again. This copy still works.                                                  |

- [ ] **Step 1:** Write failing tests with fake timers: idle work counts down and resolves true; work at the start holds until `restartForUpdateNow`; work that starts during the countdown holds at its end; **Later** resolves false from `held`; without `hasRunningWork` nothing changes. Add one case each for the capsule view in `held` and for `manualUpdateText` with and without a reason.
- [ ] **Step 2:** Run the three files in parallel. Expect FAIL.
- [ ] **Step 3:** Implement. Use the same reason texts in the app menu dialog and in Settings → About.
- [ ] **Step 4:** Run them with `vp run check apps/web`. Expect PASS.
- [ ] **Step 5:** Commit `feat(web): hold an unsigned Mac's restart while agents work`.

### Task 7: End-to-end run with throwaway builds

No product code, except fixes for what this finds. Everything lives in the session scratchpad.

- [ ] **Step 1:** Record the modification times and version of the installed app and its PIDs, without touching them.
- [ ] **Step 2:** Build versions 1.1.90 and 1.1.91 for arm64 with `--mock-updates`, one after the other in separate output folders. Confirm the bundle ID is `com.dume.app.updatetest` **before opening either**.
- [ ] **Step 3:** Put 1.1.90 in a temp `Applications` folder. Start it with a temp `HOME`, `DUME_HOME` and user-data folder and its own port. Check with `lsof` that it opens nothing under the real `~/.dume` or `~/Library/Application Support/dume`. Stop if it does.
- [ ] **Step 4:** Serve 1.1.91 with `scripts/mock-update-server.ts` and add a marker thread. Click **Update**. Check: dialog, countdown, 1.1.91 at the same path, thread still there, backup opens and holds the thread, old app in `previous`, no quarantine flag, and whether macOS showed any prompt. Capture screenshots.
- [ ] **Step 5:** Hold: with a Replay (dev) thread running, confirm there is no restart until **Restart now**. Check **Later** too.
- [ ] **Step 6:** Forced failure: serve a 1.1.92 that passes every check but exits at once (stock Electron with matching `Info.plist`, ad hoc signed). Check that 1.1.91 returns, shows `did-not-start`, and its data is intact.
- [ ] **Step 7:** Serve a damaged zip, then make the folder unwritable. Check both messages.
- [ ] **Step 8:** Update the test app from a second client (web, paired), once successfully and once with the 1.1.92 failure. Check that the client reports each correctly and the app restarts only once per try.
- [ ] **Step 9:** Stop only the PIDs started here, unregister and remove the test apps, and compare the installed app with Step 1.

### Task 8: Docs, pull request and CI

**Files:**

- Modify: `docs/user/updating.md`, `docs/operations/03_release.md`, `CHANGELOG.md`, `PLAN.md` (only if a known gap changes)

- [ ] **Step 1:** `updating.md`: how it works on a Mac, the reasons above, where the old app and backups are, permission prompts, and how to go back. The way back is: quit, move the new app aside, restore `previous` under its `.app` name, and, only if the old version refuses the database, copy the backup's `database` and `database-wal` over `statev2.sqlite` and `statev2.sqlite-wal` and delete `-shm`. Say that work done after the update is lost with that last step. Try the commands on the test app's data first.
- [ ] **Step 2:** `03_release.md`: replace the Signing section, state what the checksum does and does not prove, and add the check for the first real update (Step 5).
- [ ] **Step 3:** `CHANGELOG.md` 1.1.1: install this version by hand one last time; later ones use the button.
- [ ] **Step 4:** Run `vp run check:changed` and the touched test files. Push, and open one PR with the template, the screenshots, and what was and was not tested. Link it, watch it, and fix CI until green.
- [ ] **Step 5:** Final summary, with the first real check for the release after 1.1.1: back up `~/.dume/userdata`, have no agents running, click **Update**, then confirm the version in Settings → About, your threads, the folder `/Applications/.dume-update/previous`, and a new `app-1.1.1-*` backup. If anything fails, send `~/.dume/runtime/mac-update/log`.

## Cannot be tested before a real release

- Replacing an app in `/Applications`, including any App Management prompt.
- The real GitHub feed in an installed 1.1.1.
- Keychain and privacy prompts for the real app.
- CI has no Mac, so the `codesign`, `ditto` and real swap tests only run on this computer.
