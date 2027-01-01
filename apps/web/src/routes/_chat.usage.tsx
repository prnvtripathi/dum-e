import { createFileRoute } from "@tanstack/react-router";

import { UsagePage } from "../components/usage/UsagePage";

export const Route = createFileRoute("/_chat/usage")({
  // `price` opens Model prices on that model, for links from a price that is missing.
  validateSearch: (search): { price?: string } =>
    typeof search.price === "string" ? { price: search.price } : {},
  component: UsagePage,
});
