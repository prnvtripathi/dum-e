import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });

  it("moves the Plan first chip into the overflow menu before the permissions", () => {
    const both = { ...base, matchesDefault: false, showPlanBlock: true };

    expect(
      resolveComposerControlsOwnership({ ...both, measuredHiddenBlockCount: 1 }),
    ).toMatchObject({
      hiddenBlockIds: ["plan"],
      overflowShowsPlan: true,
      overflowShowsPermissions: false,
    });
    expect(
      resolveComposerControlsOwnership({ ...both, measuredHiddenBlockCount: 2 }),
    ).toMatchObject({
      hiddenBlockIds: ["mode", "plan"],
      overflowShowsPlan: true,
      overflowShowsPermissions: true,
    });
  });
});
