"""Selling shop stock, for money and on udhaar (CLAUDE.md §6.4, §6.12)."""

from __future__ import annotations

from datetime import date, datetime, timezone
from decimal import Decimal

import pytest
from sqlalchemy import text

pytestmark = pytest.mark.anyio

DAY = date(2026, 12, 20)
BEFORE = datetime(2026, 1, 1, tzinfo=timezone.utc)


class Shop:
    """One open shift with an attendant, a manager and an admin, and the calls this file makes."""

    def __init__(self, client, shift, attendant, headers):
        self.client, self.shift, self.attendant, self.headers = client, shift, attendant, headers
        self._key = 0

    def _keyed(self, role):
        self._key += 1
        return {**self.headers[role], "Idempotency-Key": f"shop-{self._key}"}

    async def sell(self, *lines, role="attendant", headers=None):
        return await self.client.post(
            f"/api/v1/shifts/{self.shift}/product-sales",
            json={"lines": list(lines)},
            headers=headers or self._keyed(role),
        )

    async def udhaar(self, customer, attachment, role="attendant", **body):
        return await self.client.post(
            f"/api/v1/shifts/{self.shift}/credit-sales",
            json={"credit_customer_id": str(customer), "attachment_id": str(attachment), **body},
            headers=self._keyed(role),
        )

    async def patch(self, path, role="attendant", **body):
        return await self.client.patch(
            f"/api/v1/shifts/{self.shift}/{path}", json=body, headers=self.headers[role]
        )

    async def reverse(self, path, role="manager", **body):
        return await self.client.post(
            f"/api/v1/shifts/{self.shift}/{path}/reversals",
            json={"reason": "typed wrongly", **body},
            headers=self._keyed(role),
        )

    async def get(self, path, role="manager"):
        return (await self.client.get(f"/api/v1/shifts/{self.shift}/{path}", headers=self.headers[role])).json()

    async def accountable(self):
        return Decimal((await self.get("cash-position"))["accountable_cash"])


@pytest.fixture
def shop(
    client, make_user, make_shift, make_attachment, make_fuel_type, make_credit_customer, auth_headers, clean_products
):
    attendant = make_user("attendant")
    shift = make_shift(attendant, business_date=DAY, sequence=1)
    headers = {
        "attendant": auth_headers(attendant),
        "manager": auth_headers(make_user("manager")),
        "admin": auth_headers(make_user("admin")),
    }
    return Shop(client, shift, attendant, headers)


def line(product, quantity=1, **extra):
    return {"product_id": str(product), "quantity": quantity, **extra}


def close(engine, shift, status="closed"):
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE shifts SET status = CAST(:s AS shift_status), ended_at = started_at + interval '16 hours' WHERE id = :id")
            .bindparams(s=status, id=shift)
        )


# --- the cash trap this phase closes (§6.12) ---------------------------------


async def test_udhaar_typed_without_its_oil_hides_a_shortage(shop, make_attachment, make_credit_customer):
    """Today's trap, kept as a record: ₹500 of oil on udhaar, only the udhaar typed."""
    await shop.udhaar(make_credit_customer(), make_attachment(shop.attendant), amount="500.00")
    assert await shop.accountable() == Decimal("-500.00")


async def test_oil_on_udhaar_leaves_the_salesman_square(shop, make_attachment, make_credit_customer, make_product):
    response = await shop.udhaar(
        make_credit_customer(), make_attachment(shop.attendant), product_lines=[line(make_product(price="500.00"))]
    )
    assert response.status_code == 201, response.text
    assert response.json()["amount"] == "500.00"
    assert await shop.accountable() == Decimal("0.00")


async def test_a_slip_with_fuel_and_oil_is_one_entry(
    shop, make_attachment, make_credit_customer, make_fuel_type, make_fuel_price, make_user, make_product
):
    fuel = make_fuel_type(code="SLIPFUEL", unit_of_measure="litre")
    make_fuel_price(fuel, "100.00", BEFORE, entered_by=make_user("admin"))
    slip = (
        await shop.udhaar(
            make_credit_customer(), make_attachment(shop.attendant),
            amount="5000.00", fuel_type_id=str(fuel), quantity="50.000",
            product_lines=[line(make_product(price="500.00"))],
        )
    ).json()

    assert (slip["amount"], slip["other_amount"], slip["product_total"]) == ("5500.00", "5000.00", "500.00")
    # The ₹5,000 of fuel is in the meters, so only it is owed back out of the metered figure.
    assert await shop.accountable() == Decimal("-5000.00")


# --- selling ------------------------------------------------------------------


async def test_the_amount_is_quantity_times_the_days_price(shop, make_product):
    oil, coolant = make_product(price="400.00"), make_product(name="Coolant", price="250.00")
    sold = (await shop.sell(line(oil, 4), line(coolant))).json()
    assert [row["amount"] for row in sold["items"]] == ["1600.00", "250.00"]
    assert sold["total"] == "1850.00"
    assert sold["items"][0]["product_name"] == "Engine oil"
    assert await shop.accountable() == Decimal("1850.00")


