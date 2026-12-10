"""billing の専用スキーマ。"""

from alembic import op

revision = "0002_billing"
down_revision = None


def upgrade() -> None:
    op.execute("CREATE TABLE switches(name text PRIMARY KEY,enabled boolean NOT NULL)")
    op.execute(
        "CREATE TABLE outbox(seq bigserial PRIMARY KEY,id text UNIQUE NOT NULL,body jsonb NOT NULL,attempt integer NOT NULL DEFAULT 0,next_try timestamptz NOT NULL DEFAULT now(),sent_at timestamptz)"
    )
    op.execute(
        "CREATE TABLE invoices(order_id text PRIMARY KEY,event_id text UNIQUE NOT NULL,status text NOT NULL,pdf text NOT NULL,csv text NOT NULL)"
    )


def downgrade() -> None:
    op.drop_table("invoices")
    op.drop_table("outbox")
    op.drop_table("switches")
