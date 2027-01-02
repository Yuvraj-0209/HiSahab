/* Who was on duty: a list to tick (CLAUDE.md §6.13).
 *
 * Nothing arrives ticked. A duty is pay, and a name ticked in advance is a duty nobody checked. */

import { useApiQuery } from "../api/queries";
import type { Schemas } from "../api/types";
import { crewToOffer } from "../lib/attendance";
import { businessDateShort } from "../lib/time";
import { Button } from "./primitives";
import { Tick } from "./Tick";

export interface CrewPickerProps {
  men: { id: string; full_name: string; is_active: boolean }[];
  chosen: ReadonlySet<string>;
  onChange: (chosen: Set<string>) => void;
}

export function CrewPicker({ men, chosen, onChange }: CrewPickerProps) {
  function toggle(id: string, on: boolean) {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    onChange(next);
  }
  return (
    <div className="grid grid-cols-2 gap-2">
      {men.map((man) => (
        <label key={man.id} className="flex min-h-12 cursor-pointer items-center gap-3 rounded-[var(--radius-control)] border border-hairline bg-surface px-3.5 py-2.5">
          <Tick checked={chosen.has(man.id)} onChange={(event) => toggle(man.id, event.target.checked)} />
          <span className="min-w-0 text-body break-words text-ink">
            {man.full_name}
            {man.is_active ? null : <span className="block text-caption text-ink-muted">has left</span>}
          </span>
        </label>
      ))}
    </div>
  );
}

/** "Same as 22 Dec": ticks the crew from two days before, because crews alternate. A tap, so it is
 * still somebody's answer. */
export function SameCrew({ date, men, onChoose }: { date: string; men: CrewPickerProps["men"]; onChoose: (chosen: Set<string>) => void }) {
  const recent = useApiQuery<Schemas["CrewDay"][]>("/attendance/recent", { before: date }, { enabled: date !== "" });
  const offer = crewToOffer(recent.data ?? [], date);
  const crew = offer ? men.filter((man) => man.is_active && offer.present.includes(man.id)) : [];
  if (!offer || !crew.length) return null;
  const { day, month } = businessDateShort(offer.business_date);
  return (
    <div>
      <Button onClick={() => onChoose(new Set(crew.map((man) => man.id)))}>
        Same as {day} {month}
      </Button>
      <p className="mt-1 text-footnote text-ink-muted">{crew.map((man) => man.full_name).join(", ")}</p>
    </div>
  );
}
