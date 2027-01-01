"""Products and their dated selling prices (CLAUDE.md §5.2a, §8). Admin-managed reference data.

Every role may list products, because everybody fills in the oil screen. That list carries **no
cost and no stock**: both sit at the manager floor, in product_stock.py.
"""

from __future__ import annotations

import logging
from datetime import date, timedelta
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, condecimal
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import Actor, require_role
from app.core.audit import AuditAction
from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.roles import Role
from app.db.session import get_db
from app.models.cash import NonFuelSale
from app.models.product import Product, ProductPrice
from app.models.shift import Shift
from app.services import audit
from app.services import products as product_service
from app.services.shifts import outlet_today

logger = logging.getLogger(__name__)

router = APIRouter(tags=["shop stock"])

# Bounded reference data, like fuel types and expense categories: a cap instead of a cursor (§9).
_MAX_ROWS = 500
# "Sold recently" for ordering the oil screen, counted back from the day being entered.
_RECENT = timedelta(days=60)

NameValue = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
PackValue = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30)]
# Eight digits, not twelve: a shop price never needs more, and quantity × price must still fit
# NUMERIC(12,2).
PriceValue = condecimal(max_digits=8, decimal_places=2, gt=0)


class ProductResponse(BaseModel):
    id: UUID
    name: str
    pack_size: str
    low_stock_level: int | None
    is_active: bool
    # On the date asked about. None means no price had been set by then, never ₹0.
    price: Decimal | None


class ProductCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: NameValue
    pack_size: PackValue
    low_stock_level: int | None = Field(default=None, ge=0, le=100000)
    # With the product, because a product with no price cannot be sold.
    selling_price: PriceValue
    effective_from: date


class ProductUpdate(BaseModel):
    """No `pack_size`: it says what one unit was, and changing it would reinterpret every sale and
    count ever recorded. A different pack is a different product (§5.2a)."""

    model_config = ConfigDict(extra="forbid")

    name: NameValue | None = None
    low_stock_level: int | None = Field(default=None, ge=0, le=100000)
    is_active: bool | None = None


class ProductPriceCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    selling_price: PriceValue
    effective_from: date


class ProductPriceResponse(BaseModel):
    id: UUID
    selling_price: Decimal
    effective_from: date


def _response(row: Product, price: Decimal | None) -> ProductResponse:
    return ProductResponse(
        id=row.id,
        name=row.name,
        pack_size=row.pack_size,
        low_stock_level=row.low_stock_level,
        is_active=row.is_active,
        price=price,
    )


def _snapshot(row: Product) -> dict[str, object]:
    return {
        "name": row.name,
        "pack_size": row.pack_size,
        "low_stock_level": row.low_stock_level,
        "is_active": row.is_active,
    }


def _refuse_duplicate(db: Session, *, outlet_id: UUID, name: str, pack_size: str, but: UUID | None = None) -> None:
    clash = db.execute(
        select(Product.id).where(
            Product.outlet_id == outlet_id,
            func.lower(Product.name) == name.lower(),
            func.lower(Product.pack_size) == pack_size.lower(),
        )
    ).scalar_one_or_none()
    if clash is not None and clash != but:
        raise AppError(
            status_code=409,
            code="PRODUCT_EXISTS",
            detail=f"{name} {pack_size} already exists. If it was retired, bring it back instead.",
        )


