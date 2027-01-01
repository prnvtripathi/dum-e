import type { MacReplaceBlock, MacSwapFailure } from "@dume/contracts/ipc";
import { msg } from "gt-i18n";

/** Why an unsigned Mac app can only offer the download. */
export const macReplaceBlockText: Record<MacReplaceBlock, string> = {
  translocated: msg(
    "macOS is running Dum-E from a temporary place. Move Dum-E to Applications in Finder and open it again, or download the update.",
  ),
  "disk-image": msg(
    "Dum-E is running from the disk image. Drag it to Applications and open it from there, or download the update.",
  ),
  "no-write-access": msg(
    "Your account can’t replace Dum-E in this folder. Download the update instead.",
  ),
  "no-atomic-swap": msg(
    "Dum-E can’t be replaced safely on this disk. Download the update instead.",
  ),
  "other-feed": msg("This copy gets updates from another source, so it can’t install them itself."),
};

/** Why the last install left the old Mac app in place. */
export const macSwapFailureText: Record<MacSwapFailure, string> = {
  "still-running": msg("Dum-E did not close completely, so nothing was changed."),
  "swap-refused": msg(
    "macOS did not allow Dum-E to be replaced. Check System Settings → Privacy & Security → App Management, or download the update.",
  ),
  "did-not-start": msg(
    "The new version did not start, so the old one was put back. If macOS blocked it, download the update and choose Open Anyway in System Settings → Privacy & Security.",
  ),
  "rollback-refused": msg(
    "The new version did not start and the old one could not be moved back. Download Dum-E again. This copy still works.",
  ),
};
