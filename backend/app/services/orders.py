"""Бизнес-логика заказа. Роутеры вызывают эти функции и делают db.commit().

Здесь живут: нумерация, пересчёт сумм, позиции (со списанием со склада),
смена статуса (права, оплата, даты, баланс клиента), оплаты и возвраты, история.
"""

from decimal import ROUND_HALF_UP, Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import MONEY_STEP, utcnow
from app.errors import BusinessError, Forbidden
from app.models import (
    CashItem,
    CashItemType,
    CashRegister,
    Company,
    Employee,
    Nomenclature,
    Order,
    OrderHistory,
    OrderPosition,
    OrderStatus,
    StatusGroup,
    Transaction,
)
from app.services import money, notifications, salary, stock

CENT = MONEY_STEP  # без копеек
DEFAULT_GUARANTEE_DAYS = 90  # гарантия на позицию, если не указана иная


# --- Нумерация ---------------------------------------------------------------------


def next_order_number(db: Session) -> str:
    """Сквозной номер заказа по компании: A15843. Блокирует строку компании до конца транзакции."""
    company = db.scalars(select(Company).with_for_update()).first()
    if company is None:
        raise BusinessError("Компания не настроена. Запустите сид.")
    number = f"{company.order_number_prefix}{company.next_order_number}"
    company.next_order_number += 1
    return number


# --- История -----------------------------------------------------------------------


def add_history(
    db: Session,
    order: Order,
    type_: str,
    employee: Employee | None,
    text: str | None = None,
    status_id: int | None = None,
    **data,
) -> OrderHistory:
    effective = db.info.get("retrospective_at")
    if effective is not None:
        if effective < order.created_at:
            raise BusinessError("Дата операции раньше даты создания заказа")
        data["retrospective_at"] = effective.isoformat()
        text = f"{text}\nВнесено задним числом" if text else "Внесено задним числом"
    h = OrderHistory(
        order_id=order.id,
        type=type_,
        employee_id=employee.id if employee else None,
        text=text,
        status_id=status_id,
        data={k: (str(v) if isinstance(v, Decimal) else v) for k, v in data.items()},
    )
    db.add(h)
    order.last_action_at = utcnow()
    return h


# --- Суммы -------------------------------------------------------------------------


def recalc_totals(order: Order) -> None:
    """Пересчитывает total_price и total_purchase по позициям и скидке заказа."""
    gross = sum((p.total for p in order.positions), Decimal("0"))
    purchase = sum(((p.purchase_price * p.quantity) for p in order.positions), Decimal("0"))
    discount = Decimal("0")
    if order.discount_percent:
        discount += (gross * order.discount_percent / 100).quantize(CENT, rounding=ROUND_HALF_UP)
    discount += order.discount_sum or Decimal("0")
    order.total_price = max(gross - discount, Decimal("0")).quantize(CENT)
    order.total_purchase = purchase.quantize(CENT)


def ensure_editable(order: Order) -> None:
    if order.is_deleted:
        raise BusinessError("Заказ удалён")
    if order.status.group == StatusGroup.CLOSED:
        raise BusinessError("Заказ выдан. Чтобы изменить позиции, верните его в работу")


# --- Позиции -----------------------------------------------------------------------


