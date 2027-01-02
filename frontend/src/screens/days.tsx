/* Days: every business date, where it stands, and the one act that moves it on. Rebuilt in
 * Phase 23 from days.js and daily_summaries.js; the rules live in src/lib/days.ts.
 *
 * ## One day, one screen
 *
 * `#/days/{date}` merges the report (provenance, cash, fuel), every entry on its shifts
 * (day_review.tsx) and every act that settles it: review a flag, book a gap, lock, reconcile,
 * count, finalise (Phase 32). §13.20 stays visible: a `snapshot` day is what a manager was
 * TOLD, a `computed` day is an estimate that can still move, and the screen says which in words.
 *
 * ## expected_closing is stored, not recomputed (§5.2)
 *
 * "If a calculation bug is fixed six months from now, you still need to know what the system
 * told the manager on that day." Every figure here is rendered as the row holds it.
 *
 * ## The opening balance chains (§6.5)
 *
 * counted (yesterday's physical count), carried (yesterday's expected closing, nobody counted),
 * or seeded (the first day, by an admin). The very first day cannot be a one-tap act: the server
 * answers OPENING_BALANCE_REQUIRED and only an admin can type what was in the locker.
 */

import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";
import { useParams } from "react-router";
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client";
import { apiKey, useApiQuery, useRefreshApi } from "../api/queries";
import type { Schemas } from "../api/types";
import { ScreenActions, ScreenTitle } from "../app/chrome";
import { sharedSource, useGo } from "../app/navigation";
import { useSession } from "../app/session";
import { type Day, dayAct, type DayActKind, dayState, knownDays, LIFECYCLE } from "../lib/days";
import { format, isZero, varianceLabel } from "../lib/money";
import { satisfies } from "../lib/roles";
import { businessDate, todayAtOutlet } from "../lib/time";
import { Arrive } from "../ui/Arrive";
import { Amount } from "../ui/Amount";
import { describeSource } from "../ui/chart";
import { reportFailure } from "../ui/feedback";
import { TextField, useForm } from "../ui/form";
import { LifecycleStrip } from "../ui/lifecycle";
import { useArrival } from "../ui/motion";
import { Button, Card, Empty, ErrorCard, HeroFigure, ListCard, ListRow, Pill, type PillKind, SectionLabel, Skeleton } from "../ui/primitives";
import { Sheet } from "../ui/Sheet";
import { notify } from "../ui/toast";
import { commitTick } from "../motion/haptic";
import { FlaggedCard, ShiftReview } from "./day_review";

type Summary = Schemas["app__api__v1__daily_summaries__SummaryResponse"];
type Shift = Schemas["ShiftResponse"];
export type MergedDay = Day<Shift, Summary>;

/** Rows per request, not a limit on what is shown: `loadDays` keeps going. */
const PAGE = 100;

/** §13.20's provenance as a pill. Snapshot is the only settled state. */
export const SOURCE_PILL: Record<string, PillKind> = { snapshot: "open", computed: "closed", no_trading: "neutral", unavailable: "review" };

const OPENING_SOURCE: Record<string, string> = {
  counted: "carried from yesterday's physical count",
  carried: "carried from yesterday's expected closing, nobody counted",
  seeded: "seeded by an admin, the first day",
};

/** Every day back to the oldest one still waiting, however long the backlog. The server names that
 * day: it is the one §6.5 will accept next, and rows not yet loaded cannot say what they are. */
async function loadDays() {
  const page = (cursor?: string) => api.get<Schemas["ShiftPage"]>("/shifts", { limit: PAGE, cursor });
  const [summaries, first] = await Promise.all([api.get<Schemas["SummaryPage"]>("/daily-summaries", { limit: PAGE }), page()]);
  const unblocked = summaries.oldest_unreconciled;
  const shifts: Shift[] = [...first.items];
  let cursor = first.next_cursor;
  while (cursor && unblocked && shifts[shifts.length - 1]!.business_date >= unblocked) {
    const next = await page(cursor);
    shifts.push(...next.items);
    cursor = next.next_cursor;
  }
  const more = { moreShifts: Boolean(cursor), moreSummaries: summaries.truncated };
  return { days: knownDays<Shift, Summary>(shifts, summaries.items, more), unblocked, older: more.moreShifts || more.moreSummaries };
}

