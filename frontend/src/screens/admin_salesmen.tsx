/* Admin: the salesmen, what they are paid, and where each khata starts (CLAUDE.md §5.2b, §6.13).
 *
 * Not the Users screen: a salesman has no login. Pay is kept as two numbers, ₹14,000 for 15 duties,
 * because what one duty comes to has no exact figure. */

import { useState } from "react";
import { api } from "../api/client";
import { useApiQuery } from "../api/queries";
import type { Schemas } from "../api/types";
import { format } from "../lib/money";
import { businessDate, todayAtOutlet } from "../lib/time";
import { CheckboxField, TextField, useForm } from "../ui/form";
import { Button, Empty, ErrorCard, ListRow } from "../ui/primitives";
import { ReversalForm } from "../ui/reversal";
import { Sheet } from "../ui/Sheet";
import { ActivePill, AddAction, AdminCard, AdminGrid, AdminList, Fields, SaveButton, useSave } from "./admin";

type Man = Schemas["SalesmanResponse"];
type Open = { kind: "new" } | { kind: "edit" | "pay" | "start"; man: Man };

const TITLES = { new: "New salesman", edit: "Edit salesman", pay: "Pay", start: "Where the khata starts" };
const whole = (text: string) => (/^\d{1,3}$/.test(text.trim()) && Number(text) > 0 ? Number(text) : null);

export function SalesmenScreen() {
  const men = useApiQuery<Man[]>("/salesmen");
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const man = open && open.kind !== "new" ? open.man : null;

  return (
    <>
      <AddAction onClick={() => setOpen({ kind: "new" })} />
      <AdminList title="Salesmen" query={men}>
        {(rows) => (
          <div className="flex flex-col gap-3">
            <p className="text-footnote text-ink-muted">Everyone who does duties. They need no login. Managers can see this. Only an admin can change it.</p>
            {rows.length ? (
              <AdminGrid>
                {rows.map((row) => (
                  <AdminCard
                    key={row.id}
                    title={row.full_name}
                    caption={row.phone ?? undefined}
                    status={<ActivePill active={row.is_active} inactiveLabel="has left" />}
                    onEdit={() => setOpen({ kind: "edit", man: row })}
                    extra={
                      <>
                        <Button size="sm" block onClick={() => setOpen({ kind: "pay", man: row })}>
                          Pay
                        </Button>
                        <Button size="sm" block onClick={() => setOpen({ kind: "start", man: row })}>
                          Khata start
                        </Button>
                      </>
                    }
                  >
                    <ListRow label="Pay" value={row.pay_amount === null ? <span className="t-absent">none yet</span> : `${format(row.pay_amount)} for ${row.per_duties} duties`} />
                    <ListRow
                      label="Khata starts"
                      value={row.starts_on === null ? <span className="t-absent">not set</span> : businessDate(row.starts_on)}
                      detail={row.starts_on === null ? "Until you set it, nobody can see what is owed" : undefined}
                    />
                    {row.starts_on === null ? null : <ListRow label="Owed on that day" value={format(row.owed_at_start)} />}
                  </AdminCard>
                ))}
              </AdminGrid>
            ) : (
              <Empty>No salesmen yet. Add each man who does duties.</Empty>
            )}
          </div>
        )}
      </AdminList>
      <Sheet open={open !== null} onClose={close} title={open ? TITLES[open.kind] : ""} subtitle={man?.full_name}>
        {open?.kind === "new" ? <NewSalesman last={men.data?.find((row) => row.pay_amount !== null) ?? null} onDone={close} /> : null}
        {open?.kind === "edit" ? <EditSalesman man={open.man} onDone={close} /> : null}
        {open?.kind === "pay" ? <Pay man={open.man} onDone={close} /> : null}
        {open?.kind === "start" ? <Start man={open.man} onDone={close} /> : null}
      </Sheet>
    </>
  );
}

const OWED_HINT = "0 if you checked and nothing was owed. A minus figure if extra was already taken, such as -2000.";

function NewSalesman({ last, onDone }: { last: Man | null; onDone: () => void }) {
  const { busy, save } = useSave();
  // The pay of somebody already on the list, because most are paid alike. The first one is typed.
  const form = useForm({
    full_name: "", phone: "", pay_amount: last?.pay_amount ?? "", per_duties: last?.per_duties ? String(last.per_duties) : "",
    starts_on: last?.starts_on ?? "", owed_at_start: "",
  });
  function submit() {
    const { owed_at_start, per_duties, phone, ...rest } = form.values;
    const duties = whole(per_duties);
    if (duties === null) return form.setError("per_duties", "A whole number of duties.");
    if (!rest.starts_on) return form.setError("starts_on", "Choose the day the khata starts.");
    const body: Schemas["SalesmanCreate"] = {
      ...rest,
      per_duties: duties,
      ...(phone.trim() ? { phone } : {}),
      ...(owed_at_start.trim() ? { owed_at_start: owed_at_start.trim() } : {}),
    };
    void save(form, () => api.post("/salesmen", body), onDone, "Salesman added.");
  }
  return (
    <Fields>
      <TextField form={form} name="full_name" label="Name" required />
      <TextField form={form} name="phone" label="Phone (optional)" type="tel" inputMode="tel" />
      <div className="grid grid-cols-2 gap-3">
        <TextField form={form} name="pay_amount" label="Pay" inputMode="decimal" required />
        <TextField form={form} name="per_duties" label="For how many duties" inputMode="numeric" required />
      </div>
      <TextField form={form} name="starts_on" label="Count the khata from" type="date" max={todayAtOutlet()} required hint="Duties and salary from this day on are counted. The 1st of a month is easiest." />
      <TextField form={form} name="owed_at_start" label="Already owed on that day" hint={`Leave it blank if you do not know yet. ${OWED_HINT}`} />
      <SaveButton busy={busy} creating onClick={submit} label="Add salesman" />
    </Fields>
  );
}

