import { describe, expect, it } from "vitest";
import { basketProblem, linesOf, packs, type Basket } from "./products";

const pick = (over = {}) => ({ quantity: "1", repriced: false, unit_price: "", price_reason: "", ...over });

describe("packs", () => {
  it("is a whole number, or nothing at all", () => {
    expect(packs("4")).toBe(4);
    expect(packs(" 12 ")).toBe(12);
    // Zero is an answer; blank is not one (§6.8).
    expect(packs("0")).toBe(0);
    for (const text of ["", "1.5", "-2", "4x"]) expect(packs(text)).toBeNull();
  });
});

describe("linesOf", () => {
  it("sends only what sold, and never an amount", () => {
    const basket: Basket = { oil: pick({ quantity: "4" }), coolant: pick({ quantity: "0" }), gear: pick({ quantity: "" }) };
    expect(linesOf(basket)).toEqual([{ product_id: "oil", quantity: 4 }]);
  });

  it("sends a different price with its reason, and drops both when it is put back", () => {
    const priced = pick({ repriced: true, unit_price: "380.00", price_reason: " regular customer " });
    expect(linesOf({ oil: priced })).toEqual([{ product_id: "oil", quantity: 1, unit_price: "380.00", price_reason: "regular customer" }]);
    expect(linesOf({ oil: { ...priced, repriced: false } })).toEqual([{ product_id: "oil", quantity: 1 }]);
  });
});

describe("basketProblem", () => {
  it("names the product that is not ready", () => {
    expect(basketProblem({ oil: pick({ quantity: "1.5" }) })).toEqual({ product_id: "oil", message: "Whole packs only." });
    expect(basketProblem({ oil: pick({ repriced: true }) })?.message).toBe("Type the price it sold for.");
    expect(basketProblem({ oil: pick({ repriced: true, unit_price: "380" }) })?.message).toBe("Say why the price was different: at least 3 characters.");
    expect(basketProblem({ oil: pick({ quantity: "", repriced: true }) })).toBeNull();
    expect(basketProblem({ oil: pick() })).toBeNull();
  });
});
