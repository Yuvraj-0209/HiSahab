"""What each salesman is owed: earned by the duty, less what he was paid (CLAUDE.md §6.13)."""

from __future__ import annotations

from datetime import date, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import text

pytestmark = pytest.mark.anyio


def _alternate(start: date, count: int) -> list[date]:
    return [start + timedelta(days=2 * n) for n in range(count)]


NOV = _alternate(date(2026, 11, 1), 15)
DEC = _alternate(date(2026, 12, 1), 16)


async def _khata(client, headers, month="2026-12"):
    response = await client.get(f"/api/v1/salesmen/khata?month={month}", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


async def _row(client, headers, month="2026-12"):
    (row,) = (await _khata(client, headers, month))["rows"]
    return row


def _pay(headers):
    return {**headers, "Idempotency-Key": str(uuid4())}


@pytest.mark.parametrize(("duties", "earned"), [(15, "14000.00"), (16, "14933.00"), (13, "12133.00"), (12, "11200.00")])
async def test_pay_is_by_the_duty_and_rounded_once(client, make_user, auth_headers, make_salesman, duties, earned):
    make_salesman(owed="0.00", duties=_alternate(date(2026, 12, 1), 16)[:duties])
    row = await _row(client, auth_headers(make_user("manager")))
    assert (row["duties"], row["earned"], row["owed_now"]) == (duties, earned, earned)


async def test_the_owners_example(client, make_user, auth_headers, make_shift, make_expense, make_salesman):
    """15 duties in November, ₹4,000 advance, ₹10,000 on 3 December, 16 duties in December."""
    headers, who = auth_headers(make_user("manager")), make_user("attendant")
    man = make_salesman(owed="0.00", duties=[*NOV, *DEC])
    for day, amount in ((date(2026, 11, 12), "4000.00"), (date(2026, 12, 3), "10000.00")):
        shift = make_shift(who, business_date=day, status="closed")
        make_expense(shift, category="salary", amount=amount, salesman_id=man)

    nov, dec = await _row(client, headers, "2026-11"), await _row(client, headers, "2026-12")
    pick = ("owed_before", "duties", "earned", "paid", "owed_at_end")
    assert [nov[k] for k in pick] == ["0.00", 15, "14000.00", "4000.00", "10000.00"]
    assert [dec[k] for k in pick] == ["10000.00", 16, "14933.00", "10000.00", "14933.00"]
    assert nov["owed_now"] == dec["owed_now"] == "14933.00"

    own = (await client.get(f"/api/v1/salesmen/{man}/khata", headers=headers)).json()
    assert [m["month"] for m in own["months"]] == ["2026-12", "2026-11"]
    assert [m["owed_at_end"] for m in own["months"]] == ["14933.00", "10000.00"]
    assert [(p["business_date"], p["amount"]) for p in own["payments"]] == [
        ("2026-12-03", "10000.00"), ("2026-11-12", "4000.00"),
    ]


async def test_each_duty_is_paid_at_the_rate_on_its_own_date(client, make_user, auth_headers, make_salesman):
    man = make_salesman(owed="0.00", duties=DEC)
    rate = {"pay_amount": "15000.00", "per_duties": 15, "effective_from": "2026-12-17"}
    admin = auth_headers(make_user("admin"))
    await client.post(f"/api/v1/salesmen/{man}/pay-rates", json=rate, headers=admin)
    # 8 duties at 933.33 (7,466.67) and 8 at 1,000.
    assert (await _row(client, admin))["earned"] == "15467.00"


async def test_it_counts_from_the_starting_date_and_includes_it(
    client, make_user, auth_headers, make_shift, make_expense, make_salesman
):
    man = make_salesman(owed="2000.00", start="2026-12-01", duties=["2026-11-29", "2026-12-01"])
    early = make_shift(make_user("attendant"), business_date=date(2026, 11, 29), status="closed")
    make_expense(early, category="salary", amount="500.00", salesman_id=man)
    headers = auth_headers(make_user("manager"))
    row = await _row(client, headers)
    assert (row["owed_before"], row["duties"], row["paid"], row["owed_now"]) == ("2000.00", 1, "0.00", "2933.00")
    before = await _row(client, headers, "2026-11")
    assert before["owed_before"] is None and before["missing"] == "starts_later"


async def test_no_starting_point_is_unknown_and_not_zero(client, make_user, auth_headers, make_salesman):
    make_salesman(duties=DEC)
    page = await _khata(client, auth_headers(make_user("manager")))
    (row,) = page["rows"]
    assert row["owed_now"] is None and row["missing"] == "no_starting_point" and row["duties"] == 16
    assert page["owed_now_total"] is None


async def test_a_duty_with_no_pay_rate_is_unknown_and_not_free(client, make_user, auth_headers, make_salesman):
    make_salesman(owed="0.00", pay_from="2026-12-10", duties=DEC)
    row = await _row(client, auth_headers(make_user("manager")))
    assert row["earned"] is None and row["owed_now"] is None and row["missing"] == "no_pay_rate"


async def test_an_advance_bigger_than_his_earnings_reads_as_minus(
    client, make_user, auth_headers, make_shift, make_expense, make_salesman
):
    man = make_salesman(owed="0.00", duties=["2026-12-01"])
    make_expense(
        make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="closed"),
        category="salary", amount="3000.00", salesman_id=man,
    )
    page = await _khata(client, auth_headers(make_user("manager")))
    assert page["rows"][0]["owed_now"] == "-2067.00" == page["owed_now_total"]


