"""What should be on the shelf, what is missing, and what the bottles cost (CLAUDE.md §6.12).

Nothing here is stored. Every figure is replayed from the counts, purchases and sales, which is
§6.6's rule for a balance and §6.12's for stock: a stored level drifts, and then nobody knows
which of the two numbers is wrong.

`replay` is pure arithmetic over a list of events, so its tests need no database. `history` is the
part that reads one.
"""

from __future__ import annotations

from collections import defaultdict, deque
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session, aliased

from app.core.shifts import ShiftStatus
from app.models.cash import NonFuelSale
from app.models.product import Product, ProductCount, ProductPurchase, ProductPurchaseLine
from app.models.shift import Shift

_PAISA = Decimal("0.01")
ZERO = Decimal("0.00")


@dataclass(frozen=True)
class Event:
    """One thing that happened to one product.

    `cost` is the line's total for a purchase and the **unit** cost for a count, where only the
    first one uses it. `comparable` is False for a count whose days are not all entered yet.
    """

    kind: Literal["purchase", "sale", "count"]
    on: date
    key: object
    quantity: int
    cost: Decimal | None = None
    comparable: bool = True


@dataclass
class _Lot:
    quantity: int
    cost: Decimal | None  # None: nobody ever said what these cost

    def take(self, quantity: int) -> Decimal | None:
        """Remove packs and return their share of the cost.

        Rounded to the paisa, and the remainder stays with the lot, so the last pack out carries
        whatever is left and the whole bill is always spent exactly once.
        """
        if self.cost is None:
            share = None
        elif quantity == self.quantity:
            share = self.cost
        else:
            share = (self.cost * quantity / self.quantity).quantize(_PAISA, ROUND_HALF_UP)
        self.quantity -= quantity
        if share is not None:
            self.cost -= share
        return share


@dataclass
class _Bill:
    """The cost of one sale or one missing quantity, which may have to wait for its purchase."""

    waiting: int = 0
    total: Decimal | None = ZERO

    def add(self, share: Decimal | None) -> None:
        self.total = None if share is None or self.total is None else self.total + share

    @property
    def cost(self) -> Decimal | None:
        return None if self.waiting else self.total


@dataclass(frozen=True)
class CountResult:
    is_first: bool = False
    waiting: bool = False
    should_be: int | None = None
    # Positive is missing, negative is more than expected.
    missing: int | None = None
    cost: Decimal | None = None


@dataclass
class Replay:
    # None until the first count: before that nobody has looked, and 0 would claim they had.
    on_shelf: int | None = None
    value: Decimal | None = None
    sale_costs: dict[object, Decimal | None] = field(default_factory=dict)
    counts: dict[object, CountResult] = field(default_factory=dict)


def replay(events: Iterable[Event]) -> Replay:
    """Walk one product's events, oldest first, costing the oldest packs first.

    Holds to the paisa whenever every cost is known:

        starting value + purchases = cost of sales + cost of missing + value on the shelf
    """
    result = Replay()
    lots: deque[_Lot] = deque()
    unpaid: deque[_Bill] = deque()  # sold before the purchase that covers them was entered
    last_cost: tuple[Decimal, int] | None = None
    bills: dict[object, _Bill] = {}

    def put_in(quantity: int, cost: Decimal | None) -> None:
        lot = _Lot(quantity, cost)
        while unpaid and lot.quantity:
            bill = unpaid[0]
            packs = min(bill.waiting, lot.quantity)
            bill.add(lot.take(packs))
            bill.waiting -= packs
            if not bill.waiting:
                unpaid.popleft()
        if lot.quantity:
            lots.append(lot)

    def take_out(quantity: int) -> _Bill:
        bill = _Bill(waiting=quantity)
        while bill.waiting and lots:
            packs = min(bill.waiting, lots[0].quantity)
            bill.add(lots[0].take(packs))
            bill.waiting -= packs
            if not lots[0].quantity:
                lots.popleft()
        if bill.waiting:
            unpaid.append(bill)
        return bill

    for event in events:
        if event.kind == "count":
            if result.on_shelf is None:
                result.counts[event.key] = CountResult(is_first=True)
                if event.quantity:
                    cost = None if event.cost is None else event.cost * event.quantity
                    put_in(event.quantity, cost)
                    last_cost = None if cost is None else (cost, event.quantity)
                result.on_shelf = event.quantity
            elif not event.comparable:
                result.counts[event.key] = CountResult(waiting=True)
            else:
                expected = result.on_shelf
                missing = expected - event.quantity
                cost: Decimal | None = ZERO
                if missing > 0:
                    cost = take_out(missing).cost
                elif missing < 0:
                    # Found, not bought. The last known unit cost is the only honest guess.
                    found = -missing
                    cost = (
                        None
                        if last_cost is None
                        else (last_cost[0] * found / last_cost[1]).quantize(_PAISA, ROUND_HALF_UP)
                    )
                    put_in(found, cost)
                    cost = None if cost is None else -cost
                result.counts[event.key] = CountResult(
                    should_be=expected, missing=missing, cost=cost
                )
                result.on_shelf = event.quantity
        elif result.on_shelf is None:
            # Before anybody counted. The first count already includes it.
            if event.kind == "sale":
                result.sale_costs[event.key] = None
        elif event.kind == "purchase":
            put_in(event.quantity, event.cost)
            last_cost = None if event.cost is None else (event.cost, event.quantity)
            result.on_shelf += event.quantity
        else:
            bills[event.key] = take_out(event.quantity)
            result.on_shelf -= event.quantity

    result.sale_costs |= {key: bill.cost for key, bill in bills.items()}
    if result.on_shelf is not None and result.on_shelf >= 0:
        costs = [lot.cost for lot in lots]
        result.value = None if None in costs else sum(costs, ZERO)
    return result


