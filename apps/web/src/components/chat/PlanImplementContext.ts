import type { PlanId } from "@dume/contracts/baseSchemas";
import { createContext } from "react";

/** What the thread's plan cards need. Null actions: this view cannot implement a plan. */
export interface PlanImplementValue {
  readonly latestPlanId: PlanId | null;
  readonly actions: {
    /** The composer's agent and model, which build the plan. */
    readonly modelName: string;
    readonly blockedReason: string | null;
    readonly busy: boolean;
    readonly implement: () => void;
    readonly implementInNewThread: () => void;
  } | null;
}

export const PlanImplementContext = createContext<PlanImplementValue | null>(null);
