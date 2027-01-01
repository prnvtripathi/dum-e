import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";

/** Actions agents are blocked from in every permission mode. */
export const DenyListGroup = Schema.Literals([
  "force-push",
  "protected-branches",
  "destroy-infrastructure",
  "credential-files",
  "agent-rules",
]);
export type DenyListGroup = typeof DenyListGroup.Type;

const enabled = Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true)));

export const DenyListSettings = Schema.Struct({
  "force-push": enabled,
  "protected-branches": enabled,
  "destroy-infrastructure": enabled,
  "credential-files": enabled,
  "agent-rules": enabled,
});
export type DenyListSettings = typeof DenyListSettings.Type;

export const DenyListSettingsPatch = Schema.Struct({
  "force-push": Schema.optionalKey(Schema.Boolean),
  "protected-branches": Schema.optionalKey(Schema.Boolean),
  "destroy-infrastructure": Schema.optionalKey(Schema.Boolean),
  "credential-files": Schema.optionalKey(Schema.Boolean),
  "agent-rules": Schema.optionalKey(Schema.Boolean),
});

/** What an agent's adapter can enforce for one group. A switched-off group is not a status. */
export const DenyListGroupStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("blocked") }),
  Schema.Struct({ state: Schema.Literals(["partly", "not-enforced"]), reason: Schema.String }),
]);
export type DenyListGroupStatus = typeof DenyListGroupStatus.Type;

export const DenyListStatus = Schema.Struct({
  "force-push": DenyListGroupStatus,
  "protected-branches": DenyListGroupStatus,
  "destroy-infrastructure": DenyListGroupStatus,
  "credential-files": DenyListGroupStatus,
  "agent-rules": DenyListGroupStatus,
});
export type DenyListStatus = typeof DenyListStatus.Type;

/** One provider instance's row. A null status means nothing has confirmed it since the server started. */
export const DenyListProviderStatus = Schema.Struct({
  instanceId: ProviderInstanceId,
  status: Schema.NullOr(DenyListStatus),
});
export type DenyListProviderStatus = typeof DenyListProviderStatus.Type;

/** Every enabled provider instance, sent again whenever one of them changes. */
export const DenyListStatusSnapshot = Schema.Struct({
  providers: Schema.Array(DenyListProviderStatus),
});
export type DenyListStatusSnapshot = typeof DenyListStatusSnapshot.Type;
