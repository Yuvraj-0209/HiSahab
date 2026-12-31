"""The application's connections must be safe behind Supabase's transaction pooler.

Found in production, December 2026: seven GETs in a week answered 500 with

    psycopg.errors.DuplicatePreparedStatement: prepared statement "_pg3_0" already exists

psycopg 3 silently turns a query into a server-side prepared statement once a connection has
run it more than five times. `DATABASE_URL` in production is the transaction pooler (port
6543), which hands each transaction whichever server connection is free -- so "_pg3_0", which
one client prepared, is still there when the pooler lends that server connection to another.

The bug cannot be seen from one client on a direct connection, so this asserts its cause: the
engine leaves no prepared statement behind on the server.
"""

from __future__ import annotations

from sqlalchemy import text

from app.db.session import engine


def test_the_app_engine_leaves_no_prepared_statements_on_the_server() -> None:
    with engine.connect() as connection:
        # Past psycopg's default threshold of 5, with a parameter as every real query has.
        for n in range(10):
            connection.execute(text("SELECT CAST(:n AS integer)"), {"n": n})
        left_behind = connection.scalar(
            text("SELECT count(*) FROM pg_prepared_statements")
        )

    assert left_behind == 0
