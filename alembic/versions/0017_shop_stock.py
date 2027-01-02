"""shop stock: products, prices, purchases, counts, and product lines on non_fuel_sales

Revision ID: 0017
Revises: 0016
Create Date: Phase 33 -- oil stops being an amount and a note

The rules are CLAUDE.md §5.2a and §6.12. Three choices here are easy to undo by accident:

* **`product_purchases` has no `paid_from`.** A shift means locker cash, no shift means not --
  §5.2's rule for repayments. A column saying it again could disagree with it.
* **`daily_cash_summaries.cash_stock_purchases` defaults to 0 for existing days**, and that is a
  fact rather than a guess: no purchase could be recorded before this migration.
* **Nothing stores a stock level.** It is computed from these rows on read (§6.6, §6.12).
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0017"
down_revision = "0016"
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
        "products",
        _id(),
        _fk("outlet_id", "outlets"),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("pack_size", sa.Text(), nullable=False),
        sa.Column("low_stock_level", sa.Integer(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        *_created(),
        sa.CheckConstraint(f"name {_NOT_BLANK} AND pack_size {_NOT_BLANK}", name="ck_products_named"),
        sa.CheckConstraint("low_stock_level IS NULL OR low_stock_level >= 0", name="ck_products_low_stock_level"),
    )
    # Case-insensitive: "Engine Oil" and "engine oil" are one product with one shelf.
    op.create_index(
        "uq_products_outlet_name_pack",
        "products",
        ["outlet_id", sa.text("lower(name)"), sa.text("lower(pack_size)")],
        unique=True,
    )

    op.create_table(
        "product_prices",
        _id(),
        _fk("product_id", "products"),
        sa.Column("selling_price", sa.Numeric(12, 2), nullable=False),
        sa.Column("effective_from", sa.Date(), nullable=False),
        _fk("entered_by", "user_profiles"),
        *_created(),
        sa.CheckConstraint("selling_price > 0", name="ck_product_prices_positive"),
    )
    # NOT unique, on purpose. The table is append-only and dated by day, so with a unique key a
    # price mistyped today could not be corrected until tomorrow. The latest row for a date wins.
    op.create_index("ix_product_prices_product_date", "product_prices", ["product_id", "effective_from"])
    # reject_modification() is 0003's, shared with fuel_prices and fuel_margins.
    op.execute(
        "CREATE TRIGGER trg_product_prices_append_only BEFORE UPDATE OR DELETE ON product_prices "
        "FOR EACH ROW EXECUTE FUNCTION reject_modification()"
    )

    op.create_table(
        "product_purchases",
        _id(),
        _fk("outlet_id", "outlets"),
        sa.Column("business_date", sa.Date(), nullable=False),
        _fk("shift_id", "shifts", nullable=True),
        sa.Column("supplier", sa.Text(), nullable=False),
        sa.Column("bill_reference", sa.Text(), nullable=True),
        sa.Column("total", sa.Numeric(12, 2), nullable=False),
        _fk("attachment_id", "attachments"),
        _fk("reverses_id", "product_purchases", nullable=True),
        sa.Column("reversal_reason", sa.Text(), nullable=True),
        *_created(),
        sa.UniqueConstraint("reverses_id", name="uq_product_purchases_reverses_id"),
        sa.CheckConstraint(
            f"reverses_id IS NULL OR (reversal_reason IS NOT NULL AND reversal_reason {_NOT_BLANK})",
            name="ck_product_purchases_reversal_has_reason",
        ),
        sa.CheckConstraint(
            "(reverses_id IS NULL AND total > 0) OR (reverses_id IS NOT NULL AND total < 0)",
            name="ck_product_purchases_total_sign",
        ),
        sa.CheckConstraint("reverses_id IS NULL OR reverses_id <> id", name="ck_product_purchases_reversal_not_self"),
        sa.CheckConstraint(f"supplier {_NOT_BLANK}", name="ck_product_purchases_supplier"),
    )
    op.create_index("ix_product_purchases_outlet_date", "product_purchases", ["outlet_id", "business_date"])
    op.create_index("ix_product_purchases_shift", "product_purchases", ["shift_id"])

    op.create_table(
        "product_purchase_lines",
        _id(),
        _fk("purchase_id", "product_purchases"),
        _fk("product_id", "products"),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("line_cost", sa.Numeric(12, 2), nullable=False),
        *_created(),
        # A free bottle is real ("buy ten, get one"), so a zero cost is allowed and zero packs is not.
        sa.CheckConstraint(
            "(quantity > 0 AND line_cost >= 0) OR (quantity < 0 AND line_cost <= 0)",
            name="ck_product_purchase_lines_sign",
        ),
    )
    op.create_index("ix_product_purchase_lines_purchase", "product_purchase_lines", ["purchase_id"])
    op.create_index("ix_product_purchase_lines_product", "product_purchase_lines", ["product_id"])

    op.create_table(
        "product_counts",
        _id(),
        _fk("product_id", "products"),
        sa.Column("business_date", sa.Date(), nullable=False),
        sa.Column("counted_quantity", sa.Integer(), nullable=False),
        sa.Column("starting_unit_cost", sa.Numeric(12, 2), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        *_created(),
        sa.UniqueConstraint("product_id", "business_date", name="uq_product_counts_product_date"),
        sa.CheckConstraint("counted_quantity >= 0", name="ck_product_counts_quantity"),
        sa.CheckConstraint("starting_unit_cost IS NULL OR starting_unit_cost >= 0", name="ck_product_counts_cost"),
    )

    for column in (
        _fk("product_id", "products", nullable=True),
        sa.Column("quantity", sa.Integer(), nullable=True),
        sa.Column("list_price", sa.Numeric(12, 2), nullable=True),
        sa.Column("unit_price", sa.Numeric(12, 2), nullable=True),
        sa.Column("price_reason", sa.Text(), nullable=True),
        _fk("credit_sale_id", "credit_sales", nullable=True),
    ):
        op.add_column("non_fuel_sales", column)
    op.create_check_constraint(
        "ck_non_fuel_sales_product_fields",
        "non_fuel_sales",
        "(product_id IS NULL AND quantity IS NULL AND list_price IS NULL AND unit_price IS NULL "
        "AND price_reason IS NULL AND credit_sale_id IS NULL) "
        "OR (product_id IS NOT NULL AND quantity IS NOT NULL AND list_price > 0 "
        "AND list_price IS NOT NULL AND unit_price > 0 AND unit_price IS NOT NULL)",
    )
    # §3 rule 8, at the database: the amount cannot disagree with what it was computed from.
    op.create_check_constraint(
        "ck_non_fuel_sales_product_amount",
        "non_fuel_sales",
        "product_id IS NULL OR amount = quantity * unit_price",
    )
    op.create_check_constraint(
        "ck_non_fuel_sales_price_reason",
        "non_fuel_sales",
        f"product_id IS NULL OR unit_price = list_price OR (price_reason IS NOT NULL AND price_reason {_NOT_BLANK})",
    )
    op.create_index("ix_non_fuel_sales_product", "non_fuel_sales", ["product_id"])
    op.create_index("ix_non_fuel_sales_credit_sale", "non_fuel_sales", ["credit_sale_id"])

    op.add_column(
        "daily_cash_summaries",
        sa.Column("cash_stock_purchases", sa.Numeric(12, 2), nullable=False, server_default=sa.text("0")),
    )


def downgrade() -> None:
    op.drop_column("daily_cash_summaries", "cash_stock_purchases")
    op.drop_index("ix_non_fuel_sales_credit_sale", table_name="non_fuel_sales")
    op.drop_index("ix_non_fuel_sales_product", table_name="non_fuel_sales")
    for name in ("price_reason", "product_amount", "product_fields"):
        op.drop_constraint(f"ck_non_fuel_sales_{name}", "non_fuel_sales", type_="check")
    for column in ("credit_sale_id", "price_reason", "unit_price", "list_price", "quantity", "product_id"):
        op.drop_column("non_fuel_sales", column)
    for table in ("product_counts", "product_purchase_lines", "product_purchases", "product_prices", "products"):
        op.drop_table(table)
