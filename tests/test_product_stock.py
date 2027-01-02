"""Counting the shelf, what is missing, and what the bottles cost (CLAUDE.md §6.12)."""

from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import text

from app.services.stock import Event, replay

D = Decimal


def day(n: int) -> date:
    return date(2026, 12, n)


def count(n, quantity, cost=None, comparable=True):
    return Event("count", day(n), f"count-{n}", quantity, D(cost) if cost else None, comparable)


def bought(n, quantity, cost):
    return Event("purchase", day(n), f"buy-{n}", quantity, D(cost))


def sold(n, quantity):
    return Event("sale", day(n), f"sale-{n}", quantity)


# --- the arithmetic, with no database ---------------------------------------------


def test_the_worked_example():
    result = replay([count(1, 10, "300.00"), bought(5, 12, "3600.00"), sold(6, 4), count(7, 17), sold(8, 1)])
    seen = result.counts["count-7"]
    assert (seen.should_be, seen.missing, seen.cost) == (18, 1, D("300.00"))
    assert result.on_shelf == 16  # from the 17 counted, not from the 18 expected


def test_the_oldest_bottles_go_first():
    result = replay([count(1, 2, "100.00"), bought(2, 10, "2000.00"), sold(3, 3)])
    assert result.sale_costs["sale-3"] == D("400.00")  # two at ₹100, one at ₹200
    assert result.value == D("1800.00")


@pytest.mark.parametrize("bill", ["1000.00", "100.01", "0.05", "0.00"])
def test_costs_tie_out_to_the_paisa_when_a_bill_does_not_divide(bill):
    events = [count(1, 3, "33.33"), bought(2, 7, bill), sold(3, 4), sold(4, 1), count(5, 3), sold(6, 1)]
    result = replay(events)
    spent = sum(result.sale_costs.values()) + result.counts["count-5"].cost
    assert D("99.99") + D(bill) == spent + result.value


def test_a_sale_typed_before_its_purchase_is_costed_when_the_bill_arrives():
    early = [count(1, 0), sold(2, 3)]
    assert (replay(early).on_shelf, replay(early).sale_costs["sale-2"]) == (-3, None)
    result = replay([*early, bought(3, 10, "1000.00")])
    assert (result.on_shelf, result.sale_costs["sale-2"], result.value) == (7, D("300.00"), D("700.00"))


def test_more_on_the_shelf_than_expected_is_found_at_the_last_known_cost():
    result = replay([count(1, 5, "100.00"), sold(2, 1), count(3, 6)])
    assert (result.counts["count-3"].missing, result.counts["count-3"].cost) == (-2, D("-200.00"))
    assert result.value == D("600.00")


def test_a_count_ahead_of_entry_compares_nothing():
    result = replay([count(1, 10, "100.00"), count(9, 4, comparable=False)])
    waiting = result.counts["count-9"]
    assert waiting.waiting and waiting.should_be is None and waiting.missing is None
    assert result.on_shelf == 10


def test_nothing_is_known_before_the_first_count():
    result = replay([bought(1, 5, "500.00"), sold(2, 1)])
    assert (result.on_shelf, result.value, result.sale_costs["sale-2"]) == (None, None, None)


# --- over HTTP ------------------------------------------------------------------------


@pytest.fixture
def shelf(client, engine, make_user, make_shift, make_attachment, auth_headers, clean_cash, clean_products):
    class Shelf:
        manager = auth_headers(make_user("manager"))
        attendant_id = make_user("attendant")
        attendant = auth_headers(attendant_id)
        keys = iter(range(1000))

        async def count(self, n, quantity, product, headers=None, **extra):
            line = {"product_id": str(product), "counted_quantity": quantity, **extra}
            return await client.post(
                "/api/v1/product-counts",
                json={"business_date": str(day(n)), "lines": [line]},
                headers=headers or self.manager,
            )

        async def trade(self, n, product, quantity, *, closed=True):
            """One day: open it, sell some, close it."""
            shift = make_shift(self.attendant_id, business_date=day(n), sequence=1)
            if quantity:
                response = await client.post(
                    f"/api/v1/shifts/{shift}/product-sales",
                    json={"lines": [{"product_id": str(product), "quantity": quantity}]},
                    headers={**self.attendant, "Idempotency-Key": f"trade-{next(self.keys)}"},
                )
                assert response.status_code == 201, response.text
            if closed:
                self.close(shift)
            return shift

        def close(self, shift):
            with engine.begin() as connection:
                connection.execute(
                    text("UPDATE shifts SET status='closed', ended_at=started_at + interval '9 hours' WHERE id=:id")
                    .bindparams(id=shift)
                )

        async def stock(self):
            return (await client.get("/api/v1/product-stock", headers=self.manager)).json()

        async def counts(self, product):
            url = f"/api/v1/product-counts?product_id={product}"
            return (await client.get(url, headers=self.manager)).json()["items"]

        async def get(self, path):
            return (await client.get(f"/api/v1/{path}", headers=self.manager)).json()

    return Shelf()


pytestmark = pytest.mark.anyio


async def test_a_first_count_needs_the_unit_cost(shelf, make_product):
    oil = make_product()
    refused = await shelf.count(1, 10, oil)
    assert refused.status_code == 422 and refused.json()["code"] == "FIRST_COUNT_NEEDS_COST"
    assert (await shelf.count(1, 0, oil)).status_code == 201  # none on the shelf, so nothing to cost
    assert (await shelf.count(2, 10, make_product(name="Coolant"), starting_unit_cost="90.00")).status_code == 201


