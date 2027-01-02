/* Words for attendance and the khata (CLAUDE.md §6.13). No arithmetic on money here: every figure
 * arrives worked out. */

import { format, isNegative, isZero, type Money } from "./money";
import { addDays, businessDate } from "./time";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-12" -> "December 2026". */
export function monthName(month: string): string {
  const [year, number] = month.split("-");
  return `${MONTHS[Number(number) - 1] ?? number} ${year}`;
}

/** The month `by` months along. Months are counted, not parsed as instants. */
export function stepMonth(month: string, by: number): string {
  const [year = 0, number = 1] = month.split("-").map(Number);
  const index = year * 12 + (number - 1) + by;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

export interface Coverage {
  entered_up_to: string | null;
  days_not_entered: number;
  unmarked_days: number;
}

const days = (count: number) => `${count} day${count === 1 ? "" : "s"}`;

/** What the figures rest on. `complete` is false when a figure read now could still be wrong. */
export function coverageOf({ entered_up_to, days_not_entered, unmarked_days }: Coverage): { text: string; complete: boolean } {
  if (!entered_up_to) return { text: "No day has been entered yet.", complete: false };
  const gaps = [
    days_not_entered ? `${days(days_not_entered)} not entered yet` : "",
    unmarked_days ? `${days(unmarked_days)} not marked` : "",
  ].filter(Boolean);
  const text = `Counted up to ${businessDate(entered_up_to)}.${gaps.length ? ` ${gaps.join(", ")}.` : ""}`;
  return { text, complete: gaps.length === 0 };
}

export const MISSING: Record<string, string> = {
  no_starting_point: "no starting point yet",
  no_pay_rate: "a duty has no pay set for its date",
  starts_later: "the khata starts after this month",
};

/** The balance in words. A minus here is money taken early, not money owed. */
export function owedInWords(owed: Money | null): { label: string; value: string; kind: "owed" | "extra" | "settled" | "unknown" } {
  if (owed === null) return { label: "Owed now", value: "not known", kind: "unknown" };
  if (isZero(owed)) return { label: "Owed now", value: format(owed), kind: "settled" };
  if (isNegative(owed)) return { label: "Taken extra", value: format(owed.replace(/^-/, "")), kind: "extra" };
  return { label: "Owed now", value: format(owed), kind: "owed" };
}

/** "M", "T", "W"... for a column head. Worked out from the date's own parts (lib/time.ts). */
export function weekdayLetter(date: string): string {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return "SMTWTFS"[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? "";
}

/** The crew worth offering when a day is opened: crews alternate, so not the last one but the one
 * before it. Offered as a button and never ticked in advance (§4.7). */
export function crewToOffer<T extends { business_date: string }>(recent: readonly T[], opening: string): T | null {
  const before = recent.find((day) => day.business_date === addDays(opening, -2));
  return before ?? recent[1] ?? null;
}