def add_position(
    db: Session,
    order: Order,
    employee: Employee,
    *,
    nomenclature_id: int | None = None,
    name: str | None = None,
    is_work: bool | None = None,
    quantity="1",
    price=None,
    performer_id: int | None = None,
    store_id: int | None = None,
    guarantee_days: int | None = None,
    purchase_price=None,
) -> OrderPosition:
    """Добавляет работу или запчасть. Запчасть со склада списывается сразу (store_id обязателен).

    purchase_price — себестоимость единицы, заданная вручную (право orderPurchasePriceAccess проверяет роутер).
    Для запчасти со склада по умолчанию берётся средняя цена склада.
    """
    ensure_editable(order)
    if order.order_type.is_phone_preorder:
        raise BusinessError("Для заказа телефона используйте отдельную форму")
    qty = stock.to_qty(quantity)
    nom = db.get(Nomenclature, nomenclature_id) if nomenclature_id else None
    if nomenclature_id and nom is None:
        raise BusinessError("Позиция справочника не найдена")
    if nom is None and not name:
        raise BusinessError("Укажите название позиции")
    work = nom.is_work if nom else bool(is_work)
    unit_price = money.to_money(price if price is not None else "0")

    manual_cost = None
    if purchase_price is not None:
        manual_cost = money.to_money(purchase_price)
        if manual_cost < 0:
            raise BusinessError("Себестоимость не может быть отрицательной")

    purchase_price = Decimal("0")
    if nom is not None and not nom.is_work:
        if store_id is None:
            raise BusinessError("Выберите склад, с которого списать запчасть")
        purchase_price = stock.write_off(db, store_id, nom.id, qty)
    elif nom is not None:
        purchase_price = nom.purchase_price
    if manual_cost is not None:
        purchase_price = manual_cost

    pos = OrderPosition(
        order_id=order.id,
        nomenclature_id=nom.id if nom else None,
        is_work=work,
        name=name or nom.name,
        quantity=qty,
        price=unit_price,
        sold_price=unit_price,
        purchase_price=purchase_price,
        guarantee_days=guarantee_days if guarantee_days is not None else ((nom.guarantee_days if nom else 0) or DEFAULT_GUARANTEE_DAYS),
        performer_id=performer_id or order.master_id or employee.id,
        store_id=store_id if (nom is not None and not nom.is_work) else None,
    )
    order.positions.append(pos)
    db.flush()
    recalc_totals(order)
    add_history(
        db, order, "add_work" if work else "add_product", employee,
        text=f"{pos.name} × {qty.normalize()} по {unit_price}", position_id=pos.id,
    )
    salary.recalc_order(db, order)
    return pos


def remove_position(db: Session, order: Order, position: OrderPosition, employee: Employee) -> None:
    ensure_editable(order)
    if order.order_type.is_phone_preorder:
        raise BusinessError("Нельзя удалить единственную позицию заказа телефона")
    if position.order_id != order.id:
        raise BusinessError("Позиция не из этого заказа")
    if position.store_id and position.nomenclature_id:
        stock.return_to_stock(db, position.store_id, position.nomenclature_id, position.quantity, position.purchase_price)
    add_history(
        db, order, "delete_work" if position.is_work else "delete_product", employee,
        text=f"{position.name} × {position.quantity.normalize()}",
    )
    order.positions.remove(position)
    db.flush()
    recalc_totals(order)
    salary.recalc_order(db, order)


POSITION_FIELD_LABELS = {
    "price": "цена",
    "sold_price": "цена со скидкой",
    "purchase_price": "себестоимость",
    "guarantee_days": "гарантия, дн.",
    "performer": "исполнитель",
}


def describe_position_changes(name: str, changes: list[dict], *, hide_cost: bool = False) -> str:
    """«Замена дисплея: цена 3000 → 3500; себестоимость изменена». Себестоимость скрываем от тех, кто её не видит."""
    parts = []
    for change in changes:
        label = POSITION_FIELD_LABELS.get(change["field"], change["field"])
        if change["field"] == "purchase_price" and hide_cost:
            parts.append(f"{label} изменена")
        else:
            parts.append(f"{label} {change['from']} → {change['to']}")
    return f"{name}: " + "; ".join(parts)


