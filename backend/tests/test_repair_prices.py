from io import BytesIO
from openpyxl import Workbook
from app.api.repair_prices import parse_mosdisplay

def test_prices_import_and_edit(client, auth_headers):
    book = Workbook()
    sheet = book.active
    sheet.title = "📱 iPhone"
    sheet.cell(1,4,"Время выполнения")
    sheet.cell(1,9,17)
    sheet.cell(2,3,"Замена экрана")
    sheet.cell(2,4,"3 часа")
    sheet.cell(2,9,"22900/17900")
    out = BytesIO()
    book.save(out)
    raw = out.getvalue()
    assert parse_mosdisplay(raw)[0]["price"] == "22900/17900"
    for expected in [1,0]:
        res = client.post("/api/repair-prices/import",headers=auth_headers,files={"file":("price.xlsx",raw)})
        assert res.status_code == 200, res.text
        assert res.json()["added"] == expected
    res = client.post("/api/repair-prices",headers=auth_headers,json={"model":"iPhone 18","service":"Ремонт","price":"5000","cost":"2000"})
    assert res.status_code == 200, res.text
    item = res.json()
    item["price"] = "6000"
    res = client.put("/api/repair-prices/"+item["id"],headers=auth_headers,json=item)
    assert res.status_code == 200, res.text
    assert res.json()["price"] == "6000"
    assert len(client.get("/api/repair-prices",headers=auth_headers).json()) == 2