# --- reading it from the database -------------------------------------------------


def _live(model: type) -> object:
    """Neither a reversal nor cancelled by one. A pair shares a date, so dropping both nets it out."""
    reversal = aliased(model)
    return model.reverses_id.is_(None) & ~(
        select(reversal.id).where(reversal.reverses_id == model.id).exists()
    )


@dataclass(frozen=True)
class SoldLine:
    sale: NonFuelSale
    on: date
    cost: Decimal | None


@dataclass(frozen=True)
class ProductHistory:
    product: Product
    replay: Replay
    counts: list[ProductCount]  # oldest first
    sales: list[SoldLine]


def _entered_through(db: Session, *, outlet_id: UUID) -> tuple[date | None, date | None]:
    """(latest date with a closed shift, earliest date with an open one)."""
    is_open = Shift.status == ShiftStatus.open.value
    return db.execute(
        select(
            func.max(Shift.business_date).filter(~is_open),
            func.min(Shift.business_date).filter(is_open),
        ).where(Shift.outlet_id == outlet_id)
    ).one()._tuple()


_RANK = {"purchase": 0, "sale": 1, "count": 2}


def history(db: Session, *, outlet_id: UUID) -> list[ProductHistory]:
    """Every product's replay, by name. A few thousand short rows a year, read in four queries.

    Within one date: bought, then sold, then counted, because a count is dated "after that day's
    sales". Entry order breaks the remaining ties.
    """
    products = db.execute(
        select(Product)
        .where(Product.outlet_id == outlet_id)
        .order_by(func.lower(Product.name), func.lower(Product.pack_size))
    ).scalars().all()
    latest_closed, earliest_open = _entered_through(db, outlet_id=outlet_id)

    def entered(on: date) -> bool:
        return (
            latest_closed is not None
            and latest_closed >= on
            and (earliest_open is None or earliest_open > on)
        )

    events: dict[UUID, list[tuple[tuple, Event]]] = defaultdict(list)
    counts: dict[UUID, list[ProductCount]] = defaultdict(list)
    sales: dict[UUID, list[tuple[NonFuelSale, date]]] = defaultdict(list)

    def note(product_id: UUID, event: Event, created: object, row_id: UUID) -> None:
        events[product_id].append(((event.on, _RANK[event.kind], created, row_id), event))

    for line, on in db.execute(
        select(ProductPurchaseLine, ProductPurchase.business_date)
        .join(ProductPurchase, ProductPurchase.id == ProductPurchaseLine.purchase_id)
        .where(ProductPurchase.outlet_id == outlet_id, _live(ProductPurchase))
    ):
        event = Event("purchase", on, line.id, line.quantity, line.line_cost)
        note(line.product_id, event, line.created_at, line.id)
    for sale, on in db.execute(
        select(NonFuelSale, Shift.business_date)
        .join(Shift, Shift.id == NonFuelSale.shift_id)
        .where(Shift.outlet_id == outlet_id, NonFuelSale.product_id.is_not(None), _live(NonFuelSale))
        .order_by(Shift.business_date, NonFuelSale.created_at, NonFuelSale.id)
    ):
        note(sale.product_id, Event("sale", on, sale.id, sale.quantity), sale.created_at, sale.id)
        sales[sale.product_id].append((sale, on))
    for row in db.execute(
        select(ProductCount)
        .join(Product, Product.id == ProductCount.product_id)
        .where(Product.outlet_id == outlet_id)
        .order_by(ProductCount.business_date)
    ).scalars():
        event = Event(
            "count", row.business_date, row.id, row.counted_quantity, row.starting_unit_cost,
            entered(row.business_date),
        )
        note(row.product_id, event, row.created_at, row.id)
        counts[row.product_id].append(row)

    found = []
    for product in products:
        ordered = [event for _, event in sorted(events[product.id], key=lambda pair: pair[0])]
        replayed = replay(ordered)
        found.append(
            ProductHistory(
                product=product,
                replay=replayed,
                counts=counts[product.id],
                sales=[
                    SoldLine(sale, on, replayed.sale_costs[sale.id])
                    for sale, on in sales[product.id]
                ],
            )
        )
    return found


# --- what the shop earned in a window --------------------------------------------------


@dataclass(frozen=True)
class ShopLine:
    product: Product
    quantity: int
    sales: Decimal
    cost: Decimal | None

    @property
    def margin(self) -> Decimal | None:
        return None if self.cost is None else self.sales - self.cost


def shop_lines(
    db: Session, *, outlet_id: UUID, date_from: date, date_to: date
) -> list[ShopLine]:
    """Each product that sold in the window, biggest first. One uncosted sale makes its cost None."""
    lines = []
    for item in history(db, outlet_id=outlet_id):
        sold = [line for line in item.sales if date_from <= line.on <= date_to]
        if sold:
            costs = [line.cost for line in sold]
            lines.append(
                ShopLine(
                    product=item.product,
                    quantity=sum(line.sale.quantity for line in sold),
                    sales=sum((line.sale.amount for line in sold), ZERO),
                    cost=None if None in costs else sum(costs, ZERO),
                )
            )
    return sorted(lines, key=lambda line: -line.sales)
