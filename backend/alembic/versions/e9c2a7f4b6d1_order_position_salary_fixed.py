"""Allow fixed salary per order position.

Revision ID: e9c2a7f4b6d1
Revises: d5f7b9c1e3a5
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "e9c2a7f4b6d1"
down_revision: Union[str, Sequence[str], None] = "d5f7b9c1e3a5"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("order_position", sa.Column("salary_fixed", sa.Numeric(14, 2), nullable=True))


def downgrade() -> None:
    op.drop_column("order_position", "salary_fixed")
