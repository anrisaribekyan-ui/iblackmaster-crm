import { setCurrentLocation, useCurrentLocation } from '../currentLocation'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRowLink } from '../components/rowLink'
import { Link } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import { useAuth } from '../auth'
import BarList from '../components/charts/BarList'
import ChartCard from '../components/charts/ChartCard'
import StatTile from '../components/charts/StatTile'
import HeroRevenue, { Ring } from '../components/charts/HeroRevenue'
import MyEarnings from '../components/MyEarnings'
import ForgottenBanner from '../components/ForgottenBanner'
import TimeChart from '../components/charts/TimeChart'
import { compact, count, dayShort, rub } from '../components/charts/format'
import StatusBadge from '../components/StatusBadge'
import MonthCompare from '../components/MonthCompare'

type Dashboard = {
  orders: { created: number; in_work: number; ready: number; closed: number | null }
  overdue: { id: number; number: string; deadline: string; status_name: string; status_color: string; master_name: string | null }[] | null
  finance: { income: string; expense: string; revenue: string; cash_registers: { id: number; name: string; cash_balance: string; bank_balance: string }[] } | null
  how_know: { name: string; count: number }[] | null
  masters: { employee_id: number; name: string; orders_in_work: number }[] | null
  trend: { day: string; created: number; closed: number | null; income: string | null; expense: string | null; revenue: string | null; profit: string | null }[]
  previous: { created: number; closed: number | null; income: string | null; revenue: string | null }
}
type Location = { id: number; name: string }
type Period = 'today' | 'yesterday' | 'week' | 'month' | 'prevmonth' | 'custom'

const PERIOD_LABELS: Record<Period, string> = { today: 'Сегодня', yesterday: 'Вчера', week: '7 дней', month: 'Этот месяц', prevmonth: 'Прошлый месяц', custom: 'Период' }
const PERIOD_NAMES: Record<Period, string> = { today: 'сегодня', yesterday: 'вчера', week: '7 дней', month: 'месяц', prevmonth: 'прошлый месяц', custom: 'период' }

const MOSCOW_OFFSET_MS = 3 * 60 * 60 * 1000

function moscowMidnightUtc(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m - 1, d) - MOSCOW_OFFSET_MS).toISOString()
}

function moscowNow(): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return { y: get('year'), m: get('month'), d: get('day') }
}

function periodRange(period: Period, customFrom: string, customTo: string): { from: string; to: string } | null {
  const { y, m, d } = moscowNow()
  if (period === 'today') return null
  if (period === 'yesterday') return { from: moscowMidnightUtc(y, m, d - 1), to: moscowMidnightUtc(y, m, d) }
  if (period === 'week') return { from: moscowMidnightUtc(y, m, d - 6), to: moscowMidnightUtc(y, m, d + 1) }
  if (period === 'month') return { from: moscowMidnightUtc(y, m, 1), to: moscowMidnightUtc(y, m, d + 1) }
  if (period === 'prevmonth') return { from: moscowMidnightUtc(y, m - 1, 1), to: moscowMidnightUtc(y, m, 1) }
  if (!customFrom || !customTo) return null
  const [fy, fm, fd] = customFrom.split('-').map(Number)
  const [ty, tm, td] = customTo.split('-').map(Number)
  return { from: moscowMidnightUtc(fy, fm, fd), to: moscowMidnightUtc(ty, tm, td + 1) }
}

function formatDate(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' }).format(date)
}

const dashKey = (query: string) => `crm_dash:${query}`
function readDash(query: string): Dashboard | null {
  try {
    const raw = localStorage.getItem(dashKey(query))
    return raw ? (JSON.parse(raw) as Dashboard) : null
  } catch {
    return null
  }
}
function writeDash(query: string, value: Dashboard) {
  try { localStorage.setItem(dashKey(query), JSON.stringify(value)) } catch { /* нет места или приватный режим */ }
}

