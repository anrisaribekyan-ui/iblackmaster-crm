import Skeleton from '../components/Skeleton'
import { getCurrentLocation } from '../currentLocation'
import { btn, PageHeader } from '../components/ui'
import PhoneInput from '../components/PhoneInput'
import PhoneReader from '../components/PhoneReader'
import { ClientCard, useIntakeHints, WarrantyAlert } from '../components/IntakeHints'
import PriceHints from '../components/PriceHints'
import { DevicePasswordInput } from '../components/PatternLock'
import { ChecklistInput, SignaturePad, useChecklistItems, type ChecklistValues } from '../components/Checklist'
import QuickOrderPicker, { type QuickOrder } from '../components/QuickOrderPicker'
import PartOrderModal, { DOSKA_BOARDS, INTAKE_MARK, linkPartsToOrder, partQuery, type AddedPart } from '../components/PartOrder'
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../api/client'
import { localInputToIso } from '../format'
import { useAuth } from '../auth'

type Location = { id: number; name: string }
type OrderType = { id: number; name: string; is_phone_preorder?: boolean }
type FormField = {
  id: number
  key: string
  label: string
  group: string
  data_type: string
  place: string
  is_required: boolean
  is_only_dictionary: boolean
  default_value: unknown
  items: string[] | null
  is_visible: boolean
}
type Counteragent = { id: number; name: string; phones: string | null }
type DeviceSuggestion = { id: number; brand_id: number; brand: string; model: string; name: string }
type Employee = { id: number; short_name: string }
type FormValues = Record<string, unknown>
type Choice = { id: number; name: string }
type CashRegisterOption = { id: number; location_id: number | null; name: string; accepts_cash: boolean; accepts_bank: boolean }

const inputClass = 'w-full rounded-md border border-line bg-surface px-3 py-2'
const groupTitles: Record<string, string> = {
  counteragent: 'Клиент',
  device: 'Устройство',
  other: 'Дополнительно',
  custom: 'Дополнительные поля',
}
const knownKeys = new Set([
  'name', 'phones', 'howKnow', 'deviceType', 'brand', 'model', 'sn', 'problem', 'completeSet',
  'appearance', 'color', 'password', 'orderNode', 'approximatePrice', 'prepayment', 'deadline',
  'isUrgent', 'master', 'manager',
])

function numberPart(place: string, index: number) {
  const result = Number(place.split('.')[index] ?? 0)
  return Number.isFinite(result) ? result : 0
}

function getRows(fields: FormField[]) {
  const grouped = new Map<string, Map<number, Map<number, FormField[]>>>()
  for (const field of fields.filter((item) => item.is_visible)) {
    if (!grouped.has(field.group)) grouped.set(field.group, new Map())
    const rows = grouped.get(field.group)!
    const rowIndex = numberPart(field.place, 0)
    const columnIndex = numberPart(field.place, 1)
    if (!rows.has(rowIndex)) rows.set(rowIndex, new Map())
    const columns = rows.get(rowIndex)!
    if (!columns.has(columnIndex)) columns.set(columnIndex, [])
    columns.get(columnIndex)!.push(field)
  }
  return [...grouped.entries()].map(([group, rows]) => ({
    group,
    rows: [...rows.entries()].sort(([a], [b]) => a - b).map(([row, columns]) => ({
      row,
      columns: [...columns.entries()].sort(([a], [b]) => a - b).map(([column, items]) => ({
        column,
        fields: items.sort((a, b) => numberPart(a.place, 2) - numberPart(b.place, 2)),
      })),
    })),
  }))
}

function initialValue(field: FormField, employeeId: number | undefined) {
  if (field.default_value !== null && field.default_value !== undefined) {
    if (
      typeof field.default_value === 'object'
      && !Array.isArray(field.default_value)
      && 'current_user' in field.default_value
      && employeeId
    ) return String(employeeId)
    return field.default_value
  }
  if (field.data_type === 'multiple') return []
  if (field.data_type === 'boolean') return false
  return ''
}

function toOptionalNumber(value: unknown) {
  const stringValue = String(value ?? '').trim()
  return stringValue ? Number(stringValue) : null
}