async def test_a_client_cannot_send_an_amount(shop, make_product):
    assert (await shop.sell(line(make_product(), amount="1.00"))).status_code == 422


@pytest.mark.parametrize("quantity", [0, -1, 1.5, 10001])
async def test_only_whole_packs(shop, make_product, quantity):
    assert (await shop.sell(line(make_product(), quantity))).status_code == 422


async def test_a_different_price_needs_a_reason_and_keeps_the_normal_one(shop, make_product):
    oil = make_product(price="400.00")
    refused = await shop.sell(line(oil, 2, unit_price="380.00"))
    assert refused.status_code == 422 and refused.json()["code"] == "PRICE_REASON_REQUIRED"

    row = (await shop.sell(line(oil, 2, unit_price="380.00", price_reason="Regular"))).json()["items"][0]
    assert (row["amount"], row["list_price"], row["unit_price"]) == ("760.00", "400.00", "380.00")


async def test_a_product_without_a_price_that_day_is_refused(shop, make_product):
    refused = await shop.sell(line(make_product(price=None)))
    assert refused.status_code == 409 and refused.json()["code"] == "NO_PRODUCT_PRICE_FOR_DATE"


async def test_a_retired_product_cannot_be_sold(shop, make_product):
    refused = await shop.sell(line(make_product(is_active=False)))
    assert refused.status_code == 409 and refused.json()["code"] == "PRODUCT_INACTIVE"


async def test_one_bad_line_saves_none_of_them(shop, engine, make_product):
    assert (await shop.sell(line(make_product()), line(make_product(name="Old", is_active=False)))).status_code == 409
    with engine.connect() as connection:
        assert connection.execute(text("SELECT count(*) FROM non_fuel_sales")).scalar_one() == 0


async def test_a_retry_sells_once(shop, make_product):
    headers = {**shop.headers["attendant"], "Idempotency-Key": "same"}
    oil = make_product()
    first, again = await shop.sell(line(oil), headers=headers), await shop.sell(line(oil), headers=headers)
    assert first.json() == again.json()
    assert (await shop.get("non-fuel-sales"))["total"] == "400.00"


async def test_the_preview_adds_up_and_writes_nothing(shop, engine, make_product):
    response = await shop.client.post(
        f"/api/v1/shifts/{shop.shift}/product-sales/preview",
        json={"lines": [line(make_product(), 4)], "other_amount": "5000.00"},
        headers=shop.headers["attendant"],
    )
    assert response.json() == {"product_total": "1600.00", "total": "6600.00"}
    with engine.connect() as connection:
        assert connection.execute(text("SELECT count(*) FROM non_fuel_sales")).scalar_one() == 0


async def test_another_attendants_shift_is_refused(shop, make_user, auth_headers, make_product):
    headers = {**auth_headers(make_user("attendant")), "Idempotency-Key": "theirs"}
    assert (await shop.sell(line(make_product()), headers=headers)).status_code == 403


async def test_a_new_price_does_not_move_a_recorded_sale(shop, make_product):
    oil = make_product(price="400.00")
    await shop.sell(line(oil))
    await shop.client.post(
        f"/api/v1/products/{oil}/prices",
        json={"selling_price": "900.00", "effective_from": "2026-12-01"},
        headers=shop.headers["admin"],
    )
    assert (await shop.get("non-fuel-sales"))["total"] == "400.00"


# --- correcting ----------------------------------------------------------------


async def test_a_quantity_is_corrected_on_an_open_shift(shop, make_product):
    row = (await shop.sell(line(make_product(), 4))).json()["items"][0]
    assert (await shop.patch(f"product-sales/{row['id']}", quantity=3)).json()["amount"] == "1200.00"


async def test_a_plain_edit_cannot_reach_a_product_line(shop, make_product):
    row = (await shop.sell(line(make_product()))).json()["items"][0]
    edited = await shop.patch(f"non-fuel-sales/{row['id']}", amount="1.00")
    cancelled = await shop.reverse(f"non-fuel-sales/{row['id']}")
    assert edited.status_code == cancelled.status_code == 409
    assert edited.json()["code"] == cancelled.json()["code"] == "IS_A_PRODUCT_SALE"


async def test_a_closed_shift_is_corrected_by_reversal(shop, engine, make_product):
    row = (await shop.sell(line(make_product(), 4, unit_price="380.00", price_reason="Regular"))).json()["items"][0]
    close(engine, shop.shift)
    assert (await shop.reverse(f"product-sales/{row['id']}", role="attendant")).status_code == 403
    body = (await shop.reverse(f"product-sales/{row['id']}", replacement_quantity=3)).json()
    assert body["reversal"]["quantity"] == -4 and body["reversal"]["amount"] == "-1520.00"
    # The agreed price survives a corrected count.
    assert body["replacement"]["amount"] == "1140.00" and body["replacement"]["price_reason"] == "Regular"
    assert (await shop.reverse(f"product-sales/{row['id']}")).status_code == 409