export default function DashboardPage() {
  const rowLink = useRowLink()
  const { can, me } = useAuth()
  const canPeriod = can('dashboardOrderPeriodAccess')
  const [locations, setLocations] = useState<Location[]>([])
  const locationId = useCurrentLocation()
  const [period, setPeriod] = useState<Period>('today')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [data, setData] = useState<Dashboard | null>(() => readDash(''))
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    api.get<Location[]>('/locations').then(setLocations).catch(() => setLocations([]))
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams()
      if (locationId) params.set('location_id', locationId)
      const range = periodRange(period, customFrom, customTo)
      if (range && canPeriod) {
        params.set('date_from', range.from)
        params.set('date_to', range.to)
      }
      const query = params.toString()
      const cached = readDash(query)
      if (cached) setData(cached) // сразу показываем прошлую картину, свежие цифры придут следом
      const fresh = await api.get<Dashboard>(`/dashboard?${query}`)
      setData(fresh)
      writeDash(query, fresh)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось загрузить главную')
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [locationId, period, customFrom, customTo, canPeriod])

  useEffect(() => {
    void load()
  }, [load])

  const cashTotal = useMemo(() => {
    const registers = data?.finance?.cash_registers ?? []
    return registers.reduce((sum, r) => sum + Number(r.cash_balance) + Number(r.bank_balance), 0)
  }, [data])

  // Скелетон повторяет раскладку главной: когда придут цифры, блоки встают на те же места — страница не прыгает
  if (loading && !data) return (
    <section role="status" aria-label="Загрузка главной">
      <div className="mb-5 h-9 w-64 max-w-full rounded-md bg-line-soft" />
      <div className="mb-4 grid gap-3 md:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="h-[68px] rounded-xl border border-line bg-surface" />)}</div>
      <div className="mb-4 grid grid-cols-2 gap-3 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <div key={i} className="h-40 rounded-xl border border-line bg-surface" />)}</div>
      <div className="grid gap-4 xl:grid-cols-2">{[0, 1].map((i) => <div key={i} className="h-80 rounded-xl border border-line bg-surface" />)}</div>
    </section>
  )
  if (!data) return <section>{error && <p role="alert" className="text-danger">{error}</p>}</section>

  const { orders, trend, previous } = data
  const days = trend.map((t) => t.day)
  const last14 = trend.slice(-14)
  const hasMoney = data.finance !== null
  const hasClosed = orders.closed !== null
  const hasProfit = trend.some((t) => t.profit !== null)
  const periodName = canPeriod ? PERIOD_NAMES[period] : 'сегодня'

  return (
    <section className={loading ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
      <header className="mb-5 flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-[22px] font-bold leading-tight md:text-[26px]">{greeting()}{me?.short_name ? `, ${me.short_name.split(' ').slice(-1)[0]}` : ''}</h1>
        <label className="sr-only" htmlFor="dash-location">Локация</label>
          <select id="dash-location" className="h-9 rounded-md border border-line bg-surface px-3" value={locationId} onChange={(e) => setCurrentLocation(e.target.value)}>
            <option value="">Все локации</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        {canPeriod && (
          <div className="flex max-w-full flex-wrap items-end gap-2">
            <div className="flex h-9 max-w-full items-center overflow-x-auto rounded-md border border-line bg-surface p-0.5" role="group" aria-label="Период">
              {(Object.keys(PERIOD_NAMES) as Period[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={period === p}
                  className={`h-8 shrink-0 whitespace-nowrap rounded-[6px] px-2.5 text-[13px] ${period === p ? 'bg-ink font-semibold text-white' : 'font-medium text-ink-2 hover:bg-line-soft hover:text-ink'}`}
                  onClick={() => setPeriod(p)}
                >
                  {PERIOD_LABELS[p]}
                </button>
              ))}
            </div>
            {period === 'custom' && (
              <>
                <input type="date" aria-label="С" className="rounded-md border border-line bg-surface px-3 py-2" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
                <input type="date" aria-label="По" className="rounded-md border border-line bg-surface px-3 py-2" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
              </>
            )}
          </div>
        )}
      </header>

      {error && <p role="alert" className="mb-4 text-danger">{error}</p>}

      <QuickActions canCreate={can('createOrderAccess')} />
      <section aria-label="Рабочая смена" className="mb-4 overflow-hidden rounded-xl border border-line bg-surface">
        <header className="flex items-center justify-between gap-3 border-b border-line-soft px-4 py-3">
          <div><h2 className="text-base font-semibold">Рабочая смена</h2><p className="text-xs text-muted">Что требует внимания прямо сейчас</p></div>
          <Link className="shrink-0 text-sm font-medium text-accent-strong" to="/orders?tab=open">Все заказы →</Link>
        </header>
        <div className="grid grid-cols-2 divide-line-soft md:grid-cols-4 md:divide-x">
          <Link className="px-4 py-4 hover:bg-row-hover" to="/orders?tab=open">
            <p className="text-xs font-medium text-muted">Не выдано</p><p className="num mt-1 text-2xl font-semibold">{count(orders.in_work)}</p>
          </Link>
          <Link className="px-4 py-4 hover:bg-row-hover" to="/orders?tab=finish">
            <p className="text-xs font-medium text-muted">На выдачу</p><p className="num mt-1 text-2xl font-semibold text-success">{count(orders.ready)}</p>
          </Link>
          {data.overdue !== null && <Link className="px-4 py-4 hover:bg-row-hover" to="/orders?tab=open&overdue=true">
            <p className="text-xs font-medium text-muted">Просрочено</p><p className={`num mt-1 text-2xl font-semibold ${data.overdue.length ? 'text-danger' : 'text-ink'}`}>{data.overdue.length >= 20 ? '20+' : count(data.overdue.length)}</p>
          </Link>}
          <Link className="px-4 py-4 hover:bg-row-hover" to="/orders?tab=open&mine=true">
            <p className="text-xs font-medium text-muted">Мои заказы</p><p className="mt-2 text-sm font-semibold">Открыть →</p>
          </Link>
        </div>
      </section>
      <ForgottenBanner locationId={locationId} />
      <div className={data.overdue?.length ? "mb-4" : "hidden"}>        {data.overdue !== null && (
          <ChartCard title="Просроченные" subtitle={data.overdue.length ? `${data.overdue.length >= 20 ? 'Первые 20' : data.overdue.length} заказ(ов) после срока` : undefined}>
            {data.overdue.length === 0 ? (
              <p className="text-sm text-muted">Просроченных заказов нет 👍</p>
            ) : (
              <ul className="divide-y divide-line">
                {data.overdue.map((item) => (
                  <li key={item.id} {...rowLink(`/orders/${item.id}`)} className="-mx-2 flex cursor-pointer items-center justify-between gap-3 rounded px-2 py-2 text-sm hover:bg-canvas">
                    <Link className="font-medium text-accent hover:underline" to={`/orders/${item.id}`}>{item.number}</Link>
                    <span className="text-muted">{formatDate(item.deadline)}</span>
                    <StatusBadge name={item.status_name} color={item.status_color} />
                  </li>
                ))}
              </ul>
            )}
          </ChartCard>
        )}</div>
      {can('reportAccess') && hasProfit && <MonthCompare locationId={locationId} />}
      <MyEarnings />
      <div className="mb-4 grid grid-cols-2 gap-3 xl:grid-cols-4">
        {hasMoney && (
          <div className="col-span-2 xl:col-span-1">
            <HeroRevenue
              label={`Выручка, ${periodName}`}
              value={Number(data.finance!.revenue)}
              norm={revenueNorm(trend, canPeriod ? period : 'today', customFrom, customTo)}
              previous={previous.revenue === null ? null : Number(previous.revenue)}
              summary={daySummary(orders.ready, data.overdue?.length ?? null)}
            />
          </div>
        )}
        <StatTile label={`Принято заказов, ${periodName}`} value={orders.created} format={count} previous={previous.created} trend={last14.map((t) => t.created)} />
        {hasClosed && (
          <StatTile label={`Выдано, ${periodName}`} value={orders.closed!} format={count} previous={previous.closed} trend={last14.map((t) => t.closed ?? 0)} />
        )}
        <Link to="/orders" className="lift col-span-2 flex min-h-28 items-center justify-between gap-4 rounded-xl border border-line bg-surface p-4 xl:col-span-1">
          <div className="flex h-full flex-col justify-between">
            <p className="text-sm text-muted">Сейчас в работе</p>
            <div>
              <p className="num text-[28px] font-semibold leading-none">{count(orders.in_work)}</p>
              <p className="mt-2 text-xs text-muted">готово к выдаче: <strong className="num text-ink">{orders.ready}</strong></p>
            </div>
          </div>
          <div className="relative grid place-items-center">
            <Ring part={orders.ready} total={orders.in_work} size={72} />
            <span className="num absolute text-sm font-semibold">{orders.in_work ? Math.round((orders.ready / orders.in_work) * 100) : 0}%</span>
          </div>
        </Link>
      </div>

      <div className="mb-4 grid gap-4 xl:grid-cols-2">
        {hasMoney && (
          <ChartCard
            title={hasProfit ? 'Выручка и прибыль по дням' : 'Выручка по дням'}
            subtitle="Последние 30 дней: выданные заказы и продажи"
            table={{
              headers: hasProfit ? ['День', 'Выручка', 'Прибыль'] : ['День', 'Выручка'],
              rows: [...trend].reverse().map((t) => (hasProfit ? [dayShort(t.day), rub(Number(t.revenue)), rub(Number(t.profit))] : [dayShort(t.day), rub(Number(t.revenue))])),
            }}
          >
            <TimeChart
              kind="columns"
              days={days}
              label="Выручка и прибыль по дням за 30 дней"
              format={rub}
              axisFormat={compact}
              series={[
                { name: 'Выручка', color: 'var(--viz-1)', values: trend.map((t) => Number(t.revenue ?? 0)) },
                ...(hasProfit ? [{ name: 'Прибыль', color: 'var(--viz-2)', values: trend.map((t) => Number(t.profit ?? 0)) }] : []),
              ]}
            />
          </ChartCard>
        )}
        <ChartCard
          title="Заказы по дням"
          subtitle={hasClosed ? 'Последние 30 дней: сколько приняли и сколько выдали' : 'Последние 30 дней: сколько приняли'}
          table={{
            headers: hasClosed ? ['День', 'Принято', 'Выдано'] : ['День', 'Принято'],
            rows: [...trend].reverse().map((t) => (hasClosed ? [dayShort(t.day), t.created, t.closed ?? 0] : [dayShort(t.day), t.created])),
          }}
        >
          <TimeChart
            days={days}
            label="Принятые и выданные заказы по дням за 30 дней"
            format={count}
            series={[
              { name: 'Принято', color: 'var(--viz-1)', values: trend.map((t) => t.created) },
              ...(hasClosed ? [{ name: 'Выдано', color: 'var(--viz-2)', values: trend.map((t) => t.closed ?? 0) }] : []),
            ]}
          />
        </ChartCard>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {data.how_know !== null && (
          <ChartCard title="Откуда клиенты" subtitle={`Источники рекламы, ${periodName}`}>
            {data.how_know.length === 0 ? (
              <p className="text-sm text-muted">За период заказов с источником нет. Источник указывают при приёме заказа.</p>
            ) : (
              <BarList share format={count} items={data.how_know.map((h) => ({ key: h.name, name: h.name, value: h.count }))} />
            )}
          </ChartCard>
        )}

        {data.masters !== null && (
          <ChartCard title="Загрузка мастеров" subtitle="Незакрытые заказы сейчас">
            {data.masters.length === 0 ? (
              <p className="text-sm text-muted">Незакрытых заказов у мастеров нет.</p>
            ) : (
              <BarList format={(v) => `${count(v)} в работе`} items={data.masters.map((m) => ({ key: m.employee_id, name: m.name, value: m.orders_in_work }))} />
            )}
          </ChartCard>
        )}

        {data.finance !== null && (
          <ChartCard title="Деньги в кассах" subtitle="Остаток сейчас">
            <p className="mb-3 text-3xl font-semibold">{rub(cashTotal)}</p>
            <ul className="divide-y divide-line text-sm">
              {data.finance.cash_registers.map((r) => (
                <li key={r.id} className="flex items-baseline justify-between gap-3 py-2">
                  <span className="truncate">{r.name}</span>
                  <span className="num shrink-0 font-medium">{rub(Number(r.cash_balance) + Number(r.bank_balance))}</span>
                </li>
              ))}
            </ul>
          </ChartCard>
        )}


      </div>
    </section>
  )
}



