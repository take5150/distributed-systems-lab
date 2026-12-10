"""notification の専用スキーマ。"""

from alembic import op

revision = "0002_notification"
down_revision = None


def upgrade() -> None:
    op.execute("CREATE TABLE switches(name text PRIMARY KEY,enabled boolean NOT NULL)")
    op.execute(
        "CREATE TABLE notices(sequence serial PRIMARY KEY,event_id text UNIQUE NOT NULL,event_type text NOT NULL,order_id text NOT NULL,detail text NOT NULL)"
    )


def downgrade() -> None:
    op.drop_table("notices")
    op.drop_table("switches")