/** Shared by the list, a day's own screen and the Cash hub. */
export function useDays() {
  // Under the "api" prefix, so a write refetches it like every other read.
  const query = useQuery({ queryKey: apiKey("/days (merged)"), queryFn: loadDays });
  return {
    days: query.data?.days ?? null,
    unblocked: query.data?.unblocked ?? null,
    /** There are settled days further back than the list goes. */
    older: query.data?.older ?? false,
    pending: query.isPending,
    error: query.error,
    refetch: query.refetch,
  };
}

/* --- reconciling ----------------------------------------------------------------------- */

/** Reconcile straight from a row. The first day ever needs a seeded opening, so the server's
 * OPENING_BALANCE_REQUIRED opens the sheet that can ask for one. */
export function useReconcile() {
  const navigate = useGo();
  const refresh = useRefreshApi();
  const [seeding, setSeeding] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  /** `said` names what the press settled; from the day's own screen there is nowhere to go. */
  async function reconcile(date: string, { said = "Day reconciled.", stay = false } = {}) {
    setBusy(date);
    try {
      await api.post("/daily-summaries", { business_date: date });
      commitTick();
      notify.success(said);
      await refresh();
      if (!stay) navigate(`/days/${date}`);
    } catch (error) {
      if (error instanceof ApiError && error.code === "OPENING_BALANCE_REQUIRED") setSeeding(date);
      else reportFailure(error);
    } finally {
      setBusy(null);
    }
  }

  const sheet = (
    <Sheet open={seeding !== null} onClose={() => setSeeding(null)} title="The first day">
      {seeding ? <CreateSummaryForm businessDate={seeding} onDone={() => setSeeding(null)} /> : null}
    </Sheet>
  );
  return { reconcile, busy, sheet };
}

