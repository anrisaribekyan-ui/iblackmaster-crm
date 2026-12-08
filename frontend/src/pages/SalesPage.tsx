import { getCurrentLocation, setCurrentLocation, useCurrentLocation } from '../currentLocation'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import { useAuth } from '../auth'
import CatalogPicker from '../components/CatalogPicker'
import Modal from '../components/Modal'
import { confirmDialog } from '../components/dialogs'
import { escapeHtml, openPrint } from '../print'
import { formatDateTime, inputClass, money, qty, retailPrice, useLocationsAndRegisters, type CashRegisterRef, type CatalogItem } from './shared'
import Skeleton from '../components/Skeleton'

/** Строка чека: из справочника (nomenclatureId) или свободная — название + себестоимость руками. */
type Line = {
  key: string
  nomenclatureId: number | null
  name: string
  isWork: boolean
  quantity: string
  price: string
  discount?: string // скидка на всю строку, ₽
  cost: string // себестоимость единицы: для свободной позиции — вводят, для товара без остатка — из справочника
  stock: number | null // остаток на складе (для товара из справочника)
}
type Top = { key: string; nomenclature_id: number | null; name: string; is_work: boolean; price: string; purchase_price: string; count: number; stock: string | null }
type PayOption = { id: string; registerId: number; isBank: boolean; label: string }
type Payment = { cash_register_id: string; amount: string; is_bank: boolean }
type SaleRow = { id: number; number: string; date: string; created_at?: string; retrospective?: boolean; total_price: string; paid: string; counteragent: string | null; seller: string | null }
type SaleDetail = SaleRow & {
  salary?: { employee: string; kind: string; amount: string; details: { base?: string; from?: number | string; percent?: number | string } | null }[]
  positions: { id: number; name: string; is_work: boolean; quantity: string; sold_price: string; returned_quantity: string }[]
  payments?: { id?: number; author?: string | null; balance_after?: string; amount: string; method: 'cash' | 'bank'; register: string; register_id?: number }[]
}
const payMethod = (method: string) => (method === 'bank' ? 'Безнал' : 'Наличные')

const DISCOUNTS = [0, 5, 10, 15]

function payOptions(registers: CashRegisterRef[]): PayOption[] {
  // Сначала кассы своей точки (наличные — первыми), потом общие: терминал, перевод
  const sorted = [...registers].sort((a, b) => Number(a.location_id === null) - Number(b.location_id === null))
  return sorted.flatMap((r) => [
    ...(r.accepts_cash ? [{ id: `${r.id}:cash`, registerId: r.id, isBank: false, label: r.location_id === null ? r.name : 'Наличные' }] : []),
    ...(r.accepts_bank ? [{ id: `${r.id}:bank`, registerId: r.id, isBank: true, label: r.location_id === null ? r.name : `${r.name} · безнал` }] : []),
  ])
}

const remember = (key: string, value?: string): string | null => {
  try {
    if (value === undefined) return localStorage.getItem(key)
    localStorage.setItem(key, value)
  } catch { /* приватный режим — не страшно */ }
  return null
}

