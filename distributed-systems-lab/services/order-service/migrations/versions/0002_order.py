"""order の専用スキーマ。"""

from alembic import op

revision = "0002_order"
down_revision = None


def upgrade() -> None:
    op.execute("CREATE TABLE switches(name text PRIMARY KEY,enabled boolean NOT NULL)")
    op.execute(
        "CREATE TABLE outbox(seq bigserial PRIMARY KEY,id text UNIQUE NOT NULL,body jsonb NOT NULL,attempt integer NOT NULL DEFAULT 0,next_try timestamptz NOT NULL DEFAULT now(),sent_at timestamptz)"
    )
    op.execute(
        "CREATE TABLE orders(id text PRIMARY KEY,sku text NOT NULL,quantity integer NOT NULL CHECK(quantity>0),status text NOT NULL,version integer NOT NULL DEFAULT 0,saga text NOT NULL,delivery text NOT NULL,headers jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now())"
    )
    op.execute(
        "CREATE TABLE order_view(id text PRIMARY KEY,sku text NOT NULL,quantity integer NOT NULL,status text NOT NULL,version integer NOT NULL,saga text NOT NULL)"
    )


def downgrade() -> None:
    op.drop_table("order_view")
    op.drop_table("orders")
    op.drop_table("outbox")
    op.drop_table("switches")
