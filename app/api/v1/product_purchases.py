"""Buying shop stock (CLAUDE.md §5.2a, §6.12). Manager floor: the bill is what the stock cost."""

from __future__ import annotations

import logging
from datetime import date
from decimal import Decimal
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    condecimal,
    model_validator,
)
from sqlalchemy import select, tuple_
from sqlalchemy.orm import Session

from app.api.cursor import DEFAULT_LIMIT, MAX_LIMIT, decode_cursor, encode_cursor
from app.api.deps import Actor, require_role
from app.api.v1.non_fuel_sales import _require_key
from app.api.v1.product_sales import PackCount, ReasonValue
from app.core import idempotency
from app.core.audit import AuditAction
from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.roles import Role, satisfies
from app.core.shifts import ShiftStatus
from app.db.session import get_db
from app.models.attachment import Attachment
from app.models.product import ProductPurchase
from app.models.shift import Shift
from app.services import attachments as attachment_service
from app.services import audit
from app.services import products as product_service
from app.services import purchases as purchase_service
from app.services.shifts import outlet_today

logger = logging.getLogger(__name__)

router = APIRouter(tags=["shop stock"])


class PurchaseLineIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    product_id: UUID
    quantity: PackCount
    # What the line cost in total, GST included: the figure printed on the bill. Zero is a free pack.
    line_cost: condecimal(max_digits=10, decimal_places=2, ge=0)

    def line(self) -> purchase_service.PurchaseLine:
        return purchase_service.PurchaseLine(self.product_id, self.quantity, self.line_cost)


class PurchaseCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Exactly one of these. A shift means the locker paid during it; a date alone means it did not.
    shift_id: UUID | None = None
    business_date: date | None = None
    supplier: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    bill_reference: str | None = Field(default=None, max_length=100)
    attachment_id: UUID
    lines: list[PurchaseLineIn] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def _shift_or_date(self) -> PurchaseCreate:
        if (self.shift_id is None) == (self.business_date is None):
            raise ValueError(
                "Send the open shift if the locker paid, or the bill's date if it did not."
            )
        return self


class PurchasePreview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lines: list[PurchaseLineIn] = Field(max_length=50)


class PurchaseTotal(BaseModel):
    total: Decimal


