from datetime import timedelta
from decimal import Decimal

from sqlalchemy import select

from app.db import utcnow
from app.models import CashItem, CashRegister, Company, Employee, Location, Order, OrderHistory, OrderType, Sale, Store, Transaction
from app.security import create_access_token


def test_retro_order_payment_and_audit(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    register = db.scalars(select(CashRegister).where(CashRegister.location_id == location.id)).first()
    effective = (utcnow() - timedelta(days=14)).replace(microsecond=0)
    headers = {**auth_headers, "X-CRM-Retrospective-At": effective.isoformat()}
    result = client.post("/api/orders", headers=headers, json={
        "location_id": location.id, "order_type_id": order_type.id,
        "counteragent": {"name": "Клиент ретро", "phones": "79161234567"},
        "brand": "Apple", "model": "iPhone 16", "problems": ["Не включается"],
        "approximate_price": "500",
    })
    assert result.status_code == 200, result.text
    order = db.get(Order, result.json()["id"])
    assert order.created_at == effective
    event = db.scalars(select(OrderHistory).where(OrderHistory.order_id == order.id)).first()
    assert event.created_at > effective and event.employee_id == owner.id
    assert event.data["retrospective_at"] == effective.isoformat()
    result = client.post(f"/api/orders/{order.id}/payments", headers=headers, json={
        "cash_register_id": register.id, "amount": "500", "is_bank": False,
    })
    assert result.status_code == 200, result.text
    tx = db.get(Transaction, result.json()["id"])
    assert tx.date == effective and tx.created_at > effective
    assert tx.created_by_id == owner.id and "Внесено задним числом" in tx.note
    result = client.post(f"/api/orders/{order.id}/payments", headers=auth_headers, json={
        "cash_register_id": register.id, "amount": "100", "is_bank": False,
    })
    assert result.status_code == 200, result.text
    assert db.get(Transaction, result.json()["id"]).date > effective


def test_retro_sale_report_and_real_entry_time(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    store = db.scalars(select(Store).where(Store.location_id == location.id)).first()
    register = db.scalars(select(CashRegister).where(CashRegister.location_id == location.id)).first()
    effective = (utcnow() - timedelta(days=14)).replace(microsecond=0)
    headers = {**auth_headers, "X-CRM-Retrospective-At": effective.isoformat()}
    result = client.post("/api/sales", headers=headers, json={
        "location_id": location.id, "store_id": store.id,
        "positions": [{"name": "Диагностика", "is_work": True, "quantity": "1", "price": "500"}],
        "payments": [{"cash_register_id": register.id, "amount": "500", "is_bank": False}],
    })
    assert result.status_code == 200, result.text
    sale = db.get(Sale, result.json()["id"])
    assert sale.date == effective and sale.created_at > effective and sale.seller_id == owner.id
    tx = db.scalars(select(Transaction).where(Transaction.sale_id == sale.id)).first()
    assert tx.date == effective and tx.created_at > effective
    detail = client.get(f"/api/sales/{sale.id}", headers=auth_headers).json()
    assert detail["retrospective"] is True
    result = client.get("/api/reports/profit", headers=auth_headers, params={
        "date_from": (effective - timedelta(minutes=1)).isoformat(),
        "date_to": (effective + timedelta(minutes=1)).isoformat(),
        "location_id": location.id,
    })
    assert result.status_code == 200, result.text
    assert result.json()["total"]["revenue"] == 500


def test_retro_rejects_non_owner_future_and_locked_period(client, auth_headers, db):
    employee = db.scalars(select(Employee).where(Employee.is_owner.is_(False))).first()
    effective = (utcnow() - timedelta(days=14)).replace(microsecond=0)
    header = {"X-CRM-Retrospective-At": effective.isoformat()}
    other = {"Authorization": f"Bearer {create_access_token(employee.id)}", **header}
    assert client.post("/api/orders", headers=other, json={}).status_code == 403
    future = {**auth_headers, "X-CRM-Retrospective-At": (utcnow() + timedelta(days=1)).isoformat()}
    # Valid body so request validation cannot mask the date rejection.
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    body = {"location_id": location.id, "order_type_id": order_type.id, "counteragent": {"name": "Клиент"}, "brand": "Apple", "model": "iPhone 16"}
    assert client.post("/api/orders", headers=future, json=body).status_code == 400
    company = db.scalars(select(Company)).first()
    company.date_lock = utcnow().date().isoformat()
    db.commit()
    assert client.post("/api/orders", headers={**auth_headers, **header}, json=body).status_code == 400
