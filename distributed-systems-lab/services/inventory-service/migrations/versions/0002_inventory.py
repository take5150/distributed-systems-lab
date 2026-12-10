"""inventory の専用スキーマ。"""

from alembic import op

revision = "0002_inventory"
down_revision = "0001_products"


def upgrade() -> None:
    op.execute("CREATE TABLE switches(name text PRIMARY KEY,enabled boolean NOT NULL)")
    op.execute(
        "CREATE TABLE outbox(seq bigserial PRIMARY KEY,id text UNIQUE NOT NULL,body jsonb NOT NULL,attempt integer NOT NULL DEFAULT 0,next_try timestamptz NOT NULL DEFAULT now(),sent_at timestamptz)"
    )
    op.execute(
        "CREATE TABLE reservations(order_id text PRIMARY KEY,sku text NOT NULL,quantity integer NOT NULL CHECK(quantity>0),released boolean NOT NULL DEFAULT false)"
    )


def downgrade() -> None:
    op.drop_table("reservations")
    op.drop_table("outbox")
    op.drop_table("switches")
