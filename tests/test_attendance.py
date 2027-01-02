"""Who was on duty: marking it, correcting it, and the month grid (CLAUDE.md §6.13)."""

from __future__ import annotations

from datetime import date

import pytest
from sqlalchemy import text

pytestmark = pytest.mark.anyio


async def _month(client, headers, month="2026-12"):
    response = await client.get(f"/api/v1/attendance?month={month}", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _states(page):
    return {day["business_date"][-2:]: day["state"] for day in page["days"]}


async def _mark(client, headers, day, present, **body):
    return await client.patch(
        f"/api/v1/attendance/{day}", json={"present": [str(p) for p in present], **body}, headers=headers
    )


# This outlet has a template for shift 1 only, so a second shift on a date says its own hours.
SECOND = {"started_at": "2026-12-01T18:00:00+05:30", "ended_at": "2026-12-01T22:00:00+05:30"}


async def _open(client, headers, day, **body):
    return await client.post("/api/v1/shifts", json={"business_date": day, **body}, headers=headers)


async def test_opening_a_shift_records_who_was_on_duty(client, make_user, auth_headers, clean_shifts, make_salesman):
    headers = auth_headers(make_user("manager"))
    ramesh, suresh, vikram = (make_salesman(n) for n in ("Ramesh", "Suresh", "Vikram"))
    opened = await _open(client, headers, "2026-12-03", on_duty=[str(ramesh), str(suresh)])
    assert opened.status_code == 201, opened.text

    page = await _month(client, headers)
    assert _states(page)["03"] == "marked"
    assert {m["full_name"]: m["duties"] for m in page["salesmen"]} == {"Ramesh": 1, "Suresh": 1, "Vikram": 0}
    (third,) = [d for d in page["days"] if d["business_date"] == "2026-12-03"]
    assert set(third["present"]) == {str(ramesh), str(suresh)} and str(vikram) not in third["present"]


async def test_a_day_nobody_marked_is_not_a_day_everybody_was_off(
    client, make_user, auth_headers, clean_shifts, make_shift, make_salesman
):
    headers = auth_headers(make_user("manager"))
    make_salesman()
    make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="closed")
    await _open(client, headers, "2026-12-03")  # "Mark later"
    page = await _month(client, headers)
    states = _states(page)
    assert (states["01"], states["02"], states["03"], states["04"]) == (
        "not_marked", "no_shift", "not_marked", "no_shift",
    )
    assert page["unmarked_days"] == 2
    assert page["entered_up_to"] == "2026-12-03"


async def test_an_attendant_opens_a_shift_but_does_not_mark_attendance(
    client, make_user, auth_headers, clean_shifts, make_salesman
):
    headers = auth_headers(make_user("attendant"))
    man = str(make_salesman())
    refused = await _open(client, headers, "2026-12-03", on_duty=[man])
    assert refused.status_code == 403 and refused.json()["code"] == "ON_DUTY_REQUIRES_MANAGER"
    assert (await _open(client, headers, "2026-12-03")).status_code == 201


async def test_a_refused_crew_opens_no_shift(client, make_user, auth_headers, clean_shifts, make_salesman, engine):
    headers = auth_headers(make_user("manager"))
    gone = str(make_salesman(is_active=False))
    refused = await _open(client, headers, "2026-12-03", on_duty=[gone])
    assert refused.status_code == 409 and refused.json()["code"] == "SALESMAN_INACTIVE"
    assert (await _open(client, headers, "2026-12-03", on_duty=[])).status_code == 422
    with engine.connect() as c:
        assert c.execute(text("SELECT count(*) FROM shifts")).scalar_one() == 0


async def test_a_past_day_is_marked_and_then_corrected_with_a_reason(
    client, make_user, auth_headers, make_shift, make_salesman, engine
):
    headers = auth_headers(make_user("manager"))
    make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="locked")
    ramesh, suresh = make_salesman("Ramesh"), make_salesman("Suresh")
    assert (await _mark(client, headers, "2026-12-01", [ramesh])).status_code == 200

    bare = await _mark(client, headers, "2026-12-01", [suresh])
    assert bare.status_code == 422 and bare.json()["code"] == "ATTENDANCE_REASON_REQUIRED"
    fixed = await _mark(client, headers, "2026-12-01", [suresh], reason="Register says Suresh")
    assert fixed.status_code == 200, fixed.text
    page = await _month(client, headers)
    assert {m["full_name"]: m["duties"] for m in page["salesmen"]} == {"Ramesh": 0, "Suresh": 1}
    with engine.connect() as c:
        changes = c.execute(text(
            "SELECT old_values->>'is_present', new_values->>'is_present', new_values->>'reason' FROM audit_logs "
            "WHERE table_name = 'salesman_duties' AND action = 'update' ORDER BY new_values->>'full_name'"
        )).all()
    assert [tuple(r) for r in changes] == [
        ("true", "false", "Register says Suresh"), ("false", "true", "Register says Suresh"),
    ]


