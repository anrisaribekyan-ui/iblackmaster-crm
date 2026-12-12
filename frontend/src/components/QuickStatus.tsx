import { confirmDialog, promptDialog } from './dialogs'
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { useAuth } from '../auth'
import StatusBadge, { type SmsMark } from './StatusBadge'
import { arrowNav } from './ui'

export type QuickStatusItem = {
  id: number
  name: string
  color: string
  comment_mode?: string
  role_access?: Record<string, { view?: boolean; set?: boolean; change?: boolean }>
}
export type QuickStatusGroup = { group: string; title: string; statuses: QuickStatusItem[] }

type Props = {
  status: { id: number; group: string; name: string; color: string | null | undefined; sms?: SmsMark }
  groups: QuickStatusGroup[]
  disabled?: boolean
  onPick: (next: QuickStatusItem, comment: string | null) => void
}

/**
 * Бейдж статуса в списке заказов: тап открывает быстрый выбор статуса (внизу на телефоне, рядом на компьютере).
 * Меняет статус тем же запросом, что и карточка заказа, — SMS, зарплата и склад срабатывают на сервере так же.
 * Закрывающие статусы («Выдан», «Без ремонта») тоже здесь, внизу списка, с подтверждением; если для выдачи
 * нужна оплата, сервер откажет и скажет почему.
 */
export default function QuickStatus({ status, groups, disabled, onPick }: Props) {
  const { me } = useAuth()
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const all = groups.flatMap((g) => g.statuses.map((s) => ({ ...s, group: g.group })))
  const current = all.find((s) => s.id === status.id)
  const allowed = (item: QuickStatusItem | undefined, right: 'set' | 'change') => {
    if (!me) return false
    if (me.is_owner) return true
    const access = item?.role_access?.[String(me.role_id)]
    return access?.[right] !== false // права роли не заданы — разрешено всем
  }
  const options = groups.flatMap((g) => g.statuses.map((s) => ({ ...s, group: g.group }))).filter((s) => allowed(s, 'set'))
  const canChange = status.group !== 'closed' && allowed(current, 'change') && options.length > 0

  useEffect(() => {
    if (!open) return
    // Список нарисован в конце страницы — переводим в него фокус; Esc и Tab закрывают и возвращают фокус на плашку
    const list = listRef.current
    ;(list?.querySelector<HTMLElement>('[aria-selected="true"]') ?? list?.querySelector<HTMLElement>('[role="option"]'))?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); setOpen(false); button.current?.focus() }
      else arrowNav(event, listRef.current, '[role="option"]')
    }
    const onOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!button.current?.contains(event.target) && !listRef.current?.contains(event.target)) setOpen(false)
    }
    const onViewportChange = (event: Event) => {
      if (event.target instanceof Node && listRef.current?.contains(event.target)) return
      if (window.matchMedia('(min-width: 768px)').matches) setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onOutside, true)
    window.addEventListener('scroll', onViewportChange, true)
    window.addEventListener('resize', onViewportChange)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onOutside, true)
      window.removeEventListener('scroll', onViewportChange, true)
      window.removeEventListener('resize', onViewportChange)
    }
  }, [open])

  if (!canChange) return <StatusBadge chip name={status.name} color={status.color} sms={status.sms} />

  const toggle = (event: MouseEvent) => {
    event.preventDefault() // внутри ссылки на заказ: не открываем карточку
    event.stopPropagation()
    if (disabled) return
    const rect = button.current?.getBoundingClientRect()
    if (rect) {
      const width = 260
      const height = Math.min(options.length * 44 + 16, 360)
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
      const top = rect.bottom + height + 8 > window.innerHeight ? Math.max(8, rect.top - height - 4) : rect.bottom + 4
      setPos({ top, left })
    }
    setOpen((value) => !value)
  }

  const pick = async (event: MouseEvent, next: QuickStatusItem) => {
    event.preventDefault()
    event.stopPropagation()
    setOpen(false)
    if (next.id === status.id) return
    if ((next as { group?: string }).group === 'closed' && !(await confirmDialog(`Закрыть заказ со статусом «${next.name}»?`))) return
    let comment: string | null = ''
    if (next.comment_mode && next.comment_mode !== 'none') {
      comment = await promptDialog(next.comment_mode === 'required' ? 'Укажите обязательный комментарий' : 'Комментарий к смене статуса (необязательно)', '', { required: next.comment_mode === 'required' })
      if (comment === null || (next.comment_mode === 'required' && !comment.trim())) return
    }
    onPick(next, comment || null)
  }

  return (
    <>
      <button ref={button} type="button" onClick={toggle} aria-haspopup="listbox" aria-expanded={open} aria-label={`Статус: ${status.name}. Изменить`}
        className="-mx-1 -my-2.5 inline-flex max-w-full items-center rounded-[9px] px-1 py-2.5 disabled:opacity-60" disabled={disabled}>
        <StatusBadge chip chevron name={status.name} color={status.color} sms={status.sms} />
      </button>
      {open && createPortal(
        <>
          <div className="fixed inset-0 z-40 bg-black/30 md:hidden" onClick={(event) => { event.preventDefault(); event.stopPropagation(); setOpen(false) }} aria-hidden />
          <ul ref={listRef} role="listbox" aria-label="Выберите статус"
            style={pos && window.matchMedia('(min-width: 768px)').matches ? { top: pos.top, left: pos.left, width: 260 } : undefined}
            className="quick-menu fixed inset-x-0 bottom-0 z-50 max-h-[70vh] overflow-y-auto rounded-t-2xl border border-line bg-surface p-2 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] shadow-[var(--shadow-pop)] md:inset-x-auto md:bottom-auto md:max-h-[360px] md:rounded-xl">
            {options.map((item, index) => (
              <li key={item.id} role="presentation" className={item.group === 'closed' && options[index - 1]?.group !== 'closed' ? 'mt-1 border-t border-line pt-1' : undefined}>
                <button type="button" role="option" aria-selected={item.id === status.id} onClick={(event) => void pick(event, item)}
                  className={`flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm hover:bg-canvas ${item.id === status.id ? 'bg-accent-soft font-medium' : ''}`}>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} aria-hidden />
                  <span className="min-w-0 flex-1 break-words">{item.name}{item.group === 'closed' && <small className="ml-1.5 text-muted">закрыть заказ</small>}</span>
                  {item.id === status.id && <span aria-hidden>✓</span>}
                </button>
              </li>
            ))}
          </ul>
        </>,
        document.body, // в стеклянной теме у предков есть blur: fixed-меню внутри них обрезалось и съезжало
      )}
    </>
  )
}
