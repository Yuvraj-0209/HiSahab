"""attendance and salesman pay: salesmen, rates, duties, starting balances

Revision ID: 0018
Revises: 0017
Create Date: Phase 34 -- a salary belongs to a man

The rules are CLAUDE.md §5.2b and §6.13. Two choices here are easy to undo by accident:

* **`salesman_duties` has no foreign key to `shifts`.** `tables_holding` asks the catalogue what
  points at a shift, so one would make every shift opened with its crew ticked un-voidable (§6.8).
* **A rate is two numbers.** ₹14,000 for 15 duties; 933.33 is not the rate.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0018"
down_revision = "0017"
branch_labels = None
depends_on = None

_NOT_BLANK = "~ '[^[:space:]]'"


def _id() -> sa.Column:
    return sa.Column("id", sa.UUID(), primary_key=True, server_default=sa.text("gen_random_uuid()"))


def _created() -> list[sa.Column]:
    return [
        sa.Column("created_at", sa.TIMESTAMP(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.Column("created_by", sa.UUID(), sa.ForeignKey("user_profiles.id"), nullable=True),
    ]


def _fk(name: str, target: str, *, nullable: bool = False) -> sa.Column:
    return sa.Column(name, sa.UUID(), sa.ForeignKey(f"{target}.id"), nullable=nullable)


def upgrade() -> None:
    op.create_table(
        "salesmen",
        _id(),
        _fk("outlet_id", "outlets"),
        sa.Column("full_name", sa.Text(), nullable=False),
        sa.Column("phone", sa.Text(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        *_created(),
        sa.CheckConstraint(f"full_name {_NOT_BLANK}", name="ck_salesmen_named"),
    )
    op.create_index(
        "uq_salesmen_outlet_name", "salesmen", ["outlet_id", sa.text("lower(full_name)")], unique=True
    )

    op.create_table(
        "salesman_pay_rates",
        _id(),
        _fk("salesman_id", "salesmen"),
        sa.Column("pay_amount", sa.Numeric(12, 2), nullable=False),
        sa.Column("per_duties", sa.SmallInteger(), nullable=False),
        sa.Column("effective_from", sa.Date(), nullable=False),
        _fk("entered_by", "user_profiles"),
        *_created(),
        sa.CheckConstraint("pay_amount > 0 AND per_duties > 0", name="ck_salesman_pay_rates_positive"),
    )
    # Not unique, for product_prices' reason: a second row for a date is the correction.
    op.create_index("ix_salesman_pay_rates_man_date", "salesman_pay_rates", ["salesman_id", "effective_from"])
    op.execute(
        "CREATE TRIGGER trg_salesman_pay_rates_append_only BEFORE UPDATE OR DELETE ON salesman_pay_rates "
        "FOR EACH ROW EXECUTE FUNCTION reject_modification()"
    )

    op.create_table(
        "salesman_duties",
        _id(),
        _fk("salesman_id", "salesmen"),
        sa.Column("business_date", sa.Date(), nullable=False),
        sa.Column("is_present", sa.Boolean(), nullable=False),
        *_created(),
        sa.UniqueConstraint("salesman_id", "business_date", name="uq_salesman_duties_man_date"),
    )
    op.create_index("ix_salesman_duties_date", "salesman_duties", ["business_date"])

    op.create_table(
        "salesman_opening_balances",
        _id(),
        _fk("salesman_id", "salesmen"),
        sa.Column("as_of_date", sa.Date(), nullable=False),
        # No sign CHECK, for credit_opening_balances' reason: a man may start having taken extra.
        sa.Column("amount", sa.Numeric(12, 2), nullable=False),
        _fk("reverses_id", "salesman_opening_balances", nullable=True),
        sa.Column("reversal_reason", sa.Text(), nullable=True),
        *_created(),
        sa.UniqueConstraint("reverses_id", name="uq_salesman_opening_balances_reverses_id"),
        sa.CheckConstraint(
            f"reverses_id IS NULL OR (reversal_reason IS NOT NULL AND reversal_reason {_NOT_BLANK})",
            name="ck_salesman_opening_balances_reversal_has_reason",
        ),
        sa.CheckConstraint(
            "reverses_id IS NULL OR reverses_id <> id", name="ck_salesman_opening_balances_reversal_not_self"
        ),
    )
    op.create_index("ix_salesman_opening_balances_man", "salesman_opening_balances", ["salesman_id"])

    op.add_column("expenses", _fk("salesman_id", "salesmen", nullable=True))
    op.create_index(
        "ix_expenses_salesman", "expenses", ["salesman_id"],
        postgresql_where=sa.text("salesman_id IS NOT NULL"),
    )
    op.add_column(
        "expense_categories",
        sa.Column("is_salary", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.execute("UPDATE expense_categories SET is_salary = true WHERE code = 'SALARY'")


def downgrade() -> None:
    op.drop_column("expense_categories", "is_salary")
    op.drop_index("ix_expenses_salesman", table_name="expenses")
    op.drop_column("expenses", "salesman_id")
    for table in ("salesman_opening_balances", "salesman_duties", "salesman_pay_rates", "salesmen"):
        op.drop_table(table)
