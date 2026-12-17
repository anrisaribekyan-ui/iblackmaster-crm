import { Link } from 'react-router-dom'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { confirmDialog } from '../../components/dialogs'
import { api, ApiError } from '../../api/client'
import { useAuth } from '../../auth'
import { downloadCsv } from '../../csv'
import Skeleton from '../../components/Skeleton'
import { shortLocation } from '../shared'

type Location = { id: number; name: string }
type CashRegister = { id: number; location_id: number | null; name: string }
type CashItem = { id: number; name: string }
type Transaction = {
  id: number
  date: string
  created_at?: string
  retrospective?: boolean
  cash_register_id: number
  cash_register_name: string | null
  cash_item_id: number
  cash_item_name: string | null
  is_income: boolean
  is_bank: boolean
  amount: string
  balance_after: string
  location_id: number | null
  counteragent_id: number | null
  order_id: number | null
  order_number: string | null
  sale_number: string | null
  sale_id: number | null
  stock_document_id: number | null
  note: string | null
  author: string | null
  is_deleted: boolean
}
type TransactionPage = { items: Transaction[]; total: number; page: number; income: string; expense: string }
type Filters = { locationId: string; registerId: string; itemId: string; direction: string; dateFrom: string; dateTo: string; deleted: boolean }

const inputClass = 'w-full min-w-0 rounded-md border border-line bg-surface px-2.5 py-2'
const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  dateStyle: 'short',
  timeStyle: 'short',
})
const money = (value: string) => `${Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽`

function formatDate(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter.format(date)
}

