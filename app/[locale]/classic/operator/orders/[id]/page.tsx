'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { toast } from 'sonner'
import { apiGet, apiPost, apiPut, apiDelete, ApiError } from '@/lib/api'
import OrderLineEditor from '@/components/classic/OrderLineEditor'
import OrderAdjustmentsPanel from '@/components/orders/order-adjustments-panel'
import { formatDriverSlotFromOrder, type DriverSlotInfo } from '@/lib/driver-slot'
import type { Order, Customer, OdooPricelist as Pricelist, CustomerPriceType } from '@/lib/types'
import { displayOrderCode } from '@/lib/order-code'
import { formatDateOnly } from '@/lib/format-date'
import SendEmailDialog from '@/components/orders/send-email-dialog'
import { OrderChatter } from '@/components/order/OrderChatter'
import { resolveCustomerPrice } from '@/lib/pricing-engine'
import { formatPriceSourceBadge } from '@/lib/price-source'
import { lineFieldKeyHandler } from '@/lib/order-line-keys'
import {
  priceOf, factorOf, UNSET_UOM_LABEL, resolveAddableUom, dupKey,
  computeDuplicateCounts, mergeDuplicateLines as mergeDuplicateLinesCore,
} from '@/lib/sale-uom'
import { useSaleUomOptions } from '@/hooks/use-sale-uom-options'
import { DuplicateProductAlert } from '@/components/classic/DuplicateProductAlert'
import { SalesPriceHistoryButton } from '@/components/classic/SalesPriceHistoryModal'
import { DatePicker } from '@/components/ui/date-picker'
import { SearchableDropdown } from '@/components/shared/searchable-dropdown'
import { useHotkeys } from '@/components/shared/use-hotkeys'
import { lineDescription } from '@/lib/order-line-description'
import { newDraftLineId, isDraftLineId, toSubmittableLines } from '@/lib/order-line-draft'
import { applyGiftToggle, stripGiftSnapshot, type GiftPriceSnapshot } from '@/lib/order-line-gift'
import { getSession, type UserSession } from '@/lib/session'
import CustomerPickerInline from '@/components/orders/customer-picker-inline'
import { overrideCustomerPricing, repriceLineForQuantity, repriceLinesForCustomer } from '@/lib/order-customer-switch'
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

interface ForecastRow { productId: string; forecast: number; qtyOnHand: number }
interface OrderInvoiceSummary {
  id: string
  name: string
  invoiceDate?: string
  totalIncTax: number
  status: string
  createdAt: string
}

interface OrderReturnSummary {
  id: string
  source: 'order_return' | 'trip'
  legacyKey?: string
  productName: string
  quantity: number
  status: string
  createdAt: string
  actionType: 'return' | 'exchange'
  reason?: string
  tripId?: string
  driverName?: string
}

function returnStatusLabel(status: string, isEn: boolean) {
  const labels: Record<string, [string, string]> = {
    WAREHOUSE_PENDING: ['待仓库核实', 'Pending warehouse check'],
    PENDING_REVIEW: ['待审核', 'Pending review'],
    APPROVED: ['已批准', 'Approved'],
    REJECTED: ['已拒绝', 'Rejected'],
    SETTLED: ['会计已确认', 'Settled'],
  }
  const label = labels[status]
  return label ? label[isEn ? 1 : 0] : status
}

// 与报价单详情页(quotations/[id])同一份信用冻结口径:重新确认(PENDING→CONFIRMED)
// 也要过这道闸，否则这里新加的 Confirm 按钮就成了绕过信用冻结的后门。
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

const STATUS_LABEL_ZH: Record<string, string> = {
  PENDING: '待处理',
  CONFIRMED: '已确认',
  WAVE_ASSIGNED: '已生成拣货单',
  IN_DELIVERY: '配送中',
  COMPLETED: '完成配送',
  LOCKED: '已锁定',
  CANCELLED: '已取消',
}

const STATUS_LABEL_EN: Record<string, string> = {
  PENDING: 'Pending',
  CONFIRMED: 'Confirmed',
  WAVE_ASSIGNED: 'Picking List Generated',
  IN_DELIVERY: 'In Delivery',
  COMPLETED: 'Delivery Completed',
  LOCKED: 'Locked',
  CANCELLED: 'Cancelled',
}

const STATUS_COLOR: Record<string, string> = {
  PENDING: 'bg-yellow-50 text-yellow-700',
  CONFIRMED: 'bg-blue-50 text-blue-700',
  WAVE_ASSIGNED: 'bg-indigo-50 text-indigo-700',
  IN_DELIVERY: 'bg-purple-50 text-purple-700',
  COMPLETED: 'bg-green-50 text-green-700',
  LOCKED: 'bg-gray-200 text-gray-700',
  CANCELLED: 'bg-red-50 text-red-600',
}

