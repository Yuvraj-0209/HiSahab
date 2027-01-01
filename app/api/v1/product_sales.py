"""Selling shop stock on a shift (CLAUDE.md §6.12).

The rows live in `non_fuel_sales` and are listed by `GET /shifts/{id}/non-fuel-sales`. They are
written here because a product line is a quantity and a price, never an amount the client typed.
Oil given on udhaar is written by credit_sales.py, with its slip.
"""

from __future__ import annotations

import logging
from decimal import Decimal
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Header
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, condecimal
from sqlalchemy.orm import Session

from app.api.deps import ShiftAccess, require_shift_access
from app.api.v1.non_fuel_sales import (
    NonFuelSaleResponse,
    _audit_snapshot,
    _load_sale,
    _require_key,
    _to_response,
)
from app.api.v1.products import PriceValue
from app.core import idempotency
from app.core.audit import AuditAction
from app.core.errors import AppError
from app.core.roles import Role, satisfies
from app.core.shifts import ShiftStatus
from app.db.session import get_db
from app.models.cash import NonFuelSale
from app.models.credit import CreditSale
from app.services import audit
from app.services import cash as cash_service
from app.services import products as product_service

logger = logging.getLogger(__name__)

router = APIRouter(tags=["shop stock"])

ReasonValue = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=3, max_length=500)
]
# `strict`, so 1.5 and "2" are refused rather than rounded: sealed packs are whole (§13.48).
PackCount = Annotated[int, Field(strict=True, ge=1, le=10000)]


class ProductLineIn(BaseModel):
    """One product on a sale. `extra="forbid"` refuses an `amount` outright (§3 rule 7)."""

    model_config = ConfigDict(extra="forbid")

    product_id: UUID
    quantity: PackCount
    unit_price: PriceValue | None = None
    price_reason: ReasonValue | None = None

    def line(self) -> product_service.SaleLine:
        return product_service.SaleLine(
            self.product_id, self.quantity, self.unit_price, self.price_reason
        )


class ProductSaleCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lines: list[ProductLineIn] = Field(min_length=1, max_length=50)


class ProductSalePreview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lines: list[ProductLineIn] = Field(max_length=50)
    # The part of an udhaar slip that is not a product, so the slip's total comes from here too.
    other_amount: condecimal(max_digits=12, decimal_places=2, ge=0) | None = None


class ProductSaleTotals(BaseModel):
    product_total: Decimal
    total: Decimal


class ProductSaleBatch(BaseModel):
    items: list[NonFuelSaleResponse]
    total: Decimal


class ProductSaleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    quantity: PackCount | None = None
    unit_price: PriceValue | None = None
    price_reason: ReasonValue | None = None


