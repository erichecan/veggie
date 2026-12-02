'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  priceOf, factorOf, UNSET_UOM_LABEL, resolveAddableUom, dupKey,
  computeDuplicateCounts, mergeDuplicateLines as mergeDuplicateLinesCore,
} from '@/lib/sale-uom'
import { useSaleUomOptions } from '@/hooks/use-sale-uom-options'
import { DuplicateProductAlert } from '@/components/classic/DuplicateProductAlert'
import { useParams, useRouter } from 'next/navigation'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { toast } from 'sonner'
import { apiGet, apiPut } from '@/lib/api'
import { formatDriverSlotFromOrder, type DriverSlotInfo } from '@/lib/driver-slot'
import OrderLineEditor from '@/components/classic/OrderLineEditor'
import OrderAdjustmentsPanel from '@/components/orders/order-adjustments-panel'
import type { Order, Customer, OdooPricelist as Pricelist, CustomerPriceType } from '@/lib/types'
import { displayOrderCode } from '@/lib/order-code'
import { OrderChatter } from '@/components/order/OrderChatter'
import { getSession, type UserSession } from '@/lib/session'
import { resolveCustomerPrice } from '@/lib/pricing-engine'
import { formatPriceSourceBadge } from '@/lib/price-source'
import { lineFieldKeyHandler } from '@/lib/order-line-keys'
import { SalesPriceHistoryButton } from '@/components/classic/SalesPriceHistoryModal'
import SendEmailDialog from '@/components/orders/send-email-dialog'
import { useHotkeys } from '@/components/shared/use-hotkeys'
import { lineDescription } from '@/lib/order-line-description'
import { newDraftLineId, isDraftLineId, toSubmittableLines } from '@/lib/order-line-draft'
import { applyGiftToggle, stripGiftSnapshot, type GiftPriceSnapshot } from '@/lib/order-line-gift'
import CustomerPickerInline from '@/components/orders/customer-picker-inline'
import { overrideCustomerPricing, repriceLineForQuantity, repriceLinesForCustomer } from '@/lib/order-customer-switch'
import { DatePicker } from '@/components/ui/date-picker'
import { SearchableDropdown } from '@/components/shared/searchable-dropdown'
import { userPickerOptions, type PickerUser } from '@/lib/user-picker'
import { useRefetchOnFocus } from '@/lib/hooks/use-refetch-on-focus'
import { useDraftAutosave } from '@/lib/hooks/use-draft-autosave'
import DraftRestoreBanner from '@/components/shared/DraftRestoreBanner'
import RecordPager from '@/components/shared/RecordPager'
import { useRecordNav } from '@/lib/hooks/use-record-nav'

const PURPLE = '#875A7B'

interface AllProduct {
  id: string
  name: string
  internalRef?: string | null
  spec?: string | null
  saleDescription?: string | null
  listPrice?: number
  standardPrice?: number
  customerTaxRate?: number
  uomName?: string
  uomId?: string
}

interface CreditInfo {
  outstandingBalance: number
  overdueAmount: number
  paymentTerm: string
  creditLimit: number
  canOrder: boolean
  blockReason?: string
  isTermExtended?: boolean
  termExtendedUntil?: string | null
}

interface ForecastRow { productId: string; forecast: number; qtyOnHand: number; availableQty: number; safetyStockMin: number }