def update_position_price(
    db: Session, order: Order, position: OrderPosition, employee: Employee, *, price=None, sold_price=None, purchase_price=None,
    guarantee_days: int | None = None, salary_percent=None, reset_salary_percent: bool = False,
) -> None:
    """Меняет цену / цену со скидкой / себестоимость / гарантию. Права (minPriceAccess, orderPurchasePriceAccess) проверяет роутер.
    В истории заказа пишется, что и с какого значения на какое изменилось, и кем."""
    ensure_editable(order)
    changes: list[dict] = []

    def record(field: str, before, after) -> None:
        if str(before) != str(after):
            changes.append({"field": field, "from": str(before), "to": str(after)})

    if purchase_price is not None:
        value = money.to_money(purchase_price)
        if value < 0:
            raise BusinessError("Себестоимость не может быть отрицательной")
        record("purchase_price", position.purchase_price, value)
        position.purchase_price = value
    if guarantee_days is not None:
        if guarantee_days < 0:
            raise BusinessError("Гарантия не может быть отрицательной")
        record("guarantee_days", position.guarantee_days, guarantee_days)
        position.guarantee_days = guarantee_days
    if salary_percent is not None or reset_salary_percent:
        value = None if reset_salary_percent else Decimal(str(salary_percent))
        record("salary_percent", position.salary_percent if position.salary_percent is not None else "по правилу", value if value is not None else "по правилу")
        position.salary_percent = value
    if price is not None:
        before_sold = position.sold_price
        record("price", position.price, money.to_money(price))
        position.price = money.to_money(price)
        position.sold_price = position.price
        if position.sold_price != before_sold and sold_price is None:
            record("sold_price", before_sold, position.sold_price)
    if sold_price is not None:
        value = money.to_money(sold_price)
        record("sold_price", position.sold_price, value)
        position.sold_price = value
    recalc_totals(order)
    if changes:
        add_history(
            db, order, "change_work" if position.is_work else "change_product", employee,
            text=describe_position_changes(position.name, changes),
            position_id=position.id, position=position.name, changes=changes,
        )
    salary.recalc_order(db, order)


def change_performer(
    db: Session, order: Order, employee: Employee, *, performer_id: int, position: OrderPosition | None = None
) -> None:
    """Назначает исполнителя (кому пойдёт зарплата за работу/запчасть) — у одной позиции или у всех.
    Работает и в выданном заказе: ошибку «поставил на себя» можно исправить в любой момент, зарплата пересчитается."""
    if order.is_deleted:
        raise BusinessError("Заказ удалён")
    target = db.get(Employee, performer_id)
    if target is None or not target.is_active:
        raise BusinessError("Сотрудник не найден или отключён")
    for pos in ([position] if position is not None else list(order.positions)):
        if pos.performer_id == target.id:
            continue
        before = db.get(Employee, pos.performer_id) if pos.performer_id else None
        before_name = before.short_name if before else "не назначен"
        pos.performer_id = target.id
        change = {"field": "performer", "from": before_name, "to": target.short_name}
        add_history(
            db, order, "change_work" if pos.is_work else "change_product", employee,
            text=describe_position_changes(pos.name, [change]),
            position_id=pos.id, position=pos.name, changes=[change],
        )
    db.flush()
    salary.recalc_order(db, order)


# --- Удаление ----------------------------------------------------------------------


def delete_order(db: Session, order: Order, employee: Employee, reason: str | None = None) -> None:
    """Мягкое удаление: заказ остаётся в базе (перечёркнут в списке), запчасти возвращаются на склад,
    зарплата по нему снимается. Деньги должны быть возвращены заранее — иначе разъедутся кассы."""
    if order.is_deleted:
        raise BusinessError("Заказ уже удалён")
    if order.status.group == StatusGroup.CLOSED:
        raise BusinessError("Заказ выдан. Сначала верните его в работу")
    if order.paid != 0:
        raise BusinessError(f"По заказу есть оплата {order.paid} руб. Сначала оформите возврат денег")
    for position in order.positions:
        if position.store_id and position.nomenclature_id and not position.is_work:
            stock.return_to_stock(db, position.store_id, position.nomenclature_id, position.quantity, position.purchase_price)
    order.is_deleted = True
    add_history(db, order, "deleted", employee, text=(reason or "").strip() or None)
    salary.recalc_order(db, order)