export default function OrderCreatePage() {
  const { me } = useAuth()
  const navigate = useNavigate()
  const [locations, setLocations] = useState<Location[]>([])
  // Начали заполнять и случайно закрыли вкладку — браузер переспросит
  const dirty = useRef(false)
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!dirty.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])
  const [orderTypes, setOrderTypes] = useState<OrderType[]>([])
  const [locationId, setLocationId] = useState('')
  const [orderTypeId, setOrderTypeId] = useState('')
  const [fields, setFields] = useState<FormField[]>([])
  const [values, setValues] = useState<FormValues>({})
  const [clientWish, setClientWish] = useState('')
  const [problems, setProblems] = useState<Choice[]>([])
  const [completeSets, setCompleteSets] = useState<Choice[]>([])
  const [howKnows, setHowKnows] = useState<Choice[]>([])
  const [masters, setMasters] = useState<Employee[]>([])
  const [managers, setManagers] = useState<Employee[]>([])
  const [deviceSuggestions, setDeviceSuggestions] = useState<DeviceSuggestion[]>([])
  const [counteragentId, setCounteragentId] = useState<number | null>(null)
  const [quickOrder, setQuickOrder] = useState<QuickOrder | null>(null)
  const checklistItems = useChecklistItems()
  const [checkIn, setCheckIn] = useState<ChecklistValues>({})
  const [signature, setSignature] = useState<string | null>(null)
  const [counteragentFound, setCounteragentFound] = useState('')
  const [lookupError, setLookupError] = useState('')
  const [loading, setLoading] = useState(true)
  const [fieldsLoading, setFieldsLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [partOpen, setPartOpen] = useState(false)
  const [parts, setParts] = useState<AddedPart[]>([])
  const [searchParams] = useSearchParams()
  const [registers, setRegisters] = useState<CashRegisterOption[]>([])
  const [prepayAmount, setPrepayAmount] = useState('')
  const [prepayRegister, setPrepayRegister] = useState('')
  const [prepayBank, setPrepayBank] = useState(false)
  const [createdId, setCreatedId] = useState<number | null>(null)
  const [prefillNote, setPrefillNote] = useState('')
  const prefilled = useRef(false)

  useEffect(() => {
    api.get<CashRegisterOption[]>('/cash-registers').then(setRegisters).catch(() => setRegisters([]))
  }, [])

  // «Повторить заказ» и «Принять ещё от клиента»: клиент (и для повтора — аппарат) подставляются из карточки заказа
  useEffect(() => {
    const repeatId = searchParams.get('repeat')
    const clientId = searchParams.get('client')
    if (loading || prefilled.current || (!repeatId && !clientId)) return
    prefilled.current = true
    const run = async () => {
      try {
        if (repeatId) {
          const d = await api.get<{ counteragent: Counteragent; order: Record<string, unknown> }>(`/orders/${repeatId}`)
          const o = d.order
          const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : [])
          setCounteragentId(d.counteragent.id)
          setCounteragentFound(d.counteragent.name)
          if (o.order_type_id) setOrderTypeId(String(o.order_type_id))
          setValues((current) => ({
            ...current,
            name: d.counteragent.name,
            phones: d.counteragent.phones ?? '',
            deviceType: o.device_type ?? current.deviceType,
            brand: o.brand ?? '', model: o.model ?? '', sn: o.serial ?? '', color: o.color ?? '',
            problem: list(o.problems), completeSet: list(o.complete_set),
          }))
          setPrefillNote(`Повтор заказа ${String(o.number ?? '')}: клиент и устройство подставлены, проверьте проблему и комплектацию.`)
        } else if (clientId) {
          const c = await api.get<Counteragent>(`/counteragents/${clientId}`)
          setCounteragentId(c.id)
          setCounteragentFound(c.name)
          setValues((current) => ({ ...current, name: c.name, phones: c.phones ?? '' }))
          setPrefillNote(`Новый заказ для клиента ${c.name}.`)
        }
      } catch {
        setPrefillNote('Не удалось подставить данные клиента — заполните форму вручную.')
      }
    }
    void run()
  }, [loading, searchParams])

  useEffect(() => {
    let active = true
    const load = async () => {
      setLoading(true)
      setError('')
      try {
        const [locationData, typeData, problemData, completeSetData, howKnowData, masterData, managerData] = await Promise.all([
          api.get<Location[]>('/locations'),
          api.get<OrderType[]>('/order-types'),
          api.get<Choice[]>('/problems'),
          api.get<Choice[]>('/complete-sets'),
          api.get<Choice[]>('/how-knows'),
          api.get<Employee[]>('/employees/short?master=1'),
          api.get<Employee[]>('/employees/short?manager=1'),
        ])
        if (!active) return
        setLocations(locationData)
        const repairTypes = typeData.filter(type => !type.is_phone_preorder)
        setOrderTypes(repairTypes)
        setProblems(problemData)
        setCompleteSets(completeSetData)
        setHowKnows(howKnowData)
        setMasters(masterData)
        setManagers(managerData)
        if (locationData.length) setLocationId(locationData.some((l) => String(l.id) === getCurrentLocation()) ? String(getCurrentLocation()) : String(locationData[0].id))
        if (repairTypes.length) setOrderTypeId(String(repairTypes[0].id))
      } catch (e) {
        if (active) setError(e instanceof ApiError ? e.message : 'Не удалось загрузить данные для создания заказа')
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!orderTypeId) {
      setFields([])
      setValues({})
      return
    }
    let active = true
    setFieldsLoading(true)
    setError('')
    api.get<FormField[]>(`/order-types/${orderTypeId}/fields`)
      .then((result) => {
        if (!active) return
        const visible = result.filter((field) => field.is_visible)
        setFields(visible)
        // Смена типа заказа не стирает то, что уже введено: общие поля переносятся
        setValues((current) => Object.fromEntries(
          visible.map((field) => [field.key, field.key in current ? current[field.key] : initialValue(field, me?.id)]),
        ))
        if (!visible.some((field) => field.key === 'phones')) {
          setCounteragentId(null)
          setCounteragentFound('')
        }
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof ApiError ? e.message : 'Не удалось загрузить поля заказа')
      })
      .finally(() => {
        if (active) setFieldsLoading(false)
      })
    return () => { active = false }
  }, [orderTypeId, me?.id])

  const updateValue = (key: string, value: unknown) => {
    setValues((current) => ({ ...current, [key]: value }))
    if (key === 'phones' || key === 'name') {
      setCounteragentId(null)
      setCounteragentFound('')
    }
  }

  const phoneValue = String(values.phones ?? '')
  useEffect(() => {
    const digits = phoneValue.replace(/\D/g, '')
    if (digits.length < 10) {
      setCounteragentFound('')
      setLookupError('')
      return
    }
    let active = true
    setLookupError('')
    const timer = window.setTimeout(async () => {
      try {
        const found = await api.get<Counteragent | null>(`/counteragents/by-phone?phone=${encodeURIComponent(phoneValue)}`)
        if (!active) return
        if (found) {
          setCounteragentId(found.id)
          setCounteragentFound(found.name)
          setValues((current) => ({ ...current, name: found.name }))
        } else {
          setCounteragentId(null)
          setCounteragentFound('')
        }
      } catch (e) {
        if (active) setLookupError(e instanceof ApiError ? e.message : 'Не удалось найти клиента по телефону')
      }
    }, 350)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [phoneValue])

  const deviceTerm = `${String(values.brand ?? '')} ${String(values.model ?? '')}`.trim()
  useEffect(() => {
    if (!deviceTerm) {
      setDeviceSuggestions([])
      return
    }
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.get<DeviceSuggestion[]>(`/devices/suggest?q=${encodeURIComponent(deviceTerm)}`)
        if (active) setDeviceSuggestions(result)
      } catch (e) {
        if (active) setError(e instanceof ApiError ? e.message : 'Не удалось найти устройство')
      }
    }, 250)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [deviceTerm])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!locationId || !orderTypeId) {
      setError('Выберите локацию и тип заказа')
      return
    }
    const missingRequired = fields.find((field) => {
      if (!field.is_required) return false
      const value = values[field.key]
      return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
    })
    if (missingRequired) {
      setError(`Заполните поле «${missingRequired.label}»`)
      return
    }
    const prepayOn = Boolean(values.prepayment)
    if (prepayOn && !(Number(prepayAmount.replace(',', '.')) > 0)) {
      setError('Вы отметили предоплату — укажите её сумму или снимите галочку')
      return
    }
    if (prepayOn && !prepayRegister) {
      setError('Выберите кассу, в которую приняли предоплату')
      return
    }
    setSaving(true)
    setError('')
    try {
      const howKnowId = toOptionalNumber(values.howKnow)
      const counteragent = counteragentId
        ? { id: counteragentId }
        : {
            name: String(values.name ?? '').trim(),
            phones: String(values.phones ?? '').trim() || null,
            how_know_id: howKnowId,
            is_buyer: true,
          }
      const customFields = Object.fromEntries(
        fields
          .filter((field) => !knownKeys.has(field.key))
          .map((field) => [field.key, values[field.key] ?? null]),
      )
      const payload = {
        location_id: Number(locationId),
        order_type_id: Number(orderTypeId),
        counteragent,
        device_type: values.deviceType ? String(values.deviceType) : null,
        brand: values.brand ? String(values.brand) : null,
        model: values.model ? String(values.model) : null,
        serial: values.sn ? String(values.sn) : null,
        problems: Array.isArray(values.problem) ? values.problem : [],
        complete_set: Array.isArray(values.completeSet) ? values.completeSet : [],
        appearance: Array.isArray(values.appearance) ? values.appearance : [],
        color: values.color ? String(values.color) : null,
        device_password: values.password ? String(values.password) : null,
        note: values.orderNode ? String(values.orderNode) : null,
        approximate_price: values.approximatePrice ? String(values.approximatePrice) : null,
        has_prepayment: Boolean(values.prepayment),
        deadline: localInputToIso(values.deadline as string | null),
        is_urgent: Boolean(values.isUrgent),
        how_know_id: howKnowId,
        custom_fields: { ...customFields, client_wish: clientWish.trim() },
        master_id: toOptionalNumber(values.master),
        manager_id: toOptionalNumber(values.manager),
        quick_order_id: quickOrder?.id ?? null,
        check_in: checkIn,
      }
      const created = await api.post<{ id: number; number: string }>('/orders', payload)
      if (signature) {
        // Заказ уже создан — подпись не должна его потерять, поэтому ошибку подписи не показываем как ошибку заказа
        await api.post(`/orders/${created.id}/signature`, { stage: 'in', image: signature }).catch(() => undefined)
      }
      // Запчасти уже лежат в «Что купить» — дописываем к ним номер заказа
      if (parts.length) await linkPartsToOrder(parts, created.number, me?.short_name ?? 'CRM')
      dirty.current = false
      if (prepayOn) {
        try {
          await api.post(`/orders/${created.id}/payments`, {
            cash_register_id: Number(prepayRegister),
            amount: prepayAmount.replace(',', '.'),
            is_bank: prepayBank,
            note: 'Предоплата при приёме',
          })
        } catch (e) {
          setCreatedId(created.id)
          setError(`Заказ ${created.number} создан, но предоплату записать не удалось: ${e instanceof ApiError ? e.message : 'ошибка'}. Откройте заказ и примите оплату вручную.`)
          return
        }
      }
      navigate(`/orders/${created.id}`)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Не удалось создать заказ')
    } finally {
      setSaving(false)
    }
  }

  const rows = useMemo(() => getRows(fields), [fields])
  const hints = useIntakeHints(counteragentId, String(values.sn ?? ''), String(values.brand ?? ''), String(values.model ?? ''))
  const isWarrantyType = Boolean(hints?.warranty_order_type_id) && Number(orderTypeId) === hints?.warranty_order_type_id
  const applyWarranty = (item: NonNullable<typeof hints>['warranty'][number]) => {
    if (!hints?.warranty_order_type_id) return
    // Смена типа перезагружает поля формы — введённые значения сохраняются в values
    setOrderTypeId(String(hints.warranty_order_type_id))
    setValues((current) => {
      const note = String(current.orderNode ?? '')
      const mark = `Гарантия по заказу ${item.number}`
      return {
        ...current,
        brand: current.brand || item.brand || current.brand,
        model: current.model || item.model || current.model,
        orderNode: note.includes(mark) ? note : note ? `${mark}. ${note}` : mark,
      }
    })
  }

  if (loading) return (
    <section className="max-w-6xl" role="status" aria-label="Загрузка формы заказа">
      <PageHeader title="Новый заказ" />
      <div className="grid gap-4">
        <div className="h-[86px] rounded-xl border border-line bg-surface" />
        <div className="h-[200px] rounded-xl border border-line bg-surface" />
        <div className="h-[280px] rounded-xl border border-line bg-surface" />
      </div>
    </section>
  )
  return (
    <section className="max-w-6xl">
      <PageHeader title="Новый заказ на ремонт"><Link className={btn('secondary')} to="/orders/phone-new">Телефон под заказ</Link></PageHeader>
      <p className="mb-3 text-sm text-muted">Клиент → устройство и неисправность → условия приёма</p>
      {prefillNote && <p role="status" className="mb-3 rounded-lg border border-accent-line bg-accent-soft p-3 text-sm">{prefillNote}</p>}
      {error && <p role="alert" className="mb-4 rounded-md border border-danger bg-danger-soft p-3 text-danger">{error}{createdId && <> <Link className="underline" to={`/orders/${createdId}`}>Открыть заказ</Link></>}</p>}
      {orderTypes.length === 0 ? (
        <p className="rounded-lg border border-line bg-surface p-5 text-muted">Нет активных типов заказов. Добавьте тип в настройках перед созданием заказа.</p>
      ) : (
        <form onSubmit={(event) => void submit(event)} onInput={() => { dirty.current = true }} className="grid gap-4">
          <div className="grid gap-3 rounded-xl border border-line bg-surface p-4 sm:grid-cols-2">
            <label className="grid gap-1 text-sm text-muted">Локация
              <select className={inputClass} value={locationId} onChange={(event) => setLocationId(event.target.value)} required>
                <option value="" disabled>Выберите локацию</option>
                {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm text-muted">Тип заказа
              <select className={inputClass} value={orderTypeId} onChange={(event) => setOrderTypeId(event.target.value)} required>
                {orderTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
              </select>
            </label>
          </div>
          <PhoneReader onRead={(phone) => setValues((current) => ({
            ...current,
            brand: current.brand || (phone.product_type?.startsWith('iPhone') || phone.product_type?.startsWith('iPad') ? 'Apple' : current.brand),
            model: current.model || phone.model_name || current.model,
            sn: current.sn || phone.serial || current.sn,
          }))} />
          {!fieldsLoading && fields.length > 0 && (
            <div className="rounded-xl border border-line bg-surface p-4">
              <QuickOrderPicker
                model={String(values.model ?? '')}
                selected={quickOrder}
                onSelect={(q) => {
                  setQuickOrder(q)
                  if (!q) return
                  // Подставляем устройство, неисправность и цену; уже введённое клиентом не затираем
                  setValues((current) => ({
                    ...current,
                    deviceType: current.deviceType || q.device_type || current.deviceType,
                    brand: current.brand || q.brand || current.brand,
                    model: current.model || q.model || current.model,
                    problem: Array.from(new Set([...(Array.isArray(current.problem) ? (current.problem as string[]) : []), ...q.problems])),
                    approximatePrice: q.approximate_price || (q.total ? String(q.total) : current.approximatePrice),
                  }))
                }}
              />
            </div>
          )}
          {fieldsLoading ? (
            <Skeleton rows={4} />
          ) : fields.length === 0 ? (
            <p className="rounded-lg border border-line bg-surface p-4 text-muted">Для этого типа заказа не настроены поля формы.</p>
          ) : (
            <div className="space-y-3">
              {rows.map(({ group, rows: groupRows }) => (
                <IntakeGroup key={`${orderTypeId}:${group}`} title={groupTitles[group] ?? group}
                  collapsible={(group === 'other' || group === 'custom') && !groupRows.some(row => row.columns.some(column => column.fields.some(field => field.is_required)))}>

                  <div className="space-y-3">
                    {groupRows.map(({ row, columns }) => {
                      const columnCount = Math.max(...columns.map((column) => column.column)) + 1
                      return (
                        <div
                          key={row}
                          // На телефоне поля одно под другим, с планшета — колонки из настройки формы
                          className="grid gap-3 sm:[grid-template-columns:var(--form-cols)]"
                          style={{ '--form-cols': `repeat(${columnCount}, minmax(0, 1fr))` } as CSSProperties}
                        >
                          {columns.map(({ column, fields: columnFields }) => (
                            <div key={column} className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-3">
                              {columnFields.map((field) => (
                                <Fragment key={field.id}>
                                <DynamicField
                                  field={field}
                                  value={values[field.key]}
                                  choices={
                                    field.key === 'problem' ? problems
                                      : field.key === 'completeSet' ? completeSets
                                        : field.key === 'howKnow' ? howKnows
                                          : field.key === 'master' ? masters
                                            : field.key === 'manager' ? managers
                                              : []
                                  }
                                  deviceSuggestions={field.key === 'brand' || field.key === 'model' ? deviceSuggestions : []}
                                  onChange={(value) => updateValue(field.key, value)}
                                  onChooseDevice={(device) => setValues((current) => ({ ...current, brand: device.brand, model: device.model }))}
                                  lookupError={field.key === 'phones' ? lookupError : ''}
                                  counteragentFound={field.key === 'phones' ? counteragentFound : ''}
                                  onNewCounteragent={() => {
                                    setCounteragentId(null)
                                    setCounteragentFound('')
                                  }}
                                />
                                {field.key === 'model' && (
                                  // «Цена за 3 секунды» — сразу под моделью, пока приёмщик разговаривает с клиентом
                                  <PriceHints
                                    brand={String(values.brand ?? '')}
                                    model={String(values.model ?? '')}
                                    onPick={(price) => setValues((current) => ({ ...current, approximatePrice: price }))}
                                  />
                                )}
                                </Fragment>
                              ))}
                            </div>
                          ))}
                        </div>
                      )
                    })}
                  </div>
                  {group === 'counteragent' && hints?.client && <ClientCard client={hints.client} />}
                  {group === 'device' && hints && <div className="mt-3"><WarrantyAlert hints={hints} isWarrantyType={isWarrantyType} onApply={applyWarranty} /></div>}
                  {group === 'device' && (
                    <div className="mt-4 grid gap-2">
                      <button
                        type="button"
                        onClick={() => setPartOpen(true)}
                        className="flex items-center justify-center gap-2 rounded-lg bg-accent px-4 py-3 text-base font-semibold text-accent-ink shadow-sm transition-transform active:scale-[0.98] sm:justify-self-start"
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="9" cy="20" r="1.4" /><circle cx="18" cy="20" r="1.4" /><path d="M2.5 3.5h2.6l2.4 11.2a1.6 1.6 0 0 0 1.6 1.3h8.4a1.6 1.6 0 0 0 1.6-1.2l1.6-6.8H6.2" /></svg>
                        Заказать запчасть
                      </button>
                      {parts.length > 0 && (
                        <ul className="grid gap-1 text-sm" aria-label="Запчасти в «Что купить»">
                          {parts.map((part) => (
                            <li key={part.id} className="flex items-start gap-2 rounded-md bg-canvas px-3 py-2">
                              <span className="text-success" aria-hidden>✓</span>
                              <span className="min-w-0 flex-1">
                                <span className="break-words">{part.text}</span>
                                <span className="text-xs text-muted">
                                  в «Что купить» · {DOSKA_BOARDS.find((b) => b.id === part.loc)?.name}
                                  {part.shop ? ` · ${part.shop}` : ''}
                                </span>
                              </span>
                              {part.price !== null && <span className="num shrink-0 font-medium">{part.price.toLocaleString('ru-RU')} ₽</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                </IntakeGroup>
              ))}
            </div>
          )}
          {!fieldsLoading && fields.length > 0 && (
            <section className="rounded-xl border border-line bg-surface p-4">
              <label className="grid gap-1 text-sm text-muted">
                <span className="font-semibold text-ink">Пожелание клиента</span>
                <textarea
                  className={inputClass}
                  rows={3}
                  maxLength={2000}
                  value={clientWish}
                  onChange={(event) => setClientWish(event.target.value)}
                  placeholder="Например, сохранить данные или согласовать стоимость до ремонта"
                />
              </label>
            </section>
          )}
          {Boolean(values.prepayment) && (
            <section className="grid gap-3 rounded-xl border border-accent bg-surface p-4 sm:grid-cols-3">
              <h2 className="font-semibold sm:col-span-3">Предоплата</h2>
              <label className="grid gap-1 text-sm text-muted">Сумма, ₽
                <input className={inputClass} inputMode="decimal" value={prepayAmount} onChange={(e) => setPrepayAmount(e.target.value)} placeholder="Например, 1000" />
              </label>
              <label className="grid gap-1 text-sm text-muted">Куда приняли
                <select className={inputClass} value={prepayRegister} onChange={(e) => setPrepayRegister(e.target.value)}>
                  <option value="">— Выберите кассу —</option>
                  {registers.filter((r) => (r.accepts_cash || r.accepts_bank) && (r.location_id == null || String(r.location_id) === locationId))
                    .map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-sm text-muted">Способ
                <select className={inputClass} value={prepayBank ? 'bank' : 'cash'} onChange={(e) => setPrepayBank(e.target.value === 'bank')}>
                  <option value="cash">Наличные</option>
                  <option value="bank">Карта / перевод</option>
                </select>
              </label>
              <p className="text-xs text-muted sm:col-span-3">Сумма запишется в заказ как оплата, появится в кассе и в квитанции. Недостающее клиент доплатит при выдаче.</p>
            </section>
          )}
          {!fieldsLoading && fields.length > 0 && checklistItems.length > 0 && (
            <section className="rounded-xl border border-line bg-surface p-4">
              <h2 className="mb-1 font-semibold">Проверка при приёме</h2>
              <p className="mb-3 text-sm text-muted">Что работает у аппарата сейчас — при споре после ремонта это главный аргумент.</p>
              <ChecklistInput items={checklistItems} value={checkIn} onChange={setCheckIn} />
              <div className="mt-4">
                <SignaturePad onChange={setSignature} />
              </div>
            </section>
          )}
          {fields.length > 0 && (
            /* Кнопки прилипают к низу окна: «Создать заказ» всегда под рукой, как бы длинна ни была форма */
            <div className="sticky bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] z-10 -mx-1 flex justify-end gap-2 rounded-xl border border-line bg-surface/95 p-2 shadow-[var(--shadow-pop)] backdrop-blur max-md:pr-[4.5rem] md:bottom-3 md:pr-48">
              <button type="button" className={btn('ghost', 'md', 'h-11 px-4')} onClick={() => navigate('/orders')}>Отмена</button>
              <button disabled={saving || fieldsLoading} className={btn('primary', 'md', 'h-11 flex-1 px-6 text-[15px] sm:flex-none')}>
                {saving ? 'Создание…' : 'Создать заказ'}
              </button>
            </div>
          )}
        </form>
      )}
      {partOpen && (
        <PartOrderModal
          initialQuery={partQuery(Array.isArray(values.problem) ? (values.problem as string[]) : [], String(values.brand ?? ''), String(values.model ?? ''))}
          locationName={locations.find((location) => String(location.id) === locationId)?.name ?? null}
          author={me?.short_name ?? 'CRM'}
          note={[
            INTAKE_MARK,
            [values.brand, values.model].filter(Boolean).join(' '),
            [values.name, values.phones].filter(Boolean).join(', '),
          ].filter(Boolean).join(' · ')}
          onClose={() => setPartOpen(false)}
          onAdded={(part) => setParts((current) => [...current, part])}
        />
      )}
    </section>
  )
}

function IntakeGroup({ title, collapsible, children }: { title: string; collapsible: boolean; children: ReactNode }) {
  // Native details keeps fields mounted and preserves input and validation state.
  if (collapsible) return (
    <details className="rounded-xl border border-line bg-surface p-4" open onInvalidCapture={(event) => { event.currentTarget.open = true }}>
      <summary className="cursor-pointer font-semibold list-none flex items-center justify-between gap-2">{title}<span className="text-xs font-normal text-muted">Дополнительно · свернуть / раскрыть</span></summary>
      <div className="mt-3">{children}</div>
    </details>
  )
  return <section className="rounded-xl border border-line bg-surface p-4"><h2 className="mb-3 font-semibold">{title}</h2>{children}</section>
}

function DynamicField({
  field,
  value,
  choices,
  deviceSuggestions,
  onChange,
  onChooseDevice,
  lookupError,
  counteragentFound,
  onNewCounteragent,
}: {
  field: FormField
  value: unknown
  choices: Choice[] | Employee[]
  deviceSuggestions: DeviceSuggestion[]
  onChange: (value: unknown) => void
  onChooseDevice: (device: DeviceSuggestion) => void
  lookupError: string
  counteragentFound: string
  onNewCounteragent: () => void
}) {
  const [suggestOpen, setSuggestOpen] = useState(false)
  const label = <span>{field.label}{field.is_required && <span className="ml-1 text-danger">*</span>}</span>
  let control: ReactNode
  if (field.data_type === 'multiple' && field.key !== 'phones') {
    const selected = Array.isArray(value) ? value.map(String) : []
    const suggestions = choices.map((choice) => 'name' in choice ? choice.name : choice.short_name)
    control = (
      <MultiValueInput
        value={selected}
        suggestions={suggestions}
        placeholder={field.is_only_dictionary ? 'Выберите из списка' : 'Добавить и Enter'}
        onChange={onChange}
      />
    )
  } else if (field.key === 'brand' || field.key === 'model') {
    control = (
      <div className="relative">
        <input
          className={inputClass}
          value={String(value ?? '')}
          required={field.is_required}
          onChange={(event) => { onChange(event.target.value); setSuggestOpen(true) }}
          onFocus={() => setSuggestOpen(true)}
          onBlur={() => setSuggestOpen(false)}
          onKeyDown={(event) => { if (event.key === 'Escape') setSuggestOpen(false) }}
          autoComplete="off"
        />
        {suggestOpen && deviceSuggestions.length > 0 && (
          <ul className="absolute z-10 mt-1 max-h-48 w-full overflow-auto rounded-md border border-line bg-surface shadow-lg">
            {deviceSuggestions.map((device) => (
              <li key={device.id}><button type="button" className="w-full px-3 py-2 text-left hover:bg-canvas" onMouseDown={(e) => e.preventDefault()} onClick={() => { onChooseDevice(device); setSuggestOpen(false) }}>{device.name}</button></li>
            ))}
          </ul>
        )}
      </div>
    )
  } else if (field.key === 'howKnow' || field.key === 'master' || field.key === 'manager' || field.data_type === 'enum') {
    const options = field.key === 'master' || field.key === 'manager'
      ? (choices as Employee[]).map((choice) => ({ value: String(choice.id), label: choice.short_name }))
      : field.key === 'howKnow'
        ? (choices as Choice[]).map((choice) => ({ value: String(choice.id), label: choice.name }))
        : (field.items ?? []).map((item) => ({ value: item, label: item }))
    control = (
      <select className={inputClass} value={String(value ?? '')} required={field.is_required} onChange={(event) => onChange(event.target.value)}>
        {!field.is_required && <option value="">— Не выбрано —</option>}
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    )
  } else if (field.key === 'password') {
    control = <DevicePasswordInput className={inputClass} value={String(value ?? '')} onChange={(v) => onChange(v)} />
  } else if (field.data_type === 'boolean') {
    control = <input type="checkbox" checked={Boolean(value)} onChange={(event) => onChange(event.target.checked)} />
  } else if (field.data_type === 'text') {
    control = <textarea className={inputClass} value={String(value ?? '')} required={field.is_required} rows={3} onChange={(event) => onChange(event.target.value)} />
  } else {
    const inputType = field.key === 'phones'
      ? 'tel'
      : field.data_type === 'date'
        ? 'date'
        : field.data_type === 'dateTime'
          ? 'datetime-local'
          : field.data_type === 'number' || field.data_type === 'money'
            ? 'number'
            : 'text'
    control = field.key === 'phones' ? (
      <PhoneInput className="bg-surface" value={String(value ?? '')} required={field.is_required} onChange={(v) => onChange(v)} />
    ) : (
      <input
        className={inputClass}
        type={inputType}
        step={field.data_type === 'money' || field.data_type === 'number' ? 'any' : undefined}
        value={String(value ?? '')}
        required={field.is_required}
        onChange={(event) => onChange(event.target.value)}
        autoComplete={field.key === 'phones' ? 'tel' : 'off'}
      />
    )
  }

  // Поля с кнопками внутри (подсказки, «+») нельзя оборачивать в <label>: клик по кнопке
  // перехватывается label и значение не добавляется.
  const Wrapper = (field.data_type === 'multiple' && field.key !== 'phones') || field.key === 'password' ? 'div' : 'label'
  return (
    <Wrapper className="grid gap-1 text-sm text-muted">
      {label}
      {control}
      {field.key === 'phones' && counteragentFound && (
        <span className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted">
          Найден клиент: {counteragentFound}
          <button type="button" className="text-accent" onClick={onNewCounteragent}>Создать нового</button>
        </span>
      )}
      {lookupError && field.key === 'phones' && <span role="alert" className="text-xs text-danger">{lookupError}</span>}
    </Wrapper>
  )
}

function MultiValueInput({
  value,
  suggestions,
  placeholder,
  onChange,
}: {
  value: string[]
  suggestions: string[]
  placeholder: string
  onChange: (value: string[]) => void
}) {
  const [draft, setDraft] = useState('')
  const matching = suggestions.filter((item) => item.toLocaleLowerCase('ru-RU').includes(draft.toLocaleLowerCase('ru-RU')) && !value.includes(item)).slice(0, 8)
  const add = (raw: string) => {
    const item = raw.trim()
    if (item && !value.includes(item)) onChange([...value, item])
    setDraft('')
  }
  return (
    <div className="min-w-0">
      {value.length > 0 && (
        <ul className="mb-1 flex flex-wrap gap-1">
          {value.map((item) => (
            <li key={item} className="flex items-center gap-1 rounded-full bg-canvas px-2 py-1 text-xs text-ink">
              {item}<button type="button" aria-label={`Убрать ${item}`} className="-my-1.5 -mr-1.5 grid h-8 w-8 place-items-center rounded-md text-base leading-none text-danger hover:bg-danger-soft" onClick={() => onChange(value.filter((valueItem) => valueItem !== item))}>×</button>
            </li>
          ))}
        </ul>
      )}
      <div className="relative flex gap-1">
        <input
          className={`${inputClass} min-w-0 flex-1`}
          value={draft}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          // Набрали и ушли дальше (или нажали «Создать») без Enter — текст всё равно должен попасть в заказ
          onBlur={() => add(draft)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ',') {
              event.preventDefault()
              add(draft)
            }
          }}
          autoComplete="off"
        />
        <button type="button" className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-line text-lg leading-none md:h-9 md:w-9" aria-label="Добавить" onMouseDown={(e) => e.preventDefault()} onClick={() => add(draft)}>+</button>
        {draft && matching.length > 0 && (
          <ul className="absolute left-0 top-full z-10 mt-1 max-h-40 w-full overflow-auto rounded-md border border-line bg-surface shadow-lg">
            {matching.map((item) => <li key={item}><button type="button" className="w-full px-3 py-2 text-left hover:bg-canvas" onMouseDown={(e) => e.preventDefault()} onClick={() => add(item)}>{item}</button></li>)}
          </ul>
        )}
      </div>
      {suggestions.length > 0 && !draft && (
        <div className="mt-1 flex flex-wrap gap-1">
          {suggestions.slice(0, 5).filter((item) => !value.includes(item)).map((item) => <button key={item} type="button" className="rounded-full border border-line px-2 py-0.5 text-xs text-muted hover:text-ink" onClick={() => add(item)}>{item}</button>)}
        </div>
      )}
    </div>
  )
}
