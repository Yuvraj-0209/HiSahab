/* The customer search, as a keyboard and a screen reader meet it. Which customer a debt lands on
 * is the one thing this control must never leave in doubt (§6.6). */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CustomerSearch } from "./CustomerSearch";

const customers = [
  { id: "1", name: "Bhullar Transport", vehicle_numbers: ["PB65AX1204"], is_active: true },
  { id: "2", name: "Bhullar Dairy", vehicle_numbers: null, is_active: true },
  { id: "3", name: "Old Mill Traders", vehicle_numbers: null, is_active: false },
];

function Host({ onPick }: { onPick: (id: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <CustomerSearch
      id="customer"
      customers={customers}
      value={value}
      onChange={(id) => {
        setValue(id);
        onPick(id);
      }}
    />
  );
}

function setUp() {
  const onPick = vi.fn();
  render(<Host onPick={onPick} />);
  return { onPick, user: userEvent.setup() };
}

describe("CustomerSearch", () => {
  it("picks by typing and tapping, then shows who was picked", async () => {
    const { onPick, user } = setUp();
    await user.type(screen.getByRole("combobox", { name: "Customer" }), "1204");
    await user.click(screen.getByRole("option", { name: /Bhullar Transport/ }));
    expect(onPick).toHaveBeenLastCalledWith("1");
    expect(screen.getByText("Bhullar Transport")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("picks with the arrow keys and Enter", async () => {
    const { onPick, user } = setUp();
    await user.type(screen.getByRole("combobox"), "bhullar{ArrowDown}{ArrowDown}{Enter}");
    expect(onPick).toHaveBeenLastCalledWith("1"); // Dairy, then Transport
  });

  it("never picks anybody on Enter alone while two customers match", async () => {
    const { onPick, user } = setUp();
    await user.type(screen.getByRole("combobox"), "bhullar{Enter}");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("does not offer a deactivated customer (§5.1), and says so in words", async () => {
    const { user } = setUp();
    await user.type(screen.getByRole("combobox"), "old mill");
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByText(/No active customer matches/)).toBeInTheDocument();
  });

  it("Change clears the choice and goes back to searching", async () => {
    const { onPick, user } = setUp();
    await user.type(screen.getByRole("combobox"), "dairy");
    await user.click(screen.getByRole("option", { name: /Bhullar Dairy/ }));
    await user.click(screen.getByRole("button", { name: "Change customer" }));
    expect(onPick).toHaveBeenLastCalledWith("");
    expect(screen.getByRole("combobox")).toHaveFocus();
  });
});