export default function SalesPage() {
  const { can } = useAuth()
  const { locations, registers } = useLocationsAndRegisters()
  const [params, setParams] = useSearchParams()
  const [locationId, setLocationId] = useState(() => getCurrentLocation() || remember('sale:location') || '')
  const [storeId, setStoreId] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [top, setTop] = useState<Top[] | null>(null)
  const [discount, setDiscount] = useState(0) // %
  const [discountSum, setDiscountSum] = useState('')
  const [payId, setPayId] = useState('')
  const [tip, setTip] = useState('')
  const [split, setSplit] = useState(false)
  const [payments, setPayments] = useState<Payment[]>([])
  const [showBuyer, setShowBuyer] = useState(false)
  const [phone, setPhone] = useState('')
  const [buyer, setBuyer] = useState<{ id: number; name: string } | null>(null)
  const [error, setError] = useState('')
  const [done, setDone] = useState<{ id: number; number: string; total: number; debt: number; tip: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [history, setHistory] = useState<SaleRow[] | null>(null)
  const [historyTotal, setHistoryTotal] = useState(0)
  const [month, setMonth] = useState('') // '' — все чеки, иначе 2026-09
  const [viewing, setViewing] = useState<SaleDetail | null>(null)
  const [quick, setQuick] = useState(params.get('quick') === '1')
  const [creating, setCreating] = useState<string | null>(null)
  // ?open=15 — сразу показать чек (ссылка из карточки товара)
  useEffect(() => {
    const id = Number(params.get('open'))
    if (id) void api.get<SaleDetail>(`/sales/${id}`).then(setViewing).catch(() => undefined)
  }, [params])

  // Переключили локацию в шапке — продажа открывается на ней
  const globalLocation = useCurrentLocation()
  useEffect(() => {
    if (globalLocation && globalLocation !== locationId) {
      setLocationId(globalLocation)
      setLines([])
      setSplit(false)
      setTop(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globalLocation])

  // Точка: запомненная, иначе первая
  useEffect(() => {
    if (!locations.length) return
    const current = locations.find((l) => String(l.id) === locationId) ?? locations[0]
    if (String(current.id) !== locationId) setLocationId(String(current.id))
    setStoreId((s) => (current.stores.some((st) => String(st.id) === s) ? s : String(current.stores.find((st) => st.is_default)?.id ?? current.stores[0]?.id ?? '')))
  }, [locations, locationId])

  const localRegisters = useMemo(() => registers.filter((r) => r.location_id === null || String(r.location_id) === locationId), [registers, locationId])
  const options = useMemo(() => payOptions(localRegisters), [localRegisters])
  useEffect(() => {
    if (!options.length) return
    const saved = remember(`sale:pay:${locationId}`)
    setPayId((cur) => (options.some((o) => o.id === cur) ? cur : options.find((o) => o.id === saved)?.id ?? options[0].id))
  }, [options, locationId])

  const loadHistory = useCallback(async () => {
    if (!locationId) return
    try {
      const r = await api.get<{ items: SaleRow[]; total: number }>(`/sales?location_id=${locationId}${month ? `&month=${month}` : ''}`)
      setHistory(r.items)
      setHistoryTotal(r.total)
    } catch {
      setHistory([])
      setHistoryTotal(0)
    }
  }, [locationId, month])
  // Чеки старше первых 50 подгружаем по кнопке «Показать ещё»
  const loadMoreHistory = async () => {
    if (!locationId || !history) return
    const page = Math.floor(history.length / 50) + 1
    try {
      const r = await api.get<{ items: SaleRow[] }>(`/sales?location_id=${locationId}&page=${page}${month ? `&month=${month}` : ''}`)
      setHistory((cur) => [...(cur ?? []), ...r.items.filter((x) => !(cur ?? []).some((c) => c.id === x.id))])
    } catch {
      /* оставляем то, что уже загружено */
    }
  }
  const monthOptions = Array.from({ length: 40 }, (_, i) => {
    const d = new Date()
    d.setDate(1)
    d.setMonth(d.getMonth() - i)
    const value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    return { value, label: d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' }) }
  })
  const loadTop = useCallback(async () => {
    if (!locationId || !storeId) return
    try {
      setTop(await api.get<Top[]>(`/sales/top?location_id=${locationId}&store_id=${storeId}&limit=11`))
    } catch {
      setTop([])
    }
  }, [locationId, storeId])
  useEffect(() => { void loadHistory() }, [loadHistory])
  useEffect(() => { void loadTop() }, [loadTop])

  const lineNet = (l: Line) => Math.max(0, Number(l.quantity || 0) * Number(l.price || 0) - Number(l.discount || 0))
  const gross = lines.reduce((sum, l) => sum + lineNet(l), 0)
  const total = Math.max(0, Math.round(gross - Math.round((gross * discount) / 100) - Number(discountSum || 0)))
  const cost = lines.reduce((sum, l) => sum + Number(l.quantity || 0) * Number(l.cost || 0), 0)
  const paidSum = split ? payments.reduce((sum, p) => sum + Number(p.amount || 0), 0) : total
  const canSeeCost = can('marginPriceAccess')

  const addLine = (line: Omit<Line, 'key' | 'quantity'> & { quantity?: string }) => {
    setDone(null)
    setError('')
    setLines((cur) => {
      const same = cur.findIndex((l) => (line.nomenclatureId ? l.nomenclatureId === line.nomenclatureId : !l.nomenclatureId && l.name.toLowerCase() === line.name.toLowerCase() && l.price === line.price))
      if (same >= 0) return cur.map((l, i) => (i === same ? { ...l, quantity: String(Number(l.quantity || 0) + Number(line.quantity || 1)) } : l))
      return [...cur, { ...line, quantity: line.quantity ?? '1', key: `${Date.now()}-${Math.random()}` }]
    })
  }

  const findBuyer = async () => {
    setError('')
    try {
      const found = await api.get<{ id: number; name: string } | null>(`/counteragents/by-phone?phone=${encodeURIComponent(phone)}`)
      if (found) setBuyer(found)
      else setError('Покупатель с таким телефоном не найден')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось найти покупателя')
    }
  }

  const startSplit = () => {
    const option = options.find((o) => o.id === payId) ?? options[0]
    setSplit(true)
    setPayments(option ? [{ cash_register_id: String(option.registerId), is_bank: option.isBank, amount: String(total) }] : [])
  }

  const submit = async () => {
    setError('')
    if (lines.length === 0) {
      setError('Чек пустой — нажмите на плитку или найдите товар')
      return
    }
    const option = options.find((o) => o.id === payId)
    const pays = split
      ? payments.filter((p) => Number(p.amount) > 0).map((p) => ({ ...p, cash_register_id: Number(p.cash_register_id) }))
      : option && total > 0 ? [{ cash_register_id: option.registerId, is_bank: option.isBank, amount: String(total) }] : []
    setBusy(true)
    try {
      const sale = await api.post<{ id: number; number: string; debt: string; total_price: string }>('/sales', {
        location_id: Number(locationId),
        store_id: Number(storeId),
        counteragent_id: buyer?.id ?? null,
        discount_percent: String(discount),
        discount_sum: discountSum || '0',
        positions: lines.map((l) => {
          const short = !l.isWork && l.nomenclatureId !== null && (l.stock ?? 0) < Number(l.quantity || 0)
          return {
            nomenclature_id: l.nomenclatureId,
            name: l.nomenclatureId ? undefined : l.name,
            is_work: l.isWork,
            quantity: l.quantity,
            price: l.price || '0',
            ...(Number(l.discount) > 0 ? { discount: l.discount } : {}),
            ...(l.nomenclatureId === null ? { purchase_price: l.cost || '0' } : {}),
            ...(short ? { no_stock: true, purchase_price: l.cost || '0' } : {}),
          }
        }),
        payments: pays,
      })
      if (option && !split) remember(`sale:pay:${locationId}`, option.id)
      let tipNote = ''
      if (Number(tip) > 0) {
        const tipOption = option ?? options.find((o) => String(o.registerId) === String(pays[0]?.cash_register_id) && o.isBank === pays[0]?.is_bank) ?? options[0]
        try {
          await api.post(`/sales/${sale.id}/tips`, { cash_register_id: tipOption.registerId, is_bank: tipOption.isBank, amount: tip })
          tipNote = tip
        } catch (e) {
          setError(`Чек пробит, но чаевые не приняты: ${e instanceof ApiError ? e.message : 'ошибка'}. Примите их в карточке чека.`)
        }
      }
      setTip('')
      setDone({ id: sale.id, number: sale.number, total: Number(sale.total_price), debt: Number(sale.debt), tip: Number(tipNote) || 0 })
      try { navigator.vibrate?.(15) } catch { /* не все телефоны умеют */ }
      setLines([])
      setPayments([])
      setSplit(false)
      setDiscount(0)
      setDiscountSum('')
      setBuyer(null)
      setPhone('')
      setShowBuyer(false)
      void loadHistory()
      void loadTop()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось пробить чек')
    } finally {
      setBusy(false)
    }
  }

  const stores = locations.find((l) => String(l.id) === locationId)?.stores ?? []
  const today = new Date().toDateString()
  const todaySales = (history ?? []).filter((s) => new Date(s.date).toDateString() === today)
  const closeQuick = () => {
    setQuick(false)
    if (params.get('quick')) setParams({}, { replace: true })
  }

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-bold leading-tight md:text-[26px]">Продажи</h1>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Точка" className="rounded-md border border-line bg-surface px-3 py-2 text-sm" value={locationId} onChange={(e) => {
            setLocationId(e.target.value)
            remember('sale:location', e.target.value)
            setCurrentLocation(e.target.value)
            setLines([])
            setSplit(false)
            setTop(null)
          }}>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          {stores.length > 1 && (
            <select aria-label="Склад" className="rounded-md border border-line bg-surface px-3 py-2 text-sm" value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="grid content-start gap-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
            <button
              type="button"
              onClick={() => setQuick(true)}
              className="lift flex min-h-24 flex-col justify-between rounded-xl bg-ink p-3 text-left text-white shadow-sm active:scale-[0.98] hover:opacity-90"
            >
              <span className="grid h-8 w-8 place-items-center rounded-full bg-accent text-xl leading-none">+</span>
              <span className="font-medium leading-tight">Своя позиция<small className="block font-normal text-white/60">название, себестоимость, цена</small></span>
            </button>
            {top === null
              ? Array.from({ length: 5 }, (_, i) => <div key={i} className="min-h-24 animate-pulse rounded-xl border border-line bg-surface" />)
              : top.map((t) => {
                const stock = t.stock === null ? null : Number(t.stock)
                const inCart = lines.find((l) => (t.nomenclature_id ? l.nomenclatureId === t.nomenclature_id : !l.nomenclatureId && l.name === t.name))
                return (
                  <button
                    key={t.key}
                    type="button"
                    title={`Пробивали ${t.count} раз за 90 дней`}
                    onClick={() => addLine({ nomenclatureId: t.nomenclature_id, name: t.name, isWork: t.is_work, price: String(Number(t.price)), cost: String(Number(t.purchase_price)), stock })}
                    className={`lift relative flex min-h-24 flex-col justify-between rounded-xl border bg-surface p-3 text-left shadow-sm active:scale-[0.98] hover:border-ink/40 ${inCart ? 'border-accent ring-1 ring-accent' : 'border-line'}`}
                  >
                    {inCart && <span className="absolute right-2 top-2 grid h-6 min-w-6 place-items-center rounded-full bg-accent px-1.5 text-xs font-semibold text-white num">{qty(inCart.quantity)}</span>}
                    <span className="break-words pr-6 text-sm leading-snug">{t.name}</span>
                    <span className="mt-2 flex items-end justify-between gap-2">
                      <strong className="num text-lg leading-none">{money(t.price)}</strong>
                      {stock !== null && <small className={`text-xs ${stock > 0 ? 'text-muted' : 'text-danger'}`}>{stock > 0 ? `${qty(stock)} шт` : 'нет'}</small>}
                    </span>
                  </button>
                )
              })}
          </div>
          {top !== null && top.length === 0 && (
            <p className="-mt-2 text-sm text-muted">Здесь появятся плитки того, что пробивают чаще всего, — после первых продаж.</p>
          )}

          <div className="rounded-xl border border-line bg-surface p-4">
            <CatalogPicker
              locationId={locationId}
              onCreate={(name) => setCreating(name)}
              onPick={(item) => addLine({
                nomenclatureId: item.id,
                name: item.name,
                isWork: item.is_work,
                price: String(Number(retailPrice(item))),
                cost: String(Number(item.purchase_price ?? 0)),
                stock: item.is_work ? null : Number(item.stock_quantity ?? 0),
              })}
            />
            {lines.length === 0 ? (
              <p className="mt-4 text-sm text-muted">Чек пустой. Нажмите на плитку, найдите товар или добавьте свою позицию.</p>
            ) : (
              <ul className="mt-3 divide-y divide-line">
                {lines.map((line, i) => {
                  const short = !line.isWork && line.nomenclatureId !== null && (line.stock ?? 0) < Number(line.quantity || 0)
                  const set = (patch: Partial<Line>) => setLines((cur) => cur.map((l, j) => (j === i ? { ...l, ...patch } : l)))
                  return (
                    <li key={line.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5">
                      <div className="min-w-0">
                        <p className="break-words">{line.name}</p>
                        <p className="text-xs text-muted">
                          {line.nomenclatureId === null ? 'своя позиция' : line.isWork ? 'работа' : short ? <span className="text-warning">на складе {qty(line.stock)} — продам без списания</span> : `на складе ${qty(line.stock)}`}
                          {canSeeCost && !line.isWork && Number(line.cost) > 0 && ` · себест. ${money(line.cost)}`}
                        </p>
                      </div>
                      <button type="button" className="row-span-2 grid h-9 w-9 place-items-center rounded-md text-xl text-muted hover:bg-canvas hover:text-danger" onClick={() => setLines((cur) => cur.filter((_, j) => j !== i))} aria-label="Убрать">×</button>
                      <div className="flex items-center gap-2">
                        <div className="flex items-center rounded-md border border-line">
                          <button type="button" className="h-9 w-9 text-lg text-muted hover:text-ink" aria-label="Меньше" onClick={() => set({ quantity: String(Math.max(1, Number(line.quantity || 1) - 1)) })}>−</button>
                          <input aria-label="Количество" className="h-9 w-12 bg-transparent text-center num outline-none" inputMode="decimal" value={line.quantity} onChange={(e) => set({ quantity: e.target.value.replace(',', '.') })} />
                          <button type="button" className="h-9 w-9 text-lg text-muted hover:text-ink" aria-label="Больше" onClick={() => set({ quantity: String(Number(line.quantity || 0) + 1) })}>+</button>
                        </div>
                        <span className="text-muted">×</span>
                        <input aria-label="Цена" className="h-9 w-24 rounded-md border border-line bg-surface px-2 text-right num disabled:opacity-60" inputMode="numeric" value={line.price}
                          disabled={line.nomenclatureId !== null && !can('discountSaleAccess') && !can('setPriceAccess')}
                          onChange={(e) => set({ price: e.target.value.replace(/[^\d]/g, '') })} />
                        <span className="ml-auto whitespace-nowrap num font-medium">{money(lineNet(line))}</span>
                      </div>
                      {canSeeCost && short && !line.isWork && (
                        <label className="col-span-full flex items-center justify-end gap-2 text-xs text-muted">Себестоимость, ₽
                          <input aria-label="Себестоимость" className="h-8 w-24 rounded-md border border-line bg-surface px-2 text-right num" inputMode="numeric" value={line.cost}
                            onChange={(e) => set({ cost: e.target.value.replace(/[^\d]/g, '') })} />
                        </label>
                      )}
                      {can('discountSaleAccess') && (
                        <label className="col-span-full flex items-center justify-end gap-2 text-xs text-muted">Скидка на позицию, ₽
                          <input aria-label="Скидка на позицию" className="h-8 w-24 rounded-md border border-line bg-surface px-2 text-right num" inputMode="numeric" placeholder="0" value={line.discount ?? ''}
                            onChange={(e) => set({ discount: e.target.value.replace(/[^\d]/g, '') })} />
                        </label>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>

        <aside className="grid content-start gap-4 self-start rounded-xl border border-line bg-surface p-4 lg:sticky lg:top-4">
          <div>
            <p className="mb-2 text-sm font-semibold text-ink">Оплата</p>
            {split ? (
              <div className="grid gap-2">
                {payments.map((p, i) => (
                  <div key={i} className="grid grid-cols-[1fr_90px_auto] gap-1">
                    <select className={inputClass} value={`${p.cash_register_id}:${p.is_bank ? 'bank' : 'cash'}`}
                      onChange={(e) => {
                        const [id, kind] = e.target.value.split(':')
                        setPayments((cur) => cur.map((x, j) => (j === i ? { ...x, cash_register_id: id, is_bank: kind === 'bank' } : x)))
                      }}>
                      {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                    </select>
                    <input className={`${inputClass} text-right num`} inputMode="numeric" value={p.amount}
                      onChange={(e) => setPayments((cur) => cur.map((x, j) => (j === i ? { ...x, amount: e.target.value.replace(/[^\d]/g, '') } : x)))} />
                    <button className="px-1 text-danger" onClick={() => setPayments((cur) => cur.filter((_, j) => j !== i))} aria-label="Убрать оплату">×</button>
                  </div>
                ))}
                <div className="flex justify-between text-sm">
                  <button className="text-accent" onClick={() => {
                    const o = options.find((x) => x.id !== payId) ?? options[0]
                    if (o) setPayments((cur) => [...cur, { cash_register_id: String(o.registerId), is_bank: o.isBank, amount: String(Math.max(0, total - paidSum)) }])
                  }}>+ ещё оплата</button>
                  <button className="text-muted" onClick={() => setSplit(false)}>одним способом</button>
                </div>
                {Math.abs(paidSum - total) > 0 && (
                  <p className="text-sm text-muted">{paidSum < total ? `Не хватает ${money(total - paidSum)}${buyer ? ' — уйдёт в долг' : ''}` : `Больше суммы на ${money(paidSum - total)}`}</p>
                )}
              </div>
            ) : (
              <div className="grid gap-1.5">
                <div className="grid grid-cols-2 gap-1.5">
                  {options.map((o) => (
                    <button key={o.id} type="button" onClick={() => setPayId(o.id)}
                      className={`min-h-11 rounded-lg border px-2 py-2 text-sm leading-tight transition ${payId === o.id ? 'border-ink bg-ink text-white' : 'border-line hover:border-ink/40'}`}>
                      {o.label}
                    </button>
                  ))}
                </div>
                <button className="justify-self-start text-sm text-muted hover:text-ink" onClick={startSplit}>Разделить оплату / в долг</button>
              </div>
            )}
          </div>

          {can('operationCashRegisterAccess') && (
            <label className="grid gap-1 text-sm">
              <span className="font-semibold text-ink">Чаевые, ₽ <span className="font-normal text-muted">· половина продавцу в зарплату, половина в кассе</span></span>
              <input className={`${inputClass} num w-40`} type="number" min="0" inputMode="numeric" placeholder="0" value={tip} onChange={(e) => setTip(e.target.value)} />
            </label>
          )}

          {can('discountSaleAccess') && (
            <div>
              <p className="mb-2 text-sm font-semibold text-ink">Скидка</p>
              <div className="flex flex-wrap gap-1.5">
                {DISCOUNTS.map((d) => (
                  <button key={d} type="button" onClick={() => { setDiscount(d); setDiscountSum('') }}
                    className={`h-9 rounded-lg border px-3 text-sm ${discount === d && !discountSum ? 'border-ink bg-ink text-white' : 'border-line hover:border-ink/40'}`}>
                    {d === 0 ? 'Нет' : `${d}%`}
                  </button>
                ))}
                <input aria-label="Скидка в рублях" placeholder="₽" inputMode="numeric" value={discountSum}
                  onChange={(e) => { setDiscountSum(e.target.value.replace(/[^\d]/g, '')); setDiscount(0) }}
                  className={`h-9 w-20 rounded-lg border px-2 text-right text-sm num ${discountSum ? 'border-ink' : 'border-line'} bg-surface`} />
              </div>
            </div>
          )}

          <div>
            {buyer ? (
              <div className="flex items-center justify-between rounded-md border border-line px-3 py-2 text-sm">{buyer.name}<button className="text-muted" aria-label="Убрать покупателя" onClick={() => setBuyer(null)}>×</button></div>
            ) : showBuyer ? (
              <div className="flex gap-1">
                <input autoFocus className={inputClass} type="tel" placeholder="Телефон покупателя" value={phone} onChange={(e) => setPhone(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void findBuyer()} />
                <button className="rounded-md border border-line px-2" onClick={() => void findBuyer()}>Найти</button>
              </div>
            ) : (
              <button className="text-sm text-muted hover:text-ink" onClick={() => setShowBuyer(true)}>+ Покупатель (необязательно)</button>
            )}
          </div>

          <div className="border-t border-line pt-3">
            {gross !== total && <p className="flex justify-between text-sm text-muted"><span>Без скидки</span><span className="num line-through">{money(gross)}</span></p>}
            <p className="flex items-baseline justify-between"><span className="text-muted">Итого</span><strong className="num text-2xl">{money(total)}</strong></p>
            {canSeeCost && lines.length > 0 && <p className="mt-0.5 text-right text-xs text-muted">прибыль {money(total - cost)}</p>}
          </div>

          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <button disabled={busy || lines.length === 0} className="min-h-12 rounded-lg bg-accent px-4 py-3 text-base font-semibold text-accent-ink shadow-sm transition active:scale-[0.99] disabled:opacity-50" onClick={() => void submit()}>
            {busy ? 'Пробиваем…' : lines.length ? `Пробить ${money(total)}` : 'Пробить чек'}
          </button>
          {done && (
            <div role="status" key={done.id} className="pop-in rounded-lg bg-success/10 p-3 text-sm">
              <p className="font-medium text-success">✓ Чек {done.number} на {money(done.total)} пробит</p>
              {done.tip > 0 && <p className="text-muted">Чаевые {money(done.tip)} · всего принято {money(done.total + done.tip)}</p>}
              {done.debt > 0 && <p className="text-muted">Долг покупателя {money(done.debt)}</p>}
              <button className="mt-1 text-accent" onClick={() => void api.get<SaleDetail>(`/sales/${done.id}`).then(setViewing)}>Открыть / печать</button>
            </div>
          )}
        </aside>
      </div>

      <div className="mb-3 mt-8 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-medium">История чеков{historyTotal > 0 && <span className="ml-2 text-sm font-normal text-muted">{historyTotal.toLocaleString('ru-RU')} шт.</span>}</h2>
        <select value={month} onChange={(e) => setMonth(e.target.value)} className="rounded-md border border-line bg-surface px-2 py-1.5 text-sm" aria-label="Месяц">
          <option value="">Все месяцы</option>
          {monthOptions.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
        {todaySales.length > 0 && <p className="text-sm text-muted">Сегодня {todaySales.length} чек. на <span className="num text-ink">{money(todaySales.reduce((s, x) => s + Number(x.total_price), 0))}</span></p>}
      </div>
      {history === null ? <Skeleton /> : history.length === 0 ? (
        <p className="rounded-xl border border-line bg-surface p-4 text-muted">Чеков в этой точке ещё нет.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-left text-sm">
            <thead className="bg-head">
              <tr><th className="px-3 py-2 font-medium">Чек</th><th className="px-3 py-2 font-medium">Дата</th><th className="hidden px-3 py-2 font-medium sm:table-cell">Покупатель</th><th className="hidden px-3 py-2 font-medium sm:table-cell">Продавец</th><th className="px-3 py-2 text-right font-medium">Сумма</th><th className="hidden px-3 py-2 text-right font-medium sm:table-cell">Оплачено</th></tr>
            </thead>
            <tbody>
              {history.map((s) => (
                <tr key={s.id} className="cursor-pointer border-t border-line-soft hover:bg-canvas" onClick={() => void api.get<SaleDetail>(`/sales/${s.id}`).then(setViewing)}>
                  <td className="px-3 py-2 font-medium text-accent">{s.number}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{formatDateTime(s.date)}{s.retrospective && <small className="block whitespace-normal font-medium text-amber-600">Задним числом{s.created_at ? ` · внесено ${formatDateTime(s.created_at)}` : ''}</small>}</td>
                  <td className="hidden px-3 py-2 sm:table-cell">{s.counteragent ?? '—'}</td>
                  <td className="hidden px-3 py-2 sm:table-cell">{s.seller ?? '—'}</td>
                  <td className="px-3 py-2 text-right num">{money(s.total_price)}</td>
                  <td className={`hidden px-3 py-2 text-right num sm:table-cell ${Number(s.paid) < Number(s.total_price) ? 'text-danger' : ''}`}>{money(s.paid)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {history !== null && history.length < historyTotal && (
        <button type="button" onClick={() => void loadMoreHistory()} className="mt-3 w-full rounded-xl border border-line bg-surface py-2.5 text-sm font-medium hover:bg-canvas">
          Показать ещё (осталось {historyTotal - history.length})
        </button>
      )}

      {/* Телефон: итог и «Пробить» всегда под пальцем, над нижним меню — не надо листать до кнопки */}
      {lines.length > 0 && (
        <div className="fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+3.6rem)] z-30 px-3 pb-2 lg:hidden">
          <div className="pop-in flex items-center gap-3 rounded-2xl bg-rail p-2 pl-4 text-white shadow-xl">
            <div className="min-w-0 flex-1 leading-tight">
              <p className="num text-lg font-semibold">{money(total)}</p>
              {error && <p className="truncate text-xs text-[#ff8a72]">{error}</p>}
              <p className="truncate text-xs text-white/60">{lines.reduce((s2, l) => s2 + Number(l.quantity || 0), 0)} поз. · {split ? 'раздельная оплата' : options.find((o) => o.id === payId)?.label ?? '—'}</p>
            </div>
            <button disabled={busy} onClick={() => void submit()} className="rounded-xl bg-accent px-5 py-3 font-semibold text-accent-ink disabled:opacity-60">
              {busy ? '…' : 'Пробить'}
            </button>
          </div>
        </div>
      )}
      {lines.length > 0 && <div className="h-20 lg:hidden" aria-hidden />}

      {quick && (
        <QuickItemModal
          suggestions={(top ?? []).filter((t) => t.nomenclature_id === null).map((t) => t.name)}
          canSeeCost={canSeeCost}
          onClose={closeQuick}
          onAdd={(item) => {
            addLine({ nomenclatureId: null, name: item.name, isWork: false, price: item.price, cost: item.cost, stock: null, quantity: item.quantity })
            closeQuick()
          }}
        />
      )}
      {creating !== null && (
        <NewProductModal
          initialName={creating}
          canSeeCost={canSeeCost}
          onClose={() => setCreating(null)}
          onCreated={(item) => {
            addLine({ nomenclatureId: item.id, name: item.name, isWork: item.is_work, price: String(Number(retailPrice(item))), cost: String(Number(item.purchase_price ?? 0)), stock: item.is_work ? null : 0 })
            setCreating(null)
          }}
        />
      )}
      {viewing && (
        <SaleModal sale={viewing} registers={localRegisters} canReturn={can('saleReturnAccess')} canChangePay={can('changeTransactionAccess') && can('operationCashRegisterAccess')}
          onClose={() => setViewing(null)} onReturned={() => { setViewing(null); void loadHistory() }} />
      )}
    </section>
  )
}

/** Новый товар прямо из чека: название, себестоимость и цена. Попадает в справочник и в чек. */
function NewProductModal({ initialName, canSeeCost, onClose, onCreated }: {
  initialName: string
  canSeeCost: boolean
  onClose: () => void
  onCreated: (item: CatalogItem) => void
}) {
  const [name, setName] = useState(initialName)
  const [isWork, setIsWork] = useState(false)
  const [cost, setCost] = useState('')
  const [price, setPrice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const priceRef = useRef<HTMLInputElement>(null)
  const profit = Number(price || 0) - Number(cost || 0)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim()) return setError('Как называется?')
    if (!price) return setError('Укажите цену продажи')
    setBusy(true)
    setError('')
    try {
      const types = await api.get<{ id: number; name: string }[]>('/price-types')
      const retail = types.find((t) => t.name === 'Розничная') ?? types[0]
      const item = await api.post<CatalogItem>('/nomenclature', {
        name: name.trim(),
        is_work: isWork,
        purchase_price: cost || '0',
        prices: retail ? [{ price_type_id: retail.id, price }] : [],
      })
      onCreated(item)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось создать товар')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Новый товар" onClose={onClose}>
      <form className="grid gap-3" onSubmit={(e) => void submit(e)}>
        <label className="grid gap-1 text-sm text-muted">Наименование
          <input autoFocus className={`${inputClass} text-ink`} value={name} onChange={(e) => setName(e.target.value)} enterKeyHint="next" />
        </label>
        <div className="grid grid-cols-2 gap-3">
          {canSeeCost && (
            <label className="grid gap-1 text-sm text-muted">Себестоимость, ₽
              <input className={`${inputClass} text-right text-ink num`} inputMode="numeric" value={cost} onChange={(e) => setCost(e.target.value.replace(/[^\d]/g, ''))}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); priceRef.current?.focus() } }} placeholder="0" enterKeyHint="next" />
            </label>
          )}
          <label className={`grid gap-1 text-sm text-muted ${canSeeCost ? '' : 'col-span-2'}`}>Цена продажи, ₽
            <input ref={priceRef} className={`${inputClass} text-right text-lg font-semibold text-ink num`} inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value.replace(/[^\d]/g, ''))} placeholder="0" enterKeyHint="done" />
          </label>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted">
          <input type="checkbox" checked={isWork} onChange={(e) => setIsWork(e.target.checked)} /> Это работа (услуга), а не товар
        </label>
        {canSeeCost && price && !isWork && (
          <span className={`text-sm ${profit < 0 ? 'text-danger' : 'text-success'}`}>прибыль с единицы {money(profit)}{profit < 0 ? ' — ниже себестоимости!' : ''}</span>
        )}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <button disabled={busy} className="min-h-12 rounded-lg bg-accent px-4 py-3 font-semibold text-accent-ink disabled:opacity-60">{busy ? 'Создаю…' : 'Создать и добавить в чек'}</button>
        <p className="text-center text-xs text-muted">Товар сохранится в «Справочниках». Себестоимость запомнится по последней продаже, её можно поменять при следующей.</p>
      </form>
    </Modal>
  )
}

/** Своя позиция: три поля и Enter. Себестоимость нужна, чтобы прибыль в отчётах была честной. */
function QuickItemModal({ suggestions, canSeeCost, onClose, onAdd }: {
  suggestions: string[]
  canSeeCost: boolean
  onClose: () => void
  onAdd: (item: { name: string; cost: string; price: string; quantity: string }) => void
}) {
  const [name, setName] = useState('')
  const [cost, setCost] = useState('')
  const [price, setPrice] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [error, setError] = useState('')
  const priceRef = useRef<HTMLInputElement>(null)
  const profit = Number(price || 0) - Number(cost || 0)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim()) return setError('Как называется?')
    if (!price) return setError('Укажите цену продажи')
    onAdd({ name: name.trim(), cost: cost || '0', price, quantity: quantity || '1' })
  }

  return (
    <Modal title="Своя позиция" onClose={onClose}>
      <form className="grid gap-3" onSubmit={submit}>
        <label className="grid gap-1 text-sm text-muted">Наименование
          <input autoFocus list="quick-names" className={`${inputClass} text-ink`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Например, кабель Type-C" enterKeyHint="next" />
          <datalist id="quick-names">{suggestions.map((s) => <option key={s} value={s} />)}</datalist>
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1 text-sm text-muted">Себестоимость, ₽
            <input className={`${inputClass} text-right text-ink num`} inputMode="numeric" value={cost} onChange={(e) => setCost(e.target.value.replace(/[^\d]/g, ''))}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); priceRef.current?.focus() } }} placeholder="0" enterKeyHint="next" />
          </label>
          <label className="grid gap-1 text-sm text-muted">Цена продажи, ₽
            <input ref={priceRef} className={`${inputClass} text-right text-lg font-semibold text-ink num`} inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value.replace(/[^\d]/g, ''))} placeholder="0" enterKeyHint="done" />
          </label>
        </div>
        <div className="flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 whitespace-nowrap text-sm text-muted">Кол-во
            <input className={`${inputClass} w-16 text-center text-ink num`} inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value.replace(/[^\d]/g, ''))} />
          </label>
          {canSeeCost && price && (
            <span className={`text-sm ${profit < 0 ? 'text-danger' : 'text-success'}`}>прибыль {money(profit * Number(quantity || 1))}{profit < 0 ? ' — ниже себестоимости!' : ''}</span>
          )}
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <button className="min-h-12 rounded-lg bg-accent px-4 py-3 font-semibold text-accent-ink">В чек</button>
        <p className="text-center text-xs text-muted">Склад не меняется — позиция идёт только в чек и в отчёт о прибыли.</p>
      </form>
    </Modal>
  )
}

function SaleModal({ sale, registers, canReturn, canChangePay, onClose, onReturned }: {
  sale: SaleDetail
  registers: { id: number; name: string; accepts_cash: boolean; accepts_bank: boolean }[]
  canReturn: boolean
  canChangePay: boolean
  onClose: () => void
  onReturned: () => void
}) {
  const [returning, setReturning] = useState(false)
  const [amounts, setAmounts] = useState<Record<number, string>>({})
  const [target, setTarget] = useState(() => {
    const reg = registers.find((r) => r.accepts_cash) ?? registers[0]
    return reg ? `${reg.id}:${reg.accepts_cash ? 'cash' : 'bank'}` : ''
  })
  const [error, setError] = useState('')
  const [tipping, setTipping] = useState(false)
  const [tipAmount, setTipAmount] = useState('')
  const [tipDone, setTipDone] = useState('')

  const [switching, setSwitching] = useState<number | null>(null)
  /** Меняет способ уже пробитой оплаты: наличные ↔ безнал (в той же кассе, если она принимает такой способ). */
  const switchPay = async (pay: NonNullable<SaleDetail['payments']>[number]) => {
    if (pay.id == null) return
    const toBank = pay.method !== 'bank'
    const reg = registers.find((r) => r.id === pay.register_id && (toBank ? r.accepts_bank : r.accepts_cash)) ?? registers.find((r) => (toBank ? r.accepts_bank : r.accepts_cash))
    if (!reg) { setError(toBank ? 'Нет кассы, принимающей безнал' : 'Нет кассы, принимающей наличные'); return }
    if (!(await confirmDialog(`Сменить оплату ${money(pay.amount)} на «${toBank ? 'безнал' : 'наличные'}» (${reg.name})? Старая проводка удалится, появится новая.`, { ok: 'Сменить' }))) return
    setSwitching(pay.id)
    setError('')
    try {
      await api.post(`/sales/${sale.id}/payments/${pay.id}/change-method`, { is_bank: toBank, cash_register_id: reg.id })
      onReturned()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось сменить способ оплаты')
    } finally {
      setSwitching(null)
    }
  }

  const submitTip = async () => {
    if (!(Number(tipAmount) > 0)) {
      setError('Укажите сумму чаевых')
      return
    }
    const [id, kind] = target.split(':')
    try {
      await api.post(`/sales/${sale.id}/tips`, { cash_register_id: Number(id), is_bank: kind === 'bank', amount: tipAmount })
      setTipDone(`Чаевые ${tipAmount} ₽ приняты: половина — продавцу в зарплату`)
      setTipping(false)
      setTipAmount('')
      setError('')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось принять чаевые')
    }
  }

  const submit = async () => {
    const items = Object.entries(amounts).filter(([, q]) => Number(q) > 0).map(([id, q]) => ({ sale_position_id: Number(id), quantity: q }))
    if (items.length === 0) {
      setError('Укажите, что возвращаем')
      return
    }
    const [id, kind] = target.split(':')
    try {
      await api.post(`/sales/${sale.id}/returns`, { cash_register_id: Number(id), is_bank: kind === 'bank', items })
      onReturned()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось оформить возврат')
    }
  }

  const printReceipt = () => {
    const rows = sale.positions
      .map(
        (p) => `<tr>
          <td>${escapeHtml(p.name)}</td>
          <td class="num">${escapeHtml(p.quantity)}</td>
          <td class="num">${escapeHtml(money(p.sold_price))}</td>
          <td class="num">${escapeHtml(money((Number(p.sold_price) * Number(p.quantity)).toFixed(0)))}</td>
        </tr>`,
      )
      .join('')
    const body = `
      <h1>Товарный чек № ${escapeHtml(sale.number)}</h1>
      <p>Дата: ${escapeHtml(formatDateTime(sale.date))}</p>
      ${sale.counteragent ? `<p>Покупатель: ${escapeHtml(sale.counteragent)}</p>` : ''}
      <p>Продавец: ${escapeHtml(sale.seller ?? '—')}</p>
      <table>
        <thead><tr><th>Наименование</th><th>Кол-во</th><th>Цена</th><th>Сумма</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="margin-top: 3mm"><strong>Итого: ${escapeHtml(money(sale.total_price))}</strong></p>
      ${(sale.payments ?? []).map((pay) => `<p>${escapeHtml(payMethod(pay.method))}${pay.register ? ` (${escapeHtml(pay.register)})` : ''}: ${escapeHtml(money(pay.amount))}</p>`).join('')}
    `
    openPrint(`Чек ${sale.number}`, body)
  }

  return (
    <Modal title={`Чек ${sale.number}`} onClose={onClose}>
      <p className="mb-3 text-sm text-muted">{formatDateTime(sale.date)}{sale.retrospective && <span className="block font-medium text-amber-600">Внесено задним числом{sale.created_at ? ` · ${formatDateTime(sale.created_at)}` : ''}</span>}{sale.counteragent ? ` · ${sale.counteragent}` : ''}</p>
      <table className="mb-3 w-full text-sm">
        <thead className="text-xs text-muted"><tr><th className="py-1 text-left font-medium">Позиция</th><th className="py-1 text-right font-medium">Кол-во</th><th className="py-1 text-right font-medium">Цена</th>{returning && <th className="py-1 text-right font-medium">Вернуть</th>}</tr></thead>
        <tbody>
          {sale.positions.map((p) => {
            const left = Number(p.quantity) - Number(p.returned_quantity)
            return (
              <tr key={p.id} className="border-t border-line-soft">
                <td className="py-1.5">{p.name}{Number(p.returned_quantity) > 0 && <small className="block text-muted">возвращено {qty(p.returned_quantity)}</small>}</td>
                <td className="py-1.5 text-right num">{qty(p.quantity)}</td>
                <td className="py-1.5 text-right num">{money(p.sold_price)}</td>
                {returning && (
                  <td className="py-1.5 text-right">
                    <input className={`${inputClass} ml-auto w-20 text-right num`} type="number" min="0" max={left} step="0.001" disabled={left <= 0}
                      value={amounts[p.id] ?? ''} onChange={(e) => setAmounts((cur) => ({ ...cur, [p.id]: e.target.value }))} />
                  </td>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className="mb-1 text-right">Итого {money(sale.total_price)} · оплачено {money(sale.paid)}</p>
      {(sale.payments ?? []).length > 0 && (
        <ul className="mb-4 grid justify-items-end gap-1.5 text-sm text-muted">
          {(sale.payments ?? []).map((pay, i) => (
            <li key={i} className="flex flex-wrap items-center justify-end gap-2">
              <span>{payMethod(pay.method)} · {pay.register}: <span className="num">{money(pay.amount)}</span>{pay.author ? ` · ${pay.author}` : ''}{pay.balance_after != null ? ` · в кассе ${money(pay.balance_after)}` : ''}</span>
              {canChangePay && pay.id != null && (
                <button type="button" disabled={switching === pay.id} onClick={() => void switchPay(pay)} className="switch-pay-btn inline-flex h-8 items-center rounded-md px-2.5 text-[13px] font-semibold disabled:opacity-50">
                  Сменить на {pay.method === 'bank' ? 'наличные' : 'безнал'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(sale.payments ?? []).length === 0 && <p className="mb-4 text-right text-sm text-muted">Способ оплаты не указан{Number(sale.paid) > 0 ? '' : ' (в долг)'}</p>}
      <div className="mb-4 rounded-lg border border-line-soft bg-head px-3 py-2.5 text-sm">
        <p className="flex justify-between gap-3"><span className="text-muted">Продавец</span><span className="font-semibold">{sale.seller ?? '—'}</span></p>
        {(sale.salary ?? []).map((ev, i) => (
          <p key={i} className="mt-1 flex justify-between gap-3">
            <span className="text-muted">{ev.kind === 'tip' ? 'Зарплата (чаевые)' : 'Зарплата'}: {ev.employee}</span>
            <span className="num font-semibold">
              {money(ev.amount)}
              {ev.details?.percent != null && <span className="font-normal text-muted"> · {ev.details.percent}% от {ev.details.base === 'summ' ? 'суммы' : 'прибыли'}{ev.details.from != null ? ` ${money(String(ev.details.from))}` : ''}</span>}
            </span>
          </p>
        ))}
        {(sale.salary ?? []).length === 0 && <p className="mt-1 text-xs text-muted">Зарплата по чеку не начислена (нет правила для продавца или нет прав видеть суммы)</p>}
      </div>
      {tipDone && <p className="mb-3 text-sm text-success">{tipDone}</p>}
      {error && !tipping && !returning && <p role="alert" className="mb-3 text-right text-sm text-danger">{error}</p>}
      {tipping ? (
        <div className="grid gap-2">
          <label className="grid gap-1 text-xs text-muted">Сумма чаевых, ₽
            <input className={`${inputClass} num`} type="number" min="1" inputMode="numeric" autoFocus value={tipAmount} onChange={(e) => setTipAmount(e.target.value)} />
          </label>
          <label className="grid gap-1 text-xs text-muted">Куда положить
            <select className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)}>
              {registers.flatMap((r) => [
                ...(r.accepts_cash ? [<option key={`${r.id}c`} value={`${r.id}:cash`}>{r.name} — нал</option>] : []),
                ...(r.accepts_bank ? [<option key={`${r.id}b`} value={`${r.id}:bank`}>{r.name} — безнал</option>] : []),
              ])}
            </select>
          </label>
          <p className="text-xs text-muted">Чаевые не входят в сумму чека и прибыль. 50% — продавцу в зарплату, 50% остаётся в кассе.</p>
          {error && <p className="text-sm text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <button className="rounded-md border border-line px-3 py-2" onClick={() => setTipping(false)}>Отмена</button>
            <button className="rounded-md bg-accent font-semibold px-3 py-2 text-accent-ink" onClick={() => void submitTip()}>Принять чаевые</button>
          </div>
        </div>
      ) : returning ? (
        <div className="grid gap-2">
          <label className="grid gap-1 text-xs text-muted">Вернуть деньги из кассы
            <select className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)}>
              {registers.flatMap((r) => [
                ...(r.accepts_cash ? [<option key={`${r.id}c`} value={`${r.id}:cash`}>{r.name} — нал</option>] : []),
                ...(r.accepts_bank ? [<option key={`${r.id}b`} value={`${r.id}:bank`}>{r.name} — безнал</option>] : []),
              ])}
            </select>
          </label>
          {error && <p className="text-sm text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <button className="rounded-md border border-line px-3 py-2" onClick={() => setReturning(false)}>Отмена</button>
            <button className="rounded-md bg-accent font-semibold px-3 py-2 text-accent-ink" onClick={() => void submit()}>Оформить возврат</button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          {canReturn && <button className="text-danger" onClick={() => setReturning(true)}>Возврат по чеку</button>}
          <div className="ml-auto flex gap-2">
            <button className="rounded-md border border-line bg-surface px-3 py-2" onClick={() => { setTipping(true); setTipDone('') }}>Чаевые</button>
            <button className="rounded-md border border-line bg-surface px-3 py-2" onClick={printReceipt}>Печать чек</button>
          </div>
        </div>
      )}
    </Modal>
  )
}
