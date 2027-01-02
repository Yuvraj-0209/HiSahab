/* Picking what sold (CLAUDE.md §6.12). */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import type { Basket } from "../lib/products";
import { ProductPicker } from "./ProductPicker";

const product = (id: string, name: string, price: string | null = "400.00") => ({ id, name, pack_size: "1 L", low_stock_level: null, is_active: true, price });

let latest: Basket = {};
function Host({ products }: { products: ReturnType<typeof product>[] }) {
  const [basket, setBasket] = useState<Basket>({});
  latest = basket;
  return <ProductPicker products={products} basket={basket} onChange={setBasket} />;
}

describe("ProductPicker", () => {
  it("counts up and down, and never below nothing", async () => {
    render(<Host products={[product("oil", "Engine oil")]} />);
    const less = screen.getByRole("button", { name: "One less Engine oil 1 L" });
    expect(less).toBeDisabled();
    await userEvent.dblClick(screen.getByRole("button", { name: "One more Engine oil 1 L" }));
    expect(screen.getByRole("textbox", { name: "Engine oil 1 L, packs" })).toHaveValue("2");
    await userEvent.dblClick(less);
    expect(less).toBeDisabled();
  });

  it("asks for a price and a reason only once something sold", async () => {
    render(<Host products={[product("oil", "Engine oil")]} />);
    expect(screen.queryByRole("button", { name: /Different price/ })).toBeNull();
    await userEvent.type(screen.getByRole("textbox", { name: "Engine oil 1 L, packs" }), "3");
    await userEvent.click(screen.getByRole("button", { name: /Different price/ }));
    await userEvent.type(screen.getByLabelText("Price each"), "380");
    await userEvent.type(screen.getByLabelText("Why"), "Old stock");
    expect(latest.oil).toEqual({ quantity: "3", repriced: true, unit_price: "380", price_reason: "Old stock" });
  });

  it("will not sell a product nobody has priced", () => {
    render(<Host products={[product("gear", "Gear oil", null)]} />);
    expect(screen.getByRole("button", { name: "One more Gear oil 1 L" })).toBeDisabled();
    expect(screen.getByText(/No price for this day/)).toBeInTheDocument();
  });

  it("keeps a long shelf short, and what is picked in sight", async () => {
    render(<Host products={Array.from({ length: 12 }, (_, n) => product(`p${n}`, `Oil ${String(n)}`))} />);
    expect(screen.queryByText("Oil 11 1 L")).toBeNull();
    await userEvent.type(screen.getByLabelText("Find a product"), "oil 11");
    await userEvent.click(screen.getByRole("button", { name: "One more Oil 11 1 L" }));
    await userEvent.clear(screen.getByLabelText("Find a product"));
    expect(screen.getByText("Oil 11 1 L")).toBeInTheDocument();
  });
});
