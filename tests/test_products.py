"""Products and their dated prices (CLAUDE.md §5.2a, §8)."""

from __future__ import annotations

from uuid import uuid4

import pytest
from sqlalchemy import text

pytestmark = pytest.mark.anyio

NEW = {
    "name": "Engine oil",
    "pack_size": "1 L",
    "selling_price": "400.00",
    "effective_from": "2026-12-01",
}


async def _create(client, headers, **body):
    return await client.post("/api/v1/products", json={**NEW, **body}, headers=headers)


async def _list(client, headers, on="2026-12-30"):
    return (await client.get(f"/api/v1/products?on={on}", headers=headers)).json()


async def test_an_admin_adds_a_product_with_its_first_price(client, make_user, auth_headers, clean_products):
    response = await _create(client, auth_headers(make_user("admin")), low_stock_level=5)
    assert response.status_code == 201, response.text
    assert response.json()["price"] == "400.00"
    assert response.json()["low_stock_level"] == 5


@pytest.mark.parametrize("role", ["attendant", "manager"])
async def test_only_an_admin_manages_products(client, make_user, auth_headers, make_product, role):
    headers = auth_headers(make_user(role))
    product = make_product()
    assert (await _create(client, headers, name="Other")).status_code == 403
    assert (await client.patch(f"/api/v1/products/{product}", json={"name": "X"}, headers=headers)).status_code == 403
    price = {"selling_price": "1.00", "effective_from": "2026-12-01"}
    assert (await client.post(f"/api/v1/products/{product}/prices", json=price, headers=headers)).status_code == 403


async def test_the_same_product_cannot_exist_twice_whatever_its_case(client, make_user, auth_headers, clean_products):
    headers = auth_headers(make_user("admin"))
    await _create(client, headers)
    clash = await _create(client, headers, name=" engine OIL ", pack_size="1 l")
    assert clash.status_code == 409 and clash.json()["code"] == "PRODUCT_EXISTS"
    assert (await _create(client, headers, pack_size="5 L")).status_code == 201


async def test_pack_size_cannot_change_but_the_name_can(client, make_user, auth_headers, make_product):
    headers = auth_headers(make_user("admin"))
    url = f"/api/v1/products/{make_product()}"
    assert (await client.patch(url, json={"pack_size": "5 L"}, headers=headers)).status_code == 422
    assert (await client.patch(url, json={"name": "Servo 4T"}, headers=headers)).json()["name"] == "Servo 4T"


async def test_a_low_stock_level_can_be_cleared(client, make_user, auth_headers, make_product):
    headers = auth_headers(make_user("admin"))
    url = f"/api/v1/products/{make_product(low_stock_level=5)}"
    cleared = await client.patch(url, json={"low_stock_level": None}, headers=headers)
    assert cleared.json()["low_stock_level"] is None


async def test_the_price_is_the_one_in_effect_on_the_day(client, make_user, auth_headers, make_product):
    headers = auth_headers(make_user("admin"))
    product = make_product(price="400.00")
    for price, day in (("450.00", "2026-12-10"), ("999.00", "2027-01-05")):
        body = {"selling_price": price, "effective_from": day}
        assert (await client.post(f"/api/v1/products/{product}/prices", json=body, headers=headers)).status_code == 201

    assert (await _list(client, headers, "2026-12-09"))[0]["price"] == "400.00"
    assert (await _list(client, headers, "2026-12-10"))[0]["price"] == "450.00"
    assert (await _list(client, headers, "2025-12-31"))[0]["price"] is None


async def test_a_mistyped_price_is_corrected_the_same_day(client, make_user, auth_headers, make_product):
    headers = auth_headers(make_user("admin"))
    product = make_product()
    for price in ("4500.00", "450.00"):
        body = {"selling_price": price, "effective_from": "2026-12-10"}
        assert (await client.post(f"/api/v1/products/{product}/prices", json=body, headers=headers)).status_code == 201
    assert (await _list(client, headers))[0]["price"] == "450.00"
    history = (await client.get(f"/api/v1/products/{product}/prices", headers=headers)).json()
    assert [row["selling_price"] for row in history] == ["450.00", "4500.00", "400.00"]


async def test_prices_are_append_only(engine, make_product):
    make_product()
    with pytest.raises(Exception, match="append-only"), engine.begin() as connection:
        connection.execute(text("UPDATE product_prices SET selling_price = 1"))


async def test_an_attendant_sees_products_but_no_cost_and_no_stock(client, make_user, auth_headers, make_product):
    make_product()
    row = (await _list(client, auth_headers(make_user("attendant"))))[0]
    assert set(row) == {"id", "name", "pack_size", "low_stock_level", "is_active", "price"}


async def test_a_retired_product_leaves_the_list(client, make_user, auth_headers, make_product):
    headers = auth_headers(make_user("admin"))
    make_product(is_active=False)
    assert await _list(client, headers) == []
    assert len((await client.get("/api/v1/products?include_inactive=true", headers=headers)).json()) == 1


async def test_another_outlets_product_is_not_found(client, engine, make_user, auth_headers, make_product):
    outlet = uuid4()
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO outlets (id, name) VALUES (:id, 'Elsewhere')").bindparams(id=outlet))
    product = make_product(outlet_id=outlet)
    headers = auth_headers(make_user("admin"))
    assert await _list(client, headers) == []
    refused = await client.patch(f"/api/v1/products/{product}", json={"name": "X"}, headers=headers)
    assert refused.status_code in (403, 404)
    with engine.begin() as connection:
        for statement in (
            "ALTER TABLE product_prices DISABLE TRIGGER trg_product_prices_append_only",
            "DELETE FROM product_prices",
            "ALTER TABLE product_prices ENABLE TRIGGER trg_product_prices_append_only",
            "DELETE FROM products",
        ):
            connection.execute(text(statement))
        connection.execute(text("DELETE FROM outlets WHERE id = :id").bindparams(id=outlet))


async def test_every_product_write_is_audited(client, engine, make_user, auth_headers, clean_products):
    headers = auth_headers(make_user("admin"))
    product = (await _create(client, headers)).json()["id"]
    await client.patch(f"/api/v1/products/{product}", json={"is_active": False}, headers=headers)
    await client.post(
        f"/api/v1/products/{product}/prices",
        json={"selling_price": "410.00", "effective_from": "2026-12-05"},
        headers=headers,
    )
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT table_name, action FROM audit_logs WHERE table_name LIKE 'product%' ORDER BY changed_at")
        ).all()
    assert [tuple(row) for row in rows] == [
        ("products", "insert"), ("products", "update"), ("product_prices", "insert"),
    ]
