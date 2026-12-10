"""Phase 1 の商品台帳。SKU は再登録や並行登録でも一意。"""

import sqlalchemy as sa
from alembic import op

revision = "0001_products"
down_revision = None


def upgrade() -> None:
    op.create_table(
        "products",
        sa.Column("sku", sa.String(32), primary_key=True),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("stock", sa.Integer, nullable=False),
        sa.CheckConstraint("stock >= 0", name="stock_nonnegative"),
    )


def downgrade() -> None:
    op.drop_table("products")
