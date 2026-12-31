/* Finding an udhaar customer by whatever the slip says: a name, part of one, or the last digits
 * of a number plate. */

import { describe, expect, it } from "vitest";
import { findCustomers } from "./customers";

const customer = (name: string, vehicle_numbers: string[] | null = null) => ({ id: name, name, vehicle_numbers, is_active: true });
const all = [
  customer("Sandhu Dairy", ["PB10CD5678"]),
  customer("Bhullar Transport", ["PB65AX1204", "PB 65 AX 9911"]),
  customer("Amar Singh Bhullar"),
  customer("Old Mill Traders"),
];
const names = (query: string) => findCustomers(all, query).map((match) => match.name);

describe("findCustomers", () => {
  it("lists everybody by name when nothing is typed", () => {
    expect(names("  ")).toEqual(["Amar Singh Bhullar", "Bhullar Transport", "Old Mill Traders", "Sandhu Dairy"]);
  });

  it("puts a name that starts with the text before one that contains it", () => {
    expect(names("bhul")).toEqual(["Bhullar Transport", "Amar Singh Bhullar"]);
  });

  it("matches every word, in any order", () => {
    expect(names("bhullar amar")).toEqual(["Amar Singh Bhullar"]);
  });

  it("finds a customer by the end of a number plate, however it is spaced", () => {
    expect(names("1204")).toEqual(["Bhullar Transport"]);
    expect(names("pb65 ax-9911")).toEqual(["Bhullar Transport"]);
  });

  it("finds nobody rather than somebody close", () => {
    expect(names("zzz")).toEqual([]);
    expect(names("-")).toEqual([]);
  });
});
