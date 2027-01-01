import { createFileRoute } from "@tanstack/react-router";
import { DecisionLogPanel } from "../components/settings/DecisionLogPanel";

export const Route = createFileRoute("/_chat/settings/decision-log")({
  component: DecisionLogPanel,
});
