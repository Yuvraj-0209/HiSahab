"""Buying shop stock (CLAUDE.md §5.2a, §6.4, §7.2)."""

from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import text

pytestmark = pytest.mark.anyio

DAY = date(2026, 12, 20)
JPEG = b"\xff\xd8\xff\xe0" + b"0" * 200


@pytest.fixture
def buy(client, make_user, make_shift, make_attachment, auth_headers, clean_cash, clean_products):
    """`buy(product, 12, "3600.00", shift=... | on=...)`, as a manager unless told otherwise."""
    manager = make_user("manager")
    calls = iter(range(1000))

    async def _buy(product, quantity=12, cost="3600.00", *, shift=None, on=None, photo=None, headers=None, **extra):
        body = {
            "supplier": "Servo Depot",
            "attachment_id": str(photo or make_attachment(manager)),
            "lines": [{"product_id": str(product), "quantity": quantity, "line_cost": cost}],
            **({"shift_id": str(shift)} if shift else {}),
            **({"business_date": str(on)} if on else {}),
            **extra,
        }
        return await client.post(
            "/api/v1/product-purchases",
            json=body,
            headers={**(headers or auth_headers(manager)), "Idempotency-Key": f"buy-{next(calls)}"},
        )

    _buy.headers = auth_headers(manager)
    _buy.manager = manager
    return _buy


async def _cash(client, headers, shift):
    position = (await client.get(f"/api/v1/shifts/{shift}/cash-position", headers=headers)).json()
    day = (await client.get(f"/api/v1/reports/daily/{DAY}", headers=headers)).json()
    return position["accountable_cash"], day["cash"]["cash_stock_purchases"], day["expenses_total"]


async def test_a_locker_purchase_leaves_the_salesman_and_the_expenses_alone(client, buy, make_shift, make_user, make_product):
    shift = make_shift(make_user("attendant"), business_date=DAY, sequence=1)
    bought = await buy(make_product(), shift=shift)
    assert bought.status_code == 201, bought.text
    assert (bought.json()["total"], bought.json()["business_date"]) == ("3600.00", str(DAY))
    assert bought.json()["paid_from_locker"] is True
    assert await _cash(client, buy.headers, shift) == ("0.00", "3600.00", "0.00")


async def test_a_bank_purchase_touches_no_cash_at_all(client, buy, make_shift, make_user, make_product):
    shift = make_shift(make_user("attendant"), business_date=DAY, sequence=1)
    bought = await buy(make_product(), on=DAY)
    assert bought.json()["paid_from_locker"] is False
    assert await _cash(client, buy.headers, shift) == ("0.00", "0.00", "0.00")


async def test_the_locker_is_lower_by_exactly_the_bill(client, engine, buy, make_shift, make_user, auth_headers, make_product):
    shift = make_shift(make_user("attendant"), business_date=DAY, sequence=1)
    await buy(make_product(), shift=shift)
    with engine.begin() as connection:
        connection.execute(text("UPDATE shifts SET status='closed', ended_at=started_at + interval '9 hours'"))
    stored = await client.post(
        "/api/v1/daily-summaries",
        json={"business_date": str(DAY), "opening_balance": "10000.00"},
        headers=auth_headers(make_user("admin")),
    )
    assert stored.status_code == 201, stored.text
    assert (stored.json()["expected_closing"], stored.json()["cash_stock_purchases"]) == ("6400.00", "3600.00")


async def test_the_total_is_added_up_here(client, buy, make_product):
    oil, coolant = make_product(), make_product(name="Coolant")
    lines = [
        {"product_id": str(oil), "quantity": 7, "line_cost": "1000.00"},
        {"product_id": str(coolant), "quantity": 1, "line_cost": "0.00"},
    ]
    assert (await buy(oil, on=DAY, lines=lines)).json()["total"] == "1000.00"
    assert (await buy(oil, on=DAY, total="1.00")).status_code == 422


async def test_it_is_one_shift_or_one_date(buy, make_shift, make_user, make_product):
    shift, oil = make_shift(make_user("attendant"), business_date=DAY, sequence=1), make_product()
    assert (await buy(oil)).status_code == 422
    assert (await buy(oil, shift=shift, on=DAY)).status_code == 422
    assert (await buy(oil, on=date(2099, 1, 1))).status_code == 422


async def test_a_closed_shift_takes_no_new_purchase(engine, buy, make_shift, make_user, make_product):
    shift = make_shift(make_user("attendant"), business_date=DAY, sequence=1)
    with engine.begin() as connection:
        connection.execute(text("UPDATE shifts SET status='closed', ended_at=started_at + interval '9 hours'"))
    refused = await buy(make_product(), shift=shift)
    assert refused.status_code == 409 and refused.json()["code"] == "SHIFT_NOT_OPEN"