async def test_the_shelf_from_count_to_count(shelf, make_product):
    oil = make_product(low_stock_level=8)
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    await shelf.trade(2, oil, 4)
    [row] = await shelf.stock()
    assert (row["on_shelf"], row["value"], row["is_low"]) == (6, "1800.00", True)

    [seen] = (await shelf.count(2, 5, oil)).json()["items"]
    assert (seen["should_be"], seen["missing"], seen["missing_cost"]) == (6, 1, "300.00")
    assert (await shelf.stock())[0]["on_shelf"] == 5


async def test_a_count_waits_until_its_days_are_entered(shelf, make_product):
    oil = make_product()
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    await shelf.trade(2, oil, 1)
    [early] = (await shelf.count(3, 7, oil)).json()["items"]
    assert early["waiting"] is True and early["missing"] is None

    shift = await shelf.trade(3, oil, 2, closed=False)
    assert (await shelf.counts(oil))[0]["waiting"] is True
    shelf.close(shift)
    assert (await shelf.counts(oil))[0]["missing"] == 0


async def test_the_count_sheet_never_says_what_to_expect(shelf, make_product):
    oil = make_product()
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    assert await shelf.get("product-counts/sheet?business_date=2026-12-05") == [
        {"product_id": str(oil), "name": "Engine oil", "pack_size": "1 L", "needs_cost": False, "already_counted": False}
    ]


async def test_one_count_per_product_per_date(shelf, make_product):
    oil = make_product()
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    again = await shelf.count(1, 9, oil, starting_unit_cost="300.00")
    assert again.status_code == 409 and again.json()["code"] == "COUNT_ALREADY_EXISTS"


async def test_a_mistyped_count_is_corrected_with_a_reason(client, engine, shelf, make_product):
    oil = make_product()
    [row] = (await shelf.count(1, 10, oil, starting_unit_cost="300.00")).json()["items"]
    url = f"/api/v1/product-counts/{row['id']}"
    assert (await client.patch(url, json={"counted_quantity": 12}, headers=shelf.manager)).status_code == 422
    fixed = await client.patch(url, json={"counted_quantity": 12, "reason": "misread"}, headers=shelf.manager)
    assert fixed.json()["counted_quantity"] == 12
    # A note explains; it changes no figure, so it needs no reason.
    assert (await client.patch(url, json={"note": "top shelf"}, headers=shelf.manager)).status_code == 200
    with engine.connect() as connection:
        rows = connection.execute(text("SELECT new_values FROM audit_logs WHERE table_name='product_counts' ORDER BY changed_at")).scalars().all()
    assert rows[1]["reason"] == "misread" and len(rows) == 3


async def test_attendants_cannot_count_or_see_stock(client, shelf, make_product):
    assert (await shelf.count(1, 1, make_product(), headers=shelf.attendant)).status_code == 403
    for path in ("product-stock", "product-counts", "product-counts/sheet?business_date=2026-12-01"):
        assert (await client.get(f"/api/v1/{path}", headers=shelf.attendant)).status_code == 403


async def test_a_cancelled_sale_returns_its_stock(client, shelf, make_product):
    oil = make_product()
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    shift = await shelf.trade(2, oil, 4)
    [sale] = (await shelf.get(f"shifts/{shift}/non-fuel-sales"))["items"]
    await client.post(
        f"/api/v1/shifts/{shift}/product-sales/{sale['id']}/reversals",
        json={"reason": "never sold"},
        headers={**shelf.manager, "Idempotency-Key": "undo"},
    )
    assert (await shelf.stock())[0]["on_shelf"] == 10


async def test_a_missing_bottle_is_an_alert_until_somebody_explains_it(client, shelf, make_product):
    oil = make_product()
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    await shelf.trade(2, oil, 0)
    [seen] = (await shelf.count(2, 9, oil)).json()["items"]
    window = "reports/variance-alerts?from=2026-12-01&to=2026-12-05"

    async def missing():
        return [a for a in (await shelf.get(window))["items"] if a["kind"] == "stock_missing"]

    [alert] = await missing()
    assert (alert["amount"], alert["count"], alert["business_date"]) == ("300.00", 1, "2026-12-02")
    await client.patch(f"/api/v1/product-counts/{seen['id']}", json={"note": "used in the generator"}, headers=shelf.manager)
    assert await missing() == []


async def test_the_summary_shows_what_the_shop_earned(shelf, make_product):
    oil, coolant = make_product(price="400.00"), make_product(name="Coolant", price="250.00")
    await shelf.count(1, 10, oil, starting_unit_cost="300.00")
    await shelf.trade(2, oil, 4)
    shop = (await shelf.get("reports/summary?from=2026-12-01&to=2026-12-02"))["shop"]
    assert (shop["sales"], shop["cost"], shop["margin"], shop["products_missing_cost"]) == ("1600.00", "1200.00", "400.00", [])

    await shelf.trade(3, coolant, 1)
    shop = (await shelf.get("reports/summary?from=2026-12-01&to=2026-12-03"))["shop"]
    # Unknown, never ₹0 and never "the part we know" (§13.21).
    assert shop["margin"] is None and shop["products_missing_cost"] == ["Coolant 1 L"]
    assert [line["sales"] for line in shop["products"]] == ["1600.00", "250.00"]