export default function QuotationDetailPage() {
  const router = useRouter()
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const params = useParams<{ id: string }>()
  const id = params.id
  // 上一条/下一条：顺序与报价单列表当时的筛选+排序一致(lib/hooks/use-record-nav.ts)；
  // 以前这里是写死的「1 / 40」和两个没有点击事件的按钮
  const recordNav = useRecordNav({
    id, storageKey: 'quotations', endpoint: '/api/orders',
    defaultQuery: 'status=PENDING&include_lines=false&sortField=createdAt&sortDir=desc',
  })

  const [order, setOrder] = useState<Order | null>(null)
  const [customer, setCustomer] = useState<Customer | null>(null)
  // 换客户(20260918)：下拉候选 + 当前选中的客户 id(编辑态的真相，order.restaurantId 是保存前的旧值)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [restaurantId, setRestaurantId] = useState('')
  const [switchingCustomer, setSwitchingCustomer] = useState(false)
  const [pricelist, setPricelist] = useState<Pricelist | null>(null)
  const [pricelists, setPricelists] = useState<Pricelist[]>([])
  const [forecastMap, setForecastMap] = useState<Map<string, ForecastRow>>(new Map())
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  // 折扣/配送费/差价调整合计，由 OrderAdjustmentsPanel 回报，并入下方"应付总额"展示
  const [adjustmentsTotal, setAdjustmentsTotal] = useState(0)
  // OrderLineEditor 内部的商品搜索框 ref 是私有的，靠 onReady 把 focus 能力递出来给快捷键用
  const focusLineSearchRef = useRef<(() => void) | null>(null)
  // 插完空行要让那一行立刻进搜索态 —— 与新建页同一套交互
  const activatePickerRef = useRef<(lineId: string) => void>(() => {})
  const handleEditorReady = useCallback(
    (api: { focusSearch: () => void; activateProductPicker: (lineId: string) => void }) => {
      focusLineSearchRef.current = api.focusSearch
      activatePickerRef.current = api.activateProductPicker
    }, [])
  const [sendEmailOpen, setSendEmailOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [cancelModalOpen, setCancelModalOpen] = useState(false)
  // Editable buffer
  const [internalNote, setInternalNote] = useState('')
  const [externalNote, setExternalNote] = useState('')
  const [noteTab, setNoteTab] = useState<'internal' | 'external'>('internal')
  const [salesUserId, setSalesUserId] = useState('')
  const [salesUsers, setSalesUsers] = useState<PickerUser[]>([])
  useEffect(() => { apiGet<PickerUser[]>('/api/users?role=OPERATOR,SALES,EXTERNAL_SALES').then(setSalesUsers).catch(() => {}) }, [])
  const [deliveryDate, setDeliveryDate] = useState('')
  const [deliveryBatch, setDeliveryBatch] = useState('')
  const [driverSlotId, setDriverSlotId] = useState('')
  const [pricelistId, setPricelistId] = useState('')
  const [priceType, setPriceType] = useState('multi')
  const [paymentTerm, setPaymentTerm] = useState('')
  const [driverSlots, setDriverSlots] = useState<DriverSlotInfo[]>([])
  function fetchLatestDriverSlots() {
    apiGet<DriverSlotInfo[]>('/api/driver-slots').then(setDriverSlots).catch(() => {})
  }
  useEffect(() => { fetchLatestDriverSlots() }, [])

  type EditLine = NonNullable<Order['lines']>[number]
  const [editLines, setEditLines] = useState<EditLine[]>([])
  // 重复商品检测：同一 productId **且同一可售单位** 在编辑缓冲区中出现多次才算重复
  // （与另外两个订单页一致，判重/合并逻辑收口在 lib/sale-uom.ts，见 20260904 改动说明）
  // ——同商品配两个不同单位是合法的两行，不该误报重复
  const duplicateCounts = useMemo(() => computeDuplicateCounts(editLines), [editLines])
  const [allProducts, setAllProducts] = useState<AllProduct[]>([])
  // 本单覆盖：编辑页可临时切换 pricelist/priceType（不写回客户档案），
  // 加行询价必须用叠加后的客户对象，否则永远只按客户档案默认链定价（与 place-order 创建页一致）
  const effectiveCustomer = useMemo(
    () => (customer ? overrideCustomerPricing(customer, priceType, pricelistId) : null),
    [customer, priceType, pricelistId])
  // 多单位销售(20260714 试点)：全局单位 factor 表 + 按商品懒加载的额外可售单位
  const { saleUomOptions, ensureSaleUomOptions } = useSaleUomOptions(isEn)
  const [creditInfo, setCreditInfo] = useState<CreditInfo | null>(null)
  const [session, setSession] = useState<UserSession | null>(null)
  useEffect(() => { setSession(getSession()) }, [])

  async function load() {
    setLoading(true)
    try {
      const ord = await apiGet<Order>(`/api/orders/${id}`)
      setOrder(ord)
      setInternalNote(ord.internalNote ?? '')
      setExternalNote((ord as unknown as { externalNote?: string }).externalNote ?? '')
      setSalesUserId((ord as unknown as { salesUserId?: string }).salesUserId ?? '')
      setDeliveryDate(ord.deliveryDate ? new Date(ord.deliveryDate).toISOString().slice(0, 10) : '')
      setDeliveryBatch(ord.deliveryBatch ?? '')
      setDriverSlotId((ord as unknown as { driverSlotId?: string }).driverSlotId ?? '')
      setPricelistId(ord.pricelistId ?? '')
      setPriceType((ord as unknown as { priceType?: string }).priceType ?? 'multi')
      setPaymentTerm((ord as unknown as { paymentTerm?: string }).paymentTerm ?? '')

      setRestaurantId(ord.restaurantId ?? '')

      const [cs, pls] = await Promise.all([
        // slim=1：换客户下拉的候选列表不需要 specialPrices(定价要用的完整客户对象单独按 id 取)
        apiGet<Customer[]>('/api/customers?slim=1').catch(() => [] as Customer[]),
        apiGet<Pricelist[]>('/api/pricelists').catch(() => [] as Pricelist[]),
      ])
      setCustomers(cs.filter(c => c.isActive !== false))
      setPricelists(pls)
      if (ord.pricelistId) setPricelist(pls.find(p => p.id === ord.pricelistId) ?? null)
      if (ord.restaurantId) {
        // ⛔ 这里原先是在客户列表里 find：定价要用的 specialPrices 不在候选列表里，
        // 客户一旦不在候选里(归档客户的历史单)还会直接 customer=null，整条定价链
        // 静默退化成牌价。改成按 id 取完整对象，与销售单详情页同一套。
        apiGet<Customer>(`/api/customers/${ord.restaurantId}`).then(setCustomer).catch(() => {})
        apiGet<CreditInfo>(`/api/customers/${ord.restaurantId}/credit`).then(setCreditInfo).catch(() => {})
      }


      const productIds = Array.from(new Set((ord.lines ?? []).map(l => l.productId).filter(Boolean)))
      if (productIds.length > 0) {
        apiGet<ForecastRow[]>(`/api/products/forecast?ids=${productIds.join(',')}`)
          .then(rows => {
            const m = new Map<string, ForecastRow>()
            rows.forEach(r => m.set(r.productId, r))
            setForecastMap(m)
          }).catch(() => {})
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [id])

  useEffect(() => {
    // status=ACTIVE: 服务端过滤，不传输已归档商品——与 place-order 创建页保持一致，
    // 否则归档商品在这里(编辑态)拉取的候选列表里漏了这个参数又冒出来(20260901 客户反馈)
    apiGet<AllProduct[]>('/api/products?status=ACTIVE&sellable=1&slim=1').then(p => setAllProducts(Array.isArray(p) ? p : [])).catch(() => {})
  }, [])

  function fetchLatestProducts() {
    return apiGet<AllProduct[]>('/api/products?status=ACTIVE&sellable=1&slim=1')
      .then(p => setAllProducts(Array.isArray(p) ? p : []))
      .catch(() => {})
  }

  function fetchLatestPricelists() {
    return apiGet<Pricelist[]>('/api/pricelists')
      .then(pls => {
        setPricelists(pls)
        const pid = pricelistId || order?.pricelistId
        if (pid) setPricelist(pls.find(p => p.id === pid) ?? null)
      }).catch(() => {})
  }

  // 商品/价格表管理侧在别的 tab 改了数据后，希望回到这个已经打开的页面时能看到最新数据，
  // 但又不想引入 SWR/React Query —— 用「重新聚焦/切回本 tab 时刷新，节流 30s」这个轻量方案
  // （共享 hook，见 lib/hooks/use-refetch-on-focus.ts，原三个订单页各自一份重复代码收口于此）。
  useRefetchOnFocus([fetchLatestProducts, fetchLatestPricelists, fetchLatestDriverSlots])

  // 编辑态内容防抖存本地：切去别的 tab 改引用数据被这个 hook 自动刷新回来时，
  // 不至于把正在填的内容也一起冲掉——保存成功/退出编辑后清掉，不是永久草稿。
  type OrderDraft = {
    editLines: EditLine[]; internalNote: string; externalNote: string; deliveryDate: string
    deliveryBatch: string; driverSlotId: string; pricelistId: string; priceType: string
    paymentTerm: string; salesUserId: string; restaurantId: string
  }
  const draft = useDraftAutosave<OrderDraft>({
    userId: session?.userId,
    // 报价单确认后会变成同一条 id 的订单、在 /orders/[id] 继续打开编辑——两边字段
    // 结构完全一致，entity 统一用 'order' 这样草稿才跟着记录走，不会因为状态变化
    // 换了路由就找不到（之前各用各的 entity 名，确认后再开会变成永久孤儿草稿）
    entity: 'order',
    recordKey: order?.id ?? id,
    enabled: editing,
    data: { editLines, internalNote, externalNote, deliveryDate, deliveryBatch, driverSlotId, pricelistId, priceType, paymentTerm, salesUserId, restaurantId },
  })
  async function restoreDraft() {
    const d = draft.restore()
    if (!d) return
    let draftCustomer = customer
    if (d.restaurantId && draftCustomer?.id !== d.restaurantId) {
      draftCustomer = await apiGet<Customer>(`/api/customers/${d.restaurantId}`).catch(() => null)
      if (draftCustomer) setCustomer(draftCustomer)
    }
    const productIds = [...new Set(d.editLines.map(l => l.productId).filter(Boolean))]
    const loadedUoms = await Promise.all(productIds.map(async productId => [productId, await ensureSaleUomOptions(productId)] as const))
    const allUoms = { ...saleUomOptions, ...Object.fromEntries(loadedUoms) }
    const restoredCustomer = draftCustomer
      ? overrideCustomerPricing(draftCustomer, d.priceType, d.pricelistId)
      : null
    const restoredLines = d.editLines.map(line => {
      const product = allProducts.find(p => p.id === line.productId)
      if (!product || !restoredCustomer || line.priceSourceType == null || !line.productId) return line
      const saleUoms = (allUoms[line.productId] ?? []).map(o => ({
        uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
        priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
      }))
      const patch = repriceLineForQuantity({
        line, quantity: Number(line.orderedQty), product: product as never,
        effectiveCustomer: restoredCustomer, pricelists, saleUoms,
      })
      return patch ? { ...line, ...patch } : line
    })
    setEditLines(restoredLines)
    setInternalNote(d.internalNote)
    setExternalNote(d.externalNote)
    setDeliveryDate(d.deliveryDate)
    setDeliveryBatch(d.deliveryBatch)
    setDriverSlotId(d.driverSlotId)
    setPricelistId(d.pricelistId)
    setPriceType(d.priceType)
    setPaymentTerm(d.paymentTerm)
    setSalesUserId(d.salesUserId)
    setRestaurantId(d.restaurantId)
  }

  // 缺货提醒(20260729)：编辑期间新增的行不在初次 load() 拉取的 forecastMap 里，单独补一条
  function ensureForecast(productId: string) {
    if (!productId || forecastMap.has(productId)) return
    apiGet<ForecastRow[]>(`/api/products/forecast?ids=${productId}`)
      .then(rows => { if (rows[0]) setForecastMap(prev => new Map(prev).set(productId, rows[0])) })
      .catch(() => {})
  }

  // 切换某行的单位：优先按新单位重新查一次最近成交价——Last 定价模式下不同单位的历史成交价
  // 互不相关，用旧单位价格按换算系数折算等于把两个不相干的数字硬凑在一起（20260904 客户反馈：
  // 同一订单里 CASE 行查到的历史价 22.00 是对的，1KG 行却被按换算系数折算成 8.33，与该单位真实
  // 历史价 5.83 对不上，还被服务端权威定价判成"手动改价"）。
  //
  // 只认这一行选用单位自己的历史成交价（与 lib/server-pricing.ts resolveOrderLines 同一套
  // 口径）——查不到就是牌价/价格表 Default，不会退回查商品基准单位的历史价再折算：不同可售
  // 单位的定价（含成本）在"商品详情"里各自独立配置好了，单位之间的历史成交价互不相关，拿
  // 基准单位的成交价顶替非基准单位依然是"拿一个单位的价格冒充另一个单位"，跟最初 20260827
  // 要修的问题是同一类错误（20260904 客户进一步澄清：查不到就该老实显示 Default，不该被
  // 悄悄折算出一个数字、也不该因为这个数字和服务端对不上就被存成 Manual）。
  //
  // 命中单位限定价格表规则（决策#6）优先于历史价，与 selectProductIntoLine 同一套判断。
  // 例外：用户已经手动改过这一行的单价（updateLine 会把 priceSourceType 清成 null）——这时
  // 换单位要保留用户的改价意图，继续用"旧单价 ÷ 旧换算系数"折算，不套定价引擎的结果。
  async function switchLineUnit(idx: number, newUomId: string) {
    const line = editLines[idx]
    if (!line || !line.productId) return
    const p = allProducts.find(pp => pp.id === line.productId)
    if (!p) return
    const anchorUomId = p.uomId
    const currentUomId = line.uomId ?? anchorUomId
    if (!currentUomId || newUomId === currentUomId) return
    const opts = saleUomOptions[p.id] ?? []
    const rows = opts.map(o => ({
      uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
      priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
    }))
    const nameOf = (uid: string) => uid === anchorUomId
      ? (p.uomName ?? UNSET_UOM_LABEL)
      : (opts.find(o => o.uomId === uid)?.uomName ?? line.uomName)

    // 新单位的最近成交价：与 selectProductIntoLine 同一条查询，priceType='default' 从不查
    let lastPriceHit: { price: number; date: string } | undefined
    if (customer && priceType !== 'default') {
      try {
        const res = await apiGet<{ price: number | null; createdAt?: string }>(
          `/api/orders/last-price?customerId=${customer.id}&productId=${p.id}&uomId=${newUomId}`
        )
        if (res.price != null && res.price > 0) lastPriceHit = { price: res.price, date: res.createdAt ?? '' }
      } catch { /* 查询失败不阻塞切单位，回退到价格表/换算系数 */ }
    }

    setEditLines(prev => {
      const cur = prev[idx]
      // 查询期间这一行被删了/换成别的商品了 —— 换算出来的价已经对不上，不应用
      if (!cur || cur.productId !== line.productId) return prev
      const userTypedPrice = cur.priceSourceType === null
      const uomScoped = effectiveCustomer
        ? resolveCustomerPrice(p as never, effectiveCustomer, pricelists, Number(cur.orderedQty) || 1, lastPriceHit?.price, newUomId, lastPriceHit !== undefined)
        : null
      const matched = uomScoped && uomScoped.matchedUomId === newUomId ? uomScoped : null
      const oldFactor = factorOf(rows, currentUomId)
      const basePrice = userTypedPrice
        ? (oldFactor ? Number(cur.unitPrice) / oldFactor : Number(cur.unitPrice))
        : (uomScoped ? uomScoped.price : Number(p.listPrice ?? 0))
      const newUnitPrice = matched ? matched.price : priceOf(rows, newUomId, basePrice)
      const qty = Number(cur.orderedQty)
      // Cost 也要跟着单位换算，不然切到非默认单位后 Cost 列还停在换单位前那个分母上，
      // 和已经按新单位算好的 unitPrice 对不上（客户 20260827 反馈价格低于成本，实为显示误导）。
      const newCost = Math.round(Number(p.standardPrice ?? 0) * factorOf(rows, newUomId) * 100) / 100
      // 产品规格(20260905)跟着单位走：只在这一行的规格还是"派生值"(没被手动改过)时才刷新，
      // 否则用户手打的规格描述会被切单位悄悄覆盖(同一套"只覆盖未手改内容"的约定见上面价格来源注释)。
      const oldUnitSpec = opts.find(o => o.uomId === currentUomId)?.spec ?? null
      const newUnitSpec = opts.find(o => o.uomId === newUomId)?.spec ?? null
      const isDerivedSpec = cur.spec === lineDescription(p, oldUnitSpec)
      const next = [...prev]
      next[idx] = {
        ...cur,
        // 换单位后赠品快照同样过期，见 updateLine 同处注释
        preGiftPrice: null,
        uomId: newUomId,
        uomName: nameOf(newUomId),
        unitPrice: newUnitPrice,
        cost: newCost,
        subtotal: Math.round(qty * newUnitPrice * 100) / 100,
        ...(isDerivedSpec ? { spec: lineDescription(p, newUnitSpec) } : {}),
        // 换单位换算出的新价要如实标来源：用户手改过的价保留 null（未标注，与 updateLine 手动
        // 改价同一套约定）；否则命中价格表单位限定规则是 PRICELIST，命中历史成交价（哪怕是
        // 基准单位那级回退）是 LAST，都没有就是牌价 DEFAULT——三者都不是「未记录」，也都不是
        // 用户没碰过输入框却被打成的 Manual。
        priceSourceType: userTypedPrice ? null : (matched ? matched.sourceType.toUpperCase() : (uomScoped ? uomScoped.sourceType.toUpperCase() : 'DEFAULT')),
        priceSourceDetail: !userTypedPrice && (matched ?? uomScoped)?.sourceType === 'pricelist' ? (matched ?? uomScoped)!.pricelistName : null,
        priceSourceDate: !userTypedPrice && (matched ?? uomScoped)?.sourceType === 'last' ? (lastPriceHit?.date ?? null) : null,
      }
      return next
    })
  }

  // Status flow
  const flowSegment: 'quotation' | 'sale' = useMemo(() => {
    if (!order) return 'quotation'
    return order.status.toUpperCase() === 'PENDING' ? 'quotation' : 'sale'
  }, [order])

  function deleteLine(idx: number) {
    setEditLines(prev => prev.filter((_, i) => i !== idx))
  }

  /**
   * 选品取消（Esc / 点到别处 / 空格上 Tab / 跳去另一行）时，这一行还没选商品就直接丢掉。
   * 草稿行本来就是为了选品才插的，没选就没有存在意义 —— 留着就是客户 20260918 截图里
   * 那种空白行。已落库的行 productId 一定有值，不会被这里删到。
   */
  function discardEmptyLine(id: string) {
    setEditLines(prev => prev.filter(l => l.id !== id || !!l.productId))
  }

  function moveLine(from: number, to: number) {
    setEditLines(prev => {
      if (from === to || from < 0 || to < 0 || from >= prev.length || to >= prev.length) return prev
      const next = [...prev]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    })
  }

  /**
   * 取消赠品勾选、行上又没有勾选前的快照时（页面打开时这行本来就是赠品，库里存的就是 0）
   * 按当前客户 / 单位重新询价，不能把操作员丢在一个 0 上自己去翻价格表。
   * 最近成交价要打接口才知道，这里同步拿不到，只到价格表 / 牌价这一层；
   * 保存时后端定价引擎会按完整口径给出权威价（见 lib/server-pricing.ts），不会把 0 留在库里。
   */
  function repriceGiftLine(line: EditLine): GiftPriceSnapshot | null {
    const p = allProducts.find(pp => pp.id === line.productId)
    if (!p) return null
    const uomId = line.uomId ?? undefined
    // 客户档案没拉到时（/api/customers 只返回第一页，历史单的客户可能不在其中）退回商品牌价，
    // 与 selectProductIntoLine 的兜底同一套 —— 总比把操作员丢在一个 0 上强
    const resolution = effectiveCustomer
      ? resolveCustomerPrice(p as never, effectiveCustomer, pricelists, Number(line.orderedQty) || 1, undefined, uomId)
      : null
    const rows = (saleUomOptions[line.productId] ?? []).map(o => ({
      uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
      priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
    }))
    const basePrice = resolution ? resolution.price : Number(p.listPrice ?? 0)
    return {
      unitPrice: resolution && resolution.matchedUomId === uomId ? resolution.price : priceOf(rows, uomId, basePrice),
      priceSourceType: (resolution?.sourceType ?? 'default').toUpperCase(),
      priceSourceDetail: resolution?.sourceType === 'pricelist' ? resolution.pricelistName : null,
      priceSourceDate: null,
    }
  }

  function updateLine(idx: number, field: 'orderedQty' | 'unitPrice' | 'taxRate' | 'spec' | 'note' | 'isGift', value: number | string | boolean) {
    setEditLines(prev => {
      const next = [...prev]
      const line: EditLine = { ...next[idx], [field]: value }
      if (field === 'orderedQty' || field === 'unitPrice') {
        const qty = field === 'orderedQty' ? Number(value) : Number(next[idx].orderedQty)
        const price = field === 'unitPrice' ? Number(value) : Number(next[idx].unitPrice)
        line.subtotal = Math.round(qty * price * 100) / 100
        // 数量一变，勾选赠品时存的那份快照就过期了（阶梯价随数量走）：清掉它，
        // 取消勾选时改走 repriceGiftLine 按当下口径重新询价（见 lib/order-line-gift.ts）
        if (field === 'orderedQty') line.preGiftPrice = null
      }
      if (field === 'unitPrice') {
        // 手动改价，原来的来源判断（价格表/牌价/最近成交）不再成立
        line.priceSourceType = null
        line.priceSourceDetail = null
        line.priceSourceDate = null
      }
      if (field === 'orderedQty' && line.productId && line.priceSourceType != null && !line.isGift && effectiveCustomer) {
        const product = allProducts.find(p => p.id === line.productId)
        if (product) {
          const saleUoms = (saleUomOptions[line.productId] ?? []).map(o => ({
            uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
            priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
          }))
          const repriced = repriceLineForQuantity({
            line, quantity: Number(value), product: product as never,
            effectiveCustomer, pricelists, saleUoms,
          })
          if (repriced) Object.assign(line, repriced)
        }
      }
      // 赠品标记(20260913)：勾选即单价/小计归零，与后端强制校验保持一致。
      // 取消勾选要把勾选前的单价与价格来源徽章原样还原 —— 20260918 客户反馈
      // 「Gift tick 完之后取消 tick，价格没办法变回去，还是 0」：原实现只处理了勾上
      // 这一半，原价早被 0 覆盖。逻辑收口在 lib/order-line-gift.ts，三个订单页共用。
      if (field === 'isGift') {
        const before = next[idx]
        Object.assign(line, applyGiftToggle(before, value === true, () => repriceGiftLine(before)))
        line.subtotal = Math.round(Number(line.orderedQty) * Number(line.unitPrice) * 100) / 100
      }
      next[idx] = line
      return next
    })
  }

  // 下拉候选：当前客户可能不在候选列表里（归档客户、或被标成纯供应商的历史单据），
  // 漏了它下拉框就显示成"未选客户"。把它并进去，既能正常显示，也能选回来。
  // ⛔ 20261029 修复：原先只在 customer（按 id 单查的完整对象）取到时才兜底，
  // 一旦那次请求失败或还没返回（行级隔离 404、网络抖动、还在加载中），customer
  // 为 null，customerOptions 直接退化成 customers——如果当前客户又不在这份 slim
  // 列表里（归档/inactive），下拉框里连 id 都对不上，显示就整个空掉。
  // 改成优先用完整对象，没有就用 order 自带的 id+name 拼一个纯展示用的壳对象，
  // 这两个字段是订单详情接口本身返回的，不依赖那次单独的客户查询是否成功。
  const customerOptions = useMemo(() => {
    const current: Customer | null = customer
      ?? (order?.restaurantId ? ({ id: order.restaurantId, name: order.restaurantName ?? '' } as Customer) : null)
    if (!current) return customers
    return customers.some(c => c.id === current.id) ? customers : [current, ...customers]
  }, [customers, customer, order?.restaurantId, order?.restaurantName])

  /**
   * 换客户(20260918)：客户换了，整单的价格体系就换了 —— 价格表链/账期/业务员跟着客户带出来，
   * 已录入的行全部按新客户重新询价(客户明确要求"按新客户全部重新询价"，手动改过的价也一并
   * 覆盖：那个价是跟上一个客户谈的)。赠品行不动，它的单价按业务约定恒为 0。
   * 保存时后端会按新客户再权威定价一遍，两边同源，见 lib/order-customer-switch.ts。
   */
  async function selectCustomer(c: Customer) {
    if (!order || switchingCustomer || c.id === restaurantId) return
    setSwitchingCustomer(true)
    try {
      // 候选列表是 slim 的，定价必须用含 specialPrices 的完整对象
      const full = await apiGet<Customer>(`/api/customers/${c.id}`).catch(() => c)
      const nextPricelistId = '' // 换客户后沿用新客户的完整价格表链
      const nextPriceType = (full.priceType as string) || 'multi'
      setRestaurantId(full.id)
      setCustomer(full)
      setPricelistId(nextPricelistId)
      setPricelist(pricelists.find(p => p.id === nextPricelistId) ?? null)
      setPriceType(nextPriceType)
      setPaymentTerm(full.paymentTerm ?? '')
      if (full.salesUserId) setSalesUserId(full.salesUserId)
      setCreditInfo(null)
      apiGet<CreditInfo>(`/api/customers/${full.id}/credit`).then(setCreditInfo).catch(() => setCreditInfo(null))

      // 单位换算表要先备齐，否则非基准单位的行会按基准单位的价落下来
      const productIds = Array.from(new Set(editLines.map(l => l.productId).filter(Boolean)))
      const uomEntries = await Promise.all(productIds.map(async pid => [pid, await ensureSaleUomOptions(pid)] as const))
      const patches = await repriceLinesForCustomer({
        lines: editLines.map(l => ({
          id: l.id, productId: l.productId, uomId: l.uomId,
          orderedQty: l.orderedQty, isGift: l.isGift,
        })),
        customerId: full.id,
        effectiveCustomer: overrideCustomerPricing(full, nextPriceType, nextPricelistId),
        priceType: nextPriceType,
        pricelists,
        products: allProducts,
        saleUomOptions: { ...saleUomOptions, ...Object.fromEntries(uomEntries) },
      })
      setEditLines(prev => prev.map(l => (patches[l.id] ? { ...l, ...patches[l.id] } : l)))
      const n = Object.keys(patches).length
      toast.success(n > 0
        ? (isEn ? `Customer switched to ${full.name} — ${n} line(s) repriced` : `已换成客户 ${full.name}，${n} 行按新客户重新询价`)
        : (isEn ? `Customer switched to ${full.name}` : `已换成客户 ${full.name}`))
    } finally {
      setSwitchingCustomer(false)
    }
  }

  async function changePricelist(nextId: string) {
    if (!customer || switchingCustomer || nextId === pricelistId) return
    setSwitchingCustomer(true)
    try {
      const productIds = Array.from(new Set(editLines.map(l => l.productId).filter(Boolean)))
      const uomEntries = await Promise.all(productIds.map(async pid => [pid, await ensureSaleUomOptions(pid)] as const))
      const patches = await repriceLinesForCustomer({
        lines: editLines,
        customerId: customer.id,
        effectiveCustomer: overrideCustomerPricing(customer, priceType, nextId),
        priceType, pricelists, products: allProducts,
        saleUomOptions: { ...saleUomOptions, ...Object.fromEntries(uomEntries) },
      })
      setPricelistId(nextId)
      setEditLines(prev => prev.map(l => patches[l.id] ? { ...l, ...patches[l.id] } : l))
      toast.success(isEn ? 'Prices updated' : '已按所选价格体系重新取价')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to update prices' : '重新取价失败'))
    } finally {
      setSwitchingCustomer(false)
    }
  }

  async function handleSave() {
    if (switchingCustomer) return
    if (!order) return
    try {
      // 误按 Enter 多出的空行（没选商品）直接丢弃，不提交也不再提示——客户反馈过这类空行会挡住保存
      const validLines = editLines.filter(l => l.productId)
      const newTotalAmount = Math.round(validLines.reduce((s, l) => s + Number(l.subtotal), 0) * 100) / 100
      // 草稿 id 只在前端存活；带着它提交，后端会拿不存在的 id 去 update（见 lib/order-line-draft.ts）
      const orderedLines = stripGiftSnapshot(toSubmittableLines(validLines))
      const saved = await apiPut<{ pricingWarnings?: string[] }>(`/api/orders/${order.id}`, {
        // 只在真的换过客户时才传：后端据此触发换客户的整套守卫与联动
        ...(restaurantId && restaurantId !== order.restaurantId ? { restaurantId } : {}),
        internalNote, externalNote: externalNote || null, salesUserId: salesUserId || null,
        deliveryDate: deliveryDate ? new Date(deliveryDate).toISOString() : null,
        driverSlotId: driverSlotId || null,
        deliveryBatch: driverSlotId ? (() => { const s = driverSlots.find(x => x.id === driverSlotId); return s ? `${s.batchNum} ${s.timeOfDay} ${s.driverName}` : deliveryBatch })() : deliveryBatch,
        pricelistId: pricelistId || null,
        priceType,
        paymentTerm: paymentTerm || null,
        lines: orderedLines,
        totalAmount: newTotalAmount,
      })
      toast.success('Saved')
      // 见销售单详情页同处注释：接口一直返回 pricingWarnings，前端一直没读
      for (const w of saved?.pricingWarnings ?? []) {
        toast.warning(w, { duration: 10000 })
      }
      setEditing(false)
      setEditLines([])
      draft.clearDraft()
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed')
    }
  }

  async function handleConfirm() {
    if (!order || confirming) return
    setConfirming(true)
    try {
      // Confirm and submit the currently selected driver together. The backend
      // also falls back to the persisted slot for callers that omit this field.
      await apiPut(`/api/orders/${order.id}`, {
        status: 'CONFIRMED',
        driverSlotId: driverSlotId || null,
      })
      toast.success('Quotation confirmed')
      router.push(`${prefix}/classic/operator/orders/${order.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Confirm failed')
      setConfirming(false)
    }
  }

  async function handleSend() {
    if (!order) return
    try {
      await apiPut(`/api/orders/${order.id}`, { sentAt: new Date().toISOString() })
      toast.success('Marked as sent')
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed')
    }
  }

  function handleCancel() {
    if (!order) return
    setCancelModalOpen(true)
  }

  async function handleConfirmCancel() {
    if (!order) return
    try {
      await apiPut(`/api/orders/${order.id}`, { status: 'CANCELLED' })
      toast.success(isEn ? 'Quotation cancelled' : '报价单已取消')
      router.push(`${prefix}/classic/operator/quotations`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Cancel failed' : '取消失败'))
    } finally {
      setCancelModalOpen(false)
    }
  }

  const productRefMap = useMemo(() => {
    const m = new Map<string, string>()
    allProducts.forEach(p => { if (p.internalRef) m.set(p.id, p.internalRef) })
    return m
  }, [allProducts])


  // ⚠️ 必须放在所有提前 return 之前。放在后面的话，order 未加载那次渲染不会调用它，
  // 加载完成后才调用 → hook 数量变化 → React error #310。typecheck 与 next build
  // 都查不出这类错误，只有真在浏览器打开才会崩。
  const { helpOverlay } = useHotkeys([
    {
      combo: 'mod+s', label: isEn ? 'Save' : '保存', group: isEn ? 'Edit' : '编辑',
      when: () => editing,
      run: () => { void handleSave() },
      // 编辑时焦点几乎总在某个输入框里，不放行就等于这条快捷键不存在
      allowInInput: true,
    },
    {
      combo: 'alt+n', label: isEn ? 'Add line (focus product search)' : '新增一行（聚焦商品搜索）', group: isEn ? 'Edit' : '编辑',
      when: () => editing,
      run: () => focusLineSearchRef.current?.(),
      allowInInput: true,
    },
    {
      combo: 'mod+enter', label: isEn ? 'Confirm quotation' : '确认报价单', group: isEn ? 'Workflow' : '流转',
      // 与 Confirm 按钮的 disabled 保持同一套条件，避免按钮灰着但快捷键还能按下去
      when: () => isQuotation && !editing && !confirming && !creditBlocked,
      run: () => { void handleConfirm() },
      allowInInput: true,
    },
    {
      combo: 'mod+p', label: isEn ? 'Print' : '打印', group: isEn ? 'Workflow' : '流转',
      when: () => !!order,
      run: () => window.open(`${prefix}/classic/print/${order!.id}`, '_blank', 'noopener,noreferrer'),
      allowInInput: true,
    },
  ])

  if (loading) return <div className="text-center py-20 text-gray-400">Loading…</div>
  if (!order) {
    return (
      <div className="text-center py-20">
        <p className="text-gray-400 mb-4">Quotation not found</p>
        <button onClick={() => router.push(`${prefix}/classic/operator/quotations`)}
          className="px-4 py-2 border border-gray-300 rounded text-base">Back to Quotations</button>
      </div>
    )
  }

  const statusUp = order.status.toUpperCase()
  const isQuotation = statusUp === 'PENDING'
  const canOverrideCredit = session?.roles?.includes('BOSS') || session?.roles?.includes('FINANCE') || session?.role === 'BOSS' || session?.role === 'FINANCE'
  const creditBlocked = creditInfo?.canOrder === false && !canOverrideCredit
  const isSalesOrder = ['CONFIRMED', 'WAVE_ASSIGNED', 'IN_DELIVERY', 'COMPLETED'].includes(statusUp)
  const isLocked = statusUp === 'LOCKED' || statusUp === 'CANCELLED'
  // 换客户只在「还没进波次」时开放，与后端 orders/[id] PUT 的守卫同一集合 ——
  // 进了波次就意味着拣货/配送已按原客户在排活，改抬头等于让司机把货送给另一个人。
  const customerLocked = ['WAVE_ASSIGNED', 'IN_DELIVERY', 'COMPLETED', 'LOCKED', 'CANCELLED'].includes(statusUp)
  // 与后端 app/api/orders/[id]/adjustments/route.ts 的 LOCKED_STATUSES 同一口径
  const adjustmentsEditable = !['LOCKED', 'CANCELLED', 'COMPLETED'].includes(statusUp)
  const balance = customer ? Number((customer as unknown as { balance?: number }).balance ?? 0) : 0
  const lines = order.lines ?? []
  const displayLines = editing ? editLines : lines
  const totalOrderedQty = displayLines.reduce((total, line) => total + (Number(line.orderedQty) || 0), 0)
  const subtotalExTax = displayLines.reduce((s, l) => s + Number(l.subtotal), 0)
  const displayTotal = editing
    ? displayLines.reduce((s, l) => s + Number(l.subtotal), 0)
    : Number(order.totalAmount)

  async function selectProductIntoLine(lineId: string, p: AllProduct) {
    const saleUomOpts = await ensureSaleUomOptions(p.id)
    const target = resolveAddableUom(p, saleUomOpts)
    if (target.blocked) {
      toast.error(isEn ? `"${p.name}" has no sellable unit configured — check product settings` : `「${p.name}」没有可下单的单位，请先去商品设置里配置`)
      return
    }
    ensureForecast(p.id)
    // priceType='default' 的定价链从不查最近成交价，跳过这次查询
    let lastPriceHit: { price: number; date: string } | undefined
    if (customer && priceType !== 'default') {
      try {
        const res = await apiGet<{ price: number | null; createdAt?: string }>(
          `/api/orders/last-price?customerId=${customer.id}&productId=${p.id}${target.uomId ? `&uomId=${target.uomId}` : ''}`
        )
        if (res.price != null && res.price > 0) {
          lastPriceHit = { price: res.price, date: res.createdAt ?? '' }
        }
      } catch { /* 查询失败不阻塞加行，回退到价格表/牌价 */ }
    }
    const resolution = effectiveCustomer
      ? resolveCustomerPrice(p as never, effectiveCustomer, pricelists, 1, lastPriceHit?.price, target.uomId)
      : null
    // 价格解析返回的是价格表/商品基础价；除非命中单位限定价格表规则，
    // 否则必须按所选可售单位套用该单位自己的售价或公式，不能把 CASE 价直接放到 LOOSE 行。
    const rows = saleUomOpts.map(o => ({
      uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
      priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
    }))
    const uomFactor = target.uomId ? factorOf(rows, target.uomId) : 1
    const basePrice = resolution?.price ?? Number(p.listPrice ?? 0)
    const price = resolution?.matchedUomId
      ? resolution.price
      : priceOf(rows, target.uomId, basePrice)
    const unitSpec = saleUomOpts.find(o => o.uomId === target.uomId)?.spec ?? null
    const newLine = {
      id: lineId,
      orderId: order!.id,
      productId: p.id,
      productName: p.name,
      spec: lineDescription(p, unitSpec),
      note: '',
      uomId: target.uomId ?? null,
      uomName: target.uomName,
      unitPrice: price,
      orderedQty: 1,
      deliveredQty: 0,
      invoicedQty: 0,
      subtotal: Math.round(price * 100) / 100,
      taxRate: Number(p.customerTaxRate ?? 0) * 100,
      sequence: editLines.length,
      cost: Math.round(Number(p.standardPrice ?? 0) * uomFactor * 100) / 100,
      priceSourceType: resolution ? resolution.sourceType.toUpperCase() : null,
      priceSourceDetail: resolution?.sourceType === 'pricelist' ? resolution.pricelistName : null,
      priceSourceDate: resolution?.sourceType === 'last' ? (lastPriceHit?.date ?? null) : null,
    } as unknown as EditLine
    setEditLines(prev => {
      // 20260904 改回"总是新插一行"，不再按 productId+uomId 撞上就静默数量+1
      // （原逻辑是为修客户 20260826 反馈的"选两次同一商品出两行"而加的）。
      // 问题：resolveAddableUom 在加行这一步只会返回商品固定的默认单位，
      // 同一商品第三次、第四次加行只要还落在这个默认单位上就必然撞上已有行——
      // 用户其实是想加"另一个单位的新行"（已有 CASE 行，这次想加 500G/1KG），
      // 却被当成重复商品直接吞进已有行、数量莫名其妙+1（20260904 客户反馈：
      // Fresh Red Chilli / Broccoli 加第三次都被合并成 CASE 行 +1，新单位那行凭空消失）。
      // 真正的"防误加两次同商品"已有独立机制兜底：dupKey/duplicateCounts 驱动的
      // 紫色提醒条 +「合并重复项」按钮（见下方 JSX 与 mergeDuplicateLines），
      // 检测到重复后交给用户自己决定要不要合并，不该在加行这一步替用户悄悄做主。
      //
      // 填充的是「已经插好的那一行」，不是往末尾追加 —— 行是点 + Add a product 时就建好的
      return prev.map(l => (l.id === lineId ? { ...newLine, id: lineId } : l))
    })
  }

  /**
   * 点「+ Add a product」：插一个空的草稿行并让它进入搜索态。
   * 与新建页同一个交互模型（见 lib/order-line-draft.ts 说明为什么要草稿 id）。
   */
  function addBlankLine(opts?: { force?: boolean; keepLineId?: string }) {
    // force 只给「Enter 连续录入」用：那一刻 setEditLines 还没落地，
    // 闭包里的末行仍是刚填好的那个草稿行，走守卫会把它再激活一次而不是开新行。
    const last = editLines[editLines.length - 1]
    // 末行还没选商品就别再插 —— 直接把它激活，免得连点攒出一串空行
    if (!opts?.force && last && !last.productId) {
      activatePickerRef.current(last.id)
      return
    }
    const draftId = newDraftLineId()
    setEditLines(prev => [
      // 留在中间的空行（点开选品又没选、误触回车开出来的）跟着这次新增一起清掉 ——
      // 新行总是追加在末尾，遗留的空行就被夹在中间越积越多（客户 20260918 截图里两处）。
      // 没选商品的行提交时本来就会被过滤，留着只是噪音；任何时刻只保留正在录的这一行。
      //
      // ⛔ keepLineId 不能省：「Enter 连续录入」是在 selectProductIntoLine 还没落地时
      // 就调过来的（它要 await 可售单位/最近成交价），那一刻刚选中的行 productId 还是
      // 空字符串，一并过滤掉的话商品填回来时行已经没了 —— 选完直接消失。
      ...prev.filter(l => l.productId || l.id === opts?.keepLineId),
      {
        id: draftId,
        orderId: order!.id,
        productId: '', productName: '', spec: '', note: '',
        uomId: null, uomName: UNSET_UOM_LABEL,
        unitPrice: 0, orderedQty: 1, deliveredQty: 0, invoicedQty: 0,
        subtotal: 0, taxRate: 0, sequence: prev.length, cost: 0,
        priceSourceType: null, priceSourceDetail: null, priceSourceDate: null,
      } as unknown as EditLine,
    ])
    activatePickerRef.current(draftId)
  }
  // 合并重复商品：同一 productId 且同一可售单位的行合并为一行，数量相加
  // （核心逻辑收口在 lib/sale-uom.ts mergeDuplicateLines，三个订单页共用，见 20260904 改动说明）
  function mergeDuplicateLines() {
    setEditLines(prev => mergeDuplicateLinesCore(prev, (l) => {
      l.subtotal = Math.round(Number(l.unitPrice) * Number(l.orderedQty) * 100) / 100
    }))
    toast.success(isEn ? 'Duplicate products merged' : '已合并重复商品')
  }
  const totalTax = displayLines.reduce((s, l) => s + Number(l.subtotal) * (Number(l.taxRate ?? 0) / 100), 0)
  const margin = displayLines.reduce((s, l) => {
    const cost = Number((l as unknown as { cost?: number }).cost ?? 0)
    return s + (Number(l.unitPrice) - cost) * Number(l.orderedQty)
  }, 0)
  function StatusPill({ label, active, dim }: { label: string; active?: boolean; dim?: boolean }) {
    return (
      <span className={`px-3 py-1 text-base rounded-full ${active ? 'text-white font-medium' : dim ? 'text-gray-400' : 'text-gray-600'}`}
        style={active ? { background: PURPLE } : undefined}>{label}</span>
    )
  }


  return (
    <div className="min-h-screen overflow-x-hidden" style={{ background: '#f5f5f5' }}>
      {/* Region 1: Breadcrumb + action bar */}
      <div className="bg-white border-b border-gray-200 px-6 pt-3 pb-2">
        <div className="text-base">
          <button onClick={() => router.push(`${prefix}/classic/operator/quotations`)}
            className="hover:underline" style={{ color: PURPLE }}>Quotations</button>
          <span className="text-gray-400 mx-1">/</span>
          <span className="text-gray-700">{displayOrderCode(order)}</span>
        </div>
        <div className="flex items-center justify-between mt-2">
          <div className="flex items-center gap-2">
            {!editing ? (
              <button onClick={() => {
                setEditLines(lines.map(l => {
                  const qty = Number(l.orderedQty)
                  const price = Number(l.unitPrice)
                  return {
                    ...l,
                    subtotal: Math.round(qty * price * 100) / 100,
                  }
                }))
                Array.from(new Set(lines.map(l => l.productId).filter(Boolean))).forEach(pid => ensureSaleUomOptions(pid))
                setEditing(true)
              }} disabled={isLocked}
                className="h-8 px-4 text-base rounded text-white font-medium disabled:opacity-50"
                style={{ background: PURPLE }}>Edit</button>
            ) : (
              <>
                <button onClick={handleSave}
                  className="h-8 px-4 text-base rounded text-white font-medium"
                  style={{ background: PURPLE }}>Save</button>
                <button onClick={() => { setEditing(false); setEditLines([]); draft.clearDraft(); load() }}
                  className="h-8 px-3 text-base rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">Discard</button>
              </>
            )}
            <button onClick={() => router.push(`${prefix}/classic/operator/place-order`)}
              className="h-8 px-3 text-base rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">Create</button>
            <div className="h-5 w-px bg-gray-200 mx-1" />
            <button
              onClick={() => window.open(`${prefix}/classic/print/${order.id}`, '_blank', 'noopener,noreferrer')}
              className="h-8 px-3 text-base rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">
              Print
            </button>
            <button
              onClick={() => setSendEmailOpen(true)}
              className="h-8 px-3 text-base rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">
              {isEn ? 'Send Email' : '发送邮件'}
            </button>
            {isQuotation && (
              <>
                <button onClick={handleConfirm} disabled={confirming || creditBlocked}
                  className="h-8 px-3 text-base rounded border border-gray-300 bg-white disabled:opacity-50"
                  style={{ color: PURPLE }}>
                  {confirming ? 'Confirming…' : 'Confirm'}
                </button>
                {creditBlocked && (
                  <span className="px-2 py-1 text-base rounded bg-red-100 text-red-700 font-medium border border-red-200">{isEn ? 'Credit Blocked' : '信用冻结'}</span>
                )}
              </>
            )}
          </div>
          <RecordPager nav={recordNav} locked={editing} isEn={isEn}
            onGo={target => router.push(`${prefix}/classic/operator/quotations/${target}`)} />
        </div>

        {/* Region 2: secondary actions + status flow */}
        <div className="flex items-center justify-between mt-3">
          <div className="flex items-center gap-2">
            <button onClick={handleCancel} disabled={isLocked}
              className="h-8 px-3 text-base rounded border border-red-300 bg-white text-red-600 hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed">
              {isEn ? 'Cancel Quotation' : '取消报价单'}
            </button>
            <div className="w-px h-5 bg-gray-300 mx-1" />
            <button disabled={!isSalesOrder}
              onClick={() => router.push(`${prefix}/operator/orders/${order.id}#invoice`)}
              className="h-8 px-3 text-base rounded text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              style={{ background: PURPLE }}>Create Invoice</button>
            <button
              onClick={() => window.open(`${prefix}/classic/print/${order?.id}?preview=1`, '_blank', 'noopener,noreferrer')}
              className="h-8 px-3 text-base rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">Preview</button>
            <button disabled={!isLocked}
              onClick={async () => {
                if (!order) return
                await apiPut(`/api/orders/${order.id}`, { status: 'COMPLETED', lockedAt: null })
                toast.success('Unlocked')
                await load()
              }}
              className="h-8 px-3 text-base rounded border border-gray-300 bg-white text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed">Unlock</button>
          </div>
          <div className="flex items-center gap-1">
            <StatusPill label="Quotation" active={flowSegment === 'quotation'} dim={flowSegment !== 'quotation'} />
            <span className="text-gray-300">›</span>
            <StatusPill label="Sales Order" active={flowSegment === 'sale'} dim={flowSegment !== 'sale'} />
          </div>
        </div>
      </div>

      {/* Region 3: Main info card */}
      <div className="px-6 py-4">
        {editing && draft.pendingDraft && (
          <DraftRestoreBanner onRestore={restoreDraft} onDiscard={draft.discard} />
        )}
        <div className="bg-white rounded-xl border border-gray-200 p-6 mb-4">
          <div className="flex items-start justify-between">
            <h1 className="text-3xl font-bold text-gray-800">{displayOrderCode(order)}</h1>
            <div className="flex items-center gap-2 px-3 py-2 rounded bg-gray-100">
              <span className="text-xl">🚚</span>
              <div className="text-base">
                <div className="font-bold text-gray-800">{deliveryBatch ? 1 : 0}</div>
                <div className="text-gray-500">Delivery</div>
              </div>
            </div>
          </div>

          {editing && (
            <div className="mb-4 inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 text-base">
              <span>✏️</span>
              <span className="font-medium">Editing</span>
              <span className="text-amber-500 text-base">— highlighted fields below are editable</span>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 xl:gap-12 mt-6">
            {/* Left col */}
            <div className="space-y-3 text-base">
              <div className={`flex rounded ${editing && !customerLocked ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Customer</div>
                <div className="flex-1 max-w-xs">
                  {editing ? (
                    <CustomerPickerInline
                      customers={customerOptions}
                      selectedId={restaurantId}
                      onSelect={selectCustomer}
                      isEn={isEn}
                      disabled={customerLocked}
                      disabledHint={isEn
                        ? 'Bound to its trip — remove from the dispatch console to change'
                        : '已进入配送波次，请到调度台移出待分配后再改'}
                    />
                  ) : (
                    <div style={{ color: PURPLE }} className="font-medium">{order.restaurantName}</div>
                  )}
                  {switchingCustomer && (
                    <div className="text-base text-amber-600 mt-1">{isEn ? 'Repricing all lines for the new customer…' : '正在按新客户重新询价…'}</div>
                  )}
                  {customer?.address && <div className="text-base text-gray-500 mt-0.5">{customer.address}</div>}
                </div>
              </div>
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Payment Terms</div>
                {editing ? (
                  <input type="text" value={paymentTerm} onChange={e => setPaymentTerm(e.target.value)}
                    placeholder={customer?.paymentTerm ?? ''}
                    className="flex-1 border border-amber-400 rounded px-2 py-1 text-base bg-white focus:outline-none focus:ring-2 focus:ring-amber-300" />
                ) : <div className="text-gray-800">{(order as unknown as { paymentTerm?: string })?.paymentTerm ?? customer?.paymentTerm ?? '—'}</div>}
              </div>
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Sales Person</div>
                {editing ? (
                  <SearchableDropdown
                    className="flex-1"
                    options={[{ value: '', label: '— none —' }, ...userPickerOptions(salesUsers, salesUserId, isEn)]}
                    value={salesUserId}
                    onChange={setSalesUserId}
                  />
                ) : <div className="text-gray-800">{(order as unknown as { salesman?: string })?.salesman || '—'}</div>}
              </div>
              <div className="flex">
                <div className="w-32 font-bold text-gray-700">Balance</div>
                <div className={balance < 0 ? 'text-red-600' : 'text-gray-800'}>€ {balance.toFixed(2)}</div>
              </div>
              {creditInfo && (
                <div className={`flex flex-wrap gap-3 py-2 px-3 rounded-lg text-base ${creditInfo.canOrder === false ? 'bg-red-50 border border-red-200' : 'bg-gray-50 border border-gray-200'}`}>
                  <div>
                    <span className="text-gray-500">{isEn ? 'Outstanding Balance' : '欠款余额'}</span>
                    <span className={`ml-1 font-medium ${creditInfo.outstandingBalance > 0 ? 'text-red-600' : 'text-gray-800'}`}>
                      € {creditInfo.outstandingBalance.toFixed(2)}
                    </span>
                  </div>
                  {creditInfo.creditLimit > 0 && (
                    <div>
                      <span className="text-gray-500">{isEn ? 'Credit Limit' : '信用额度'}</span>
                      <span className="ml-1 font-medium text-gray-800">€ {creditInfo.creditLimit.toFixed(2)}</span>
                    </div>
                  )}
                  {creditInfo.paymentTerm && (
                    <div>
                      <span className="text-gray-500">{isEn ? 'Payment Terms' : '付款条件'}</span>
                      <span className="ml-1 font-medium text-gray-800">{creditInfo.paymentTerm}</span>
                    </div>
                  )}
                  {creditInfo.canOrder === false && (
                    <div className="w-full flex items-center gap-1 text-red-700 font-medium">
                      <span>⚠️</span>
                      <span>{creditInfo.blockReason || (isEn ? 'Credit blocked, cannot confirm' : '信用冻结，无法确认')}</span>
                      {canOverrideCredit && <span className="text-gray-500 font-normal">{isEn ? '(overridden with admin privilege)' : '(已用管理员权限覆盖)'}</span>}
                    </div>
                  )}
                  {creditInfo.isTermExtended && creditInfo.termExtendedUntil && (
                    <div className="w-full text-amber-700">
                      {isEn ? 'Term temporarily extended until' : '账期已临时延长至'} {new Date(creditInfo.termExtendedUntil).toLocaleDateString('en-CA')}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right col */}
            <div className="space-y-3 text-base">
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Delivery Date</div>
                {editing ? (
                  <DatePicker
                    value={deliveryDate}
                    onChange={setDeliveryDate}
                    wrapperClassName="flex-1"
                    className="w-full border border-amber-400 rounded px-2 py-1 text-base bg-white focus:outline-none focus:ring-2 focus:ring-amber-300"
                  />
                ) : <div className="text-gray-800">{deliveryDate || '—'}</div>}
              </div>
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Driver</div>
                {editing ? (
                  <SearchableDropdown
                    className="flex-1"
                    options={[{ value: '', label: '— unassigned —' }, ...driverSlots.map(s => ({ value: s.id, label: `${s.batchNum} ${s.timeOfDay} ${s.driverName}` }))]}
                    value={driverSlotId}
                    onChange={v => { setDriverSlotId(v); const s = driverSlots.find(x => x.id === v); setDeliveryBatch(s ? `${s.batchNum} ${s.timeOfDay} ${s.driverName}` : '') }}
                  />
                ) : <div style={{ color: PURPLE }}>{formatDriverSlotFromOrder(order) || '—'}</div>}
              </div>
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Pricelist</div>
                {editing ? (
                  <SearchableDropdown
                    className="flex-1"
                    options={[{ value: '', label: isEn ? 'Customer pricelists (priority order)' : '沿用客户价格表（按优先级）' }, ...pricelists.filter(p => p.selectable !== false || p.id === pricelistId).map(p => ({ value: p.id, label: p.name }))]}
                    value={pricelistId}
                    disabled={switchingCustomer}
                    onChange={changePricelist}
                  />
                ) : <div style={{ color: PURPLE }}>{pricelist?.name || (order.pricelistId ? '—' : (isEn ? 'Customer pricelists (priority order)' : '沿用客户价格表（按优先级）'))}</div>}
              </div>
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Price Type</div>
                {editing ? (
                  <select value={priceType} onChange={e => setPriceType(e.target.value)}
                    className="flex-1 border border-amber-400 rounded px-2 py-1 text-base bg-white focus:outline-none focus:ring-2 focus:ring-amber-300">
                    <option value="multi">Multi-Pricelist</option>
                    <option value="default">Default Price</option>
                    <option value="last">Last Price</option>
                  </select>
                ) : <div className="text-gray-800">{
                  order.priceType === 'multi' ? 'Multi-Pricelist'
                  : order.priceType === 'last' ? 'Last Price'
                  : 'Default Price'
                }</div>}
              </div>
            </div>
          </div>
        </div>

        {/* Region 4: order lines */}
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden mb-4">
          <div className="border-b border-gray-200 flex">
            <div className="px-4 py-3 text-base font-bold text-gray-900 border-b-2" style={{ borderColor: PURPLE }}>
              Order Lines
            </div>
          </div>

          {/* Region 5: order lines table */}
          <>
            {editing && (() => {
              const withStock = editLines
                .filter(l => l.productId)
                .map(l => {
                  const fc = forecastMap.get(l.productId)
                  return { ...l, stock: fc }
                })
              const outOfStockLines = withStock.filter(l => l.stock && Number(l.stock.availableQty) <= 0)
              const lowStockLines = withStock.filter(l => l.stock && Number(l.stock.availableQty) > 0 && Number(l.stock.safetyStockMin) > 0 && Number(l.stock.forecast) <= Number(l.stock.safetyStockMin))
              if (outOfStockLines.length === 0 && lowStockLines.length === 0) return null
              return (
                <div className="mx-3 mt-3 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 flex items-start gap-3">
                  <span className="text-lg leading-none mt-0.5">🚨</span>
                  <div className="text-base">
                    <span className="font-semibold text-red-700">{isEn ? 'Stock Warning: ' : '库存警告：'}</span>
                    {outOfStockLines.length > 0 && (
                      <span className="text-red-600">
                        {isEn ? `${outOfStockLines.length} product(s) unavailable` : `${outOfStockLines.length} 个商品无可用库存`}
                        <span className="text-base text-red-500 ml-1">
                          ({outOfStockLines.map(l => `${l.productName} (${isEn ? 'Available' : '可用'}: ${Number(l.stock!.availableQty).toFixed(1)})`).join(isEn ? ', ' : '、')})
                        </span>
                      </span>
                    )}
                    {outOfStockLines.length > 0 && lowStockLines.length > 0 && (
                      <span className="text-gray-400 mx-1.5">|</span>
                    )}
                    {lowStockLines.length > 0 && (
                      <span className="text-amber-700">
                        {isEn ? `${lowStockLines.length} product(s) low stock` : `${lowStockLines.length} 个商品低库存`}
                        <span className="text-base text-amber-600 ml-1">
                          ({lowStockLines.map(l => `${l.productName}(${isEn ? 'Forecast' : '预测'}: ${Number(l.stock!.forecast).toFixed(1)} / ${isEn ? 'Min' : '预警值'}: ${Number(l.stock!.safetyStockMin).toFixed(1)})`).join(isEn ? ', ' : '、')})
                        </span>
                      </span>
                    )}
                  </div>
                </div>
              )
            })()}
            {editing && (
              <DuplicateProductAlert
                lines={editLines}
                duplicateCounts={duplicateCounts}
                isEn={isEn}
                onMerge={mergeDuplicateLines}
              />
            )}
            <OrderLineEditor
              lines={displayLines}
              editing={editing}
              wrapperClassName="overflow-x-hidden"
              tableClassName="w-full table-fixed border-collapse text-base"
              onReorder={moveLine}
              onDeleteLine={(_lineId, i) => deleteLine(i)}
              products={allProducts}
              onPickProduct={selectProductIntoLine}
              onPickByEnter={lineId => addBlankLine({ force: true, keepLineId: lineId })}
              onPickerActivate={fetchLatestProducts}
              onPickerCancel={discardEmptyLine}
              onAddBlankLine={editing ? addBlankLine : undefined}
              pickerTexts={{
                empty: isEn ? 'No matching products' : '没有匹配商品',
                placeholder: isEn ? 'Click to select product…' : '点击选择商品…',
                search: isEn ? 'Search product…' : '搜索商品…',
              }}
              onReady={handleEditorReady}
              emptyColSpan={isQuotation ? 16 : 18}
              rowStyle={(l) => {
                if (!editing || !l.productId) return undefined
                const fc = forecastMap.get(l.productId)
                if (!fc) return undefined
                if (Number(fc.availableQty) <= 0) return { background: '#fee2e2' }
                if (Number(fc.safetyStockMin) > 0 && Number(fc.forecast) <= Number(fc.safetyStockMin)) return { background: '#fffbeb' }
                return undefined
              }}
              renderHeaders={() => (
                <tr className="border-b border-gray-200 text-base font-bold text-gray-700 align-bottom">
                  <th className="px-2 py-3 w-12 min-w-12"></th>
                  <th className="px-2 py-3 w-12 min-w-12 text-left">NO</th>
                  <th className="hidden 2xl:table-cell px-2 py-3 text-left"><div className="leading-tight">Internal<br/>Reference</div></th>
                  <th className="w-[200px] px-2 py-3 text-left">Product</th>
                  <th className="px-2 py-3 text-left">Description</th>
                  <th className="px-2 py-3 text-left"><div className="leading-tight">Unit of<br/>Measure</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Ordered<br/>Qty</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Unit<br/>Price</div></th>
                  <th className="hidden 2xl:table-cell px-2 py-3 text-right">Cost</th>
                  <th className="hidden 2xl:table-cell px-2 py-3 text-center">Price</th>
                  <th className="px-2 py-3 text-center">Taxes</th>
                  <th className="px-2 py-3 text-right">Total</th>
                  <th className="px-2 py-3 text-left">Note</th>
                  <th className="hidden 2xl:table-cell px-2 py-3 text-center" title={isEn ? 'Gift — excluded from sales/margin/commission, still deducts stock and appears on picking sheets' : '赠品——不计销售额/毛利/提成，仍正常扣库存、出现在拣货单'}>{isEn ? 'Gift' : '赠品'}</th>
                  <th className="hidden 2xl:table-cell px-2 py-3 text-right"><div className="leading-tight">Forecast<br/>Quantity</div></th>
                  <th className="hidden 2xl:table-cell px-2 py-3 text-right"><div className="leading-tight">Quantity<br/>On Hand</div></th>
                  {!isQuotation && <th className="hidden 2xl:table-cell px-2 py-3 text-right"><div className="leading-tight">Delivered<br/>Quantity</div></th>}
                  {!isQuotation && <th className="hidden 2xl:table-cell px-2 py-3 text-right"><div className="leading-tight">Invoiced<br/>Quantity</div></th>}
                </tr>
              )}
              renderRow={(l, i, { inputCls, dragHandle, deleteButton, focusSearch, firstFieldRef, productCell }) => {
                const fc = forecastMap.get(l.productId)
                // 历史行(此字段上线前)没有成本快照，null 与真实 €0 要分得开，不能都显示成 0.00
                const costRaw = (l as unknown as { cost?: number | null }).cost
                const cost = Number(costRaw ?? 0)
                const taxPct = l.taxRate != null && Number(l.taxRate) > 0 ? Number(l.taxRate).toFixed(1) + '%' : '0%'
                const isDuplicate = !!l.productId && (duplicateCounts.get(dupKey(l)) ?? 0) > 1
                const availableQty = editing && fc ? Number(fc.availableQty) : null
                const isOutOfStock = availableQty != null && availableQty <= 0
                const isLowStock = editing && fc != null && Number(fc.safetyStockMin) > 0 && Number(fc.forecast) <= Number(fc.safetyStockMin)
                return (
                  <>
                    <td className="w-12 min-w-12 px-2 py-2">
                      {editing ? (
                        <div className="flex items-center justify-center gap-1.5">
                          {dragHandle}
                          {deleteButton}
                        </div>
                      ) : <span className="text-gray-300 select-none" title={isEn ? 'Enable editing to drag and reorder' : '编辑后可拖动调整顺序'}>☰</span>}
                    </td>
                    <td className="w-12 min-w-12 px-2 py-2 text-center text-gray-700">
                      {i + 1}
                      {isDuplicate && <span className="ml-1 text-[10px] text-purple-600" title={isEn ? 'Duplicate product' : '重复商品'}>🔁</span>}
                      {isOutOfStock && <span className="ml-1 text-[10px] text-red-600" title={isEn ? 'Out of stock' : '无可用库存'}>🚨</span>}
                      {!isOutOfStock && isLowStock && <span className="ml-1 text-[10px] text-amber-600" title={isEn ? 'Low stock' : '低库存'}>⚠️</span>}
                    </td>
                    <td className="hidden 2xl:table-cell px-2 py-2 text-gray-500 text-base truncate">{(l as unknown as { internalRef?: string }).internalRef || productRefMap.get(l.productId) || ''}</td>
                    <td className="w-[200px] px-2 py-2" style={{ color: PURPLE }}>
                      {editing
                        ? productCell({
                            lineId: l.id,
                            productName: l.productName,
                            // 已落库的行只读：换 productId 会牵动价格快照、提成快照、
                            // 拣货锁与库存流水，不该由点一下单元格触发
                            readOnly: !isDraftLineId(l.id),
                          })
                        : l.productName}
                    </td>
                    <td className="px-2 py-2 text-gray-600 text-base">
                      {editing ? (
                        <input
                          type="text"
                          /* Tab 选完商品后焦点落到这里 —— useInlineProductPicker 靠 data-desc-line 定位 */
                          data-desc-line={l.id}
                          className="border border-amber-400 rounded px-1 py-0.5 text-base bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300 w-24"
                          value={l.spec ?? ''}
                          onChange={e => updateLine(i, 'spec', e.target.value)}
                          onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })}
                        />
                      ) : (l.spec || '')}
                    </td>
                    <td className="px-2 py-2 text-gray-600">
                      {editing && l.productId && (saleUomOptions[l.productId] ?? []).some(o => o.active) ? (
                        (() => {
                          const p = allProducts.find(pp => pp.id === l.productId)
                          const anchorUomId = p?.uomId
                          const opts = saleUomOptions[l.productId] ?? []
                          const anchorActive = opts.find(o => o.uomId === anchorUomId)?.active ?? true
                          return (
                            <select
                              value={l.uomId ?? anchorUomId ?? ''}
                              onChange={e => switchLineUnit(i, e.target.value)}
                              onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })}
                              className="w-full text-base border border-amber-400 rounded px-1 py-0.5 bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300"
                            >
                              {anchorUomId && anchorActive && <option value={anchorUomId}>{p?.uomName ?? UNSET_UOM_LABEL}</option>}
                              {/* ⛔ 排除锚点，否则默认单位会在下拉里出现两次 */}
                              {opts
                                .filter(o => o.uomId !== anchorUomId && o.active)
                                .map(o => (
                                  <option key={o.uomId} value={o.uomId}>{o.uomName}</option>
                                ))}
                            </select>
                          )
                        })()
                      ) : (l.uomName ?? UNSET_UOM_LABEL)}
                    </td>
                    <td className="px-2 py-2 text-right">
                      {editing ? (
                        <input type="number" step="0.001" min="0" className={inputCls}
                          ref={firstFieldRef as React.Ref<HTMLInputElement>}
                          value={Number(l.orderedQty)}
                          onChange={e => updateLine(i, 'orderedQty', Number(e.target.value))}
                          onFocus={e => e.target.select()}
                          onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })} />
                      ) : Number(l.orderedQty).toFixed(2)}
                    </td>
                    <td className="px-2 py-2 text-right">
                      {editing ? (
                        <input type="number" step="0.01" min="0" className={inputCls}
                          value={Number(l.unitPrice)}
                          disabled={!!(l as unknown as { isGift?: boolean }).isGift}
                          title={(l as unknown as { isGift?: boolean }).isGift ? (isEn ? 'Gift line — price locked at 0' : '赠品行——单价锁定为 0') : undefined}
                          onChange={e => updateLine(i, 'unitPrice', Number(e.target.value))}
                          onFocus={e => e.target.select()}
                          onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })} />
                      ) : Number(l.unitPrice).toFixed(2)}
                    </td>
                    <td className="hidden 2xl:table-cell px-2 py-2 text-right text-gray-400">{costRaw != null ? cost.toFixed(2) : '—'}</td>
                    <td className="hidden 2xl:table-cell px-2 py-2 text-center">
                      {(() => {
                        const badge = formatPriceSourceBadge(l as unknown as { priceSourceType?: string | null; priceSourceDetail?: string | null; priceSourceDate?: string | null }, isEn)
                        return (
                          <>
                            <span
                              title={badge.title}
                              className={`inline-block px-2 py-0.5 border rounded text-base cursor-help ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                            <SalesPriceHistoryButton
                              customerId={customer?.id}
                              productId={l.productId}
                              productName={l.productName}
                              onSelectPrice={editing ? (price) => updateLine(i, 'unitPrice', price) : undefined}
                            />
                          </>
                        )
                      })()}
                    </td>
                    <td className="px-2 py-2 text-center">
                      {editing ? (
                        <select className="w-16 text-right border border-amber-400 rounded px-1 py-0.5 text-base bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300"
                          value={Number(l.taxRate ?? 0)}
                          onChange={e => updateLine(i, 'taxRate', Number(e.target.value))}
                          onKeyDown={lineFieldKeyHandler({
                            onNextRow: focusSearch,
                            // 税率是本行最后一个可编辑字段。只有最后一行才拦 Tab：
                            // 中间行原生 Tab 本来就走到下一行，拦了反而打断"顺着多行往下改"
                            isLastFieldOfLastRow: i === displayLines.length - 1,
                          })}>
                          <option value={0}>0%</option>
                          <option value={13.5}>13.5%</option>
                          <option value={23}>23%</option>
                        </select>
                      ) : <span className="px-1.5 py-0.5 bg-gray-100 rounded text-base text-gray-600">{taxPct}</span>}
                    </td>
                    <td className="px-2 py-2 text-right font-bold" style={{ color: PURPLE }}>€ {Number(l.subtotal).toFixed(2)}</td>
                    {/* Note — 客户可见，会在拣货单上以警告徽章突出显示（如临期/不新鲜提醒） */}
                    <td className="px-2 py-2 text-gray-600 text-base">
                      {editing ? (
                        <input
                          type="text"
                          data-note-line={l.id}
                          className="border border-amber-300 rounded px-1 py-0.5 text-base bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300 w-24"
                          value={l.note ?? ''}
                          onChange={e => updateLine(i, 'note', e.target.value)}
                          onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })}
                        />
                      ) : (l.note || '')}
                    </td>
                    {/* 赠品(20260913)：勾选后单价/小计归零，不计销售额/毛利/提成，仍正常扣库存+拣货单 */}
                    <td className="hidden 2xl:table-cell px-2 py-2 text-center">
                      {editing ? (
                        <input
                          type="checkbox"
                          checked={!!(l as unknown as { isGift?: boolean }).isGift}
                          onChange={e => updateLine(i, 'isGift', e.target.checked)}
                          title={isEn ? 'Gift — excluded from sales/margin/commission' : '赠品——不计销售额/毛利/提成'}
                        />
                      ) : ((l as unknown as { isGift?: boolean }).isGift ? '🎁' : '')}
                    </td>
                    <td className="hidden 2xl:table-cell px-2 py-2 text-right text-emerald-700">{fc ? Number(fc.forecast).toFixed(2) : '—'}</td>
                    <td className="hidden 2xl:table-cell px-2 py-2 text-right">{fc ? Number(fc.qtyOnHand).toFixed(2) : '—'}</td>
                    {!isQuotation && <td className="hidden 2xl:table-cell px-2 py-2 text-right text-blue-700">{Number(l.deliveredQty).toFixed(2)}</td>}
                    {!isQuotation && <td className="hidden 2xl:table-cell px-2 py-2 text-right text-purple-700">{Number(l.invoicedQty).toFixed(2)}</td>}
                  </>
                )
              }}
              footerRow={
                <tr className="border-t-2 border-gray-200 bg-gray-50 text-base">
                  <td colSpan={6} />
                  <td className="px-2 py-2 text-right font-semibold text-gray-900" title={isEn ? 'Total ordered quantity' : '订购数量合计'}>
                    {totalOrderedQty.toFixed(2)}
                  </td>
                  <td colSpan={isQuotation ? 9 : 11} />
                </tr>
              }
            />
          </>

          {/* 备注(内部/外部)：20261007 客户要求从表头左栏挪到商品行下面，跟 Odoo 一样贴着明细写 */}
          <div className="px-6 py-3 border-t border-gray-100">
            <div className={`rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
              <div className="flex border-b border-gray-200 mb-1">
                {(['internal', 'external'] as const).map(tab => (
                  <button key={tab} onClick={() => setNoteTab(tab)}
                    className={`px-3 py-1 text-base font-medium border-b-2 transition-colors ${noteTab === tab ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
                    {tab === 'internal' ? (isEn ? 'Internal Note' : '内部备注') : (isEn ? 'External Note' : '外部备注')}
                  </button>
                ))}
              </div>
              {noteTab === 'internal' ? (
                editing ? (
                  <textarea value={internalNote} onChange={e => setInternalNote(e.target.value)}
                    rows={3} maxLength={500}
                    className="w-full border border-amber-400 rounded px-2 py-1 text-base bg-white focus:outline-none resize-none"
                    placeholder={isEn ? 'Internal only, not printed for customer' : '仅内部可见，不会打印给客户'} />
                ) : <div className="text-base text-gray-700 whitespace-pre-wrap">{internalNote || '—'}</div>
              ) : (
                editing ? (
                  <textarea value={externalNote} onChange={e => setExternalNote(e.target.value)}
                    rows={3} placeholder={isEn ? 'Printed on quotation and delivery note, visible to customer' : '会打印在报价单和送货单上，客户可见'}
                    className="w-full border border-amber-400 rounded px-2 py-1 text-base bg-white focus:outline-none resize-none" />
                ) : <div className="text-base text-gray-700 whitespace-pre-wrap">{externalNote || '—'}</div>
              )}
            </div>
          </div>

          {/* 调整行：折扣/配送费/差价调整，不属于商品行，独立于 OrderLineEditor 之外 */}
          <OrderAdjustmentsPanel
            orderId={order.id}
            editable={adjustmentsEditable}
            isEn={isEn}
            onTotalChange={setAdjustmentsTotal}
          />

          {/* Region 6: totals */}
          <div className="border-t border-gray-200 px-6 py-4 flex items-start justify-end bg-gray-50">
            <div className="w-full max-w-md min-w-0 text-base text-right space-y-1">
              <div className="flex justify-between"><span className="text-gray-600">Untaxed Amount:</span><span className="text-gray-800">€ {subtotalExTax.toFixed(2)}</span></div>
              <div className="flex justify-between"><span className="text-gray-600">Taxes:</span><span className="text-gray-800">€ {totalTax.toFixed(2)}</span></div>
              <div className="border-t border-gray-200 my-1" />
              <div className="flex justify-between text-base"><span className="font-bold text-gray-700">Total:</span><span className="font-bold text-gray-900">€ {(subtotalExTax + totalTax).toFixed(2)}</span></div>
              <div className="flex justify-between text-base"><span className="text-gray-500">Margin:</span><span className="text-gray-500">€ {margin.toFixed(2)}</span></div>
              {adjustmentsTotal !== 0 && (
                <div className="flex justify-between text-base"><span className="text-gray-500">{isEn ? 'Adjustments:' : '调整合计:'}</span><span className={adjustmentsTotal < 0 ? 'text-red-600' : 'text-gray-500'}>€ {adjustmentsTotal.toFixed(2)}</span></div>
              )}
              <div className="flex justify-between"><span className="text-gray-600">Amount Due:</span><span className="text-gray-800">{(subtotalExTax + totalTax + adjustmentsTotal).toFixed(2)}</span></div>
            </div>
          </div>
        </div>

        {/* Region 7: Chatter */}
        <OrderChatter orderId={order.id} status={order.status} />
      </div>

      {cancelModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-white rounded-xl shadow-xl p-6 w-full max-w-md mx-4">
            <h3 className="text-lg font-bold text-gray-900 mb-2">{isEn ? 'Cancel this quotation?' : '确认取消此报价单？'}</h3>
            <p className="text-base text-gray-600 mb-6">
              {isEn
                ? 'The order status will change to "Cancelled". You can restore it to a quotation or permanently delete it afterward from the quotations list.'
                : '取消后订单状态将变为「已取消」。之后可在报价单列表里把它恢复为报价单，或彻底删除。'}
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setCancelModalOpen(false)}
                className="h-9 px-4 text-base rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">
                {isEn ? 'Dismiss' : '取消操作'}
              </button>
              <button
                onClick={handleConfirmCancel}
                className="h-9 px-4 text-base rounded bg-red-600 text-white hover:bg-red-700 font-medium">
                {isEn ? 'Confirm Cancel' : '确认取消'}
              </button>
            </div>
          </div>
        </div>
      )}

      <SendEmailDialog
        orderId={order.id}
        orderCode={displayOrderCode(order)}
        open={sendEmailOpen}
        onOpenChange={setSendEmailOpen}
      />
      {helpOverlay}
    </div>
  )
}
