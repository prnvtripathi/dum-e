import type { AuthSessionId, ThreadId } from "@dume/contracts/baseSchemas";
import * as Context from "effect/Context";

/** Who made a decision. Only a server entry point sets it; nothing reads it from a request body. */
export type DecisionActor =
  | { readonly kind: "client" | "cli"; readonly sessionId?: AuthSessionId | undefined }
  | { readonly kind: "agent"; readonly threadId?: ThreadId | undefined; readonly name?: string }
  | { readonly kind: "rule"; readonly name: string }
  | { readonly kind: "unknown" };

export const DecisionActor = Context.Reference<DecisionActor>("dume/decisionLog/DecisionActor", {
  defaultValue: (): DecisionActor => ({ kind: "unknown" }),
});

/** A `dume` command signs in as `cli`; a person and an agent's shell cannot be told apart. */
export const sessionActor = (session: {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
}): DecisionActor => ({
  kind: session.subject === "cli" ? "cli" : "client",
  sessionId: session.sessionId,
});