class ProductSaleReversal(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: ReasonValue
    replacement_quantity: PackCount | None = None


class ProductSaleReversalResponse(BaseModel):
    reversal: NonFuelSaleResponse
    replacement: NonFuelSaleResponse | None
    original: NonFuelSaleResponse


def _load_product_sale(db: Session, shift_id: UUID, sale_id: UUID) -> NonFuelSale:
    row = _load_sale(db, shift_id, sale_id)
    if row.product_id is None:
        raise AppError(
            status_code=409,
            code="NOT_A_PRODUCT_SALE",
            detail="That row is an amount and a note, not a product. Edit it as one.",
        )
    return row


@router.post("/shifts/{shift_id}/product-sales/preview", response_model=ProductSaleTotals)
def preview_product_sales(
    payload: ProductSalePreview,
    access: ShiftAccess = Depends(require_shift_access(Role.attendant)),
    db: Session = Depends(get_db),
) -> ProductSaleTotals:
    """What these lines come to. Writes nothing: §14 keeps the sum out of the browser."""
    lines = product_service.price_lines(
        db,
        outlet_id=access.shift.outlet_id,
        on=access.shift.business_date,
        lines=[line.line() for line in payload.lines],
    )
    total = product_service.total_of(lines)
    return ProductSaleTotals(product_total=total, total=total + (payload.other_amount or 0))


@router.post("/shifts/{shift_id}/product-sales", response_model=ProductSaleBatch, status_code=201)
def create_product_sales(
    payload: ProductSaleCreate,
    access: ShiftAccess = Depends(require_shift_access(Role.attendant, writable=True)),
    db: Session = Depends(get_db),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> Any:
    """Record what sold: all of the lines, or none of them.

    More than the shelf holds is accepted. Days are typed after the fact, so the usual cause is a
    purchase nobody has entered yet, and refusing teaches people to type a smaller number.
    """
    shift, actor = access.shift, access.actor
    key = _require_key(idempotency_key)
    endpoint = "POST /shifts/{shift_id}/product-sales"
    replay = idempotency.begin(
        db,
        key=key,
        endpoint=endpoint,
        user_id=actor.user.id,
        request_fingerprint=idempotency.fingerprint(
            path_params={"shift_id": shift.id}, body=jsonable_encoder(payload)
        ),
    )
    if replay is not None:
        return JSONResponse(status_code=replay.status_code, content=replay.body)
    try:
        lines = product_service.price_lines(
            db,
            outlet_id=shift.outlet_id,
            on=shift.business_date,
            lines=[line.line() for line in payload.lines],
        )
        rows = product_service.add_sales(
            db, shift_id=shift.id, lines=lines, actor_id=actor.user.id
        )
        for row in rows:
            audit.record(
                db,
                outlet_id=shift.outlet_id,
                table_name="non_fuel_sales",
                record_id=row.id,
                action=AuditAction.insert,
                changed_by=actor.user.id,
                new_values=_audit_snapshot(row),
            )
        response = ProductSaleBatch(
            items=[_to_response(r, line.product) for r, line in zip(rows, lines, strict=True)],
            total=product_service.total_of(lines),
        )
        db.commit()
    except Exception:
        db.rollback()
        idempotency.discard(db, key=key, endpoint=endpoint, user_id=actor.user.id)
        raise

    body = jsonable_encoder(response)
    idempotency.store(
        db, key=key, endpoint=endpoint, user_id=actor.user.id, status_code=201, body=body
    )
    logger.info(
        "product sales recorded",
        extra={"shift_id": str(shift.id), "lines": len(rows), "total": str(response.total)},
    )
    return JSONResponse(status_code=201, content=body)


@router.patch("/shifts/{shift_id}/product-sales/{sale_id}", response_model=NonFuelSaleResponse)
def update_product_sale(
    sale_id: UUID,
    payload: ProductSaleUpdate,
    access: ShiftAccess = Depends(require_shift_access(Role.attendant, writable=True)),
    db: Session = Depends(get_db),
) -> NonFuelSaleResponse:
    """Correct a line while the shift is open. On an udhaar slip, the slip's total moves with it."""
    shift, actor = access.shift, access.actor
    row = _load_product_sale(db, shift.id, sale_id)
    if row.reverses_id is not None or cash_service.reversal_of(db, NonFuelSale, row_id=row.id):
        raise AppError(
            status_code=409,
            code="NON_FUEL_SALE_ALREADY_REVERSED",
            detail="This sale has been cancelled. Record the right one as a new sale.",
        )
    if not payload.model_dump(exclude_none=True):
        raise AppError(
            status_code=422, code="NO_FIELDS_TO_UPDATE", detail="Provide at least one field to change."
        )

    product = product_service.resolve_product(
        db, product_id=row.product_id, outlet_id=shift.outlet_id
    )
    before = _audit_snapshot(row)
    moved = product_service.correct_sale(
        row,
        product,
        quantity=payload.quantity,
        unit_price=payload.unit_price,
        price_reason=payload.price_reason,
    )
    audit.record(
        db,
        outlet_id=shift.outlet_id,
        table_name="non_fuel_sales",
        record_id=row.id,
        action=AuditAction.update,
        changed_by=actor.user.id,
        old_values=before,
        new_values=_audit_snapshot(row),
    )
    if row.credit_sale_id is not None and moved:
        slip = db.get(CreditSale, row.credit_sale_id)
        was = slip.amount
        slip.amount = was + moved
        audit.record(
            db,
            outlet_id=shift.outlet_id,
            table_name="credit_sales",
            record_id=slip.id,
            action=AuditAction.update,
            changed_by=actor.user.id,
            old_values={"amount": was},
            new_values={"amount": slip.amount, "because_product_line": row.id},
        )
    db.commit()
    db.refresh(row)
    return _to_response(row, product)


@router.post(
    "/shifts/{shift_id}/product-sales/{sale_id}/reversals",
    response_model=ProductSaleReversalResponse,
    status_code=201,
)
def reverse_product_sale(
    sale_id: UUID,
    payload: ProductSaleReversal,
    access: ShiftAccess = Depends(require_shift_access(Role.manager)),
    db: Session = Depends(get_db),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> Any:
    """§6.9 for one line, with an optional corrected count. Manager; admin once locked."""
    shift, actor = access.shift, access.actor
    if ShiftStatus(shift.status) is ShiftStatus.locked and not satisfies(actor.role, Role.admin):
        raise AppError(
            status_code=403,
            code="LOCKED_SHIFT_REVERSAL_REQUIRES_ADMIN",
            detail="This shift is locked, so only an admin can cancel a sale on it.",
        )
    key = _require_key(idempotency_key)
    endpoint = "POST /shifts/{shift_id}/product-sales/{sale_id}/reversals"
    replay = idempotency.begin(
        db,
        key=key,
        endpoint=endpoint,
        user_id=actor.user.id,
        request_fingerprint=idempotency.fingerprint(
            path_params={"shift_id": shift.id, "sale_id": sale_id}, body=jsonable_encoder(payload)
        ),
    )
    if replay is not None:
        return JSONResponse(status_code=replay.status_code, content=replay.body)
    try:
        original = _load_product_sale(db, shift.id, sale_id)
        if original.credit_sale_id is not None:
            raise AppError(
                status_code=409,
                code="LINKED_TO_CREDIT_SALE",
                detail=(
                    "This was sold on an udhaar slip. Cancel the slip instead, and it takes this "
                    "line with it. Cancelling one alone would leave the customer's bill wrong."
                ),
            )
        product = product_service.resolve_product(
            db, product_id=original.product_id, outlet_id=shift.outlet_id
        )
        # Same bottle, same price, right count. The price table is not consulted again.
        corrected = (
            product_service.PricedLine(
                product,
                payload.replacement_quantity,
                original.list_price,
                original.unit_price,
                original.price_reason,
            )
            if payload.replacement_quantity is not None
            else None
        )
        before = _audit_snapshot(original)
        reversal, replacement = product_service.reverse_sale(
            db,
            original=original,
            reason=payload.reason,
            actor_id=actor.user.id,
            replacement=corrected,
        )
        audit.record(
            db,
            outlet_id=shift.outlet_id,
            table_name="non_fuel_sales",
            record_id=reversal.id,
            action=AuditAction.reversal,
            changed_by=actor.user.id,
            old_values=before,
            new_values=_audit_snapshot(reversal) | {"reason": payload.reason},
        )
        if replacement is not None:
            audit.record(
                db,
                outlet_id=shift.outlet_id,
                table_name="non_fuel_sales",
                record_id=replacement.id,
                action=AuditAction.insert,
                changed_by=actor.user.id,
                new_values=_audit_snapshot(replacement) | {"replaces": str(original.id)},
            )
        response = ProductSaleReversalResponse(
            reversal=_to_response(reversal, product),
            replacement=_to_response(replacement, product) if replacement is not None else None,
            original=_to_response(original, product, is_reversed=True),
        )
        db.commit()
    except Exception:
        db.rollback()
        idempotency.discard(db, key=key, endpoint=endpoint, user_id=actor.user.id)
        raise
    body = jsonable_encoder(response)
    idempotency.store(
        db, key=key, endpoint=endpoint, user_id=actor.user.id, status_code=201, body=body
    )
    return JSONResponse(status_code=201, content=body)
