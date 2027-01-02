"""Attendance, and what each salesman is owed (CLAUDE.md §6.13).

    owed = starting balance + Σ earned per month − Σ salary expenses with his id on them

Computed on every read and stored nowhere (§6.6). No FastAPI here; every refusal is an `AppError`.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import Decimal
from fractions import Fraction
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session, aliased

from app.core.errors import AppError
from app.models.expense import Expense
from app.models.expense_category import ExpenseCategory
from app.models.salesman import Salesman, SalesmanDuty, SalesmanOpeningBalance, SalesmanPayRate
from app.models.shift import Shift

ZERO = Decimal("0.00")


# --- salesmen ------------------------------------------------------------------


def resolve(db: Session, *, salesman_id: UUID, outlet_id: UUID) -> Salesman:
    """404 for another outlet's man, so his existence is not leaked across tenants."""
    row = db.get(Salesman, salesman_id)
    if row is None or row.outlet_id != outlet_id:
        raise AppError(status_code=404, code="SALESMAN_NOT_FOUND", detail="No salesman with that id.")
    return row


def everyone(db: Session, *, outlet_id: UUID) -> Sequence[Salesman]:
    return (
        db.execute(
            select(Salesman).where(Salesman.outlet_id == outlet_id).order_by(func.lower(Salesman.full_name))
        )
        .scalars()
        .all()
    )


def rates(db: Session, salesman_ids: Collection[UUID]) -> dict[UUID, list[SalesmanPayRate]]:
    """Each man's rates, the one that wins first: latest date, then last entered (§5.2b)."""
    found: dict[UUID, list[SalesmanPayRate]] = defaultdict(list)
    for row in db.execute(
        select(SalesmanPayRate)
        .where(SalesmanPayRate.salesman_id.in_(salesman_ids))
        .order_by(
            SalesmanPayRate.effective_from.desc(), SalesmanPayRate.created_at.desc(), SalesmanPayRate.id.desc()
        )
    ).scalars():
        found[row.salesman_id].append(row)
    return found


def rate_on(newest_first: Iterable[SalesmanPayRate], on: date) -> SalesmanPayRate | None:
    return next((rate for rate in newest_first if rate.effective_from <= on), None)


def starting_points(db: Session, salesman_ids: Collection[UUID]) -> dict[UUID, SalesmanOpeningBalance]:
    """The live starting balance per man: not a reversal, and not reversed (§5.2)."""
    undo = aliased(SalesmanOpeningBalance)
    rows = db.execute(
        select(SalesmanOpeningBalance).where(
            SalesmanOpeningBalance.salesman_id.in_(salesman_ids),
            SalesmanOpeningBalance.reverses_id.is_(None),
            ~select(undo.id).where(undo.reverses_id == SalesmanOpeningBalance.id).exists(),
        )
    ).scalars()
    return {row.salesman_id: row for row in rows}


# --- attendance ----------------------------------------------------------------


@dataclass(frozen=True)
class DutyChange:
    """One row written, for the caller to audit. `was` is None when it is new."""

    row: SalesmanDuty
    name: str
    was: bool | None


def _duties_on(db: Session, *, outlet_id: UUID, on: date) -> dict[UUID, SalesmanDuty]:
    rows = db.execute(
        select(SalesmanDuty)
        .join(Salesman, Salesman.id == SalesmanDuty.salesman_id)
        .where(Salesman.outlet_id == outlet_id, SalesmanDuty.business_date == on)
    ).scalars()
    return {row.salesman_id: row for row in rows}


def mark_day(
    db: Session,
    *,
    outlet_id: UUID,
    on: date,
    present: Collection[UUID],
    actor_id: UUID,
    opening: bool = False,
    has_reason: bool = False,
) -> list[DutyChange]:
    """Say who was on duty on a date. Writes a row for every active man, so "off" is an answer.

    `opening` is a shift being opened: active men only, and it *adds* to the day, because a second
    shift on one date does not undo the first. Otherwise `present` is the whole answer, and changing
    a day that already has one needs a reason.
    """
    men = {man.id: man for man in everyone(db, outlet_id=outlet_id)}
    for salesman_id in present:
        if salesman_id not in men:
            raise AppError(status_code=404, code="SALESMAN_NOT_FOUND", detail="No salesman with that id.")
        if opening and not men[salesman_id].is_active:
            raise AppError(
                status_code=409,
                code="SALESMAN_INACTIVE",
                detail=f"{men[salesman_id].full_name} has been switched off. An admin can bring him back.",
            )

    already = _duties_on(db, outlet_id=outlet_id, on=on)
    wanted: dict[UUID, bool] = {}
    for man in men.values():
        if opening and man.id in already:
            wanted[man.id] = already[man.id].is_present or man.id in present
        elif man.is_active or man.id in already or man.id in present:
            wanted[man.id] = man.id in present

    # A man added since the day was marked, and still off, is not a change to the answer.
    changing = {
        key: value
        for key, value in wanted.items()
        if (key not in already and (value or not already)) or (key in already and already[key].is_present != value)
    }
    if already and changing and not opening and not has_reason:
        raise AppError(
            status_code=422,
            code="ATTENDANCE_REASON_REQUIRED",
            detail="This day was already marked. Say why it is changing.",
        )

    changes: list[DutyChange] = []
    for salesman_id, value in changing.items():
        row = already.get(salesman_id)
        was = row.is_present if row is not None else None
        if row is None:
            row = SalesmanDuty(
                salesman_id=salesman_id, business_date=on, is_present=value, created_by=actor_id
            )
            db.add(row)
        else:
            row.is_present = value
        changes.append(DutyChange(row=row, name=men[salesman_id].full_name, was=was))
    db.flush()
    return changes