/** Обычная выручка за период: средняя за день по прошедшим дням графика (без сегодняшнего) × длина периода. */
function revenueNorm(trend: Dashboard['trend'], period: Period, customFrom: string, customTo: string): number | null {
  const past = trend.slice(0, -1).map((t) => Number(t.revenue ?? 0))
  const worked = past.filter((v) => v > 0)
  if (worked.length < 3) return null
  const avg = past.reduce((a, b) => a + b, 0) / past.length
  let days = 1
  if (period === 'week') days = 7
  else if (period === 'month') days = moscowNow().d
  else if (period === 'prevmonth') { const n = moscowNow(); days = new Date(Date.UTC(n.y, n.m - 1, 0)).getUTCDate() }
  else if (period === 'custom') {
    if (!customFrom || !customTo) return null
    days = Math.round((Date.parse(customTo) - Date.parse(customFrom)) / 86_400_000) + 1
  }
  return avg * days
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10
  const m100 = n % 100
  if (m10 === 1 && m100 !== 11) return one
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few
  return many
}

function daySummary(ready: number, overdue: number | null): string {
  const parts = [`${ready} ${plural(ready, 'готов', 'готовы', 'готовы')} к выдаче`]
  if (overdue !== null) parts.push(overdue ? `${overdue} ${plural(overdue, 'просрочен', 'просрочены', 'просрочены')}` : 'просрочек нет')
  return parts.join(' · ')
}

