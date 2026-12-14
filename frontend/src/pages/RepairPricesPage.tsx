import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, getRetrospectiveAt } from '../api/client'
import { compactPriceFile } from '../api/priceWorkbook'
import { useAuth } from '../auth'
import Modal from '../components/Modal'
type Price = { id: string; model: string; service: string; quality: string; price: string; cost?: string; duration: string; note: string; archived: boolean }
const empty = (): Price => ({id:'',model:'',service:'',quality:'',price:'',cost:'',duration:'',note:'',archived:false})
const field = 'rounded-md border border-line bg-surface px-3 py-2 w-full'
export default function RepairPricesPage() {
  const {me} = useAuth()
  const [items,setItems] = useState<Price[]>([])
  const [model,setModel] = useState('')
  const [query,setQuery] = useState('')
  const [edit,setEdit] = useState<Price|null>(null)
  const [archived,setArchived] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [message,setMessage] = useState('')
  const load = async () => { try {setItems(await api.get<Price[]>('/repair-prices'))} catch(e){setError(String(e))} }
  useEffect(()=>{void load()},[])
  const models = [...new Set(items.map(x=>x.model))].sort((a,b)=>a.localeCompare(b,'ru',{numeric:true}))
  const shown = items.filter(x=>(archived || !x.archived) && (!model || x.model===model || x.model==='Все iPhone') && [x.model,x.service,x.quality,x.note].join(' ').toLowerCase().includes(query.toLowerCase()))
  const save = async (e:FormEvent) => {
    e.preventDefault(); if(!edit || busy)return
    setBusy(true);setError('')
    try {const {id,...body}=edit; if(id)await api.put('/repair-prices/'+id,body);else await api.post('/repair-prices',body);setEdit(null);await load()} catch(e){setError(String(e))} finally{setBusy(false)}
  }
  const upload = async(file:File) => {
    if (getRetrospectiveAt()) {setError('Выйдите из ретроспективного режима перед импортом прайса.');return}
    setBusy(true);setError('');setMessage('')
    try {
      const compact = await compactPriceFile(file)
      const form = new FormData()
      form.append('file', compact)
      const result = await api.upload<{added:number;total:number}>('/repair-prices/import',form)
      setMessage('Добавлено: '+result.added+'; всего: '+result.total)
      await load()
    } catch (e) {
      if(e instanceof ApiError) setError(e.status===413?'Слишком большой файл. Удалите картинки из Excel и повторите.':e.message+(e.status?' (HTTP '+e.status+')':''))
      else setError(e instanceof Error?e.message:String(e))
    } finally {setBusy(false)}
  }
  return <section>
    <div className="mb-4 flex flex-wrap items-center gap-3"><h1 className="text-2xl font-bold">Прайс-лист iPhone</h1>
    {me?.is_owner && <><button className="rounded-md bg-accent px-4 py-2 text-white" onClick={()=>setEdit({...empty(),model})}>+ Добавить позицию</button>
    <label className="cursor-pointer rounded-md border border-line bg-surface px-3 py-2">Импорт Excel<input type="file" accept=".xlsx" className="sr-only" disabled={busy} onChange={e=>{const f=e.target.files?.[0];if(f)void upload(f);e.target.value=''}}/></label>
    <label><input type="checkbox" checked={archived} onChange={e=>setArchived(e.target.checked)}/> Архив</label></>}
    </div>
    <div className="mb-3 grid gap-2 sm:grid-cols-2"><select className={field} value={model} onChange={e=>setModel(e.target.value)}><option value="">Все модели</option>{models.map(m=><option key={m}>{m}</option>)}</select><input className={field} placeholder="Поиск услуги" value={query} onChange={e=>setQuery(e.target.value)}/></div>
    {busy && <p>Обработка…</p>}{error && <p role="alert" className="text-danger">{error}</p>}{message && <p className="text-success">{message}</p>}
    <p className="mb-2 text-muted">Позиций: {shown.length}. Исходные цены Mosdisplay, с учётом ручных изменений.</p>
    <div className="overflow-auto rounded-xl border border-line bg-surface"><table className="w-full text-sm"><thead><tr>{['Модель','Услуга / качество','Цена, ₽','Срок','Условия',...(me?.is_owner?['Действия']:[])].map(h=><th key={h} className="p-3 text-left">{h}</th>)}</tr></thead><tbody className="divide-y divide-line">{shown.map(x=><tr key={x.id} className={x.archived?'opacity-60':''}><td className="p-3">{x.model}</td><td className="p-3">{x.service}{x.quality && <small className="block text-muted">{x.quality}</small>}</td><td className="p-3 font-semibold whitespace-pre-line">{x.price}{x.cost && <small className="block text-muted">Себест.: {x.cost}</small>}</td><td className="p-3">{x.duration}</td><td className="p-3 whitespace-pre-line">{x.note}</td>{me?.is_owner && <td className="p-3"><button className="text-accent" onClick={()=>setEdit({...x})}>Изменить</button><button className="ml-2 text-muted" onClick={()=>setEdit({...x,id:'',archived:false})}>Копировать</button></td>}</tr>)}</tbody></table></div>
    {edit && <Modal title={edit.id?'Изменить позицию':'Новая позиция'} onClose={()=>setEdit(null)}><form className="grid gap-3" onSubmit={save}>{([['model','Модель'],['service','Услуга'],['quality','Качество'],['price','Цена / варианты цены'],['cost','Себестоимость'],['duration','Срок'],['note','Условия']] as const).map(([k,label])=><label key={k} className="grid gap-1">{label}<input className={field} required={['model','service','price'].includes(k)} value={edit[k]??''} onChange={e=>setEdit({...edit,[k]:e.target.value})}/></label>)}<label><input type="checkbox" checked={edit.archived} onChange={e=>setEdit({...edit,archived:e.target.checked})}/> В архиве</label>{error && <p className="text-danger">{error}</p>}<button disabled={busy} className="rounded-md bg-accent px-4 py-2 text-white">Сохранить</button></form></Modal>}
  </section>
}
