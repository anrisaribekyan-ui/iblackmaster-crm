import asyncio
import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

import app.models  # noqa: F401  — регистрирует все таблицы
from app.api import (
    app_install,
    vpn as vpn_api,
    livesklad_import,
    auth,
    mail_settings,
    forgotten as forgotten_api,
    checklist,
    intake,
    quick_orders,
    order_files,
    notifications as notifications_api,
    boards,
    supplier_orders,
    cash_registers,
    complete_sets,
    counteragents,
    counteragent_types,
    dashboard,
    day_notes,
    devices,
    how_knows,
    ideas,
    repair_prices,
    panic,
    part_requests,
    locations,
    measures,
    nomenclature,
    order_types,
    order_statuses,
    orders,
    problems,
    reports,
    salary,
    staff,
    stock_remains,
    stock_documents,
    sales,
    tasks,
    transactions,
    stores,
)
from app.config import settings
from app.db import Base, SessionLocal, engine
from app.services import notifications
from app.errors import BusinessError

STATUS_BY_CODE = {"not_found": 404, "forbidden": 403, "unauthorized": 401, "bad_credentials": 401}


async def _purge_files_loop():
    """Раз в 10 минут удаляет файлы заказов с истёкшим сроком хранения."""
    from app.api.order_files import purge_expired

    while True:
        try:
            def run():
                with SessionLocal() as db:
                    purge_expired(db)
            await asyncio.to_thread(run)
        except Exception:
            logging.getLogger("uvicorn.error").exception("Не удалось очистить просроченные файлы")
        await asyncio.sleep(600)


@asynccontextmanager
async def lifespan(_: FastAPI):
    # SQLite (разработка) — таблицы создаются сами. PostgreSQL (сервер) — только через миграции:
    # alembic upgrade head (делает entrypoint контейнера).
    if engine.dialect.name == "sqlite":
        Base.metadata.create_all(engine)
    elif settings.jwt_secret == "change-me-in-production" or len(settings.jwt_secret) < 32:
        raise RuntimeError("Задайте JWT_SECRET длиной от 32 символов (openssl rand -hex 32)")
    notifications.start_worker(SessionLocal)  # SMS-очередь; ничего не делает, если шлюз не настроен
    purge_task = asyncio.create_task(_purge_files_loop())
    yield
    purge_task.cancel()


app = FastAPI(title="iBlackMaster CRM", version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def server_timing(request: Request, call_next):
    started = time.perf_counter()
    response = await call_next(request)
    elapsed = (time.perf_counter() - started) * 1000
    response.headers["Server-Timing"] = f"app;dur={elapsed:.0f}"
    if elapsed > 700 and request.url.path.startswith("/api/"):
        logging.getLogger("uvicorn.error").warning("МЕДЛЕННО %s %s %.0f мс", request.method, request.url.path, elapsed)
    return response


@app.exception_handler(BusinessError)
async def business_error_handler(_: Request, exc: BusinessError):
    return JSONResponse(
        status_code=STATUS_BY_CODE.get(exc.code, 400),
        content={"error": exc.code, "message": exc.message},
    )


@app.get("/api/health")
def health():
    return {"ok": True}


# Все роутеры подключаются с префиксом /api. Новый роутер — добавь строку сюда.
app.include_router(auth.router, prefix="/api")
app.include_router(livesklad_import.router, prefix="/api")
app.include_router(mail_settings.router, prefix="/api")
app.include_router(how_knows.router, prefix="/api")
app.include_router(locations.router, prefix="/api")
app.include_router(stores.router, prefix="/api")
app.include_router(cash_registers.router, prefix="/api")
app.include_router(order_types.router, prefix="/api")
app.include_router(order_statuses.router, prefix="/api")
app.include_router(staff.router, prefix="/api")
app.include_router(problems.router, prefix="/api")
app.include_router(complete_sets.router, prefix="/api")
app.include_router(measures.router, prefix="/api")
app.include_router(counteragent_types.router, prefix="/api")
app.include_router(devices.router, prefix="/api")
app.include_router(nomenclature.router, prefix="/api")
app.include_router(counteragents.router, prefix="/api")
app.include_router(dashboard.router, prefix="/api")
app.include_router(orders.router, prefix="/api")
app.include_router(reports.router, prefix="/api")
app.include_router(boards.router, prefix="/api")
app.include_router(notifications_api.router, prefix="/api")
app.include_router(intake.router, prefix="/api")
app.include_router(forgotten_api.router, prefix="/api")
app.include_router(quick_orders.router, prefix="/api")
app.include_router(checklist.router, prefix="/api")
app.include_router(order_files.router, prefix="/api")
app.include_router(salary.router, prefix="/api")
app.include_router(stock_documents.router, prefix="/api")
app.include_router(stock_remains.router, prefix="/api")
app.include_router(sales.router, prefix="/api")
app.include_router(tasks.router, prefix="/api")
app.include_router(day_notes.router, prefix="/api")
app.include_router(ideas.router, prefix="/api")
app.include_router(repair_prices.router, prefix="/api")
app.include_router(panic.router, prefix="/api")
app.include_router(part_requests.router, prefix="/api")
app.include_router(transactions.router, prefix="/api")
app.include_router(app_install.router, prefix="/api")
app.include_router(vpn_api.router, prefix="/api")
app.include_router(supplier_orders.router, prefix="/api")