export default function SalesOrderDetailPage() {
  const router = useRouter()
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const isEn = locale !== routing.defaultLocale
  const STATUS_LABEL = isEn ? STATUS_LABEL_EN : STATUS_LABEL_ZH
  const params = useParams<{ id: string }>()
  const id = params.id
  // 上一条/下一条：顺序与销售单列表当时的筛选+排序一致(lib/hooks/use-record-nav.ts)
  const recordNav = useRecordNav({
    id, storageKey: 'orders', endpoint: '/api/orders',
    defaultQuery: 'status=CONFIRMED%2CWAVE_ASSIGNED%2CIN_DELIVERY%2CCOMPLETED&include_lines=false&sortField=createdAt&sortDir=desc',
  })

  const [order, setOrder] = useState<Order | null>(null)
  const [customer, setCustomer] = useState<Customer | null>(null)
  // 加行定价依赖完整客户链与价格表规则；未加载完前不能用商品牌价静默代替。
  const [pricingContextReady, setPricingContextReady] = useState(false)
  // 换客户(20260918)：下拉候选 + 编辑态当前选中的客户 id(order.restaurantId 是保存前的旧值)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [restaurantId, setRestaurantId] = useState('')
  const [switchingCustomer, setSwitchingCustomer] = useState(false)
  const [creditInfo, setCreditInfo] = useState<CreditInfo | null>(null)
  const [session, setSession] = useState<UserSession | null>(null)
  useEffect(() => { setSession(getSession()) }, [])
  const [pricelist, setPricelist] = useState<Pricelist | null>(null)
  const [pricelists, setPricelists] = useState<Pricelist[]>([])
  const [forecastMap, setForecastMap] = useState<Map<string, ForecastRow>>(new Map())
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  // 折扣/配送费/差价调整合计，由 OrderAdjustmentsPanel 回报，并入下方"应付总额"展示
  const [adjustmentsTotal, setAdjustmentsTotal] = useState(0)
  // 同报价单页：OrderLineEditor 的商品搜索框 ref 是私有的，靠 onReady 递出来
  const focusLineSearchRef = useRef<(() => void) | null>(null)
  // 插完空行要让那一行立刻进搜索态 —— 与新建页同一套交互
  const activatePickerRef = useRef<(lineId: string) => void>(() => {})
  const handleEditorReady = useCallback(
    (api: { focusSearch: () => void; activateProductPicker: (lineId: string) => void }) => {
      focusLineSearchRef.current = api.focusSearch
      activatePickerRef.current = api.activateProductPicker
    }, [])
  const [printing, setPrinting] = useState(false)
  const [printingDelivery, setPrintingDelivery] = useState(false)
  const [sendEmailOpen, setSendEmailOpen] = useState(false)
  const [internalNote, setInternalNote] = useState('')
  const [externalNote, setExternalNote] = useState('')
  const [deliveryNote, setDeliveryNote] = useState('')
  const [showDeliveryNoteModal, setShowDeliveryNoteModal] = useState(false)
  const [showInvoicesModal, setShowInvoicesModal] = useState(false)
  const [showReturnsModal, setShowReturnsModal] = useState(false)
  const [orderInvoices, setOrderInvoices] = useState<OrderInvoiceSummary[]>([])
  const [orderReturns, setOrderReturns] = useState<OrderReturnSummary[]>([])
  const [invoiceCandidates, setInvoiceCandidates] = useState<OrderInvoiceSummary[]>([])
  const [invoiceToLink, setInvoiceToLink] = useState('')
  const [invoicesLoading, setInvoicesLoading] = useState(false)
  const [linkingInvoice, setLinkingInvoice] = useState(false)
  const [savingDeliveryNote, setSavingDeliveryNote] = useState(false)
  const [noteTab, setNoteTab] = useState<'internal' | 'external'>('internal')
  const [deliveryDate, setDeliveryDate] = useState('')
  const [salesUserId, setSalesUserId] = useState('')
  const [salesUsers, setSalesUsers] = useState<PickerUser[]>([])
  useEffect(() => { apiGet<PickerUser[]>('/api/users?role=OPERATOR,SALES,EXTERNAL_SALES').then(setSalesUsers).catch(() => {}) }, [])
  const [deliveryBatch, setDeliveryBatch] = useState('')
  const [driverSlotId, setDriverSlotId] = useState('')
  const [pricelistId, setPricelistId] = useState('')
  const [priceType, setPriceType] = useState('multi')
  const [paymentTerm, setPaymentTerm] = useState('')
  const [driverSlots, setDriverSlots] = useState<DriverSlotInfo[]>([])

  function fetchLatestDriverSlots() {
    apiGet<DriverSlotInfo[]>('/api/driver-slots').then(d => setDriverSlots(Array.isArray(d) ? d : [])).catch(() => {})
  }

  useEffect(() => {
    fetchLatestDriverSlots()
  }, [])

  /**
   * 切换某行的下单单位：优先按新单位重新查一次最近成交价——Last 定价模式下不同单位的历史成交价
   * 互不相关，用旧单位价格按换算系数折算等于把两个不相干的数字硬凑在一起（20260904 客户反馈：
   * 同一订单里 CASE 行查到的历史价是对的，1KG 行却被按换算系数折算出一个跟该单位真实历史价对
   * 不上的数字，还被服务端权威定价判成"手动改价"）。
   *
   * 只认这一行选用单位自己的历史成交价（与 lib/server-pricing.ts resolveOrderLines 同一套
   * 口径）——查不到就是牌价/价格表 Default，不会退回查商品基准单位的历史价再折算：不同可售
   * 单位的定价（含成本）在"商品详情"里各自独立配置好了，单位之间的历史成交价互不相关，拿
   * 基准单位的成交价顶替非基准单位依然是"拿一个单位的价格冒充另一个单位"，跟最初 20260827
   * 要修的问题是同一类错误（20260904 客户进一步澄清：查不到就该老实显示 Default，不该被
   * 悄悄折算出一个数字、也不该因为这个数字和服务端对不上就被存成 Manual）。
   *
   * 命中单位限定价格表规则（决策#6）优先于历史价。例外：用户已经手动改过这一行的单价
   * （updateLine 会把 priceSourceType 清成 null）——这时换单位要保留用户的改价意图，继续用
   * "旧单价 ÷ 旧换算系数"折算，不套定价引擎的结果。
   */
  async function switchLineUnit(idx: number, newUomId: string) {
    const line = editLines[idx]
    if (!line || !line.productId) return
    const p = allProducts.find(pp => pp.id === line.productId)
    if (!p) return
    const anchorUomId = (p as { uomId?: string | null }).uomId ?? null
    const currentUomId = line.uomId ?? anchorUomId
    if (!currentUomId || newUomId === currentUomId) return
    const opts = saleUomOptions[p.id] ?? []
    const rows = opts.map(o => ({
      uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
      priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
    }))
    const nameOf = (uid: string) => uid === anchorUomId
      ? ((p as { uomName?: string }).uomName ?? UNSET_UOM_LABEL)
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

  type EditLine = NonNullable<Order['lines']>[number]
  const [editLines, setEditLines] = useState<EditLine[]>([])
  // 重复商品检测：同一 productId **且同一可售单位** 在编辑缓冲区中出现多次才算重复
  // （判重/合并逻辑收口在 lib/sale-uom.ts，三个订单页共用，见 20260904 改动说明）——
  // 同商品配两个不同单位（比如 2×CASE + 5×1KG）是合法的两行，不该被当成重复
  const duplicateCounts = useMemo(() => computeDuplicateCounts(editLines), [editLines])
  const [allProducts, setAllProducts] = useState<AllProduct[]>([])
  /**
   * 多规格：商品 → 可售单位（含商品级换算系数）。
   *
   * ⛔ 这一块此前**只有下单页与报价单编辑页有**，销售单编辑页的 UoM 列是纯文本。
   * 后果是：报价阶段选好的规格，一旦转成销售单就再也改不了，
   * 在这里新加的行也只能用基础单位 —— 客户要改只能把单撤回报价单状态。
   * 20260819 补齐，三个订单页至此口径一致。
   */
  const { saleUomOptions, ensureSaleUomOptions } = useSaleUomOptions(isEn)

  // 本单覆盖：编辑页可临时切换 pricelist/priceType（不写回客户档案），
  // 加行询价必须用叠加后的客户对象，否则永远只按客户档案默认链定价（与 place-order 创建页一致）
  const effectiveCustomer = useMemo(
    () => (customer ? overrideCustomerPricing(customer, priceType, pricelistId) : null),
    [customer, priceType, pricelistId])

  // P1-5: audit log

  async function loadOrderInvoices(orderId: string) {
    setInvoicesLoading(true)
    try {
      const data = await apiGet<Order & { invoiceData?: { linked: OrderInvoiceSummary[]; candidates: OrderInvoiceSummary[] }; returnData?: { linked: OrderReturnSummary[] } }>(`/api/orders/${orderId}?includeInvoices=1&includeReturns=1`)
      setOrderInvoices(data.invoiceData?.linked ?? [])
      setInvoiceCandidates(data.invoiceData?.candidates ?? [])
      setOrderReturns(data.returnData?.linked ?? [])
    } catch {
      setOrderInvoices([])
      setInvoiceCandidates([])
      setOrderReturns([])
    } finally {
      setInvoicesLoading(false)
    }
  }

  async function linkInvoiceToOrder() {
    if (!order || !invoiceToLink) return
    setLinkingInvoice(true)
    try {
      await apiPost(`/api/orders/${order.id}/invoices`, { invoiceId: invoiceToLink })
      toast.success(isEn ? 'Invoice linked to order' : '发票已关联到订单')
      setInvoiceToLink('')
      await loadOrderInvoices(order.id)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (isEn ? 'Failed to link invoice' : '关联发票失败'))
    } finally {
      setLinkingInvoice(false)
    }
  }

  async function load() {
    setLoading(true)
    setPricingContextReady(false)
    setCustomer(null)
    setPricelists([])
    try {
      const ord = await apiGet<Order & { invoiceData?: { linked: OrderInvoiceSummary[]; candidates: OrderInvoiceSummary[] }; returnData?: { linked: OrderReturnSummary[] } }>(`/api/orders/${id}?includeInvoices=1&includeReturns=1`)
      setOrder(ord)
      setOrderInvoices(ord.invoiceData?.linked ?? [])
      setInvoiceCandidates(ord.invoiceData?.candidates ?? [])
      setOrderReturns(ord.returnData?.linked ?? [])
      setInternalNote(ord.internalNote ?? '')
      setExternalNote((ord as unknown as { externalNote?: string }).externalNote ?? '')
      setDeliveryNote((ord as unknown as { deliveryNote?: string }).deliveryNote ?? '')
      setDeliveryDate(ord.deliveryDate ? new Date(ord.deliveryDate).toISOString().slice(0, 10) : '')
      setSalesUserId((ord as unknown as { salesUserId?: string }).salesUserId ?? '')
      setDeliveryBatch(ord.deliveryBatch ?? '')
      // 编辑态司机预选与显示态同源:优先用所属 wave 派生的 currentDriverSlotId,回退下单意向列
      setDriverSlotId((ord as unknown as { currentDriverSlotId?: string; driverSlotId?: string }).currentDriverSlotId
        ?? (ord as unknown as { driverSlotId?: string }).driverSlotId ?? '')
      setPricelistId(ord.pricelistId ?? '')
      setPriceType((ord as unknown as { priceType?: string }).priceType ?? 'multi')
      setPaymentTerm((ord as unknown as { paymentTerm?: string }).paymentTerm ?? '')

      setRestaurantId(ord.restaurantId ?? '')
      // 换客户下拉的候选：slim=1 不带 specialPrices，选中后再按 id 取完整对象
      apiGet<Customer[]>('/api/customers?slim=1')
        .then(cs => setCustomers(cs.filter(c => c.isActive !== false)))
        .catch(() => {})
      // 编辑页加行的单价由客户价格表链决定。此前客户与价格表异步补载，操作员
      // 可以先加行，effectiveCustomer 仍为 null 或 pricelists 为空，于是新行显示牌价。
      // 等这两个定价依赖就绪再允许编辑，避免创建时正确、保存后续加行却变成 Default。
      const [customerResult, pricelistResult] = await Promise.allSettled([
        ord.restaurantId ? apiGet<Customer>(`/api/customers/${ord.restaurantId}`) : Promise.resolve(null),
        apiGet<Pricelist[]>('/api/pricelists'),
      ])
      if (customerResult.status === 'fulfilled') setCustomer(customerResult.value)
      if (pricelistResult.status === 'fulfilled') {
        const pls = pricelistResult.value
        setPricelists(pls)
        if (ord.pricelistId) setPricelist(pls.find(p => p.id === ord.pricelistId) ?? null)
      }
      setPricingContextReady(customerResult.status === 'fulfilled' && pricelistResult.status === 'fulfilled')
      if (ord.restaurantId) {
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
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to load' : '加载失败'))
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

  function reorderLine(from: number, to: number) {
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
  // 为 null，customerOptions 退化成 customers——当前客户若又不在这份 slim 列表里
  // （归档/inactive），下拉框显示就整个空掉，见 quotations/[id]/page.tsx 同款修复。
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
      const newTotalAmount = validLines.length > 0
        ? Math.round(validLines.reduce((s, l) => s + Number(l.subtotal), 0) * 100) / 100
        : undefined
      const slot = driverSlots.find(s => s.id === driverSlotId)
      const batchStr = slot ? `${slot.batchNum} ${slot.timeOfDay} ${slot.driverName}` : deliveryBatch
      const saved = await apiPut<{ pricingWarnings?: string[] }>(`/api/orders/${order.id}`, {
        // 只在真的换过客户时才传：后端据此触发换客户的整套守卫与联动
        ...(restaurantId && restaurantId !== order.restaurantId ? { restaurantId } : {}),
        internalNote, externalNote: externalNote || null, salesUserId: salesUserId || null,
        deliveryDate: deliveryDate ? new Date(deliveryDate).toISOString() : null,
        deliveryBatch: batchStr, driverSlotId: driverSlotId || null,
        pricelistId: pricelistId || null, priceType,
        paymentTerm: paymentTerm || null,
        // 草稿 id 只在前端存活；带着它提交，后端会拿不存在的 id 去 update（见 lib/order-line-draft.ts）
        ...(validLines.length > 0 && { lines: stripGiftSnapshot(toSubmittableLines(validLines)), totalAmount: newTotalAmount }),
      })
      toast.success(isEn ? 'Saved' : '已保存')
      // 定价引擎对价格另有说法时必须说出来。此前接口一直返回 pricingWarnings，
      // 而前端**没有任何代码读它** —— 于是操作员改价被静默换成价格表价，
      // 只看到"已保存"（客户 20260814 反馈的就是这个）。
      // 用 duration 拉长 + 逐条显示：这类提示一闪而过等于没说。
      for (const w of saved?.pricingWarnings ?? []) {
        toast.warning(w, { duration: 10000 })
      }
      setEditing(false)
      setEditLines([])
      draft.clearDraft()
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Save failed' : '保存失败'))
    }
  }

  async function handleWithdraw() {
    if (!order) return
    if (!confirm(isEn
      ? `Revert sales order ${displayOrderCode(order)} to quotation status?`
      : `确认将销售单 ${displayOrderCode(order)} 撤回到报价单状态？`)) return
    try {
      await apiPut(`/api/orders/${order.id}`, { status: 'PENDING', confirmationDate: null })
      toast.success(isEn ? 'Reverted to quotation' : '已撤回到报价单')
      // 停留在本页刷新，而不是跳去报价单详情页——那个页面没有"删除整单"按钮，
      // 撤回后想接着删除（本次改动要解决的场景）只有这个页面在 status===PENDING 时才有 Delete。
      await load()
    } catch (e) {
      // 波次已拣货锁定：后端 409 附带 waveId，二次确认后一次性解锁+重试撤回，
      // 免得用户跑去 Daily Sale 页面手动 unlock 再回来点一次（20260905 客户反馈两步太绕）。
      // ⚠️ 这里必须走 DELETE pick-lock（只清锁，不动订单归属）——POST pick-unlock 20260906 起
      // 改语义为"取消整批司机安排"，只想撤回这一张单的场景不能连带把同波次其他订单也退回待分配。
      const waveId = e instanceof ApiError ? (e.details?.waveId as string | undefined) : undefined
      if (waveId && confirm(isEn
        ? 'The wave is print-locked. Unlock it and revert to quotation now?'
        : '所在波次已拣货锁定，是否一并解锁并撤回到报价单？')) {
        try {
          await apiDelete(`/api/waves/${waveId}/pick-lock`)
          await apiPut(`/api/orders/${order.id}`, { status: 'PENDING', confirmationDate: null })
          toast.success(isEn ? 'Unlocked and reverted to quotation' : '已解锁并撤回到报价单')
          await load()
        } catch (e2) {
          toast.error(e2 instanceof Error ? e2.message : (isEn ? 'Revert failed' : '撤回失败'))
        }
        return
      }
      toast.error(e instanceof Error ? e.message : (isEn ? 'Revert failed' : '撤回失败'))
    }
  }

  async function handleConfirm() {
    if (!order || creditBlocked) return
    try {
      await apiPut(`/api/orders/${order.id}`, { status: 'CONFIRMED' })
      toast.success(isEn ? 'Confirmed' : '已重新确认')
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Confirm failed' : '确认失败'))
    }
  }

  async function handleDeleteOrder() {
    if (!order) return
    if (!confirm(isEn
      ? `Delete quotation ${displayOrderCode(order)}? This action cannot be undone.`
      : `确认删除报价单 ${displayOrderCode(order)}？此操作不可撤销。`)) return
    try {
      await apiDelete(`/api/orders/${order.id}`)
      toast.success(isEn ? 'Quotation deleted' : '报价单已删除')
      router.push(`${prefix}/classic/operator/quotations`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Delete failed' : '删除失败'))
    }
  }

  async function handlePrint() {
    if (!order || printing) return
    setPrinting(true)
    try {
      await apiPost(`/api/orders/${order.id}/mark-printed`, { type: 'SALES' })
      window.open(`${prefix}/classic/print/${order.id}`, '_blank', 'noopener,noreferrer')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Print failed' : '打印失败'))
    } finally {
      setPrinting(false)
    }
    load().catch(() => {})
  }

  // 20261001 客户纠正 #19：Delivery 智能按钮该跳的不是"打印送货单"(那是上面 Delivery Note
  // 按钮 + handlePrintDelivery 的事)，而是这张订单接下来要走的配送/拣货流程本身——配送调度
  // 中心(dispatch-console)按"交付日期"分页展示，内部又按订单状态分三个 tab：
  //   waves(批次管理)：拣货/分货阶段(待拣货→拣货中→拣货完成→分货中→已分货，见 BatchTab 的
  //     WAVE_STATUS)，订单还没到"已分货"之前都在这个 tab 里处理。
  //   dispatch(司机调度)：波次已分货、交给司机的调度总览(DriverDispatchTab)。
  //   trips(行程管理)：已完成的历史行程记录。
  // 订单自身的 status 字段已经反映了这个进度(PENDING/CONFIRMED/WAVE_ASSIGNED → 还在拣货分货；
  // IN_DELIVERY → 已出车；COMPLETED/LOCKED/CANCELLED → 已结束)，不用再去查具体波次状态。
  // 带上 date=订单交付日期，一进去就是这张订单所在的那一天，不用再手动翻日期。
  function deliveryConsoleTarget(): string {
    const tab = order?.status === 'in_delivery'
      ? 'dispatch'
      : (order?.status === 'completed' || order?.status === 'locked' || order?.status === 'cancelled')
        ? 'trips'
        : 'waves'
    const d = order?.deliveryDate ? new Date(order.deliveryDate) : null
    const dateParam = d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : ''
    const params = new URLSearchParams({ tab, ...(dateParam ? { date: dateParam } : {}) })
    return `${prefix}/classic/operator/dispatch-console?${params}`
  }

  async function handlePrintDelivery() {
    if (!order || printingDelivery) return
    setPrintingDelivery(true)
    try {
      await apiPost(`/api/orders/${order.id}/mark-printed`, { type: 'DELIVERY' })
      window.open(`${prefix}/classic/print/${order.id}?doc=delivery`, '_blank', 'noopener,noreferrer')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Print failed' : '打印失败'))
    } finally {
      setPrintingDelivery(false)
    }
    load().catch(() => {})
  }

  async function handleSaveDeliveryNote() {
    if (!order || savingDeliveryNote) return
    setSavingDeliveryNote(true)
    try {
      await apiPut(`/api/orders/${order.id}`, { deliveryNote: deliveryNote || null })
      toast.success(isEn ? 'Delivery Note saved' : 'Delivery Note 已保存')
      setShowDeliveryNoteModal(false)
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Save failed' : '保存失败'))
    } finally {
      setSavingDeliveryNote(false)
    }
  }

  const productRefMap = useMemo(() => {
    const m = new Map<string, string>()
    allProducts.forEach(p => { if (p.internalRef) m.set(p.id, p.internalRef) })
    return m
  }, [allProducts])

  // ⚠️ 必须放在所有提前 return 之前，否则 hook 数量随渲染变化 → React error #310（见报价单详情页同处注释）
  const { helpOverlay } = useHotkeys([
    {
      combo: 'mod+s', label: isEn ? 'Save' : '保存', group: isEn ? 'Edit' : '编辑',
      when: () => editing,
      run: () => { void handleSave() },
      allowInInput: true,
    },
    {
      combo: 'alt+n', label: isEn ? 'Add line (focus product search)' : '新增一行（聚焦商品搜索）', group: isEn ? 'Edit' : '编辑',
      when: () => editing,
      run: () => focusLineSearchRef.current?.(),
      allowInInput: true,
    },
    {
      combo: 'mod+p', label: isEn ? 'Print sales order' : '打印销售单', group: isEn ? 'Workflow' : '流转',
      // 与 Print 按钮同条件：打印中不可重复触发，锁定单不可打
      when: () => !!order && !printing,
      run: () => { void handlePrint() },
      allowInInput: true,
    },
  ])

  if (loading) return <div className="text-center py-20 text-gray-400">Loading…</div>
  if (!order) {
    return (
      <div className="text-center py-20">
        <p className="text-gray-400 mb-4">{isEn ? 'Order not found' : '订单不存在'}</p>
        <button onClick={() => router.push(`${prefix}/classic/operator/orders`)}
          className="px-4 py-2 border border-gray-300 rounded text-sm">{isEn ? 'Back to Sales Orders' : '返回销售单'}</button>
      </div>
    )
  }

  const statusUp = order.status.toUpperCase()
  // 已生成拣货单(WAVE_ASSIGNED，未出发)也允许撤回报价单——后端会先移出所属波次
  // (若波次已拣货锁定则报 409，提示先去每日销售解锁)。IN_DELIVERY 及以后不放开：
  // 已出发涉及 Trip/司机结算，撤回需求走调度台，不在详情页开这个口子。
  const canWithdraw = statusUp === 'CONFIRMED' || statusUp === 'WAVE_ASSIGNED'
  const isLocked = statusUp === 'LOCKED' || statusUp === 'CANCELLED'
  // 与后端 app/api/orders/[id]/adjustments/route.ts 的 LOCKED_STATUSES 同一口径
  const adjustmentsEditable = !['LOCKED', 'CANCELLED', 'COMPLETED'].includes(statusUp)
  // 已出发及以后:司机归属由调度台管，详情页不可改派(后端亦拒绝)，编辑态司机字段只读
  const driverLocked = ['IN_DELIVERY', 'COMPLETED', 'LOCKED', 'CANCELLED'].includes(statusUp)
  // WAVE_ASSIGNED 起(已入某个波次，哪怕还没出发):assign 时波次会强制把 deliveryDate 回写成
  // wave.waveDate，这里再直接改会让两者分裂(后端亦拒绝，见 orders/[id]/route.ts)。
  // 比 driverLocked 多盖 WAVE_ASSIGNED 这一档——driverSlotId 在这一档还能改(会同步波次)，
  // 但 deliveryDate 的改动没有联动同步逻辑，必须先到调度台移出待分配、状态退回 CONFIRMED 才能改期。
  const dateLocked = statusUp === 'WAVE_ASSIGNED' || driverLocked
  // 换客户只在「还没进波次」时开放(与 dateLocked 同一集合,但两者是各自独立的业务判断,
  // 不共用一个变量)：进了波次就意味着拣货/配送已按原客户在排活，改抬头等于让司机把货送给另一个人。
  const customerLocked = ['WAVE_ASSIGNED', 'IN_DELIVERY', 'COMPLETED', 'LOCKED', 'CANCELLED'].includes(statusUp)
  // 与报价单详情页同一份信用冻结口径，见上方 CreditInfo 注释
  const canOverrideCredit = session?.roles?.includes('BOSS') || session?.roles?.includes('FINANCE') || session?.role === 'BOSS' || session?.role === 'FINANCE'
  const creditBlocked = creditInfo?.canOrder === false && !canOverrideCredit
  const balance = customer ? Number((customer as unknown as { balance?: number }).balance ?? 0) : 0
  const lines = order.lines ?? []
  const displayLines = editing && editLines.length > 0 ? editLines : lines
  const orderQtyByUnit = displayLines.reduce((totals, line) => {
    const unit = line.uomName ?? UNSET_UOM_LABEL
    totals.set(unit, (totals.get(unit) ?? 0) + (Number(line.orderedQty) || 0))
    return totals
  }, new Map<string, number>())
  const subtotalExTax = displayLines.reduce((s, l) => s + Number(l.subtotal), 0)
  const displayTotal = editing && editLines.length > 0
    ? displayLines.reduce((s, l) => s + Number(l.subtotal), 0)
    : Number(order.totalAmount)

  const totalTax = displayLines.reduce((s, l) => s + Number(l.subtotal) * (Number(l.taxRate ?? 0) / 100), 0)
  const margin = displayLines.reduce((s, l) => {
    const cost = Number((l as unknown as { cost?: number }).cost ?? 0)
    return s + (Number(l.unitPrice) - cost) * Number(l.orderedQty)
  }, 0)
  async function selectProductIntoLine(lineId: string, p: AllProduct) {
    if (!pricingContextReady) {
      toast.error(isEn
        ? 'Customer pricing is still loading. Please try again in a moment.'
        : '客户价格表仍在加载，请稍后再添加商品。')
      return
    }
    // 新选的商品也要把可售单位拉起来，否则这一行的 UoM 下拉不出现；同时要等这次
    // fetch 回来才能知道基础单位是否 active，不能像之前那样直接默认用 p.uomId。
    const saleUomOpts = await ensureSaleUomOptions(p.id)
    const target = resolveAddableUom(p, saleUomOpts)
    if (target.blocked) {
      toast.error(isEn ? `"${p.name}" has no sellable unit configured — check product settings` : `「${p.name}」没有可下单的单位，请先去商品设置里配置`)
      return
    }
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
      // 紫色提醒条 +「合并重复项」按钮，检测到重复后交给用户自己决定要不要合并，
      // 不该在加行这一步替用户悄悄做主。
      //
      // 填充「已经插好的那一行」，不是往末尾追加
      return prev.map(l => (l.id === lineId ? { ...newLine, id: lineId } : l))
    })
  }

  /**
   * 点「+ Add a product」：插一个空的草稿行并让它进入搜索态。
   * force 只给「Enter 连续录入」用：那一刻 setEditLines 还没落地，
   * 闭包里的末行仍是刚填好的草稿行，走守卫会把它再激活一次而不是开新行。
   */
  function addBlankLine(opts?: { force?: boolean; keepLineId?: string }) {
    const last = editLines[editLines.length - 1]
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


  return (
    <div className="min-h-screen" style={{ background: '#f5f5f5' }}>
      {/* Action bar */}
      <div className="bg-white border-b border-gray-200 px-6 pt-3 pb-2">
        <div className="text-sm flex items-center justify-between">
          <div>
            <button onClick={() => router.push(`${prefix}/classic/operator/orders`)}
              className="hover:underline" style={{ color: PURPLE }}>{isEn ? 'Sales Orders' : '销售单'}</button>
            <span className="text-gray-400 mx-1">/</span>
            <span className="text-gray-700">{displayOrderCode(order)}</span>
          </div>
          <RecordPager nav={recordNav} locked={editing} isEn={isEn}
            onGo={target => router.push(`${prefix}/classic/operator/orders/${target}`)} />
        </div>
        <div className="flex items-center justify-between mt-2">
          <div className="flex items-center gap-2">
            {!editing ? (
              <button onClick={() => {
                setEditLines(lines.map(l => ({
                  ...l,
                  subtotal: Math.round(Number(l.orderedQty) * Number(l.unitPrice) * 100) / 100,
                })))
                // 现有行涉及的商品先把可售单位拉起来，否则 UoM 下拉一进编辑态是空的
                for (const l of lines) if (l.productId) ensureSaleUomOptions(l.productId)
                setEditing(true)
              }} disabled={isLocked}
                className="h-8 px-4 text-sm rounded text-white font-medium disabled:opacity-50"
                style={{ background: PURPLE }}>Edit</button>
            ) : (
              <>
                <button onClick={handleSave}
                  className="h-8 px-4 text-sm rounded text-white font-medium"
                  style={{ background: PURPLE }}>Save</button>
                <button onClick={() => { setEditing(false); setEditLines([]); draft.clearDraft(); load() }}
                  className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">Discard</button>
              </>
            )}
            <div className="h-5 w-px bg-gray-200 mx-1" />
            <button
              onClick={handlePrint}
              disabled={printing}
              className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              Print
            </button>
            <button
              onClick={() => setSendEmailOpen(true)}
              className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">
              {isEn ? 'Send Email' : '发送邮件'}
            </button>
            {canWithdraw && !editing && (
              <button onClick={handleWithdraw}
                className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50">
                {isEn ? 'Revert to Quotation' : '撤回到报价单'}
              </button>
            )}
            {statusUp === 'PENDING' && !editing && (
              <button onClick={handleConfirm} disabled={creditBlocked}
                title={creditBlocked ? (creditInfo?.blockReason || (isEn ? 'Credit blocked, cannot confirm' : '信用冻结，无法确认')) : undefined}
                className="h-8 px-3 text-sm rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ color: PURPLE }}>
                {isEn ? 'Confirm' : '重新确认'}
              </button>
            )}
            {statusUp === 'PENDING' && !editing && (
              <button onClick={handleDeleteOrder}
                className="h-8 px-3 text-sm rounded border border-red-300 bg-white text-red-600 hover:bg-red-50">
                {isEn ? 'Delete' : '删除'}
              </button>
            )}
          </div>
          <span className={`inline-block px-3 py-1 rounded text-xs font-medium ${STATUS_COLOR[statusUp] ?? 'bg-gray-100 text-gray-600'}`}>
            {STATUS_LABEL[statusUp] ?? order.status}
          </span>
        </div>

        {/* Status flow：按 order.status/sentAt 动态高亮，而不是写死"Sales Order"
            （20260905 客户反馈：撤回到报价单后这里没跟着变，跟右上角状态徽章自相矛盾） */}
        {statusUp === 'CANCELLED' ? (
          <div className="flex items-center gap-1 mt-3 pb-1">
            <span className="px-3 py-1 text-xs rounded-full bg-red-50 text-red-600 font-medium">
              {isEn ? 'Cancelled' : '已取消'}
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-1 mt-3 pb-1">
            {(() => {
              const flowStage: 'quotation' | 'quotation_sent' | 'sales_order' =
                statusUp !== 'PENDING' ? 'sales_order' : (order.sentAt ? 'quotation_sent' : 'quotation')
              const pill = (label: string, stage: typeof flowStage) => (
                <span
                  className={`px-3 py-1 text-xs rounded-full ${flowStage === stage ? 'text-white font-medium' : 'text-gray-400'}`}
                  style={flowStage === stage ? { background: PURPLE } : undefined}>
                  {label}
                </span>
              )
              return (
                <>
                  {pill(isEn ? 'Quotation' : '报价单', 'quotation')}
                  <span className="text-gray-300">›</span>
                  {pill(isEn ? 'Quotation Sent' : '已发送', 'quotation_sent')}
                  <span className="text-gray-300">›</span>
                  {pill(isEn ? 'Sales Order' : '销售单', 'sales_order')}
                </>
              )
            })()}
          </div>
        )}
      </div>

      <div className="px-6 py-4">
        {editing && draft.pendingDraft && (
          <DraftRestoreBanner onRestore={restoreDraft} onDiscard={draft.discard} />
        )}
        {/* Header card */}
        <div className="bg-white rounded-xl border border-gray-200 p-6 mb-4">
          <div className="flex items-start justify-between">
            <h1 className="text-3xl font-bold text-gray-800">{displayOrderCode(order)}</h1>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setShowDeliveryNoteModal(true)}
                title={isEn ? 'Record info about a third party delivering on our behalf; will be printed on the delivery note' : '记录第三方替我们送货的信息，会打印在送货单上'}
                className={`h-9 px-3 text-sm rounded border ${deliveryNote ? 'border-[#fdba74] bg-[#fff7ed] text-[#9a3412]' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'}`}>
                🚚 Delivery Note{deliveryNote ? ' ●' : ''}
              </button>
              {/* 20261001 客户反馈 #19：这颗 Delivery smart button 原来只是个纯展示的 div，点了没
                  反应——第一版改成跳去打印送货单，客户纠正说要跳的是配送/拣货流程本身，不是打印。
                  见上面 deliveryConsoleTarget()：按订单状态+交付日期跳到配送调度中心对应的 tab/日期。 */}
              <button
                type="button"
                onClick={() => { if (order) router.push(deliveryConsoleTarget()) }}
                disabled={!order}
                title={isEn ? 'Go to the dispatch/picking workflow for this order' : '前往该订单的配送/拣货流程'}
                className="flex items-center gap-2 px-3 py-2 rounded bg-gray-100 hover:bg-gray-200 transition-colors disabled:opacity-40 disabled:cursor-default"
              >
                <span className="text-xl">🚚</span>
                <div className="text-xs text-left">
                  <div className="font-bold text-gray-800">{deliveryBatch ? 1 : 0}</div>
                  <div className="text-gray-500">Delivery</div>
                </div>
              </button>
              {/* 20261014 复式改造 L3：这张单在库存总账里的流水（确认占用、改量、取消释放……） */}
              <button
                type="button"
                onClick={() => { if (order) router.push(`${prefix}/classic/operator/inventory?tab=moves&sourceId=${order.id}`) }}
                disabled={!order}
                title={isEn ? 'Stock moves of this order' : '这张订单的库存流水'}
                data-testid="order-stock-moves"
                className="flex items-center gap-2 px-3 py-2 rounded bg-gray-100 hover:bg-gray-200 transition-colors disabled:opacity-40 disabled:cursor-default"
              >
                <span className="text-xl">🔁</span>
                <div className="text-xs text-left">
                  <div className="font-bold text-gray-800">{isEn ? 'Moves' : '流水'}</div>
                  <div className="text-gray-500">{isEn ? 'Stock' : '库存'}</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setShowInvoicesModal(true)}
                title={isEn ? 'View and link invoices for this order' : '查看并关联这张订单的发票'}
                data-testid="order-invoices"
                className="flex items-center gap-2 px-3 py-2 rounded bg-gray-100 hover:bg-gray-200 transition-colors"
              >
                <span className="text-xl">🧾</span>
                <div className="text-xs text-left">
                  <div className="font-bold text-gray-800">{orderInvoices.length}</div>
                  <div className="text-gray-500">Invoices</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setShowReturnsModal(true)}
                title={isEn ? 'View returns linked to this order' : '查看关联到此订单的退货记录'}
                data-testid="order-returns"
                className="flex items-center gap-2 px-3 py-2 rounded bg-gray-100 hover:bg-gray-200 transition-colors"
              >
                <span className="text-xl">↩️</span>
                <div className="text-xs text-left">
                  <div className="font-bold text-gray-800">{orderReturns.length}</div>
                  <div className="text-gray-500">Return</div>
                </div>
              </button>
            </div>
          </div>

          {editing && (
            <div className="mt-4 inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 text-sm">
              <span>✏️</span>
              <span className="font-medium">Editing</span>
              <span className="text-amber-500 text-xs">— highlighted fields below are editable</span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-12 mt-6">
            {/* Left col */}
            <div className="space-y-3 text-sm">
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
                    <div className="text-xs text-amber-600 mt-1">{isEn ? 'Repricing all lines for the new customer…' : '正在按新客户重新询价…'}</div>
                  )}
                  {customer?.address && <div className="text-xs text-gray-500 mt-0.5">{customer.address}</div>}
                </div>
              </div>
              <div className={`flex items-center rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Payment Terms</div>
                {editing ? (
                  <input type="text" value={paymentTerm} onChange={e => setPaymentTerm(e.target.value)}
                    placeholder={customer?.paymentTerm ?? ''}
                    className="flex-1 border border-amber-400 rounded px-2 py-1 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-300" />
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
            </div>

            {/* Right col */}
            <div className="space-y-3 text-sm">
              <div className={`flex items-center rounded ${editing && !dateLocked ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Delivery Date</div>
                {editing && !dateLocked ? (
                  <DatePicker
                    value={deliveryDate}
                    onChange={setDeliveryDate}
                    wrapperClassName="flex-1"
                    className="w-full border border-amber-400 rounded px-2 py-1 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-300"
                  />
                ) : (
                  <div className="flex-1">
                    <span className="text-gray-800">{deliveryDate || '—'}</span>
                    {editing && dateLocked && <span className="ml-2 text-xs text-gray-400">{isEn ? 'Bound to its trip — remove from the dispatch console to change' : '已绑定所在波次，请到调度台移出待分配后再改'}</span>}
                  </div>
                )}
              </div>
              <div className={`flex items-center rounded ${editing && !driverLocked ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
                <div className="w-32 font-bold text-gray-700 flex-shrink-0">Driver</div>
                {editing && !driverLocked ? (
                  <SearchableDropdown
                    className="flex-1"
                    options={[{ value: '', label: '— unassigned —' }, ...driverSlots.map(s => ({ value: s.id, label: `${s.batchNum} ${s.timeOfDay} ${s.driverName}` }))]}
                    value={driverSlotId}
                    onChange={v => { setDriverSlotId(v); const s = driverSlots.find(x => x.id === v); setDeliveryBatch(s ? `${s.batchNum} ${s.timeOfDay} ${s.driverName}` : '') }}
                  />
                ) : (
                  <div className="flex-1">
                    <span style={{ color: PURPLE }}>{(order ? formatDriverSlotFromOrder(order) : deliveryBatch) || '—'}</span>
                    {editing && driverLocked && <span className="ml-2 text-xs text-gray-400">{isEn ? 'Already departed — reassign from the dispatch console' : '已出发，改派请到调度台'}</span>}
                  </div>
                )}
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
                    className="flex-1 border border-amber-400 rounded px-2 py-1 text-sm bg-white focus:outline-none">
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

        {/* Order lines */}
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden mb-4">
          <div className="border-b border-gray-200 flex">
            <div className="px-4 py-3 text-sm font-bold text-gray-900 border-b-2" style={{ borderColor: PURPLE }}>
              Order Lines
            </div>
          </div>

          <>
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
              onDeleteLine={(_lineId, i) => deleteLine(i)}
              onReorder={reorderLine}
              emptyColSpan={18}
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
              renderHeaders={() => (
                <tr className="border-b border-gray-200 text-xs font-bold text-gray-700 align-bottom">
                  <th className="px-2 py-3 w-6"></th>
                  <th className="px-2 py-3 text-left">NO</th>
                  <th className="px-2 py-3 text-left"><div className="leading-tight">Internal<br/>Reference</div></th>
                  <th className="px-2 py-3 text-left">Product</th>
                  <th className="px-2 py-3 text-left">Description</th>
                  <th className="px-2 py-3 text-left"><div className="leading-tight">Unit of<br/>Measure</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Ordered<br/>Qty</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Unit<br/>Price</div></th>
                  <th className="px-2 py-3 text-right">Cost</th>
                  <th className="px-2 py-3 text-center">Price</th>
                  <th className="px-2 py-3 text-center">Taxes</th>
                  <th className="px-2 py-3 text-right">Total</th>
                  <th className="px-2 py-3 text-left">Note</th>
                  <th className="px-2 py-3 text-center" title={isEn ? 'Gift — excluded from sales/margin/commission, still deducts stock and appears on picking sheets' : '赠品——不计销售额/毛利/提成，仍正常扣库存、出现在拣货单'}>{isEn ? 'Gift' : '赠品'}</th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Forecast<br/>Quantity</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Quantity<br/>On Hand</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Delivered<br/>Quantity</div></th>
                  <th className="px-2 py-3 text-right"><div className="leading-tight">Invoiced<br/>Quantity</div></th>
                </tr>
              )}
              renderRow={(l, i, { inputCls, dragHandle, deleteButton, focusSearch, firstFieldRef, productCell }) => {
                const fc = forecastMap.get(l.productId)
                // 历史行(此字段上线前)没有成本快照，null 与真实 €0 要分得开，不能都显示成 0.00
                const costRaw = (l as unknown as { cost?: number | null }).cost
                const cost = Number(costRaw ?? 0)
                const taxPct = l.taxRate != null && Number(l.taxRate) > 0 ? Number(l.taxRate).toFixed(1) + '%' : '0%'
                const isDuplicate = !!l.productId && (duplicateCounts.get(dupKey(l)) ?? 0) > 1
                return (
                  <>
                    <td className="px-2 py-2">
                      {editing ? (
                        <div className="flex items-center gap-1.5">
                          {dragHandle}
                          {deleteButton}
                        </div>
                      ) : <span className="text-gray-300 select-none" title={isEn ? 'Enable editing to drag and reorder' : '编辑后可拖动调整顺序'}>☰</span>}
                    </td>
                    <td className="px-2 py-2 text-gray-700">
                      {i + 1}
                      {isDuplicate && <span className="ml-1 text-[10px] text-purple-600" title={isEn ? 'Duplicate product' : '重复商品'}>🔁</span>}
                    </td>
                    <td className="px-2 py-2 text-gray-500 text-xs">{(l as unknown as { internalRef?: string }).internalRef || productRefMap.get(l.productId) || ''}</td>
                    <td className="px-2 py-2" style={{ color: PURPLE }}>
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
                    <td className="px-2 py-2 text-gray-600 text-xs">
                      {editing ? (
                        <input
                          type="text"
                          /* Tab 选完商品后焦点落到这里 —— useInlineProductPicker 靠 data-desc-line 定位 */
                          data-desc-line={l.id}
                          className="border border-amber-400 rounded px-1 py-0.5 text-xs bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300 w-24"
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
                          const anchorUomId = (p as { uomId?: string | null } | undefined)?.uomId ?? null
                          const opts = saleUomOptions[l.productId] ?? []
                          const anchorActive = opts.find(o => o.uomId === anchorUomId)?.active ?? true
                          return (
                            <select
                              value={l.uomId ?? anchorUomId ?? ''}
                              onChange={e => switchLineUnit(i, e.target.value)}
                              onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })}
                              className="w-full text-xs border border-amber-400 rounded px-1 py-0.5 bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300"
                            >
                              {anchorUomId && anchorActive && (
                                <option value={anchorUomId}>{(p as { uomName?: string } | undefined)?.uomName ?? UNSET_UOM_LABEL}</option>
                              )}
                              {/* 排除锚点，否则默认单位在下拉里出现两次 */}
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
                    <td className="px-2 py-2 text-right text-gray-400">{costRaw != null ? cost.toFixed(2) : '—'}</td>
                    <td className="px-2 py-2 text-center">
                      {(() => {
                        const badge = formatPriceSourceBadge(l as unknown as { priceSourceType?: string | null; priceSourceDetail?: string | null; priceSourceDate?: string | null }, isEn)
                        return (
                          <>
                            <span
                              title={badge.title}
                              className={`inline-block px-2 py-0.5 border rounded text-xs cursor-help ${badge.className}`}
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
                        <select className="w-16 text-right border border-amber-400 rounded px-1 py-0.5 text-xs bg-amber-50 focus:outline-none"
                          value={Number(l.taxRate ?? 0)}
                          onChange={e => updateLine(i, 'taxRate', Number(e.target.value))}
                          onKeyDown={lineFieldKeyHandler({
                            onNextRow: focusSearch,
                            isLastFieldOfLastRow: i === displayLines.length - 1,
                          })}>
                          <option value={0}>0%</option>
                          <option value={13.5}>13.5%</option>
                          <option value={23}>23%</option>
                        </select>
                      ) : <span className="px-1.5 py-0.5 bg-gray-100 rounded text-xs text-gray-600">{taxPct}</span>}
                    </td>
                    <td className="px-2 py-2 text-right font-bold" style={{ color: PURPLE }}>€ {Number(l.subtotal).toFixed(2)}</td>
                    {/* Note — 客户可见，会在拣货单上以警告徽章突出显示（如临期/不新鲜提醒） */}
                    <td className="px-2 py-2 text-gray-600 text-xs">
                      {editing ? (
                        <input
                          type="text"
                          data-note-line={l.id}
                          className="border border-amber-300 rounded px-1 py-0.5 text-xs bg-amber-50 focus:outline-none focus:ring-1 focus:ring-amber-300 w-24"
                          value={l.note ?? ''}
                          onChange={e => updateLine(i, 'note', e.target.value)}
                          onKeyDown={lineFieldKeyHandler({ onNextRow: focusSearch })}
                        />
                      ) : (l.note || '')}
                    </td>
                    {/* 赠品(20260913)：勾选后单价/小计归零，不计销售额/毛利/提成，仍正常扣库存+拣货单 */}
                    <td className="px-2 py-2 text-center">
                      {editing ? (
                        <input
                          type="checkbox"
                          checked={!!(l as unknown as { isGift?: boolean }).isGift}
                          onChange={e => updateLine(i, 'isGift', e.target.checked)}
                          title={isEn ? 'Gift — excluded from sales/margin/commission' : '赠品——不计销售额/毛利/提成'}
                        />
                      ) : ((l as unknown as { isGift?: boolean }).isGift ? '🎁' : '')}
                    </td>
                    <td className="px-2 py-2 text-right text-emerald-700">{fc ? Number(fc.forecast).toFixed(2) : '—'}</td>
                    <td className="px-2 py-2 text-right">{fc ? Number(fc.qtyOnHand).toFixed(2) : '—'}</td>
                    <td className="px-2 py-2 text-right text-blue-700">{Number(l.deliveredQty).toFixed(2)}</td>
                    <td className="px-2 py-2 text-right text-purple-700">{Number(l.invoicedQty).toFixed(2)}</td>
                  </>
                )
              }}
            />
          </>

          {/* 备注(内部/外部)：20261007 客户要求从表头左栏挪到商品行下面，跟 Odoo 一样贴着明细写 */}
          <div className="px-6 py-3 border-t border-gray-100">
            <div className={`rounded ${editing ? 'bg-amber-50 border border-amber-200 px-2 py-1 -mx-2' : ''}`}>
              <div className="flex border-b border-gray-200 mb-1">
                {(['internal', 'external'] as const).map(tab => (
                  <button key={tab} onClick={() => setNoteTab(tab)}
                    className={`px-3 py-1 text-xs font-medium border-b-2 transition-colors ${noteTab === tab ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
                    {tab === 'internal' ? (isEn ? 'Internal Note' : '内部备注') : (isEn ? 'External Note' : '外部备注')}
                  </button>
                ))}
              </div>
              {noteTab === 'internal' ? (
                editing ? (
                  <textarea value={internalNote} onChange={e => setInternalNote(e.target.value)}
                    rows={3} maxLength={500}
                    className="w-full border border-amber-400 rounded px-2 py-1 text-sm bg-white focus:outline-none resize-none"
                    placeholder={isEn ? 'Internal only, not printed for the customer' : '仅内部可见，不会打印给客户'} />
                ) : <div className="text-sm text-gray-700 whitespace-pre-wrap">{internalNote || '—'}</div>
              ) : (
                editing ? (
                  <textarea value={externalNote} onChange={e => setExternalNote(e.target.value)}
                    rows={3} placeholder={isEn ? 'Printed on the quotation and delivery note, visible to the customer' : '会打印在报价单和送货单上，客户可见'}
                    className="w-full border border-amber-400 rounded px-2 py-1 text-sm bg-white focus:outline-none resize-none" />
                ) : <div className="text-sm text-gray-700 whitespace-pre-wrap">{externalNote || '—'}</div>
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

          {/* Totals */}
          <div className="border-t border-gray-200 px-6 py-4 flex items-start justify-end bg-gray-50">
            <div className="text-sm text-right space-y-1 min-w-[260px]">
              <div className="flex justify-between gap-4"><span className="text-gray-600 shrink-0">{isEn ? 'Order Qty:' : '订购数量:'}</span><span className="text-gray-800">{Array.from(orderQtyByUnit, ([unit, qty]) => `${qty.toFixed(2)} ${unit}`).join(' · ') || '0.00'}</span></div>
              <div className="flex justify-between"><span className="text-gray-600">Untaxed Amount:</span><span className="text-gray-800">€ {subtotalExTax.toFixed(2)}</span></div>
              <div className="flex justify-between"><span className="text-gray-600">Taxes:</span><span className="text-gray-800">€ {totalTax.toFixed(2)}</span></div>
              <div className="border-t border-gray-200 my-1" />
              <div className="flex justify-between text-base"><span className="font-bold text-gray-700">Total:</span><span className="font-bold text-gray-900">€ {(subtotalExTax + totalTax).toFixed(2)}</span></div>
              <div className="flex justify-between text-xs"><span className="text-gray-500">Margin:</span><span className="text-gray-500">€ {margin.toFixed(2)}</span></div>
              {adjustmentsTotal !== 0 && (
                <div className="flex justify-between text-xs"><span className="text-gray-500">{isEn ? 'Adjustments:' : '调整合计:'}</span><span className={adjustmentsTotal < 0 ? 'text-red-600' : 'text-gray-500'}>€ {adjustmentsTotal.toFixed(2)}</span></div>
              )}
              <div className="flex justify-between"><span className="text-gray-600">Amount Due:</span><span className="text-gray-800">{(subtotalExTax + totalTax + adjustmentsTotal).toFixed(2)}</span></div>
            </div>
          </div>
        </div>

        {/* Chatter */}
        <OrderChatter orderId={order.id} status={order.status} />
      </div>
      {showDeliveryNoteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => !savingDeliveryNote && setShowDeliveryNoteModal(false)}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-md mx-4" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-200">
              <h3 className="text-base font-semibold text-gray-900">Delivery Note</h3>
              <p className="text-xs text-gray-500 mt-0.5">{isEn ? 'Record the specific details when a third party delivers on our behalf (printed on the delivery note)' : '记录第三方替我们送货时的具体信息（会打印在送货单上）'}</p>
            </div>
            <div className="px-5 py-4">
              <textarea
                value={deliveryNote}
                onChange={e => setDeliveryNote(e.target.value)}
                rows={5}
                placeholder={isEn ? 'e.g. Delivered by XX Logistics, contact XX, phone XXX, delivery time XX…' : '例如：由 XX 物流代送，联系人 XX，电话 XXX，送货时间 XX…'}
                className="w-full border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#714b67]/40 resize-y"
              />
            </div>
            <div className="px-5 py-4 border-t border-gray-200 flex justify-between gap-2">
              <button
                onClick={handlePrintDelivery}
                disabled={printingDelivery}
                title={isEn ? 'Print the delivery note without price/amount' : '打印送货单，不含单价和金额'}
                className="px-4 py-1.5 border border-gray-300 rounded text-sm hover:bg-gray-50 disabled:opacity-40"
              >
                {printingDelivery ? (isEn ? 'Printing…' : '打印中…') : (isEn ? '🖨️ Print Delivery Note' : '🖨️ 打印送货单')}
              </button>
              <div className="flex gap-2">
              <button
                onClick={() => setShowDeliveryNoteModal(false)}
                disabled={savingDeliveryNote}
                className="px-4 py-1.5 border border-gray-300 rounded text-sm hover:bg-gray-50 disabled:opacity-40"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                onClick={handleSaveDeliveryNote}
                disabled={savingDeliveryNote}
                className="px-4 py-1.5 bg-[#714b67] text-white rounded text-sm font-medium hover:bg-[#5d3d55] disabled:opacity-40"
              >
                {savingDeliveryNote ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save' : '保存')}
              </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showInvoicesModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setShowInvoicesModal(false)}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-xl mx-4" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-gray-900">{isEn ? 'Invoices' : '关联发票'}</h3>
                <p className="text-xs text-gray-500 mt-0.5">{displayOrderCode(order)} · {orderInvoices.length} {isEn ? 'linked' : '张已关联'}</p>
              </div>
              <button type="button" onClick={() => setShowInvoicesModal(false)} className="text-gray-400 hover:text-gray-700 text-xl">×</button>
            </div>
            <div className="px-5 py-4 space-y-4 max-h-[65vh] overflow-y-auto">
              {invoicesLoading ? (
                <p className="text-sm text-gray-500">{isEn ? 'Loading invoices…' : '正在加载发票…'}</p>
              ) : orderInvoices.length === 0 ? (
                <p className="text-sm text-gray-500">{isEn ? 'No invoices are linked to this order yet.' : '这张订单暂时没有关联发票。'}</p>
              ) : (
                <div className="divide-y divide-gray-100 border border-gray-200 rounded">
                  {orderInvoices.map(invoice => (
                    <button
                      type="button"
                      key={invoice.id}
                      onClick={() => router.push(`${prefix}/classic/finance/invoices/${invoice.id}`)}
                      className="w-full px-3 py-2.5 text-left hover:bg-purple-50 flex items-center justify-between gap-3"
                    >
                      <span>
                        <span className="block text-sm font-medium text-[#714b67]">{invoice.name}</span>
                        <span className="block text-xs text-gray-500">{invoice.status} · {formatDateOnly(invoice.invoiceDate ?? invoice.createdAt)}</span>
                      </span>
                      <span className="text-sm font-medium text-gray-800">€{Number(invoice.totalIncTax).toFixed(2)}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="border-t border-gray-200 pt-4">
                <div className="text-sm font-medium text-gray-800 mb-2">{isEn ? 'Link an existing invoice' : '关联已有发票'}</div>
                {invoiceCandidates.length === 0 ? (
                  <p className="text-xs text-gray-500">{isEn ? 'No unlinked invoices for this customer.' : '该客户没有可关联的未关联发票。'}</p>
                ) : (
                  <div className="flex items-start gap-2">
                    <SearchableDropdown
                      options={invoiceCandidates.map(invoice => ({
                        value: invoice.id,
                        label: invoice.name,
                        sublabel: `${invoice.status} · €${Number(invoice.totalIncTax).toFixed(2)}`,
                      }))}
                      value={invoiceToLink}
                      onChange={setInvoiceToLink}
                      placeholder={isEn ? 'Choose an invoice…' : '选择发票…'}
                      searchPlaceholder={isEn ? 'Search invoice…' : '搜索发票…'}
                      className="flex-1 min-w-0"
                      maxHeight="max-h-48"
                    />
                    <button
                      type="button"
                      onClick={linkInvoiceToOrder}
                      disabled={!invoiceToLink || linkingInvoice}
                      className="px-3 py-2 text-sm rounded bg-[#714b67] text-white hover:bg-[#5d3d55] disabled:opacity-40 whitespace-nowrap"
                    >
                      {linkingInvoice ? (isEn ? 'Linking…' : '关联中…') : (isEn ? 'Link' : '关联')}
                    </button>
                  </div>
                )}
                <p className="mt-2 text-xs text-gray-500">{isEn ? 'Only invoices for this order’s customer are listed. Linking does not change invoice amounts or status.' : '只显示同一客户的发票；关联操作不会修改发票金额或状态。'}</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {showReturnsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setShowReturnsModal(false)}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-xl mx-4" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-gray-900">{isEn ? 'Returns' : '关联退货单'}</h3>
                <p className="text-xs text-gray-500 mt-0.5">{displayOrderCode(order)} · {orderReturns.length} {isEn ? 'linked' : '条关联记录'}</p>
              </div>
              <button type="button" onClick={() => setShowReturnsModal(false)} className="text-gray-400 hover:text-gray-700 text-xl">×</button>
            </div>
            <div className="px-5 py-4 max-h-[65vh] overflow-y-auto">
              {invoicesLoading ? (
                <p className="text-sm text-gray-500">{isEn ? 'Loading returns…' : '正在加载退货记录…'}</p>
              ) : orderReturns.length === 0 ? (
                <p className="text-sm text-gray-500">{isEn ? 'No returns are linked to this order.' : '这张订单暂时没有关联退货记录。'}</p>
              ) : (
                <div className="divide-y divide-gray-100 border border-gray-200 rounded">
                  {orderReturns.map(item => {
                    const highlight = item.source === 'trip' ? (item.legacyKey ?? item.id) : item.id
                    const source = item.source === 'trip' ? 'trip' : 'order_return'
                    return <button
                      type="button"
                      key={`${item.source}-${item.id}-${item.legacyKey ?? ''}`}
                      onClick={() => router.push(`${prefix}/classic/operator/inventory?tab=returns&highlight=${encodeURIComponent(highlight)}&source=${source}`)}
                      className="w-full px-3 py-2.5 text-left hover:bg-purple-50 flex items-center justify-between gap-3"
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-[#714b67] truncate">{item.actionType === 'exchange' ? (isEn ? 'Exchange' : '换货') : (isEn ? 'Return' : '退货')} · {item.productName} × {item.quantity}</span>
                        <span className="block text-xs text-gray-500">{returnStatusLabel(item.status, isEn)} · {formatDateOnly(item.createdAt)}{item.driverName ? ` · ${item.driverName}` : ''}</span>
                      </span>
                      <span aria-hidden="true" className="text-gray-400">↗</span>
                    </button>
                  })}
                </div>
              )}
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