async def test_only_an_admin_reverses_on_a_locked_shift(shop, engine, make_product):
    row = (await shop.sell(line(make_product()))).json()["items"][0]
    close(engine, shop.shift, "locked")
    assert (await shop.reverse(f"product-sales/{row['id']}")).status_code == 403
    assert (await shop.reverse(f"product-sales/{row['id']}", role="admin")).status_code == 201


# --- oil on a slip ---------------------------------------------------------------


@pytest.fixture
async def slip(shop, make_attachment, make_credit_customer, make_product):
    """₹5,000 of fuel and two ₹400 bottles on one slip."""
    return (
        await shop.udhaar(
            make_credit_customer(), make_attachment(shop.attendant),
            amount="5000.00", product_lines=[line(make_product(), 2)],
        )
    ).json()


async def test_correcting_a_line_moves_the_slip_with_it(shop, slip):
    await shop.patch(f"product-sales/{slip['product_lines'][0]['id']}", quantity=1)
    row = (await shop.get("credit-sales"))["items"][0]
    assert (row["amount"], row["other_amount"]) == ("5400.00", "5000.00")


async def test_editing_the_slip_edits_the_part_that_is_not_oil(shop, slip):
    row = (await shop.patch(f"credit-sales/{slip['id']}", amount="4000.00")).json()
    assert (row["amount"], row["other_amount"], row["product_total"]) == ("4800.00", "4000.00", "800.00")


async def test_an_oil_line_on_a_slip_cannot_be_cancelled_alone(shop, slip):
    refused = await shop.reverse(f"product-sales/{slip['product_lines'][0]['id']}")
    assert refused.status_code == 409 and refused.json()["code"] == "LINKED_TO_CREDIT_SALE"


async def test_cancelling_the_slip_cancels_its_oil(shop, slip):
    assert (await shop.reverse(f"credit-sales/{slip['id']}")).status_code == 201
    assert (await shop.get("non-fuel-sales"))["total"] == "0.00"
    assert (await shop.get("credit-sales"))["total"] == "0.00"


async def test_a_replacement_must_say_what_happens_to_the_oil(shop, slip):
    silent = await shop.reverse(f"credit-sales/{slip['id']}", replacement_amount="4000.00")
    assert silent.status_code == 422 and silent.json()["code"] == "REPLACEMENT_NEEDS_PRODUCT_LINES"

    product = slip["product_lines"][0]["product_id"]
    body = (
        await shop.reverse(
            f"credit-sales/{slip['id']}", replacement_amount="4000.00",
            replacement_product_lines=[line(product, 1)],
        )
    ).json()
    assert body["replacement"]["amount"] == "4400.00"
    assert (await shop.get("non-fuel-sales"))["total"] == "400.00"
    assert await shop.accountable() == Decimal("-4000.00")


async def test_the_credit_limit_covers_the_oil_too(shop, make_attachment, make_credit_customer, make_product):
    customer, oil = make_credit_customer(credit_limit="5400.00"), make_product()
    refused = await shop.udhaar(
        customer, make_attachment(shop.attendant), amount="5000.01", product_lines=[line(oil)]
    )
    assert refused.status_code == 409 and refused.json()["code"] == "CREDIT_LIMIT_EXCEEDED"
    exact = await shop.udhaar(customer, make_attachment(shop.attendant), amount="5000.00", product_lines=[line(oil)])
    assert exact.status_code == 201


async def test_a_slip_needs_an_amount_or_a_product(shop, make_attachment, make_credit_customer):
    customer, photo = make_credit_customer(), make_attachment(shop.attendant)
    assert (await shop.udhaar(customer, photo)).status_code == 422
    assert (await shop.udhaar(customer, photo, product_lines=[])).status_code == 422


async def test_the_ledger_names_the_oil(shop, slip):
    ledger = await shop.client.get(
        f"/api/v1/credit-customers/{slip['credit_customer_id']}/ledger", headers=shop.headers["manager"]
    )
    assert ledger.json()["items"][0]["products"] == ["Engine oil 1 L × 2"]


async def test_the_bill_names_the_oil(shop, slip):
    """The statement is what gets printed and handed over, so it says what was sold (§6.12)."""
    bill = await shop.client.get(
        "/api/v1/credit-customers/statement",
        params={"from": str(DAY), "to": str(DAY)},
        headers=shop.headers["manager"],
    )
    lines = [line for row in bill.json()["rows"] for line in row["lines"] if line["kind"] == "sale"]
    assert [line["products"] for line in lines] == [["Engine oil 1 L × 2"]]