@router.get("/products", response_model=list[ProductResponse])
def list_products(
    on: date | None = Query(default=None, description="The business date to price for."),
    include_inactive: bool = Query(default=False),
    actor: Actor = Depends(require_role(Role.attendant)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> list[ProductResponse]:
    """Products with their price on a day: the ones sold lately first, then by name."""
    day = on or outlet_today(settings.TZ_DISPLAY)
    sold_lately = (
        select(NonFuelSale.product_id)
        .join(Shift, Shift.id == NonFuelSale.shift_id)
        .where(Shift.business_date > day - _RECENT, Shift.business_date <= day)
        .where(NonFuelSale.product_id.is_not(None))
    )
    statement = (
        select(Product)
        .where(Product.outlet_id == actor.outlet_id)
        .order_by(Product.id.in_(sold_lately).desc(), func.lower(Product.name), func.lower(Product.pack_size))
        .limit(_MAX_ROWS)
    )
    if not include_inactive:
        statement = statement.where(Product.is_active.is_(True))
    prices = product_service.prices_on(db, outlet_id=actor.outlet_id, on=day)
    return [_response(row, prices.get(row.id)) for row in db.execute(statement).scalars()]


@router.post("/products", response_model=ProductResponse, status_code=201)
def create_product(
    payload: ProductCreate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
) -> ProductResponse:
    _refuse_duplicate(db, outlet_id=actor.outlet_id, name=payload.name, pack_size=payload.pack_size)
    row = Product(
        outlet_id=actor.outlet_id,
        name=payload.name,
        pack_size=payload.pack_size,
        low_stock_level=payload.low_stock_level,
        created_by=actor.user.id,
    )
    db.add(row)
    db.flush()
    db.add(
        ProductPrice(
            product_id=row.id,
            selling_price=payload.selling_price,
            effective_from=payload.effective_from,
            entered_by=actor.user.id,
            created_by=actor.user.id,
        )
    )
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="products",
        record_id=row.id,
        action=AuditAction.insert,
        changed_by=actor.user.id,
        new_values=_snapshot(row)
        | {"selling_price": payload.selling_price, "effective_from": payload.effective_from},
    )
    db.commit()
    db.refresh(row)
    logger.info("product created", extra={"product_id": str(row.id)})
    return _response(row, payload.selling_price)


@router.patch("/products/{product_id}", response_model=ProductResponse)
def update_product(
    product_id: UUID,
    payload: ProductUpdate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> ProductResponse:
    """Rename, set the low-stock level, retire or bring back. Never deleted (§3 rule 6)."""
    row = product_service.resolve_product(db, product_id=product_id, outlet_id=actor.outlet_id)
    changes = payload.model_dump(exclude_unset=True)
    # A null low-stock level clears it. For the other two there is no such thing as unset.
    changes = {k: v for k, v in changes.items() if v is not None or k == "low_stock_level"}
    if not changes:
        raise AppError(
            status_code=422, code="NO_FIELDS_TO_UPDATE", detail="Provide at least one field to change."
        )
    if "name" in changes:
        _refuse_duplicate(
            db, outlet_id=actor.outlet_id, name=changes["name"], pack_size=row.pack_size, but=row.id
        )
    before = _snapshot(row)
    for field, value in changes.items():
        setattr(row, field, value)
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="products",
        record_id=row.id,
        action=AuditAction.update,
        changed_by=actor.user.id,
        old_values=before,
        new_values=_snapshot(row),
    )
    db.commit()
    db.refresh(row)
    prices = product_service.prices_on(
        db, outlet_id=actor.outlet_id, on=outlet_today(settings.TZ_DISPLAY)
    )
    return _response(row, prices.get(row.id))


@router.get("/products/{product_id}/prices", response_model=list[ProductPriceResponse])
def list_product_prices(
    product_id: UUID,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> list[ProductPriceResponse]:
    """Newest first, corrections included: for one date, the first listed is the one that counts."""
    product_service.resolve_product(db, product_id=product_id, outlet_id=actor.outlet_id)
    rows = db.execute(
        select(ProductPrice)
        .where(ProductPrice.product_id == product_id)
        .order_by(
            ProductPrice.effective_from.desc(), ProductPrice.created_at.desc(), ProductPrice.id.desc()
        )
        .limit(_MAX_ROWS)
    ).scalars()
    return [
        ProductPriceResponse(id=r.id, selling_price=r.selling_price, effective_from=r.effective_from)
        for r in rows
    ]


@router.post(
    "/products/{product_id}/prices", response_model=ProductPriceResponse, status_code=201
)
def create_product_price(
    product_id: UUID,
    payload: ProductPriceCreate,
    actor: Actor = Depends(require_role(Role.admin)),
    db: Session = Depends(get_db),
) -> ProductPriceResponse:
    """Append a price. Sales already recorded keep the price they were recorded at."""
    product_service.resolve_product(db, product_id=product_id, outlet_id=actor.outlet_id)
    row = ProductPrice(
        product_id=product_id,
        selling_price=payload.selling_price,
        effective_from=payload.effective_from,
        entered_by=actor.user.id,
        created_by=actor.user.id,
    )
    db.add(row)
    db.flush()
    audit.record(
        db,
        outlet_id=actor.outlet_id,
        table_name="product_prices",
        record_id=row.id,
        action=AuditAction.insert,
        changed_by=actor.user.id,
        new_values={
            "product_id": product_id,
            "selling_price": row.selling_price,
            "effective_from": row.effective_from,
        },
    )
    db.commit()
    return ProductPriceResponse(
        id=row.id, selling_price=payload.selling_price, effective_from=payload.effective_from
    )