function CreateSummaryForm({ businessDate: date, onDone }: { businessDate: string; onDone: () => void }) {
  const navigate = useGo();
  const refresh = useRefreshApi();
  const form = useForm({ business_date: date, opening_balance: "", notes: "" });
  const [busy, setBusy] = useState(false);

  async function submit() {
    form.clearErrors();
    setBusy(true);
    try {
      const body: Schemas["SummaryCreate"] = { business_date: form.values.business_date };
      if (form.values.opening_balance) body.opening_balance = form.values.opening_balance;
      if (form.values.notes) body.notes = form.values.notes;
      await api.post("/daily-summaries", body);
      onDone();
      commitTick();
      notify.success("Day reconciled.");
      await refresh();
      navigate(`/days/${form.values.business_date}`);
    } catch (error) {
      reportFailure(error, form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-callout text-ink-muted">
        No earlier day has been reconciled, so there is nothing to carry the opening balance from. Count what is in the locker at the start of this day. Only an admin can seed it, once.
      </p>
      <TextField form={form} name="business_date" label="Business date" type="date" max={todayAtOutlet()} required />
      <TextField
        form={form}
        name="opening_balance"
        label="Opening balance (first day only)"
        inputMode="decimal"
        hint="Supplying one when an earlier day exists is refused: from then on it chains."
      />
      <TextField form={form} name="notes" label="Notes (optional)" />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Reconciling…" : "Reconcile"}
      </Button>
    </div>
  );
}

/* --- rows and cards, shared with the Cash hub ------------------------------------------ */

export function DayRow({ day, unblocked }: { day: MergedDay; unblocked: string | null }) {
  const { me } = useSession();
  const navigate = useGo();
  const state = dayState(day, { role: me.role, unblocked });
  const variance = varianceLabel(day.summary?.variance ?? null);
  return (
    <button
      type="button"
      data-arrive
      onClick={(event) => navigate(`/days/${day.business_date}`, { shared: sharedSource(event) })}
      // A review flag is named by the lifecycle label ("Needs review"), not by tinting the row.
      className="pressable flex w-full items-center gap-3 border-b border-hairline py-3 text-left last:border-b-0"
    >
      <div className="min-w-0 grow">
        <p data-shared-source className="text-body text-ink">
          {businessDate(day.business_date)}
        </p>
        <LifecycleStrip state={state} />
      </div>
      <div className="flex shrink-0 flex-col items-end">
        <span className="tabular text-body text-ink">
          <Amount value={day.summary?.expected_closing ?? null} absent="not reconciled" />
        </span>
        <span className={`tabular text-footnote ${variance.className}`}>{variance.text}</span>
      </div>
      <CaretRightIcon size={16} className="shrink-0 text-ink-faint" aria-hidden />
    </button>
  );
}

export function WorklistCard({
  day,
  unblocked,
  onReconcile,
  busy,
}: {
  day: MergedDay;
  unblocked: string | null;
  onReconcile: (date: string) => void;
  busy: boolean;
}) {
  const { me } = useSession();
  const navigate = useGo();
  const state = dayState(day, { role: me.role, unblocked });
  return (
    <div data-arrive data-shared-scope>
      <Card className={day.summary?.requires_review ? "border-warning" : ""}>
        <div className="flex items-start justify-between gap-3">
          <p data-shared-source className="text-subhead text-ink">
            {businessDate(day.business_date)}
          </p>
          <Pill kind={state.kind}>{state.label}</Pill>
        </div>
        <div className="mt-2">
          <LifecycleStrip state={state} />
        </div>
        <p className="mt-2 text-footnote text-ink-muted">{state.hint}</p>
        {state.blockedBy ? (
          // §6.5: an ordering problem, not a permission one, so it names the day to do first.
          <p className="mt-2 text-footnote text-ink-muted">
            Reconcile {businessDate(state.blockedBy)} first: the opening balance chains from the day before.
          </p>
        ) : null}
        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          {state.action ? (
            <Button
              variant={state.action.primary ? "primary" : "secondary"}
              block
              disabled={busy}
              onClick={() => (state.action?.reconcile ? onReconcile(day.business_date) : state.action?.path && navigate(state.action.path))}
            >
              {busy ? "Reconciling…" : state.action.text}
            </Button>
          ) : null}
          {/* Unless the act above already goes there. */}
          {state.action?.path === `/days/${day.business_date}` ? null : (
            <Button variant="plain" block onClick={(event) => navigate(`/days/${day.business_date}`, { shared: sharedSource(event) })}>
              Open the day
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}

/* --- #/days ---------------------------------------------------------------------------- */

export function DaysScreen() {
  const { days, unblocked, older, pending, error, refetch } = useDays();
  const list = useRef<HTMLDivElement>(null);
  useArrival(list, Boolean(days));

  if (pending) {
    return (
      <>
        <ScreenTitle title="Days" />
        <Skeleton shape="list" rows={5} />
      </>
    );
  }
  if (error || !days) {
    return (
      <>
        <ScreenTitle title="Days" />
        <ErrorCard error={error} onRetry={() => void refetch()} />
      </>
    );
  }
  return (
    <>
      <ScreenTitle title="Days" subtitle={older ? `Back to ${businessDate(days[days.length - 1]?.business_date)}` : `${days.length} trading day${days.length === 1 ? "" : "s"}`} />
      <div className="flex flex-col gap-4">
        {days.length ? (
          <ListCard>
            <div ref={list}>
              {days.map((day) => (
                <DayRow key={day.business_date} day={day} unblocked={unblocked} />
              ))}
            </div>
          </ListCard>
        ) : (
          <Empty>No trading day has been entered yet.</Empty>
        )}
        <p className="text-footnote text-ink-muted">
          {older ? "Every day still waiting to be reconciled is here. Days older than this list are all reconciled." : "Every date the outlet traded appears here, whether or not it has been reconciled."} The{" "}
          {LIFECYCLE.join(", ")} strip says how far each one has got.
        </p>
      </div>
    </>
  );
}

/* --- #/days/:businessDate -------------------------------------------------------------- */

type Act = "count" | "unfinalise" | null;

/** Everything needed to settle one day, on one screen (Phase 32). Read down, clear what is
 * flagged, and press the one button at the foot: it always holds the furthest act available. */
export function DayScreen() {
  const { businessDate: date = "" } = useParams();
  const { me } = useSession();
  const navigate = useGo();
  const refresh = useRefreshApi();
  const report = useApiQuery<Schemas["DailyReportResponse"]>(`/reports/daily/${date}`);
  const flagged = useApiQuery<Schemas["FlaggedExpensePage"]>("/expenses/flagged", { business_date: date, limit: 100 });
  const { days, unblocked, pending, error, refetch } = useDays();
  const listed = days?.find((day) => day.business_date === date)?.summary ?? null;
  // The list stops once every waiting day is in it. An older day that was settled is missing from it, and would read
  // as one never reconciled, so its own row is fetched -- only then, and only if it has one.
  const older = useApiQuery<Summary>(`/daily-summaries/${date}`, undefined, {
    enabled: days !== null && listed === null && report.data?.cash.source === "snapshot",
  });
  const { reconcile, busy, sheet } = useReconcile();
  const [act, setAct] = useState<Act>(null);
  const [acting, setActing] = useState(false);
  const [working, setWorking] = useState(false);

  if (report.isPending || older.isLoading || pending) {
    return (
      <>
        <ScreenTitle title="Day" subtitle={businessDate(date)} />
        <Skeleton shape="figure" rows={4} />
      </>
    );
  }
  if (report.isError || older.isError || error || !report.data || !days) {
    return (
      <>
        <ScreenTitle title="Day" subtitle={businessDate(date)} />
        <ErrorCard error={report.error ?? older.error ?? error} onRetry={() => void Promise.all([report.refetch(), older.refetch(), refetch()])} />
      </>
    );
  }

  const r = report.data;
  const cash = r.cash;
  const summary = listed ?? older.data ?? null;
  const today = { business_date: date, shifts: r.shifts.map((shift) => ({ ...shift, business_date: date })), summary };
  const state = dayState(today, { role: me.role, unblocked });
  const waiting = flagged.data?.items ?? [];
  const next = dayAct(today, { role: me.role, unblocked, flagged: waiting.length });
  const isAdmin = satisfies(me.role, "admin");
  const pressing = acting || busy === date;
  // Once this day is stored, the next one that needs somebody: a backlog is walked, not hunted.
  // Not one still being typed in, which is waiting on nobody here.
  const following = summary
    ? (days.find((day) => day.business_date === unblocked && day.business_date !== date && !day.shifts.some((shift) => shift.status === "open")) ?? null)
    : null;
  const priorUnfinalised = days.find((day) => day.business_date < date && day.summary && !day.summary.is_finalised);

  async function press(kind: DayActKind) {
    if (kind === "reconcile") return reconcile(date, { stay: true });
    setActing(true);
    try {
      if (kind === "finalise") {
        await api.patch(`/daily-summaries/${date}/finalise`, {});
        commitTick();
        notify.success("Day finalised.");
        await refresh();
        return;
      }
      for (const shift of today.shifts) {
        if (shift.status !== "locked") await api.patch(`/shifts/${shift.id}/lock`, {});
      }
      if (kind === "lockAndReconcile") {
        await reconcile(date, { said: "Day locked and reconciled.", stay: true });
      } else {
        commitTick();
        notify.success("Day locked.");
      }
      // Also after a reconcile that was refused: the lock before it still stands.
      await refresh();
    } catch (failure) {
      reportFailure(
        failure,
        undefined,
        undefined,
        priorUnfinalised
          ? {
              PRIOR_DAY_NOT_RECONCILED: {
                label: `Open ${businessDate(priorUnfinalised.business_date)}`,
                onClick: () => navigate(`/days/${priorUnfinalised.business_date}`),
              },
            }
          : undefined,
      );
      // One of several shifts may have locked before the refusal, or a new flag appeared.
      await refresh();
    } finally {
      setActing(false);
    }
  }

  const footNote = next
    ? (next.waitingFor ?? next.note)
    : state.blockedBy
      ? `Reconcile ${businessDate(state.blockedBy)} first: the opening balance chains from the day before.`
      : state.label === "Closed"
        ? "Only an admin can lock this day."
        : null;

  return (
    <div>
      <ScreenTitle title="Day" subtitle={businessDate(r.business_date)} />
      <ScreenActions>
        <Button size="sm" onClick={() => navigate("/days")}>
          All days
        </Button>
      </ScreenActions>

      <Arrive items="children" className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <Card className="lg:col-span-2">
          <LifecycleStrip state={state} />
          <p className="mt-2 text-footnote text-ink-muted">{state.hint}</p>
          {state.action?.path && state.reached === 0 ? (
            <div className="mt-4">
              <Button variant="primary" block onClick={() => navigate(state.action?.path ?? "/today")}>
                {state.action.text}
              </Button>
            </div>
          ) : null}
          {summary?.is_finalised && isAdmin ? (
            <div className="mt-3">
              <Button size="sm" onClick={() => setAct("unfinalise")}>
                Unfinalise
              </Button>
            </div>
          ) : null}
        </Card>

        {/* §13.16's flag: it says out loud that nothing moved. */}
        {summary?.requires_review ? (
          <Card className="border-warning lg:col-span-2">
            <Pill kind="review">needs review</Pill>
            <p className="mt-2 text-callout text-ink">
              {summary.review_note ?? "A shift beneath this day was reopened after it was finalised. Nothing was recomputed: the figures below are as they stood."}
            </p>
          </Card>
        ) : null}

        <FlaggedCard query={flagged} shifts={r.shifts} />

        {/* §13.22: a backdated price makes the live breakdown disagree with the stored total. */}
        {r.breakdown_reconciles === false ? (
          <Card className="border-warning lg:col-span-2">
            <SectionLabel>The fuel breakdown does not match</SectionLabel>
            <p className="text-body text-ink">
              This day was reconciled at one figure, but pricing it again now gives another. A fuel price was probably backdated beneath it.
            </p>
            <ListRow label="Recorded that day" value={<Amount value={r.snapshot_metered_fuel_sales} />} />
            <ListRow label="Priced again now" value={<Amount value={r.fuel_sales_total} />} />
            <p className="mt-2 text-footnote text-ink-muted">
              Neither figure has been changed. The recorded one is what the day was reconciled against; check the audit log for who revised the price.
            </p>
          </Card>
        ) : null}

        <div className="flex flex-col gap-4">
          {r.shifts.length ? (
            r.shifts.map((shift) => <ShiftReview key={shift.id} shift={shift} date={date} numbered={r.shifts.length > 1} />)
          ) : (
            <Empty>No shifts on this day.</Empty>
          )}
        </div>

        <div className="flex flex-col gap-4">
          <Card>
            <HeroFigure label="Expected in the locker at close">
              <Amount value={cash.expected_closing} absent="not known" />
            </HeroFigure>
            {/* Provenance, beside the figure it is about (§13.20). */}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Pill kind={SOURCE_PILL[cash.source] ?? "neutral"}>{cash.source.replace("_", " ")}</Pill>
              <span className="text-footnote text-ink-muted">{describeSource(cash.source)}</span>
            </div>
            {cash.unavailable_reason ? (
              <p className="mt-2 text-footnote text-ink-muted">
                This day cannot be calculated: {cash.unavailable_reason}. Enter the missing rate and it will appear.
              </p>
            ) : null}
            {cash.expected_closing === null && cash.source === "computed" ? (
              <p className="mt-2 text-footnote text-ink-muted">
                No earlier day has been reconciled, so there is no opening balance to carry from. An admin seeds the first one.
              </p>
            ) : null}
            <div className="mt-3">
              <Term label="Opening balance" value={cash.opening_balance} />
              {cash.opening_balance_source ? (
                <p className="pb-1 text-caption text-ink-muted">{OPENING_SOURCE[cash.opening_balance_source] ?? cash.opening_balance_source}</p>
              ) : null}
              {working ? (
                <>
                  <Term label="Metered fuel sales" value={cash.metered_fuel_sales} />
                  <Term label="Oil and other sales" value={cash.non_fuel_sales_total} />
                  <Term label="Total sales" value={cash.total_sales} strong />
                  <Term label="Card" value={cash.card_total} />
                  <Term label="UPI" value={cash.upi_total} />
                  <Term label="Wallet" value={cash.wallet_total} />
                  <Term label="Udhaar issued" value={cash.credit_sales_total} />
                  <Term label="Udhaar settled on card or UPI" value={cash.card_upi_credit_repayments} />
                  <Term label="Cash repayments" value={cash.cash_credit_repayments} />
                  <Term label="Shortfall settlements" value={cash.cash_shortfall_settlements} />
                </>
              ) : null}
              <Term label="Cash expenses" value={cash.cash_expenses} />
              {working || (cash.cash_stock_purchases !== null && !isZero(cash.cash_stock_purchases)) ? (
                <Term label="Lube stock bought" value={cash.cash_stock_purchases} />
              ) : null}
              <Term label="Bank deposits" value={cash.bank_deposits_total} />
              {working ? <Term label="Shortfalls booked" value={cash.shortfalls_booked} /> : null}
              <Term label="Counted" value={cash.actual_counted} absent="not counted" strong />
              <VarianceRow value={cash.variance} />
            </div>
            {/* Most of the working repeats the shift's own figures beside it, so it waits to be asked. */}
            <button
              type="button"
              aria-expanded={working}
              onClick={() => setWorking((value) => !value)}
              className="pressable mt-1 flex min-h-11 items-center gap-1.5 text-callout font-medium text-accent"
            >
              {working ? "Hide the full working" : "Show the full working"}
              <CaretDownIcon size={14} className={`transition-transform ${working ? "rotate-180" : ""}`} aria-hidden />
            </button>
            {/* A count needs a stored day to sit on: against nothing it would blur an absent
             * figure with a zero one (§14). */}
            {summary && !summary.is_finalised ? (
              <div className="mt-4">
                <Button block onClick={() => setAct("count")}>
                  {summary.actual_counted === null ? "Record a count" : "Update the count"}
                </Button>
                <p className="mt-2 text-footnote text-ink-muted">Only if you counted the locker. Most days are never counted, and that is normal.</p>
              </div>
            ) : null}
            {summary?.notes ? <p className="mt-3 text-callout text-ink">{summary.notes}</p> : null}
          </Card>

          <Card>
            <SectionLabel>Fuel</SectionLabel>
            {r.fuel.length ? r.fuel.map((line) => <FuelRow key={line.fuel_type_id} line={line} />) : <Empty>Nothing was dispensed on this day.</Empty>}
            <div className="mt-1 border-t border-hairline">
              <ListRow label="Fuel sales" value={<Amount value={r.fuel_sales_total} absent="not known" />} strong />
              <ListRow label="Gross fuel margin" value={<Amount value={r.gross_fuel_margin_total} absent="not known" />} />
            </div>
            {r.fuels_missing_margin.length ? (
              <p className="mt-2 text-footnote text-ink-muted">
                No total, because no dealer commission has been entered for {r.fuels_missing_margin.join(", ")}. The figure is unknown, not zero.
              </p>
            ) : null}
            {/* §13.7's label, from the server, wherever profit is shown. */}
            <p className="mt-2 text-footnote text-ink-muted">{r.profit_basis}</p>
          </Card>
        </div>
      </Arrive>

      {/* The act stays under the thumb while the day is read. */}
      {next || footNote || following ? (
        <div className="act-bar mt-4">
          <div className="flex flex-col gap-3 rounded-[var(--radius-card)] border border-hairline-strong bg-surface p-3 shadow-2 sm:flex-row sm:items-center sm:justify-between sm:px-4">
            {footNote ? <p className="text-footnote text-ink-muted">{footNote}</p> : null}
            <div className="flex shrink-0 gap-2 sm:ml-auto">
              {following ? (
                <Button className="grow" onClick={() => navigate(`/days/${following.business_date}`)}>
                  Next: {businessDate(following.business_date)}
                </Button>
              ) : null}
              {!next && state.blockedBy ? (
                <Button className="grow" onClick={() => navigate(`/days/${state.blockedBy}`)}>
                  Open {businessDate(state.blockedBy)}
                </Button>
              ) : null}
              {next ? (
                <Button variant="primary" className="grow sm:min-w-[12rem]" disabled={pressing || next.waitingFor !== null} onClick={() => void press(next.kind)}>
                  {pressing ? "Working…" : next.text}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {sheet}
      <Sheet open={act !== null} onClose={() => setAct(null)} title={act === "unfinalise" ? "Unfinalise day" : "Record the count"} subtitle={businessDate(date)}>
        {act === "count" && summary ? <CountForm date={date} summary={summary} onDone={() => setAct(null)} /> : null}
        {act === "unfinalise" ? <UnfinaliseForm date={date} onDone={() => setAct(null)} /> : null}
      </Sheet>
    </div>
  );
}

function Term({ label, value, absent, strong = false }: { label: string; value: string | null; absent?: string; strong?: boolean }) {
  return <ListRow label={label} value={<Amount value={value} {...(absent ? { absent } : {})} />} strong={strong} />;
}

function VarianceRow({ value }: { value: string | null }) {
  // The variance sign runs opposite to a gap's (§6.4): varianceLabel, never gapLabel.
  const label = varianceLabel(value);
  return <ListRow label="Variance" value={label.text} valueClassName={label.className} strong />;
}

function FuelRow({ line }: { line: Schemas["FuelLineResponse"] }) {
  // The unit is read from the fuel, never assumed (§4.5). CBG reads kg.
  const unit = line.unit_of_measure === "kilogram" ? "kg" : "L";
  const detail: ReactNode =
    line.quantity === null ? "not entered" : `${line.quantity} ${unit} at ${format(line.rate_per_unit, { absent: "mixed rate" })} per ${unit}`;
  return (
    <ListRow
      label={line.display_name}
      detail={detail}
      value={
        <span className="flex flex-col items-end">
          <Amount value={line.sale_value} absent="not known" />
          {line.gross_fuel_margin === null ? (
            <span className="t-absent text-footnote">no commission entered</span>
          ) : (
            <span className="text-footnote text-ink-muted">{format(line.gross_fuel_margin)} margin</span>
          )}
        </span>
      }
    />
  );
}

function CountForm({ date, summary, onDone }: { date: string; summary: Summary; onDone: () => void }) {
  const refresh = useRefreshApi();
  const form = useForm({ actual_counted: summary.actual_counted ?? "", notes: summary.notes ?? "" });
  const [busy, setBusy] = useState(false);

  async function submit() {
    form.clearErrors();
    const changes = form.changes();
    if (Object.keys(changes).length === 0) return onDone();
    setBusy(true);
    try {
      await api.patch(`/daily-summaries/${date}`, changes);
      onDone();
      notify.success("Count recorded.");
      await refresh();
    } catch (error) {
      reportFailure(error, form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <TextField
        form={form}
        name="actual_counted"
        label="Cash actually counted"
        inputMode="decimal"
        required
        hint="A physical count re-anchors the chain: tomorrow opens at this figure rather than the arithmetic one."
      />
      <TextField form={form} name="notes" label="Notes (optional)" />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Save count"}
      </Button>
    </div>
  );
}

function UnfinaliseForm({ date, onDone }: { date: string; onDone: () => void }) {
  const refresh = useRefreshApi();
  const form = useForm({ reason: "" });
  const [busy, setBusy] = useState(false);

  async function submit() {
    form.clearErrors();
    setBusy(true);
    try {
      await api.patch(`/daily-summaries/${date}/unfinalise`, form.values);
      onDone();
      notify.success("Unfinalised.");
      // Nothing is recomputed (§13.16). Said out loud: the absence of a change is itself news.
      notify.info("Nothing was recomputed. Every stored figure is exactly as it was.");
      await refresh();
    } catch (error) {
      reportFailure(error, form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <TextField form={form} name="reason" label="Why is this being unfinalised?" required hint="Audit-logged. 3 to 500 characters." />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Unfinalise"}
      </Button>
    </div>
  );
}
