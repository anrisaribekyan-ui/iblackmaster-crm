"""Системный тип и отдельные статусы заказа на поставку смартфона."""
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import OrderType, OrderStatus, StatusGroup

PHONE_ORDER_NAME = "Телефон под заказ"
PHONE_STATUS_VALUES = (
    (StatusGroup.NEW, "Забронирован", "#223DD6"),
    (StatusGroup.IN_WORK, "Заказан у поставщика", "#3E8EF7"),
    (StatusGroup.WAIT, "В пути", "#F0AD4E"),
    (StatusGroup.FINISH, "Прибыл, готов к выдаче", "#169672"),
    (StatusGroup.CLOSED, "Телефон выдан", "#8E8E8E"),
)


def seed_phone_preorders(db: Session) -> None:
    if db.scalar(select(OrderType.id).where(OrderType.is_phone_preorder.is_(True))) is None:
        db.add(OrderType(name=PHONE_ORDER_NAME, sort=10000, is_phone_preorder=True))
    for group, name, color in PHONE_STATUS_VALUES:
        if db.scalar(select(OrderStatus.id).where(
            OrderStatus.is_phone_preorder.is_(True), OrderStatus.group == group
        )) is None:
            db.add(OrderStatus(group=group, name=name, client_name=name, color=color,
                               sort=10000, pay_required=group == StatusGroup.CLOSED,
                               is_phone_preorder=True))
    db.flush()
