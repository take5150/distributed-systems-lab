"""注文ごとの手動投影と受信済みイベント。"""

from alembic import op

revision = "0003_projection_lab"
down_revision = "0002_order"


def upgrade() -> None:
    op.execute("ALTER TABLE orders ADD manual_projection boolean NOT NULL DEFAULT false")
    op.execute(
        """CREATE TABLE projection_inbox(
            event_id text PRIMARY KEY,
            order_id text NOT NULL REFERENCES orders(id),
            data jsonb NOT NULL
        )"""
    )
    op.execute("CREATE INDEX outbox_order_id ON outbox ((body->>'aggregate_id'))")


def downgrade() -> None:
    op.drop_index("outbox_order_id", table_name="outbox")
    op.drop_table("projection_inbox")
    op.drop_column("orders", "manual_projection")
