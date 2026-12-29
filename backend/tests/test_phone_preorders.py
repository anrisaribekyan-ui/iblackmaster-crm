from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import func, select

from app.models import CashRegister, Counteragent, Employee, Location, Order, OrderStatus, OrderType, Role, StatusGroup, Transaction
from app.security import hash_password


def params(db, *, deposit=25000, cost=130000):
    location = db.scalar(select(Location).order_by(Location.id))
    register = db.scalar(select(CashRegister).where(CashRegister.location_id == location.id, CashRegister.accepts_cash.is_(True)))
    return {
        "location_id": location.id, "first_name": "Тест", "last_name": "Покупатель",
        "phone": "89160000001", "model": "Apple iPhone 17 Pro Max",
        "storage": "256 ГБ", "color": "Silver", "delivery_date": (datetime.now(timezone.utc) + timedelta(days=5)).date().isoformat(),
        "handover_date": (datetime.now(timezone.utc) + timedelta(days=7)).date().isoformat(),
        "preferred_payment": "cash", "selling_price": 155000, "reference_price": 175150, "purchase_price": cost,
        "prepayment": deposit, "cash_register_id": register.id, "note": "Приватная тестовая заметка",
    }


def terms(body):
    return {k:v for k,v in body.items() if k in {"model","storage","color","delivery_date","handover_date","preferred_payment","selling_price","reference_price","purchase_price","note"}}


def create(client, headers, body):
    response = client.post("/api/orders/phone-preorder", headers=headers, json=body)
    assert response.status_code == 200, response.text
    return response.json()["id"]


def test_preorder_full_flow(client, auth_headers, db):
    body = params(db)
    register = db.get(CashRegister, body["cash_register_id"])
    before = register.cash_balance
    oid = create(client, auth_headers, body)
    detail = client.get(f"/api/orders/{oid}", headers=auth_headers).json()
    assert detail["order_type"]["is_phone_preorder"]
    assert detail["counteragent"]["name"] == "Покупатель Тест"
    assert detail["status"]["name"] == "Забронирован"
    assert Decimal(detail["positions"][0]["price"]) == Decimal("175150")
    assert Decimal(detail["order"]["total_price"]) == Decimal("155000")
    assert Decimal(detail["order"]["paid"]) == Decimal("25000")
    assert Decimal(detail["debt"]) == Decimal("130000")
    assert register.cash_balance == before + Decimal("25000")
    assert len(detail["transactions"]) == 1
    assert detail["order"]["deadline"].startswith(body["delivery_date"])
    assert db.get(Order, oid).total_purchase == Decimal("130000")

    result = client.get("/api/orders", headers=auth_headers, params={"order_type_id": detail["order_type"]["id"]}).json()
    assert result["total"] == 1 and result["items"][0]["is_phone_preorder"]
    receipt = client.get(f"/api/orders/{oid}/print/receipt", headers=auth_headers)
    assert receipt.status_code == 200, receipt.text
    assert "175 150 ₽" in receipt.text
    assert "155 000 ₽" in receipt.text
    assert "25 000 ₽" in receipt.text
    assert "130 000 ₽" in receipt.text
    assert "Страница 2 из 2" in receipt.text
    assert "Приватная тестовая заметка" not in receipt.text
    assert "Цена едина" in receipt.text
    assert "Предпочтительный способ расчёта: наличными" in receipt.text
    assert not db.get(Order, oid).master_id

    regular = db.scalar(select(OrderStatus).where(OrderStatus.is_phone_preorder.is_(False)))
    assert client.post(f"/api/orders/{oid}/status", json={"status_id": regular.id}, headers=auth_headers).status_code == 400
    closed = db.scalar(select(OrderStatus).where(OrderStatus.is_phone_preorder.is_(True), OrderStatus.group == StatusGroup.CLOSED))
    assert client.post(f"/api/orders/{oid}/status", json={"status_id": closed.id}, headers=auth_headers).status_code == 400
    assert client.post(f"/api/orders/{oid}/payments", json={"cash_register_id": register.id, "amount": 130001}, headers=auth_headers).status_code == 400
    bank = db.scalar(select(CashRegister).where(CashRegister.accepts_bank.is_(True), (CashRegister.location_id == body["location_id"]) | CashRegister.location_id.is_(None)))
    assert bank is not None
    payment = client.post(f"/api/orders/{oid}/payments", json={"cash_register_id": bank.id, "amount": 130000, "is_bank": True}, headers=auth_headers)
    assert payment.status_code == 200, payment.text
    result = client.post(f"/api/orders/{oid}/status", json={"status_id": closed.id}, headers=auth_headers)
    assert result.status_code == 200, result.text
    assert db.get(Order, oid).closed_at is not None
    assert db.get(Order, oid).paid == Decimal("155000")
    assert db.get(Order, oid).counteragent.balance == 0
    report = client.get("/api/reports/orders", headers=auth_headers, params={
        "date_from":(datetime.now(timezone.utc)-timedelta(days=1)).isoformat(),
        "date_to":(datetime.now(timezone.utc)+timedelta(days=1)).isoformat(), "group_by":"order_type"}).json()
    assert any(r["name"] == "Телефон под заказ" and r["revenue"] == 155000 and r["cost"] == 130000 and r["profit"] == 25000 for r in report)


