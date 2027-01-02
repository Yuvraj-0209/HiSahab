"""Who was on duty, by date: mark it, correct it, read a month of it (CLAUDE.md §6.13, §8).

Manager floor throughout. An attendant may open a shift but never says who worked it: a duty is
money, and the day is simply left unmarked for a manager.
"""

from __future__ import annotations

import logging
from datetime import date, timedelta
from enum import StrEnum
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.orm import Session

from app.api.deps import Actor, require_role
from app.core.audit import AuditAction
from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.roles import Role
from app.db.session import get_db
from app.services import audit
from app.services import salesmen as salesman_service
from app.services.shifts import outlet_today

logger = logging.getLogger(__name__)

router = APIRouter(tags=["salesmen"])

MONTH_PATTERN = r"^20\d{2}-(0[1-9]|1[0-2])$"
# How far back "the same crew as" looks. A month covers any run of unmarked days worth skipping.
_RECENT_DAYS = 31

ReasonValue = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=500)]


class DayState(StrEnum):
    """`not_marked` and `no_shift` are different facts from "everybody was off" (§6.13)."""

    marked = "marked"
    not_marked = "not_marked"
    no_shift = "no_shift"


class AttendanceDay(BaseModel):
    business_date: date
    state: DayState
    present: list[UUID]


class AttendanceMan(BaseModel):
    id: UUID
    full_name: str
    is_active: bool
    duties: int


class AttendanceMonth(BaseModel):
    month: str
    entered_up_to: date | None
    days_not_entered: int
    unmarked_days: int = Field(description="Days in this month that were entered but nobody marked.")
    days: list[AttendanceDay]
    salesmen: list[AttendanceMan]


class AttendanceMark(BaseModel):
    """Everybody present that day, not a change to it. Anyone left out was off."""

    model_config = ConfigDict(extra="forbid")

    present: list[UUID] = Field(min_length=1, max_length=50)
    reason: ReasonValue | None = None


class CrewDay(BaseModel):
    business_date: date
    present: list[UUID]


def parse_month(month: str | None, *, fallback: date) -> date:
    return date.fromisoformat(f"{month}-01") if month else salesman_service.month_start(fallback)


def days_missing(last: date | None, today: date) -> int:
    return max((today - last).days, 0) if last is not None else 0


@router.get("/attendance", response_model=AttendanceMonth)
def read_month(
    month: str | None = Query(default=None, pattern=MONTH_PATTERN),
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> AttendanceMonth:
    """One month as a date × salesman grid. Defaults to the last month anything was entered for."""
    today = outlet_today(settings.TZ_DISPLAY)
    last = salesman_service.entered_up_to(db, outlet_id=actor.outlet_id)
    start = parse_month(month, fallback=last or today)
    end = salesman_service.next_month(start) - timedelta(days=1)
    entered = salesman_service.entered_dates(db, outlet_id=actor.outlet_id, since=start, until=end)
    marked = salesman_service.marked_dates(db, outlet_id=actor.outlet_id, since=start, until=end)

    days: list[AttendanceDay] = []
    for offset in range((end - start).days + 1):
        day = start + timedelta(days=offset)
        state = (
            DayState.marked if day in marked
            else DayState.not_marked if day in entered
            else DayState.no_shift
        )
        days.append(AttendanceDay(business_date=day, state=state, present=sorted(marked.get(day, ()))))

    counts = {
        man.id: sum(man.id in present for present in marked.values())
        for man in salesman_service.everyone(db, outlet_id=actor.outlet_id)
    }
    return AttendanceMonth(
        month=salesman_service.month_label(start),
        entered_up_to=last,
        days_not_entered=days_missing(last, today),
        unmarked_days=sum(day.state is DayState.not_marked for day in days),
        days=days,
        salesmen=[
            AttendanceMan(id=man.id, full_name=man.full_name, is_active=man.is_active, duties=counts[man.id])
            for man in salesman_service.everyone(db, outlet_id=actor.outlet_id)
            if man.is_active or counts[man.id]
        ],
    )


@router.get("/attendance/recent", response_model=list[CrewDay])
def recent_crews(
    before: date = Query(description="The day about to be opened."),
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> list[CrewDay]:
    """The last two marked days before a date, newest first. Crews alternate, so the second is the
    one usually wanted -- and it is offered as a button, never filled in (§6.13)."""
    marked = salesman_service.marked_dates(
        db,
        outlet_id=actor.outlet_id,
        since=before - timedelta(days=_RECENT_DAYS),
        until=before - timedelta(days=1),
    )
    return [
        CrewDay(business_date=day, present=sorted(marked[day])) for day in sorted(marked, reverse=True)[:2]
    ]


@router.patch("/attendance/{business_date}", response_model=AttendanceDay)
def mark_attendance(
    business_date: date,
    payload: AttendanceMark,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> AttendanceDay:
    """Say who was on duty on a day already entered, or correct it with a reason.

    Works on a locked day too. §5.2 protects what a locked shift's *figures* rest on, and a duty is
    in none of them.
    """
    if not salesman_service.entered_dates(
        db, outlet_id=actor.outlet_id, since=business_date, until=business_date
    ):
        raise AppError(
            status_code=409,
            code="DAY_NOT_ENTERED",
            detail=f"{business_date.isoformat()} has no shift, so there was no duty to do. Enter the day first.",
        )
    changes = salesman_service.mark_day(
        db,
        outlet_id=actor.outlet_id,
        on=business_date,
        present=set(payload.present),
        actor_id=actor.user.id,
        has_reason=payload.reason is not None,
    )
    for change in changes:
        audit.record(
            db,
            outlet_id=actor.outlet_id,
            table_name="salesman_duties",
            record_id=change.row.id,
            action=AuditAction.insert if change.was is None else AuditAction.update,
            changed_by=actor.user.id,
            old_values=None if change.was is None else salesman_service.duty_snapshot(change, change.was),
            new_values=salesman_service.duty_snapshot(change, change.row.is_present)
            | ({"reason": payload.reason} if payload.reason else {}),
        )
    db.commit()
    logger.info("attendance marked", extra={"business_date": business_date.isoformat(), "changed": len(changes)})
    present = salesman_service.marked_dates(
        db, outlet_id=actor.outlet_id, since=business_date, until=business_date
    )[business_date]
    return AttendanceDay(business_date=business_date, state=DayState.marked, present=sorted(present))
