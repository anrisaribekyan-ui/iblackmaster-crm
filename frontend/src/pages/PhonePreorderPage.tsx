import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import { useAuth } from '../auth'
import { getCurrentLocation } from '../currentLocation'
import { btn, Card, PageHeader, Tag } from '../components/ui'
import { confirmDialog, promptDialog } from '../components/dialogs'
import PhoneInput from '../components/PhoneInput'

const input = 'w-full rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink'
const errorText = (e: unknown, fallback: string) => e instanceof ApiError ? e.message : fallback
const fmt = (v: string | number | undefined) => `${Number(v || 0).toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽`
const dateFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow' })
const dateIso = (value: string | Date) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(value))

type Terms = { model: string; storage: string; color: string; delivery_date: string; handover_date: string; preferred_payment: string; selling_price: string; reference_price: string; purchase_price: string; note: string }
type Location = { id: number; name: string }
type Register = { id: number; name: string; location_id: number | null; accepts_cash: boolean; accepts_bank: boolean }
type Client = { id: number; name: string; phones: string | null }
type Status = { id: number; name: string; group: string; color: string; is_phone_preorder: boolean; comment_mode: string; role_access?: Record<string, { set?: boolean; change?: boolean }> }
type StatusGroup = { statuses: Status[] }
type Detail = {
  order: { id: number; number: string; location_id: number; total_price: string; paid: string; is_deleted?: boolean; [key: string]: unknown }
  status: { id: number; name: string; group: string; color: string }
  counteragent: Client
  positions: { price: string; sold_price: string; purchase_price: string | null; name: string }[]
  transactions: { id: number; date: string; amount: string; is_bank: boolean; cash_item_name: string; cash_item_type?: string | null; is_income: boolean; cash_register_name: string }[]
  history: { id: number; title: string; text: string | null; employee_name: string | null; created_at: string }[]
  debt: string
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid gap-1 text-sm text-muted">{label}{children}</label>
}
function Section({ title, children }: { title: string; children: ReactNode }) {
  return <Card className="p-4 sm:p-5"><h2 className="mb-3 text-lg font-bold">{title}</h2>{children}</Card>
}
function blankTerms(): Terms {
  return { model: '', storage: '', color: '', delivery_date: '', handover_date: '', preferred_payment: 'cash', selling_price: '', reference_price: '', purchase_price: '', note: '' }
}
function payload(terms: Terms) {
  return {
    ...terms,
    reference_price: terms.reference_price || null,
    purchase_price: terms.purchase_price || null,
  }
}
function TermsFields({ terms, setTerms, creating = false, discount, cost, priceEditable = true }: {
  terms: Terms; setTerms: (v: Terms) => void; creating?: boolean; discount: boolean; cost: boolean; priceEditable?: boolean
}) {
  const change = (key: keyof Terms, v: string) => setTerms({ ...terms, [key]: v })
  return <>
    <Section title="Телефон и срок поставки">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Модель телефона"><input className={input} placeholder="Apple iPhone 17 Pro Max" maxLength={160} value={terms.model} required disabled={!priceEditable} onChange={(e) => change('model', e.target.value)} /></Field>
        <Field label="Память"><input className={input} placeholder="256 ГБ" maxLength={30} value={terms.storage} disabled={!priceEditable} onChange={(e) => change('storage', e.target.value)} /></Field>
        <Field label="Цвет / версия"><input className={input} placeholder="Silver, eSIM" maxLength={50} value={terms.color} disabled={!priceEditable} onChange={(e) => change('color', e.target.value)} /></Field>
        <Field label="Ориентировочная дата поступления"><input className={input} type="date" min={creating ? dateIso(new Date()) : undefined} value={terms.delivery_date} required onChange={(e) => setTerms({ ...terms, delivery_date: e.target.value, handover_date: !terms.handover_date || terms.handover_date < e.target.value ? e.target.value : terms.handover_date })} /></Field>
        <Field label="Передать покупателю не позднее"><input className={input} type="date" min={terms.delivery_date || undefined} value={terms.handover_date} required onChange={(e) => change('handover_date', e.target.value)} /></Field>
        <div className="sm:col-span-2"><Field label="Внутренний комментарий (не печатается)"><textarea rows={2} className={input} maxLength={1000} value={terms.note} onChange={(e) => change('note', e.target.value)} /></Field></div>
      </div>
    </Section>
    <Section title="Стоимость телефона">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Согласованная цена, ₽"><input className={input + ' num font-semibold'} type="number" min="1" max="10000000" step="1" required disabled={!priceEditable} value={terms.selling_price} placeholder="155000" onChange={(e) => change('selling_price', e.target.value)} /></Field>
        {(discount || terms.reference_price) && <Field label="Обычная цена до скидки, ₽ (если действительна)"><input className={input + ' num'} type="number" min={Math.max(1, Number(terms.selling_price) || 1)} max="10000000" step="1" disabled={!discount || !priceEditable} value={terms.reference_price} placeholder="175150" onChange={(e) => change('reference_price', e.target.value)} /></Field>}
        <Field label="Предпочтительный способ расчёта"><select className={input} value={terms.preferred_payment} onChange={(e) => change('preferred_payment', e.target.value)}><option value="cash">Наличными</option><option value="bank">Безналичными</option><option value="mixed">Смешанный</option><option value="unspecified">Не согласован</option></select></Field>
        {cost && <Field label="Себестоимость, ₽ (внутреннее поле)"><input className={input + ' num'} type="number" min="1" max="10000000" step="1" value={terms.purchase_price} disabled={!priceEditable} placeholder="Можно указать позже" onChange={(e) => change('purchase_price', e.target.value)} /></Field>}
      </div>
      <p className="mt-3 text-xs text-muted">Цена одинакова при оплате наличными и безналичными. Указывайте только действительную скидку. Себестоимость нужна до выдачи для правильного расчёта прибыли.</p>
    </Section>
  </>
}
function PaymentFields({ registers, locationId, bank, setBank, registerId, setRegisterId }: {
  registers: Register[]; locationId: number; bank: boolean; setBank: (v: boolean) => void; registerId: string; setRegisterId: (v: string) => void
}) {
  const choices = registers.filter(r => (r.location_id === null || r.location_id === locationId) && (bank ? r.accepts_bank : r.accepts_cash))
  return <div className="grid gap-3 sm:grid-cols-2">
    <Field label="Способ оплаты"><select aria-label="Способ оплаты" className={input} value={bank ? 'bank' : 'cash'} onChange={e => { setBank(e.target.value === 'bank'); setRegisterId('') }}><option value="cash">Наличными</option><option value="bank">Безналичными</option></select></Field>
    <Field label="Касса"><select aria-label="Касса" className={input} required value={registerId} onChange={e => setRegisterId(e.target.value)}><option value="">Выберите кассу</option>{choices.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
    {!choices.length && <p className="text-sm text-danger sm:col-span-2">Нет доступной кассы для выбранного способа оплаты.</p>}
  </div>
}

export default function PhonePreorderPage() {
  const { can } = useAuth()
  const navigate = useNavigate()
  const [locations, setLocations] = useState<Location[]>([])
  const [registers, setRegisters] = useState<Register[]>([])
  const [locationId, setLocationId] = useState('')
  const [phone, setPhone] = useState('')
  const [first, setFirst] = useState('')
  const [last, setLast] = useState('')
  const [found, setFound] = useState<Client | null>(null)
  const [selected, setSelected] = useState<Client | null>(null)
  const [terms, setTerms] = useState<Terms>(blankTerms)
  const [advance, setAdvance] = useState('')
  const [bank, setBank] = useState(false)
  const [registerId, setRegisterId] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const busy = useRef(false)
  useEffect(() => {
    Promise.all([api.get<Location[]>('/locations'), api.get<Register[]>('/cash-registers').catch(() => [])])
      .then(([ls, rs]) => {
        setLocations(ls); setRegisters(rs)
        setLocationId(ls.some(l => String(l.id) === getCurrentLocation()) ? getCurrentLocation()! : String(ls[0]?.id ?? ''))
      }).catch(e => setError(errorText(e, 'Не удалось загрузить локации'))).finally(() => setLoading(false))
  }, [])
  useEffect(() => {
    setFound(null); setSelected(null)
    if (phone.replace(/\D/g, '').length !== 11) return
    let active = true
    const id = window.setTimeout(() => {
      api.get<Client | null>(`/counteragents/by-phone?phone=${encodeURIComponent(phone)}`)
        .then(c => { if (active) setFound(c) }).catch(() => undefined)
    }, 350)
    return () => { active = false; clearTimeout(id) }
  }, [phone])
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy.current) return
    const sum = Number(terms.selling_price), deposit = Number(advance || 0)
    if (!sum || deposit < 0 || deposit > sum || (terms.reference_price && Number(terms.reference_price) < sum)) {
      setError('Проверьте цену, скидку и предоплату'); return
    }
    busy.current = true; setSaving(true); setError('')
    try {
      const result = await api.post<{ id: number; number: string }>('/orders/phone-preorder', {
        ...payload(terms), location_id: Number(locationId), phone, first_name: first, last_name: last,
        counteragent_id: selected?.id ?? null,
        prepayment: advance || '0', cash_register_id: deposit > 0 ? Number(registerId) : null, is_bank: bank,
      })
      navigate(`/orders/${result.id}`, { replace: true })
    } catch (e) {
      setError(errorText(e, 'Не удалось создать заявку. При потере связи проверьте список заказов перед повтором.'))
    } finally { busy.current = false; setSaving(false) }
  }
  if (!can('createOrderAccess')) return <p className="text-danger">Нет права создавать заказы.</p>
  const sum = Number(terms.selling_price || 0), ref = Number(terms.reference_price || 0), deposit = Number(advance || 0)
  return <section className="max-w-5xl">
    <PageHeader title="Телефон под заказ"><Link className={btn('secondary')} to="/orders/new">Заказ на ремонт</Link><Link className={btn('ghost')} to="/orders">Все заказы</Link></PageHeader>
    <p className="mb-4 text-sm text-muted">Бронирование, доставка, расчёт и двусторонняя заявка для клиента.</p>
    <form onSubmit={submit} className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_290px]">
      <div className="grid gap-4">
        <Section title="Клиент">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Телефон клиента"><PhoneInput className="w-full" value={phone} onChange={setPhone} required aria-label="Телефон клиента" /></Field>
            <Field label="Локация"><select className={input} value={locationId} required onChange={e => { setLocationId(e.target.value); setRegisterId('') }}><option value="">Выберите точку</option>{locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
            {found && <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-accent-soft p-3 text-sm"><span>В базе: <b>{found.name}</b></span><button type="button" className={btn('secondary','sm')} onClick={() => setSelected(selected ? null : found)}>{selected ? 'Другой клиент' : 'Выбрать клиента'}</button></div>}
            {selected ? <p className="sm:col-span-2 font-semibold">{selected.name}</p> : <>
              <Field label="Имя"><input className={input} value={first} required maxLength={100} onChange={e => setFirst(e.target.value)} /></Field>
              <Field label="Фамилия"><input className={input} value={last} required maxLength={100} onChange={e => setLast(e.target.value)} /></Field>
            </>}
          </div>
        </Section>
        <TermsFields terms={terms} setTerms={setTerms} creating discount={can('discountSaleAccess')} cost={can('orderPurchasePriceAccess')} />
        {can('operationCashRegisterAccess') && <Section title="Предоплата">
          <Field label="Покупатель уже внёс, ₽"><input className={input + ' num'} type="number" min="0" max={sum || undefined} step="1" value={advance} onChange={e => setAdvance(e.target.value)} placeholder="0" /></Field>
          {deposit > 0 && <div className="mt-3"><PaymentFields registers={registers} locationId={Number(locationId)} bank={bank} setBank={setBank} registerId={registerId} setRegisterId={setRegisterId} /></div>}
          <p className="mt-2 text-xs text-muted">Записывайте только реально полученную сумму. Она будет учтена в выбранной кассе.</p>
        </Section>}
      </div>
      <aside className="self-start lg:sticky lg:top-4">
        <Card className="p-4">
          <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">Итог заявки</p>
          <p className="mb-2 font-semibold">{terms.model || 'Модель телефона'}</p>
          {ref > sum && sum > 0 && <p className="text-muted"><s>{fmt(ref)}</s> <Tag tone="success">Скидка {fmt(ref - sum)}</Tag></p>}
          <p className="my-1 text-3xl font-bold num">{fmt(sum)}</p>
          <div className="my-3 grid gap-2 border-t border-line pt-3 text-sm"><div className="flex justify-between"><span className="text-muted">Предоплата</span><b className="num">{fmt(deposit)}</b></div><div className="flex justify-between"><span className="text-muted">Остаток к оплате</span><b className="num">{fmt(Math.max(0, sum - deposit))}</b></div></div>
          <p className="mb-3 text-sm text-muted">Поступление: {terms.delivery_date ? terms.delivery_date.split('-').reverse().join('.') : 'не указано'}</p>
          {error && <p role="alert" className="mb-3 rounded-md bg-danger-soft p-2 text-sm text-danger">{error}</p>}
          <button type="submit" className={btn('primary', 'md', 'w-full')} disabled={saving || loading || !locationId}>{saving ? 'Сохраняем…' : 'Создать заявку'}</button>
          <p className="mt-2 text-xs text-muted">После сохранения доступна печать заявки A4 с двух сторон.</p>
        </Card>
      </aside>
    </form>
  </section>
}

export function PhonePreorderDetail({ detail, refresh, onDismiss }: { detail: Detail; refresh: () => Promise<void>; onDismiss?: () => void }) {
  const { can, me } = useAuth()
  const { order, counteragent, positions, status } = detail
  const p = positions[0]
  const custom = (order.custom_fields || {}) as Record<string, unknown>
  const itemName = p?.name || String(order.model || '')
  const [statuses, setStatuses] = useState<Status[]>([])
  const [registers, setRegisters] = useState<Register[]>([])
  const [editing, setEditing] = useState(false)
  const [terms, setTerms] = useState<Terms>(blankTerms)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [payment, setPayment] = useState<'payments' | 'refunds' | null>(null)
  const [amount, setAmount] = useState('')
  const [bank, setBank] = useState(false)
  const [registerId, setRegisterId] = useState('')
  const busy = useRef(false)
  const open = status.group !== 'closed' && !order.is_deleted
  useEffect(() => {
    setEditing(false); setPayment(null); setError('')
    api.get<StatusGroup[]>('/order-statuses').then(groups => setStatuses(groups.flatMap(g => g.statuses).filter(s => s.is_phone_preorder))).catch(e => setError(errorText(e, 'Не удалось загрузить статусы')))
    api.get<Register[]>('/cash-registers').then(setRegisters).catch(() => setRegisters([]))
  }, [order.id])
  const run = async (fn: () => Promise<unknown>) => {
    if (busy.current) return false
    busy.current = true; setSaving(true); setError('')
    try { await fn(); await refresh(); return true }
    catch (e) { setError(errorText(e, 'Не удалось сохранить изменение')); return false }
    finally { busy.current = false; setSaving(false) }
  }
  const print = async () => {
    // Окно открывается прямо по нажатию — в том числе в мобильных браузерах.
    const win = window.open('', '_blank')
    if (!win) { setError('Разрешите открывать окна для печати'); return }
    try {
      const html = await api.getHtml(`/orders/${order.id}/print/receipt`)
      win.document.open(); win.document.write(html); win.document.close(); win.focus(); win.setTimeout(() => win.print(), 150)
    } catch (e) { win.close(); setError(errorText(e, 'Не удалось открыть заявку')) }
  }
  const chooseStatus = async (id: string) => {
    const next = statuses.find(s => s.id === Number(id))
    if (!next || next.id === status.id) return
    let comment: string | null = null
    if (next.comment_mode !== 'none') {
      comment = await promptDialog('Комментарий к статусу', '', { required: next.comment_mode === 'required' })
      if (comment === null) return
    }
    if (next.group === 'closed' && !await confirmDialog('Подтвердить фактическую выдачу телефона клиенту?')) return
    await run(() => api.post(`/orders/${order.id}/status`, { status_id: next.id, comment }))
  }
  const edit = () => {
    setTerms({
      model: String(order.model || ''), storage: String(custom.storage || ''), color: String(order.color || ''),
      delivery_date: order.deadline ? dateIso(String(order.deadline)) : '', handover_date: String(custom.handover_date || ''), preferred_payment: String(custom.preferred_payment || 'unspecified'),
      selling_price: String(p?.sold_price || order.total_price), reference_price: Number(p?.price) > Number(p?.sold_price) ? String(p.price) : '',
      purchase_price: '', note: String(order.note || ''),
    })
    setEditing(true)
  }
  const saveTerms = async (e: FormEvent) => {
    e.preventDefault()
    if (await run(() => api.put(`/orders/${order.id}/phone-preorder`, payload(terms)))) setEditing(false)
  }
  const startPayment = (kind: 'payments' | 'refunds') => {
    setPayment(kind); setAmount(String(Math.max(0, Number(kind === 'payments' ? detail.debt : order.paid)))); setRegisterId(''); setBank(false)
  }
  const savePayment = async (e: FormEvent) => {
    e.preventDefault()
    if (!payment || !await confirmDialog(`${payment === 'payments' ? 'Принять' : 'Вернуть'} ${fmt(amount)} по заявке ${order.number}?`)) return
    if (await run(() => api.post(`/orders/${order.id}/${payment}`, {
      cash_register_id: Number(registerId), amount, is_bank: bank,
      is_prepayment: status.group !== 'finish' && status.group !== 'closed' && payment === 'payments',
    }))) setPayment(null)
  }
  const cancel = async () => {
    if (Number(order.paid) !== 0) { setError('Сначала верните полученную оплату'); return }
    const reason = await promptDialog('Причина отмены заказа', '', { required: true })
    if (!reason) return
    if (await confirmDialog('Отменить заказ телефона? История сохранится.')) await run(() => api.del(`/orders/${order.id}`, { reason }))
  }
  const allowed = statuses.filter(s => me?.is_owner || s.role_access?.[String(me?.role_id)]?.set !== false || s.id === status.id)
  return <section className="grid gap-4">
    <header className="rounded-2xl bg-rail p-5 text-white">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {onDismiss ? <button className="text-white/75 text-sm" onClick={onDismiss}>← Таблица</button> : <Link className="text-white/75 text-sm" to="/orders">← Заказы</Link>}
        {!order.is_deleted && <button className="rounded-md border border-white/40 px-3 py-2 text-sm font-medium hover:bg-white/10" onClick={() => void print()}>Печать заявки · A4</button>}
      </div>
      <p className="mt-4 text-xs font-medium uppercase tracking-wide text-white/60">Телефон под заказ · {order.number}</p>
      <h1 className="my-2 text-2xl font-bold">{itemName}</h1>
      {order.is_deleted ? <span className="text-white/70">Отменён</span> : <select aria-label="Статус заказа телефона" className="rounded-md bg-white/10 px-3 py-2 text-sm text-white" value={status.id} disabled={saving || (!me?.is_owner && statuses.find(s => s.id === status.id)?.role_access?.[String(me?.role_id)]?.change === false)} onChange={e => void chooseStatus(e.target.value)}>
        {!allowed.some(s => s.id === status.id) && <option value={status.id} className="text-ink bg-surface">{status.name}</option>}
        {allowed.map(s => <option key={s.id} value={s.id} className="text-ink bg-surface">{s.name}</option>)}
      </select>}
    </header>
    {error && <p role="alert" className="rounded-lg bg-danger-soft p-3 text-sm text-danger">{error}</p>}
    <Card className="p-4">
      <div className="grid gap-3 sm:grid-cols-2"><div><p className="text-xs text-muted">Покупатель</p><p className="font-semibold">{counteragent.name}</p><a className="text-accent text-sm" href={`tel:+${counteragent.phones?.split(',')[0] || ''}`}>{counteragent.phones || '—'}</a></div>
      <div><p className="text-xs text-muted">Ориентировочная дата поставки</p><p className="font-semibold">{order.deadline ? dateFormat.format(new Date(String(order.deadline))) : '—'}</p>{custom.handover_date ? <p className="text-xs text-muted">Передать не позднее: {String(custom.handover_date).split('-').reverse().join('.')}</p> : null}{order.closed_at ? <p className="text-xs text-muted">Выдан: {dateFormat.format(new Date(String(order.closed_at)))}</p> : null}</div></div>
      {order.note ? <p className="mt-3 text-sm text-muted">{String(order.note)}</p> : null}
    </Card>
    <Card className="p-4">
      <div className="flex flex-wrap justify-between gap-2"><div><p className="text-xs text-muted">Согласованная цена</p>{Number(p?.price) > Number(order.total_price) && <p className="text-sm text-muted"><s>{fmt(p.price)}</s> · Скидка {fmt(Number(p.price) - Number(order.total_price))}</p>}<h2 className="text-3xl font-bold num">{fmt(order.total_price)}</h2></div>
      {can('purchasePriceAccess') && <div className="text-right text-sm"><p className="text-muted">Себестоимость</p><b>{Number(p?.purchase_price || 0) > 0 ? fmt(p?.purchase_price ?? '') : 'Не указана'}</b></div>}</div>
      <div className="mt-3 grid gap-2 border-t border-line pt-3 text-sm">
        <div className="flex justify-between"><span className="text-muted">Предоплата при оформлении</span><b>{fmt(String(custom.initial_prepayment ?? 0))}</b></div>
        <div className="flex justify-between"><span className="text-muted">Всего внесено</span><b>{fmt(order.paid)}</b></div>
        <div className="flex justify-between"><span className="text-muted">Остаток к оплате</span><b className={Number(detail.debt) > 0 ? 'text-danger' : 'text-success'}>{fmt(detail.debt)}</b></div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        {open && can('operationCashRegisterAccess') && Number(detail.debt) > 0 && <button className={btn('primary')} onClick={() => startPayment('payments')}>Принять оплату</button>}
        {open && can('returnOrderProductAccess') && Number(order.paid) > 0 && <button className={btn('secondary')} onClick={() => startPayment('refunds')}>Возврат</button>}
        {open && can('changeOrderInfoAccess') && <button className={btn('secondary')} onClick={edit}>Изменить заявку</button>}
        {open && can('deleteOrderAccess') && <button className={btn('ghost')} onClick={() => void cancel()}>Отменить заказ</button>}
      </div>
    </Card>
    {editing && <form className="grid gap-3" onSubmit={saveTerms}>
      <TermsFields terms={terms} setTerms={setTerms} discount={can('discountSaleAccess')} cost={can('orderPurchasePriceAccess') && can('changeOrderPositionAccess')} priceEditable={can('changeOrderPositionAccess')} />
      <div className="flex gap-2"><button className={btn('primary')} disabled={saving}>Сохранить</button><button type="button" className={btn('secondary')} onClick={() => setEditing(false)}>Отмена</button></div>
    </form>}
    {payment && <form className="grid gap-3 rounded-xl border border-line bg-surface p-4" onSubmit={savePayment}>
      <h2 className="font-bold">{payment === 'payments' ? 'Оплата телефона' : 'Возврат оплаты'}</h2>
      <Field label="Сумма, ₽"><input className={input} required type="number" min="1" step="1" max={Math.max(0, Number(payment === 'payments' ? detail.debt : order.paid))} value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      <PaymentFields registers={registers} locationId={order.location_id} bank={bank} setBank={setBank} registerId={registerId} setRegisterId={setRegisterId}/>
      <div className="flex gap-2"><button className={btn('primary')} disabled={saving}>Подтвердить</button><button type="button" className={btn('secondary')} onClick={() => setPayment(null)}>Отмена</button></div>
    </form>}
    <Section title="Оплаты и возвраты">
      {detail.transactions.length === 0 ? <p className="text-sm text-muted">Пока нет операций.</p> : <ul className="divide-y divide-line">{detail.transactions.map(t => <li key={t.id} className="flex justify-between gap-3 py-2 text-sm"><span>{dateFormat.format(new Date(t.date))} · {t.cash_item_name}<small className="block text-muted">{t.cash_register_name} · {t.is_bank ? 'безнал' : 'наличные'}</small></span><b className="num">{t.is_income ? '+' : '−'}{fmt(t.amount)}</b></li>)}</ul>}
    </Section>
    <Section title="История заявки"><ul className="divide-y divide-line">{detail.history.map(h => <li key={h.id} className="py-2 text-sm"><b>{h.title}</b><p className="text-xs text-muted">{dateFormat.format(new Date(h.created_at))} {h.employee_name || ''}</p>{h.text && <p>{h.text}</p>}</li>)}</ul></Section>
  </section>
}
