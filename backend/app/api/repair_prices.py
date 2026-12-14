"""Прайс iPhone: импорт Mosdisplay, ручные позиции, архив."""
from base64 import b64decode
from functools import lru_cache
from gzip import decompress
from hashlib import sha256
from io import BytesIO
import json
import logging
from pathlib import Path
from uuid import NAMESPACE_URL, uuid4, uuid5
from zipfile import ZipFile
from xml.etree import ElementTree
from fastapi import APIRouter, UploadFile, File
from pydantic import BaseModel, Field
from openpyxl import load_workbook
from openpyxl.utils.cell import range_boundaries
from app.api.deps import CurrentEmployee, DbSession, has_permission
from app.errors import Forbidden, BusinessError, NotFound
from app.services import settings

router = APIRouter(prefix="/repair-prices", tags=["Прайс ремонта"])
logger = logging.getLogger("uvicorn.error")
SEED_SHA256 = "af46f3eab5fc978ae9c0e7501a1303439034fcda820aa56a6424f7ef8c0fe652"
MAX_SHEET_ROWS = 10000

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

@lru_cache(maxsize=1)
def _initial_prices():
    # Только текстовые данные из переданного владельцем листа Mosdisplay «📱 iPhone».
    # Словарь строк + индексы, gzip/base64; контрольная сумма проверяет точность переноса.
    path = Path(__file__).resolve().parents[1] / "services" / "iphone_mosdisplay.b64"
    raw = decompress(b64decode(path.read_text(encoding="ascii")))
    if sha256(raw).hexdigest() != SEED_SHA256:
        raise RuntimeError("Нарушена контрольная сумма исходного прайса iPhone")
    strings, indexes = json.loads(raw)
    result = []
    for indices in indexes:
        model, service, price, duration, note = (strings[i] for i in indices)
        data = Price(model=model, service=service, price=price, duration=duration, note=note).model_dump()
        key = json.dumps([model, service, price, duration, note], ensure_ascii=False)
        result.append({"id": uuid5(NAMESPACE_URL, "iblackmaster:mosdisplay:" + key).hex, **data})
    return tuple(result)


def rows(db):
    value = settings.get(db, "repair_prices")
    items = value.get("items", [])
    if value.get("seed_loaded"):
        return items
    # Старые ручные позиции и импортированные услуги не перезаписываем,
    # в том числе архивные. Первое сохранение фиксирует начальный прайс в БД.
    existing = {(row["model"], row["service"]) for row in items}
    return [*items, *(dict(row) for row in _initial_prices()
                      if (row["model"], row["service"]) not in existing)]


def save(db, items):
    settings.put(db, "repair_prices", {"items": items, "seed_loaded": True})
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

def _apply_merges(matrix, raw, sheet):
    # read_only не загружает картинки и не раскрывает объединения.
    # Читаем только XML нужного листа, а не все рисунки и объекты Excel.
    with ZipFile(BytesIO(raw)) as archive:
        info = archive.getinfo(sheet._worksheet_path)
        if info.file_size > 16 * 1024 * 1024:
            raise BusinessError("Лист iPhone слишком большой")
        xml = archive.read(info)
    if b"<!DOCTYPE" in xml.upper() or b"<!ENTITY" in xml.upper():
        raise BusinessError("Недопустимый XML в Excel")
    root = ElementTree.fromstring(xml)
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    for merge in root.iter(ns + "mergeCell"):
        first_col, first_row, last_col, last_row = range_boundaries(merge.attrib["ref"])
        price = 9 <= first_col <= last_col <= 12
        duration = first_col == last_col == 4
        note = 13 <= first_col <= last_col <= 14
        if not (price or duration or note) or first_row > len(matrix):
            continue
        value = matrix[first_row - 1][first_col - 1]
        if not value:
            continue
        for row in range(first_row - 1, min(last_row, len(matrix))):
            for col in range(first_col - 1, last_col):
                if note and col != first_col - 1:
                    continue
                matrix[row][col] = value


def parse_mosdisplay(raw):
    book = load_workbook(BytesIO(raw), read_only=True, data_only=True, keep_links=False)
    try:
        sheet = next((s for s in book if s.title.strip().casefold().endswith("iphone")), None)
        if sheet is None:
            raise BusinessError("Не найден лист iPhone")
        sheet.reset_dimensions()
        matrix = []
        for number, row in enumerate(sheet.iter_rows(max_col=18, values_only=True), 1):
            if number > MAX_SHEET_ROWS:
                raise BusinessError("В листе iPhone слишком много строк")
            matrix.append([cell(x) for x in row])
        _apply_merges(matrix, raw, sheet)
        result = []
        models = {}
        seen = set()

        def append(item):
            key = tuple(getattr(item, name) for name in ("model", "service", "price", "duration", "note"))
            if key not in seen:
                seen.add(key)
                result.append(item.model_dump())

        for v in matrix:
            if v[3] == "Время выполнения":
                models = {i: ("iPhone " + v[i] if not v[i].lower().startswith("iphone") else v[i])
                          for i in range(8, 12) if v[i]}
                continue
            if models and v[2]:
                for i, model in models.items():
                    if v[i]:
                        append(Price(model=model, service=v[2], price=v[i], duration=v[3],
                                     note="; ".join(dict.fromkeys(x for x in v[12:14] if x))))
            if v[14] and v[14] != "Программный ремонт" and (v[15] or v[16]):
                price = ("; ".join(x for x in v[15:17] if x) if "Перенос данных" in v[14] else
                         "; ".join(label + ": " + val for label, val in
                                   zip(("Отдельно", "Вместе с ремонтом"), v[15:17]) if val))
                append(Price(model="Все iPhone", service=v[14], price=price))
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
        logger.exception("Не удалось разобрать импорт прайса iPhone")
        raise BusinessError("Не удалось прочитать Excel Mosdisplay. Нужен исходный файл .xlsx с листом iPhone.")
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
