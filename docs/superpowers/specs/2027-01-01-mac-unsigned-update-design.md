# Updating unsigned Mac builds in the app

Approved 2027-01-01. Plan: [implementation plan](../plans/2027-01-01-mac-unsigned-update.md).

## Problem

Squirrel.Mac checks the new app against the running app's designated requirement before it swaps anything. For an ad hoc signature that requirement is the build's own `cdhash`, so no other build can pass. Reproduced with Electron 44.13.3: `SQRLCodeSignatureErrorDomain: code failed to satisfy specified code requirement(s)`. Release 1.1.0 also fails 1.0.0's requirement. The download and its sha512 check work.

## Goal

On an ad hoc signed Mac build, **Update** downloads the release, verifies it, replaces the app and reopens it. Windows, Linux and signed Mac builds do not change. No Apple account, no admin password, no change to macOS security settings.

## Design

1. **Download** with electron-updater, only from the baked `prnvtripathi/dum-e` GitHub feed, or a localhost feed in mock mode.
2. **Prepare while running.** Check the sha512 again, unpack into `.dume-update/` beside the app, then check bundle ID, version, CPU architecture and signature.
3. **Confirm and count down** with the Update everything dialog, the 5-second countdown and **Later**. The dialog counts running threads and workflow runs. If any work runs when the countdown would start or end, it waits for another click.
4. **Stop the server, then back up the database** to `<Dum-E home>/runtime/db-backup/`, keeping the last two app backups. The copy code is shared with the background service.
5. **Swap.** A script outside the bundle waits until nothing runs from the app, then exchanges the two bundles with `renamex_np(RENAME_SWAP)`, which is atomic.
6. **Confirm the start.** The new app writes a marker before it opens the database. Without one, the script swaps back and reopens the old app. The old app is kept in `.dume-update/` until the next update.

## Failures

| Failure                                                                         | Recovery                                                                     |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Bad download, wrong app, broken signature                                       | Nothing swapped. Dum-E keeps running and shows why                           |
| No write access, disk image, App Translocation, no atomic swap, other feed      | Found at launch. The notice says why and offers the download                 |
| Too little disk space, or the backup fails                                      | Cancelled. The server restarts                                               |
| Dum-E does not quit fully                                                       | No swap. The old app reopens with the reason                                 |
| macOS refuses the swap                                                          | The old app is still in place and reopens with the reason                    |
| The new app does not start, or macOS blocks it                                  | Swapped back. The old app reopens with the reason                            |
| Power loss                                                                      | A complete app is always in place                                            |
| The new app starts, but its server or migration fails                           | No automatic rollback, which could lose data. Recovery window and docs       |

## Limits to state in the docs

- The checksum comes from the same release. It catches damage, not a compromised GitHub account. An ad hoc signature proves nothing about the author.
- macOS can ask again for Keychain access and privacy permissions, since every ad hoc build looks like a new app.

## Approaches considered

- **Patch Squirrel's requirement check:** it lives in a signed native framework, and the swap would still have no rollback. Rejected.
- **Two renames instead of an atomic swap:** leaves a moment without an app. Rejected.
- **Swap script outside the bundle (chosen).**
