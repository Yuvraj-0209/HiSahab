"""Shop stock: what is sold in sealed packs, its price, what was bought, what was counted.

CLAUDE.md §5.2a for the shapes and §6.12 for the rules. The sale itself is a `NonFuelSale` row
(app/models/cash.py), because §6.4 already reads that table and a second one would need adding to
the same equation twice.

No `relationship()`, consistent with the rest of app/models/.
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


class Product(Base):
    __tablename__ = "products"
    __table_args__ = (
        sa.CheckConstraint(
            "name ~ '[^[:space:]]' AND pack_size ~ '[^[:space:]]'", name="ck_products_named"
        ),
        sa.CheckConstraint(
            "low_stock_level IS NULL OR low_stock_level >= 0", name="ck_products_low_stock_level"
        ),
        sa.Index(
            "uq_products_outlet_name_pack",
            "outlet_id",
            sa.text("lower(name)"),
            sa.text("lower(pack_size)"),
            unique=True,
        ),
    )

    id: Mapped[UUID] = _id()
    outlet_id: Mapped[UUID] = _fk("outlets")
    name: Mapped[str] = mapped_column(sa.Text(), nullable=False)
    # Immutable after creation, like fuel_types.unit_of_measure: it says what one unit was.
    pack_size: Mapped[str] = mapped_column(sa.Text(), nullable=False)
    low_stock_level: Mapped[int | None] = mapped_column(sa.Integer(), nullable=True)
    is_active: Mapped[bool] = mapped_column(sa.Boolean(), nullable=False, server_default=sa.text("true"))
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class ProductPrice(Base):
    """Append-only, like FuelPrice, and dated by DATE: a price starts on a trading day."""

    __tablename__ = "product_prices"
    __table_args__ = (
        # Not unique: a second row for one date is the correction, and the latest wins (§5.2a).
        sa.Index("ix_product_prices_product_date", "product_id", "effective_from"),
        sa.CheckConstraint("selling_price > 0", name="ck_product_prices_positive"),
    )

    id: Mapped[UUID] = _id()
    product_id: Mapped[UUID] = _fk("products")
    selling_price: Mapped[Decimal] = mapped_column(sa.Numeric(12, 2), nullable=False)
    effective_from: Mapped[date] = mapped_column(sa.Date(), nullable=False)
    entered_by: Mapped[UUID] = _fk("user_profiles")
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class ProductPurchase(Base):
    """One supplier bill. A shift means it was paid from the locker; no shift means it was not."""

    __tablename__ = "product_purchases"
    __table_args__ = (
        sa.UniqueConstraint("reverses_id", name="uq_product_purchases_reverses_id"),
        sa.CheckConstraint(
            "reverses_id IS NULL "
            "OR (reversal_reason IS NOT NULL AND reversal_reason ~ '[^[:space:]]')",
            name="ck_product_purchases_reversal_has_reason",
        ),
        sa.CheckConstraint(
            "(reverses_id IS NULL AND total > 0) OR (reverses_id IS NOT NULL AND total < 0)",
            name="ck_product_purchases_total_sign",
        ),
        sa.CheckConstraint(
            "reverses_id IS NULL OR reverses_id <> id", name="ck_product_purchases_reversal_not_self"
        ),
        sa.CheckConstraint("supplier ~ '[^[:space:]]'", name="ck_product_purchases_supplier"),
        sa.Index("ix_product_purchases_outlet_date", "outlet_id", "business_date"),
        sa.Index("ix_product_purchases_shift", "shift_id"),
    )

    id: Mapped[UUID] = _id()
    outlet_id: Mapped[UUID] = _fk("outlets")
    business_date: Mapped[date] = mapped_column(sa.Date(), nullable=False)
    shift_id: Mapped[UUID | None] = _fk("shifts", nullable=True)
    supplier: Mapped[str] = mapped_column(sa.Text(), nullable=False)
    bill_reference: Mapped[str | None] = mapped_column(sa.Text(), nullable=True)
    # The sum of the lines, computed by the service. Stored because §6.4 reads it.
    total: Mapped[Decimal] = mapped_column(sa.Numeric(12, 2), nullable=False)
    attachment_id: Mapped[UUID] = _fk("attachments")
    reverses_id: Mapped[UUID | None] = _fk("product_purchases", nullable=True)
    reversal_reason: Mapped[str | None] = mapped_column(sa.Text(), nullable=True)
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class ProductPurchaseLine(Base):
    __tablename__ = "product_purchase_lines"
    __table_args__ = (
        sa.CheckConstraint(
            "(quantity > 0 AND line_cost >= 0) OR (quantity < 0 AND line_cost <= 0)",
            name="ck_product_purchase_lines_sign",
        ),
        sa.Index("ix_product_purchase_lines_purchase", "purchase_id"),
        sa.Index("ix_product_purchase_lines_product", "product_id"),
    )

    id: Mapped[UUID] = _id()
    purchase_id: Mapped[UUID] = _fk("product_purchases")
    product_id: Mapped[UUID] = _fk("products")
    quantity: Mapped[int] = mapped_column(sa.Integer(), nullable=False)
    # What the whole line cost, GST included -- the figure printed on the bill.
    line_cost: Mapped[Decimal] = mapped_column(sa.Numeric(12, 2), nullable=False)
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)


class ProductCount(Base):
    """What somebody counted on the shelf, after that business date's sales (§6.12)."""

    __tablename__ = "product_counts"
    __table_args__ = (
        sa.UniqueConstraint("product_id", "business_date", name="uq_product_counts_product_date"),
        sa.CheckConstraint("counted_quantity >= 0", name="ck_product_counts_quantity"),
        sa.CheckConstraint(
            "starting_unit_cost IS NULL OR starting_unit_cost >= 0", name="ck_product_counts_cost"
        ),
    )

    id: Mapped[UUID] = _id()
    product_id: Mapped[UUID] = _fk("products")
    business_date: Mapped[date] = mapped_column(sa.Date(), nullable=False)
    counted_quantity: Mapped[int] = mapped_column(sa.Integer(), nullable=False)
    starting_unit_cost: Mapped[Decimal | None] = mapped_column(sa.Numeric(12, 2), nullable=True)
    note: Mapped[str | None] = mapped_column(sa.Text(), nullable=True)
    created_at: Mapped[datetime] = _created_at()
    created_by: Mapped[UUID | None] = _fk("user_profiles", nullable=True)