async def test_it_says_how_far_it_has_counted(client, make_user, auth_headers, make_shift, make_salesman, monkeypatch):
    from app.api.v1 import attendance, salesmen

    for module in (attendance, salesmen):
        monkeypatch.setattr(module, "outlet_today", lambda _tz: date(2026, 12, 31))
    who = make_user("attendant")
    make_salesman(owed="0.00", start="2026-12-01", duties=["2026-12-23"])
    for day in (date(2026, 11, 5), date(2026, 12, 23), date(2026, 12, 24)):
        make_shift(who, business_date=day, status="closed")
    page = await _khata(client, auth_headers(make_user("manager")))
    # 25 to 31 December. The 5 November day is before the khata starts, so it is not "not marked".
    assert (page["entered_up_to"], page["days_not_entered"], page["unmarked_days"]) == ("2026-12-24", 7, 1)


async def test_a_man_who_left_stays_while_he_is_owed_money(client, make_user, auth_headers, make_salesman):
    make_salesman("Mohan", is_active=False, owed="500.00")
    make_salesman("Settled", is_active=False, owed="0.00")
    page = await _khata(client, auth_headers(make_user("manager")))
    assert [r["full_name"] for r in page["rows"]] == ["Mohan"]


# --- paying him -----------------------------------------------------------------


@pytest.fixture
async def salary(client, make_user, auth_headers, make_shift, clean_expenses, make_salesman, expense_category_ids):
    """An open shift, a man owed ₹14,000, and a way to post an expense."""
    headers = auth_headers(make_user("admin"))
    shift = make_shift(make_user("attendant"), business_date=date(2026, 12, 3))
    man = make_salesman(owed="14000.00", start="2026-12-01")
    url = f"/api/v1/shifts/{shift}/expenses"

    async def post(*, category="SALARY", path="", **body):
        full = {"category_id": str(expense_category_ids[category]), "mode": "cash", "amount": "4000.00",
                "description": "December salary", **body} if not path else body
        return await client.post(url + path, json=full, headers=_pay(headers))

    post.url, post.headers, post.man, post.shift = url, headers, str(man), shift
    return post


