/* Shop products as typed: whole packs, sometimes at a different price (CLAUDE.md §6.12).
 *
 * Counting packs in the browser is fine. What they come to is not: a price times a count is money
 * arithmetic, so the server is asked for every total (§14).
 */

import type { Schemas } from "../api/types";
import { compareMoney, format } from "./money";

type Sale = Schemas["NonFuelSaleResponse"];

export interface Picked {
  quantity: string;
  /** Sold for something other than the normal price. */
  repriced: boolean;
  unit_price: string;
  price_reason: string;
}

/** What is being sold, by product id. */
export type Basket = Record<string, Picked>;

export const NOTHING_PICKED: Picked = { quantity: "", repriced: false, unit_price: "", price_reason: "" };

/** "Engine oil 1 L" */
export function productLabel(product: { name: string; pack_size: string }): string {
  return `${product.name} ${product.pack_size}`;
}

/** A typed count, or null when it is not one. Blank is null and never zero (§6.8). */
export function packs(text: string): number | null {
  return /^\d{1,6}$/.test(text.trim()) ? Number(text.trim()) : null;
}

/** The request's lines: only what sold, and never an amount (§3 rule 7). */
export function linesOf(basket: Basket): Schemas["ProductLineIn"][] {
  return Object.entries(basket).flatMap(([product_id, picked]) => {
    const quantity = packs(picked.quantity);
    if (!quantity) return [];
    return [{ product_id, quantity, ...(picked.repriced ? { unit_price: picked.unit_price.trim(), price_reason: picked.price_reason.trim() } : {}) }];
  });
}

/** The first line that is not ready to send, in words. */
export function basketProblem(basket: Basket): { product_id: string; message: string } | null {
  for (const [product_id, picked] of Object.entries(basket)) {
    if (!picked.quantity.trim()) continue;
    const quantity = packs(picked.quantity);
    if (quantity === null) return { product_id, message: "Whole packs only." };
    if (!quantity || !picked.repriced) continue;
    if (!picked.unit_price.trim()) return { product_id, message: "Type the price it sold for." };
    if (picked.price_reason.trim().length < 3) return { product_id, message: "Say why the price was different: at least 3 characters." };
  }
  return null;
}

/** "Engine oil 1 L", or the note on a row that is not a product. */
export function saleName(sale: Sale): string {
  if (sale.product_id && sale.product_name) return `${sale.product_name} ${sale.pack_size ?? ""}`.trim();
  return sale.description ?? "Other sale";
}

/** "4 × ₹400.00". */
export function salePricing(sale: Sale): string | null {
  if (sale.quantity == null || sale.unit_price == null) return null;
  return `${sale.quantity} × ${format(sale.unit_price)}`;
}

export function pricedDifferently(sale: Sale): boolean {
  return sale.unit_price != null && sale.list_price != null && compareMoney(sale.unit_price, sale.list_price) !== 0;
}
