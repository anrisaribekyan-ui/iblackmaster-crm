"""Прайс iPhone: импорт Mosdisplay, ручные позиции, архив."""
from io import BytesIO
from uuid import uuid4
from fastapi import APIRouter, UploadFile, File
from pydantic import BaseModel, Field
from openpyxl import load_workbook
from app.api.deps import CurrentEmployee, DbSession, has_permission
from app.errors import Forbidden, BusinessError, NotFound
from app.services import settings

router = APIRouter(prefix="/repair-prices", tags=["Прайс ремонта"])

class Price(BaseModel):
    model: str = Field(min_length=1, max_length=120)
    service: str = Field(min_length=1, max_length=500)
    quality: str = Field(default="", max_length=200)
    price: str = Field(min_length=1, max_length=500)
    cost: str = Field(default="", max_length=100)
    duration: str = Field(default="", max_length=300)
    note: str = Field(default="", max_length=2000)
    archived: bool = False

def owner(me):
    if not me.is_owner:
        raise Forbidden()

def rows(db):
    return settings.get(db, "repair_prices").get("items", [])

def save(db, items):
    settings.put(db, "repair_prices", {"items": items})
    db.commit()

def visible(row, me):
    return row if me.is_owner or has_permission(me, "marginPriceAccess") else {k: v for k,v in row.items() if k != "cost"}

@router.get("")
def list_prices(db: DbSession, me: CurrentEmployee):
    return [visible(row, me) for row in rows(db) if me.is_owner or not row.get("archived")]

@router.post("")
def add_price(data: Price, db: DbSession, me: CurrentEmployee):
    owner(me)
    row = {"id": uuid4().hex, **data.model_dump()}
    save(db, [*rows(db), row])
    return row

@router.put("/{item_id}")
def edit_price(item_id: str, data: Price, db: DbSession, me: CurrentEmployee):
    owner(me)
    items = rows(db)
    for i, row in enumerate(items):
        if row["id"] == item_id:
            items[i] = {**row, **data.model_dump()}
            save(db, items)
            return items[i]
    raise NotFound("Позиция прайса")

def cell(value):
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()

def parse_mosdisplay(raw):
    book = load_workbook(BytesIO(raw), read_only=False, data_only=True, keep_links=False)
    try:
        sheet = next((s for s in book if s.title.strip().endswith("iPhone")), None)
        if sheet is None:
            raise BusinessError("Не найден лист iPhone")
        # В исходнике одна цена часто объединена горизонтально для нескольких моделей.
        merged = {}
        for area in sheet.merged_cells.ranges:
            if area.min_row == area.max_row:
                value = sheet.cell(area.min_row, area.min_col).value
                for col in range(max(9, area.min_col), min(12, area.max_col) + 1):
                    if area.min_col >= 9:
                        merged[(area.min_row, col)] = value
        result = []
        models = {}
        for number, row in enumerate(sheet.iter_rows(max_col=18, values_only=True), 1):
            v = [cell(merged.get((number, i), x)) for i, x in enumerate(row, 1)]
            if v[3] == "Время выполнения":
                models = {i: ("iPhone " + v[i] if not v[i].lower().startswith("iphone") else v[i]) for i in range(8,12) if v[i]}
                continue
            if models and v[2]:
                for i, model in models.items():
                    if v[i]:
                        result.append(Price(model=model, service=v[2], price=v[i], duration=v[3], note="; ".join(x for x in v[12:14] if x)).model_dump())
            if v[14] and v[14] != "Программный ремонт" and (v[15] or v[16]):
                result.append(Price(model="Все iPhone", service=v[14], price="; ".join(x for x in v[15:17] if x) if "Перенос данных" in v[14] else "; ".join(label + ": " + val for label,val in zip(("Отдельно","Вместе с ремонтом"),v[15:17]) if val)).model_dump())
        if not result:
            raise BusinessError("В листе iPhone не найдены позиции")
        return result
    finally:
        book.close()

@router.post("/import")
async def import_prices(db: DbSession, me: CurrentEmployee, file: UploadFile = File(...)):
    owner(me)
    raw = await file.read(25 * 1024 * 1024 + 1)
    if len(raw) > 25 * 1024 * 1024:
        raise BusinessError("Файл больше 25 МБ")
    try:
        parsed = parse_mosdisplay(raw)
    except BusinessError:
        raise
    except Exception:
        raise BusinessError("Не удалось прочитать Excel Mosdisplay")
    items = rows(db)
    # Не перезаписываем ручные изменения. Повторный импорт добавляет только отсутствующие варианты.
    keys = {(r["model"], r["service"], r["price"], r["duration"], r["note"]) for r in items}
    count = 0
    for row in parsed:
        key = tuple(row[k] for k in ("model","service","price","duration","note"))
        if key not in keys:
            items.append({"id": uuid4().hex, **row})
            keys.add(key)
            count += 1
    save(db, items)
    return {"added": count, "total": len(items)}
