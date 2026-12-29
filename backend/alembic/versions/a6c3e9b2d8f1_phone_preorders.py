"""Системный тип заказа на поставку и отдельные статусы.
Revision ID: a6c3e9b2d8f1
Revises: d5f7b9c1e3a5
"""
import sqlalchemy as sa
from alembic import op

revision = "a6c3e9b2d8f1"
down_revision = "d5f7b9c1e3a5"
branch_labels = None
depends_on = None


def upgrade():
    for table in ("order_type", "order_status"):
        op.add_column(table, sa.Column("is_phone_preorder", sa.Boolean(), nullable=False, server_default=sa.false()))
    conn = op.get_bind()
    # На чистой базе системные записи добавит seed после миграций.
    if conn.execute(sa.text("SELECT 1 FROM company LIMIT 1")).first() is None:
        return
    conn.execute(sa.text(
        "INSERT INTO order_type (name, sort, is_active, is_phone_preorder) "
        "VALUES (:name, 10000, true, true)"
    ), {"name": "Телефон под заказ"})
    for group, name, color in (
        ("new", "Забронирован", "#223DD6"),
        ("inWork", "Заказан у поставщика", "#3E8EF7"),
        ("wait", "В пути", "#F0AD4E"),
        ("finish", "Прибыл, готов к выдаче", "#169672"),
        ("closed", "Телефон выдан", "#8E8E8E"),
    ):
        conn.execute(sa.text(
            'INSERT INTO order_status ("group", name, client_name, color, sort, pay_required, '
            "comment_mode, role_access, is_active, is_phone_preorder) "
            "VALUES (:group, :name, :name, :color, 10000, :paid, 'none', '{}', true, true)"
        ), {"group": group, "name": name, "color": color, "paid": group == "closed"})


def downgrade():
    conn = op.get_bind()
    if conn.execute(sa.text(
        'SELECT 1 FROM "order" o JOIN order_type t ON t.id = o.order_type_id WHERE t.is_phone_preorder = true LIMIT 1'
    )).first():
        raise RuntimeError("Нельзя удалить тип заказа, пока в базе есть заказы телефонов")
    conn.execute(sa.text("DELETE FROM order_status WHERE is_phone_preorder = true"))
    conn.execute(sa.text("DELETE FROM order_type WHERE is_phone_preorder = true"))
    for table in ("order_type", "order_status"):
        op.drop_column(table, "is_phone_preorder")
