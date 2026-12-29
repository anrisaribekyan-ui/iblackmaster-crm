import secrets
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates
from sqlalchemy import func, or_, select

from app.api.deps import CurrentEmployee, DbSession, check_location, has_permission, location_ids, require, scope_of
from app.db import Rubles, utcnow
from app.errors import BusinessError, Forbidden, NotFound
from app.models import (
    CashRegister,
    Company,
    Counteragent,
    Employee,
    FormField,
    HISTORY_TYPES,
    Nomenclature,
    NomenclaturePrice,
    Order,
    OrderHistory,
    OrderPosition,
    OrderStatus,
    OrderType,
    PriceType,
    Location,
    Notification,
    Store,
    StatusGroup,
    Transaction,
)
from app.services import orders as order_service
from app.services import notifications as notification_service
from app.services import salary as salary_service
from app.utils.phone import normalize_phone

router = APIRouter(prefix="/orders", tags=["Заказы"])
templates = Jinja2Templates(directory=Path(__file__).resolve().parents[1] / "templates")


class CounteragentRefIn(BaseModel):
    id: int | None = None
    type_id: int | None = None
    name: str | None = None
    phones: str | None = None
    email: str | None = None
    address: str | None = None
    how_know_id: int | None = None
    is_buyer: bool = True


class OrderCreate(BaseModel):
    location_id: int
    order_type_id: int
    counteragent: CounteragentRefIn
    device_type: str | None = None
    brand: str | None = None
    model: str | None = None
    serial: str | None = None
    problems: list[str] = Field(default_factory=list)
    complete_set: list[str] = Field(default_factory=list)
    appearance: list[str] = Field(default_factory=list)
    color: str | None = None
    device_password: str | None = None
    note: str | None = None
    approximate_price: str | None = None
    has_prepayment: bool = False
    deadline: str | None = None
    is_urgent: bool = False
    how_know_id: int | None = None
    verdict: str | None = None
    custom_fields: dict = Field(default_factory=dict)
    master_id: int | None = None
    manager_id: int | None = None
    check_in: dict[str, str] = Field(default_factory=dict)  # чек-лист при приёме: пункт → ok | fail | na
    quick_order_id: int | None = None  # быстрый заказ: добавить его работы


class OrderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    order_type_id: int | None = None
    counteragent_id: int | None = None
    device_type: str | None = None
    brand: str | None = None
    model: str | None = None
    serial: str | None = None
    problems: list[str] | None = None
    complete_set: list[str] | None = None
    appearance: list[str] | None = None
    color: str | None = None
    device_password: str | None = None
    note: str | None = None
    approximate_price: str | None = None
    has_prepayment: bool | None = None
    deadline: str | None = None
    is_urgent: bool | None = None
    how_know_id: int | None = None
    verdict: str | None = None
    custom_fields: dict | None = None
    master_id: int | None = None
    manager_id: int | None = None
    location_id: int | None = None  # передать заказ в другую локацию


class OrderPositionCreate(BaseModel):
    nomenclature_id: int | None = None
    name: str | None = None
    is_work: bool | None = None
    quantity: Decimal = Decimal("1")
    price: Decimal | None = None
    performer_id: int | None = None
    store_id: int | None = None
    guarantee_days: int | None = Field(default=None, ge=0, le=3650)
    purchase_price: Decimal | None = None


class OrderPositionPrice(BaseModel):
    price: Decimal | None = None
    sold_price: Decimal | None = None
    purchase_price: Decimal | None = None
    guarantee_days: int | None = Field(default=None, ge=0, le=3650)
    salary_percent: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("100"))
    reset_salary_percent: bool = False


class PerformerIn(BaseModel):
    performer_id: int
    apply_to_all: bool = False  # поставить этого исполнителя на все позиции заказа


class OrderDeleteIn(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


class OrderDiscount(BaseModel):
    discount_percent: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("100"))
    discount_sum: Rubles | None = Field(default=None, ge=Decimal("0"))

    @model_validator(mode="after")
    def one_discount_value(self):
        if (self.discount_percent is None) == (self.discount_sum is None):
            raise ValueError("Укажите discount_percent или discount_sum")
        return self


class OrderStatusChange(BaseModel):
    status_id: int
    comment: str | None = None


class OrderComment(BaseModel):
    text: str = Field(min_length=1)


class OrderPayment(BaseModel):
    cash_register_id: int
    amount: Decimal = Field(gt=Decimal("0"))
    is_bank: bool = False
    note: str | None = None
    is_prepayment: bool = False  # оплата до выдачи: в заказе ставится отметка «Предоплата»


class OrderCreateOut(BaseModel):
    id: int
    number: str


class OrderDetailCounteragent(BaseModel):
    id: int
    name: str
    phones: str | None
    balance: Decimal


class OrderDetailStatus(BaseModel):
    id: int
    group: str
    name: str
    color: str
    sms: str | None = None  # состояние SMS по текущему статусу (см. status_sms)


class OrderDetailType(BaseModel):
    id: int
    name: str
    is_phone_preorder: bool = False


class OrderDetailEmployee(BaseModel):
    id: int
    short_name: str


class OrderDetailOut(BaseModel):
    order: dict
    status: OrderDetailStatus
    order_type: OrderDetailType
    counteragent: OrderDetailCounteragent
    master: OrderDetailEmployee | None
    manager: OrderDetailEmployee | None
    positions: list[dict]
    history: list[dict]
    transactions: list[dict]
    debt: Decimal


class OrderListOut(BaseModel):
    items: list[dict]
    total: int
    counts: dict[str, int]


def normalized_phones(raw: str | None) -> str | None:
    if not raw:
        return None
    values = []
    for phone in raw.split(","):
        digits = normalize_phone(phone)
        if digits and digits not in values:
            values.append(digits)
    return ",".join(values) or None


def get_order_type(db: DbSession, order_type_id: int) -> OrderType:
    order_type = db.get(OrderType, order_type_id)
    if order_type is None or not order_type.is_active:
        raise NotFound("Тип заказа")
    return order_type


def get_employee(db: DbSession, employee_id: int | None, label: str) -> Employee | None:
    if employee_id is None:
        return None
    employee = db.get(Employee, employee_id)
    if employee is None or not employee.is_active:
        raise NotFound(label)
    return employee


def resolve_counteragent(db: DbSession, ref: CounteragentRefIn) -> Counteragent:
    if ref.id is not None:
        counteragent = db.get(Counteragent, ref.id)
        if counteragent is None or counteragent.is_deleted:
            raise NotFound("Контрагент")
        return counteragent
    if not (ref.name or "").strip():
        raise BusinessError("Заполните поле «Имя»")
    counteragent = Counteragent(
        type_id=ref.type_id,
        name=ref.name.strip(),
        phones=normalized_phones(ref.phones),
        email=ref.email,
        address=ref.address,
        how_know_id=ref.how_know_id,
        is_buyer=ref.is_buyer,
    )
    db.add(counteragent)
    db.flush()
    return counteragent


