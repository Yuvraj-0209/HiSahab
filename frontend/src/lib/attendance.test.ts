import { describe, expect, it } from "vitest";
import { coverageOf, crewToOffer, monthName, owedInWords, stepMonth, weekdayLetter } from "./attendance";

describe("months", () => {
  it("steps across a year in both directions", () => {
    expect(stepMonth("2026-12", 1)).toBe("2027-01");
    expect(stepMonth("2027-01", -1)).toBe("2026-12");
    expect(monthName("2026-12")).toBe("December 2026");
  });
  it("names the weekday of a date, not of an instant", () => {
    expect(weekdayLetter("2026-12-01")).toBe("T"); // a Tuesday
  });
});

describe("coverageOf", () => {
  it("says how far the count goes, and what is missing", () => {
    expect(coverageOf({ entered_up_to: "2026-12-24", days_not_entered: 7, unmarked_days: 1 })).toEqual({
      text: "Counted up to 24 Dec 2026. 7 days not entered yet, 1 day not marked.",
      complete: false,
    });
  });
  it("is complete only when nothing is missing", () => {
    expect(coverageOf({ entered_up_to: "2026-12-31", days_not_entered: 0, unmarked_days: 0 }).complete).toBe(true);
    expect(coverageOf({ entered_up_to: null, days_not_entered: 0, unmarked_days: 0 }).complete).toBe(false);
  });
});

describe("owedInWords", () => {
  it("never shows an unknown as zero (§6.8)", () => {
    expect(owedInWords(null)).toMatchObject({ value: "not known", kind: "unknown" });
    expect(owedInWords("0.00")).toMatchObject({ value: "₹0.00", kind: "settled" });
  });
  it("turns a minus into words", () => {
    expect(owedInWords("-2000.00")).toEqual({ label: "Taken extra", value: "₹2,000.00", kind: "extra" });
    expect(owedInWords("14933.00").label).toBe("Owed now");
  });
});

describe("crewToOffer", () => {
  const day = (business_date: string) => ({ business_date });
  it("offers the crew from two days back", () => {
    expect(crewToOffer([day("2026-12-23"), day("2026-12-22")], "2026-12-24")).toEqual(day("2026-12-22"));
  });
  it("finds that day even when the one between was never marked", () => {
    expect(crewToOffer([day("2026-12-22"), day("2026-12-21")], "2026-12-24")).toEqual(day("2026-12-22"));
  });
  it("offers nothing when it has only one day to go on", () => {
    expect(crewToOffer([day("2026-12-23")], "2026-12-24")).toBeNull();
  });
});
