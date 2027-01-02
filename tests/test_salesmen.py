"""The salesmen list, their pay, and where each khata starts (CLAUDE.md §5.2b, §6.13, §8)."""

from __future__ import annotations

from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

pytestmark = pytest.mark.anyio

NEW = {"full_name": "Ramesh", "pay_amount": "14000.00", "per_duties": 15, "starts_on": "2026-12-01"}


async def _create(client, headers, **body):
    return await client.post("/api/v1/salesmen", json={**NEW, **body}, headers=headers)


async def _only(client, headers):
    (row,) = (await client.get("/api/v1/salesmen", headers=headers)).json()
    return row


async def test_an_admin_adds_a_salesman_with_pay_and_a_starting_point(client, make_user, auth_headers, clean_salesmen):
    headers = auth_headers(make_user("admin"))
    made = await _create(client, headers, owed_at_start="2500.00", phone="98765 43210")
    assert made.status_code == 201, made.text
    row = await _only(client, headers)
    assert (row["pay_amount"], row["per_duties"]) == ("14000.00", 15)
    assert (row["starts_on"], row["owed_at_start"]) == ("2026-12-01", "2500.00")


async def test_nothing_owed_is_an_answer_and_leaving_it_out_is_not(client, make_user, auth_headers, clean_salesmen):
    headers = auth_headers(make_user("admin"))
    await _create(client, headers, owed_at_start="0.00")
    await _create(client, headers, full_name="Suresh")
    rows = {r["full_name"]: r for r in (await client.get("/api/v1/salesmen", headers=headers)).json()}
    assert rows["Ramesh"]["owed_at_start"] == "0.00"
    assert rows["Suresh"]["owed_at_start"] is None and rows["Suresh"]["starts_on"] is None


async def test_a_manager_reads_the_list_but_changes_nothing(client, make_user, auth_headers, make_salesman):
    headers = auth_headers(make_user("manager"))
    base = f"/api/v1/salesmen/{make_salesman()}"
    assert (await _only(client, headers))["pay_amount"] == "14000.00"
    assert (await client.get(f"{base}/pay-rates", headers=headers)).status_code == 200
    rate = {"pay_amount": "15000.00", "per_duties": 15, "effective_from": "2027-01-01"}
    start = {"as_of_date": "2026-12-01", "amount": "0.00"}
    assert (await _create(client, headers, full_name="X")).status_code == 403
    assert (await client.patch(base, json={"is_active": False}, headers=headers)).status_code == 403
    assert (await client.post(f"{base}/pay-rates", json=rate, headers=headers)).status_code == 403
    assert (await client.post(f"{base}/opening-balance", json=start, headers=headers)).status_code == 403


async def test_an_attendant_sees_none_of_it(client, make_user, auth_headers, make_salesman):
    headers = auth_headers(make_user("attendant"))
    man = make_salesman()
    for path in ("salesmen", f"salesmen/{man}/pay-rates", "salesmen/khata", f"salesmen/{man}/khata", "attendance"):
        assert (await client.get(f"/api/v1/{path}", headers=headers)).status_code == 403, path


async def test_one_name_is_one_man_whatever_its_case(client, make_user, auth_headers, clean_salesmen):
    headers = auth_headers(make_user("admin"))
    await _create(client, headers)
    clash = await _create(client, headers, full_name="  RAMESH ")
    assert clash.status_code == 409 and clash.json()["code"] == "SALESMAN_EXISTS"


async def test_a_man_who_leaves_is_switched_off_and_can_come_back(client, make_user, auth_headers, make_salesman):
    headers = auth_headers(make_user("admin"))
    url = f"/api/v1/salesmen/{make_salesman()}"
    assert (await client.patch(url, json={"is_active": False}, headers=headers)).json()["is_active"] is False
    assert (await client.patch(url, json={"is_active": True}, headers=headers)).json()["is_active"] is True


