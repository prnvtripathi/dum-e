import { describe, expect, it } from "vite-plus/test";

import {
  loadNewThreadWallpaper,
  removeNewThreadWallpaper,
  saveNewThreadWallpaper,
} from "./newThreadWallpaper";

async function png(width: number, height: number): Promise<File> {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d")!.fillRect(0, 0, width, height);
  return new File([await canvas.convertToBlob()], "wallpaper.png", { type: "image/png" });
}

async function storedSize() {
  const blob = await loadNewThreadWallpaper();
  if (blob === null) return null;
  const { width, height } = await createImageBitmap(blob);
  return { width, height };
}

const cleanWallpaper = () => ({ [Symbol.asyncDispose]: removeNewThreadWallpaper });

describe("new thread wallpaper", () => {
  it("downscales what it stores and clears it on remove", async () => {
    await using _wallpaper = cleanWallpaper();
    await saveNewThreadWallpaper(await png(5120, 100));
    expect(await storedSize()).toEqual({ width: 2560, height: 50 });

    await removeNewThreadWallpaper();
    expect(await storedSize()).toBeNull();
  });

  it("keeps the previous image when a file is refused or unreadable", async () => {
    await using _wallpaper = cleanWallpaper();
    await saveNewThreadWallpaper(await png(40, 20));
    const refused = [
      new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }),
      new File(["not an image"], "b.png", { type: "image/png" }),
      new File([new Uint8Array(16 * 1024 * 1024 + 1)], "c.png", { type: "image/png" }),
    ];
    for (const file of refused) {
      await expect(saveNewThreadWallpaper(file)).rejects.toThrow();
    }
    expect(await storedSize()).toEqual({ width: 40, height: 20 });
  });
});
