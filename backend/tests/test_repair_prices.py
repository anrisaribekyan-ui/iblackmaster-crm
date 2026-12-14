from io import BytesIO

from openpyxl import Workbook

from app.api.repair_prices import parse_mosdisplay
from app.services import settings


def test_initial_prices_available_without_upload(client, auth_headers, db):
    response = client.get("/api/repair-prices", headers=auth_headers)
    assert response.status_code == 200, response.text
    rows = response.json()
    assert len(rows) == 947
    assert len({r["id"] for r in rows}) == 947
    assert len({r["model"] for r in rows}) == 40
    original = next(r for r in rows if r["model"] == "iPhone 17"
                    and r["service"] == "Замена экрана (ORIG с замененным стеклом)")
    assert original["price"] == "18900"
    assert original["duration"] == "5-7 часов"
    assert any(r["model"] == "iPhone 17 Pro Max" and r["price"] == "49900"
               and r["service"] == "Замена экрана (ORIG NEW 100%)" for r in rows)
    # GET не пишет настройки, повторное чтение сохраняет идентификаторы.
    assert settings.get(db, "repair_prices")["items"] == []
    assert client.get("/api/repair-prices", headers=auth_headers).json() == rows
    edited = {**original, "price": "19900", "archived": True}
    response = client.put("/api/repair-prices/" + original["id"], headers=auth_headers, json=edited)
    assert response.status_code == 200, response.text
    saved = client.get("/api/repair-prices", headers=auth_headers).json()
    assert len(saved) == 947
    assert next(r for r in saved if r["id"] == original["id"]) == edited
    assert settings.get(db, "repair_prices")["seed_loaded"] is True


def test_existing_manual_positions_preserved(client, auth_headers, db):
    original = next(r for r in client.get("/api/repair-prices", headers=auth_headers).json()
                    if r["model"] == "iPhone 17" and r["service"] == "Замена экрана (ORIG с замененным стеклом)")
    manual = {**original, "id": "manual-existing", "price": "19500", "archived": True}
    settings.put(db, "repair_prices", {"items": [manual]})
    db.commit()
    rows = client.get("/api/repair-prices", headers=auth_headers).json()
    assert len(rows) == 947
    assert manual in rows
    assert not any(r["id"] == original["id"] for r in rows)


def test_prices_import_and_edit(client, auth_headers):
    book = Workbook()
    sheet = book.active
    sheet.title = "📱 iPhone"
    sheet.cell(1, 4, "Время выполнения")
    sheet.cell(1, 9, 17)
    sheet.cell(1, 10, "Air")
    sheet.cell(2, 3, "Тестовая замена экрана")
    sheet.cell(3, 3, "Тестовая замена стекла")
    sheet.cell(2, 4, "3 часа")
    sheet.merge_cells("D2:D3")
    sheet.cell(2, 9, "22900/17900")
    sheet.merge_cells("I2:J3")
    sheet.cell(2, 13, "Цена отдельно / вместе с ремонтом")
    sheet.merge_cells("M2:N3")
    out = BytesIO()
    book.save(out)
    raw = out.getvalue()
    parsed = parse_mosdisplay(raw)
    assert len(parsed) == 4
    assert {r["model"] for r in parsed} == {"iPhone 17", "iPhone Air"}
    assert all(r["price"] == "22900/17900" and r["duration"] == "3 часа"
               and r["note"] == "Цена отдельно / вместе с ремонтом" for r in parsed)
    for expected in [4, 0]:
        res = client.post("/api/repair-prices/import", headers=auth_headers, files={"file": ("price.xlsx", raw)})
        assert res.status_code == 200, res.text
        assert res.json()["added"] == expected
        assert res.json()["total"] == 951
    res = client.post("/api/repair-prices", headers=auth_headers,
                      json={"model": "iPhone 18", "service": "Ремонт", "price": "5000", "cost": "2000"})
    assert res.status_code == 200, res.text
    item = res.json()
    item["price"] = "6000"
    res = client.put("/api/repair-prices/" + item["id"], headers=auth_headers, json=item)
    assert res.status_code == 200, res.text
    assert res.json()["price"] == "6000"
    assert len(client.get("/api/repair-prices", headers=auth_headers).json()) == 952
