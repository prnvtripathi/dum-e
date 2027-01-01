// The globals Dum-E gives a workflow file, for the type check only. Nothing imports this.
declare const Dume: typeof import("../../apps/server/src/workflows/api.ts");
declare const Effect: typeof import("../../apps/server/src/workflows/api.ts").Effect;
declare namespace Effect {
  type Effect<
    A,
    E = never,
    R = never,
  > = import("../../apps/server/src/workflows/api.ts").Effect.Effect<A, E, R>;
}
declare const Schema: typeof import("../../apps/server/src/workflows/api.ts").Schema;
declare namespace Schema {
  type Codec<T, E = T> = import("../../apps/server/src/workflows/api.ts").Schema.Codec<T, E>;
}
declare const Option: typeof import("../../apps/server/src/workflows/api.ts").Option;
