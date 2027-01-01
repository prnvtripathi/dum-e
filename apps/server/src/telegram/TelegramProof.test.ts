import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MAX_PHOTO_BYTES, readPhoto } from "./TelegramProof.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

it.live("reads only a real image the night's own thread saved in the screenshots folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "dume-telegram-proof-" });
    const folder = path.join(home, "shots");
    yield* fs.makeDirectory(path.join(folder, "deeper"), { recursive: true });
    const name = (of: string, thread = "thread-1") => `browser-screenshot-${of}--${thread}.png`;
    const read = (file: string) => readPhoto(folder, { threadId: "Thread 1", path: file });
    const saved = Effect.fnUntraced(function* (file: string, bytes: Uint8Array = PNG) {
      yield* fs.writeFile(file, bytes);
      return yield* read(file);
    });

    const good = yield* saved(path.join(folder, name("cart")));
    assert.deepEqual(good, { bytes: PNG, type: "image/png" });

    assert.isUndefined(yield* saved(path.join(home, name("outside"))));
    assert.isUndefined(yield* read(path.join(folder, "..", "shots", "..", name("outside"))));
    assert.isUndefined(yield* saved(path.join(folder, "deeper", name("below"))));
    assert.isUndefined(yield* saved(path.join(folder, name("other", "thread-2"))));
    assert.isUndefined(yield* saved(path.join(folder, "notes--thread-1.png")));
    assert.isUndefined(
      yield* saved(path.join(folder, name("text")), new TextEncoder().encode("API_KEY=1234567")),
    );
    const large = new Uint8Array(MAX_PHOTO_BYTES + 1);
    large.set(PNG);
    assert.isUndefined(yield* saved(path.join(folder, name("large")), large));
    const link = path.join(folder, name("link"));
    yield* fs.symlink(path.join(home, name("outside")), link);
    assert.isUndefined(yield* read(link));
    assert.isUndefined(yield* read(path.join(folder, name("gone"))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
