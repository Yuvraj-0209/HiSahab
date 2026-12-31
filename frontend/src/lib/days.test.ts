/* §6.5's ordering rule and the day lifecycle, as behaviour (Phase 23). */

import { describe, expect, it } from "vitest";
import { dayAct, dayState, knownDays, mergeDays } from "./days";

const shift = (business_date: string, status: string, id = `s-${business_date}`) => ({ id, business_date, status });
const summary = (business_date: string, extra: Partial<{ is_finalised: boolean; requires_review: boolean }> = {}) => ({
  business_date,
  is_finalised: false,
  requires_review: false,
  ...extra,
});

describe("mergeDays", () => {
  it("shows a day that traded but was never reconciled -- the Phase 15 bug", () => {
    const days = mergeDays([shift("2026-07-02", "locked")], []);
    expect(days).toHaveLength(1);
    expect(days[0]?.summary).toBeNull();
  });

  it("orders newest first by business date, never by entry order", () => {
    const days = mergeDays([shift("2026-07-01", "locked"), shift("2026-07-03", "locked"), shift("2026-07-02", "locked")], []);
    expect(days.map((day) => day.business_date)).toEqual(["2026-07-03", "2026-07-02", "2026-07-01"]);
  });
});

describe("knownDays: a page never shows a gap as if nothing traded there", () => {
  const dates = ["2026-07-06", "2026-07-05", "2026-07-04", "2026-07-03", "2026-07-02", "2026-07-01"];
  const shifts = dates.map((date) => shift(date, "locked"));
  const listed = (days: { business_date: string }[]) => days.map((day) => day.business_date);

  it("drops days older than the last shift loaded, rather than skipping from the 5th to the 2nd", () => {
    const loaded = shifts.slice(0, 3);
    expect(listed(knownDays(loaded, [summary("2026-07-02"), summary("2026-07-01")], { moreShifts: true, moreSummaries: false }))).toEqual(["2026-07-06", "2026-07-05"]);
  });

  it("drops days whose summary was not loaded, rather than calling them unreconciled", () => {
    expect(listed(knownDays(shifts, [summary("2026-07-06"), summary("2026-07-05")], { moreShifts: false, moreSummaries: true }))).toEqual(["2026-07-06", "2026-07-05"]);
  });

  it("shows everything when both lists are complete", () => {
    expect(knownDays(shifts, [summary("2026-07-01")], { moreShifts: false, moreSummaries: false })).toHaveLength(6);
  });
});

describe("dayState", () => {
  it("offers reconcile only on the oldest unreconciled day (§6.5)", () => {
    const days = mergeDays([shift("2026-07-02", "locked"), shift("2026-07-03", "locked")], []);
    const unblocked = "2026-07-02";
    const [third, second] = days;
    expect(dayState(second!, { unblocked }).action?.reconcile).toBe(true);
    const blocked = dayState(third!, { unblocked });
    expect(blocked.action).toBeNull();
    expect(blocked.blockedBy).toBe("2026-07-02");
  });

  it("never offers lock to a manager, and sends an admin to the day's own review (Phase 32)", () => {
    const day = mergeDays([shift("2026-07-02", "closed")], [])[0]!;
    expect(dayState(day, { role: "manager" }).action).toBeNull();
    expect(dayState(day, { role: "admin" }).action).toEqual({ text: "Review and lock", path: "/days/2026-07-02", primary: true });
  });

  it("a counted day is not a lifecycle step: reconciled is step four whether counted or not", () => {
    const day = mergeDays([shift("2026-07-02", "locked")], [summary("2026-07-02")])[0]!;
    expect(dayState(day).reached).toBe(4);
  });

  it("a finalised day is finished and offers nothing", () => {
    const day = mergeDays([shift("2026-07-02", "locked")], [summary("2026-07-02", { is_finalised: true })])[0]!;
    expect(dayState(day, { role: "admin" })).toMatchObject({ reached: 5, action: null });
  });
});

describe("dayAct: the one button on the day's review", () => {
  const closed = mergeDays([shift("2026-07-02", "closed")], [])[0]!;
  const locked = mergeDays([shift("2026-07-02", "locked")], [])[0]!;
  const admin = { role: "admin", unblocked: "2026-07-02", flagged: 0 };

  it("locks and reconciles the oldest waiting day in one act", () => {
    expect(dayAct(closed, admin)).toMatchObject({ kind: "lockAndReconcile", waitingFor: null });
  });

  it("only locks while an earlier day waits, because the opening balance chains (§6.5)", () => {
    expect(dayAct(closed, { ...admin, unblocked: "2026-07-01" })?.kind).toBe("lock");
  });

  it("only locks a day that was reconciled before it was locked", () => {
    const day = mergeDays([shift("2026-07-02", "closed")], [summary("2026-07-02")])[0]!;
    expect(dayAct(day, admin)?.kind).toBe("lock");
  });

  it("waits for flagged expenses before a lock (§6.7), and says so", () => {
    expect(dayAct(closed, { ...admin, flagged: 1 })?.waitingFor).toBe("Review the flagged expense first.");
    expect(dayAct(closed, { ...admin, flagged: 3 })?.waitingFor).toBe("Review the 3 flagged expenses first.");
  });

  it("offers nothing while any shift is open", () => {
    const day = mergeDays([shift("2026-07-02", "closed"), { ...shift("2026-07-02", "open"), id: "s2" }], [])[0]!;
    expect(dayAct(day, admin)).toBeNull();
  });

  it("a manager reconciles but never locks or finalises (§8)", () => {
    const manager = { ...admin, role: "manager" };
    expect(dayAct(closed, manager)).toBeNull();
    expect(dayAct(locked, manager)?.kind).toBe("reconcile");
    expect(dayAct(mergeDays([shift("2026-07-02", "locked")], [summary("2026-07-02")])[0]!, manager)).toBeNull();
  });

  it("a locked day reconciles only in its turn, and a finalised day is done", () => {
    expect(dayAct(locked, { ...admin, unblocked: "2026-07-01" })).toBeNull();
    const done = mergeDays([shift("2026-07-02", "locked")], [summary("2026-07-02", { is_finalised: true })])[0]!;
    expect(dayAct(done, admin)).toBeNull();
  });
});