def restore_order(db: Session, order: Order, employee: Employee) -> None:
    """Восстановление: запчасти снова списываются со склада (если их уже нет — ошибка, ничего не меняется)."""
    if not order.is_deleted:
        raise BusinessError("Заказ не удалён")
    for position in order.positions:
        if position.store_id and position.nomenclature_id and not position.is_work:
            stock.write_off(db, position.store_id, position.nomenclature_id, position.quantity)
    order.is_deleted = False
    add_history(db, order, "restored", employee)
    salary.recalc_order(db, order)


# --- Статусы -----------------------------------------------------------------------


def _role_can(status: OrderStatus, role_id: int, action: str) -> bool:
    access = (status.role_access or {}).get(str(role_id))
    if access is None:
        return True
    return bool(access.get(action, True))


def change_status(
    db: Session, order: Order, new_status: OrderStatus, employee: Employee, comment: str | None = None
) -> None:
    old = order.status
    if old.id == new_status.id:
        return
    if not new_status.is_active:
        raise BusinessError("Статус отключён")
    preorder = order.order_type.is_phone_preorder
    if preorder != new_status.is_phone_preorder:
        raise BusinessError("Статус не относится к этому типу заказа")
    if preorder and new_status.group == StatusGroup.CLOSED:
        if order.debt != 0:
            raise BusinessError("Перед выдачей полностью оплатите заказ (или верните переплату)")
        if len(order.positions) != 1 or order.total_purchase <= 0 or order.total_price <= 0:
            raise BusinessError("Перед выдачей укажите фактическую себестоимость телефона")
    role_id = employee.role_id
    if not employee.is_owner:
        if not _role_can(old, role_id, "change"):
            raise Forbidden(f"Вашей роли нельзя менять статус «{old.name}»")
        if not _role_can(new_status, role_id, "set"):
            raise Forbidden(f"Вашей роли нельзя ставить статус «{new_status.name}»")
    if new_status.comment_mode == "required" and not (comment or "").strip():
        raise BusinessError(f"Для статуса «{new_status.name}» нужен комментарий")
    if new_status.pay_required and order.debt > 0:
        raise BusinessError(f"Заказ не оплачен: долг {order.debt} руб. Сначала примите оплату")

    effective = db.info.get("retrospective_at")
    now = effective or utcnow()
    if effective is not None:
        if effective < order.created_at or (order.finished_at is not None and effective < order.finished_at):
            raise BusinessError("Дата статуса раньше создания или готовности заказа")
        if old.group == StatusGroup.CLOSED:
            raise BusinessError("Изменение выданного заказа требует выхода из ретроспективного режима")
    was_closed = old.group == StatusGroup.CLOSED
    becomes_closed = new_status.group == StatusGroup.CLOSED

    if new_status.group == StatusGroup.FINISH and order.finished_at is None:
        order.finished_at = now
    if becomes_closed and not was_closed:
        order.closed_at = now
        order.closed_by_id = employee.id
        if order.finished_at is None:
            order.finished_at = now
        # Выданный заказ становится начислением клиенту
        money.charge_counteragent(db, order.counteragent_id, order.total_price)
    if was_closed and not becomes_closed:
        money.charge_counteragent(db, order.counteragent_id, -order.total_price)
        order.closed_at = None
        order.closed_by_id = None

    order.status_id = new_status.id
    order.status = new_status
    add_history(db, order, "status", employee, text=comment, status_id=new_status.id, from_status_id=old.id)
    salary.recalc_order(db, order)
    if effective is None:
        notifications.enqueue_status(db, order, new_status, employee.id)


# --- Оплаты ------------------------------------------------------------------------