def required_value(field: FormField, data: OrderCreate, counteragent: Counteragent):
    if field.key in data.custom_fields:
        return data.custom_fields[field.key]
    aliases = {
        "name": counteragent.name,
        "phones": counteragent.phones,
        "howKnow": data.how_know_id or counteragent.how_know_id,
        "deviceType": data.device_type,
        "brand": data.brand,
        "model": data.model,
        "sn": data.serial,
        "problem": data.problems,
        "completeSet": data.complete_set,
        "appearance": data.appearance,
        "color": data.color,
        "password": data.device_password,
        "orderNode": data.note,
        "approximatePrice": data.approximate_price,
        "prepayment": data.has_prepayment,
        "deadline": data.deadline,
        "isUrgent": data.is_urgent,
        "master": data.master_id,
        "manager": data.manager_id,
    }
    return aliases.get(field.key)


def validate_required_fields(db: DbSession, order_type_id: int, data: OrderCreate, counteragent: Counteragent) -> None:
    fields = db.scalars(
        select(FormField).where(
            FormField.order_type_id == order_type_id,
            FormField.is_visible.is_(True),
            FormField.is_required.is_(True),
        )
    ).all()
    for field in fields:
        value = required_value(field, data, counteragent)
        if value is None or value == "" or value == []:
            raise BusinessError(f"Заполните поле «{field.label}»")


def assert_order_access(order: Order, employee: CurrentEmployee) -> None:
    check_location(employee, order.location_id)
    scope = scope_of(employee, "orders")
    if scope == "none":
        raise Forbidden("Нет доступа к заказам")
    if scope == "own" and employee.id not in {order.master_id, order.manager_id, order.created_by_id}:
        raise Forbidden("Нет доступа к этому заказу")


def get_order_for_employee(db: DbSession, order_id: int, employee: CurrentEmployee, include_deleted: bool = False):
    order = db.get(Order, order_id)
    if order is None or (order.is_deleted and not include_deleted):
        raise NotFound("Заказ")
    assert_order_access(order, employee)
    return order



# SMS по текущему статусу: «✓» — ушло на шлюз, «✓✓» — оператор подтвердил доставку.
SMS_MARK_STATES = {"queued", "sending", "sent", "delivered", "failed"}


def status_sms(db: DbSession, order_ids: list[int]) -> dict[int, str]:
    """Состояние SMS, отправленного при переходе заказа в его ТЕКУЩИЙ статус.
    Берём последнее SMS «по статусу», созданное не раньше последней смены статуса:
    старое «готов» не должно светиться галочками, если заказ вернули в работу."""
    if not order_ids:
        return {}
    changed = dict(
        db.execute(
            select(OrderHistory.order_id, func.max(OrderHistory.created_at))
            .where(OrderHistory.order_id.in_(order_ids), OrderHistory.type == "status")
            .group_by(OrderHistory.order_id)
        ).all()
    )
    result: dict[int, str] = {}
    rows = db.execute(
        select(Notification.order_id, Notification.state, Notification.created_at)
        .where(Notification.order_id.in_(order_ids), Notification.kind == "status")
        .order_by(Notification.id)
    ).all()
    for order_id, state, created_at in rows:
        since = changed.get(order_id)
        if since is not None and created_at < since:
            continue
        if state in SMS_MARK_STATES:
            result[order_id] = state
        else:
            result.pop(order_id, None)
    return result


def serialize_history(db: DbSession, history: list[OrderHistory], me: Employee | None = None) -> list[dict]:
    """История для карточки и для /history: заголовок события, статус с цветом, имя сотрудника."""
    employee_ids = {item.employee_id for item in history if item.employee_id is not None}
    employees = db.scalars(select(Employee).where(Employee.id.in_(employee_ids))).all() if employee_ids else []
    employee_names = {employee.id: employee.short_name for employee in employees}
    hide_cost = me is not None and not has_permission(me, "purchasePriceAccess")
    result = []
    for item in history:
        text = item.text
        data = item.data
        if item.type in ("change_work", "change_product") and isinstance(data, dict) and data.get("changes"):
            if hide_cost:
                text = order_service.describe_position_changes(data.get("position") or "", data["changes"], hide_cost=True)
                data = {**data, "changes": [c for c in data["changes"] if c.get("field") != "purchase_price"]}
        status = db.get(OrderStatus, item.status_id) if item.status_id is not None else None
        result.append(
            {
                "id": item.id,
                "type": item.type,
                "title": HISTORY_TYPES.get(item.type, item.type),
                "text": text,
                "data": data,
                "created_at": item.created_at,
                "employee_name": employee_names.get(item.employee_id),
                "status": {"id": status.id, "name": status.name, "color": status.color} if status else None,
            }
        )
    return result

def history_value(value):
    if isinstance(value, (Decimal, date, datetime)):
        return str(value)
    return value


def model_values(item) -> dict:
    return {column.name: getattr(item, column.name) for column in item.__table__.columns}


