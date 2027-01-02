"""Salesmen: who they are, what they are paid, which days they worked, what they started with.

CLAUDE.md §5.2b for the shapes and §6.13 for the rules. What a man was *paid* is an `Expense` row
with his id on it, because §6.4 already takes that money out of the locker.

Not `UserProfile`: a salesman has no login. No `relationship()`, as everywhere in app/models/.
"""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from uuid import UUID

import sqlalchemy as sa
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


def _id() -> Mapped[UUID]:
    return mapped_column(sa.UUID(), primary_key=True, server_default=sa.text("gen_random_uuid()"))


def _fk(target: str, *, nullable: bool = False) -> Mapped:
    return mapped_column(sa.UUID(), sa.ForeignKey(f"{target}.id"), nullable=nullable)


def _created_at() -> Mapped[datetime]:
    return mapped_column(sa.TIMESTAMP(timezone=True), nullable=False, server_default=sa.text("now()"))


class Salesman(Base):
    __tablename__ = "salesmen"
    __table_args__ = (
        sa.CheckConstraint("full_name ~ '[^[:space:]]'", name="ck_salesmen_named"),
        sa.Index("uq_salesmen_outlet_name", "outlet_id", sa.text("lower(full_name)"), unique=True),
    )

    id: Mapped[UUID] = _id()
    outlet_id: Mapped[UUID] = _fk("outlets")
    full_name: Mapped[str] = mapped_column(sa.Text(), nullable=False)
    phone: Mapped[str | None] = mapped_column(sa.Text(), nullable=True)
    is_active: Mapped[bool] = mapped_column(sa.Boolean(), nullable=False, server_default=sa.text("true"))
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class SalesmanPayRate(Base):
    """Append-only. `pay_amount` for `per_duties` duties: ₹14,000 for 15, never ₹933.33."""

    __tablename__ = "salesman_pay_rates"
    __table_args__ = (
        sa.CheckConstraint("pay_amount > 0 AND per_duties > 0", name="ck_salesman_pay_rates_positive"),
        sa.Index("ix_salesman_pay_rates_man_date", "salesman_id", "effective_from"),
    )

    id: Mapped[UUID] = _id()
    salesman_id: Mapped[UUID] = _fk("salesmen")
    pay_amount: Mapped[Decimal] = mapped_column(sa.Numeric(12, 2), nullable=False)
    per_duties: Mapped[int] = mapped_column(sa.SmallInteger(), nullable=False)
    effective_from: Mapped[date] = mapped_column(sa.Date(), nullable=False)
    entered_by: Mapped[UUID] = _fk("user_profiles")
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class SalesmanDuty(Base):
    """One man on one date. `is_present = false` means somebody said he was off.

    **No `shift_id`, on purpose** (§5.2b): a foreign key to `shifts` would make a shift opened with
    its crew ticked impossible to void.
    """

    __tablename__ = "salesman_duties"
    __table_args__ = (
        sa.UniqueConstraint("salesman_id", "business_date", name="uq_salesman_duties_man_date"),
        sa.Index("ix_salesman_duties_date", "business_date"),
    )

    id: Mapped[UUID] = _id()
    salesman_id: Mapped[UUID] = _fk("salesmen")
    business_date: Mapped[date] = mapped_column(sa.Date(), nullable=False)
    is_present: Mapped[bool] = mapped_column(sa.Boolean(), nullable=False)
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class SalesmanOpeningBalance(Base):
    """What he was owed on the day his khata starts. Negative: he had already taken extra."""

    __tablename__ = "salesman_opening_balances"
    __table_args__ = (
        sa.UniqueConstraint("reverses_id", name="uq_salesman_opening_balances_reverses_id"),
        sa.CheckConstraint(
            "reverses_id IS NULL "
            "OR (reversal_reason IS NOT NULL AND reversal_reason ~ '[^[:space:]]')",
            name="ck_salesman_opening_balances_reversal_has_reason",
        ),
        sa.CheckConstraint(
            "reverses_id IS NULL OR reverses_id <> id",
            name="ck_salesman_opening_balances_reversal_not_self",
        ),
        sa.Index("ix_salesman_opening_balances_man", "salesman_id"),
    )

    id: Mapped[UUID] = _id()
    salesman_id: Mapped[UUID] = _fk("salesmen")
    as_of_date: Mapped[date] = mapped_column(sa.Date(), nullable=False)
    amount: Mapped[Decimal] = mapped_column(sa.Numeric(12, 2), nullable=False)
    reverses_id: Mapped[UUID | None] = _fk("salesman_opening_balances", nullable=True)
    reversal_reason: Mapped[str | None] = mapped_column(sa.Text(), nullable=True)
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)
