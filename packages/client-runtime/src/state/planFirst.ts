import type { ProviderInteractionMode } from "@dume/contracts/providerPolicy";
import type { ServerProvider } from "@dume/contracts/server";

/**
 * The mode every sender uses. A started thread holds its own, so a switch made by another client
 * or an agent shows at once; a draft's leftover choice must not override it.
 */
export function resolveInteractionMode(input: {
  /** Undefined or null before the thread has started. */
  readonly serverThread: { readonly interactionMode: ProviderInteractionMode } | null | undefined;
  /** The started thread's switch while it is still saving. */
  readonly savingMode: ProviderInteractionMode | null;
  /** What the draft holds; only read before the thread has started. */
  readonly draftMode: ProviderInteractionMode | null | undefined;
}): ProviderInteractionMode {
  if (input.serverThread) return input.savingMode ?? input.serverThread.interactionMode;
  return input.draftMode ?? "default";
}

/**
 * The first agent that would get a turn without being able to plan first while the switch is on.
 * Sending waits for it: an agent without `planFirst` would run a normal turn, or only be asked.
 * Returns null when nothing is in the way.
 */
export function findPlanFirstBlocker<Provider extends Pick<ServerProvider, "planFirst">>(
  mode: ProviderInteractionMode,
  providers: ReadonlyArray<Provider | null | undefined>,
): { readonly provider: Provider | undefined } | null {
  if (mode !== "plan") return null;
  const index = providers.findIndex((provider) => !provider?.planFirst);
  return index === -1 ? null : { provider: providers[index] ?? undefined };
}
