import { useState, type FormEvent } from 'react'
import { useLocation } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import Icon from './icons'
import Modal from './Modal'

/** Плавающая кнопка «Идея для Анри»: любой сотрудник пишет, что неудобно или чего не хватает — владелец разбирает на странице «Идеи». */
export default function IdeaButton({ desktop = false }: { desktop?: boolean }) {
  const location = useLocation()
  const [open, setOpen] = useState(false)
  // На форме нового заказа внизу прилипает панель с кнопкой «Создать заказ» — на телефоне поднимаем лампочку над ней
  const raised = location.pathname === '/orders/new'
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState(false)

  const close = () => {
    setOpen(false)
    setError('')
    setSent(false)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!text.trim()) return
    setBusy(true)
    setError('')
    try {
      await api.post('/ideas', { text, page: location.pathname })
      setText('')
      setSent(true)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не получилось отправить. Попробуйте ещё раз')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Что неудобно или чего не хватает? Напишите — Анри увидит"
        aria-label="Идея для Анри"
        className={desktop ? 'hidden md:flex mx-3 mb-2 min-h-10 items-center justify-center gap-2 rounded-lg border border-rail-line bg-rail-hover px-3 text-sm font-medium text-white hover:bg-rail-line' : `md:hidden fixed right-3 z-30 flex h-11 min-w-11 items-center justify-center gap-2 rounded-full bg-rail text-sm font-medium text-white shadow-lg ring-1 ring-white/10 hover:opacity-90 md:bottom-5 md:right-5 md:h-10 md:px-4 ${raised ? 'bottom-[calc(env(safe-area-inset-bottom)+9.75rem)]' : 'bottom-[calc(env(safe-area-inset-bottom)+4.75rem)]'}`}
      >
        <Icon name="idea" className="h-[18px] w-[18px]" />
        <span className={desktop ? "" : "sr-only"}>Идея для Анри</span>
      </button>
      {open && (
        <Modal title="Идея для Анри" onClose={close}>
          {sent ? (
            <div className="grid gap-4">
              <p>Спасибо, идея отправлена. Анри её увидит и разберёт.</p>
              <div className="flex gap-2">
                <button className="rounded-md bg-accent font-semibold px-4 py-2 text-white" onClick={() => setSent(false)}>Написать ещё</button>
                <button className="rounded-md border border-line px-4 py-2" onClick={close}>Закрыть</button>
              </div>
            </div>
          ) : (
            <form onSubmit={(event) => void submit(event)} className="grid gap-3">
              <p className="text-sm text-muted">Что неудобно, чего не хватает, что можно улучшить — пишите всё, что пришло в голову. Страница, на которой вы сейчас, запомнится сама.</p>
              <textarea
                autoFocus
                rows={6}
                maxLength={5000}
                value={text}
                onChange={(event) => setText(event.target.value)}
                className="w-full rounded-md border border-line bg-surface p-3"
                placeholder="Например: в заказе не хватает кнопки…"
                aria-label="Текст идеи"
              />
              {error && <p className="text-danger" role="alert">{error}</p>}
              <button type="submit" disabled={busy || !text.trim()} className="rounded-md bg-accent font-semibold px-4 py-2.5 text-white disabled:opacity-50">
                {busy ? 'Отправляю…' : 'Отправить'}
              </button>
            </form>
          )}
        </Modal>
      )}
    </>
  )
}
