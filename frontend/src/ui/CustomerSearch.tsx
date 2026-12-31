/* Choosing an udhaar customer by typing, for a pump with too many to scroll a picker through.
 *
 * The list is part of the page, not a popover: a sheet scrolls and clips, and a floating list on
 * a phone ends up under the keyboard. It stays until somebody is chosen, so there is no blur
 * timing to race a tap.
 *
 * Enter alone picks only when exactly one customer matches. With two Bhullars on screen, a
 * default would put a debt on whichever sorts first (§6.6).
 *
 * Only active customers are offered: a deactivated one refuses new udhaar (§5.1).
 */

import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { Schemas } from "../api/types";
import { findCustomers } from "../lib/customers";
import { CONTROL } from "./form";
import { Button } from "./primitives";

type Customer = Schemas["CreditCustomerListItem"];

export interface CustomerSearchProps {
  id: string;
  customers: readonly Customer[];
  /** The chosen customer's id, or "" for nobody yet. */
  value: string;
  onChange: (id: string) => void;
  error?: string | undefined;
  /** Start with the cursor in the box: the next entry in a run. */
  autoFocus?: boolean;
}

export function CustomerSearch({ id, customers, value, onChange, error, autoFocus = false }: CustomerSearchProps) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(-1);
  const wantsFocus = useRef(autoFocus);

  const chosen = customers.find((customer) => customer.id === value);
  const matches = findCustomers(customers.filter((customer) => customer.is_active), query);

  useEffect(() => {
    if (!wantsFocus.current || !input.current) return;
    wantsFocus.current = false;
    input.current.focus();
  });

  function pick(customer: Customer) {
    setQuery("");
    setAt(-1);
    setOpen(false);
    onChange(customer.id);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!matches.length) return;
      setOpen(true);
      const next = event.key === "ArrowDown" ? Math.min(at + 1, matches.length - 1) : Math.max(at - 1, 0);
      setAt(next);
      document.getElementById(`${id}-option-${next}`)?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = matches[at] ?? (query.trim() && matches.length === 1 ? matches[0] : undefined);
      if (target) pick(target);
    }
  }

  if (chosen) {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-footnote font-medium text-ink-muted">Customer</span>
        <div className="flex min-h-12 items-center justify-between gap-3 rounded-[var(--radius-control)] border border-accent bg-accent-tint py-1.5 pr-1.5 pl-3.5">
          <span className="min-w-0">
            <span className="block text-body font-medium text-ink">{chosen.name}</span>
            {chosen.vehicle_numbers?.length ? (
              <span className="block text-footnote text-ink-muted">{chosen.vehicle_numbers.join(", ")}</span>
            ) : null}
          </span>
          <Button
            size="sm"
            aria-label="Change customer"
            onClick={() => {
              wantsFocus.current = true;
              onChange("");
            }}
          >
            Change
          </Button>
        </div>
        {error ? (
          <p role="alert" className="text-footnote leading-snug text-short">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-footnote font-medium text-ink-muted">
        Customer
      </label>
      <input
        ref={input}
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open && matches.length > 0}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={at >= 0 ? `${id}-option-${at}` : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className={CONTROL}
        value={query}
        placeholder="Name or vehicle number"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setQuery(event.target.value);
          setAt(-1);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
      />
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-footnote leading-snug text-short">
          {error}
        </p>
      ) : null}
      {open && matches.length ? (
        <div
          id={`${id}-list`}
          role="listbox"
          aria-label="Customers"
          className="max-h-60 overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-hairline bg-surface"
        >
          {matches.map((customer, index) => (
            // A button, so the sheet's drag never starts on a row (Sheet.tsx, canStart).
            <button
              key={customer.id}
              id={`${id}-option-${index}`}
              type="button"
              role="option"
              aria-selected={index === at}
              tabIndex={-1}
              onClick={() => pick(customer)}
              className={`flex min-h-11 w-full items-center justify-between gap-3 border-b border-hairline px-3.5 py-2 text-left last:border-b-0 ${
                index === at ? "bg-accent-tint" : ""
              }`}
            >
              <span className="text-body text-ink">{customer.name}</span>
              <span className="shrink-0 text-right text-footnote text-ink-muted">{customer.vehicle_numbers?.join(", ")}</span>
            </button>
          ))}
        </div>
      ) : null}
      {open && !matches.length ? (
        <p role="status" className="text-footnote text-ink-muted">
          No active customer matches. An admin can add one under Admin, Customers.
        </p>
      ) : null}
    </div>
  );
}