export default function FinanceTransactionsPage() {
  const { can } = useAuth()
  const [locations, setLocations] = useState<Location[]>([])
  const [registers, setRegisters] = useState<CashRegister[]>([])
  const [cashItems, setCashItems] = useState<CashItem[]>([])
  const [data, setData] = useState<TransactionPage | null>(null)
  const [filters, setFilters] = useState<Filters>({ locationId: '', registerId: '', itemId: '', direction: '', dateFrom: '', dateTo: '', deleted: false })
  const [filtersOpen, setFiltersOpen] = useState(false) // на телефоне фильтры спрятаны за кнопкой
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionId, setActionId] = useState<number | null>(null)
  const canViewDeleted = can('viewDeleteTransactionAccess')
  const canChange = can('changeTransactionAccess')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams({ page: String(page) })
      if (filters.locationId) params.set('location_id', filters.locationId)
      if (filters.registerId) params.set('cash_register_id', filters.registerId)
      if (filters.itemId) params.set('cash_item_id', filters.itemId)
      if (filters.direction) params.set('is_income', filters.direction)
      if (filters.dateFrom) params.set('date_from', filters.dateFrom)
      if (filters.dateTo) params.set('date_to', filters.dateTo)
      if (canViewDeleted) params.set(filters.deleted ? 'deleted' : 'with_deleted', 'true')
      const [result, activeLocations, activeRegisters, activeItems] = await Promise.all([
        api.get<TransactionPage>(`/transactions?${params.toString()}`),
        api.get<Location[]>('/locations'),
        api.get<CashRegister[]>('/cash-registers'),
        api.get<CashItem[]>('/cash-items'),
      ])
      setData(result)
      setLocations(activeLocations)
      setRegisters(activeRegisters)
      setCashItems(activeItems)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось загрузить журнал операций')
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [canViewDeleted, filters, page])

  useEffect(() => {
    void load()
  }, [load])

  const submitFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setPage(1)
    setFilters({
      locationId: String(form.get('location_id') ?? ''),
      registerId: String(form.get('cash_register_id') ?? ''),
      itemId: String(form.get('cash_item_id') ?? ''),
      direction: String(form.get('is_income') ?? ''),
      dateFrom: String(form.get('date_from') ?? ''),
      dateTo: String(form.get('date_to') ?? ''),
      deleted: canViewDeleted && form.get('deleted') === 'on',
    })
  }

  const updateTransaction = async (transaction: Transaction, restore: boolean) => {
    setActionId(transaction.id)
    setError('')
    try {
      if (restore) await api.post(`/transactions/${transaction.id}/restore`)
      else await api.del(`/transactions/${transaction.id}`)
      await load()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось изменить транзакцию')
    } finally {
      setActionId(null)
    }
  }

  const locationLabel = (id: number | null) =>
    id === null ? 'Общие' : locations.find((location) => location.id === id)?.name ?? '—'
  const pageCount = Math.max(1, Math.ceil((data?.total ?? 0) / 50))

  const exportCsv = async () => {
    setError('')
    try {
      const params = new URLSearchParams()
      if (filters.locationId) params.set('location_id', filters.locationId)
      if (filters.registerId) params.set('cash_register_id', filters.registerId)
      if (filters.itemId) params.set('cash_item_id', filters.itemId)
      if (filters.direction) params.set('is_income', filters.direction)
      if (filters.dateFrom) params.set('date_from', filters.dateFrom)
      if (filters.dateTo) params.set('date_to', filters.dateTo)
      if (filters.deleted && canViewDeleted) params.set('deleted', 'true')
      const all: Transaction[] = []
      let page = 1
      while (true) {
        params.set('page', String(page))
        const result = await api.get<TransactionPage>(`/transactions?${params.toString()}`)
        all.push(...result.items)
        if (all.length >= result.total || result.items.length === 0) break
        page += 1
      }
      const headers = ['Дата', 'Касса', 'Статья', 'Автор', 'Заказ', 'Тип', 'Сумма', 'Остаток после', 'Комментарий']
      const rows = all.map((tx) => [
        formatDate(tx.date),
        `${locationLabel(tx.location_id)} · ${tx.cash_register_name ?? 'Касса'}`,
        tx.cash_item_name ?? '',
        tx.author ?? '',
        tx.order_number ?? tx.sale_number ?? '',
        tx.is_bank ? 'Безнал' : 'Наличные',
        `${tx.is_income ? '' : '-'}${Number(tx.amount)}`,
        String(Number(tx.balance_after)),
        tx.note ?? '',
      ])
      downloadCsv('транзакции.csv', headers, rows)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось выгрузить транзакции')
    }
  }

  return (
    <section>
      {!can('transactionAccess') ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-soft p-3 text-danger">Нет права просматривать журнал транзакций.</p>
      ) : (
        <>
          <button type="button" className="mb-3 rounded-md border border-line bg-surface px-3 py-2 text-sm md:hidden" onClick={() => setFiltersOpen((v) => !v)} aria-expanded={filtersOpen}>
            {filtersOpen ? 'Скрыть фильтры' : `Фильтры${Object.entries(filters).some(([, v]) => v) ? ' · заданы' : ''}`}
          </button>
          <form onSubmit={(e) => { submitFilters(e); setFiltersOpen(false) }} className={`mb-4 gap-2 rounded-xl border border-line bg-surface p-3 sm:grid-cols-2 md:grid xl:grid-cols-6 ${filtersOpen ? 'grid' : 'hidden'}`}>
            <select className={inputClass} name="location_id" defaultValue={filters.locationId} aria-label="Локация">
              <option value="">Все локации</option>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </select>
            <select className={inputClass} name="cash_register_id" defaultValue={filters.registerId} aria-label="Касса">
              <option value="">Все кассы</option>
              {registers.map((register) => <option key={register.id} value={register.id}>{register.name}</option>)}
            </select>
            <select className={inputClass} name="cash_item_id" defaultValue={filters.itemId} aria-label="Статья">
              <option value="">Все статьи</option>
              {cashItems.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <select className={inputClass} name="is_income" defaultValue={filters.direction} aria-label="Направление операции">
              <option value="">Все операции</option>
              <option value="true">Приход</option>
              <option value="false">Расход</option>
            </select>
            <input className={inputClass} name="date_from" type="date" aria-label="Дата с" defaultValue={filters.dateFrom} />
            <input className={inputClass} name="date_to" type="date" aria-label="Дата по" defaultValue={filters.dateTo} />
            {canViewDeleted && (
              <label className="flex items-center gap-2 text-sm">
                <input name="deleted" type="checkbox" defaultChecked={filters.deleted} />
                Удалённые
              </label>
            )}
            <button className="rounded-md border border-ink bg-ink px-4 py-2 font-medium text-white hover:opacity-90 sm:col-span-2 xl:col-span-6 xl:justify-self-end">Показать</button>
          </form>
          {error && <p role="alert" className="mb-3 rounded-md border border-danger bg-danger-soft p-3 text-danger">{error}</p>}
          {!loading && data && !filters.deleted && (
            <div className="mb-4 rounded-xl border border-line bg-surface p-3">
              <div className="grid grid-cols-3 gap-2 text-sm">
                <div>Приход<strong className="block text-success">{money(data.income)}</strong></div>
                <div>Расход<strong className="block text-danger">{money(data.expense)}</strong></div>
                <div>Разница<strong className="block">{money(String(Number(data.income) - Number(data.expense)))}</strong></div>
              </div>
              <p className="mt-2 text-xs text-muted">По всем страницам, без удалённых операций.{!filters.locationId && !filters.registerId && ' Без перемещений между кассами.'}</p>
            </div>
          )}
          {loading ? (
            <Skeleton />
          ) : data === null ? (
            <p className="text-muted">Не удалось загрузить журнал.</p>
          ) : data.items.length === 0 ? (
            <p className="rounded-lg border border-line bg-surface p-4 text-muted">По выбранным фильтрам транзакций нет.</p>
          ) : (
            <>
              <div className="overflow-x-auto rounded-xl border border-line bg-surface">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-line text-muted">
                    <tr>
                      <th className="px-3 py-2">Дата</th>
                      <th className="hidden px-3 py-2 md:table-cell">Локация / касса</th>
                      <th className="px-3 py-2">Статья</th>
                      <th className="hidden px-3 py-2 md:table-cell">Тип</th>
                      <th className="px-3 py-2 text-right">Сумма</th>
                      <th className="hidden px-3 py-2 md:table-cell">Комментарий</th>
                      {canChange && <th className="hidden px-3 py-2 md:table-cell"><span className="sr-only">Действие</span></th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.items.map((transaction) => {
                      const linked = transaction.order_id !== null || transaction.sale_id !== null || transaction.stock_document_id !== null
                      return (
                        <tr key={transaction.id} className={transaction.is_deleted ? 'text-muted line-through decoration-muted/70 [&_button]:no-underline' : ''}>
                          <td className="whitespace-nowrap px-3 py-2">{formatDate(transaction.date)}{transaction.retrospective && <small className="block whitespace-normal font-medium text-amber-600">Задним числом{transaction.created_at ? ` · внесено ${formatDate(transaction.created_at)}` : ''}</small>}</td>
                          <td className="hidden px-3 py-2 md:table-cell">{transaction.cash_register_name ?? 'Касса'}<small className="block text-xs text-muted">{shortLocation(locationLabel(transaction.location_id))}</small></td>
                          <td className="px-3 py-2">
                            {transaction.cash_item_name ?? '—'}
                            {transaction.order_id !== null && (
                              <Link to={`/orders/${transaction.order_id}`} className="mt-0.5 block text-[13px] font-semibold text-accent hover:underline">
                                Заказ {transaction.order_number ?? `№${transaction.order_id}`} →
                              </Link>
                            )}
                            {transaction.sale_number && <small className="mt-0.5 block text-[13px] text-muted">Продажа {transaction.sale_number}</small>}
                            <small className="mt-0.5 block text-[13px] text-muted">{transaction.author ?? 'Автоматически'}</small>
                            {canChange && <div className="mt-1.5 md:hidden">{transaction.is_deleted ? (
                                <button disabled={actionId === transaction.id} className="text-accent disabled:opacity-60" onClick={() => void updateTransaction(transaction, true)}>
                                  Восстановить
                                </button>
                              ) : !linked ? (
                                <button disabled={actionId === transaction.id} className="inline-flex h-9 items-center text-danger disabled:opacity-60 md:h-auto" onClick={() => {
                                  void confirmDialog('Удалить транзакцию?').then((ok) => { if (ok) void updateTransaction(transaction, false) })
                                }}>Удалить</button>
                              ) : <span className="text-muted">В документе</span>}</div>}
                          </td>
                          <td className="hidden px-3 py-2 md:table-cell">{transaction.is_bank ? 'Безнал' : 'Наличные'}</td>
                          <td className={`num whitespace-nowrap px-3 py-2 text-right font-medium ${transaction.is_income ? 'text-success' : 'text-danger'}`}>
                            {transaction.is_income ? '+' : '−'}{money(transaction.amount)}
                            <small className="block mt-0.5 text-[13px] font-normal text-ink-2">остаток {money(transaction.balance_after)}<span className="md:hidden"> · {transaction.is_bank ? 'безнал' : 'нал'}</span></small>
                          </td>
                          <td className="hidden max-w-64 truncate px-3 py-2 md:table-cell">{transaction.note || '—'}</td>
                          {canChange && (
                            <td className="hidden whitespace-nowrap px-3 py-2 md:table-cell">
                              {transaction.is_deleted ? (
                                <button disabled={actionId === transaction.id} className="text-accent disabled:opacity-60" onClick={() => void updateTransaction(transaction, true)}>
                                  Восстановить
                                </button>
                              ) : !linked ? (
                                <button disabled={actionId === transaction.id} className="inline-flex h-9 items-center text-danger disabled:opacity-60 md:h-auto" onClick={() => {
                                  void confirmDialog('Удалить транзакцию?').then((ok) => { if (ok) void updateTransaction(transaction, false) })
                                }}>Удалить</button>
                              ) : <span className="text-muted">В документе</span>}
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <footer className="mt-3 flex items-center justify-between gap-3">
                <button className="rounded-md border border-line bg-surface px-3 py-1.5" onClick={() => void exportCsv()}>Скачать CSV</button>
                <span className="text-sm text-muted">Всего: {data.total}</span>
                <div className="flex items-center gap-2">
                  <button disabled={page <= 1} className="rounded-md border border-line bg-surface px-3 py-1.5 disabled:opacity-50" onClick={() => setPage((current) => current - 1)}>Назад</button>
                  <span className="text-sm text-muted">{page} / {pageCount}</span>
                  <button disabled={page >= pageCount} className="rounded-md border border-line bg-surface px-3 py-1.5 disabled:opacity-50" onClick={() => setPage((current) => current + 1)}>Далее</button>
                </div>
              </footer>
            </>
          )}
        </>
      )}
    </section>
  )
}