class PurchaseReversal(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: ReasonValue
    # The same bill, read correctly. Here because a closed shift takes no new purchase afterwards.
    replacement_lines: list[PurchaseLineIn] | None = Field(default=None, max_length=50)


class PurchaseLineResponse(BaseModel):
    product_id: UUID
    product_name: str
    pack_size: str
    quantity: int
    line_cost: Decimal


class PurchaseResponse(BaseModel):
    id: UUID
    business_date: date
    shift_id: UUID | None
    paid_from_locker: bool
    supplier: str
    bill_reference: str | None
    total: Decimal
    attachment_id: UUID
    lines: list[PurchaseLineResponse]
    reverses_id: UUID | None
    reversal_reason: str | None
    is_reversed: bool


class PurchasePage(BaseModel):
    items: list[PurchaseResponse]
    next_cursor: str | None


class PurchaseReversalResponse(BaseModel):
    reversal: PurchaseResponse
    replacement: PurchaseResponse | None
    original: PurchaseResponse


def _responses(db: Session, rows: list[ProductPurchase]) -> list[PurchaseResponse]:
    ids = [row.id for row in rows]
    lines = purchase_service.lines_of(db, ids)
    products = product_service.products_by_id(
        db, (line.product_id for group in lines.values() for line in group)
    )
    cancelled = set(
        db.execute(
            select(ProductPurchase.reverses_id).where(ProductPurchase.reverses_id.in_(ids))
        ).scalars()
    )
    return [
        PurchaseResponse(
            id=row.id,
            business_date=row.business_date,
            shift_id=row.shift_id,
            paid_from_locker=row.shift_id is not None,
            supplier=row.supplier,
            bill_reference=row.bill_reference,
            total=row.total,
            attachment_id=row.attachment_id,
            lines=[
                PurchaseLineResponse(
                    product_id=line.product_id,
                    product_name=products[line.product_id].name,
                    pack_size=products[line.product_id].pack_size,
                    quantity=line.quantity,
                    line_cost=line.line_cost,
                )
                for line in lines[row.id]
            ],
            reverses_id=row.reverses_id,
            reversal_reason=row.reversal_reason,
            is_reversed=row.id in cancelled,
        )
        for row in rows
    ]


def _snapshot(db: Session, row: ProductPurchase) -> dict[str, object]:
    return {
        "business_date": row.business_date,
        "shift_id": row.shift_id,
        "supplier": row.supplier,
        "bill_reference": row.bill_reference,
        "total": row.total,
        "reverses_id": row.reverses_id,
        "lines": [
            {
                "product_id": str(line.product_id),
                "quantity": line.quantity,
                "line_cost": str(line.line_cost),
            }
            for line in purchase_service.lines_of(db, [row.id])[row.id]
        ],
    }


def _open_shift(db: Session, shift_id: UUID, outlet_id: UUID) -> Shift:
    shift = db.get(Shift, shift_id)
    if shift is None or shift.outlet_id != outlet_id:
        raise AppError(status_code=404, code="SHIFT_NOT_FOUND", detail="No shift with that id.")
    if ShiftStatus(shift.status) is not ShiftStatus.open:
        raise AppError(
            status_code=409,
            code="SHIFT_NOT_OPEN",
            detail=(
                "Cash can only leave the locker on a shift that is open, and this one is not. An "
                "admin can reopen it if it is closed."
            ),
        )
    return shift


def _lines(db: Session, outlet_id: UUID, lines: list[PurchaseLineIn]) -> list[purchase_service.PurchaseLine]:
    """A retired product may still be bought: the bill is a fact, whatever the shop sells now."""
    for line in lines:
        product_service.resolve_product(db, product_id=line.product_id, outlet_id=outlet_id)
    return [line.line() for line in lines]


@router.get("/product-purchases", response_model=PurchasePage)
def list_purchases(
    business_date: date | None = Query(default=None),
    limit: int = Query(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT),
    cursor: str | None = Query(default=None),
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
) -> PurchasePage:
    """Bills, last entered first. Cancelled ones stay, with the row that cancelled them (§6.9)."""
    statement = (
        select(ProductPurchase)
        .where(ProductPurchase.outlet_id == actor.outlet_id)
        .order_by(ProductPurchase.created_at.desc(), ProductPurchase.id.desc())
    )
    if business_date is not None:
        statement = statement.where(ProductPurchase.business_date == business_date)
    if cursor is not None:
        statement = statement.where(
            tuple_(ProductPurchase.created_at, ProductPurchase.id) < tuple_(*decode_cursor(cursor))
        )
    rows = list(db.execute(statement.limit(limit + 1)).scalars())
    page = rows[:limit]
    return PurchasePage(
        items=_responses(db, page),
        next_cursor=encode_cursor(page[-1].created_at, page[-1].id) if len(rows) > limit else None,
    )


@router.post("/product-purchases/preview", response_model=PurchaseTotal)
def preview_purchase(
    payload: PurchasePreview,
    actor: Actor = Depends(require_role(Role.manager)),
) -> PurchaseTotal:
    """What the lines come to, to hold against the bill. Writes nothing (§14)."""
    return PurchaseTotal(total=sum((line.line_cost for line in payload.lines), Decimal("0.00")))


@router.post("/product-purchases", response_model=PurchaseResponse, status_code=201)
def create_purchase(
    payload: PurchaseCreate,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_settings),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> Any:
    """Record a bill. **Never an expense**: the money became stock, and its cost is counted when the
    bottle sells (§6.4, §14)."""
    key = _require_key(idempotency_key)
    endpoint = "POST /product-purchases"
    replay = idempotency.begin(
        db,
        key=key,
        endpoint=endpoint,
        user_id=actor.user.id,
        request_fingerprint=idempotency.fingerprint(path_params={}, body=jsonable_encoder(payload)),
    )
    if replay is not None:
        return JSONResponse(status_code=replay.status_code, content=replay.body)
    try:
        if payload.shift_id is not None:
            # §3 rule 7: the shift owns its date.
            on = _open_shift(db, payload.shift_id, actor.outlet_id).business_date
        else:
            on = payload.business_date
            if on > outlet_today(settings.TZ_DISPLAY):
                raise AppError(
                    status_code=422,
                    code="BUSINESS_DATE_IN_FUTURE",
                    detail="That date has not happened yet.",
                )
        lines = _lines(db, actor.outlet_id, payload.lines)
        attachment = db.get(Attachment, payload.attachment_id)
        if attachment is None:
            raise AppError(
                status_code=404, code="ATTACHMENT_NOT_FOUND", detail="No attachment with that id."
            )
        attachment_service.link(db, attachment=attachment, outlet_id=actor.outlet_id)
        row = purchase_service.record(
            db,
            outlet_id=actor.outlet_id,
            business_date=on,
            shift_id=payload.shift_id,
            supplier=payload.supplier,
            bill_reference=payload.bill_reference,
            attachment_id=attachment.id,
            lines=lines,
            actor_id=actor.user.id,
        )
        audit.record(
            db,
            outlet_id=actor.outlet_id,
            table_name="product_purchases",
            record_id=row.id,
            action=AuditAction.insert,
            changed_by=actor.user.id,
            new_values=_snapshot(db, row),
        )
        body = jsonable_encoder(_responses(db, [row])[0])
        db.commit()
    except Exception:
        db.rollback()
        idempotency.discard(db, key=key, endpoint=endpoint, user_id=actor.user.id)
        raise
    idempotency.store(
        db, key=key, endpoint=endpoint, user_id=actor.user.id, status_code=201, body=body
    )
    logger.info("stock purchase recorded", extra={"purchase_id": body["id"], "total": body["total"]})
    return JSONResponse(status_code=201, content=body)


@router.post(
    "/product-purchases/{purchase_id}/reversals",
    response_model=PurchaseReversalResponse,
    status_code=201,
)
def reverse_purchase(
    purchase_id: UUID,
    payload: PurchaseReversal,
    actor: Actor = Depends(require_role(Role.manager)),
    db: Session = Depends(get_db),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> Any:
    """Cancel a bill, or cancel it and enter it again correctly. Admin once its shift is locked."""
    key = _require_key(idempotency_key)
    endpoint = "POST /product-purchases/{purchase_id}/reversals"
    replay = idempotency.begin(
        db,
        key=key,
        endpoint=endpoint,
        user_id=actor.user.id,
        request_fingerprint=idempotency.fingerprint(
            path_params={"purchase_id": purchase_id}, body=jsonable_encoder(payload)
        ),
    )
    if replay is not None:
        return JSONResponse(status_code=replay.status_code, content=replay.body)
    try:
        original = db.get(ProductPurchase, purchase_id)
        if original is None or original.outlet_id != actor.outlet_id:
            raise AppError(
                status_code=404, code="PURCHASE_NOT_FOUND", detail="No purchase with that id."
            )
        shift = db.get(Shift, original.shift_id) if original.shift_id is not None else None
        if (
            shift is not None
            and ShiftStatus(shift.status) is ShiftStatus.locked
            and not satisfies(actor.role, Role.admin)
        ):
            raise AppError(
                status_code=403,
                code="LOCKED_SHIFT_REVERSAL_REQUIRES_ADMIN",
                detail="That day is locked, so only an admin can cancel a purchase on it.",
            )
        before = _snapshot(db, original)
        reversal, replacement = purchase_service.reverse(
            db,
            original=original,
            reason=payload.reason,
            actor_id=actor.user.id,
            replacement_lines=(
                _lines(db, actor.outlet_id, payload.replacement_lines)
                if payload.replacement_lines
                else None
            ),
        )
        audit.record(
            db,
            outlet_id=actor.outlet_id,
            table_name="product_purchases",
            record_id=reversal.id,
            action=AuditAction.reversal,
            changed_by=actor.user.id,
            old_values=before,
            new_values=_snapshot(db, reversal) | {"reason": payload.reason},
        )
        if replacement is not None:
            audit.record(
                db,
                outlet_id=actor.outlet_id,
                table_name="product_purchases",
                record_id=replacement.id,
                action=AuditAction.insert,
                changed_by=actor.user.id,
                new_values=_snapshot(db, replacement) | {"replaces": str(original.id)},
            )
        rows = _responses(db, [r for r in (reversal, original, replacement) if r is not None])
        body = jsonable_encoder(
            PurchaseReversalResponse(
                reversal=rows[0],
                original=rows[1],
                replacement=rows[2] if replacement is not None else None,
            )
        )
        db.commit()
    except Exception:
        db.rollback()
        idempotency.discard(db, key=key, endpoint=endpoint, user_id=actor.user.id)
        raise
    idempotency.store(
        db, key=key, endpoint=endpoint, user_id=actor.user.id, status_code=201, body=body
    )
    return JSONResponse(status_code=201, content=body)
