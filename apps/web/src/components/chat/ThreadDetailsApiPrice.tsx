import { useAtomValue } from "@effect/atom-react";
import { AuthDiagnosticsReadScope } from "@dume/contracts/auth";
import type { EnvironmentId, ThreadId } from "@dume/contracts/baseSchemas";
import type { TurnCost, TurnCostReason } from "@dume/contracts/usage";
import { formatModelSlugName } from "@dume/shared/model";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { getFormattingLocale } from "../../i18n/runtime";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { threadCostEnvironment } from "../../state/threadCost";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { openUsageLimits } from "./ThreadDetailsUsage";

/** The thread's price at public API rates. Mounted only while its card is on screen. */
export function ThreadDetailsApiPrice(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useEnvironmentScope(props.environmentId, AuthDiagnosticsReadScope);
  // An older server does not serve the call, so there is no row.
  const supported = allowed && config?.environment.capabilities.turnCost === true;
  const query = useEnvironmentQuery(
    supported
      ? threadCostEnvironment.thread({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );
  if (!supported) return null;
  return <ApiPriceRow cost={query.data ?? null} failed={query.error !== null} />;
}

const priceFormat = (usd: number) =>
  new Intl.NumberFormat(getFormattingLocale(), { style: "currency", currency: "USD" }).format(usd);

function ApiPriceRow({
  cost,
  failed,
}: {
  readonly cost: TurnCost | null;
  readonly failed: boolean;
}) {
  const gt = useGT();
  // A thread with no turn yet has no price to show, not even an unknown one.
  if (cost === null ? !failed : cost.models.length === 0 && cost.reasons.length === 0) return null;

  // A lower bound rounds down; no price that is above zero reads as zero.
  const amount = (usd: number | null, atLeast: boolean) => {
    const shown = usd !== null && atLeast ? Math.floor(usd * 100) / 100 : usd;
    if (shown === null || (atLeast && shown === 0)) return gt`Price unknown`;
    if (shown > 0 && shown < 0.01) return gt`under ${{ price: priceFormat(0.01) }}`;
    return atLeast
      ? gt`at least ${{ price: priceFormat(shown) }}`
      : gt`about ${{ price: priceFormat(shown) }}`;
  };
  const value = cost === null ? gt`Couldn't read` : amount(cost.usd, cost.atLeast);
  const label = gt`API price`;

  return (
    <ThreadDetailsSection
      headingId="thread-details-api-price-heading"
      title={label}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <Popover>
        <PopoverTrigger
          openOnHover
          render={
            <button
              type="button"
              className="flex h-6 w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-2.5 text-xs outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
            />
          }
        >
          <span className="truncate text-muted-foreground">{label}</span>
          <span className="font-medium whitespace-nowrap text-foreground/80 tabular-nums">
            {value}
          </span>
        </PopoverTrigger>
        <PopoverPopup side="left" sideOffset={16} className="w-72 max-w-[calc(100vw-2rem)]">
          {cost === null ? (
            <p className="text-xs text-muted-foreground">
              <T>The price of this thread couldn't be read. Open thread details again to retry.</T>
            </p>
          ) : (
            <ApiPriceDetails cost={cost} amount={amount} />
          )}
        </PopoverPopup>
      </Popover>
    </ThreadDetailsSection>
  );
}

function ApiPriceDetails({
  cost,
  amount,
}: {
  readonly cost: TurnCost;
  readonly amount: (usd: number | null, atLeast: boolean) => string;
}) {
  const gt = useGT();
  const locale = getFormattingLocale();
  const tokens = (count: number) => formatContextWindowTokens(count, locale);
  const modelName = (model: string | null) =>
    model === null ? gt`Unknown model` : formatModelSlugName(model);
  const unpriced = cost.models.flatMap((model) =>
    model.usd === null && model.model !== null ? [model.model] : [],
  );
  const why: Record<TurnCostReason, string> = {
    missingUsage: gt`Some turns reported no token counts, or only some.`,
    stillRunning: gt`A running turn is not fully counted yet.`,
    subagents: gt`Subagent and compaction use inside a turn is not priced.`,
    unpriced: gt`No price for ${{ models: unpriced.join(", ") }}.`,
    noModel: gt`Turns with no model name are not priced.`,
    noPrices: gt`There is no price list yet.`,
    longPrompt: gt`A model here charges more for very long prompts.`,
  };
  const linkClass = "font-medium text-foreground underline underline-offset-2";

  return (
    <div className="flex flex-col gap-2 text-xs">
      {cost.models.length > 0 ? (
        <ul className="flex flex-col gap-1.5">
          {cost.models.map((model) => (
            <li key={model.model ?? ""} className="flex items-start justify-between gap-3">
              <span className="min-w-0">
                <span className="block font-medium break-words">{modelName(model.model)}</span>
                <span className="text-muted-foreground tabular-nums">
                  {gt`${{ input: tokens(model.inputTokens) }} in (${{ cached: tokens(model.cachedInputTokens) }} cached), ${{ output: tokens(model.outputTokens) }} out`}
                </span>
              </span>
              <span className="whitespace-nowrap tabular-nums">{amount(model.usd, false)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {cost.reasons.length > 0 ? (
        <ul className="flex flex-col gap-1 text-muted-foreground">
          {cost.reasons.map((reason) => (
            <li key={reason}>{why[reason]}</li>
          ))}
        </ul>
      ) : null}
      {cost.reasons.includes("unpriced") && unpriced[0] !== undefined ? (
        <Link to="/usage" search={{ price: unpriced[0] }} className={linkClass}>
          <T>Model prices</T>
        </Link>
      ) : null}
      <p className="text-muted-foreground">
        <T>At public API prices. On a subscription you do not pay this.</T>{" "}
        <Link to="/usage" onClick={openUsageLimits} className={linkClass}>
          <T>See Usage for your limits</T>
        </Link>
      </p>
      <p className="text-muted-foreground">
        <T>At today's prices. Fast speed and one-hour cache writes can make it higher.</T>
        {cost.pricesOld && cost.pricesFrom !== null ? (
          <>
            {" "}
            {gt`Prices from ${{
              date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" }).format(
                new Date(cost.pricesFrom),
              ),
            }}.`}
          </>
        ) : null}
      </p>
    </div>
  );
}
