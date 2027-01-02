"""Counting the shelf, and what the counts say (CLAUDE.md §6.12). Manager floor throughout.

**The count sheet never says what to expect.** A count typed beside the answer is not an
observation (§4.7), so `/product-counts/sheet` is its own route and has nowhere to put one.
"""

from __future__ import annotations

import logging
from datetime import date
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import Actor, require_role
from app.api.v1.product_sales import ReasonValue
from app.api.v1.products import PriceValue
from app.core.audit import AuditAction
from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.roles import Role
from app.db.session import get_db
from app.models.product import Product, ProductCount
from app.services import audit
from app.services import products as product_service
from app.services import stock as stock_service
from app.services.shifts import outlet_today

logger = logging.getLogger(__name__)

router = APIRouter(tags=["shop stock"])

# Capped, not paged (§13.31's reasoning): each row is worked out from the ones before it.
_MAX_COUNTS = 200

CountValue = Annotated[int, Field(strict=True, ge=0, le=100000)]
NoteValue = Annotated[str, Field(max_length=500)]


class CountResponse(BaseModel):
    id: UUID
    product_id: UUID
    product_name: str
    pack_size: str
    business_date: date
    counted_quantity: int
    starting_unit_cost: Decimal | None
    note: str | None
    is_first: bool
    # Its days are not all entered yet, so it compares nothing. Not the same as "nothing missing".
    waiting: bool
    should_be: int | None
    missing: int | None
    missing_cost: Decimal | None


class CountPage(BaseModel):
    items: list[CountResponse]
    truncated: bool


class CountBatch(BaseModel):
    items: list[CountResponse]


class StockRow(BaseModel):
    product_id: UUID
    name: str
    pack_size: str
    is_active: bool
    # None: nobody has counted it yet. Negative: more sold than bought, so a purchase is missing.
    on_shelf: int | None
    value: Decimal | None
    low_stock_level: int | None
    is_low: bool
    last_count: CountResponse | None


class SheetRow(BaseModel):
    product_id: UUID
    name: str
    pack_size: str
    # Its first count is its starting stock, so somebody has to say what it cost.
    needs_cost: bool
    already_counted: bool


class CountLineIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    product_id: UUID
    counted_quantity: CountValue
    starting_unit_cost: PriceValue | None = None
    note: NoteValue | None = None


class CountCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    business_date: date
    lines: list[CountLineIn] = Field(min_length=1, max_length=500)


class CountUpdate(BaseModel):
    """A mistyped count is corrected in place: it is what somebody saw, not money (§5.2a). Any
    change to a figure needs a reason. A note explains one, so it does not."""

    model_config = ConfigDict(extra="forbid")

    counted_quantity: CountValue | None = None
    starting_unit_cost: PriceValue | None = None
    business_date: date | None = None
    note: NoteValue | None = None
    reason: ReasonValue | None = None

    @model_validator(mode="after")
    def _a_figure_needs_a_reason(self) -> CountUpdate:
        figures = (self.counted_quantity, self.starting_unit_cost, self.business_date)
        if any(value is not None for value in figures) and self.reason is None:
            raise ValueError("Say why the count is changing.")
        if self.note is None and all(value is None for value in figures):
            raise ValueError("Provide at least one field to change.")
        return self


def _count_response(row: ProductCount, item: stock_service.ProductHistory) -> CountResponse:
    seen = item.replay.counts[row.id]
    return CountResponse(
        id=row.id,
        product_id=row.product_id,
        product_name=item.product.name,
        pack_size=item.product.pack_size,
        business_date=row.business_date,
        counted_quantity=row.counted_quantity,
        starting_unit_cost=row.starting_unit_cost,
        note=row.note,
        is_first=seen.is_first,
        waiting=seen.waiting,
        should_be=seen.should_be,
        missing=seen.missing,
        missing_cost=seen.cost,
    )


def _snapshot(row: ProductCount) -> dict[str, object]:
    return {
        "product_id": row.product_id,
        "business_date": row.business_date,
        "counted_quantity": row.counted_quantity,
        "starting_unit_cost": row.starting_unit_cost,
        "note": row.note,
    }


def _refuse_future(on: date, settings: Settings) -> None:
    if on > outlet_today(settings.TZ_DISPLAY):
        raise AppError(
            status_code=422,
            code="BUSINESS_DATE_IN_FUTURE",
            detail="That date has not happened yet.",
        )


def _refuse_same_date(db: Session, *, product: Product, on: date, but: UUID | None = None) -> None:
    clash = db.execute(
        select(ProductCount.id).where(
            ProductCount.product_id == product.id, ProductCount.business_date == on
        )
    ).scalar_one_or_none()
    if clash is not None and clash != but:
        raise AppError(
            status_code=409,
            code="COUNT_ALREADY_EXISTS",
            detail=(
                f"{product_service.label(product)} was already counted for {on:%d %b %Y}. "
                "Correct that count instead."
            ),
        )


def _needs_cost(db: Session, *, product_id: UUID, on: date) -> bool:
    return (
        db.execute(
            select(ProductCount.id)
            .where(ProductCount.product_id == product_id, ProductCount.business_date < on)
            .limit(1)
        ).scalar_one_or_none()
        is None
    )


def _refuse_missing_cost(db: Session, row: ProductCount, product: Product) -> None:
    if (
        row.counted_quantity
        and row.starting_unit_cost is None
        and _needs_cost(db, product_id=product.id, on=row.business_date)
    ):
        raise AppError(
            status_code=422,
            code="FIRST_COUNT_NEEDS_COST",
            detail=(
                f"This is the first count of {product_service.label(product)}, so it sets the "
                "starting stock. Say what one pack cost."
            ),
        )


