import { useState } from 'react'
import { getRetrospectiveAt, setRetrospectiveAt } from '../api/client'

const moscowInput = (date: Date) => new Date(date.getTime() + 3 * 3600000).toISOString().slice(0, 16)

export default function RetrospectiveMode() {
  const [active, setActive] = useState(getRetrospectiveAt)
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState(() => moscowInput(new Date(Date.now() - 86400000)))
  const [error, setError] = useState('')
  const enable = () => {
    const date = new Date(value + ':00+03:00')
    if (!value || !Number.isFinite(date.getTime()) || date.getTime() >= Date.now()) {
      setError('Выберите прошедшую дату и время по Москве')
      return
    }
    const iso = date.toISOString()
    setRetrospectiveAt(iso)
    setActive(iso)
    setOpen(false)
    setError('')
  }
  const disable = () => {
    setRetrospectiveAt(null)
    setActive(null)
    setOpen(false)
    setError('')
  }
  return <section className={active ? 'sticky top-0 z-30 mb-3 rounded-lg border border-amber-500 bg-amber-100 p-3 text-amber-950' : 'mb-3 text-sm'}>
    {active ? <div className="flex flex-wrap items-center justify-between gap-2">
      <div><strong>Ретроспективный режим</strong><p>{new Date(active).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК · новые операции учитываются задним числом</p></div>
      <button type="button" className="rounded border border-amber-700 px-3 py-2 font-semibold" onClick={disable}>Вернуться в настоящее</button>
    </div> : <button type="button" className="rounded-md border border-line bg-surface px-3 py-2 text-muted" onClick={() => setOpen(!open)}>Ретроспективный режим</button>}
    {active && <button type="button" className="mt-2 text-sm underline" onClick={() => setOpen(!open)}>Изменить дату</button>}
    {open && <div className="mt-2 rounded-md border border-line bg-surface p-3 text-ink">
      <label className="block text-sm">Дата и время операции (МСК)<input type="datetime-local" value={value} max={moscowInput(new Date())} onChange={(e) => setValue(e.target.value)} className="mt-1 block rounded-md border border-line bg-surface p-2" /></label>
      <p className="my-2 text-xs text-muted">Только внутренний учёт CRM: заказы, статусы, продажи, оплаты, кассовые операции. Время внесения сохраняется. Остатки касс и склада изменяются при внесении; прошлые остатки и себестоимость не реконструируются. Остальные изменения требуют выхода из режима.</p>
      {error && <p className="text-sm text-danger">{error}</p>}
      <button type="button" onClick={enable} className="rounded-md bg-accent px-3 py-2 font-semibold text-accent-ink">Включить</button>
    </div>}
  </section>
}
