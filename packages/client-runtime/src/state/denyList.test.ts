import { DEFAULT_SERVER_SETTINGS } from "@dume/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { denyListCell, denyListNotes } from "./denyList.ts";

const on = DEFAULT_SERVER_SETTINGS.denyList;
const partly = { state: "partly", reason: "Some get through." } as const;
const status = {
  "force-push": { state: "blocked" },
  "protected-branches": { state: "blocked" },
  "destroy-infrastructure": partly,
  "credential-files": partly,
  "agent-rules": { state: "not-enforced", reason: "Not this one." },
} as const;

describe("deny list table", () => {
  it("claims nothing for an unconfirmed agent or a switched-off group", () => {
    expect(denyListCell(null, "force-push", on)).toEqual({ state: "unchecked" });
    const off = { ...on, "force-push": false, "credential-files": false };
    expect(denyListCell(status, "force-push", off)).toEqual({ state: "off" });
    expect(denyListCell(null, "force-push", off)).toEqual({ state: "off" });
    expect(denyListCell(status, "protected-branches", off)).toEqual({ state: "blocked" });
    expect(denyListNotes(status, off)).toEqual([
      { reason: "Some get through.", groups: ["destroy-infrastructure"] },
      { reason: "Not this one.", groups: ["agent-rules"] },
    ]);
  });
});