async def test_another_outlets_salesman_is_not_found(client, make_user, auth_headers, make_salesman, engine):
    other = uuid4()
    with engine.begin() as c:
        c.execute(text("INSERT INTO outlets (id, name) VALUES (:i, 'Other')").bindparams(i=other))
    try:
        headers = auth_headers(make_user("admin"))
        man = make_salesman(outlet_id=other)
        assert (await client.get("/api/v1/salesmen", headers=headers)).json() == []
        assert (await client.get(f"/api/v1/salesmen/{man}/khata", headers=headers)).status_code == 404
        assert (await client.patch(f"/api/v1/salesmen/{man}", json={"phone": "1"}, headers=headers)).status_code == 404
    finally:
        with engine.begin() as c:
            c.execute(text("ALTER TABLE salesman_pay_rates DISABLE TRIGGER trg_salesman_pay_rates_append_only"))
            c.execute(text("DELETE FROM salesman_pay_rates"))
            c.execute(text("ALTER TABLE salesman_pay_rates ENABLE TRIGGER trg_salesman_pay_rates_append_only"))
            c.execute(text("DELETE FROM salesmen WHERE outlet_id = :i").bindparams(i=other))
            c.execute(text("DELETE FROM outlets WHERE id = :i").bindparams(i=other))


async def test_pay_is_dated_and_the_last_entry_for_a_date_wins(client, make_user, auth_headers, make_salesman):
    headers = auth_headers(make_user("admin"))
    url = f"/api/v1/salesmen/{make_salesman()}/pay-rates"
    for pay in ("150000.00", "15000.00"):
        body = {"pay_amount": pay, "per_duties": 15, "effective_from": "2026-06-01"}
        assert (await client.post(url, json=body, headers=headers)).status_code == 201
    assert (await _only(client, headers))["pay_amount"] == "15000.00"
    assert [r["pay_amount"] for r in (await client.get(url, headers=headers)).json()] == [
        "15000.00", "150000.00", "14000.00",
    ]


async def test_pay_rates_are_append_only(engine, make_salesman):
    make_salesman()
    with pytest.raises(DBAPIError, match="append-only"), engine.begin() as c:
        c.execute(text("UPDATE salesman_pay_rates SET pay_amount = 1"))


async def test_a_second_starting_point_is_refused_and_a_wrong_one_is_replaced(
    client, make_user, auth_headers, make_salesman
):
    headers = auth_headers(make_user("admin"))
    base = f"/api/v1/salesmen/{make_salesman(owed='2000.00')}/opening-balance"
    again = await client.post(base, json={"as_of_date": "2026-12-01", "amount": "1.00"}, headers=headers)
    assert again.status_code == 409 and again.json()["code"] == "OPENING_BALANCE_ALREADY_SET"

    body = {"reason": "Wrong month", "replacement_amount": "-500.00", "replacement_as_of_date": "2026-12-01"}
    keyed = {**headers, "Idempotency-Key": str(uuid4())}
    first = await client.post(f"{base}/reversals", json=body, headers=keyed)
    assert first.status_code == 201, first.text
    assert (await client.post(f"{base}/reversals", json=body, headers=keyed)).json() == first.json()
    row = await _only(client, headers)
    assert (row["starts_on"], row["owed_at_start"]) == ("2026-12-01", "-500.00")


async def test_a_starting_point_in_the_future_is_refused(client, make_user, auth_headers, make_salesman):
    headers = auth_headers(make_user("admin"))
    url = f"/api/v1/salesmen/{make_salesman()}/opening-balance"
    late = await client.post(url, json={"as_of_date": "2999-01-01", "amount": "0.00"}, headers=headers)
    assert late.status_code == 422 and late.json()["code"] == "BUSINESS_DATE_IN_FUTURE"


async def test_every_change_is_audited_once(client, make_user, auth_headers, clean_salesmen, engine):
    headers = auth_headers(make_user("admin"))
    man = (await _create(client, headers)).json()["id"]
    await _create(client, headers)  # refused, so it must leave nothing behind
    await client.patch(f"/api/v1/salesmen/{man}", json={"phone": "999"}, headers=headers)
    await client.post(
        f"/api/v1/salesmen/{man}/opening-balance",
        json={"as_of_date": "2026-12-01", "amount": "0.00"}, headers=headers,
    )
    with engine.connect() as c:
        rows = c.execute(text(
            "SELECT table_name, action::text FROM audit_logs WHERE table_name LIKE 'salesm%' ORDER BY changed_at"
        )).all()
    assert [tuple(r) for r in rows] == [
        ("salesmen", "insert"), ("salesmen", "update"), ("salesman_opening_balances", "insert"),
    ]
