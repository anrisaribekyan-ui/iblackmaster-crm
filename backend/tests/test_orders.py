from datetime import datetime, time, timedelta, timezone
from decimal import Decimal

from sqlalchemy import select

from app.db import utcnow
from app.models import (
    CashRegister,
    Counteragent,
    Employee,
    Location,
    Nomenclature,
    NomenclaturePrice,
    Order,
    OrderHistory,
    OrderPosition,
    OrderStatus,
    OrderType,
    PriceType,
    Role,
    StatusGroup,
    StockBalance,
    Store,
    Transaction,
)
from app.security import hash_password
from app.services import stock


def order_payload(location_id, order_type_id, counteragent):
    return {
        "location_id": location_id,
        "order_type_id": order_type_id,
        "counteragent": counteragent,
        "brand": "Apple",
        "model": "iPhone 16",
        "serial": "SN-123",
        "approximate_price": "12000-16000",
        "problems": ["Не включается"],
        "custom_fields": {"custom_note": "Проверить"},
    }


def test_create_order_with_new_counteragent_and_read_card(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()

    response = client.post(
        "/api/orders",
        json=order_payload(location.id, order_type.id, {"name": "Новый клиент", "phones": "8 (916) 186-61-19"}),
        headers=auth_headers,
    )

    assert response.status_code == 200, response.text
    assert response.json()["number"] == "A15843"
    order_id = response.json()["id"]
    order = db.get(Order, order_id)
    assert order.counteragent.phones == "79161866119"
    history = db.scalars(select(OrderHistory).where(OrderHistory.order_id == order_id)).all()
    assert [event.type for event in history] == ["created"]

    detail = client.get(f"/api/orders/{order_id}", headers=auth_headers)
    assert detail.status_code == 200
    assert detail.json()["counteragent"]["name"] == "Новый клиент"
    assert detail.json()["status"]["group"] == "new"
    assert detail.json()["history"][0]["type"] == "created"
    assert detail.json()["debt"] == "0.00"


def test_client_wish_can_be_saved_and_updated(client, auth_headers, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    payload = order_payload(location.id, order_type.id, {"name": "Клиент с пожеланием"})
    payload["custom_fields"]["client_wish"] = "Согласовать цену до ремонта"

    created = client.post("/api/orders", json=payload, headers=auth_headers)
    assert created.status_code == 200, created.text
    order_id = created.json()["id"]
    detail = client.get(f"/api/orders/{order_id}", headers=auth_headers)
    assert detail.json()["order"]["custom_fields"] == {
        "custom_note": "Проверить",
        "client_wish": "Согласовать цену до ремонта",
    }

    updated = client.put(
        f"/api/orders/{order_id}",
        json={"custom_fields": {**detail.json()["order"]["custom_fields"], "client_wish": "Не стирать данные"}},
        headers=auth_headers,
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["custom_fields"] == {
        "custom_note": "Проверить",
        "client_wish": "Не стирать данные",
    }
    assert db.get(Order, order_id).custom_fields["client_wish"] == "Не стирать данные"


def test_print_receipt_contains_order_details_and_escapes_html(client, auth_headers, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    payload = order_payload(location.id, order_type.id, {"name": "<script>alert(1)</script>"})

    created = client.post("/api/orders", json=payload, headers=auth_headers)
    assert created.status_code == 200, created.text
    order_id = created.json()["id"]

    response = client.get(f"/api/orders/{order_id}/print/receipt", headers=auth_headers)

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/html")
    assert "Квитанция о приёме заказа" in response.text
    assert created.json()["number"] in response.text
    assert location.name in response.text
    assert location.address in response.text
    assert "SN-123" in response.text
    assert "Не включается" in response.text
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in response.text
    assert "<script>alert(1)</script>" not in response.text

    unauthorized = client.get(f"/api/orders/{order_id}/print/receipt")
    assert unauthorized.status_code == 401


def test_create_order_with_existing_counteragent(client, auth_headers, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    counteragent = Counteragent(name="Существующий клиент")
    db.add(counteragent)
    db.commit()

    response = client.post(
        "/api/orders",
        json=order_payload(location.id, order_type.id, {"id": counteragent.id}),
        headers=auth_headers,
    )

    assert response.status_code == 200, response.text
    assert db.query(Counteragent).count() == 1


def test_required_form_field_is_enforced(client, auth_headers, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()

    response = client.post(
        "/api/orders",
        json=order_payload(location.id, order_type.id, {"phones": "79161866119"}),
        headers=auth_headers,
    )

    assert response.status_code == 400
    assert response.json()["message"] == "Заполните поле «Имя»"


def test_create_order_rejects_foreign_location(client, db):
    locations = db.scalars(select(Location).order_by(Location.sort)).all()
    role = Role(name="Создание заказов", permissions=["createOrderAccess"], scopes={"orders": "all"})
    employee = Employee(
        name="Оператор",
        short_name="Оператор",
        email="operator@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[locations[0]],
    )
    db.add(employee)
    db.commit()
    login = client.post("/api/auth/login", json={"email": employee.email, "password": "password123"})
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()

    response = client.post(
        "/api/orders",
        json=order_payload(locations[1].id, order_type.id, {"name": "Клиент"}),
        headers=headers,
    )

    assert response.status_code == 403


def add_order(db, *, owner, location, order_type, counteragent, status, number, **values):
    order = Order(
        number=number,
        location_id=location.id,
        order_type_id=order_type.id,
        counteragent_id=counteragent.id,
        status_id=status.id,
        created_by_id=owner.id,
        **values,
    )
    db.add(order)
    db.commit()
    return order


def test_order_list_tabs_and_group_counts(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    customer = Counteragent(name="Счётчик")
    db.add(customer)
    db.flush()
    new_status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    work_status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.IN_WORK)).first()
    add_order(db, owner=owner, location=location, order_type=order_type, counteragent=customer, status=new_status, number="LIST-NEW")
    add_order(db, owner=owner, location=location, order_type=order_type, counteragent=customer, status=work_status, number="LIST-WORK")

    response = client.get("/api/orders", headers=auth_headers)

    assert response.status_code == 200
    assert response.json()["total"] == 2
    assert response.json()["counts"]["new"] == 1
    assert response.json()["counts"]["inWork"] == 1
    work = client.get("/api/orders?tab=inWork", headers=auth_headers).json()
    assert [item["number"] for item in work["items"]] == ["LIST-WORK"]


def test_order_list_phone_search_and_overdue(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Телефонный клиент", phones="79161866119")
    db.add(customer)
    db.flush()
    add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="LIST-PHONE",
        deadline=utcnow() - timedelta(days=1),
    )

    phone_result = client.get("/api/orders?q=8%20(916)%20186-61-19", headers=auth_headers).json()
    overdue_result = client.get("/api/orders?overdue=1", headers=auth_headers).json()

    assert [item["number"] for item in phone_result["items"]] == ["LIST-PHONE"]
    assert [item["number"] for item in overdue_result["items"]] == ["LIST-PHONE"]


def test_order_list_own_scope(client, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    locations = db.scalars(select(Location).order_by(Location.sort)).all()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Клиент own")
    role = Role(name="Только свои заказы", permissions=[], scopes={"orders": "own"})
    employee = Employee(
        name="Мастер",
        short_name="Мастер",
        email="own-orders@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[location],
    )
    db.add_all([customer, employee])
    db.flush()
    own_order = add_order(
        db,
        owner=employee,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="OWN-ORDER",
        master_id=employee.id,
    )
    add_order(
        db,
        owner=employee,
        location=locations[1],
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="OTHER-ORDER",
    )
    login = client.post("/api/auth/login", json={"email": employee.email, "password": "password123"})
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

    response = client.get("/api/orders", headers=headers)

    assert response.status_code == 200
    assert [item["id"] for item in response.json()["items"]] == [own_order.id]


def test_order_update_records_only_changed_fields(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Информация")
    db.add(customer)
    db.flush()
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="INFO-CHANGE",
    )

    response = client.put(f"/api/orders/{order.id}", json={"note": "Обновлено", "brand": None}, headers=auth_headers)

    assert response.status_code == 200
    history = db.scalars(
        select(OrderHistory).where(OrderHistory.order_id == order.id, OrderHistory.type == "info_changed")
    ).one()
    assert history.data == {"note": [None, "Обновлено"]}


def test_changing_master_requires_specific_permission(client, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Мастер теста")
    role = Role(name="Только общие изменения", permissions=["changeOrderInfoAccess"], scopes={"orders": "all"})
    employee = Employee(
        name="Редактор",
        short_name="Редактор",
        email="order-editor@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[location],
    )
    new_master = Employee(
        name="Другой мастер",
        short_name="Мастер 2",
        email="second-master@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[location],
    )
    db.add_all([customer, employee, new_master])
    db.flush()
    order = add_order(
        db,
        owner=employee,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="MASTER-CHANGE",
    )
    login = client.post("/api/auth/login", json={"email": employee.email, "password": "password123"})
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

    response = client.put(f"/api/orders/{order.id}", json={"master_id": new_master.id}, headers=headers)

    assert response.status_code == 403


def test_order_delete_and_restore(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Удаление")
    db.add(customer)
    db.flush()
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="DELETE-RESTORE",
    )

    assert client.delete(f"/api/orders/{order.id}", headers=auth_headers).status_code == 200
    assert db.get(Order, order.id).is_deleted is True
    # Владелец видит удалённый заказ (след остаётся), в списке — с пометкой, в счётчиках вкладок — нет
    detail = client.get(f"/api/orders/{order.id}", headers=auth_headers)
    assert detail.status_code == 200 and detail.json()["order"]["is_deleted"] is True
    listing = client.get("/api/orders", headers=auth_headers).json()
    assert [i["is_deleted"] for i in listing["items"] if i["id"] == order.id] == [True]
    assert sum(listing["counts"].values()) == 0
    assert client.post(f"/api/orders/{order.id}/restore", headers=auth_headers).status_code == 200
    assert db.get(Order, order.id).is_deleted is False


def test_order_product_stock_writeoff_and_restore(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Запчасть")
    store = db.scalars(select(Store).where(Store.location_id == location.id)).first()
    product = Nomenclature(code=880001, name="Аккумулятор", is_work=False)
    minimum_type = db.scalars(select(PriceType).where(PriceType.is_minimal.is_(True))).one()
    db.add_all([customer, product])
    db.flush()
    db.add(
        NomenclaturePrice(
            nomenclature_id=product.id,
            price_type_id=minimum_type.id,
            price=Decimal("100.00"),
        )
    )
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="POSITION-STOCK",
    )
    stock.receive(db, store.id, product.id, Decimal("5"), Decimal("40"))
    db.commit()

    response = client.post(
        f"/api/orders/{order.id}/positions",
        json={"nomenclature_id": product.id, "quantity": "2", "price": "150.00", "store_id": store.id},
        headers=auth_headers,
    )
    assert response.status_code == 200, response.text
    position_id = response.json()["id"]
    balance = db.scalars(select(StockBalance).where(StockBalance.store_id == store.id)).one()
    assert balance.quantity == Decimal("3.000")

    update = client.put(
        f"/api/orders/{order.id}/positions/{position_id}",
        json={"sold_price": "160.00"},
        headers=auth_headers,
    )
    assert update.status_code == 200
    assert Decimal(str(update.json()["sold_price"])) == Decimal("160.00")

    # Гарантия на позицию: по умолчанию 90 дней, меняется отдельно от цены
    assert response.json()["guarantee_days"] == 90
    warranty = client.put(
        f"/api/orders/{order.id}/positions/{position_id}",
        json={"guarantee_days": 30},
        headers=auth_headers,
    )
    assert warranty.status_code == 200 and warranty.json()["guarantee_days"] == 30
    manual = client.post(
        f"/api/orders/{order.id}/positions",
        json={"name": "Замена дисплея", "is_work": True, "price": "2000", "guarantee_days": 0},
        headers=auth_headers,
    )
    assert manual.status_code == 200 and manual.json()["guarantee_days"] == 0

    # Правка позиции пишется в историю: что было → что стало; без изменений записи нет
    edit = client.put(
        f"/api/orders/{order.id}/positions/{position_id}",
        json={"purchase_price": "55", "guarantee_days": 60},
        headers=auth_headers,
    )
    assert edit.status_code == 200
    detail = client.get(f"/api/orders/{order.id}", headers=auth_headers).json()
    latest = [h for h in detail["history"] if h["type"] in ("change_work", "change_product")][0]
    fields = {c["field"]: (c["from"], c["to"]) for c in latest["data"]["changes"]}
    assert fields["guarantee_days"] == ("30", "60") and fields["purchase_price"][1] == "55"
    assert "→" in latest["text"]
    count = len([h for h in detail["history"] if h["type"] in ("change_work", "change_product")])
    client.put(f"/api/orders/{order.id}/positions/{position_id}", json={"guarantee_days": 60}, headers=auth_headers)
    again = client.get(f"/api/orders/{order.id}", headers=auth_headers).json()
    assert len([h for h in again["history"] if h["type"] in ("change_work", "change_product")]) == count

    response = client.delete(f"/api/orders/{order.id}/positions/{position_id}", headers=auth_headers)
    assert response.status_code == 204
    assert db.scalars(select(StockBalance).where(StockBalance.store_id == store.id)).one().quantity == Decimal("5.000")


def test_minimum_price_requires_permission(client, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Минимальная цена")
    role = Role(name="Без минимальной цены", permissions=["changeOrderPositionAccess"], scopes={"orders": "all"})
    employee = Employee(
        name="Редактор цены",
        short_name="Цена",
        email="price-editor@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[location],
    )
    product = Nomenclature(code=880002, name="Кабель", is_work=True)
    minimum_type = db.scalars(select(PriceType).where(PriceType.is_minimal.is_(True))).one()
    db.add_all([customer, employee, product])
    db.flush()
    db.add(
        NomenclaturePrice(
            nomenclature_id=product.id,
            price_type_id=minimum_type.id,
            price=Decimal("100.00"),
        )
    )
    order = add_order(
        db,
        owner=employee,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="MIN-PRICE",
    )
    login = client.post("/api/auth/login", json={"email": employee.email, "password": "password123"})
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

    response = client.post(
        f"/api/orders/{order.id}/positions",
        json={"nomenclature_id": product.id, "price": "99.00"},
        headers=headers,
    )

    assert response.status_code == 403


def test_order_discount_recalculates_total(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Скидка")
    db.add(customer)
    db.flush()
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="DISCOUNT",
    )
    db.add(
        OrderPosition(
            order_id=order.id,
            is_work=True,
            name="Ремонт",
            quantity=Decimal("1"),
            price=Decimal("1000.00"),
            sold_price=Decimal("1000.00"),
        )
    )
    db.commit()

    response = client.put(f"/api/orders/{order.id}/discount", json={"discount_percent": "10"}, headers=auth_headers)

    assert response.status_code == 200
    assert Decimal(str(response.json()["total_price"])) == Decimal("900.00")


def test_order_discount_rejected_for_closed_order(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.CLOSED)).first()
    customer = Counteragent(name="Скидка закрытому")
    db.add(customer)
    db.flush()
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number="DISCOUNT-CLOSED",
    )
    db.add(
        OrderPosition(
            order_id=order.id,
            is_work=True,
            name="Ремонт",
            quantity=Decimal("1"),
            price=Decimal("1000.00"),
            sold_price=Decimal("1000.00"),
        )
    )
    db.commit()

    response = client.put(f"/api/orders/{order.id}/discount", json={"discount_percent": "10"}, headers=auth_headers)

    assert response.status_code == 400
    assert "выдан" in response.json()["message"].lower()
    db.refresh(order)
    assert order.discount_percent == Decimal("0")
    assert order.discount_sum == Decimal("0")


def test_order_status_required_comment_and_history(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    current_status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="История")
    next_status = OrderStatus(
        group=StatusGroup.WAIT,
        name="Ждём клиента",
        color="#112233",
        sort=999,
        comment_mode="required",
    )
    db.add_all([customer, next_status])
    db.flush()
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=current_status,
        number="STATUS-HISTORY",
    )

    rejected = client.post(
        f"/api/orders/{order.id}/status",
        json={"status_id": next_status.id},
        headers=auth_headers,
    )
    assert rejected.status_code == 400

    changed = client.post(
        f"/api/orders/{order.id}/status",
        json={"status_id": next_status.id, "comment": "Свяжитесь с клиентом"},
        headers=auth_headers,
    )
    assert changed.status_code == 200
    client.post(f"/api/orders/{order.id}/comments", json={"text": "Позвонили"}, headers=auth_headers)
    history = client.get(f"/api/orders/{order.id}/history", headers=auth_headers)

    assert history.status_code == 200
    assert history.json()[0]["type"] == "comment"
    assert history.json()[0]["employee_name"] == owner.short_name
    status_event = next(item for item in history.json() if item["type"] == "status")
    assert status_event["status"]["color"] == "#112233"


def test_cannot_close_unpaid_order(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    current_status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    closed_status = db.scalars(
        select(OrderStatus).where(OrderStatus.group == StatusGroup.CLOSED, OrderStatus.pay_required.is_(True))
    ).first()
    customer = Counteragent(name="Неоплаченный")
    db.add(customer)
    db.flush()
    order = add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=current_status,
        number="UNPAID-CLOSE",
        total_price=Decimal("100.00"),
    )

    response = client.post(
        f"/api/orders/{order.id}/status",
        json={"status_id": closed_status.id},
        headers=auth_headers,
    )

    assert response.status_code == 400
    assert "Заказ не оплачен" in response.json()["message"]


def create_payment_test_order(db, owner, number, total_price=Decimal("1000.00")):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name=number)
    db.add(customer)
    db.flush()
    return add_order(
        db,
        owner=owner,
        location=location,
        order_type=order_type,
        counteragent=customer,
        status=status,
        number=number,
        total_price=total_price,
    )


def test_order_payment_and_refund_change_debt(client, auth_headers, db, owner):
    order = create_payment_test_order(db, owner, "PAY-REFUND")
    register = db.scalars(
        select(CashRegister).where(CashRegister.location_id == order.location_id, CashRegister.is_active.is_(True))
    ).first()

    payment = client.post(
        f"/api/orders/{order.id}/payments",
        json={"cash_register_id": register.id, "amount": "300.00", "is_bank": False},
        headers=auth_headers,
    )
    assert payment.status_code == 200, payment.text
    assert Decimal(str(payment.json()["debt"])) == Decimal("700.00")

    refund = client.post(
        f"/api/orders/{order.id}/refunds",
        json={"cash_register_id": register.id, "amount": "100.00", "is_bank": False},
        headers=auth_headers,
    )
    assert refund.status_code == 200, refund.text
    assert Decimal(str(refund.json()["debt"])) == Decimal("800.00")


def test_order_payment_can_be_deleted(client, auth_headers, db, owner):
    order = create_payment_test_order(db, owner, "PAY-DELETE")
    register = db.scalars(
        select(CashRegister).where(CashRegister.location_id == order.location_id, CashRegister.is_active.is_(True))
    ).first()
    payment = client.post(
        f"/api/orders/{order.id}/payments",
        json={"cash_register_id": register.id, "amount": "250.00"},
        headers=auth_headers,
    )
    assert payment.status_code == 200

    response = client.delete(
        f"/api/orders/{order.id}/payments/{payment.json()['id']}",
        headers=auth_headers,
    )

    assert response.status_code == 204
    assert db.get(Order, order.id).paid == Decimal("0.00")
    assert db.get(Transaction, payment.json()["id"]).is_deleted is True


def test_order_payment_rejects_cash_register_from_foreign_location(client, db):
    locations = db.scalars(select(Location).order_by(Location.sort)).all()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Чужая касса")
    role = Role(name="Оплата своей локации", permissions=["operationCashRegisterAccess"], scopes={"orders": "all"})
    employee = Employee(
        name="Кассир",
        short_name="Кассир",
        email="order-cashier@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[locations[0]],
    )
    db.add_all([customer, employee])
    db.flush()
    order = Order(
        number="FOREIGN-REGISTER",
        location_id=locations[0].id,
        order_type_id=order_type.id,
        status_id=status.id,
        counteragent=customer,
        created_by_id=employee.id,
        total_price=Decimal("100.00"),
    )
    register = db.scalars(
        select(CashRegister).where(CashRegister.location_id == locations[1].id, CashRegister.is_active.is_(True))
    ).first()
    db.add(order)
    db.commit()
    login = client.post("/api/auth/login", json={"email": employee.email, "password": "password123"})
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

    response = client.post(
        f"/api/orders/{order.id}/payments",
        json={"cash_register_id": register.id, "amount": "10.00"},
        headers=headers,
    )

    assert response.status_code == 403

def test_manual_work_purchase_price(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Себестоимость")
    role = Role(name="Без себестоимости", permissions=["changeOrderPositionAccess"], scopes={"orders": "all"})
    employee = Employee(
        name="Мастер без себестоимости",
        short_name="Мастер",
        email="no-cost@example.test",
        password_hash=hash_password("password123", rounds=4),
        role=role,
        locations=[location],
    )
    db.add_all([customer, employee])
    db.flush()
    order = add_order(
        db, owner=owner, location=location, order_type=order_type,
        counteragent=customer, status=status, number="COST",
    )
    db.commit()

    created = client.post(
        f"/api/orders/{order.id}/positions",
        json={"name": "Замена дисплея", "is_work": True, "price": "3000", "purchase_price": "1200"},
        headers=auth_headers,
    )
    assert created.status_code == 200, created.text
    position_id = created.json()["id"]
    assert Decimal(str(created.json()["purchase_price"])) == Decimal("1200.00")

    updated = client.put(
        f"/api/orders/{order.id}/positions/{position_id}",
        json={"purchase_price": "1500"},
        headers=auth_headers,
    )
    assert updated.status_code == 200, updated.text
    assert Decimal(str(updated.json()["purchase_price"])) == Decimal("1500.00")

    negative = client.put(
        f"/api/orders/{order.id}/positions/{position_id}",
        json={"purchase_price": "-1"},
        headers=auth_headers,
    )
    assert negative.status_code == 400

    login = client.post("/api/auth/login", json={"email": employee.email, "password": "password123"})
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    forbidden = client.put(
        f"/api/orders/{order.id}/positions/{position_id}",
        json={"purchase_price": "1"},
        headers=headers,
    )
    assert forbidden.status_code == 403


def test_order_delete_rules_and_stock(client, auth_headers, db, owner):
    from app.services import stock as stock_service
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    store = location.stores[0]
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Удаление со складом")
    product = Nomenclature(code=880077, name="Дисплей", is_work=False)
    db.add_all([customer, product])
    db.flush()
    stock_service.receive(db, store.id, product.id, Decimal("2"), Decimal("1000"))
    order = add_order(db, owner=owner, location=location, order_type=order_type, counteragent=customer, status=status, number="DEL-STOCK")
    client.post(f"/api/orders/{order.id}/positions", json={"nomenclature_id": product.id, "price": "3000", "store_id": store.id}, headers=auth_headers)
    balance = lambda: db.scalars(select(StockBalance).where(StockBalance.store_id == store.id, StockBalance.nomenclature_id == product.id)).one().quantity
    assert balance() == Decimal("1")

    r = client.request("DELETE", f"/api/orders/{order.id}", json={"reason": "Клиент передумал"}, headers=auth_headers)
    assert r.status_code == 200, r.text
    assert balance() == Decimal("2")  # запчасть вернулась на склад
    history = client.get(f"/api/orders/{order.id}", headers=auth_headers).json()["history"]
    assert any(h["title"] == "Заказ удалён" and h["text"] == "Клиент передумал" for h in history)

    assert client.post(f"/api/orders/{order.id}/restore", headers=auth_headers).status_code == 200
    assert balance() == Decimal("1")  # снова списана

    db.get(Order, order.id).paid = Decimal("500")
    db.commit()
    blocked = client.delete(f"/api/orders/{order.id}", headers=auth_headers)
    assert blocked.status_code == 400 and "возврат" in blocked.json()["message"]


def test_order_transfer_to_location_and_verdict(client, auth_headers, db, owner):
    locations = list(db.scalars(select(Location).order_by(Location.sort)))
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    customer = Counteragent(name="Передача")
    db.add(customer)
    db.flush()
    order = add_order(db, owner=owner, location=locations[0], order_type=order_type, counteragent=customer,
                      status=status, number="MOVE-1")

    response = client.put(f"/api/orders/{order.id}", json={"location_id": locations[1].id, "verdict": "Заменили экран"},
                          headers=auth_headers)
    assert response.status_code == 200
    db.refresh(order)
    assert order.location_id == locations[1].id and order.verdict == "Заменили экран"
    assert client.put(f"/api/orders/{order.id}", json={"location_id": 999999}, headers=auth_headers).status_code == 404



def test_prepayment_flag_set_on_existing_order(client, auth_headers, db, owner):
    order = create_payment_test_order(db, owner, "PAY-PREPAY")
    register = db.scalars(
        select(CashRegister).where(CashRegister.location_id == order.location_id, CashRegister.is_active.is_(True))
    ).first()
    assert not order.has_prepayment
    r = client.post(f"/api/orders/{order.id}/payments",
                    json={"cash_register_id": register.id, "amount": "200.00", "is_bank": False, "is_prepayment": True},
                    headers=auth_headers)
    assert r.status_code == 200, r.text
    db.refresh(order)
    assert order.has_prepayment is True and order.paid == Decimal("200.00")


def test_order_tip_split_and_not_in_paid(client, auth_headers, db, owner):
    from app.models.salary import SalaryEvent

    order = create_payment_test_order(db, owner, "TIP-1")
    register = db.scalars(
        select(CashRegister).where(CashRegister.location_id == order.location_id, CashRegister.is_active.is_(True))
    ).first()
    r = client.post(
        f"/api/orders/{order.id}/tips",
        json={"cash_register_id": register.id, "amount": "101", "employee_id": owner.id},
        headers=auth_headers,
    )
    assert r.status_code == 200, r.text
    assert db.get(Order, order.id).paid == Decimal("0")
    ev = db.scalars(select(SalaryEvent).where(SalaryEvent.kind == "tip")).one()
    assert ev.amount == Decimal("50") and ev.employee_id == owner.id
    d = client.delete(f"/api/orders/{order.id}/payments/{r.json()['id']}", headers=auth_headers)
    assert d.status_code == 204
    assert db.get(Order, order.id).paid == Decimal("0")
    assert db.scalars(select(SalaryEvent).where(SalaryEvent.kind == "tip")).first() is None


def test_search_matches_several_words_and_brand(client, auth_headers, db):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    payload = order_payload(location.id, order_type.id, {"name": "Поисковый Клиент"})
    payload["brand"], payload["model"] = "Samsung", "Galaxy A54"
    created = client.post("/api/orders", json=payload, headers=auth_headers)
    assert created.status_code == 200, created.text
    for q in ("samsung a54", "поисковый a54", "Samsung"):
        found = client.get("/api/orders", params={"q": q}, headers=auth_headers).json()
        assert created.json()["number"] in [o["number"] for o in found["items"]], q
    none = client.get("/api/orders", params={"q": "samsung zzzz"}, headers=auth_headers).json()
    assert created.json()["number"] not in [o["number"] for o in none["items"]]


def test_change_payment_method_moves_money_and_fee(client, auth_headers, db, owner):
    order = create_payment_test_order(db, owner, "PAY-CHANGE")
    register = db.scalars(
        select(CashRegister).where(CashRegister.location_id == order.location_id, CashRegister.is_active.is_(True))
    ).first()
    register.accepts_cash = register.accepts_bank = True
    register.bank_percent = Decimal("2")
    db.commit()
    cash0, bank0 = register.cash_balance, register.bank_balance
    pay = client.post(f"/api/orders/{order.id}/payments", json={"cash_register_id": register.id, "amount": "1000", "is_bank": True}, headers=auth_headers)
    assert pay.status_code == 200
    r = client.post(f"/api/orders/{order.id}/payments/{pay.json()['id']}/change-method", json={"is_bank": False}, headers=auth_headers)
    assert r.status_code == 200, r.text
    db.expire_all()
    register = db.get(CashRegister, register.id)
    assert register.cash_balance == cash0 + 1000
    assert register.bank_balance == bank0
    assert db.get(Order, order.id).paid == Decimal("1000.00")
    assert db.get(Transaction, pay.json()["id"]).is_deleted is True
    live = db.scalars(select(Transaction).where(Transaction.order_id == order.id, Transaction.is_deleted.is_(False))).all()
    assert len(live) == 1 and live[0].is_bank is False
    again = client.post(f"/api/orders/{order.id}/payments/{live[0].id}/change-method", json={"is_bank": False}, headers=auth_headers)
    assert again.status_code in (400, 422)


def test_change_position_performer_even_when_order_closed(client, auth_headers, db, owner):
    from app.models import Employee, OrderPosition
    order = create_payment_test_order(db, owner, "PERF-1")
    other = db.scalars(select(Employee).where(Employee.id != owner.id, Employee.is_active.is_(True))).first()
    assert other is not None
    pos = OrderPosition(order_id=order.id, is_work=True, name="Работа", quantity=1, price=1000, sold_price=1000, performer_id=owner.id)
    db.add(pos)
    db.commit()
    r = client.put(f"/api/orders/{order.id}/positions/{pos.id}/performer", json={"performer_id": other.id}, headers=auth_headers)
    assert r.status_code == 200, r.text
    db.expire_all()
    assert db.get(OrderPosition, pos.id).performer_id == other.id
    r = client.put(f"/api/orders/{order.id}/positions/{pos.id}/performer", json={"performer_id": owner.id}, headers=auth_headers)
    assert r.status_code == 200
    assert client.put(f"/api/orders/{order.id}/positions/{pos.id}/performer", json={"performer_id": 999999}, headers=auth_headers).status_code in (400, 404)


def test_order_quick_filters_today_and_mine(client, auth_headers, db, owner):
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    order_type = db.scalars(select(OrderType).order_by(OrderType.sort)).first()
    status = db.scalars(select(OrderStatus).where(OrderStatus.group == StatusGroup.NEW)).first()
    employee = db.scalars(select(Employee).where(Employee.is_owner.is_(False))).first()
    customer = Counteragent(name="Быстрые фильтры")
    db.add(customer)
    db.flush()
    moscow = timezone(timedelta(hours=3))
    start = datetime.combine(datetime.now(moscow).date(), time.min, tzinfo=moscow).astimezone(timezone.utc)
    common = dict(location=location, order_type=order_type, counteragent=customer, status=status)
    add_order(db, owner=owner, **common, number="MINE-TODAY", created_at=start)
    add_order(db, owner=employee, **common, number="ASSIGNED-TODAY", created_at=start, master_id=owner.id)
    add_order(db, owner=employee, **common, number="FOREIGN-TODAY", created_at=start)
    add_order(db, owner=owner, **common, number="MINE-YESTERDAY", created_at=start - timedelta(seconds=1))
    add_order(db, owner=owner, **common, number="MINE-TOMORROW", created_at=start + timedelta(days=1))
    def numbers(query):
        response = client.get("/api/orders?" + query, headers=auth_headers)
        assert response.status_code == 200, response.text
        return {item["number"] for item in response.json()["items"]}
    assert numbers("created_today=true") == {"MINE-TODAY", "ASSIGNED-TODAY", "FOREIGN-TODAY"}
    assert numbers("mine=true") == {"MINE-TODAY", "ASSIGNED-TODAY", "MINE-YESTERDAY", "MINE-TOMORROW"}
    assert numbers("mine=true&created_today=true") == {"MINE-TODAY", "ASSIGNED-TODAY"}
    assigned = next(item for item in client.get("/api/orders?mine=true", headers=auth_headers).json()["items"] if item["number"] == "ASSIGNED-TODAY")
    assert assigned["master"] == owner.short_name
