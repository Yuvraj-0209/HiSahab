"""Salesmen, their pay, and the khata of what each is owed (CLAUDE.md §5.2b, §6.13, §8).

Managers read all of it; only an admin changes the list, a rate or a starting balance. What a man
was *paid* is not written here: it is a salary expense, recorded with the others.
"""

from __future__ import annotations

import logging
from datetime import date
from decimal import Decimal
from enum import StrEnum
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, condecimal
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import Actor, require_role
from app.api.v1.attendance import MONTH_PATTERN, days_missing, parse_month
from app.core import idempotency
from app.core.audit import AuditAction
from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.roles import Role
from app.db.session import get_db
from app.models.salesman import Salesman, SalesmanOpeningBalance, SalesmanPayRate
from app.services import audit
from app.services import salesmen as salesman_service
from app.services.cash import append_reversal
from app.services.shifts import outlet_today

logger = logging.getLogger(__name__)

router = APIRouter(tags=["salesmen"])

# A khata is a walk from its starting balance, so it is capped rather than paged (§13.31). The
# totals are worked out over every payment; only the list is cut.
_MAX_PAYMENTS = 200

NameValue = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
PhoneValue = Annotated[str, StringConstraints(strip_whitespace=True, max_length=20)]
ReasonValue = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=500)]
PayValue = condecimal(max_digits=9, decimal_places=2, gt=0)
# Any sign: a man may start having taken more than he had earned.
BalanceValue = condecimal(max_digits=10, decimal_places=2)
DutiesValue = Annotated[int, Field(gt=0, le=366)]


# --- schemas -----------------------------------------------------------------


class SalesmanResponse(BaseModel):
    id: UUID
    full_name: str
    phone: str | None
    is_active: bool
    # Today's rate. None when none is in effect yet.
    pay_amount: Decimal | None
    per_duties: int | None
    # None means nobody has entered a starting point, which is not the same as ₹0 (§6.8).
    starts_on: date | None
    owed_at_start: Decimal | None


class SalesmanCreate(BaseModel):
    """One form: his pay applies from the day his khata starts."""

    model_config = ConfigDict(extra="forbid")

    full_name: NameValue
    phone: PhoneValue | None = None
    pay_amount: PayValue
    per_duties: DutiesValue
    starts_on: date
    # Left out, he has no khata yet. ₹0 is an answer: somebody checked and he was square.
    owed_at_start: BalanceValue | None = None


class SalesmanUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    full_name: NameValue | None = None
    phone: PhoneValue | None = None
    is_active: bool | None = None


class PayRateCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pay_amount: PayValue
    per_duties: DutiesValue
    effective_from: date


class PayRateResponse(PayRateCreate):
    id: UUID


class StartingBalanceCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    as_of_date: date
    amount: BalanceValue


class StartingBalanceReversal(BaseModel):
    """The date may be corrected too: no entry is refused for being before it, only left uncounted."""

    model_config = ConfigDict(extra="forbid")

    reason: ReasonValue
    replacement_amount: BalanceValue | None = None
    replacement_as_of_date: date | None = None


class Missing(StrEnum):
    """Why a khata has no figure. A screen must say which, and never ₹0."""

    no_starting_point = "no_starting_point"
    no_pay_rate = "no_pay_rate"
    starts_later = "starts_later"


class KhataRow(BaseModel):
    salesman_id: UUID
    full_name: str
    is_active: bool
    duties: int
    owed_before: Decimal | None
    earned: Decimal | None
    paid: Decimal | None
    owed_at_end: Decimal | None
    owed_now: Decimal | None = Field(description="Everything entered so far, whatever month is shown.")
    missing: Missing | None


class OtherSalary(BaseModel):
    expense_id: UUID
    shift_id: UUID
    business_date: date
    amount: Decimal
    mode: str
    paid_to: str | None
    description: str


class Coverage(BaseModel):
    """What the figures rest on. Shown beside them, always (§6.13, §14)."""

    entered_up_to: date | None
    days_not_entered: int
    unmarked_days: int = Field(description="Entered days since the khata starts that nobody marked.")


class KhataPage(Coverage):
    month: str
    rows: list[KhataRow]
    # None when any man's figure is unknown: a partial total would look like a whole one (§13.21).
    owed_now_total: Decimal | None
    other_salaries: list[OtherSalary]


