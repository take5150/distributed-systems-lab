"""file の専用スキーマ。"""

from alembic import op

revision = "0002_file"
down_revision = None


def upgrade() -> None:
    op.execute("CREATE TABLE switches(name text PRIMARY KEY,enabled boolean NOT NULL)")
    op.execute(
        "CREATE TABLE file_events(identity text PRIMARY KEY,key text NOT NULL,version text NOT NULL,event text NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now())"
    )


def downgrade() -> None:
    op.drop_table("file_events")
    op.drop_table("switches")