function EditSalesman({ man, onDone }: { man: Man; onDone: () => void }) {
  const { busy, save } = useSave();
  const form = useForm({ full_name: man.full_name, phone: man.phone ?? "", is_active: man.is_active });
  function submit() {
    const body = form.changes() as Schemas["SalesmanUpdate"];
    if (!Object.keys(body).length) return onDone();
    void save(form, () => api.patch(`/salesmen/${man.id}`, body), onDone);
  }
  return (
    <Fields>
      <TextField form={form} name="full_name" label="Name" required />
      <TextField form={form} name="phone" label="Phone (optional)" type="tel" inputMode="tel" />
      <CheckboxField form={form} name="is_active" label="Works here" hint="Switched off, the name is not offered when a day is opened. Past duties and anything owed stay." />
      <SaveButton busy={busy} creating={false} onClick={submit} />
    </Fields>
  );
}

function Pay({ man, onDone }: { man: Man; onDone: () => void }) {
  const { busy, save } = useSave();
  const history = useApiQuery<Schemas["PayRateResponse"][]>(`/salesmen/${man.id}/pay-rates`);
  const form = useForm({ pay_amount: "", per_duties: man.per_duties === null ? "" : String(man.per_duties), effective_from: todayAtOutlet() });
  function submit() {
    const duties = whole(form.values.per_duties);
    if (duties === null) return form.setError("per_duties", "A whole number of duties.");
    const body: Schemas["PayRateCreate"] = { ...form.values, per_duties: duties };
    void save(form, () => api.post(`/salesmen/${man.id}/pay-rates`, body), onDone, "Pay saved.");
  }
  return (
    <Fields>
      <div className="grid grid-cols-2 gap-3">
        <TextField form={form} name="pay_amount" label="New pay" inputMode="decimal" required />
        <TextField form={form} name="per_duties" label="For how many duties" inputMode="numeric" required />
      </div>
      <TextField form={form} name="effective_from" label="Applies from" type="date" required hint="Duties before this day keep the pay they had." />
      <SaveButton busy={busy} creating onClick={submit} label="Save the pay" />
      {history.isError ? (
        <ErrorCard error={history.error} onRetry={() => void history.refetch()} />
      ) : (
        <div>
          {(history.data ?? []).map((rate) => (
            <ListRow key={rate.id} label={`From ${businessDate(rate.effective_from)}`} value={`${format(rate.pay_amount)} for ${rate.per_duties}`} />
          ))}
        </div>
      )}
    </Fields>
  );
}

function Start({ man, onDone }: { man: Man; onDone: () => void }) {
  return man.starts_on === null || man.owed_at_start === null ? (
    <SetStart man={man} onDone={onDone} />
  ) : (
    <CorrectStart man={man} startsOn={man.starts_on} owed={man.owed_at_start} onDone={onDone} />
  );
}

function SetStart({ man, onDone }: { man: Man; onDone: () => void }) {
  const { busy, save } = useSave();
  const form = useForm({ as_of_date: "", amount: "" });
  function submit() {
    if (!form.values.as_of_date) return form.setError("as_of_date", "Choose the day the khata starts.");
    if (!form.values.amount.trim()) return form.setError("amount", "Enter a figure. Type 0 if nothing was owed.");
    void save(form, () => api.post(`/salesmen/${man.id}/opening-balance`, form.values satisfies Schemas["StartingBalanceCreate"]), onDone, "Starting point saved.");
  }
  return (
    <Fields>
      <TextField form={form} name="as_of_date" label="Count the khata from" type="date" max={todayAtOutlet()} required hint="Duties and salary from this day on are counted." />
      <TextField form={form} name="amount" label="Already owed on that day" required hint={OWED_HINT} />
      <SaveButton busy={busy} creating onClick={submit} label="Save the starting point" />
    </Fields>
  );
}

function CorrectStart({ man, startsOn, owed, onDone }: { man: Man; startsOn: string; owed: string; onDone: () => void }) {
  const form = useForm({ as_of_date: startsOn, amount: owed });
  return (
    <ReversalForm
      path={`/salesmen/${man.id}/opening-balance/reversals`}
      amount={owed}
      description={`Owed to ${man.full_name} on ${businessDate(startsOn)}`}
      correction={{
        fields: (
          <>
            <TextField form={form} name="as_of_date" label="Count the khata from" type="date" max={todayAtOutlet()} required />
            <TextField form={form} name="amount" label="Already owed on that day" required hint={OWED_HINT} />
          </>
        ),
        body: () =>
          form.values.amount.trim() && form.values.as_of_date
            ? ({ replacement_amount: form.values.amount.trim(), replacement_as_of_date: form.values.as_of_date } satisfies Omit<Schemas["StartingBalanceReversal"], "reason">)
            : "Enter both the day and the figure. Type 0 if nothing was owed.",
      }}
      onDone={onDone}
    />
  );
}