class KhataMonthResponse(BaseModel):
    month: str
    owed_before: Decimal | None
    duties: int
    earned: Decimal | None
    paid: Decimal
    owed_at_end: Decimal | None


class PaymentResponse(BaseModel):
    expense_id: UUID
    shift_id: UUID
    business_date: date
    amount: Decimal
    mode: str
    description: str
    is_cancelled: bool
    cancels_another: bool


class SalesmanKhata(Coverage):
    salesman: SalesmanResponse
    owed_now: Decimal | None
    missing: Missing | None
    months: list[KhataMonthResponse]
    payments: list[PaymentResponse]
    truncated: bool


# --- helpers -----------------------------------------------------------------


def _responses(db: Session, men: list[Salesman], *, today: date) -> list[SalesmanResponse]:
    ids = [man.id for man in men]
    rates, starts = salesman_service.rates(db, ids), salesman_service.starting_points(db, ids)
    out: list[SalesmanResponse] = []
    for man in men:
        rate, start = salesman_service.rate_on(rates[man.id], today), starts.get(man.id)
        out.append(
            SalesmanResponse(
                id=man.id,
                full_name=man.full_name,
                phone=man.phone,
                is_active=man.is_active,
                pay_amount=rate.pay_amount if rate else None,
                per_duties=rate.per_duties if rate else None,
                starts_on=start.as_of_date if start else None,
                owed_at_start=start.amount if start else None,
            )
        )
    return out


def _snapshot(man: Salesman) -> dict[str, object]:
    return {"full_name": man.full_name, "phone": man.phone, "is_active": man.is_active}


def _balance_snapshot(row: SalesmanOpeningBalance) -> dict[str, object]:
    return {"salesman_id": row.salesman_id, "as_of_date": row.as_of_date, "amount": row.amount}


def _refuse_duplicate(db: Session, *, outlet_id: UUID, name: str, but: UUID | None = None) -> None:
    clash = db.execute(
        select(Salesman.id).where(
            Salesman.outlet_id == outlet_id, func.lower(Salesman.full_name) == name.lower()
        )
    ).scalar_one_or_none()
    if clash is not None and clash != but:
        raise AppError(
            status_code=409,
            code="SALESMAN_EXISTS",
            detail=f"{name} is already on the list. If he came back, switch him on again.",
        )


def _refuse_future(day: date, settings: Settings) -> None:
    if day > outlet_today(settings.TZ_DISPLAY):
        raise AppError(
            status_code=422,
            code="BUSINESS_DATE_IN_FUTURE",
            detail="That date has not happened yet. A starting balance says what was owed on a past day.",
        )


def _coverage(
    db: Session, *, outlet_id: UUID, today: date, starts: list[date]
) -> dict[str, Any]:
    last = salesman_service.entered_up_to(db, outlet_id=outlet_id)
    unmarked = 0
    if starts:
        since = min(starts)
        unmarked = len(
            salesman_service.entered_dates(db, outlet_id=outlet_id, since=since)
            - salesman_service.marked_dates(db, outlet_id=outlet_id, since=since).keys()
        )
    return {"entered_up_to": last, "days_not_entered": days_missing(last, today), "unmarked_days": unmarked}


def _missing(khata: salesman_service.Khata) -> Missing | None:
    if khata.opening is None:
        return Missing.no_starting_point
    return Missing.no_pay_rate if khata.owed_now is None else None


def _row(khata: salesman_service.Khata, month: date) -> KhataRow:
    """One man's line for one month. A month past his last entry carries his balance unchanged."""
    common = {
        "salesman_id": khata.salesman.id,
        "full_name": khata.salesman.full_name,
        "is_active": khata.salesman.is_active,
        "owed_now": khata.owed_now,
    }
    found = next((m for m in khata.months if m.start == month), None)
    if found is not None:
        return KhataRow(
            **common, duties=found.duties, owed_before=found.owed_before, earned=found.earned,
            paid=found.paid, owed_at_end=found.owed_at_end, missing=_missing(khata),
        )
    if khata.opening is None or month < khata.months[0].start:
        return KhataRow(
            **common, duties=khata.uncounted.get(month, 0), owed_before=None, earned=None, paid=None,
            owed_at_end=None, missing=_missing(khata) or Missing.starts_later,
        )
    zero = salesman_service.ZERO
    return KhataRow(
        **common, duties=0, owed_before=khata.owed_now, earned=zero, paid=zero,
        owed_at_end=khata.owed_now, missing=_missing(khata),
    )