async def test_one_photo_justifies_one_thing(buy, make_attachment, make_product):
    photo, oil = make_attachment(buy.manager), make_product()
    assert (await buy(oil, on=DAY, photo=photo)).status_code == 201
    assert (await buy(oil, on=DAY, photo=photo)).json()["code"] == "ATTACHMENT_ALREADY_LINKED"


async def test_attendants_neither_buy_nor_read(client, buy, make_user, auth_headers, make_product):
    headers = auth_headers(make_user("attendant"))
    assert (await buy(make_product(), on=DAY, headers=headers)).status_code == 403
    assert (await client.get("/api/v1/product-purchases", headers=headers)).status_code == 403


async def test_a_wrong_bill_is_cancelled_and_replaced_in_one_go(client, engine, buy, make_shift, make_user, auth_headers, make_product):
    shift, oil = make_shift(make_user("attendant"), business_date=DAY, sequence=1), make_product()
    purchase = (await buy(oil, shift=shift)).json()
    with engine.begin() as connection:
        connection.execute(text("UPDATE shifts SET status='closed', ended_at=started_at + interval '9 hours'"))
    url = f"/api/v1/product-purchases/{purchase['id']}/reversals"
    body = {
        "reason": "typed 12, it was 10",
        "replacement_lines": [{"product_id": str(oil), "quantity": 10, "line_cost": "3000.00"}],
    }
    done = await client.post(url, json=body, headers={**buy.headers, "Idempotency-Key": "fix"})
    assert done.status_code == 201, done.text
    assert done.json()["reversal"]["lines"][0]["quantity"] == -12
    assert done.json()["replacement"]["attachment_id"] == purchase["attachment_id"]
    assert (await _cash(client, buy.headers, shift))[1] == "3000.00"
    again = await client.post(url, json={"reason": "again"}, headers={**buy.headers, "Idempotency-Key": "fix2"})
    assert again.status_code == 409


async def test_a_locked_days_purchase_is_an_admins_to_cancel(client, engine, buy, make_shift, make_user, auth_headers, make_product):
    shift = make_shift(make_user("attendant"), business_date=DAY, sequence=1)
    purchase = (await buy(make_product(), shift=shift)).json()
    with engine.begin() as connection:
        connection.execute(text("UPDATE shifts SET status='locked', ended_at=started_at + interval '9 hours'"))
    url = f"/api/v1/product-purchases/{purchase['id']}/reversals"
    for headers, expected in ((buy.headers, 403), (auth_headers(make_user("admin")), 201)):
        body = {"reason": "wrong bill"}
        assert (await client.post(url, json=body, headers={**headers, "Idempotency-Key": f"k{expected}"})).status_code == expected


async def test_a_shift_with_a_purchase_cannot_be_voided(client, buy, make_shift, make_user, auth_headers, make_product):
    shift = make_shift(make_user("attendant"), business_date=DAY, sequence=1)
    await buy(make_product(), shift=shift)
    refused = await client.patch(
        f"/api/v1/shifts/{shift}/void", json={"reason": "opened by mistake"}, headers=auth_headers(make_user("admin"))
    )
    assert refused.status_code == 409 and refused.json()["code"] == "SHIFT_NOT_EMPTY"


async def test_a_bill_photo_can_be_sent_for_a_date(client, engine, buy, make_user, auth_headers):
    async def upload(headers, **form):
        return await client.post(
            "/api/v1/uploads/receipt", data=form, files={"file": ("bill.jpg", JPEG, "image/jpeg")}, headers=headers
        )

    sent = await upload(buy.headers, business_date="2026-12-20")
    assert sent.status_code == 201, sent.text
    with engine.connect() as connection:
        path = connection.execute(
            text("SELECT storage_path FROM attachments WHERE id = CAST(:id AS uuid)").bindparams(id=sent.json()["attachment_id"])
        ).scalar_one()
    assert "/2026/12/20/" in path
    assert (await upload(auth_headers(make_user("attendant")), business_date="2026-12-20")).status_code == 403
    assert (await upload(buy.headers, business_date="2099-01-01")).status_code == 422
    assert (await upload(buy.headers)).status_code == 422
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM attachments WHERE linked_at IS NULL"))


async def test_the_total_can_be_checked_against_the_bill_before_saving(client, engine, buy, make_product):
    lines = [
        {"product_id": str(make_product()), "quantity": 12, "line_cost": "3600.10"},
        {"product_id": str(make_product(name="Coolant")), "quantity": 6, "line_cost": "900.20"},
    ]
    sums = await client.post("/api/v1/product-purchases/preview", json={"lines": lines}, headers=buy.headers)
    assert (sums.status_code, sums.json()) == (200, {"total": "4500.30"})
    with engine.connect() as connection:
        assert connection.execute(text("SELECT count(*) FROM product_purchases")).scalar_one() == 0