@router.get("", response_model=OrderListOut)
def list_orders(
    db: DbSession,
    me: CurrentEmployee,
    location_id: int | None = None,
    tab: Literal["new", "inWork", "wait", "finish", "closed", "all", "open"] = "all",
    status_id: int | None = None,
    status_ids: str | None = None,
    order_type_id: int | None = None,
    master_id: int | None = None,
    manager_id: int | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    urgent: bool | None = None,
    overdue: bool | None = None,
    mine: bool = False,
    created_today: bool = False,
    q: str | None = None,
    page: int = Query(default=1, ge=1),
    deleted: bool = False,
):
    scope = scope_of(me, "orders")
    if scope == "none":
        raise Forbidden("Нет доступа к заказам")
    if deleted and not has_permission(me, "viewDeleteOrderAccess"):
        raise Forbidden("Нет права видеть удалённые заказы")

    query = select(Order, OrderStatus, Counteragent).join(OrderStatus).join(Counteragent)
    if deleted:
        query = query.where(Order.is_deleted.is_(True))
    elif not has_permission(me, "viewDeleteOrderAccess"):
        query = query.where(Order.is_deleted.is_(False))
    # Кто может видеть удалённые — видит их в общем списке перечёркнутыми (след остаётся), но в счётчиках вкладок их нет

    allowed = location_ids(me)
    if allowed:
        query = query.where(Order.location_id.in_(allowed))
    if location_id is not None:
        check_location(me, location_id)
        query = query.where(Order.location_id == location_id)
    if scope == "own" or mine:
        query = query.where(
            or_(Order.master_id == me.id, Order.manager_id == me.id, Order.created_by_id == me.id)
        )
    if status_id is not None:
        query = query.where(Order.status_id == status_id)
    if order_type_id is not None:
        query = query.where(Order.order_type_id == order_type_id)
    if master_id is not None:
        query = query.where(Order.master_id == master_id)
    if manager_id is not None:
        query = query.where(Order.manager_id == manager_id)
    if created_today:
        moscow = timezone(timedelta(hours=3))
        today = datetime.now(moscow).date()
        start = datetime.combine(today, time.min, tzinfo=moscow).astimezone(timezone.utc)
        query = query.where(Order.created_at >= start, Order.created_at < start + timedelta(days=1))
    if date_from is not None:
        query = query.where(Order.created_at >= datetime.combine(date_from, time.min, tzinfo=timezone.utc))
    if date_to is not None:
        query = query.where(Order.created_at < datetime.combine(date_to, time.max, tzinfo=timezone.utc))
    if urgent is not None:
        query = query.where(Order.is_urgent.is_(urgent))
    if overdue is True:
        query = query.where(
            Order.deadline.is_not(None),
            Order.deadline < datetime.now(timezone.utc),
            OrderStatus.group != StatusGroup.CLOSED,
            or_(OrderStatus.is_phone_preorder.is_(False), OrderStatus.group != StatusGroup.FINISH),
        )
    elif overdue is False:
        query = query.where(
            or_(Order.deadline.is_(None), Order.deadline >= datetime.now(timezone.utc), OrderStatus.group == StatusGroup.CLOSED,
                (OrderStatus.is_phone_preorder.is_(True) & (OrderStatus.group == StatusGroup.FINISH)))
        )

    # Поиск, счётчики вкладок и страницы считает база: раньше сюда целиком грузились все заказы (13 тыс.) — 1,5 с на запрос
    if q and q.strip():
        term = q.strip()
        normalized = normalize_phone(q)
        raw_digits = "".join(char for char in q if char.isdecimal())
        def word_match(word: str):
            # Короткое число («15» из «iphone 15 pro») — это модель, а не номер заказа: иначе находит A15994, A15991…
            short_number = word.isdecimal() and len(word) <= 3
            checks = [
                *([] if short_number else [Order.number.icontains(word, autoescape=True), Order.serial.icontains(word, autoescape=True)]),
                Order.model.icontains(word, autoescape=True),
                Order.brand.icontains(word, autoescape=True),
                Counteragent.name.icontains(word, autoescape=True),
            ]
            digits = "".join(char for char in word if char.isdecimal())
            phone = normalize_phone(word)
            if phone:
                checks.append(Counteragent.phones.contains(phone, autoescape=True))
            elif len(digits) >= 3:
                checks.append(Counteragent.phones.contains(digits, autoescape=True))
            return or_(*checks)

        # Несколько слов («samsung a54», «иванов 916») — каждое слово должно найтись в номере, модели, марке, клиенте или телефоне
        words = term.split()
        if len(words) > 1 and not normalize_phone(q):
            query = query.where(*[word_match(word) for word in words])
        else:
            query = query.where(word_match(term))

    counts = {group.value: 0 for group in StatusGroup}
    count_query = query.where(Order.is_deleted.is_(False)).with_only_columns(OrderStatus.group, func.count(Order.id)).group_by(OrderStatus.group)
    for group, amount in db.execute(count_query):
        counts[StatusGroup(group).value] = amount

    if tab == "open":
        query = query.where(OrderStatus.group != StatusGroup.CLOSED)
    elif tab != "all":
        query = query.where(OrderStatus.group == StatusGroup(tab))
    if status_ids:
        ids = [int(i) for i in status_ids.split(",") if i.strip().isdigit()]
        if ids:
            query = query.where(Order.status_id.in_(ids))
    total = db.scalar(query.with_only_columns(func.count(Order.id)).order_by(None)) or 0
    rows = db.execute(query.order_by(Order.created_at.desc(), Order.id.desc()).offset((page - 1) * 50).limit(50)).all()
    employee_ids = {employee_id for order, _, _ in rows for employee_id in (order.master_id, order.manager_id) if employee_id}
    employees = dict(db.execute(select(Employee.id, Employee.short_name).where(Employee.id.in_(employee_ids))).all()) if employee_ids else {}
    sms = status_sms(db, [order.id for order, _, _ in rows])

    retrospective_created = {}
    if rows:
        for order_id, actual, data in db.execute(select(OrderHistory.order_id, OrderHistory.created_at, OrderHistory.data).where(OrderHistory.order_id.in_([order.id for order, _, _ in rows]), OrderHistory.type == "created")):
            if (data or {}).get("retrospective_at"):
                retrospective_created[order_id] = actual
    items = []
    for order, status, counteragent in rows:
        items.append(
            {
                "id": order.id,
                "number": order.number,
                "status": {"id": status.id, "group": status.group, "name": status.name, "color": status.color, "sms": sms.get(order.id)},
                "deadline": order.deadline,
                "manager": employees.get(order.manager_id),
                "master": employees.get(order.master_id),
                "created_at": order.created_at,
                "closed_at": order.closed_at,
                "retrospective_entered_at": retrospective_created.get(order.id),
                "order_type_id": order.order_type_id,
                "is_phone_preorder": status.is_phone_preorder,
                "device_type": order.device_type,
                "brand": order.brand,
                "model": order.model,
                "serial": order.serial,
                "problems": order.problems,
                "counteragent": {"id": counteragent.id, "name": counteragent.name, "phones": counteragent.phones},
                "total_price": order.total_price,
                "paid": order.paid,
                "approximate_price": order.approximate_price,
                "device_password": order.device_password,
                "is_urgent": order.is_urgent,
                "is_deleted": order.is_deleted,
            }
        )
    return OrderListOut(items=items, total=total, counts=counts)


