import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