@router.get("/product-stock", response_model=list[StockRow])
def read_stock(
    actor: Actor = Depends(require_role(Role.manager)), db: Session = Depends(get_db)
) -> list[StockRow]:
    """What should be on the shelf now, going by what has been entered. A retired product stays
    until its shelf is empty."""
    rows = []
    for item in stock_service.history(db, outlet_id=actor.outlet_id):
        product, on_shelf = item.product, item.replay.on_shelf
        if not product.is_active and not on_shelf:
            continue
        rows.append(
            StockRow(
                product_id=product.id,
                name=product.name,
                pack_size=product.pack_size,
                is_active=product.is_active,
                on_shelf=on_shelf,
                value=item.replay.value,
                low_stock_level=product.low_stock_level,
                is_low=(
                    on_shelf is not None
                    and product.low_stock_level is not None
                    and on_shelf <= product.low_stock_level
                ),
                last_count=_count_response(item.counts[-1], item) if item.counts else None,
            )
        )
    return rows


# Before any "/product-counts/{count_id}" GET would be, for fuel_prices.py's "/current" reason.
@router.get("/product-counts/sheet", response_model=list[SheetRow])
def read_count_sheet(
    business_date: date = Query(),
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> list[SheetRow]:
    """What to count, and nothing about what to expect."""
    counted: dict[UUID, set[date]] = {}
    for product_id, on in db.execute(
        select(ProductCount.product_id, ProductCount.business_date)
        .join(Product, Product.id == ProductCount.product_id)
        .where(Product.outlet_id == actor.outlet_id)
    ):
        counted.setdefault(product_id, set()).add(on)
    products = db.execute(
        select(Product)
        .where(Product.outlet_id == actor.outlet_id, Product.is_active.is_(True))
        .order_by(Product.name, Product.pack_size)
    ).scalars()
    return [
        SheetRow(
            product_id=product.id,
            name=product.name,
            pack_size=product.pack_size,
            needs_cost=not any(on < business_date for on in counted.get(product.id, ())),
            already_counted=business_date in counted.get(product.id, ()),
        )
        for product in products
    ]


@router.get("/product-counts", response_model=CountPage)
def list_counts(
    product_id: UUID | None = Query(default=None),
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> CountPage:
    """Every count and what it showed, newest first."""
    rows = [
        _count_response(row, item)
        for item in stock_service.history(db, outlet_id=actor.outlet_id)
        if product_id is None or item.product.id == product_id
        for row in item.counts
    ]
    rows.sort(key=lambda row: row.product_name.lower())
    rows.sort(key=lambda row: row.business_date, reverse=True)
    return CountPage(items=rows[:_MAX_COUNTS], truncated=len(rows) > _MAX_COUNTS)


@router.post("/product-counts", response_model=CountBatch, status_code=201)
def create_counts(
    payload: CountCreate,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> CountBatch:
    """Save a shelf count and answer with what it shows. All of the lines, or none.

    No Idempotency-Key, like a nozzle reading and for the same reason (§6.10): a product is counted
    once per date, so a retry is refused rather than saved twice.
    """
    _refuse_future(payload.business_date, settings)
    rows = []
    for line in payload.lines:
        product = product_service.resolve_product(
            db, product_id=line.product_id, outlet_id=actor.outlet_id
        )
        _refuse_same_date(db, product=product, on=payload.business_date)
        row = ProductCount(
            product_id=product.id,
            business_date=payload.business_date,
            counted_quantity=line.counted_quantity,
            starting_unit_cost=line.starting_unit_cost,
            note=(line.note or "").strip() or None,
            created_by=actor.user.id,
        )
        _refuse_missing_cost(db, row, product)
        db.add(row)
        db.flush()
        audit.record(
            db,
            outlet_id=actor.outlet_id,
            table_name="product_counts",
            record_id=row.id,
            action=AuditAction.insert,
            changed_by=actor.user.id,
            new_values=_snapshot(row),
        )
        rows.append(row)
    db.commit()
    logger.info("shelf counted", extra={"lines": len(rows)})
    items = {i.product.id: i for i in stock_service.history(db, outlet_id=actor.outlet_id)}
    return CountBatch(items=[_count_response(row, items[row.product_id]) for row in rows])


@router.patch("/product-counts/{count_id}", response_model=CountResponse)
def update_count(
    count_id: UUID,
    payload: CountUpdate,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> CountResponse:
    """Correct a mistyped count, or explain one."""
    row = db.get(ProductCount, count_id)
    if row is None:
        raise AppError(status_code=404, code="COUNT_NOT_FOUND", detail="No count with that id.")
    product = product_service.resolve_product(
        db, product_id=row.product_id, outlet_id=actor.outlet_id
    )
    before = _snapshot(row)
    if payload.business_date is not None:
        _refuse_future(payload.business_date, settings)
        _refuse_same_date(db, product=product, on=payload.business_date, but=row.id)
    changes = payload.model_dump(exclude_none=True, exclude={"reason", "note"})
    with db.no_autoflush:
        for field, value in changes.items():
            setattr(row, field, value)
        if payload.note is not None:
            row.note = payload.note.strip() or None
        if changes:
            _refuse_missing_cost(db, row, product)
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="product_counts",
        record_id=row.id,
        action=AuditAction.update,
        changed_by=actor.user.id,
        old_values=before,
        new_values=_snapshot(row) | ({"reason": payload.reason} if payload.reason else {}),
    )
    db.commit()
    item = next(
        i for i in stock_service.history(db, outlet_id=actor.outlet_id) if i.product.id == product.id
    )
    return _count_response(row, item)
