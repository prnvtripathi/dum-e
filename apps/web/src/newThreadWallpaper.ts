import { useSyncExternalStore } from "react";

const DATABASE_NAME = "dume:new-thread-wallpaper";
const STORE_NAME = "images";
const KEY = "wallpaper";
const ACCEPTED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_EDGE = 2560;

export const NEW_THREAD_WALLPAPER_ACCEPT = ACCEPTED_TYPES.join(",");

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A>,
): Promise<A> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => request.result.createObjectStore(STORE_NAME));
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  try {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = use(transaction.objectStore(STORE_NAME));
    await new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
    return request.result;
  } finally {
    db.close();
  }
}

export async function loadNewThreadWallpaper(): Promise<Blob | null> {
  const stored: unknown = await withStore("readonly", (store) => store.get(KEY));
  return stored instanceof Blob ? stored : null;
}

/** One still frame at screen size, so a huge or animated file costs nothing to keep on screen. */
async function downscale(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
  } finally {
    bitmap.close();
  }
}

// The object URL of the stored image, read once on first use.
let url: string | null = null;
let generation = 0;
let channel: BroadcastChannel | undefined;
const listeners = new Set<() => void>();

async function refresh() {
  const current = ++generation;
  const blob = await loadNewThreadWallpaper().catch(() => null);
  // A later change owns the URL.
  if (current !== generation) return;
  if (url !== null) URL.revokeObjectURL(url);
  url = blob === null ? null : URL.createObjectURL(blob);
  for (const listener of listeners) listener();
}

function watch() {
  if (channel !== undefined) return;
  channel = new BroadcastChannel(DATABASE_NAME);
  channel.addEventListener("message", () => void refresh());
  void refresh();
}

function subscribe(listener: () => void) {
  watch();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function changed() {
  watch();
  // Other windows of this app.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel takes no origin.
  channel!.postMessage(null);
  await refresh();
}

export async function saveNewThreadWallpaper(file: File): Promise<void> {
  if (!ACCEPTED_TYPES.includes(file.type) || file.size > MAX_FILE_BYTES) {
    throw new Error("Unsupported wallpaper file.");
  }
  const image = await downscale(file);
  await withStore("readwrite", (store) => store.put(image, KEY));
  await changed();
}

export async function removeNewThreadWallpaper(): Promise<void> {
  await withStore("readwrite", (store) => store.delete(KEY));
  await changed();
}

export function useNewThreadWallpaper(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => url,
    () => null,
  );
}
