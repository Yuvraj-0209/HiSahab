"""Shop stock: prices, sale lines, and the udhaar slips they are sold on (CLAUDE.md §6.12).

A product sale is a `NonFuelSale` row with a product on it, so §6.4 needed no second table and no
new term: `non_fuel_sales_total` already adds it to the sales side.

No FastAPI here; every refusal is an `AppError`.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.models.cash import NonFuelSale
from app.models.credit import CreditSale
from app.models.product import Product, ProductPrice
from app.services.cash import append_reversal

ZERO = Decimal("0.00")


def label(product: Product) -> str:
    return f"{product.name} {product.pack_size}"


# --- products and prices ------------------------------------------------------


def resolve_product(
    db: Session, *, product_id: UUID, outlet_id: UUID, for_sale: bool = False
) -> Product:
    """404 for another outlet's product, so its existence is not leaked across tenants."""
    product = db.get(Product, product_id)
    if product is None or product.outlet_id != outlet_id:
        raise AppError(status_code=404, code="PRODUCT_NOT_FOUND", detail="No product with that id.")
    if for_sale and not product.is_active:
        raise AppError(
            status_code=409,
            code="PRODUCT_INACTIVE",
            detail=f"{label(product)} is no longer sold. An admin can bring it back under Products.",
        )
    return product


def prices_on(db: Session, *, outlet_id: UUID, on: date) -> dict[UUID, Decimal]:
    """Every product's selling price on a business date. A product with none is absent.

    `DISTINCT ON` with the last-entered row first: two rows for one date are a price and its
    correction (§5.2a).
    """
    rows = db.execute(
        select(ProductPrice.product_id, ProductPrice.selling_price)
        .distinct(ProductPrice.product_id)
        .join(Product, Product.id == ProductPrice.product_id)
        .where(Product.outlet_id == outlet_id, ProductPrice.effective_from <= on)
        .order_by(
            ProductPrice.product_id,
            ProductPrice.effective_from.desc(),
            ProductPrice.created_at.desc(),
            ProductPrice.id.desc(),
        )
    )
    return dict(rows.tuples().all())


# --- sale lines ----------------------------------------------------------------


@dataclass(frozen=True)
class SaleLine:
    """What a caller asked for. Never an amount: that is worked out here (§3 rule 7)."""

    product_id: UUID
    quantity: int
    unit_price: Decimal | None = None
    price_reason: str | None = None


@dataclass(frozen=True)
class PricedLine:
    product: Product
    quantity: int
    list_price: Decimal
    unit_price: Decimal
    price_reason: str | None

    @property
    def amount(self) -> Decimal:
        return self.unit_price * self.quantity


def _checked_price(
    product: Product, *, list_price: Decimal, unit_price: Decimal | None, reason: str | None
) -> tuple[Decimal, str | None]:
    """The price charged and its reason. A price equal to the list price needs no reason."""
    if unit_price is None or unit_price == list_price:
        return list_price, None
    if reason is None:
        raise AppError(
            status_code=422,
            code="PRICE_REASON_REQUIRED",
            detail=(
                f"{label(product)} normally sells for ₹{list_price}. Say why it went for "
                f"₹{unit_price}, so whoever reviews the day can see it."
            ),
        )
    return unit_price, reason


def price_lines(
    db: Session,
    *,
    outlet_id: UUID,
    on: date,
    lines: Iterable[SaleLine],
    already_sold: frozenset[UUID] = frozenset(),
) -> list[PricedLine]:
    """Turn what was typed into what it is worth, or refuse the lot.

    `already_sold` names products on the row being corrected: retiring a product must not stop
    somebody fixing a sale made while it was still on the shelf.
    """
    prices = prices_on(db, outlet_id=outlet_id, on=on)
    priced: list[PricedLine] = []
    for line in lines:
        product = resolve_product(
            db,
            product_id=line.product_id,
            outlet_id=outlet_id,
            for_sale=line.product_id not in already_sold,
        )
        list_price = prices.get(product.id)
        if list_price is None:
            raise AppError(
                status_code=409,
                code="NO_PRODUCT_PRICE_FOR_DATE",
                detail=(
                    f"{label(product)} has no selling price on {on:%d %b %Y}. An admin sets it "
                    "under Products."
                ),
            )
        unit_price, reason = _checked_price(
            product, list_price=list_price, unit_price=line.unit_price, reason=line.price_reason
        )
        priced.append(PricedLine(product, line.quantity, list_price, unit_price, reason))
    return priced


