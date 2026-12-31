/* Finding an udhaar customer by whatever the paper slip says.
 *
 * Every word typed must appear in the name, in any order; or the whole text, ignoring spaces and
 * dashes, must appear in one of their number plates -- people read out the last four digits.
 * Nothing fuzzy: a near miss shown as a match is how a debt lands on the wrong person.
 */

import type { Schemas } from "../api/types";

type Customer = Schemas["CreditCustomerListItem"];

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);
const compact = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function findCustomers(customers: readonly Customer[], query: string): Customer[] {
  const byName = [...customers].sort((a, b) => a.name.localeCompare(b.name));
  if (!query.trim()) return byName;

  const typed = words(query);
  const plate = compact(query);
  const rank = (customer: Customer): number | null => {
    const name = customer.name.toLowerCase();
    if (typed.every((word) => name.includes(word))) return name.startsWith(typed.join(" ")) ? 0 : 1;
    if (plate && customer.vehicle_numbers?.some((number) => compact(number).includes(plate))) return 2;
    return null;
  };

  return byName
    .map((customer) => ({ customer, rank: rank(customer) }))
    .filter((entry): entry is { customer: Customer; rank: number } => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank) // stable, so each rank stays alphabetical
    .map((entry) => entry.customer);
}