@router.post("", response_model=OrderCreateOut, dependencies=[Depends(require("createOrderAccess"))])
def create_order(data: OrderCreate, db: DbSession, me: CurrentEmployee):
    check_location(me, data.location_id)
    order_type = get_order_type(db, data.order_type_id)
    if order_type.is_phone_preorder:
        raise BusinessError("Для заказа телефона используйте отдельную форму")
    counteragent = resolve_counteragent(db, data.counteragent)
    validate_required_fields(db, order_type.id, data, counteragent)
    master = get_employee(db, data.master_id, "Мастер")
    manager = get_employee(db, data.manager_id, "Менеджер")

    form_fields = db.scalars(select(FormField).where(FormField.order_type_id == order_type.id)).all()
    master_id = master.id if master else None
    manager_id = manager.id if manager else None
    for field in form_fields:
        if isinstance(field.default_value, dict) and field.default_value.get("current_user"):
            if field.key == "master" and master_id is None:
                master_id = me.id
            if field.key == "manager" and manager_id is None:
                manager_id = me.id

    first_status = db.scalars(
        select(OrderStatus)
        .where(OrderStatus.group == StatusGroup.NEW, OrderStatus.is_active.is_(True), OrderStatus.is_phone_preorder.is_(False))
        .order_by(OrderStatus.sort, OrderStatus.id)
    ).first()
    if first_status is None:
        raise BusinessError("Не настроен начальный статус заказа")

    order = Order(
        **data.model_dump(exclude={"counteragent", "master_id", "manager_id", "quick_order_id"}),
        number=order_service.next_order_number(db),
        status_id=first_status.id,
        counteragent_id=counteragent.id,
        master_id=master_id,
        manager_id=manager_id,
        created_by_id=me.id,
        created_at=db.info.get("retrospective_at") or utcnow(),
    )
    db.add(order)
    db.flush()
    order_service.add_history(db, order, "created", me, status_id=first_status.id)
    if data.quick_order_id:
        from app.api.quick_orders import apply_to_order

        apply_to_order(db, order, data.quick_order_id, me)
    notification_service.ensure_tracking_code(db, order)
    if db.info.get("retrospective_at") is None:
        notification_service.enqueue_status(db, order, first_status, me.id)  # SMS «Заказ принят», если включено
    db.commit()
    return OrderCreateOut(id=order.id, number=order.number)


