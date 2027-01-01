import type { PlanId } from "@dume/contracts/baseSchemas";
import { proposedPlanTitle } from "@dume/shared/proposedPlanText";

export const PLAN_IMPLEMENTATION_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:\n";

/** The message Implement sends: a normal one, so the plan reaches any agent. */
export function buildPlanImplementationPrompt(planMarkdown: string): string {
  return `${PLAN_IMPLEMENTATION_PROMPT_PREFIX}${planMarkdown.trim()}`;
}

export function buildPlanImplementationThreadTitle(planMarkdown: string): string {
  const title = proposedPlanTitle(planMarkdown);
  return title ? `Implement ${title}` : "Implement plan";
}

interface PlanLike {
  readonly id: PlanId;
  readonly kind: string;
  readonly status: string;
}

/** The newest proposed plan. One still being written does not replace the one before it. */
export function latestProposedPlan<Plan extends PlanLike>(plans: ReadonlyArray<Plan>): Plan | null {
  return plans.findLast((plan) => plan.kind === "proposed_plan" && plan.status !== "draft") ?? null;
}

/** What a plan card offers: only the newest plan can be built, and only once. */
export function resolvePlanCardState(input: {
  readonly planId: PlanId;
  readonly status: string;
  readonly latestPlanId: PlanId | null;
}): "implement" | "implemented" | "replaced" | null {
  if (input.status === "completed") return "implemented";
  if (input.status === "superseded") return "replaced";
  if (input.status !== "active" || input.latestPlanId === null) return null;
  return input.planId === input.latestPlanId ? "implement" : "replaced";
}

export type PlanImplementBlock = "permission" | "disconnected" | "working" | "provider";

/** Why Implement must wait, or null. The server refuses a busy thread and a spent plan as well. */
export function findPlanImplementBlock(input: {
  readonly canOperate: boolean;
  readonly connected: boolean;
  readonly working: boolean;
  /** The planning thread's runs, for a message still queued behind an idle one. */
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly providerAvailable: boolean;
}): PlanImplementBlock | null {
  if (!input.canOperate) return "permission";
  if (!input.connected) return "disconnected";
  if (input.working || input.runs.some((run) => run.status === "queued")) return "working";
  return input.providerAvailable ? null : "provider";
}