def pay(
    db: Session, order: Order, employee: Employee, *, cash_register_id: int, amount, is_bank: bool, note: str | None = None
) -> Transaction:
    if order.is_deleted:
        raise BusinessError("Заказ удалён")
    if order.order_type.is_phone_preorder and money.to_money(amount) > order.debt:
        raise BusinessError("Сумма превышает остаток к оплате")
    tx = money.create_transaction(
        db,
        cash_register_id=cash_register_id,
        cash_item=money.get_system_item(db, CashItemType.ORDER),
        amount=amount,
        is_bank=is_bank,
        counteragent_id=order.counteragent_id,
        created_by_id=employee.id,
        order_id=order.id,
        note=note,
    )
    order.paid = order.paid + tx.amount
    add_history(db, order, "payment", employee, text=f"{tx.amount} руб, {'безнал' if is_bank else 'наличные'}", transaction_id=tx.id)
    return tx


def refund(
    db: Session, order: Order, employee: Employee, *, cash_register_id: int, amount, is_bank: bool, note: str | None = None
) -> Transaction:
    amount = money.to_money(amount)
    if amount > order.paid:
        raise BusinessError(f"Нельзя вернуть больше, чем оплачено ({order.paid} руб)")
    tx = money.create_transaction(
        db,
        cash_register_id=cash_register_id,
        cash_item=money.get_system_item(db, CashItemType.ORDER_RETURN),
        amount=amount,
        is_bank=is_bank,
        counteragent_id=order.counteragent_id,
        created_by_id=employee.id,
        order_id=order.id,
        note=note,
    )
    order.paid = order.paid - tx.amount
    add_history(db, order, "refund", employee, text=f"{tx.amount} руб", transaction_id=tx.id)
    return tx


def delete_payment(db: Session, order: Order, tx: Transaction, employee: Employee) -> None:
    if tx.order_id != order.id:
        raise BusinessError("Транзакция не из этого заказа")
    from app.services import tips

    if tips.is_tip(tx):
        money.delete_transaction(db, tx)
        tips.remove_tip_events(db, tx)
        add_history(db, order, "delete_cash", employee, text=f"чаевые {tx.amount} руб", transaction_id=tx.id)
        return
    was_income = tx.is_income
    amount = tx.amount
    money.delete_transaction(db, tx)
    order.paid = order.paid - amount if was_income else order.paid + amount
    add_history(db, order, "delete_cash", employee, text=f"{amount} руб", transaction_id=tx.id)


def change_payment_method(
    db: Session, order: Order, tx: Transaction, employee: Employee, *, is_bank: bool, cash_register_id: int | None = None
) -> Transaction:
    """Меняет способ уже пробитой оплаты/возврата: старая транзакция (и её комиссия эквайринга) удаляется,
    вместо неё создаётся новая с той же суммой, датой и примечанием. Итог «оплачено» в заказе не меняется."""
    from app.services import tips

    if tx.order_id != order.id or tx.is_deleted:
        raise BusinessError("Транзакция не из этого заказа")
    item = tx.cash_item or db.get(CashItem, tx.cash_item_id)
    if tips.is_tip(tx) or item.type not in (CashItemType.ORDER, CashItemType.ORDER_RETURN):
        raise BusinessError("Сменить способ можно только у оплаты или возврата по заказу")
    register_id = cash_register_id or tx.cash_register_id
    if register_id == tx.cash_register_id and is_bank == tx.is_bank:
        raise BusinessError("Способ оплаты уже такой")
    old_is_bank, old_register = tx.is_bank, db.get(CashRegister, tx.cash_register_id)
    amount, date, note = tx.amount, tx.date, tx.note
    money.delete_transaction(db, tx)
    new_tx = money.create_transaction(
        db,
        cash_register_id=register_id,
        cash_item=item,
        amount=amount,
        is_bank=is_bank,
        date=date,
        counteragent_id=tx.counteragent_id,
        created_by_id=employee.id,
        order_id=order.id,
        note=note,
    )
    new_register = db.get(CashRegister, register_id)
    kind = lambda b: "безнал" if b else "наличные"  # noqa: E731
    add_history(
        db, order, "change_payment", employee,
        text=f"{amount} руб: {kind(old_is_bank)} ({old_register.name}) → {kind(is_bank)} ({new_register.name})",
        transaction_id=new_tx.id,
    )
    return new_tx