async def test_one_cash_salary_lowers_the_locker_and_the_khata_once_each(client, salary):
    cash = f"/api/v1/shifts/{salary.shift}/cash-position"
    before = (await client.get(cash, headers=salary.headers)).json()
    paid = await salary(salesman_id=salary.man)
    assert paid.status_code == 201, paid.text
    assert (paid.json()["salesman_id"], paid.json()["paid_to"]) == (salary.man, "Ramesh")
    after = (await client.get(cash, headers=salary.headers)).json()
    assert (before["cash_expenses"], after["cash_expenses"]) == ("0.00", "4000.00")
    assert after["accountable_cash"] == before["accountable_cash"]
    assert (await _row(client, salary.headers))["owed_now"] == "10000.00"


async def test_a_bank_salary_leaves_the_locker_alone(client, salary):
    await salary(salesman_id=salary.man, mode="bank_transfer")
    cash = (await client.get(f"/api/v1/shifts/{salary.shift}/cash-position", headers=salary.headers)).json()
    assert cash["cash_expenses"] == "0.00"
    assert (await _row(client, salary.headers))["owed_now"] == "10000.00"


async def test_a_salary_says_who_it_was_for(client, salary):
    refused = await salary()
    assert refused.status_code == 422 and refused.json()["code"] == "SALARY_NEEDS_A_NAME"
    assert (await salary(paid_to="Cleaner")).status_code == 201
    page = await _khata(client, salary.headers)
    assert [(p["paid_to"], p["amount"]) for p in page["other_salaries"]] == [("Cleaner", "4000.00")]
    assert page["rows"][0]["owed_now"] == "14000.00"


async def test_only_a_salary_can_name_a_salesman(salary):
    refused = await salary(category="MAINTENANCE", salesman_id=salary.man)
    assert refused.status_code == 422 and refused.json()["code"] == "SALESMAN_NEEDS_A_SALARY"


async def test_cancelling_a_salary_puts_it_back_on_the_khata(client, salary):
    paid = (await salary(salesman_id=salary.man)).json()["id"]
    assert (await salary(path=f"/{paid}/reversals", reason="Not given")).status_code == 201
    row = await _row(client, salary.headers)
    assert (row["paid"], row["owed_now"]) == ("0.00", "14000.00")


async def test_a_corrected_amount_stays_with_the_same_man(client, salary):
    paid = (await salary(salesman_id=salary.man)).json()["id"]
    fixed = await salary(path=f"/{paid}/reversals", reason="Typed wrong", replacement_amount="4500.00")
    assert fixed.json()["replacement"]["salesman_id"] == salary.man
    assert (await _row(client, salary.headers))["owed_now"] == "9500.00"


async def test_a_salary_filed_under_the_wrong_man_moves(client, salary, make_salesman):
    other = str(make_salesman("Suresh", owed="0.00", start="2026-12-01"))
    paid = (await salary(salesman_id=salary.man)).json()["id"]
    moved = await salary(
        path=f"/{paid}/reversals", reason="It was Suresh", replacement_amount="4000.00", replacement_salesman_id=other
    )
    assert moved.status_code == 201, moved.text
    assert moved.json()["replacement"]["paid_to"] == "Suresh"
    owed = {r["full_name"]: r["owed_now"] for r in (await _khata(client, salary.headers))["rows"]}
    assert owed == {"Ramesh": "14000.00", "Suresh": "-4000.00"}


async def test_a_salary_can_turn_out_to_be_somebody_elses(client, salary):
    paid = (await salary(salesman_id=salary.man)).json()["id"]
    body = {"path": f"/{paid}/reversals", "reason": "The cleaner", "replacement_amount": "4000.00",
            "replacement_salesman_id": None}
    assert (await salary(**body)).json()["code"] == "SALARY_NEEDS_A_NAME"
    moved = (await salary(**body, replacement_paid_to="Cleaner")).json()["replacement"]
    assert (moved["salesman_id"], moved["paid_to"]) == (None, "Cleaner")


