/* What sold, by the pack: the list on the oil screen and on an udhaar slip (CLAUDE.md §6.12).
 *
 * It shows the price of one and never what a row comes to. That is a multiplication of money, and
 * the total under the list is the server's (§14).
 *
 * A different price needs a reason, on the row it belongs to. Without a way to say "sold for less",
 * people type a wrong count until the money matches, and then the shelf is wrong as well.
 */

import { useId, useState } from "react";
import type { Schemas } from "../api/types";
import { format } from "../lib/money";
import { type Basket, NOTHING_PICKED, packs, type Picked, productLabel } from "../lib/products";
import { CONTROL } from "./form";
import { Stepper } from "./Stepper";

type Product = Schemas["ProductResponse"];

/** More than this and the list becomes a scroll; the server sends what sells first. */
const SHORT = 8;

export interface ProductPickerProps {
  products: readonly Product[];
  basket: Basket;
  onChange: (basket: Basket) => void;
  /** The line the form refused, from `basketProblem`. */
  problem?: { product_id: string; message: string } | null;
}

export function ProductPicker({ products, basket, onChange, problem = null }: ProductPickerProps) {
  const [find, setFind] = useState("");
  const id = useId();
  const long = products.length > SHORT;
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = products.filter((product, index) => {
    if (basket[product.id]?.quantity) return true; // picked stays in sight, whatever is typed
    if (words.length) return words.every((word) => productLabel(product).toLowerCase().includes(word));
    return index < SHORT;
  });

  return (
    <div className="flex flex-col">
      {long ? (
        <div className="mb-2 flex flex-col gap-1.5">
          <label htmlFor={id} className="text-footnote font-medium text-ink-muted">
            Find a product
          </label>
          <input id={id} className={CONTROL} value={find} autoComplete="off" onChange={(event) => setFind(event.target.value)} />
        </div>
      ) : null}
      {shown.map((product) => (
        <Row
          key={product.id}
          product={product}
          picked={basket[product.id] ?? NOTHING_PICKED}
          error={problem?.product_id === product.id ? problem.message : null}
          onChange={(picked) => onChange({ ...basket, [product.id]: picked })}
        />
      ))}
      {shown.length ? null : <p className="py-3 text-callout text-ink-muted">No product matches.</p>}
      {long && !words.length ? <p className="pt-2 text-footnote text-ink-muted">What sold lately comes first. Type a name for the rest.</p> : null}
    </div>
  );
}

function Row({ product, picked, error, onChange }: { product: Product; picked: Picked; error: string | null; onChange: (picked: Picked) => void }) {
  const id = useId();
  const label = productLabel(product);
  const sold = Boolean(packs(picked.quantity));
  const errorId = `${id}-error`;
  return (
    <div className="border-b border-hairline py-3 last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-body text-ink">{label}</p>
          <p className="text-footnote text-ink-muted">{product.price === null ? "No price for this day. An admin sets it." : `${format(product.price)} each`}</p>
        </div>
        <Stepper label={label} value={picked.quantity} disabled={product.price === null} invalid={error !== null} onChange={(quantity) => onChange({ ...picked, quantity })} />
      </div>
      {sold ? (
        <button
          type="button"
          aria-expanded={picked.repriced}
          className="pressable -mb-2 min-h-11 text-footnote font-medium text-accent"
          onClick={() => onChange({ ...picked, repriced: !picked.repriced })}
        >
          {picked.repriced ? "Back to the normal price" : "Different price"}
          <span className="sr-only-text"> for {label}</span>
        </button>
      ) : null}
      {sold && picked.repriced ? (
        <div className="mt-2 grid grid-cols-[7rem_minmax(0,1fr)] gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-price`} className="text-footnote font-medium text-ink-muted">
              Price each
            </label>
            <input
              id={`${id}-price`}
              className={`${CONTROL} tabular`}
              inputMode="decimal"
              value={picked.unit_price}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => onChange({ ...picked, unit_price: event.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-why`} className="text-footnote font-medium text-ink-muted">
              Why
            </label>
            <input
              id={`${id}-why`}
              className={CONTROL}
              value={picked.price_reason}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => onChange({ ...picked, price_reason: event.target.value })}
            />
          </div>
        </div>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="mt-1.5 text-footnote leading-snug text-short">
          {error}
        </p>
      ) : null}
    </div>
  );
}
