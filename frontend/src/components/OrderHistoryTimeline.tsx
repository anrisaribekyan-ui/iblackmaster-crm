import { useState } from 'react'
import StatusBadge from './StatusBadge'

type Event = { id: number; type: string; title: string; text: string | null; data: Record<string, unknown>; created_at: string; employee_name: string | null; status: { name: string; color: string } | null }
type Category = 'all' | 'status' | 'money' | 'work' | 'comment'
const categories: {key: Category; label: string}[] = [{key:'all',label:'Все'},{key:'status',label:'Статусы'},{key:'money',label:'Оплаты'},{key:'work',label:'Работы'},{key:'comment',label:'Комментарии'}]
const date = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'long',year:'numeric'})
const time = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit'})
const full = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'})
function stamp(value:string, formatter:Intl.DateTimeFormat) {
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? value : formatter.format(d)
}
function style(item:Event): {category:Category; icon:string; tone:string} {
  if(item.type==='created') return {category:'status',icon:'+',tone:'bg-accent-soft text-accent-strong'}
  if(item.type==='status') return {category:'status',icon:'↔',tone:'bg-accent-soft text-accent-strong'}
  if(item.type==='payment'||item.type==='tip') return {category:'money',icon:'₽',tone:'bg-success-soft text-success'}
  if(item.type==='refund'||item.type==='delete_cash') return {category:'money',icon:'↩',tone:'bg-danger-soft text-danger'}
  if(/work|product/.test(item.type)) return {category:'work',icon:'⚒',tone:'bg-warning-soft text-warning'}
  if(item.type==='comment') return {category:'comment',icon:'✎',tone:'bg-line-soft text-ink'}
  if(item.type==='deleted') return {category:'all',icon:'×',tone:'bg-danger-soft text-danger'}
  return {category:'all',icon:'•',tone:'bg-line-soft text-ink-2'}
}
export default function OrderHistoryTimeline({items}:{items:Event[]}) {
  const [filter,setFilter]=useState<Category>('all')
  const visible=items.filter(item=>filter==='all'||style(item).category===filter)
  return <>
    <div className="mb-4 flex flex-wrap gap-1.5" aria-label="Фильтр истории">
      {categories.map(c=><button key={c.key} type="button" aria-pressed={filter===c.key} onClick={()=>setFilter(c.key)} className={'rounded-full border px-3 py-1.5 text-xs font-medium '+(filter===c.key?'border-accent-line bg-accent-soft text-accent-strong':'border-line text-muted hover:bg-line-soft')}>{c.label}</button>)}
    </div>
    {!visible.length ? <p className="py-3 text-sm text-muted">{items.length?'Нет событий по выбранному фильтру.':'История пока пуста.'}</p> :
    <ol className="space-y-3">
      {visible.map((item,i)=>{
        const meta=style(item)
        const day=stamp(item.created_at,date)
        const newDay=i===0||stamp(visible[i-1].created_at,date)!==day
        return <li key={item.id}>
          {newDay&&<h3 className="mb-2 mt-4 flex items-center gap-2 text-xs font-bold text-ink-2 first:mt-0"><span>{day}</span><span className="h-px flex-1 bg-line"/></h3>}
          <div className="relative flex items-start gap-2.5">
            {i<visible.length-1&&stamp(visible[i+1].created_at,date)===day&&<span aria-hidden className="absolute bottom-[-12px] left-[15px] top-8 w-px bg-line-strong"/>}
            <span aria-hidden className={'relative grid h-8 w-8 shrink-0 place-items-center rounded-full text-base font-bold '+meta.tone}>{meta.icon}</span>
            <div className="min-w-0 flex-1 rounded-lg border border-line bg-canvas/40 p-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <p className="text-sm font-bold text-ink">{item.title}</p>
                <time dateTime={item.created_at} className="num text-xs font-semibold text-ink-2">{stamp(item.created_at,time)}</time>
              </div>
              {item.status&&<p className="mt-1"><StatusBadge name={item.status.name} color={item.status.color}/></p>}
              {item.text&&<p className={'mt-1 break-words whitespace-pre-wrap text-sm '+(meta.category==='money'?'font-semibold '+(item.type==='payment'||item.type==='tip'?'text-success':'text-danger'):'text-ink-2')}>{item.text}</p>}
              {typeof item.data?.retrospective_at==='string'&&<p className="mt-1 rounded-md bg-warning-soft px-2 py-1 text-xs text-warning">Задним числом: {stamp(item.data.retrospective_at,full)}</p>}
              <p className="mt-1.5 text-xs text-muted">{item.employee_name??'Система'}</p>
            </div>
          </div>
        </li>
      })}
    </ol>}
  </>
}