/** Плитки главных действий дня: на компьютере — сразу под заголовком, на телефоне их дублирует «+». */
function QuickActions({ canCreate }: { canCreate: boolean }) {
  const tile = 'lift group flex items-center gap-3 rounded-xl border border-line bg-surface p-3 hover:border-ink/30 active:scale-[0.99]'
  return (
    <div className="mb-4 hidden gap-3 md:grid md:grid-cols-3">
      {canCreate && (
        <Link to="/orders/new" className="lift group flex items-center gap-3 rounded-xl bg-rail p-3 text-white active:scale-[0.99]">
          <span className="grid h-10 w-10 place-items-center rounded-lg bg-accent text-xl">+</span>
          <span><b className="block font-semibold">Новый заказ</b><small className="text-white/60">принять устройство · N</small></span>
        </Link>
      )}
      <Link to="/sales" className={tile}>
        <span className="grid h-10 w-10 place-items-center rounded-lg bg-canvas text-lg">₽</span>
        <span><b className="block font-semibold">Продажа</b><small className="text-muted">плитки ходовых товаров · P</small></span>
      </Link>
      <Link to="/sales?quick=1" className={tile}>
        <span className="grid h-10 w-10 place-items-center rounded-lg bg-canvas text-xl">+</span>
        <span><b className="block font-semibold">Своя позиция</b><small className="text-muted">название, себестоимость, цена</small></span>
      </Link>
    </div>
  )
}


function greeting(): string {
  const hour = Number(new Date().toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Europe/Moscow' }))
  if (hour < 5) return 'Доброй ночи'
  if (hour < 12) return 'Доброе утро'
  if (hour < 18) return 'Добрый день'
  return 'Добрый вечер'
}
