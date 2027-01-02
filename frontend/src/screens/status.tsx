/* Status: who worked, what each salesman is owed, and the way to lube stock (CLAUDE.md §6.13).
 *
 * ## A khata is only as complete as the days typed in
 *
 * Days are entered late (§4.7), so duties AND payments on a missing day are both absent. Paying from a
 * figure that does not say so pays an advance twice. The coverage line is therefore part of the khata,
 * never an optional extra (§14).
 *
 * ## "Not marked" is its own answer
 *
 * A day nobody marked shows "?", never the dot that means off. An absence costs somebody a day's pay.
 */

import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { CaretLeftIcon, CaretRightIcon, DropIcon, UsersThreeIcon } from "@phosphor-icons/react";
import { api } from "../api/client";
import { useApiQuery, useRefreshApi } from "../api/queries";
import type { Schemas } from "../api/types";
import { ScreenTitle } from "../app/chrome";
import { sharedSource, useGo } from "../app/navigation";
import { useSession } from "../app/session";
import { coverageOf, type Coverage, MISSING, monthName, owedInWords, stepMonth, weekdayLetter } from "../lib/attendance";
import { format } from "../lib/money";
import { satisfies } from "../lib/roles";
import { businessDate, businessDateShort, todayAtOutlet } from "../lib/time";
import { Amount } from "../ui/Amount";
import { Arrive } from "../ui/Arrive";
import { CrewPicker, SameCrew } from "../ui/CrewPicker";
import { reportFailure } from "../ui/feedback";
import { SelectField, TextField, useForm } from "../ui/form";
import { Button, Card, Empty, ErrorCard, HeroFigure, LinkTile, ListCard, ListRow, Notice, Pill, RowLink, SectionLabel, Skeleton, TruncationNotice } from "../ui/primitives";
import { Sheet } from "../ui/Sheet";
import { notify } from "../ui/toast";

type Month = Schemas["AttendanceMonth"];
type Day = Schemas["AttendanceDay"];
type Khata = Schemas["KhataPage"];
type KhataRow = Schemas["KhataRow"];
type OtherSalary = Schemas["OtherSalary"];
type Man = Schemas["SalesmanResponse"];

const duties = (count: number) => `${count} ${count === 1 ? "duty" : "duties"}`;
const OWED_TONE = { owed: "text-ink", settled: "text-ink", extra: "text-warning", unknown: "text-ink-muted" };

/* --- the tab -------------------------------------------------------------------------------- */

export function StatusScreen() {
  const navigate = useGo();
  const { me } = useSession();
  const isAdmin = satisfies(me.role, "admin");
  const [params, setParams] = useSearchParams();
  const asked = params.get("month") ?? undefined;
  const query = asked ? { month: asked } : undefined;
  const attendance = useApiQuery<Month>("/attendance", query, { keepPrevious: true });
  const khata = useApiQuery<Khata>("/salesmen/khata", query, { keepPrevious: true });
  const [marking, setMarking] = useState<Day | null>(null);
  const [naming, setNaming] = useState<OtherSalary | null>(null);

  const month = attendance.data;
  const stock = (
    <section>
      <SectionLabel>Shop</SectionLabel>
      <LinkTile Icon={DropIcon} label="Lube stock" hint="What is on the shelf, purchases, and counts" onClick={() => navigate("/stock")} />
    </section>
  );

  return (
    <>
      <ScreenTitle large title="Status" />
      <Arrive items="children" className="flex flex-col gap-6">
        {attendance.isPending ? (
          <Skeleton shape="list" rows={5} />
        ) : !month ? (
          <ErrorCard error={attendance.error} onRetry={() => void attendance.refetch()} />
        ) : month.salesmen.length ? (
          <section aria-busy={attendance.isPlaceholderData} className={attendance.isPlaceholderData ? "opacity-60" : ""}>
            <SectionLabel>Attendance</SectionLabel>
            <MonthBar month={asked ?? month.month} onMonth={(next) => setParams({ month: next }, { replace: true })} />
            <AttendanceGrid
              month={month}
              onDay={setMarking}
              onMan={(id, event) => navigate(`/status/salesmen/${id}?month=${month.month}`, { shared: sharedSource(event) })}
            />
            <MarkLegend />
            <p className="mt-2 text-footnote text-ink-muted">
              {month.entered_up_to ? `Entered up to ${businessDate(month.entered_up_to)}. ` : "No day has been entered yet. "}
              {month.unmarked_days ? `${unmarkedDates(month)} ` : ""}
              Tap a date to mark or correct it.
            </p>
          </section>
        ) : (
          <NoSalesmen isAdmin={isAdmin} onAdd={() => navigate("/admin/salesmen")} />
        )}

        {khata.isPending ? (
          <Skeleton shape="list" rows={4} />
        ) : !khata.data ? (
          <ErrorCard error={khata.error} onRetry={() => void khata.refetch()} />
        ) : khata.data.rows.length || khata.data.other_salaries.length ? (
          <Salaries
            khata={khata.data}
            isAdmin={isAdmin}
            onMan={(id, event) => navigate(`/status/salesmen/${id}`, { shared: sharedSource(event) })}
            onName={setNaming}
          />
        ) : null}

        {stock}
      </Arrive>

      <Sheet open={marking !== null} onClose={() => setMarking(null)} title="Who was on duty?" subtitle={marking ? businessDate(marking.business_date) : undefined}>
        {marking && month ? <MarkDay key={marking.business_date} day={marking} men={month.salesmen} onDone={() => setMarking(null)} /> : null}
      </Sheet>
      <Sheet open={naming !== null} onClose={() => setNaming(null)} title="Who was this paid to?">
        {naming ? <NameSalary key={naming.expense_id} salary={naming} onDone={() => setNaming(null)} /> : null}
      </Sheet>
    </>
  );
}

