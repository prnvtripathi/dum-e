import { createFileRoute } from "@tanstack/react-router";
import { DenyListSettingsPanel } from "../components/settings/DenyListSettingsPanel";

export const Route = createFileRoute("/_chat/settings/deny-list")({
  component: DenyListSettingsPanel,
});
