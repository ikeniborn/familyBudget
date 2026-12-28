"""Allow nullable article_id for weekly_report notifications and add per-user dedup index."""

import sqlalchemy as sa
from alembic import op

revision = "e7b4c1d9f2a8"
down_revision = "c4e8f2a9b1d3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column(
        "t_notification",
        "article_id",
        existing_type=sa.Integer(),
        nullable=True,
    )
    op.create_check_constraint(
        "chk_t_notification_article_required_unless_weekly",
        "t_notification",
        "article_id IS NOT NULL OR notification_type = 'weekly_report'",
    )
    op.create_index(
        "uq_t_notification_user_report_period",
        "t_notification",
        ["user_id", "notification_type", "period_start", "period_end"],
        unique=True,
        postgresql_where=sa.text("user_id IS NOT NULL AND article_id IS NULL"),
    )


def downgrade() -> None:
    op.drop_index(
        "uq_t_notification_user_report_period",
        table_name="t_notification",
    )
    op.drop_constraint(
        "chk_t_notification_article_required_unless_weekly",
        "t_notification",
        type_="check",
    )
    op.execute("DELETE FROM t_notification WHERE article_id IS NULL")
    op.alter_column(
        "t_notification",
        "article_id",
        existing_type=sa.Integer(),
        nullable=False,
    )
