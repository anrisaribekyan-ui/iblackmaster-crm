"""Зависимости FastAPI: текущий сотрудник, проверка прав, доступ к локации.

Пример в роутере:

    @router.post("/orders", dependencies=[Depends(require("createOrderAccess"))])
    def create_order(data: OrderCreate, db: DbSession, me: CurrentEmployee): ...

    check_location(me, data.location_id)   # сотрудник работает в этой точке?
"""

from typing import Annotated
from datetime import datetime, timezone
import re

from fastapi import Depends, Header, Request
from sqlalchemy.orm import Session

from app.db import get_db
from app.errors import BusinessError, Forbidden
from app.models import Employee
from app.permissions import PERMISSIONS
from app.security import decode_access_token, token_issued_at

DbSession = Annotated[Session, Depends(get_db)]


class Unauthorized(BusinessError):
    def __init__(self):
        super().__init__("Требуется вход в систему", code="unauthorized")


def get_current_employee(db: DbSession, request: Request, authorization: Annotated[str | None, Header()] = None) -> Employee:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise Unauthorized()
    employee_id = decode_access_token(authorization.split(" ", 1)[1])
    if employee_id is None:
        raise Unauthorized()
    employee = db.get(Employee, employee_id)
    if employee is None or not employee.is_active:
        raise Unauthorized()
    if employee.password_changed_at is not None:
        # Пароль сменили — все входы, выданные до этого (на чужом телефоне, в забытой вкладке), гаснут
        issued = token_issued_at(authorization.split(" ", 1)[1])
        if issued is None or issued < int(employee.password_changed_at.timestamp()):
            raise Unauthorized()
    # Дата учёта действует только в рамках текущего авторизованного запроса.
    db.info.pop("retrospective_at", None)
    raw = request.headers.get("X-CRM-Retrospective-At")
    if raw is not None:
        if not employee.is_owner:
            raise Forbidden("Ретроспективный режим доступен только владельцу")
        path = request.url.path.rstrip("/")
        supported = (
            request.method == "POST" and (
                path in {"/api/orders", "/api/sales", "/api/transactions", "/api/transactions/move"}
                or re.fullmatch(r"/api/orders/\d+/(status|payments|refunds|tips|positions|comments)", path)
                or re.fullmatch(r"/api/sales/\d+/tips", path)
            )
            or request.method == "PUT" and re.fullmatch(r"/api/orders/\d+(/discount|/positions/\d+(/performer)?)?", path)
        )
        if not supported:
            raise BusinessError("Эта операция недоступна в ретроспективном режиме. Вернитесь к текущему времени.")
        try:
            effective = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if effective.tzinfo is None:
                raise ValueError()
            effective = effective.astimezone(timezone.utc)
        except (ValueError, OverflowError):
            raise BusinessError("Некорректная дата ретроспективного режима")
        if effective >= datetime.now(timezone.utc):
            raise BusinessError("Выберите прошедшую дату")
        from app.services.money import check_date_lock
        check_date_lock(db, effective)
        db.info["retrospective_at"] = effective
    return employee


CurrentEmployee = Annotated[Employee, Depends(get_current_employee)]


def has_permission(employee: Employee, code: str) -> bool:
    if code not in PERMISSIONS:
        raise ValueError(f"Неизвестное право: {code}")  # опечатка в коде — падаем сразу
    if employee.is_owner:
        return True
    return code in (employee.role.permissions or [])


def scope_of(employee: Employee, key: str) -> str:
    """Значение права-выбора: none | all | own | locations. Владелец — всегда all."""
    if employee.is_owner:
        return "all"
    return (employee.role.scopes or {}).get(key, "none")


def require(*codes: str):
    """Зависимость: у сотрудника должны быть ВСЕ перечисленные права."""

    def checker(employee: CurrentEmployee) -> Employee:
        for code in codes:
            if not has_permission(employee, code):
                raise Forbidden(f"Нет права: {PERMISSIONS[code]['title']}")
        return employee

    return checker


def location_ids(employee: Employee) -> set[int]:
    """Локации, где работает сотрудник. Владелец видит все (пустое множество = без ограничения)."""
    if employee.is_owner:
        return set()
    return {loc.id for loc in employee.locations}


def check_location(employee: Employee, location_id: int) -> None:
    allowed = location_ids(employee)
    if allowed and location_id not in allowed:
        raise Forbidden("Нет доступа к этой локации")