def test_atomic_deposit_and_invalid_values(client, auth_headers, db):
    body = params(db)
    n = db.scalar(select(func.count(Order.id)))
    clients = db.scalar(select(func.count(Counteragent.id)))
    txs = db.scalar(select(func.count(Transaction.id)))
    # A bad register, excess advance, and fake alternate payment prices never write an order/transaction.
    for patch in ({"cash_register_id": -1}, {"prepayment": 155001}, {"reference_price": 100000}, {"bank_price": 175150}):
        r = client.post("/api/orders/phone-preorder", headers=auth_headers, json={**body, **patch})
        assert r.status_code >= 400, r.text
        assert db.scalar(select(func.count(Order.id))) == n
        assert db.scalar(select(func.count(Counteragent.id))) == clients
        assert db.scalar(select(func.count(Transaction.id))) == txs


def test_update_and_cancel_and_payment_gates(client, auth_headers, db):
    body = params(db, cost=None)
    oid = create(client, auth_headers, body)
    order = db.get(Order, oid)
    assert order.total_purchase == 0
    closed = db.scalar(select(OrderStatus).where(OrderStatus.is_phone_preorder.is_(True), OrderStatus.group == StatusGroup.CLOSED))
    assert client.post(f"/api/orders/{oid}/payments", json={"cash_register_id": body["cash_register_id"], "amount": 130000}, headers=auth_headers).status_code == 200
    assert client.post(f"/api/orders/{oid}/status", json={"status_id": closed.id}, headers=auth_headers).status_code == 400
    assert client.put(f"/api/orders/{oid}/phone-preorder", json={**terms(body), "selling_price": 154000}, headers=auth_headers).status_code == 400
    response = client.put(f"/api/orders/{oid}/phone-preorder", json={**terms(body), "purchase_price": 137000, "color":"Gold"}, headers=auth_headers)
    assert response.status_code == 200, response.text
    assert db.get(Order, oid).total_purchase == Decimal("137000")
    assert "Gold" in db.get(Order, oid).positions[0].name
    assert client.delete(f"/api/orders/{oid}", headers=auth_headers).status_code == 400
    refund = client.post(f"/api/orders/{oid}/refunds", json={"cash_register_id": body["cash_register_id"], "amount": 155000}, headers=auth_headers)
    assert refund.status_code == 200, refund.text
    assert client.delete(f"/api/orders/{oid}", headers=auth_headers).status_code == 200
    assert db.get(Order, oid).is_deleted


def test_phone_preorder_permissions_and_repair_isolation(client, auth_headers, db):
    body = params(db)
    location = db.get(Location, body["location_id"])
    role = Role(name="Тестовая роль", permissions=["createOrderAccess"], scopes={"orders":"own"})
    employee = Employee(name="Тест", short_name="Тест", email="preorder-test@example.invalid",
                        password_hash=hash_password("testpass123", rounds=4), role=role, locations=[location])
    db.add(employee); db.commit()
    login = client.post("/api/auth/login", json={"email": employee.email, "password":"testpass123"}).json()
    headers = {"Authorization": f"Bearer {login['access_token']}"}
    assert client.post("/api/orders/phone-preorder", headers=headers, json=body).status_code == 403
    no_cost = {**body,"purchase_price":None,"reference_price":None}
    assert client.post("/api/orders/phone-preorder", headers=headers, json=no_cost).status_code == 403
    oid = create(client, headers, {**no_cost,"prepayment":0})
    assert client.get(f"/api/orders/{oid}", headers=headers).status_code == 200
    another = create(client, auth_headers, body)
    assert client.get(f"/api/orders/{another}/print/receipt", headers=headers).status_code == 403
    phone_type = db.scalar(select(OrderType).where(OrderType.is_phone_preorder.is_(True)))
    assert client.post("/api/orders", headers=auth_headers, json={"location_id":location.id,"order_type_id":phone_type.id,"counteragent":{"name":"Нет"}}).status_code == 400
    regular_type = db.scalar(select(OrderType).where(OrderType.is_phone_preorder.is_(False)))
    assert client.put(f"/api/orders/{oid}", headers=auth_headers, json={"order_type_id":regular_type.id}).status_code == 400
