import { useGT } from "gt-react";

import { getFormattingLocale } from "../i18n/runtime";

const format = (usd: number) =>
  new Intl.NumberFormat(getFormattingLocale(), { style: "currency", currency: "USD" }).format(usd);

/** The words for a price at public API rates: "about", "at least" or unknown. Never a made-up $0. */
export function useApiPriceText() {
  const gt = useGT();
  return (usd: number | null, atLeast: boolean) => {
    // A lower bound rounds down; no price that is above zero reads as zero.
    const shown = usd !== null && atLeast ? Math.floor(usd * 100) / 100 : usd;
    if (shown === null || (atLeast && shown === 0)) return gt`Price unknown`;
    if (shown > 0 && shown < 0.01) return gt`under ${{ price: format(0.01) }}`;
    return atLeast
      ? gt`at least ${{ price: format(shown) }}`
      : gt`about ${{ price: format(shown) }}`;
  };
}
