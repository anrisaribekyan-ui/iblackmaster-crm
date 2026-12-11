from datetime import timedelta
from decimal import Decimal
from sqlalchemy import select
from app.api.salary import month_bounds, MSK
from app.db import utcnow
from app.models import SalaryEvent, CashRegister, Transaction, Location, CashItemType
from app.services import money


def test_salary_carry(client, auth_headers, db, owner):
    now = utcnow().astimezone(MSK)
    start, end = month_bounds(now.year, now.month)
    previous = start - timedelta(days=2)
    location = db.scalars(select(Location).order_by(Location.sort)).first()
    register = db.scalars(select(CashRegister).where(CashRegister.location_id == location.id)).first()
    for date, amount in [(previous, "40000"), (start, "30000")]:
        db.add(SalaryEvent(employee_id=owner.id, date=date, kind="bonus", amount=Decimal(amount), location_id=location.id))
    item = money.get_system_item(db, CashItemType.SALARY)
    db.add(Transaction(date=previous, employee_id=owner.id, cash_register_id=register.id, cash_item_id=item.id, is_income=False, amount=Decimal("25000"), location_id=location.id))
    db.commit()
    def summary():
        response = client.get("/api/salary/summary", params={"year": now.year, "month": now.month}, headers=auth_headers)
        assert response.status_code == 200, response.text
        return next(r for r in response.json()["items"] if r["employee_id"] == owner.id)
    row = summary()
    assert Decimal(row["opening_balance"]) == 15000
    assert Decimal(row["total"]) == 30000
    assert Decimal(row["to_pay"]) == 45000
    response = client.get(f"/api/salary/employees/{owner.id}/months", headers=auth_headers)
    assert response.status_code == 200, response.text
    assert Decimal(response.json()[0]["to_pay"]) == 45000
    me = client.get("/api/salary/me", headers=auth_headers)
    assert me.status_code == 200, me.text
    assert Decimal(me.json()["month_to_pay"]) == 45000
    response = client.post("/api/salary/payouts", json={"employee_id": owner.id, "cash_register_id": register.id, "amount": "45000"}, headers=auth_headers)
    assert response.status_code == 200, response.text
    assert Decimal(summary()["to_pay"]) == 0
    response = client.post("/api/salary/payouts", json={"employee_id": owner.id, "cash_register_id": register.id, "amount": "5000"}, headers=auth_headers)
    assert response.status_code == 200, response.text
    assert Decimal(summary()["to_pay"]) == -5000
    next_month = end.astimezone(MSK)
    response = client.get("/api/salary/summary", params={"year": next_month.year, "month": next_month.month}, headers=auth_headers)
    assert response.status_code == 200, response.text
    row = next(r for r in response.json()["items"] if r["employee_id"] == owner.id)
    assert Decimal(row["opening_balance"]) == -5000
    assert Decimal(row["to_pay"]) == -5000
