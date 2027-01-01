import { useGT } from "gt-react";
import { useRef } from "react";

import {
  NEW_THREAD_WALLPAPER_ACCEPT,
  removeNewThreadWallpaper,
  saveNewThreadWallpaper,
  useNewThreadWallpaper,
} from "../../newThreadWallpaper";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function NewThreadWallpaperRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const url = useNewThreadWallpaper();
  const input = useRef<HTMLInputElement>(null);

  const report = (description: string) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not change the wallpaper`,
        description,
      }),
    );
  };

  return (
    <SettingsRow
      {...searchableSetting("new-thread-wallpaper")}
      devicePreference
      description={gt`Show your own picture behind the new thread page. Saved on this device.`}
      control={
        <div className="flex items-center gap-2">
          {url === null ? null : (
            <img src={url} alt="" className="h-8 w-14 rounded-sm border object-cover" />
          )}
          <input
            ref={input}
            type="file"
            accept={NEW_THREAD_WALLPAPER_ACCEPT}
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Cleared so picking the same file again still counts as a change.
              event.target.value = "";
              if (!file) return;
              void saveNewThreadWallpaper(file).catch(() =>
                report(gt`Use a JPEG, PNG or WebP image up to 16 MB.`),
              );
            }}
          />
          <Button size="sm" variant="outline" onClick={() => input.current?.click()}>
            {gt`Choose image`}
          </Button>
          {url === null ? null : (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void removeNewThreadWallpaper().catch(() => report(gt`Try again.`))}
            >
              {gt`Remove`}
            </Button>
          )}
        </div>
      }
    />
  );
}
