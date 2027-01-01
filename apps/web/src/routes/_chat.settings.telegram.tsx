import { createFileRoute } from "@tanstack/react-router";
import { TelegramPanel } from "../components/settings/TelegramPanel";

export const Route = createFileRoute("/_chat/settings/telegram")({
  component: TelegramPanel,
});