function NoSalesmen({ isAdmin, onAdd }: { isAdmin: boolean; onAdd: () => void }) {
  return (
    <Card>
      <p className="text-body text-ink">No salesmen yet. Add everyone who does duties, with their pay. Then tick who was on duty each time a day is opened.</p>
      {isAdmin ? (
        <div className="mt-4">
          <Button variant="primary" icon={<UsersThreeIcon size={18} aria-hidden />} onClick={onAdd}>
            Add salesmen
          </Button>
        </div>
      ) : (
        <p className="mt-2 text-footnote text-ink-muted">Only an admin can add them.</p>
      )}
    </Card>
  );
}

function MonthBar({ month, onMonth }: { month: string; onMonth: (month: string) => void }) {
  const atPresent = month >= todayAtOutlet().slice(0, 7);
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <Button aria-label="Month before" className="w-11 px-0" onClick={() => onMonth(stepMonth(month, -1))}>
        <CaretLeftIcon size={18} aria-hidden />
      </Button>
      <h2 className="text-lead font-semibold text-ink" aria-live="polite">
        {monthName(month)}
      </h2>
      <Button aria-label="Month after" className="w-11 px-0" disabled={atPresent} onClick={() => onMonth(stepMonth(month, 1))}>
        <CaretRightIcon size={18} aria-hidden />
      </Button>
    </div>
  );
}

/** Named, because on a phone the date is usually scrolled out of sight. */
function unmarkedDates(month: Month): string {
  const dates = month.days.filter((day) => day.state === "not_marked").map((day) => Number(day.business_date.slice(8)));
  if (dates.length > 6) return `${dates.length} days this month are not marked.`;
  return `Not marked: ${dates.join(", ")} ${businessDateShort(month.days[0]?.business_date).month}.`;
}

/* --- the marks ------------------------------------------------------------------------------ */

type MarkKind = "present" | "off" | "not_marked" | "no_shift";
const MARK_WORDS: Record<MarkKind, string> = { present: "on duty", off: "off", not_marked: "not marked", no_shift: "not entered" };

const markOf = (day: Day, id: string): MarkKind => (day.state === "marked" ? (day.present.includes(id) ? "present" : "off") : day.state);

/** A shape as well as a colour, and words for a screen reader. */
function Mark({ kind }: { kind: MarkKind }) {
  return (
    <span className="inline-grid size-5 place-items-center align-middle">
      {kind === "present" ? <span className="size-3 rounded-full bg-accent" aria-hidden /> : null}
      {kind === "off" ? <span className="size-1 rounded-full bg-ink-faint" aria-hidden /> : null}
      {kind === "not_marked" ? (
        <span className="text-callout font-semibold text-warning" aria-hidden>
          ?
        </span>
      ) : null}
      <span className="sr-only">{MARK_WORDS[kind]}</span>
    </span>
  );
}