# --- the list ----------------------------------------------------------------


@router.get("/salesmen", response_model=list[SalesmanResponse])
def list_salesmen(
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> list[SalesmanResponse]:
    """Everyone, switched off or not: a past day may name a man who has since left."""
    men = list(salesman_service.everyone(db, outlet_id=actor.outlet_id))
    return _responses(db, men, today=outlet_today(settings.TZ_DISPLAY))


@router.post("/salesmen", response_model=SalesmanResponse, status_code=201)
def create_salesman(
    payload: SalesmanCreate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> SalesmanResponse:
    _refuse_duplicate(db, outlet_id=actor.outlet_id, name=payload.full_name)
    if payload.owed_at_start is not None:
        _refuse_future(payload.starts_on, settings)
    man = Salesman(
        outlet_id=actor.outlet_id,
        full_name=payload.full_name,
        phone=payload.phone or None,
        created_by=actor.user.id,
    )
    db.add(man)
    db.flush()
    db.add(
        SalesmanPayRate(
            salesman_id=man.id,
            pay_amount=payload.pay_amount,
            per_duties=payload.per_duties,
            effective_from=payload.starts_on,
            entered_by=actor.user.id,
            created_by=actor.user.id,
        )
    )
    if payload.owed_at_start is not None:
        db.add(
            SalesmanOpeningBalance(
                salesman_id=man.id,
                as_of_date=payload.starts_on,
                amount=payload.owed_at_start,
                created_by=actor.user.id,
            )
        )
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="salesmen",
        record_id=man.id,
        action=AuditAction.insert,
        changed_by=actor.user.id,
        new_values=_snapshot(man)
        | {
            "pay_amount": payload.pay_amount,
            "per_duties": payload.per_duties,
            "starts_on": payload.starts_on,
            "owed_at_start": payload.owed_at_start,
        },
    )
    db.commit()
    db.refresh(man)
    logger.info("salesman added", extra={"salesman_id": str(man.id)})
    return _responses(db, [man], today=outlet_today(settings.TZ_DISPLAY))[0]


@router.patch("/salesmen/{salesman_id}", response_model=SalesmanResponse)
def update_salesman(
    salesman_id: UUID,
    payload: SalesmanUpdate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> SalesmanResponse:
    """Correct a name or phone, switch off or back on. Never deleted (§3 rule 6)."""
    man = salesman_service.resolve(db, salesman_id=salesman_id, outlet_id=actor.outlet_id)
    changes = payload.model_dump(exclude_unset=True)
    changes = {k: v for k, v in changes.items() if v is not None or k == "phone"}
    if not changes:
        raise AppError(
            status_code=422, code="NO_FIELDS_TO_UPDATE", detail="Provide at least one field to change."
        )
    if "full_name" in changes:
        _refuse_duplicate(db, outlet_id=actor.outlet_id, name=changes["full_name"], but=man.id)
    before = _snapshot(man)
    for name, value in changes.items():
        setattr(man, name, value or None if name == "phone" else value)
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="salesmen",
        record_id=man.id,
        action=AuditAction.update,
        changed_by=actor.user.id,
        old_values=before,
        new_values=_snapshot(man),
    )
    db.commit()
    db.refresh(man)
    return _responses(db, [man], today=outlet_today(settings.TZ_DISPLAY))[0]


# --- pay ---------------------------------------------------------------------


@router.get("/salesmen/{salesman_id}/pay-rates", response_model=list[PayRateResponse])
def list_pay_rates(
    salesman_id: UUID,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> list[PayRateResponse]:
    """Newest first. For one date, the first listed is the one that counts."""
    salesman_service.resolve(db, salesman_id=salesman_id, outlet_id=actor.outlet_id)
    return [
        PayRateResponse(
            id=r.id, pay_amount=r.pay_amount, per_duties=r.per_duties, effective_from=r.effective_from
        )
        for r in salesman_service.rates(db, [salesman_id])[salesman_id]
    ]


@router.post("/salesmen/{salesman_id}/pay-rates", response_model=PayRateResponse, status_code=201)
def create_pay_rate(
    salesman_id: UUID,
    payload: PayRateCreate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
) -> PayRateResponse:
    """Append a rate. Duties before its date keep the rate they had."""
    salesman_service.resolve(db, salesman_id=salesman_id, outlet_id=actor.outlet_id)
    row = SalesmanPayRate(
        salesman_id=salesman_id, entered_by=actor.user.id, created_by=actor.user.id, **payload.model_dump()
    )
    db.add(row)
    db.flush()
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="salesman_pay_rates",
        record_id=row.id,
        action=AuditAction.insert,
        changed_by=actor.user.id,
        new_values={"salesman_id": salesman_id, **payload.model_dump()},
    )
    db.commit()
    return PayRateResponse(id=row.id, **payload.model_dump())


# --- where the khata starts ----------------------------------------------------


@router.post("/salesmen/{salesman_id}/opening-balance", response_model=SalesmanResponse, status_code=201)
def set_starting_balance(
    salesman_id: UUID,
    payload: StartingBalanceCreate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> SalesmanResponse:
    """Say what he was owed on the day his khata starts. Zero and minus are both answers."""
    man = salesman_service.resolve(db, salesman_id=salesman_id, outlet_id=actor.outlet_id)
    _refuse_future(payload.as_of_date, settings)
    if man.id in salesman_service.starting_points(db, [man.id]):
        raise AppError(
            status_code=409,
            code="OPENING_BALANCE_ALREADY_SET",
            detail=f"{man.full_name}'s khata already has a starting point. Correct that one, with a reason.",
        )
    row = SalesmanOpeningBalance(
        salesman_id=man.id, as_of_date=payload.as_of_date, amount=payload.amount, created_by=actor.user.id
    )
    db.add(row)
    db.flush()
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="salesman_opening_balances",
        record_id=row.id,
        action=AuditAction.insert,
        changed_by=actor.user.id,
        new_values=_balance_snapshot(row),
    )
    db.commit()
    return _responses(db, [man], today=outlet_today(settings.TZ_DISPLAY))[0]


@router.post(
    "/salesmen/{salesman_id}/opening-balance/reversals", response_model=SalesmanResponse, status_code=201
)
def correct_starting_balance(
    salesman_id: UUID,
    payload: StartingBalanceReversal,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> Any:
    """Cancel the live starting balance, and usually put the right one in its place (§6.9)."""
    key = idempotency_key
    if not key:
        raise AppError(
            status_code=400,
            code="IDEMPOTENCY_KEY_REQUIRED",
            detail="Send an Idempotency-Key header, so a retry cannot correct this twice.",
        )
    endpoint = "POST /salesmen/{salesman_id}/opening-balance/reversals"
    replay = idempotency.begin(
        db,
        key=key,
        endpoint=endpoint,
        user_id=actor.user.id,
        request_fingerprint=idempotency.fingerprint(
            path_params={"salesman_id": salesman_id}, body=jsonable_encoder(payload)
        ),
    )
    if replay is not None:
        return JSONResponse(status_code=replay.status_code, content=replay.body)

    try:
        man = salesman_service.resolve(db, salesman_id=salesman_id, outlet_id=actor.outlet_id)
        original = salesman_service.starting_points(db, [man.id]).get(man.id)
        if original is None:
            raise AppError(
                status_code=409,
                code="NO_OPENING_BALANCE",
                detail=f"{man.full_name}'s khata has no starting point to correct.",
            )
        if payload.replacement_as_of_date is not None:
            _refuse_future(payload.replacement_as_of_date, settings)
        before = _balance_snapshot(original)
        reversal, replacement = append_reversal(
            db,
            original,
            reason=payload.reason,
            actor_id=actor.user.id,
            carry=("salesman_id", "as_of_date"),
            replacement_amount=payload.replacement_amount,
            replacement_values=(
                {"as_of_date": payload.replacement_as_of_date}
                if payload.replacement_as_of_date is not None
                else None
            ),
            already_reversed_code="ALREADY_REVERSED",
            already_reversed_detail="This starting balance has already been corrected.",
        )
        audit.record(
            db,
            outlet_id=actor.outlet_id,
            table_name="salesman_opening_balances",
            record_id=reversal.id,
            action=AuditAction.reversal,
            changed_by=actor.user.id,
            old_values=before,
            new_values=_balance_snapshot(reversal) | {"reason": payload.reason},
        )
        if replacement is not None:
            audit.record(
                db,
                outlet_id=actor.outlet_id,
                table_name="salesman_opening_balances",
                record_id=replacement.id,
                action=AuditAction.insert,
                changed_by=actor.user.id,
                new_values=_balance_snapshot(replacement),
            )
        db.commit()
    except Exception:
        db.rollback()
        idempotency.discard(db, key=key, endpoint=endpoint, user_id=actor.user.id)
        raise

    body = jsonable_encoder(_responses(db, [man], today=outlet_today(settings.TZ_DISPLAY))[0])
    idempotency.store(
        db, key=key, endpoint=endpoint, user_id=actor.user.id, status_code=201, body=body
    )
    return JSONResponse(status_code=201, content=body)


# --- the khata -----------------------------------------------------------------


@router.get("/salesmen/khata", response_model=KhataPage)
def read_khata(
    month: str | None = Query(default=None, pattern=MONTH_PATTERN),
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> KhataPage:
    """What everybody is owed, with one month's duties, earnings and payments beside it."""
    today = outlet_today(settings.TZ_DISPLAY)
    last = salesman_service.entered_up_to(db, outlet_id=actor.outlet_id)
    shown = parse_month(month, fallback=last or today)
    khatas = salesman_service.khatas(db, salesman_service.everyone(db, outlet_id=actor.outlet_id))

    rows: list[KhataRow] = []
    for khata in khatas:
        row = _row(khata, shown)
        # A man who left drops off once he is settled and did nothing in the month being read.
        if khata.salesman.is_active or row.duties or row.paid or khata.owed_now != salesman_service.ZERO:
            rows.append(row)
    owed = [row.owed_now for row in rows]
    return KhataPage(
        month=salesman_service.month_label(shown),
        rows=rows,
        owed_now_total=None if any(o is None for o in owed) else sum(owed, salesman_service.ZERO),
        other_salaries=[
            OtherSalary(
                expense_id=e.id, shift_id=e.shift_id, business_date=day, amount=e.amount, mode=e.mode,
                paid_to=e.paid_to, description=e.description,
            )
            for e, day in salesman_service.other_salaries(db, outlet_id=actor.outlet_id, month=shown)
        ],
        **_coverage(
            db, outlet_id=actor.outlet_id, today=today,
            starts=[k.opening.as_of_date for k in khatas if k.opening is not None],
        ),
    )


@router.get("/salesmen/{salesman_id}/khata", response_model=SalesmanKhata)
def read_one_khata(
    salesman_id: UUID,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> SalesmanKhata:
    """One man's whole khata, month by month, newest first, and every payment behind it."""
    today = outlet_today(settings.TZ_DISPLAY)
    man = salesman_service.resolve(db, salesman_id=salesman_id, outlet_id=actor.outlet_id)
    (khata,) = salesman_service.khatas(db, [man])
    cancelled = {p.reverses_id for p in khata.payments if p.reverses_id is not None}
    return SalesmanKhata(
        salesman=_responses(db, [man], today=today)[0],
        owed_now=khata.owed_now,
        missing=_missing(khata),
        months=[
            KhataMonthResponse(
                month=salesman_service.month_label(m.start), owed_before=m.owed_before, duties=m.duties,
                earned=m.earned, paid=m.paid, owed_at_end=m.owed_at_end,
            )
            for m in reversed(khata.months)
        ],
        payments=[
            PaymentResponse(
                expense_id=p.expense_id, shift_id=p.shift_id, business_date=p.business_date, amount=p.amount,
                mode=p.mode, description=p.description, is_cancelled=p.expense_id in cancelled,
                cancels_another=p.reverses_id is not None,
            )
            for p in khata.payments[:_MAX_PAYMENTS]
        ],
        truncated=len(khata.payments) > _MAX_PAYMENTS,
        **_coverage(
            db, outlet_id=actor.outlet_id, today=today,
            starts=[khata.opening.as_of_date] if khata.opening is not None else [],
        ),
    )