class PhonePreorderTerms(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    model: str = Field(min_length=1, max_length=160)
    storage: str = Field(default="", max_length=30)
    color: str = Field(default="", max_length=50)
    delivery_date: date
    handover_date: date
    preferred_payment: Literal["cash", "bank", "mixed", "unspecified"] = "unspecified"
    selling_price: Rubles = Field(gt=0, le=Decimal("10000000"))
    reference_price: Rubles | None = Field(default=None, gt=0, le=Decimal("10000000"))
    purchase_price: Rubles | None = Field(default=None, gt=0, le=Decimal("10000000"))
    note: str = Field(default="", max_length=1000)

    @model_validator(mode="after")
    def valid_prices(self):
        if self.handover_date < self.delivery_date:
            raise ValueError("Срок передачи не может быть раньше даты поступления")
        if self.selling_price <= 0 or (
            self.reference_price is not None and self.reference_price < self.selling_price
        ):
            raise ValueError("Обычная цена не может быть ниже согласованной")
        return self


class PhonePreorderCreate(PhonePreorderTerms):
    location_id: int
    first_name: str = Field(default="", max_length=100)
    last_name: str = Field(default="", max_length=100)
    phone: str = Field(min_length=5, max_length=50)
    counteragent_id: int | None = None
    prepayment: Rubles = Field(default=Decimal("0"), ge=0)
    cash_register_id: int | None = None
    is_bank: bool = False

    @model_validator(mode="after")
    def valid_customer_and_deposit(self):
        if self.prepayment < 0 or self.prepayment > self.selling_price:
            raise ValueError("Предоплата не может превышать цену")
        if self.prepayment > 0 and self.cash_register_id is None:
            raise ValueError("Выберите кассу для предоплаты")
        if self.counteragent_id is None and (not self.first_name or not self.last_name):
            raise ValueError("Укажите имя и фамилию клиента")
        return self


def phone_order_deadline(day: date) -> datetime:
    # Ориентировочная дата поставки заканчивается в 23:59 по Москве.
    return datetime.combine(day, time.max, tzinfo=timezone(timedelta(hours=3))).astimezone(timezone.utc)


def phone_item_name(data: PhonePreorderTerms) -> str:
    return " · ".join(v for v in (data.model, data.storage, data.color) if v)


def check_phone_preorder_prices(data: PhonePreorderTerms, me: Employee, existing_price=None, existing_reference=None):
    if data.purchase_price is not None and not has_permission(me, "orderPurchasePriceAccess"):
        raise Forbidden("Нет права менять себестоимость")
    reference = data.reference_price or data.selling_price
    if reference > data.selling_price and (
        existing_price != data.selling_price or existing_reference != reference
    ) and not has_permission(me, "discountSaleAccess"):
        raise Forbidden("Нет права устанавливать скидку")


def lock_phone_order(db: DbSession, order: Order) -> Order:
    # Сериализуем изменение суммы, оплаты и выдачи одной заявки.
    locked = db.scalar(select(Order).where(Order.id == order.id).with_for_update().execution_options(populate_existing=True))
    if locked is None or locked.is_deleted:
        raise NotFound("Заказ")
    return locked


@router.post("/phone-preorder", response_model=OrderCreateOut, dependencies=[Depends(require("createOrderAccess"))])
def create_phone_preorder(data: PhonePreorderCreate, db: DbSession, me: CurrentEmployee):
    check_location(me, data.location_id)
    if scope_of(me, "orders") == "none":
        raise Forbidden("Нет доступа к заказам")
    location = db.get(Location, data.location_id)
    if location is None or not location.is_active:
        raise NotFound("Локация")
    if data.delivery_date < datetime.now(timezone(timedelta(hours=3))).date():
        raise BusinessError("Дата поставки не может быть в прошлом")
    check_phone_preorder_prices(data, me)
    phone = normalize_phone(data.phone)
    if not phone or not 10 <= len(phone) <= 15:
        raise BusinessError("Укажите действительный телефон клиента")
    if data.counteragent_id is not None:
        # Используем выбранного клиента только если он действительно доступен и номер совпадает.
        from app.api.counteragents import visible_query, phones_match
        query = visible_query(me)
        counteragent = db.scalar(query.where(Counteragent.id == data.counteragent_id)) if query is not None else None
        if counteragent is None or not phones_match(counteragent, phone):
            raise BusinessError("Выбранный клиент недоступен или номер не совпадает")
    else:
        counteragent = resolve_counteragent(db, CounteragentRefIn(
            name=f"{data.last_name} {data.first_name}", phones=phone,
        ))
    order_type = db.scalar(select(OrderType).where(OrderType.is_phone_preorder.is_(True), OrderType.is_active.is_(True)))
    first_status = db.scalar(select(OrderStatus).where(
        OrderStatus.is_phone_preorder.is_(True), OrderStatus.group == StatusGroup.NEW,
        OrderStatus.is_active.is_(True),
    ))
    if order_type is None or first_status is None:
        raise BusinessError("Тип заказа телефона не настроен")
    register = None
    if data.prepayment > 0:
        if not has_permission(me, "operationCashRegisterAccess"):
            raise Forbidden("Нет права принимать предоплату")
        register = get_order_cash_register(db, me, data.cash_register_id)
        if register.location_id not in (None, data.location_id):
            raise BusinessError("Касса другой локации")
        if (data.is_bank and not register.accepts_bank) or (not data.is_bank and not register.accepts_cash):
            raise BusinessError("Касса не принимает выбранный способ оплаты")
    order = Order(
        number=order_service.next_order_number(db), location_id=data.location_id,
        order_type=order_type, status=first_status, counteragent=counteragent,
        device_type="Смартфон", model=data.model, color=data.color or None,
        note=data.note or None, deadline=phone_order_deadline(data.delivery_date),
        created_by_id=me.id, manager_id=me.id,
        custom_fields={"storage": data.storage, "handover_date": data.handover_date.isoformat(), "preferred_payment": data.preferred_payment, "initial_prepayment": str(data.prepayment)},
    )
    db.add(order)
    db.flush()
    # Одна товарная позиция, без списания со склада: устройство ещё заказывается.
    position = OrderPosition(
        order_id=order.id, name=phone_item_name(data), is_work=False,
        quantity=Decimal("1"), price=data.reference_price or data.selling_price,
        sold_price=data.selling_price, purchase_price=data.purchase_price or Decimal("0"),
        guarantee_days=0,
    )
    order.positions.append(position)
    db.flush()
    order_service.recalc_totals(order)
    order_service.add_history(db, order, "created", me, status_id=first_status.id)
    order_service.add_history(db, order, "add_product", me, text=f"Телефон под заказ: {position.name}", position_id=position.id)
    if register is not None:
        order_service.pay(db, order, me, cash_register_id=register.id, amount=data.prepayment,
                          is_bank=data.is_bank, note="Первоначальная предоплата за телефон")
        order.has_prepayment = True
    salary_service.recalc_order(db, order)
    db.commit()
    return OrderCreateOut(id=order.id, number=order.number)


@router.put("/{order_id}/phone-preorder", dependencies=[Depends(require("changeOrderInfoAccess"))])
def update_phone_preorder(order_id: int, data: PhonePreorderTerms, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if not order.order_type.is_phone_preorder:
        raise BusinessError("Это не заказ телефона")
    order = lock_phone_order(db, order)
    order_service.ensure_editable(order)
    if len(order.positions) != 1:
        raise BusinessError("Нарушена структура заказа телефона")
    position = order.positions[0]
    reference = data.reference_price or data.selling_price
    check_phone_preorder_prices(data, me, position.sold_price, position.price)
    if data.selling_price < order.paid:
        raise BusinessError("Цена ниже полученной оплаты. Сначала оформите возврат разницы")
    if (reference != position.price or data.selling_price != position.sold_price or data.purchase_price is not None or
            phone_item_name(data) != position.name) and not has_permission(me, "changeOrderPositionAccess"):
        raise Forbidden("Нет права менять позицию заказа")
    previous = {"model": order.model, "color": order.color, "storage": (order.custom_fields or {}).get("storage"),
                "deadline": order.deadline, "handover_date": (order.custom_fields or {}).get("handover_date"), "preferred_payment": (order.custom_fields or {}).get("preferred_payment"), "note": order.note}
    order.model = data.model
    order.color = data.color or None
    order.custom_fields = {**(order.custom_fields or {}), "storage": data.storage, "handover_date": data.handover_date.isoformat(), "preferred_payment": data.preferred_payment}
    order.deadline = phone_order_deadline(data.delivery_date)
    order.note = data.note or None
    position.name = phone_item_name(data)
    order_service.update_position_price(
        db, order, position, me, price=reference, sold_price=data.selling_price,
        purchase_price=data.purchase_price,
    )
    current = {"model": order.model, "color": order.color, "storage": data.storage, "deadline": order.deadline, "handover_date": (order.custom_fields or {}).get("handover_date"), "preferred_payment": (order.custom_fields or {}).get("preferred_payment"), "note": order.note}
    changes = {key: [history_value(value), history_value(current[key])] for key, value in previous.items() if value != current[key]}
    if changes:
        order_service.add_history(db, order, "info_changed", me, **changes)
    salary_service.recalc_order(db, order)
    db.commit()
    return {"ok": True}


@router.get("/{order_id}", response_model=OrderDetailOut)
def get_order(order_id: int, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me, include_deleted=has_permission(me, "viewDeleteOrderAccess"))

    status = db.get(OrderStatus, order.status_id)
    order_type = db.get(OrderType, order.order_type_id)
    counteragent = db.get(Counteragent, order.counteragent_id)
    master = db.get(Employee, order.master_id) if order.master_id else None
    manager = db.get(Employee, order.manager_id) if order.manager_id else None
    can_view_purchase = has_permission(me, "purchasePriceAccess")
    can_view_margin = has_permission(me, "marginPriceAccess")

    positions = db.scalars(select(OrderPosition).where(OrderPosition.order_id == order.id).order_by(OrderPosition.id)).all()
    position_values = []
    for position in positions:
        values = model_values(position)
        values["total"] = position.total
        values["purchase_price"] = position.purchase_price if can_view_purchase else None
        values["margin"] = position.margin if can_view_margin else None
        performer = db.get(Employee, position.performer_id) if position.performer_id else None
        values["performer_name"] = performer.short_name if performer else None
        if not has_permission(me, "changeSalaryAccess"):
            values["salary_percent"] = None
        position_values.append(values)

    history = db.scalars(
        select(OrderHistory).where(OrderHistory.order_id == order.id).order_by(OrderHistory.created_at.desc(), OrderHistory.id.desc())
    ).all()
    history_values = serialize_history(db, history, me)
    transactions = db.scalars(
        select(Transaction)
        .where(Transaction.order_id == order.id, Transaction.is_deleted.is_(False))
        .order_by(Transaction.date.desc(), Transaction.id.desc())
    ).all()

    order_data = model_values(order)
    if order_type.is_phone_preorder and not can_view_purchase:
        order_data["total_purchase"] = None
    return OrderDetailOut(
        order=order_data,
        status={
            "id": status.id, "group": status.group, "name": status.name, "color": status.color,
            "sms": status_sms(db, [order.id]).get(order.id),
        },
        order_type={"id": order_type.id, "name": order_type.name, "is_phone_preorder": order_type.is_phone_preorder},
        counteragent={"id": counteragent.id, "name": counteragent.name, "phones": counteragent.phones, "balance": counteragent.balance},
        master={"id": master.id, "short_name": master.short_name} if master else None,
        manager={"id": manager.id, "short_name": manager.short_name} if manager else None,
        positions=position_values,
        history=history_values,
        transactions=[
            {
                **model_values(transaction),
                "cash_item_name": transaction.cash_item.name,
                "cash_item_type": transaction.cash_item.type,
                "cash_register_name": transaction.cash_register.name,
                "balance_after": transaction.balance_after,
                "author": (db.get(Employee, transaction.created_by_id).short_name if transaction.created_by_id else None),
            }
            for transaction in transactions
        ],
        debt=order.debt,
    )


@router.get("/{order_id}/print/receipt", response_class=HTMLResponse)
def print_order_receipt(order_id: int, request: Request, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    company = db.scalars(select(Company).order_by(Company.id)).first()
    if company is None:
        raise NotFound("Компания")
    location = db.get(Location, order.location_id)
    if location is None:
        raise NotFound("Локация")
    counteragent = db.get(Counteragent, order.counteragent_id)
    master = db.get(Employee, order.master_id) if order.master_id else None

    return templates.TemplateResponse(
        request=request,
        name="phone_preorder.html" if order.order_type.is_phone_preorder else "receipt.html",
        context={
            "company": company,
            "location": location,
            "order": order,
            "counteragent": counteragent,
            "master": master,
            "manager": db.get(Employee, order.manager_id) if order.manager_id else None,
            "delivery_date": order.deadline.astimezone(timezone(timedelta(hours=3))).strftime("%d.%m.%Y") if order.deadline else "",
            "created_date": order.created_at.astimezone(timezone(timedelta(hours=3))).strftime("%d.%m.%Y"),
        },
    )


@router.put(
    "/{order_id}",
    dependencies=[Depends(require("changeOrderInfoAccess"))],
)
def update_order(order_id: int, data: OrderUpdate, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        raise BusinessError("Для изменения заказа телефона используйте его отдельную форму")
    values = data.model_dump(exclude_unset=True)
    changes = {}
    for field, value in values.items():
        previous = getattr(order, field)
        if previous == value:
            continue
        if field == "master_id":
            if not has_permission(me, "changeOrderMasterAccess"):
                raise Forbidden("Нет права менять мастера заказа")
            get_employee(db, value, "Мастер")
        elif field == "manager_id":
            if not has_permission(me, "changeOrderManagerAccess"):
                raise Forbidden("Нет права менять менеджера заказа")
            get_employee(db, value, "Менеджер")
        elif field == "location_id":
            if value is None or db.get(Location, value) is None:
                raise NotFound("Локация")
        elif field == "order_type_id" and value is not None:
            if get_order_type(db, value).is_phone_preorder:
                raise BusinessError("Нельзя превратить ремонт в заказ телефона")
        elif field == "counteragent_id" and value is not None:
            counteragent = db.get(Counteragent, value)
            if counteragent is None or counteragent.is_deleted:
                raise NotFound("Контрагент")
        changes[field] = [history_value(previous), history_value(value)]
        setattr(order, field, value)
    if changes:
        order_service.add_history(db, order, "info_changed", me, **changes)
        salary_service.recalc_order(db, order)  # тип заказа / менеджер влияют на зарплату
    db.commit()
    return model_values(order)


@router.delete(
    "/{order_id}",
    dependencies=[Depends(require("deleteOrderAccess"))],
)
def soft_delete_order(order_id: int, db: DbSession, me: CurrentEmployee, data: OrderDeleteIn | None = None):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        order = lock_phone_order(db, order)
    order_service.delete_order(db, order, me, data.reason if data else None)
    db.commit()
    return {"ok": True}


@router.post(
    "/{order_id}/restore",
    dependencies=[Depends(require("deleteOrderAccess"))],
)
def restore_order(order_id: int, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me, include_deleted=True)
    order_service.restore_order(db, order, me)
    db.commit()
    return {"ok": True}


def order_minimum_price(db: DbSession, nomenclature_id: int, location_id: int) -> Decimal:
    minimum_type = db.scalars(select(PriceType).where(PriceType.is_minimal.is_(True))).first()
    if minimum_type is None:
        return Decimal("0")
    prices = db.scalars(
        select(NomenclaturePrice)
        .where(
            NomenclaturePrice.nomenclature_id == nomenclature_id,
            NomenclaturePrice.price_type_id == minimum_type.id,
            or_(NomenclaturePrice.location_id.is_(None), NomenclaturePrice.location_id == location_id),
        )
        .order_by(NomenclaturePrice.location_id.is_(None))
    ).all()
    return prices[0].price if prices else Decimal("0")


def check_minimum_price(
    db: DbSession,
    me: CurrentEmployee,
    nomenclature_id: int | None,
    location_id: int,
    price: Decimal,
) -> Decimal:
    if nomenclature_id is None:
        return Decimal("0")
    minimum = order_minimum_price(db, nomenclature_id, location_id)
    if price < minimum and not has_permission(me, "minPriceAccess"):
        raise Forbidden(f"Цена ниже минимальной ({minimum})")
    return minimum


@router.post(
    "/{order_id}/positions",
    dependencies=[Depends(require("changeOrderPositionAccess"))],
)
def add_order_position(order_id: int, data: OrderPositionCreate, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    nomenclature = db.get(Nomenclature, data.nomenclature_id) if data.nomenclature_id else None
    if data.nomenclature_id and (nomenclature is None or nomenclature.is_deleted):
        raise NotFound("Номенклатура")
    is_work = nomenclature.is_work if nomenclature is not None else bool(data.is_work)
    if nomenclature is not None and not nomenclature.is_work:
        store = db.get(Store, data.store_id) if data.store_id is not None else None
        if store is None or not store.is_active:
            raise NotFound("Склад")
        if store.location_id != order.location_id:
            raise Forbidden("Склад находится в другой локации")
    if not is_work and not any(position.is_work for position in order.positions):
        if not has_permission(me, "createOrderProductAccess"):
            raise Forbidden("Сначала добавьте работу в заказ")
    if data.purchase_price is not None and not has_permission(me, "orderPurchasePriceAccess"):
        raise Forbidden("Нет права менять себестоимость")
    unit_price = data.price if data.price is not None else Decimal("0")
    minimum = check_minimum_price(db, me, data.nomenclature_id, order.location_id, unit_price)
    position = order_service.add_position(
        db,
        order,
        me,
        nomenclature_id=data.nomenclature_id,
        name=data.name,
        is_work=is_work,
        quantity=data.quantity,
        price=data.price,
        performer_id=data.performer_id,
        store_id=data.store_id,
        guarantee_days=data.guarantee_days,
        purchase_price=data.purchase_price,
    )
    position.min_price = minimum
    db.commit()
    return {
        **model_values(position),
        "total": position.total,
        "purchase_price": position.purchase_price if has_permission(me, "purchasePriceAccess") else None,
        "margin": position.margin if has_permission(me, "marginPriceAccess") else None,
    }


@router.put(
    "/{order_id}/positions/{position_id}/performer",
    dependencies=[Depends(require("changeOrderPositionAccess"))],
)
def change_position_performer(order_id: int, position_id: int, data: PerformerIn, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        raise BusinessError("Для изменения заказа телефона используйте его отдельную форму")
    position = db.get(OrderPosition, position_id)
    if position is None or position.order_id != order.id:
        raise NotFound("Позиция заказа")
    order_service.change_performer(
        db, order, me, performer_id=data.performer_id, position=None if data.apply_to_all else position
    )
    db.commit()
    return {"ok": True}


@router.put(
    "/{order_id}/positions/{position_id}",
    dependencies=[Depends(require("changeOrderPositionAccess"))],
)
def update_order_position_price(
    order_id: int,
    position_id: int,
    data: OrderPositionPrice,
    db: DbSession,
    me: CurrentEmployee,
):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        raise BusinessError("Для изменения заказа телефона используйте его отдельную форму")
    position = db.get(OrderPosition, position_id)
    if position is None or position.order_id != order.id:
        raise NotFound("Позиция заказа")
    if data.price is None and data.sold_price is None and data.purchase_price is None and data.guarantee_days is None and data.salary_percent is None and not data.reset_salary_percent:
        raise BusinessError("Укажите цену или гарантию для изменения")
    if data.purchase_price is not None and not has_permission(me, "orderPurchasePriceAccess"):
        raise Forbidden("Нет права менять себестоимость")
    if (data.salary_percent is not None or data.reset_salary_percent) and not has_permission(me, "changeSalaryAccess"):
        raise Forbidden("Нет права менять процент зарплаты")
    minimum = position.min_price
    if data.price is not None or data.sold_price is not None:
        target_price = data.sold_price if data.sold_price is not None else data.price
        minimum = check_minimum_price(db, me, position.nomenclature_id, order.location_id, target_price)
    order_service.update_position_price(
        db,
        order,
        position,
        me,
        price=data.price,
        sold_price=data.sold_price,
        purchase_price=data.purchase_price,
        guarantee_days=data.guarantee_days,
        salary_percent=data.salary_percent,
        reset_salary_percent=data.reset_salary_percent,
    )
    position.min_price = minimum
    db.commit()
    values = model_values(position)
    if not has_permission(me, "purchasePriceAccess"):
        values["purchase_price"] = None
    return values


@router.delete(
    "/{order_id}/positions/{position_id}",
    status_code=204,
    dependencies=[Depends(require("changeOrderPositionAccess"))],
)
def delete_order_position(order_id: int, position_id: int, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    position = db.get(OrderPosition, position_id)
    if position is None or position.order_id != order.id:
        raise NotFound("Позиция заказа")
    order_service.remove_position(db, order, position, me)
    db.commit()


@router.put("/{order_id}/discount", dependencies=[Depends(require("discountSaleAccess"))])
def update_order_discount(order_id: int, data: OrderDiscount, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        raise BusinessError("Измените согласованную цену в форме заказа телефона")
    order_service.ensure_editable(order)
    previous_percent = order.discount_percent
    previous_sum = order.discount_sum
    order.discount_percent = data.discount_percent or Decimal("0")
    order.discount_sum = data.discount_sum or Decimal("0")
    order_service.recalc_totals(order)
    salary_service.recalc_order(db, order)
    if previous_percent != order.discount_percent or previous_sum != order.discount_sum:
        order_service.add_history(
            db,
            order,
            "info_changed",
            me,
            discount_percent=[str(previous_percent), str(order.discount_percent)],
            discount_sum=[str(previous_sum), str(order.discount_sum)],
        )
    db.commit()
    return {
        "discount_percent": order.discount_percent,
        "discount_sum": order.discount_sum,
        "total_price": order.total_price,
    }


@router.post("/{order_id}/status")
def change_order_status(order_id: int, data: OrderStatusChange, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        order = lock_phone_order(db, order)
    status = db.get(OrderStatus, data.status_id)
    if status is None:
        raise NotFound("Статус заказа")
    order_service.change_status(db, order, status, me, data.comment)
    db.commit()
    return {"id": order.id, "status_id": order.status_id}


@router.post("/{order_id}/comments")
def add_order_comment(order_id: int, data: OrderComment, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    text = data.text.strip()
    if not text:
        raise BusinessError("Комментарий не может быть пустым")
    order_service.add_history(db, order, "comment", me, text=text)
    db.commit()
    return {"ok": True}


@router.get("/{order_id}/history")
def get_order_history(order_id: int, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    history = db.scalars(
        select(OrderHistory)
        .where(OrderHistory.order_id == order.id)
        .order_by(OrderHistory.created_at.desc(), OrderHistory.id.desc())
    ).all()
    return serialize_history(db, history, me)


def get_order_cash_register(db: DbSession, me: CurrentEmployee, register_id: int) -> CashRegister:
    register = db.get(CashRegister, register_id)
    if register is None or not register.is_active:
        raise NotFound("Касса")
    if register.location_id is not None:
        check_location(me, register.location_id)
    return register


@router.post(
    "/{order_id}/payments",
    dependencies=[Depends(require("operationCashRegisterAccess"))],
)
def pay_order(order_id: int, data: OrderPayment, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        order = lock_phone_order(db, order)
    register = get_order_cash_register(db, me, data.cash_register_id)
    if order.order_type.is_phone_preorder and register.location_id not in (None, order.location_id):
        raise BusinessError("Касса другой локации")
    if register.location_id is not None:
        check_location(me, register.location_id)
    transaction = order_service.pay(
        db,
        order,
        me,
        cash_register_id=register.id,
        amount=data.amount,
        is_bank=data.is_bank,
        note=data.note,
    )
    if data.is_prepayment:
        order.has_prepayment = True
    db.commit()
    return {"id": transaction.id, "amount": transaction.amount, "debt": order.debt}


class TipIn(BaseModel):
    cash_register_id: int
    amount: Decimal = Field(gt=Decimal("0"))
    is_bank: bool = False
    employee_id: int | None = None


@router.post(
    "/{order_id}/tips",
    dependencies=[Depends(require("operationCashRegisterAccess"))],
)
def tip_order(order_id: int, data: TipIn, db: DbSession, me: CurrentEmployee):
    from app.services import tips

    order = get_order_for_employee(db, order_id, me)
    register = get_order_cash_register(db, me, data.cash_register_id)
    tx = tips.add_tip(db, order=order, me=me, cash_register_id=register.id, amount=data.amount,
                      is_bank=data.is_bank, employee_id=data.employee_id)
    order_service.add_history(db, order, "payment", me, text=f"чаевые {tx.amount} руб", transaction_id=tx.id)
    db.commit()
    return {"id": tx.id, "amount": tx.amount}


@router.post(
    "/{order_id}/refunds",
    dependencies=[Depends(require("returnOrderProductAccess"))],
)
def refund_order(order_id: int, data: OrderPayment, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        order = lock_phone_order(db, order)
        order_service.ensure_editable(order)
    register = get_order_cash_register(db, me, data.cash_register_id)
    if order.order_type.is_phone_preorder and register.location_id not in (None, order.location_id):
        raise BusinessError("Касса другой локации")
    transaction = order_service.refund(
        db,
        order,
        me,
        cash_register_id=register.id,
        amount=data.amount,
        is_bank=data.is_bank,
        note=data.note,
    )
    db.commit()
    return {"id": transaction.id, "amount": transaction.amount, "debt": order.debt}


@router.delete(
    "/{order_id}/payments/{tx_id}",
    status_code=204,
    dependencies=[Depends(require("changeTransactionAccess"))],
)
def delete_order_payment(order_id: int, tx_id: int, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    if order.order_type.is_phone_preorder:
        order = lock_phone_order(db, order)
        order_service.ensure_editable(order)
    transaction = db.get(Transaction, tx_id)
    if transaction is None or transaction.is_deleted or transaction.order_id != order.id:
        raise NotFound("Оплата заказа")
    order_service.delete_payment(db, order, transaction, me)
    db.commit()

class ChangePaymentMethodIn(BaseModel):
    is_bank: bool
    cash_register_id: int | None = None


@router.post(
    "/{order_id}/payments/{tx_id}/change-method",
    dependencies=[Depends(require("changeTransactionAccess")), Depends(require("operationCashRegisterAccess"))],
)
def change_order_payment_method(order_id: int, tx_id: int, data: ChangePaymentMethodIn, db: DbSession, me: CurrentEmployee):
    order = get_order_for_employee(db, order_id, me)
    transaction = db.get(Transaction, tx_id)
    if transaction is None or transaction.is_deleted or transaction.order_id != order.id:
        raise NotFound("Оплата заказа")
    if data.cash_register_id:
        register = get_order_cash_register(db, me, data.cash_register_id)
        if register.location_id is not None:
            check_location(me, register.location_id)
    new_tx = order_service.change_payment_method(
        db, order, transaction, me, is_bank=data.is_bank, cash_register_id=data.cash_register_id
    )
    db.commit()
    return {"id": new_tx.id, "amount": new_tx.amount, "debt": order.debt}


# --- Перенос архива выданных заказов из LiveSklad (отчёт «Заказы»): только суммы и даты ----


class ArchiveOrderIn(BaseModel):
    number: str = Field(min_length=1, max_length=20)
    location_id: int
    created_at: datetime
    closed_at: datetime
    work_price: int = Field(ge=0)
    parts_price: int = Field(ge=0)
    work_cost: int = Field(ge=0)
    parts_cost: int = Field(ge=0)
    paid: int = Field(ge=0)
    master_id: int | None = None


@router.post("/import-archive", dependencies=[Depends(require("settingAccess"))])
def import_archive_orders(items: list[ArchiveOrderIn], db: DbSession, me: CurrentEmployee):
    """Идемпотентно добавляет закрытые заказы с клиентом «Архив LiveSklad». Касс, склада и зарплаты не трогает."""
    status = db.scalar(select(OrderStatus).where(OrderStatus.group == StatusGroup.CLOSED, OrderStatus.is_phone_preorder.is_(False)).order_by(OrderStatus.id))
    order_type = db.scalar(select(OrderType).order_by(OrderType.id))
    client = db.scalar(select(Counteragent).where(Counteragent.name == "Архив LiveSklad"))
    if client is None:
        client = Counteragent(name="Архив LiveSklad", note="Клиент для заказов, перенесённых из LiveSklad без карточки клиента")
        db.add(client)
        db.flush()
    existing = set(db.scalars(select(Order.number).where(Order.number.in_([i.number for i in items]))))
    created = 0
    for i in items:
        if i.number in existing:
            continue
        price, cost = Decimal(i.work_price + i.parts_price), Decimal(i.work_cost + i.parts_cost)
        order = Order(
            number=i.number, location_id=i.location_id, order_type_id=order_type.id, status_id=status.id, counteragent_id=client.id,
            created_at=i.created_at, closed_at=i.closed_at, finished_at=i.closed_at, last_action_at=i.closed_at,
            created_by_id=me.id, master_id=i.master_id, closed_by_id=i.master_id,
            total_price=price, total_purchase=cost, paid=Decimal(i.paid), note="Перенесено из LiveSklad (отчёт «Заказы»)",
            tracking_code=secrets.token_hex(6),
        )
        if i.work_price or i.work_cost:
            order.positions.append(OrderPosition(is_work=True, name="Работы (LiveSklad)", price=Decimal(i.work_price), sold_price=Decimal(i.work_price), purchase_price=Decimal(i.work_cost)))
        if i.parts_price or i.parts_cost:
            order.positions.append(OrderPosition(is_work=False, name="Запчасти (LiveSklad)", price=Decimal(i.parts_price), sold_price=Decimal(i.parts_price), purchase_price=Decimal(i.parts_cost)))
        db.add(order)
        created += 1
    db.commit()
    return {"created": created, "skipped": len(items) - created}


class ArchiveCostFix(BaseModel):
    number: str
    cost: int = Field(ge=0)


@router.post("/fix-archive-costs", dependencies=[Depends(require("settingAccess"))])
def fix_archive_costs(items: list[ArchiveCostFix], db: DbSession, me: CurrentEmployee):
    """Сверка с LiveSklad: выставляет итоговую себестоимость выданного заказа, меняя первую позицию (без истории и касс)."""
    fixed = 0
    for item in items:
        order = db.scalar(select(Order).where(Order.number == item.number))
        if order is None or not order.positions:
            continue
        others = sum((p.purchase_price * p.quantity for p in order.positions[1:]), Decimal("0"))
        first = order.positions[0]
        first.purchase_price = (Decimal(item.cost) - others) / (first.quantity or Decimal("1"))
        order.total_purchase = Decimal(item.cost)
        fixed += 1
    db.commit()
    return {"fixed": fixed}
