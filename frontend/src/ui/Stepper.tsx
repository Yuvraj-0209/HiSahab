/* A count of sealed packs: a minus, a plus, and a box to type in when it is twelve (§6.12).
 *
 * The box starts blank rather than at 0, because blank and zero are different answers (§6.8).
 */

import { MinusIcon, PlusIcon } from "@phosphor-icons/react";
import { packs } from "../lib/products";
import { CONTROL } from "./form";

export interface StepperProps {
  /** The product, for a screen reader: three identical buttons per row otherwise. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
}

const STEP = "pressable grid size-11 shrink-0 place-items-center rounded-[var(--radius-control)] border border-hairline-strong bg-surface text-ink disabled:cursor-not-allowed disabled:opacity-45";

export function Stepper({ label, value, onChange, disabled = false, invalid = false }: StepperProps) {
  const count = packs(value) ?? 0;
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <button type="button" className={STEP} disabled={disabled || count === 0} aria-label={`One less ${label}`} onClick={() => onChange(count > 1 ? String(count - 1) : "")}>
        <MinusIcon size={16} weight="bold" aria-hidden />
      </button>
      <input
        aria-label={`${label}, packs`}
        aria-invalid={invalid ? true : undefined}
        className={`${CONTROL} tabular !h-11 !w-14 !px-1 text-center`}
        inputMode="numeric"
        autoComplete="off"
        placeholder="0"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
      <button type="button" className={STEP} disabled={disabled} aria-label={`One more ${label}`} onClick={() => onChange(String(count + 1))}>
        <PlusIcon size={16} weight="bold" aria-hidden />
      </button>
    </div>
  );
}
