"""Add idempotency key and payload fingerprint columns to shopping list items."""

import sqlalchemy as sa
from alembic import op

revision = "c4e8f2a9b1d3"
down_revision = "a39e70db1f42"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "t_f_shopping_list_item",
        sa.Column("client_operation_id", sa.String(64), nullable=True),
    )
    op.add_column(
        "t_f_shopping_list_item",
        sa.Column("create_fingerprint", sa.String(64), nullable=True),
    )
    op.create_index(
        "uq_t_f_shopping_list_item_creator_client_op",
        "t_f_shopping_list_item",
        ["creator_id", "client_operation_id"],
        unique=True,
        postgresql_where=sa.text("client_operation_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index(
        "uq_t_f_shopping_list_item_creator_client_op",
        table_name="t_f_shopping_list_item",
    )
    op.drop_column("t_f_shopping_list_item", "create_fingerprint")
    op.drop_column("t_f_shopping_list_item", "client_operation_id")