function MarkLegend() {
  return (
    <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-footnote text-ink-muted">
      {(["present", "off", "not_marked"] as const).map((kind) => (
        <li key={kind} className="flex items-center gap-1">
          <span aria-hidden>
            <Mark kind={kind} />
          </span>
          {MARK_WORDS[kind]}
        </li>
      ))}
      <li>blank: not entered</li>
    </ul>
  );
}

/* --- the grid ------------------------------------------------------------------------------- */

function AttendanceGrid({ month, onDay, onMan }: { month: Month; onDay: (day: Day) => void; onMan: (id: string, event: { currentTarget: Element }) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  // Open on the latest day entered: on the 24th the 1st is not what anybody came to see.
  const latest = month.days.reduce((found, day, index) => (day.state === "no_shift" ? found : index), -1);
  useEffect(() => {
    const box = scroller.current;
    const head = box?.querySelectorAll<HTMLElement>("thead th")[latest + 1];
    if (box && head) box.scrollLeft = head.offsetLeft + head.offsetWidth - box.clientWidth;
  }, [month.month, latest]);

  // `relative` on the scroller: the screen-reader words are absolutely positioned, and without it they
  // escape its clipping and make the whole page as wide as the month.
  return (
    <Card className="px-0 py-0 sm:px-0 sm:py-0">
      <div ref={scroller} role="region" aria-label={`Attendance, ${monthName(month.month)}`} tabIndex={0} className="relative overflow-x-auto overscroll-x-contain rounded-[var(--radius-card)]">
        <table className="w-full border-separate border-spacing-0">
          <thead>
            <tr>
              <th scope="col" className="sticky left-0 z-10 border-r border-b border-hairline bg-surface px-3 text-left text-footnote font-medium text-ink-muted">
                Salesman
              </th>
              {month.days.map((day) => (
                <th key={day.business_date} scope="col" className="border-b border-hairline p-0 font-normal">
                  <DayHead day={day} onDay={onDay} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {month.salesmen.map((man) => (
              <tr key={man.id} className="group">
                <th scope="row" className="sticky left-0 z-10 border-r border-b border-hairline bg-surface p-0 text-left font-normal group-last:border-b-0">
                  <button type="button" onClick={(event) => onMan(man.id, event)} className="pressable min-h-13 w-32 px-3 py-2 text-left sm:w-44">
                    <span data-shared-source className="block truncate text-body font-medium text-ink">
                      {man.full_name}
                    </span>
                    <span className="tabular block text-footnote text-ink-muted">{duties(man.duties)}</span>
                  </button>
                </th>
                {month.days.map((day) => (
                  <td key={day.business_date} className="border-b border-hairline text-center align-middle group-last:border-b-0">
                    <Mark kind={markOf(day, man.id)} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function DayHead({ day, onDay }: { day: Day; onDay: (day: Day) => void }) {
  const face = (
    <>
      <span aria-hidden className="block text-caption text-ink-muted">
        {weekdayLetter(day.business_date)}
      </span>
      <span aria-hidden className="tabular block text-callout">
        {Number(day.business_date.slice(8))}
      </span>
    </>
  );
  if (day.state === "no_shift") {
    return (
      <div className="min-w-11 py-1.5 text-ink-muted">
        {face}
        <span className="sr-only">{businessDate(day.business_date)}, not entered</span>
      </div>
    );
  }
  return (
    <button type="button" onClick={() => onDay(day)} aria-label={`${businessDate(day.business_date)}, ${day.state === "marked" ? "correct" : "mark"} attendance`} className="pressable min-h-11 w-full min-w-11 py-1.5 font-medium text-accent">
      {face}
    </button>
  );
}

function MarkDay({ day, men, onDone }: { day: Day; men: Month["salesmen"]; onDone: () => void }) {
  const refresh = useRefreshApi();
  const marked = day.state === "marked";
  // A day already marked opens as it was marked. A day nobody marked opens with nothing ticked.
  const [chosen, setChosen] = useState<Set<string>>(new Set(day.present));
  const form = useForm({ reason: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const offered = men.filter((man) => man.is_active || day.present.includes(man.id));
  const changed = chosen.size !== day.present.length || day.present.some((id) => !chosen.has(id));

  async function submit() {
    form.clearErrors();
    if (marked && !changed) return onDone();
    if (!chosen.size) return setError("Tick at least one name.");
    if (marked && form.values.reason.trim().length < 3) return form.setError("reason", "Say why this day is being changed.");
    const body: Schemas["AttendanceMark"] = { present: [...chosen], ...(marked ? { reason: form.values.reason.trim() } : {}) };
    setBusy(true);
    try {
      await api.patch(`/attendance/${day.business_date}`, body);
      onDone();
      notify.success("Attendance saved.");
      await refresh();
    } catch (failure) {
      reportFailure(failure, form, () => void submit());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {marked ? null : <SameCrew date={day.business_date} men={offered} onChoose={setChosen} />}
      <CrewPicker
        men={offered}
        chosen={chosen}
        onChange={(next) => {
          setChosen(next);
          setError("");
        }}
      />
      {error ? (
        <p role="alert" className="text-footnote text-short">
          {error}
        </p>
      ) : null}
      {marked && changed ? <TextField form={form} name="reason" label="Why is it changing?" required hint="A duty is pay, so the change is kept with your name on it." /> : null}
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Save attendance"}
      </Button>
    </div>
  );
}

/* --- salaries ------------------------------------------------------------------------------- */

/** What the khata rests on. Always beside the figures, and loud while anything is missing. */
function CoverageLine({ coverage }: { coverage: Coverage }) {
  const { text, complete } = coverageOf(coverage);
  if (complete) return <p className="text-footnote text-ink-muted">{text}</p>;
  return (
    <Notice>
      {text} Duties and payments on those days are not in these figures. Before you pay anyone, enter and mark the missing days.
    </Notice>
  );
}

function Salaries({
  khata,
  isAdmin,
  onMan,
  onName,
}: {
  khata: Khata;
  isAdmin: boolean;
  onMan: (id: string, event: { currentTarget: Element }) => void;
  onName: (salary: OtherSalary) => void;
}) {
  return (
    <section>
      <SectionLabel>Salaries</SectionLabel>
      {khata.rows.length ? (
        <>
          <CoverageLine coverage={khata} />
          <ListCard className="mt-3">
            {khata.rows.map((row) => (
              <SalaryRow key={row.salesman_id} row={row} month={khata.month} onOpen={(event) => onMan(row.salesman_id, event)} />
            ))}
            <ListRow strong label="Owed to everyone now" value={khata.owed_now_total === null ? <span className="text-ink-muted">not known</span> : <Amount value={khata.owed_now_total} />} />
          </ListCard>
        </>
      ) : null}
      {khata.other_salaries.length ? (
        <div className="mt-5">
          <h3 className="text-body font-medium text-ink">Salary paid, no salesman chosen</h3>
          <p className="mt-0.5 mb-2 text-footnote text-ink-muted">
            {monthName(khata.month)}. Not in anyone&rsquo;s figures above. A manager&rsquo;s or a cleaner&rsquo;s salary belongs here.
          </p>
          <ListCard>
            {khata.other_salaries.map((salary) => (
              <div key={salary.expense_id} className="flex items-center gap-3 border-b border-hairline py-3 last:border-b-0">
                <div className="min-w-0 grow">
                  <p className="text-body text-ink">{salary.paid_to ?? salary.description}</p>
                  <p className="text-footnote text-ink-muted">
                    {businessDate(salary.business_date)} · {salary.mode.replace("_", " ")}
                  </p>
                </div>
                <span className="tabular text-body text-ink">{format(salary.amount)}</span>
                {isAdmin ? (
                  <Button onClick={() => onName(salary)} aria-label={`Choose the salesman for ${format(salary.amount)} on ${businessDate(salary.business_date)}`}>
                    Choose
                  </Button>
                ) : null}
              </div>
            ))}
          </ListCard>
        </div>
      ) : null}
    </section>
  );
}

function SalaryRow({ row, month, onOpen }: { row: KhataRow; month: string; onOpen: (event: { currentTarget: Element }) => void }) {
  const owed = owedInWords(row.owed_now);
  return (
    <RowLink onClick={onOpen}>
      <span className="min-w-0 grow">
        <span className="flex items-baseline justify-between gap-3">
          <span data-shared-source className="min-w-0 text-body font-medium text-ink">
            {row.full_name}
          </span>
          <span className={`tabular shrink-0 text-subhead ${OWED_TONE[owed.kind]}`}>{owed.value}</span>
        </span>
        <span className="flex items-baseline justify-between gap-3 text-footnote text-ink-muted">
          <span>{row.missing ? MISSING[row.missing] : duties(row.duties) + ` in ${monthName(month)}`}</span>
          <span className="shrink-0">{owed.kind === "extra" ? "taken extra" : "owed now"}</span>
        </span>
        {row.missing ? null : (
          <span className="tabular mt-1 flex flex-wrap gap-x-4 text-footnote text-ink-muted">
            <span>Owed before {format(row.owed_before)}</span>
            <span>Earned {format(row.earned)}</span>
            <span>Paid {format(row.paid)}</span>
          </span>
        )}
      </span>
    </RowLink>
  );
}

function NameSalary({ salary, onDone }: { salary: OtherSalary; onDone: () => void }) {
  const men = useApiQuery<Man[]>("/salesmen");
  const refresh = useRefreshApi();
  const form = useForm({ salesman_id: "" });
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!form.values.salesman_id) return form.setError("salesman_id", "Choose who was paid.");
    setBusy(true);
    try {
      await api.patch(`/expenses/${salary.expense_id}/salesman`, form.values satisfies Schemas["ExpenseSalesman"]);
      onDone();
      notify.success("Added to the khata.");
      await refresh();
    } catch (error) {
      reportFailure(error, form, () => void submit());
    } finally {
      setBusy(false);
    }
  }

  if (men.isPending) return <Skeleton rows={1} />;
  if (!men.data) return <ErrorCard error={men.error} onRetry={() => void men.refetch()} />;
  return (
    <div className="flex flex-col gap-4">
      <ListRow label={salary.paid_to ?? salary.description} detail={businessDate(salary.business_date)} value={format(salary.amount)} />
      <SelectField
        form={form}
        name="salesman_id"
        label="Salesman"
        options={[{ value: "", label: "Choose…" }, ...men.data.map((man) => ({ value: man.id, label: man.full_name }))]}
        hint="The amount and the day stay as they are. You can only do this once: after that, reverse the payment and enter it again."
      />
      <Button variant="primary" block disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : "Add to the khata"}
      </Button>
    </div>
  );
}

/* --- one salesman ---------------------------------------------------------------------------- */

export function SalesmanScreen() {
  const { salesmanId = "" } = useParams();
  const navigate = useGo();
  const { me } = useSession();
  const [params, setParams] = useSearchParams();
  const asked = params.get("month") ?? undefined;
  const khata = useApiQuery<Schemas["SalesmanKhata"]>(`/salesmen/${salesmanId}/khata`);
  const attendance = useApiQuery<Month>("/attendance", asked ? { month: asked } : undefined, { keepPrevious: true });
  const shift = useApiQuery<Schemas["ShiftResponse"]>("/shifts/current", undefined, { absentOn: ["NO_OPEN_SHIFT"] });

  if (khata.isPending) {
    return (
      <>
        <ScreenTitle title="Khata" />
        <Skeleton rows={3} />
      </>
    );
  }
  if (!khata.data) {
    return (
      <>
        <ScreenTitle title="Khata" />
        <ErrorCard error={khata.error} onRetry={() => void khata.refetch()} />
      </>
    );
  }
  const { salesman, owed_now, missing, months, payments, truncated } = khata.data;
  const owed = owedInWords(owed_now);
  const month = attendance.data;

  return (
    <>
      <ScreenTitle title="Khata" subtitle={salesman.full_name} />
      <Arrive items="children" className="flex flex-col gap-6">
        <Card>
          <HeroFigure label={owed.label} className={OWED_TONE[owed.kind]}>
            {owed.value}
          </HeroFigure>
          <p className="mt-1 text-footnote text-ink-muted">
            {salesman.pay_amount === null ? "No pay set yet" : `${format(salesman.pay_amount)} for ${duties(salesman.per_duties ?? 0)}`}
            {salesman.starts_on ? ` · counted from ${businessDate(salesman.starts_on)}` : ""}
          </p>
          {missing ? (
            <div className="mt-3">
              <Notice>
                {missing === "no_starting_point" ? "Set the starting point first: the day to count from, and anything already owed on it." : `Nothing to show: ${MISSING[missing]}.`}
              </Notice>
              {satisfies(me.role, "admin") ? (
                <div className="mt-3">
                  <Button onClick={() => navigate("/admin/salesmen")}>Open Salesmen</Button>
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="mt-3">
            <CoverageLine coverage={khata.data} />
          </div>
          <div className="mt-4">
            {/* A payment belongs to a day, so it needs one open (§5.2). */}
            <Button
              variant="primary"
              block
              disabled={!shift.data}
              reason={shift.isPending ? undefined : "Open a shift first. A salary payment is recorded on a day."}
              onClick={() => navigate(`/shifts/${shift.data?.id}/expenses?salary=${salesman.id}`)}
            >
              Record salary
            </Button>
          </div>
        </Card>

        <section>
          <SectionLabel>Attendance</SectionLabel>
          {month ? (
            <Card className={attendance.isPlaceholderData ? "opacity-60" : ""}>
              <MonthBar month={asked ?? month.month} onMonth={(next) => setParams({ month: next }, { replace: true })} />
              <MonthCalendar month={month} salesmanId={salesman.id} />
              <MarkLegend />
            </Card>
          ) : attendance.isPending ? (
            <Skeleton rows={2} />
          ) : (
            <ErrorCard error={attendance.error} onRetry={() => void attendance.refetch()} />
          )}
        </section>

        {months.length ? (
          <section>
            <SectionLabel>Month by month</SectionLabel>
            <div className="flex flex-col gap-3">
              {months.map((entry) => (
                <KhataMonth key={entry.month} entry={entry} />
              ))}
            </div>
          </section>
        ) : null}

        <section>
          <SectionLabel>Salary paid</SectionLabel>
          {payments.length ? (
            <ListCard>
              {payments.map((payment) => (
                <ListRow
                  key={payment.expense_id}
                  label={businessDate(payment.business_date)}
                  detail={
                    <>
                      {payment.mode.replace("_", " ")} · {payment.description}
                      {payment.is_cancelled || payment.cancels_another ? (
                        <span className="mt-1 block">
                          <Pill>{payment.is_cancelled ? "cancelled" : "cancels an earlier payment"}</Pill>
                        </span>
                      ) : null}
                    </>
                  }
                  value={<Amount value={payment.amount} />}
                />
              ))}
            </ListCard>
          ) : (
            <Empty>No salary paid since the khata started.</Empty>
          )}
          {truncated ? <TruncationNotice count={payments.length} /> : null}
        </section>
      </Arrive>
    </>
  );
}

function KhataMonth({ entry }: { entry: Schemas["KhataMonthResponse"] }) {
  const line = (label: string, value: string | null, strong = false): ReactNode => (
    <ListRow label={label} strong={strong} value={value === null ? <span className="text-ink-muted">not known</span> : <Amount value={value} />} />
  );
  return (
    <Card>
      <h3 className="text-lead font-semibold text-ink">{monthName(entry.month)}</h3>
      <div className="mt-1">
        {line("Owed before", entry.owed_before)}
        {line(`Earned, ${duties(entry.duties)}`, entry.earned)}
        {line("Paid", entry.paid)}
        {line("Owed at the end", entry.owed_at_end, true)}
      </div>
    </Card>
  );
}

const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function MonthCalendar({ month, salesmanId }: { month: Month; salesmanId: string }) {
  const [year = 0, number = 1] = month.month.split("-").map(Number);
  const first = ((new Date(Date.UTC(year, number - 1, 1)).getUTCDay() + 6) % 7) + 1; // Monday is column 1
  const count = month.salesmen.find((man) => man.id === salesmanId)?.duties ?? 0;
  return (
    <>
      <p className="mb-2 text-center text-footnote text-ink-muted">{duties(count)}</p>
      <div aria-hidden className="grid grid-cols-7 text-center text-caption text-ink-muted">
        {WEEK.map((name) => (
          <span key={name}>{name}</span>
        ))}
      </div>
      <ol className="mt-1 grid grid-cols-7 gap-y-1">
        {month.days.map((day, index) => (
          <li key={day.business_date} className="flex flex-col items-center py-1" style={index === 0 ? ({ gridColumnStart: first } as CSSProperties) : undefined}>
            <span className="tabular text-callout text-ink">{Number(day.business_date.slice(8))}</span>
            <Mark kind={markOf(day, salesmanId)} />
          </li>
        ))}
      </ol>
    </>
  );
}
