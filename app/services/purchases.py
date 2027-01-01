"""Buying shop stock: the bill, its lines, and what left the locker (CLAUDE.md §5.2a, §6.4)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session, aliased

from app.core.errors import AppError
from app.models.product import ProductPurchase, ProductPurchaseLine

ZERO = Decimal("0.00")


@dataclass(frozen=True)
class PurchaseLine:
    product_id: UUID
    quantity: int
    line_cost: Decimal


def cash_stock_purchases_total(db: Session, *, shift_id: UUID) -> Decimal:
    """§6.4's thirteenth term. A purchase carries a shift only when the locker paid for it, so the
    shift is the whole filter. Reversals are negative and net out."""
    return db.execute(
        select(func.coalesce(func.sum(ProductPurchase.total), ZERO)).where(
            ProductPurchase.shift_id == shift_id
        )
    ).scalar_one()


def lines_of(db: Session, purchase_ids: Sequence[UUID]) -> dict[UUID, list[ProductPurchaseLine]]:
    found: dict[UUID, list[ProductPurchaseLine]] = {i: [] for i in purchase_ids}
    if purchase_ids:
        for line in db.execute(
            select(ProductPurchaseLine)
            .where(ProductPurchaseLine.purchase_id.in_(purchase_ids))
            .order_by(ProductPurchaseLine.created_at, ProductPurchaseLine.id)
        ).scalars():
            found[line.purchase_id].append(line)
    return found


def record(
    db: Session,
    *,
    outlet_id: UUID,
    business_date: date,
    shift_id: UUID | None,
    supplier: str,
    bill_reference: str | None,
    attachment_id: UUID,
    lines: Sequence[PurchaseLine],
    actor_id: UUID,
) -> ProductPurchase:
    total = sum((line.line_cost for line in lines), ZERO)
    if total <= 0:
        raise AppError(
            status_code=422,
            code="PURCHASE_HAS_NO_COST",
            detail="A purchase needs a cost on at least one line. A free pack can sit beside a paid one.",
        )
    row = ProductPurchase(
        outlet_id=outlet_id,
        business_date=business_date,
        shift_id=shift_id,
        supplier=supplier,
        bill_reference=bill_reference,
        total=total,
        attachment_id=attachment_id,
        created_by=actor_id,
    )
    db.add(row)
    db.flush()
    _add_lines(db, row, lines, actor_id)
    return row


def _add_lines(
    db: Session, purchase: ProductPurchase, lines: Sequence[PurchaseLine], actor_id: UUID
) -> None:
    db.add_all(
        ProductPurchaseLine(
            purchase_id=purchase.id,
            product_id=line.product_id,
            quantity=line.quantity,
            line_cost=line.line_cost,
            created_by=actor_id,
        )
        for line in lines
    )
    db.flush()


def reversal_of(db: Session, *, purchase_id: UUID) -> UUID | None:
    return db.execute(
        select(ProductPurchase.id).where(ProductPurchase.reverses_id == purchase_id)
    ).scalar_one_or_none()


def reverse(
    db: Session,
    *,
    original: ProductPurchase,
    reason: str,
    actor_id: UUID,
    replacement_lines: Sequence[PurchaseLine] | None,
) -> tuple[ProductPurchase, ProductPurchase | None]:
    """§6.9, with the lines negated too so the stock leaves with the money.

    Both new rows keep the original's date and shift, so the day that was wrong is the day that is
    corrected, and its bill photo (§5.3): it is the same piece of paper.
    """
    if original.reverses_id is not None:
        raise AppError(
            status_code=409,
            code="CANNOT_REVERSE_A_REVERSAL",
            detail="This row is itself a cancellation. Record the right purchase as a new one.",
        )
    if reversal_of(db, purchase_id=original.id) is not None:
        raise AppError(
            status_code=409, code="ALREADY_REVERSED", detail="This purchase has already been cancelled."
        )
    reversal = ProductPurchase(
        outlet_id=original.outlet_id,
        business_date=original.business_date,
        shift_id=original.shift_id,
        supplier=original.supplier,
        bill_reference=original.bill_reference,
        total=-original.total,
        attachment_id=original.attachment_id,
        reverses_id=original.id,
        reversal_reason=reason,
        created_by=actor_id,
    )
    db.add(reversal)
    db.flush()
    _add_lines(
        db,
        reversal,
        [
            PurchaseLine(line.product_id, -line.quantity, -line.line_cost)
            for line in lines_of(db, [original.id])[original.id]
        ],
        actor_id,
    )
    if not replacement_lines:
        return reversal, None
    replacement = record(
        db,
        outlet_id=original.outlet_id,
        business_date=original.business_date,
        shift_id=original.shift_id,
        supplier=original.supplier,
        bill_reference=original.bill_reference,
        attachment_id=original.attachment_id,
        lines=replacement_lines,
        actor_id=actor_id,
    )
    return reversal, replacement


def live_purchase_for_attachment(db: Session, *, attachment_id: UUID) -> UUID | None:
    """§5.3's one-photo-one-live-row rule, from the purchase side."""
    reversal = aliased(ProductPurchase)
    return db.execute(
        select(ProductPurchase.id).where(
            ProductPurchase.attachment_id == attachment_id,
            ProductPurchase.reverses_id.is_(None),
            ~select(reversal.id).where(reversal.reverses_id == ProductPurchase.id).exists(),
        )
    ).scalars().first()
