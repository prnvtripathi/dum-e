// A night's screenshots, for a phone whose person turned them on. Nothing can look for a key in
// a picture, so only files that the night's own browser tools saved are ever read.
import type { NightReport } from "@dume/contracts/workflow";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import { oneLine } from "./alertContent.ts";
import type * as TelegramStore from "./TelegramStore.ts";
import type { TelegramWorld } from "./TelegramWorld.ts";

export const PROOF_LABEL = "Show screenshots";
const PHOTOS = 5;
/** Telegram's own limit for a photo. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

export interface Photo {
  readonly bytes: Uint8Array;
  readonly type: "image/png" | "image/jpeg" | "image/webp";
}

export interface SavedShot {
  /** The thread whose browser saved it. */
  readonly threadId: string;
  readonly path: string;
}

/** What the file is by its first bytes, whatever its name says. */
const typeOf = (bytes: Uint8Array): Photo["type"] | undefined => {
  const at = (from: number, ...wanted: ReadonlyArray<number>) =>
    wanted.every((byte, index) => bytes[from + index] === byte);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
};

/** The file, or nothing unless it is an image this thread's browser saved right in `folder`. */
export const readPhoto = Effect.fn("TelegramProof.readPhoto")(
  function* (folder: string, shot: SavedShot) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const segment = toSafeThreadAttachmentSegment(shot.threadId);
    const name = path.basename(shot.path);
    if (
      segment === null ||
      !name.startsWith("browser-screenshot-") ||
      !name.endsWith(`--${segment}.png`) ||
      path.resolve(shot.path) !== path.join(path.resolve(folder), name)
    ) {
      return undefined;
    }
    // A link would be another file under this name.
    const real = yield* fileSystem.realPath(shot.path);
    if (real !== path.join(yield* fileSystem.realPath(folder), name)) return undefined;
    const file = yield* fileSystem.open(real, { flag: "r" });
    const stat = yield* file.stat;
    if (stat.type !== "File" || Number(stat.size) > MAX_PHOTO_BYTES) return undefined;
    const bytes = Option.getOrUndefined(yield* file.readAlloc(Number(stat.size)));
    const type = bytes === undefined ? undefined : typeOf(bytes);
    return bytes === undefined || type === undefined ? undefined : { bytes, type };
  },
  Effect.scoped,
  Effect.catch((error) =>
    Effect.logDebug("A night's screenshot was not read", error).pipe(Effect.as(undefined)),
  ),
);

/** A night's screenshots, in the order worth seeing: the newest of each task, then the next newest. */
export const pickShots = (report: NightReport) => {
  const tasks = [
    ...report.ready,
    ...report.needsDecision.flatMap(({ task }) => (task === undefined ? [] : [task])),
    ...report.failed,
    ...(report.tested ?? []),
  ];
  const all = tasks.flatMap(({ title, proof }) =>
    (proof?.files ?? [])
      .filter((file) => file.kind === "screenshot")
      .toReversed()
      .map((file, age) => ({
        age,
        caption: oneLine(title) || "A task",
        shot: { threadId: proof!.threadId, path: file.path },
      })),
  );
  return { shots: all.toSorted((left, right) => left.age - right.age) };
};

export interface CaptionedPhoto extends Photo {
  readonly caption: string;
}

/** What a tap on `PROOF_LABEL` gets. Everything is checked again, as the button may be hours old. */
export const make = (
  world: Pick<TelegramWorld["Service"], "nightReport" | "photo" | "projects">,
  store: Pick<Effect.Success<typeof TelegramStore.makeStore>, "settings">,
) => {
  const show = Effect.fn("TelegramProof.show")(function* (runId: string) {
    const nothing = (text: string) => ({ text, photos: [], sent: false });
    const settings = yield* store.settings;
    if (settings.screenshots !== true) {
      return nothing("Screenshots are off. Turn them on in Settings in the app.");
    }
    const report = yield* world.nightReport(runId);
    const project = (yield* world.projects).find((entry) => entry.root === report?.projectPath);
    if (report === null || !settings.allowedProjectIds.some((id) => id === project?.id)) {
      return nothing("That project is no longer allowed from Telegram.");
    }
    const { shots } = pickShots(report);
    const photos: Array<CaptionedPhoto> = [];
    for (const { shot, caption } of shots) {
      if (photos.length === PHOTOS) break;
      const photo = yield* world.photo(shot);
      if (photo !== undefined) photos.push({ ...photo, caption });
    }
    if (photos.length === 0) return nothing("None of the screenshots can be sent. Open the app.");
    return {
      text: `Sending ${photos.length} of ${shots.length} screenshots.${photos.length < shots.length ? " See the rest in the app." : ""}`,
      photos,
      sent: true,
    };
  });
  return { show };
};