async def test_an_open_days_salary_can_be_edited_to_another_man(client, salary, make_salesman):
    other = str(make_salesman("Suresh"))
    url = f"{salary.url}/{(await salary(salesman_id=salary.man)).json()['id']}"
    kept = await client.patch(url, json={"amount": "4100.00", "paid_to": "Nobody"}, headers=salary.headers)
    assert (kept.json()["salesman_id"], kept.json()["paid_to"]) == (salary.man, "Ramesh")
    moved = await client.patch(url, json={"salesman_id": other}, headers=salary.headers)
    assert (moved.json()["salesman_id"], moved.json()["paid_to"]) == (other, "Suresh")


async def test_a_man_who_left_can_still_be_paid(client, salary):
    await client.patch(f"/api/v1/salesmen/{salary.man}", json={"is_active": False}, headers=salary.headers)
    assert (await salary(salesman_id=salary.man)).status_code == 201


async def test_an_old_salary_is_given_its_name_and_no_cash_moves(
    client, make_user, auth_headers, make_shift, make_expense, make_salesman, engine
):
    admin, who = auth_headers(make_user("admin")), make_user("attendant")
    shift = make_shift(who, business_date=date(2026, 12, 3), status="locked")
    expense = make_expense(shift, category="salary", amount="4000.00", paid_to="ramesh bhai")
    man = make_salesman(owed="14000.00", start="2026-12-01")
    url, body = f"/api/v1/expenses/{expense}/salesman", {"salesman_id": str(man)}

    assert (await client.patch(url, json=body, headers=auth_headers(make_user("manager")))).status_code == 403
    cash = f"/api/v1/shifts/{shift}/cash-position"
    before = (await client.get(cash, headers=admin)).json()
    named = await client.patch(url, json=body, headers=admin)
    assert named.status_code == 200, named.text
    assert (await client.get(cash, headers=admin)).json() == before
    assert named.json()["paid_to"] == "ramesh bhai"  # what was typed on the day stays
    assert (await _row(client, admin))["owed_now"] == "10000.00"

    again = await client.patch(url, json=body, headers=admin)
    assert again.status_code == 409 and again.json()["code"] == "SALARY_ALREADY_NAMED"
    with engine.connect() as c:
        assert c.execute(text(
            "SELECT count(*) FROM audit_logs WHERE table_name = 'expenses' AND action = 'update'"
        )).scalar_one() == 1


async def test_a_cancelled_or_ordinary_expense_cannot_be_named(
    client, make_user, auth_headers, make_shift, make_expense, make_salesman
):
    admin = auth_headers(make_user("admin"))
    shift = make_shift(make_user("attendant"), business_date=date(2026, 12, 3), status="closed")
    repair = make_expense(shift, category="maintenance")
    gone = make_expense(shift, category="salary", amount="100.00", paid_to="x")
    undo = make_expense(shift, category="salary", amount="-100.00", reverses_id=gone, reversal_reason="oops")
    body = {"salesman_id": str(make_salesman(owed="0.00"))}
    for expense, code in ((repair, "SALESMAN_NEEDS_A_SALARY"), (gone, "EXPENSE_ALREADY_REVERSED"),
                          (undo, "EXPENSE_ALREADY_REVERSED")):
        refused = await client.patch(f"/api/v1/expenses/{expense}/salesman", json=body, headers=admin)
        assert refused.json()["code"] == code


async def test_an_admin_decides_which_categories_are_salaries(
    client, make_user, auth_headers, clean_expense_categories
):
    headers = auth_headers(make_user("admin"))
    listed = {c["code"]: c["is_salary"] for c in (await client.get("/api/v1/expense-categories", headers=headers)).json()}
    assert listed["SALARY"] is True and not any(v for k, v in listed.items() if k != "SALARY")
    made = await client.post(
        "/api/v1/expense-categories", json={"code": "WAGES", "display_name": "Wages", "is_salary": True}, headers=headers
    )
    assert made.json()["is_salary"] is True
    off = await client.patch(f"/api/v1/expense-categories/{made.json()['id']}", json={"is_salary": False}, headers=headers)
    assert off.json()["is_salary"] is False