def total_of(lines: Iterable[PricedLine]) -> Decimal:
    return sum((line.amount for line in lines), ZERO)


def add_sales(
    db: Session,
    *,
    shift_id: UUID,
    lines: Iterable[PricedLine],
    actor_id: UUID,
    credit_sale_id: UUID | None = None,
) -> list[NonFuelSale]:
    rows = [
        NonFuelSale(
            shift_id=shift_id,
            amount=line.amount,
            product_id=line.product.id,
            quantity=line.quantity,
            list_price=line.list_price,
            unit_price=line.unit_price,
            price_reason=line.price_reason,
            credit_sale_id=credit_sale_id,
            created_by=actor_id,
        )
        for line in lines
    ]
    db.add_all(rows)
    db.flush()
    return rows


def correct_sale(
    row: NonFuelSale,
    product: Product,
    *,
    quantity: int | None,
    unit_price: Decimal | None,
    price_reason: str | None,
) -> Decimal:
    """Change an open shift's line in place and return how far its amount moved.

    `list_price` stays as recorded: it is what the price was believed to be when the bottle sold.
    """
    before = row.amount
    if unit_price is not None or price_reason is not None:
        row.unit_price, row.price_reason = _checked_price(
            product,
            list_price=row.list_price,
            unit_price=unit_price if unit_price is not None else row.unit_price,
            reason=price_reason or row.price_reason,
        )
    if quantity is not None:
        row.quantity = quantity
    row.amount = row.unit_price * row.quantity
    return row.amount - before


def reverse_sale(
    db: Session,
    *,
    original: NonFuelSale,
    reason: str,
    actor_id: UUID,
    replacement: PricedLine | None = None,
    reversal_credit_sale_id: UUID | None = None,
) -> tuple[NonFuelSale, NonFuelSale | None]:
    """§6.9 for a product line. The quantity is negated with the amount, so stock comes back too."""
    reversal, _ = append_reversal(
        db,
        original,
        reason=reason,
        actor_id=actor_id,
        carry=("shift_id", "description", "product_id", "list_price", "unit_price", "price_reason"),
        reversal_values={"quantity": -original.quantity, "credit_sale_id": reversal_credit_sale_id},
        already_reversed_code="NON_FUEL_SALE_ALREADY_REVERSED",
        already_reversed_detail="This sale has already been cancelled.",
    )
    if replacement is None:
        return reversal, None
    [row] = add_sales(db, shift_id=original.shift_id, lines=[replacement], actor_id=actor_id)
    return reversal, row


# --- oil on an udhaar slip -------------------------------------------------------


def lines_by_slip(
    db: Session, credit_sale_ids: Sequence[UUID]
) -> dict[UUID, list[tuple[NonFuelSale, Product]]]:
    """The product lines of each slip. A reversal slip owns the negated lines, so for every slip,
    `amount = its lines + the part that is not a product`."""
    found: dict[UUID, list[tuple[NonFuelSale, Product]]] = defaultdict(list)
    if credit_sale_ids:
        for sale, product in db.execute(
            select(NonFuelSale, Product)
            .join(Product, Product.id == NonFuelSale.product_id)
            .where(NonFuelSale.credit_sale_id.in_(credit_sale_ids))
            .order_by(NonFuelSale.created_at, NonFuelSale.id)
        ):
            found[sale.credit_sale_id].append((sale, product))
    return found


def cancel_slip_lines(
    db: Session, *, original: CreditSale, reversal: CreditSale, reason: str, actor_id: UUID
) -> list[NonFuelSale]:
    """Cancel every product line of a slip that is being cancelled, in the same transaction."""
    return [
        reverse_sale(
            db, original=row, reason=reason, actor_id=actor_id, reversal_credit_sale_id=reversal.id
        )[0]
        for row, _ in lines_by_slip(db, [original.id])[original.id]
    ]


def products_by_id(db: Session, ids: Iterable[UUID | None]) -> dict[UUID, Product]:
    wanted = {i for i in ids if i is not None}
    if not wanted:
        return {}
    return {p.id: p for p in db.execute(select(Product).where(Product.id.in_(wanted))).scalars()}