def duty_snapshot(change: DutyChange, value: bool) -> dict[str, object]:
    return {
        "salesman_id": change.row.salesman_id,
        "full_name": change.name,
        "business_date": change.row.business_date,
        "is_present": value,
    }


def drop_duties_with_last_shift(db: Session, *, shift: Shift) -> list[str]:
    """A date's only shift is being voided, so nobody worked it. Returns who had been marked.

    Deleted rather than marked absent: a day that did not trade is not a day they were off. The
    void's audit row carries the names (§6.8, §6.13).
    """
    another = db.execute(
        select(Shift.id)
        .where(
            Shift.outlet_id == shift.outlet_id,
            Shift.business_date == shift.business_date,
            Shift.id != shift.id,
        )
        .limit(1)
    ).scalar_one_or_none()
    if another is not None:
        return []
    duties = _duties_on(db, outlet_id=shift.outlet_id, on=shift.business_date)
    names = {man.id: man.full_name for man in everyone(db, outlet_id=shift.outlet_id)}
    present = sorted(names[key] for key, row in duties.items() if row.is_present)
    for row in duties.values():
        db.delete(row)
    return present


def entered_dates(db: Session, *, outlet_id: UUID, since: date | None = None, until: date | None = None) -> set[date]:
    """Business dates with a shift. A date the outlet was shut has none (§6.5)."""
    statement = select(Shift.business_date).where(Shift.outlet_id == outlet_id).distinct()
    if since is not None:
        statement = statement.where(Shift.business_date >= since)
    if until is not None:
        statement = statement.where(Shift.business_date <= until)
    return set(db.execute(statement).scalars())


def marked_dates(
    db: Session, *, outlet_id: UUID, since: date | None = None, until: date | None = None
) -> dict[date, set[UUID]]:
    """Every marked date, with who was present. Marked means somebody answered (§6.13)."""
    statement = (
        select(SalesmanDuty.business_date, SalesmanDuty.salesman_id, SalesmanDuty.is_present)
        .join(Salesman, Salesman.id == SalesmanDuty.salesman_id)
        .where(Salesman.outlet_id == outlet_id)
    )
    if since is not None:
        statement = statement.where(SalesmanDuty.business_date >= since)
    if until is not None:
        statement = statement.where(SalesmanDuty.business_date <= until)
    found: dict[date, set[UUID]] = {}
    for day, salesman_id, is_present in db.execute(statement):
        found.setdefault(day, set())
        if is_present:
            found[day].add(salesman_id)
    return found


def entered_up_to(db: Session, *, outlet_id: UUID) -> date | None:
    return db.execute(
        select(func.max(Shift.business_date)).where(Shift.outlet_id == outlet_id)
    ).scalar_one()


# --- months --------------------------------------------------------------------


def month_start(day: date) -> date:
    return day.replace(day=1)


def next_month(start: date) -> date:
    return (start + timedelta(days=32)).replace(day=1)


def month_label(start: date) -> str:
    return f"{start:%Y-%m}"


# --- the khata -----------------------------------------------------------------


@dataclass(frozen=True)
class Payment:
    expense_id: UUID
    shift_id: UUID
    business_date: date
    amount: Decimal
    mode: str
    description: str
    reverses_id: UUID | None


@dataclass
class KhataMonth:
    start: date
    owed_before: Decimal | None
    duties: int
    earned: Decimal | None
    paid: Decimal
    owed_at_end: Decimal | None


@dataclass
class Khata:
    salesman: Salesman
    opening: SalesmanOpeningBalance | None
    months: list[KhataMonth] = field(default_factory=list)  # oldest first
    payments: list[Payment] = field(default_factory=list)  # newest first
    # Duties in months before the khata starts, or for a man with no starting point.
    uncounted: dict[date, int] = field(default_factory=dict)

    @property
    def owed_now(self) -> Decimal | None:
        if self.opening is None:
            return None
        return self.months[-1].owed_at_end if self.months else self.opening.amount


def earned_for(days: Iterable[date], newest_first: Sequence[SalesmanPayRate]) -> Decimal | None:
    """One month's earnings: added exactly, rounded once to the whole rupee.

    `Fraction`, because 14,000 ÷ 15 has no exact decimal and rounding each duty makes fifteen of
    them ₹13,999.95. None when any duty has no rate: unknown, never free (§6.13).
    """
    total = Fraction(0)
    for day in days:
        rate = rate_on(newest_first, day)
        if rate is None:
            return None
        total += Fraction(rate.pay_amount) / rate.per_duties
    return Decimal(math.floor(total + Fraction(1, 2))).quantize(ZERO)


