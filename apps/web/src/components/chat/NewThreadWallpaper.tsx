import { useNewThreadWallpaper } from "~/newThreadWallpaper";

export function NewThreadWallpaper() {
  const url = useNewThreadWallpaper();
  if (url === null) return null;
  return (
    <div
      aria-hidden
      data-new-thread-wallpaper=""
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      <img src={url} alt="" draggable={false} className="size-full object-cover" />
      {/* Keeps the heading readable over any picture. */}
      <div className="absolute inset-0 bg-background/50" />
    </div>
  );
}