async def test_saving_the_same_crew_again_changes_nothing(
    client, make_user, auth_headers, make_shift, make_salesman, engine
):
    headers = auth_headers(make_user("manager"))
    make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="closed")
    man = make_salesman()
    await _mark(client, headers, "2026-12-01", [man])
    assert (await _mark(client, headers, "2026-12-01", [man])).status_code == 200
    with engine.connect() as c:
        assert c.execute(text(
            "SELECT count(*) FROM audit_logs WHERE table_name = 'salesman_duties'"
        )).scalar_one() == 1


async def test_a_past_day_can_name_a_man_who_has_since_left(
    client, make_user, auth_headers, make_shift, make_salesman
):
    headers = auth_headers(make_user("manager"))
    make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="closed")
    gone = make_salesman("Mohan", is_active=False)
    assert (await _mark(client, headers, "2026-12-01", [gone])).status_code == 200
    assert (await _month(client, headers))["salesmen"][0]["duties"] == 1
    assert (await _month(client, headers, "2026-11"))["salesmen"] == []


async def test_a_duty_needs_a_day_that_was_entered(client, make_user, auth_headers, make_salesman):
    headers = auth_headers(make_user("manager"))
    refused = await _mark(client, headers, "2026-12-09", [make_salesman()])
    assert refused.status_code == 409 and refused.json()["code"] == "DAY_NOT_ENTERED"
    assert (await _mark(client, headers, "2026-12-09", [])).status_code == 422


async def test_a_second_shift_on_a_date_adds_men_and_counts_nobody_twice(
    client, make_user, auth_headers, make_shift, clean_shifts, make_salesman
):
    headers = auth_headers(make_user("manager"))
    ramesh, suresh = make_salesman("Ramesh"), make_salesman("Suresh")
    make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="closed")
    await _mark(client, headers, "2026-12-01", [ramesh])
    second = await _open(client, headers, "2026-12-01", on_duty=[str(ramesh), str(suresh)], **SECOND)
    assert second.status_code == 201, second.text
    page = await _month(client, headers)
    assert {m["full_name"]: m["duties"] for m in page["salesmen"]} == {"Ramesh": 1, "Suresh": 1}


async def test_voiding_the_days_only_shift_takes_its_duties_with_it(
    client, make_user, auth_headers, clean_shifts, make_salesman, engine
):
    """The 5 October case: a shift opened on the wrong date, now with its crew already ticked."""
    headers = auth_headers(make_user("admin"))
    shift = (await _open(client, headers, "2026-12-05", on_duty=[str(make_salesman())])).json()["id"]
    voided = await client.patch(f"/api/v1/shifts/{shift}/void", json={"reason": "Wrong date"}, headers=headers)
    assert voided.status_code == 200, voided.text
    with engine.connect() as c:
        assert c.execute(text("SELECT count(*) FROM salesman_duties")).scalar_one() == 0
        kept = c.execute(text(
            "SELECT old_values->'on_duty' FROM audit_logs WHERE table_name = 'shifts' AND action = 'status_change'"
        )).scalar_one()
    assert kept == ["Ramesh"]


async def test_voiding_one_of_two_shifts_keeps_the_days_duties(
    client, make_user, auth_headers, make_shift, clean_shifts, make_salesman, engine
):
    headers = auth_headers(make_user("admin"))
    make_shift(make_user("attendant"), business_date=date(2026, 12, 1), status="closed")
    shift = (await _open(client, headers, "2026-12-01", on_duty=[str(make_salesman())], **SECOND)).json()["id"]
    await client.patch(f"/api/v1/shifts/{shift}/void", json={"reason": "Opened twice"}, headers=headers)
    with engine.connect() as c:
        assert c.execute(text("SELECT count(*) FROM salesman_duties")).scalar_one() == 1


async def test_the_recent_crews_come_newest_first_and_skip_unmarked_days(
    client, make_user, auth_headers, make_shift, make_salesman
):
    headers = auth_headers(make_user("manager"))
    someone = make_user("attendant")
    for day in (1, 2, 3, 4):
        make_shift(someone, business_date=date(2026, 12, day), status="closed")
    ramesh = make_salesman("Ramesh", duties=["2026-12-01", "2026-12-03"])
    vikram = make_salesman("Vikram", duties=["2026-12-02"])
    recent = (await client.get("/api/v1/attendance/recent?before=2026-12-05", headers=headers)).json()
    assert [(d["business_date"], d["present"]) for d in recent] == [
        ("2026-12-03", [str(ramesh)]), ("2026-12-02", [str(vikram)]),
    ]


async def test_a_bad_month_is_refused(client, make_user, auth_headers):
    headers = auth_headers(make_user("manager"))
    assert (await client.get("/api/v1/attendance?month=2026-13", headers=headers)).status_code == 422