def _payments(db: Session, salesman_ids: Collection[UUID]) -> dict[UUID, list[Payment]]:
    """Every expense with a salesman on it, newest first. Reversals included: they net out (§6.6)."""
    found: dict[UUID, list[Payment]] = defaultdict(list)
    for expense, day in db.execute(
        select(Expense, Shift.business_date)
        .join(Shift, Shift.id == Expense.shift_id)
        .where(Expense.salesman_id.in_(salesman_ids))
        .order_by(Shift.business_date.desc(), Expense.created_at.desc(), Expense.id.desc())
    ):
        found[expense.salesman_id].append(
            Payment(
                expense_id=expense.id,
                shift_id=expense.shift_id,
                business_date=day,
                amount=expense.amount,
                mode=expense.mode,
                description=expense.description,
                reverses_id=expense.reverses_id,
            )
        )
    return found


def khatas(db: Session, men: Sequence[Salesman]) -> list[Khata]:
    ids = [man.id for man in men]
    openings, pay, payments = starting_points(db, ids), rates(db, ids), _payments(db, ids)
    duties: dict[UUID, list[date]] = defaultdict(list)
    for salesman_id, day in db.execute(
        select(SalesmanDuty.salesman_id, SalesmanDuty.business_date).where(
            SalesmanDuty.salesman_id.in_(ids), SalesmanDuty.is_present.is_(True)
        )
    ):
        duties[salesman_id].append(day)
    return [
        _khata(man, openings.get(man.id), duties[man.id], payments[man.id], pay[man.id]) for man in men
    ]


def _khata(
    man: Salesman,
    opening: SalesmanOpeningBalance | None,
    duties: list[date],
    payments: list[Payment],
    pay: list[SalesmanPayRate],
) -> Khata:
    khata = Khata(salesman=man, opening=opening, payments=payments)
    counted: dict[date, list[date]] = defaultdict(list)
    for day in duties:
        if opening is None or day < opening.as_of_date:
            khata.uncounted[month_start(day)] = khata.uncounted.get(month_start(day), 0) + 1
        else:
            counted[month_start(day)].append(day)
    if opening is None:
        return khata

    paid: dict[date, Decimal] = defaultdict(lambda: ZERO)
    for payment in payments:
        if payment.business_date >= opening.as_of_date:
            paid[month_start(payment.business_date)] += payment.amount

    month = month_start(opening.as_of_date)
    last = max([month, *counted, *paid])
    owed: Decimal | None = opening.amount
    while month <= last:
        earned = earned_for(counted.get(month, ()), pay)
        before = owed
        owed = None if before is None or earned is None else before + earned - paid.get(month, ZERO)
        khata.months.append(
            KhataMonth(
                start=month,
                owed_before=before,
                duties=len(counted.get(month, ())),
                earned=earned,
                paid=paid.get(month, ZERO),
                owed_at_end=owed,
            )
        )
        month = next_month(month)
    return khata


def other_salaries(db: Session, *, outlet_id: UUID, month: date) -> list[tuple[Expense, date]]:
    """Live salary expenses in a month with no salesman on them: a cleaner's, or one not named yet."""
    undo = aliased(Expense)
    return [
        (expense, day)
        for expense, day in db.execute(
            select(Expense, Shift.business_date)
            .join(Shift, Shift.id == Expense.shift_id)
            .join(ExpenseCategory, ExpenseCategory.id == Expense.category_id)
            .where(
                Shift.outlet_id == outlet_id,
                Shift.business_date >= month,
                Shift.business_date < next_month(month),
                ExpenseCategory.is_salary.is_(True),
                Expense.salesman_id.is_(None),
                Expense.reverses_id.is_(None),
                ~select(undo.id).where(undo.reverses_id == Expense.id).exists(),
            )
            .order_by(Shift.business_date, Expense.created_at, Expense.id)
        )
    ]


# --- paying him ----------------------------------------------------------------


def payee(
    db: Session, *, outlet_id: UUID, category: ExpenseCategory, salesman_id: UUID | None, paid_to: str | None
) -> tuple[UUID | None, str | None]:
    """Who a new expense went to. A salesman's own name becomes `paid_to`, so every list reads alike.

    A man switched off may still be paid, as a deactivated customer may still repay (§5.1).
    """
    if salesman_id is not None:
        if not category.is_salary:
            raise AppError(
                status_code=422,
                code="SALESMAN_NEEDS_A_SALARY",
                detail=f"{category.display_name} is not a salary category, so it cannot go on a salesman's khata.",
            )
        man = resolve(db, salesman_id=salesman_id, outlet_id=outlet_id)
        return man.id, man.full_name
    if category.is_salary and not (paid_to or "").strip():
        raise AppError(
            status_code=422,
            code="SALARY_NEEDS_A_NAME",
            detail="Choose the salesman, or write who was paid.",
        )
    return None, paid_to
