"""請求が確定した引当は消費済み。後から解除せず在庫調整の上限からも除く。"""

from alembic import op

revision = "0003_consumed"
down_revision = "0002_inventory"


def upgrade() -> None:
    op.execute("ALTER TABLE reservations ADD COLUMN consumed boolean NOT NULL DEFAULT false")


def downgrade() -> None:
    op.drop_column("reservations", "consumed")
