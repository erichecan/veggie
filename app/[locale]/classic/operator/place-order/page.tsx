'use client'
/**
 * 销售代客下单页（经典版 — Odoo Sales Quotation 1:1 还原）
 */
import { useState, useEffect, useMemo, useRef } from 'react'
import {
  priceOf, factorOf, UNSET_UOM_LABEL, resolveAddableUom, dupKey,
  computeDuplicateCounts, mergeDuplicateLines as mergeDuplicateLinesCore,
} from '@/lib/sale-uom'
import { useSaleUomOptions } from '@/hooks/use-sale-uom-options'
import { cycleIndex } from '@/lib/cycle-index'
import { DuplicateProductAlert } from '@/components/classic/DuplicateProductAlert'
import { round2 } from '@/lib/decimal-helpers'
import { createPortal } from 'react-dom'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { toast } from 'sonner'
import { apiGet, apiPost, apiPut } from '@/lib/api'
import { getSession, type UserSession } from '@/lib/session'
import { useRefetchOnFocus } from '@/lib/hooks/use-refetch-on-focus'
import { useDraftAutosave } from '@/lib/hooks/use-draft-autosave'
import DraftRestoreBanner from '@/components/shared/DraftRestoreBanner'
import { resolveCustomerPrice } from '@/lib/pricing-engine'
import { rankByRelevance } from '@/lib/search-rank'
import type { Product, Customer, OdooPricelist, CustomerPriceType } from '@/lib/types'
import { formatDateTime, formatDateOnly } from '@/lib/format-date'
import JsBarcode from 'jsbarcode'
import OrderLineEditor from '@/components/classic/OrderLineEditor'
import { lineDescription } from '@/lib/order-line-description'
import { applyGiftToggle, type GiftPriceSnapshot } from '@/lib/order-line-gift'
import { DatePicker } from '@/components/ui/date-picker'
import { SearchableDropdown } from '@/components/shared/searchable-dropdown'
import { userPickerOptions, type PickerUser } from '@/lib/user-picker'

// ─── Constants ───────────────────────────────────────────────────────────────
type ProductForecast = { productId: string; forecast: number; availableQty: number; safetyStockMin: number }

// ─── Local types ──────────────────────────────────────────────────────────────

type QuotationStatus = 'draft' | 'sent' | 'sale' | 'cancel'

type CreditInfo = {
  paymentTerm: string
  creditLimit: number
  outstandingBalance: number
  overdueAmount: number
  canOrder: boolean
  blockReason?: string
  isTermExtended?: boolean
  termExtendedUntil?: string | null
}

type QuotationLine = {
  id: string
  productId: string
  productName: string
  description: string
  note: string
  orderedQty: number
  forecastQty: number | null
  qtyOnHand: number
  uom: string
  uomId?: string
  unitPrice: number
  cost: number
  priceLabel: string       // 'Price' | 'PriceList' | 'Last' | 'Special' | 'Manual'
  priceLabelDetail?: string   // PriceList 命中的价格表名字；Last 命中的最近成交时间(ISO)
  /**
   * 单价被手动改过（20261022 客户反馈：Carrot 手改成 16.5，再加别的商品价格就变回 3）。
   * 改过的行不再被自动重算覆盖——加商品后拉回最近成交价、改数量、切价格表/价格口径都不动它；
   * 切单位按换算系数折算（同编辑页 switchLineUnit）；换客户/换商品才重新询价。
   */
  priceManual?: boolean
  taxRate: number          // %
  /** 赠品标记(20260913)：勾选后单价锁定为 0，不计入销售额/毛利/提成，仍正常扣库存+拣货单 */
  isGift?: boolean
  /** 勾选赠品前的价格快照，取消勾选时用它还原（见 lib/order-line-gift.ts），不提交后端 */
  preGiftPrice?: GiftPriceSnapshot | null
}

type ChatterEntry = {
  type: 'system' | 'message' | 'note' | 'activity'
  text: string
  time: string
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function uid() {
  return Math.random().toString(36).slice(2, 10)
}

function eur(n: number) {
  return `€${n.toFixed(2)}`
}

function nowLocal() {
  const d = new Date()
  // datetime-local format: YYYY-MM-DDTHH:mm
  return d.toISOString().slice(0, 16)
}

// ─── Code128Barcode (real scannable Code128 via JsBarcode) ───────────────────

function Code128Barcode({ value }: { value: string }) {
  const svgRef = useRef<SVGSVGElement>(null)
  useEffect(() => {
    if (!svgRef.current || !value) return
    try {
      JsBarcode(svgRef.current, value, {
        format: 'CODE128',
        width: 1.5,
        height: 32,
        displayValue: false,
        margin: 0,
      })
    } catch {}
  }, [value])
  return <svg ref={svgRef} style={{ width: '100%', maxWidth: 130, display: 'block', margin: '0 auto' }} />
}

// ─── QuotationContent (shared by Preview modal + Print window) ────────────────

type QDocProps = {
  customer: { name: string; address?: string; phone?: string; email?: string; externalNote?: string | null } | null
  lines: { productId: string; productName: string; description: string; note?: string; orderedQty: number; uom: string; unitPrice: number; taxRate: number }[]
  orderDate: string
  salesTeam: string
  quotationNo: string
  untaxed: number
  total: number
  /** 订单级外部备注（客户可见，打印在报价单上） */
  externalNote: string
}

function QuotationContent({ customer, lines, orderDate, salesTeam, quotationNo, untaxed, total, externalNote }: QDocProps) {
  const isEn = useLocale() !== routing.defaultLocale
  const validLines = lines.filter(l => l.productId)
  const printAt = formatDateTime(new Date())
  const deliveryDate = orderDate
    ? formatDateTime(orderDate)
    : printAt

  const cell: React.CSSProperties = { border: '1px solid #ccc', padding: '6px 8px', verticalAlign: 'top' }
  const th: React.CSSProperties = { ...cell, backgroundColor: '#f5f5f5', fontWeight: 600, fontSize: 11 }

  return (
    <div style={{ fontFamily: 'Arial, sans-serif', fontSize: 12, color: '#222', maxWidth: 780, margin: '0 auto', padding: 24 }}>

      {/* ── Header ── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 }}>
        <div style={{ fontSize: 32, fontWeight: 900, color: '#4a7c1f', letterSpacing: -0.5 }}>JohnstoneBros</div>
        <div style={{ textAlign: 'right', fontSize: 11, lineHeight: 1.6 }}>
          <div>141 slaney close</div>
          <div>Dublin11, D11 C3NX</div>
        </div>
      </div>

      {/* ── Info grid ── */}
      <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 16, tableLayout: 'fixed' }}>
        <thead>
          <tr>
            <th style={{ ...th, width: '28%' }}>Customer</th>
            <th style={{ ...th, width: '26%', textAlign: 'center' }}>Invoice NO</th>
            <th style={{ ...th, width: '30%' }}>Delivery</th>
            <th style={{ ...th, width: '16%' }}>Comment</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style={cell}>
              <div style={{ fontWeight: 'bold' }}>{customer?.name ?? '—'}</div>
              {customer?.address && <div style={{ color: '#555', marginTop: 2, fontSize: 11 }}>{customer.address}</div>}
              {/* salesTeam 是业务员(Salesman),不是司机;司机由配送批次(wave)决定。旧 Odoo 用 salesteam 代司机已废弃。 */}
            </td>
            <td style={{ ...cell, textAlign: 'center', verticalAlign: 'middle' }}>
              <div style={{ fontSize: 15, fontWeight: 'bold', letterSpacing: 3 }}>{quotationNo}</div>
              <Code128Barcode value={quotationNo} />
            </td>
            <td style={cell}>
              <div>{deliveryDate}</div>
              <div style={{ marginTop: 4 }}><strong>Salesman:</strong> {salesTeam || 'Admin'}</div>
            </td>
            <td style={cell} />
          </tr>
        </tbody>
      </table>

      {/* ── Lines table ── */}
      <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 8 }}>
        <thead>
          <tr>
            <th style={{ ...th, width: '8%' }}>QTY</th>
            <th style={{ ...th, width: '10%' }}>UNIT</th>
            <th style={th}>DESCRIPTION</th>
            <th style={{ ...th, textAlign: 'right', width: '13%' }}>PRICE</th>
            <th style={{ ...th, textAlign: 'right', width: '8%' }}>VAT</th>
            <th style={{ ...th, textAlign: 'right', width: '13%' }}>INCL VAT</th>
          </tr>
        </thead>
        <tbody>
          {validLines.length === 0
            ? <tr><td colSpan={6} style={{ ...cell, height: 48 }} /></tr>
            : validLines.map((line, i) => {
                const inclVat = line.unitPrice * line.orderedQty * (1 + line.taxRate / 100)
                const desc = line.description && line.description !== line.productName
                  ? `${line.productName} — ${line.description}`
                  : line.productName
                return (
                  <tr key={i}>
                    <td style={cell}>{line.orderedQty}</td>
                    <td style={cell}>{line.uom}</td>
                    <td style={cell}>
                      {desc}
                      {line.note && <div style={{ color: '#b45309', fontStyle: 'italic', fontSize: 11, marginTop: 2 }}>{line.note}</div>}
                    </td>
                    <td style={{ ...cell, textAlign: 'right' }}>€{line.unitPrice.toFixed(2)}</td>
                    <td style={{ ...cell, textAlign: 'right' }}>{line.taxRate > 0 ? `${line.taxRate}%` : ''}</td>
                    <td style={{ ...cell, textAlign: 'right' }}>€{inclVat.toFixed(2)}</td>
                  </tr>
                )
              })
          }
        </tbody>
      </table>

      {/* ── Totals ── */}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 28 }}>
        <table style={{ borderCollapse: 'collapse' }}>
          <tbody>
            <tr>
              <td style={{ ...cell, fontWeight: 'bold', paddingRight: 24 }}>Subtotal</td>
              <td style={{ ...cell, textAlign: 'right', minWidth: 80 }}>€{untaxed.toFixed(2)}</td>
            </tr>
            <tr>
              <td style={{ ...cell, fontWeight: 'bold' }}>Total</td>
              <td style={{ ...cell, textAlign: 'right' }}>€{total.toFixed(2)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {customer?.externalNote && (
        <div style={{ fontSize: 11, color: '#374151', marginBottom: 12, padding: '8px 12px', background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 4, whiteSpace: 'pre-wrap' }}>
          <div style={{ fontWeight: 600, marginBottom: 3 }}>{isEn ? 'Customer Note' : '客户备注 / Customer Note'}</div>
          {customer.externalNote}
        </div>
      )}

      {externalNote && (
        <div style={{ fontSize: 11, color: '#374151', marginBottom: 20, padding: '8px 12px', background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 4, whiteSpace: 'pre-wrap' }}>
          <div style={{ fontWeight: 600, marginBottom: 3 }}>{isEn ? 'Order Note' : '备注 / Order Note'}</div>
          {externalNote}
        </div>
      )}

      {/* ── Footer ── */}
      <div style={{ borderTop: '1px solid #bbb', paddingTop: 8, fontSize: 10, color: '#666', marginTop: 40 }}>
        <div style={{ textAlign: 'center' }}>
          Tel: (01) 830 8065 / 018308068 / 0879318299 &nbsp;·&nbsp; Mail: info@johnstonebros.ie | johnstoneveg@gmail.com
        </div>
        <div style={{ textAlign: 'center', marginTop: 2 }}>
          Web: https://m.johnstonebros.ie/ &nbsp;&nbsp; VAT: IE9739451J
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, color: '#888' }}>
          <span>Page: 1 / 1</span>
          <span>Print at: {printAt}</span>
        </div>
      </div>
    </div>
  )
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function ClassicPlaceOrderPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const isEn = locale !== routing.defaultLocale

  const [session, setSession] = useState<UserSession | null>(null)
  useEffect(() => { setSession(getSession()) }, [])

  // 新建页没有 id，草稿要靠一个稳定 key 跨刷新认出"是不是同一次没填完的单"——
  // 第一次渲染生成一个，写进 URL 查询串；刷新页面时从 URL 读回同一个 key，
  // 否则每次刷新都生成新 key，草稿等于白存。
  const [draftId] = useState(() => searchParams.get('draftId') || `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  useEffect(() => {
    if (searchParams.get('draftId') === draftId) return
    const next = new URLSearchParams(searchParams.toString())
    next.set('draftId', draftId)
    router.replace(`?${next.toString()}`, { scroll: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Raw data ──────────────────────────────────────────────────────────────
  const [customers, setCustomers] = useState<Customer[]>([])
  const [products,  setProducts]  = useState<Product[]>([])
  const [pricelists, setPricelists] = useState<OdooPricelist[]>([])
  const [loading, setLoading] = useState(true)
  // 完整客户对象（含 specialPrices），在选中客户后懒加载
  const [selectedCustomerFull, setSelectedCustomerFull] = useState<Customer | null>(null)

  // 多规格销售：saleUomOptions 按 productId 懒加载该商品配置的可售单位（含换算系数）。
  // ⛔ 这里**不再**缓存全局 Uom.factor —— 换算系数是商品的属性不是单位的属性
  //    （同名 CASE 在不同商品里箱规不同），留着那份缓存只会让人误用。
  const { saleUomOptions, ensureSaleUomOptions } = useSaleUomOptions(isEn)

  // ── Quotation header ──────────────────────────────────────────────────────
  const [status, setStatus]           = useState<QuotationStatus>('draft')
  const [customerId, setCustomerId]   = useState('')
  const [orderDate, setOrderDate]     = useState(nowLocal)
  const [deliveryDate, setDeliveryDate] = useState(() => nowLocal().slice(0, 10))
  const [salesTeam, setSalesTeam]     = useState('')
  const [salesUsers, setSalesUsers]   = useState<PickerUser[]>([])
  const [pricelistId, setPricelistId] = useState('')
  const [paymentTerms, setPaymentTerms] = useState('')
  const [priceType, setPriceType]     = useState<CustomerPriceType>('multi')
  const [internalNotes, setInternalNotes]     = useState('')
  const [externalNote, setExternalNote]       = useState('')
  const [noteTab, setNoteTab]                 = useState<'internal' | 'external'>('internal')

  // ── Order lines ───────────────────────────────────────────────────────────
  const [lines, setLines] = useState<QuotationLine[]>([])
  const [stockForecasts, setStockForecasts] = useState<Record<string, ProductForecast>>({})

  // ── 复制历史订单 ──────────────────────────────────────────────────────────
  type HistoryLine = { productId: string; productName: string; orderedQty: number | string; note?: string | null }
  type HistoryOrder = { id: string; code?: string | null; createdAt: string; totalAmount: number | string; lines?: HistoryLine[]; items?: HistoryLine[] }
  const [showHistory, setShowHistory] = useState(false)
  const [historyOrders, setHistoryOrders] = useState<HistoryOrder[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  // 重复商品检测：同一 productId **且同一可售单位** 在订单行中出现多次才算重复
  // （判重/合并逻辑收口在 lib/sale-uom.ts，三个订单页共用，见 20260904 改动说明）——
  // 同商品配两个不同单位是合法的两行，不该误报
  const duplicateCounts = useMemo(() => computeDuplicateCounts(lines), [lines])

  // ── Last-price cache ──────────────────────────────────────────────────────
  // key = productId, value = 最近一次成交单价（€）
  // 仅本客户当前会话有效，切客户时清空。Object 中没有的 productId 表示"无历史"。
  const [lastPrices, setLastPrices] = useState<Record<string, number>>({})
  // key = productId, value = 该最近成交价发生的时间（ISO），仅供 hover 展示，不参与算价
  const [lastPriceDates, setLastPriceDates] = useState<Record<string, string>>({})

  // ── Customer dropdown ─────────────────────────────────────────────────────
  const [custSearch, setCustSearch]       = useState('')
  const [custOpen,   setCustOpen]         = useState(false)
  const [custHighlight, setCustHighlight] = useState(0)
  const custRef     = useRef<HTMLDivElement>(null)
  const custListRef = useRef<HTMLDivElement>(null)

  // ── Pricelist dropdown ────────────────────────────────────────────────────
  const [plSearch, setPlSearch]       = useState('')
  const [plOpen,   setPlOpen]         = useState(false)
  const [plHighlight, setPlHighlight] = useState(0)
  const plRef     = useRef<HTMLDivElement>(null)
  const plListRef = useRef<HTMLDivElement>(null)

  // ── 行内选商品 ────────────────────────────────────────────────────────────
  // 交互整体收口在 OrderLineEditor/useInlineProductPicker 里，本页只留一个
  // 「让某行进入搜索态」的把手 —— 新增空行后要靠它把焦点送进去。
  const activatePickerRef = useRef<(lineId: string) => void>(() => {})
  // ── Odoo-style Tab navigation ─────────────────────────────────────────────
  const orderDateRef = useRef<HTMLInputElement>(null)
  const salesRef     = useRef<HTMLDivElement>(null)
  const paymentTermsRef = useRef<HTMLInputElement>(null)
  const priceTypeRef = useRef<HTMLSelectElement>(null)

  // ── Credit control ────────────────────────────────────────────────────────
  const [userRole,   setUserRole]   = useState<string>('')
  const [creditInfo, setCreditInfo] = useState<CreditInfo | null>(null)

  // ── UI state ──────────────────────────────────────────────────────────────
  const [qtyRawMap, setQtyRawMap]     = useState<Record<string, string>>({})
  const [activeTab, setActiveTab]     = useState<'lines' | 'optional' | 'auto' | 'other'>('lines')
  const [logs, setLogs]               = useState<ChatterEntry[]>([
    { type: 'system', text: 'Creating a new record...', time: formatDateTime(new Date()) },
  ])
  const [submitting, setSubmitting]   = useState(false)
  const [serverOrderId, setServerOrderId] = useState<string | null>(null)
  const [draftSaving, setDraftSaving] = useState(false)
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null)

  // ── Preview / Print / Email ───────────────────────────────────────────────
  const [showPreview,     setShowPreview]     = useState(false)
  const [showEmailDialog, setShowEmailDialog] = useState(false)
  const [emailTo,         setEmailTo]         = useState('')
  const [emailSubject,    setEmailSubject]    = useState('')
  const [emailBody,       setEmailBody]       = useState('')
  const [emailSending,    setEmailSending]    = useState(false)

  // Draft quotation number (generated once; real number comes from backend after save)
  const quotationNo = useMemo(() => {
    const now = new Date()
    const p = (n: number, d = 2) => String(n).padStart(d, '0')
    return `D${p(now.getDate())}${p(now.getMonth() + 1)}${String(now.getFullYear()).slice(2)}${p(now.getHours())}${p(now.getMinutes())}`
  }, [])

  // ── Derived ───────────────────────────────────────────────────────────────
  const customer = useMemo(
    () => customers.find(c => c.id === customerId) ?? null,
    [customers, customerId],
  )

  // 销售可在本页临时覆盖客户档案上的 priceType（不写回客户表）。
  // 优先使用懒加载的完整客户对象（含 specialPrices），确保定价引擎拿到特殊价格。
  const effectiveCustomer = useMemo(() => {
    const base = selectedCustomerFull?.id === customerId ? selectedCustomerFull : customer
    // 本单选定的价格表优先于客户档案的价格表优先级链（操作员可临时切换价格体系）
    return base
      ? { ...base, priceType, pricelists: pricelistId ? [{ pricelistId, sequence: 1 }] : base.pricelists }
      : null
  }, [customer, selectedCustomerFull, customerId, priceType, pricelistId])

  // 客户级外部备注：仅完整客户对象携带该字段（slim 列表不含），选中客户后读出
  const customerExternalNote = (selectedCustomerFull?.id === customerId ? selectedCustomerFull?.externalNote : null) ?? ''

  const filteredCustomers = useMemo(
    () => rankByRelevance(customers, custSearch, c => c.name),
    [customers, custSearch],
  )

  const filteredPricelists = useMemo(() => {
    const active = pricelists.filter(p => p.active !== false && p.selectable !== false)
    return rankByRelevance(active, plSearch, p => p.name)
  }, [pricelists, plSearch])

  // pricelistId 只表示本单手动覆盖的单张价格表；空值表示沿用客户档案里的优先级链。
  // 显示时把客户配置的价格表名称映射出来，避免把“沿用客户价格表”误读成客户没有配置。
  const customerPricelistNames = useMemo(() => {
    const links = [...(customer?.pricelists ?? [])].sort((a, b) => a.sequence - b.sequence)
    return links.map(link => pricelists.find(p => p.id === link.pricelistId)?.name ?? link.pricelistId)
  }, [customer, pricelists])
  const pricelistDisplayName = pricelistId
    ? (pricelists.find(p => p.id === pricelistId)?.name ?? pricelistId)
    : customerPricelistNames.length > 0
      ? customerPricelistNames.join(' → ')
      : (isEn ? 'Customer pricelists (priority order)' : '沿用客户价格表（按优先级）')

  // ── Click-outside handler (all dropdowns) ─────────────────────────────────
  useEffect(() => {
    function onMouse(e: MouseEvent) {
      if (custRef.current && !custRef.current.contains(e.target as Node)) {
        setCustOpen(false)
      }
      if (plRef.current && !plRef.current.contains(e.target as Node)) {
        setPlOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouse)
    return () => document.removeEventListener('mousedown', onMouse)
  }, [])

  // ── Load user role for credit-control bypass check ────────────────────────
  useEffect(() => {
    const s = getSession()
    setUserRole(s?.role ?? '')
  }, [])

  // ── Keyboard highlight — reset on search change ────────────────────────────
  useEffect(() => { setCustHighlight(0) }, [custSearch])
  useEffect(() => { setPlHighlight(0) }, [plSearch])

  // ── Keyboard highlight — scroll into view ─────────────────────────────────
  useEffect(() => {
    if (!custOpen) return
    const el = custListRef.current?.querySelector(`[data-idx="${custHighlight}"]`) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest' })
  }, [custHighlight, custOpen])

  useEffect(() => {
    if (!plOpen) return
    const el = plListRef.current?.querySelector(`[data-idx="${plHighlight}"]`) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest' })
  }, [plHighlight, plOpen])

  // ── Load data ─────────────────────────────────────────────────────────────
  useEffect(() => {
    Promise.all([
      // slim=1: 跳过 specialPrices JOIN，客户选定后再懒加载完整对象
      apiGet<Customer[]>('/api/customers?slim=1').catch(() => []),
      // status=ACTIVE: 服务端过滤，不传输已归档商品；slim=1: 只回选品框真正用到的字段
      apiGet<Product[]>('/api/products?status=ACTIVE&sellable=1&slim=1').catch(() => []),
      apiGet<OdooPricelist[]>('/api/pricelists').catch(() => []),
      // role=SALES: 服务端过滤，只拉销售人员
      apiGet<(PickerUser & { role: string; roles?: string[] })[]>('/api/users?role=OPERATOR,SALES,EXTERNAL_SALES').catch(() => []),
    ])
      .then(([cs, ps, pls, us]) => {
        setCustomers(cs.filter(c => c.isActive !== false))
        setProducts(ps)
        setPricelists(pls)
        setSalesUsers(us)
      })
      .catch(() => toast.error(isEn ? 'Failed to load data' : '加载数据失败'))
      .finally(() => setLoading(false))
  }, [])

  function fetchLatestProducts() {
    return apiGet<Product[]>('/api/products?status=ACTIVE&sellable=1&slim=1')
      .then(setProducts)
      .catch(() => {})
  }

  function fetchLatestPricelists() {
    return apiGet<OdooPricelist[]>('/api/pricelists').then(setPricelists).catch(() => {})
  }

  // 商品/价格表管理侧在别的 tab 改了数据后，希望回到这个已经打开的页面时能看到最新数据，
  // 但又不想引入 SWR/React Query —— 用「重新聚焦/切回本 tab 时刷新，节流 30s」这个轻量方案
  // （共享 hook，见 lib/hooks/use-refetch-on-focus.ts，原三个订单页各自一份重复代码收口于此）。
  useRefetchOnFocus([fetchLatestProducts, fetchLatestPricelists])

  // 新建页防抖存草稿：切去别的 tab 改引用数据被上面的 hook 自动刷新回来时，不至于把
  // 正在填的新单内容冲掉；提交成功/主动放弃后清掉，不是永久草稿。
  type PlaceOrderDraft = {
    lines: QuotationLine[]; customerId: string; orderDate: string; deliveryDate: string; salesTeam: string
    pricelistId: string; paymentTerms: string; priceType: CustomerPriceType
    internalNotes: string; externalNote: string; serverOrderId?: string
  }
  const draft = useDraftAutosave<PlaceOrderDraft>({
    userId: session?.userId,
    entity: 'place-order',
    recordKey: draftId,
    data: { lines, customerId, orderDate, deliveryDate, salesTeam, pricelistId, paymentTerms, priceType, internalNotes, externalNote, serverOrderId: serverOrderId ?? undefined },
  })
  function restoreDraft() {
    const d = draft.restore()
    if (!d) return
    setLines(d.lines)
    setCustomerId(d.customerId)
    setOrderDate(d.orderDate || nowLocal())
    setDeliveryDate(d.deliveryDate)
    setSalesTeam(d.salesTeam)
    setPricelistId(d.pricelistId)
    setPaymentTerms(d.paymentTerms)
    setPriceType(d.priceType)
    setInternalNotes(d.internalNotes)
    setExternalNote(d.externalNote)
    setServerOrderId(d.serverOrderId ?? null)
  }

  // ── Keyboard navigation handlers ──────────────────────────────────────────
  function handleCustKey(e: React.KeyboardEvent) {
    if (e.key === 'Tab') {
      e.preventDefault()
      setCustOpen(false)
      orderDateRef.current?.focus()
      return
    }
    if (!custOpen) {
      if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); setCustOpen(true) }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCustHighlight(i => cycleIndex(i, 1, filteredCustomers.length))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCustHighlight(i => cycleIndex(i, -1, filteredCustomers.length))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (filteredCustomers[custHighlight]) selectCustomer(filteredCustomers[custHighlight])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setCustOpen(false)
    }
  }

  function handlePlKey(e: React.KeyboardEvent) {
    // +1 for the "— 无 —" clear option at index 0
    const total = filteredPricelists.length + 1
    if (!plOpen) {
      if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); setPlOpen(true) }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setPlHighlight(i => cycleIndex(i, 1, total))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setPlHighlight(i => cycleIndex(i, -1, total))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (plHighlight === 0) {
        setPricelistId(''); setPlOpen(false)
      } else {
        const pl = filteredPricelists[plHighlight - 1]
        if (pl) { setPricelistId(pl.id); setPlOpen(false); setPlSearch('') }
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setPlOpen(false)
    }
  }

  // 订单行字段内的键盘流：回车 → 进入下一个商品（开新行）；在最后一个字段(税率) Tab → 同样进下一个商品
  function handleFieldKey(e: React.KeyboardEvent, opts?: { last?: boolean }) {
    if (e.key === 'Enter') {
      e.preventDefault()
      ;(e.currentTarget as HTMLElement).blur()
      addLine()
    } else if (e.key === 'Tab' && opts?.last && !e.shiftKey) {
      e.preventDefault()
      addLine()
    }
  }

  // ── Select customer ───────────────────────────────────────────────────────
  // 切客户只换客户本身 + 联动定价字段，已录入的订单行保留 —— 下面的价格重算
  // useEffect 会在 effectiveCustomer 变化后按新客户的价格体系重算这些行的单价。
  function selectCustomer(c: Customer) {
    setCustomerId(c.id)
    setSelectedCustomerFull(null)  // 先清除旧客户的完整对象
    setCustOpen(false)
    setCustSearch('')
    setPricelistId('') // 默认沿用客户整条价格表链，不把第一张误当成本单覆盖
    if (c.paymentTerm) setPaymentTerms(c.paymentTerm)
    if (c.priceType)   setPriceType(c.priceType)
    // 业务员默认带入客户绑定的业务员(可手动改);下单时写入 Order.salesUserId
    if (c.salesUserId) setSalesTeam(c.salesUserId)
    // 切客户必须清空 lastPrice 缓存，否则会把旧客户的成交价用到新客户身上
    setLastPrices({})
    // 换客户 = 换价格体系，手改过的价也按新客户重新询价（那个价是跟上一个客户谈的；同编辑页 selectCustomer）
    setLines(prev => prev.some(l => l.priceManual) ? prev.map(l => (l.priceManual ? { ...l, priceManual: false } : l)) : prev)
    setCreditInfo(null)
    // 异步拉取含 specialPrices 的完整客户对象，供定价引擎使用
    apiGet<Customer>(`/api/customers/${c.id}`)
      .then(full => setSelectedCustomerFull(full))
      .catch(() => {/* 静默失败 — 引擎会回退到标准价 */})
    // 异步拉取信用信息
    apiGet<CreditInfo>(`/api/customers/${c.id}/credit`)
      .then(info => setCreditInfo(info))
      .catch(() => setCreditInfo(null))
  }

  // ── Last-price fetcher ────────────────────────────────────────────────────
  // 批量拉指定 productIds 的最近成交价，结果合并进缓存。
  // 返回最新合并后的 map，方便调用方拿到结果立刻使用（不必等 setState 提交）。
  async function fetchLastPrices(productIds: string[]): Promise<Record<string, number>> {
    if (!customerId || productIds.length === 0) return lastPrices
    // 过滤掉已缓存的，避免重复请求
    const unknown = productIds.filter(pid => !(pid in lastPrices))
    if (unknown.length === 0) return lastPrices
    try {
      const qs = encodeURIComponent(unknown.join(','))
      const res = await apiGet<{ prices: Record<string, number>; dates?: Record<string, string>; missing: string[] }>(
        `/api/customers/${customerId}/last-prices?productIds=${qs}`,
      )
      // missing 也写入缓存（占位为 0），避免反复请求"无历史"的商品
      const merged = { ...lastPrices }
      const mergedDates = { ...lastPriceDates }
      for (const pid of unknown) {
        if (res.prices[pid] != null) merged[pid] = res.prices[pid]
        else merged[pid] = 0  // 0 = 已查过、无历史
        if (res.dates?.[pid]) mergedDates[pid] = res.dates[pid]
      }
      setLastPrices(merged)
      setLastPriceDates(mergedDates)
      return merged
    } catch {
      // 静默失败 — 引擎会回退到 listPrice
      return lastPrices
    }
  }

  // 从缓存里取一个有效的 lastPrice 传给引擎（0 / 缺省都视为"无历史"）
  function getLastPrice(productId: string, cache: Record<string, number> = lastPrices): number | undefined {
    const v = cache[productId]
    return v != null && v > 0 ? v : undefined
  }

  // 统一算价：基准单位价按定价引擎算好后，非默认单位按换算系数放大/缩小
  // (除非该单位设了 priceOverride)。价格阶梯("满 N 件")按原始 orderedQty 计数，不做单位换算——
  // 这里的 qty 参数就是原样传给定价引擎的 orderedQty，与旧行为一致。
  //
  // lastPriceMatchedUom：cache（lastPrices）只覆盖商品**基准单位**的历史成交价（见
  // /api/customers/[id]/last-prices 的口径注释）。lineUomId 不是基准单位、调用方又没有显式
  // 传入这个单位自己查到的历史价（lastPriceMatchedUom=true，比如 switchLineUnit 按目标单位
  // 单独查到后把结果塞进 cache 覆盖）时，缓存里那个值就管不到它——每个可售单位的定价（含
  // 成本）在"商品详情"里各自独立配置好了，只认它自己的历史成交价，不借用别的单位（哪怕是
  // 基准单位）的历史成交价折算，查不到就是 Default（20260904 客户澄清：拿基准单位的历史价
  // 顶替非基准单位，跟切单位时算出一个跟真实历史价对不上的数字是同一类错误）。
  function computeLinePrice(
    p: Product, qty: number, lineUomId: string | undefined, cache: Record<string, number> = lastPrices,
    lastPriceMatchedUom?: boolean,
  ): { unitPrice: number; priceLabel: string; priceLabelDetail?: string } {
    const matchedUom = lastPriceMatchedUom ?? (lineUomId != null && lineUomId === p.uomId)
    const lastPrice = matchedUom ? getLastPrice(p.id, cache) : undefined
    const res = effectiveCustomer ? resolveCustomerPrice(p, effectiveCustomer, pricelists, qty, lastPrice, lineUomId, matchedUom) : null
    const basePrice = res?.price ?? (p.listPrice ?? p.price ?? 0)
    const priceLabel = res
      ? (res.sourceType === 'special' ? 'Special' : res.sourceType === 'pricelist' ? 'PriceList' : res.sourceType === 'last' ? 'Last' : 'Price')
      : 'Price'
    const priceLabelDetail = res?.sourceType === 'pricelist'
      ? res.pricelistName
      : res?.sourceType === 'last'
        ? lastPriceDates[p.id]
        : undefined
    // 命中了单位限定价格表规则（决策#6）：res.price 已经是这个单位的最终价，
    // 不能再乘 ProductSaleUom.factor 二次换算，否则界面填的数字和实际生效的对不上。
    if (res?.matchedUomId) {
      return { unitPrice: res.price, priceLabel, priceLabelDetail }
    }
    // 单价 = 基础单价 × 本行单位的换算系数（有独立售价则用独立售价）。
    // 系数取自 ProductSaleUom（这个商品自己的箱规），换算口径与库存扣减
    // (lib/inventory.ts:toStockQty) 共用 lib/sale-uom.ts，不会两边算得不一样。
    const rows = (saleUomOptions[p.id] ?? []).map(o => ({
      uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride,
      priceMode: o.priceMode, priceDiscountPct: o.priceDiscountPct, priceSurcharge: o.priceSurcharge,
    }))
    return { unitPrice: priceOf(rows, lineUomId, basePrice), priceLabel, priceLabelDetail }
  }

  // 切换某行的下单单位：目标单位若不是该商品的基准单位，lastPrices 缓存（只覆盖基准单位的历史价，
  // 见 /api/customers/[id]/last-prices 的口径注释）就管不到它了，先按新单位单独查一次最近成交价——
  // 拿基准单位的历史价按换算系数折算成别的单位，跟"这个单位实际卖过多少钱"毫无关系（20260904
  // 客户反馈：同一商品不同单位历史价天差地别，折算会算出一个跟真实历史价对不上的数字）。
  // 查不到该单位历史价（或客户 priceType='default'，从不查历史价）时才退回换算系数这套旧逻辑。
  async function switchLineUnit(lineId: string, uomId: string) {
    const line = lines.find(l => l.id === lineId)
    if (!line || !line.productId) return
    const p = products.find(pp => pp.id === line.productId)
    if (!p) return
    const uomName = uomId === p.uomId
      ? (p.uomName ?? UNSET_UOM_LABEL)
      : (saleUomOptions[p.id] ?? []).find(o => o.uomId === uomId)?.uomName ?? line.uom

    let cache = lastPrices
    let matchedUom = uomId === p.uomId // 基准单位：缓存本来就是这个口径，天然匹配
    if (!matchedUom && customerId && priceType !== 'default') {
      try {
        const res = await apiGet<{ price: number | null; createdAt?: string }>(
          `/api/orders/last-price?customerId=${customerId}&productId=${p.id}&uomId=${uomId}`,
        )
        if (res.price != null && res.price > 0) {
          cache = { ...lastPrices, [p.id]: res.price }
          matchedUom = true
        }
      } catch { /* 查询失败不阻塞切单位，回退到换算系数 */ }
    }
    // 查询期间这一行被删了/换成别的商品了 —— 换算出来的价已经对不上，不应用
    const stillThere = lines.find(l => l.id === lineId)
    if (!stillThere || stillThere.productId !== p.id) return

    const computed = computeLinePrice(p, stillThere.orderedQty, uomId, cache, matchedUom)
    // Cost 要跟着单位换算，不然切到非默认单位后 Cost 列还是整箱成本、
    // Unit Price 已经是按公斤算的，两者分母对不上，看起来像"卖亏了"（客户 20260827 反馈）。
    const opts = saleUomOptions[p.id] ?? []
    const rows = opts.map(o => ({ uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride ?? null }))
    const cost = round2((p.standardPrice ?? 0) * factorOf(rows, uomId))
    // 手改过的价：保留改价意图，按「旧单价 ÷ 旧系数 × 新系数」折算，不套定价引擎（同编辑页）
    const oldFactor = factorOf(rows, stillThere.uomId ?? p.uomId ?? uomId) || 1
    const { unitPrice, priceLabel, priceLabelDetail } = stillThere.priceManual
      ? { unitPrice: round2(stillThere.unitPrice / oldFactor * factorOf(rows, uomId)), priceLabel: stillThere.priceLabel, priceLabelDetail: stillThere.priceLabelDetail }
      : computed
    // 产品规格(20260905)跟着单位走：只在这一行的描述还是"派生值"(没被手动改过)时才刷新，
    // 否则用户手打的规格描述会被切单位悄悄覆盖(同一套"只覆盖未手改内容"的约定，见 quotations/orders 编辑页同名注释)。
    const oldUnitSpec = opts.find(o => o.uomId === stillThere.uomId)?.spec ?? null
    const newUnitSpec = opts.find(o => o.uomId === uomId)?.spec ?? null
    const isDerivedDescription = stillThere.description === lineDescription(p, oldUnitSpec)
    patchLine(lineId, {
      uomId, uom: uomName, unitPrice, priceLabel, priceLabelDetail, cost,
      // 换单位后，勾选赠品时存的那份快照就过期了：清掉它，取消勾选时改走 repriceGiftLine
      // 按当下口径重新询价（见 lib/order-line-gift.ts）
      preGiftPrice: null,
      ...(isDerivedDescription ? { description: lineDescription(p, newUnitSpec) } : {}),
    })
  }

  // ── Select product for a line ─────────────────────────────────────────────
  // 异步：先等可售单位拉回来才知道基础单位是否 active(20260901)，再异步拉一次该
  // 商品的 lastPrice，拉到后再 patch 行价。
  async function selectProduct(lineId: string, p: Product) {
    const saleUomOpts = await ensureSaleUomOptions(p.id)
    const target = resolveAddableUom(p as { id: string; uomId?: string | null; uomName?: string | null }, saleUomOpts)
    if (target.blocked) {
      toast.error(isEn ? `"${p.name}" has no sellable unit configured — check product settings` : `「${p.name}」没有可下单的单位，请先去商品设置里配置`)
      return
    }
    const computeLine = (cache: Record<string, number>) => computeLinePrice(p, 1, target.uomId, cache)

    const { unitPrice, priceLabel, priceLabelDetail } = computeLine(lastPrices)

    // Warn on immediate availability from the shared forecast endpoint; selecting is still allowed.
    const stockRows = await apiGet<ProductForecast[]>(`/api/products/forecast?ids=${p.id}`).catch(() => [])
    const stock = stockRows.find(row => row.productId === p.id)
    if (stock) setStockForecasts(prev => ({ ...prev, [p.id]: stock }))
    if (stock && stock.availableQty <= 0) {
      toast.warning(isEn ? '⚠ This product is out of stock. Added to order — please arrange stock.' : `⚠ 该产品库存不足，已添加至订单，请注意备货`, { duration: 5000 })
    }

    const targetUomId = target.uomId
    const rows = saleUomOpts.map(o => ({ uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride }))
    const uomFactor = targetUomId ? factorOf(rows, targetUomId) : 1
    const unitSpec = saleUomOpts.find(o => o.uomId === targetUomId)?.spec ?? null
    setLines(prev => {
      // 20260904 改回"总是新插一行"，不再按 productId+uomId 撞上就静默数量+1
      // （原逻辑是为修客户 20260826 反馈的"选两次同一商品出两行"而加的）。
      // 问题：resolveAddableUom 在加行这一步只会返回商品固定的默认单位，
      // 同一商品第三次、第四次加行只要还落在这个默认单位上就必然撞上已有行——
      // 用户其实是想加"另一个单位的新行"（已有 CASE 行，这次想加 500G/1KG），
      // 却被当成重复商品直接吞进已有行、数量莫名其妙+1（20260904 客户反馈：
      // Fresh Red Chilli / Broccoli 加第三次都被合并成 CASE 行 +1，新单位那行凭空消失）。
      // 真正的"防误加两次同商品"已有独立机制兜底：dupKey/duplicateCounts 驱动的
      // 紫色提醒条 +「合并重复项」按钮（mergeDuplicates），检测到重复后交给用户
      // 自己决定要不要合并，不该在加行这一步替用户悄悄做主。
      return prev.map(l =>
        l.id !== lineId
          ? l
          : {
              ...l,
              productId:   p.id,
              productName: p.name,
              description: lineDescription(p, unitSpec),
              orderedQty:  1,
              qtyOnHand:   p.qtyOnHand ?? 0,
              forecastQty: null,
              uom:         target.uomName,
              uomId:       targetUomId,
              unitPrice,
              // 落到非基础单位(基础单位被关掉时的兜底)要按换算系数放大成本，
              // 否则 Cost 列还是按基础单位算的，跟已按新单位算好的 unitPrice 对不上。
              cost:        Math.round((p.standardPrice ?? 0) * uomFactor * 100) / 100,
              priceLabel,
              priceLabelDetail,
              priceManual: false,
              taxRate:     (p.customerTaxRate ?? 0) * 100,
            },
      )
    })
    // 后台拉 lastPrice，回来后如有变化再 patch 一次
    if (effectiveCustomer && !(p.id in lastPrices)) {
      void fetchLastPrices([p.id]).then(merged => {
        const recomputed = computeLine(merged)
        if (recomputed.unitPrice !== unitPrice || recomputed.priceLabel !== priceLabel) {
          // 拉价期间用户已经手改了这一行（或这一行已换成别的商品），就别再覆盖
          setLines(prev => prev.map(l => (l.id === lineId && l.productId === p.id && !l.priceManual ? { ...l, ...recomputed } : l)))
        }
      })
    }
  }

  // ── 复制历史订单 ──────────────────────────────────────────────────────────
  async function openHistory() {
    if (!customerId) { toast.warning(isEn ? 'Please select a customer first, then copy history order' : '请先选择客户，再复制历史订单'); setCustOpen(true); return }
    setShowHistory(true)
    setHistoryLoading(true)
    try {
      const data = await apiGet<HistoryOrder[] | { data: HistoryOrder[] }>(
        `/api/orders?restaurantId=${customerId}&include_lines=true&pageSize=5`,
      )
      const arr = Array.isArray(data) ? data : (data.data ?? [])
      setHistoryOrders(arr.slice(0, 5))
    } catch {
      toast.error(isEn ? 'Failed to load history orders' : '加载历史订单失败')
    } finally {
      setHistoryLoading(false)
    }
  }

  // 用当前价格表/lastPrice 为历史行的商品重算价格，构造一条订单行
  function buildHistoryLine(
    p: Product, qty: number, note: string, cache: Record<string, number>, target: { uomId?: string; uomName: string }, uomFactor: number, unitSpec: string | null,
  ): QuotationLine {
    const { unitPrice, priceLabel, priceLabelDetail } = computeLinePrice(p, qty, target.uomId, cache)
    return {
      id: uid(), productId: p.id, productName: p.name,
      description: lineDescription(p, unitSpec), note,
      orderedQty: qty, forecastQty: null, qtyOnHand: p.qtyOnHand ?? 0,
      uom: target.uomName,
      uomId: target.uomId,
      unitPrice, cost: Math.round((p.standardPrice ?? 0) * uomFactor * 100) / 100, priceLabel, priceLabelDetail,
      taxRate: (p.customerTaxRate ?? 0) * 100,
    }
  }

  async function importHistoryOrder(order: HistoryOrder) {
    const histLines = order.lines ?? order.items ?? []
    const newLines: QuotationLine[] = []
    const missing: string[] = []
    for (const hl of histLines) {
      const p = products.find(pp => pp.id === hl.productId)
      if (!p) { missing.push(hl.productName); continue }
      const rawQty = Number(hl.orderedQty) || 1
      // 历史脏数据（如 0.001 占位值）规整为 1，避免把不合理小数带入新订单
      const qty = rawQty > 0 && rawQty < 0.01 ? 1 : rawQty
      const saleUomOpts = await ensureSaleUomOptions(p.id)
      // 历史订单当时用的单位现在可能已被停用(基础单位被关掉)——同样要落到
      // 第一个仍 active 的单位，没有就跳过这条(计进 missing)，不能带禁用单位入单。
      const target = resolveAddableUom(p as { id: string; uomId?: string | null; uomName?: string | null }, saleUomOpts)
      if (target.blocked) { missing.push(hl.productName); continue }
      const rows = saleUomOpts.map(o => ({ uomId: o.uomId, isDefault: !!o.isDefault, factor: o.factor, priceOverride: o.priceOverride }))
      const uomFactor = target.uomId ? factorOf(rows, target.uomId) : 1
      const unitSpec = saleUomOpts.find(o => o.uomId === target.uomId)?.spec ?? null
      newLines.push(buildHistoryLine(p, qty, hl.note ?? '', lastPrices, target, uomFactor, unitSpec))
    }
    if (newLines.length === 0) { toast.error(isEn ? 'All products in this order are discontinued, cannot import' : '该订单商品均已下架，无法导入'); return }
    setLines(prev => [...prev, ...newLines])
    setShowHistory(false)
    // 异步拉 lastPrice 后重算价格（与手动选品体验一致）
    const ids = newLines.map(l => l.productId).filter(id => !(id in lastPrices))
    if (effectiveCustomer && ids.length > 0) {
      void fetchLastPrices(ids).then(merged => {
        setLines(prev => prev.map(l => {
          if (!ids.includes(l.productId) || l.priceManual) return l
          const p = products.find(pp => pp.id === l.productId)
          if (!p || !effectiveCustomer) return l
          const { unitPrice, priceLabel, priceLabelDetail } = computeLinePrice(p, l.orderedQty, l.uomId, merged)
          return { ...l, unitPrice, priceLabel, priceLabelDetail }
        }))
      })
    }
    toast.success(
      isEn
        ? `Imported ${newLines.length} products` + (missing.length ? `, ${missing.length} discontinued products skipped` : '')
        : `已导入 ${newLines.length} 个商品` + (missing.length ? `，${missing.length} 个已下架已跳过` : ''),
    )
    if (missing.length) toast.warning(isEn ? `Skipped discontinued products: ${missing.join(', ')}` : `跳过下架商品：${missing.join('、')}`)
  }

  // 合并重复商品：同一 productId 且同一可售单位的行合并为一行，数量相加，保留第一行的价格等
  // （核心逻辑收口在 lib/sale-uom.ts mergeDuplicateLines，三个订单页共用，见 20260904 改动说明）
  function mergeDuplicates() {
    setLines(prev => mergeDuplicateLinesCore(prev))
    toast.success(isEn ? 'Duplicate products merged' : '已合并重复商品')
  }

  // ── Line CRUD ─────────────────────────────────────────────────────────────
  function addLine(opts?: { force?: boolean; keepLineId?: string }) {
    if (!customerId) {
      toast.warning(isEn ? 'Please select a customer first, then add products' : '请先选择客户，再添加商品')
      setCustOpen(true)
      return
    }
    // 守卫：末行还没选商品时不再新增空行，直接聚焦到该空行的商品搜索
    // （force 仅用于「选中商品后连续录入」场景，此时该行商品已确定要新增下一行）
    if (!opts?.force) {
      const last = lines[lines.length - 1]
      if (last && !last.productId) {
        activatePickerRef.current(last.id)
        return
      }
    }
    const newId = uid()
    setLines(prev => [
      // 留在中间的空行（点开选品又没选、误触回车开出来的）跟着这次新增一起清掉 ——
      // 新行总是追加在末尾，遗留的空行就被夹在中间越积越多（客户 20260918 截图里两处）。
      // 没选商品的行提交时本来就会被过滤，留着只是噪音；任何时刻只保留正在录的这一行。
      //
      // ⛔ keepLineId 不能省：「Enter 连续录入」是在 selectProduct 还没落地时就调过来的
      // （它要 await 可售单位/最近成交价），那一刻刚选中的行 productId 还是空字符串，
      // 一并过滤掉的话商品填回来时行已经没了 —— 选完直接消失。
      ...prev.filter(l => l.productId || l.id === opts?.keepLineId),
      {
        id: newId, productId: '', productName: '', description: '', note: '',
        orderedQty: 1, forecastQty: null, qtyOnHand: 0, uom: '', uomId: undefined,
        unitPrice: 0, cost: 0, priceLabel: 'Price', taxRate: 0,
      },
    ])
    // Auto-activate the search for the new row
    activatePickerRef.current(newId)
  }

  function removeLine(id: string) {
    setLines(prev => prev.filter(l => l.id !== id))
  }

  /**
   * 选品取消（Esc / 点到别处 / 空格上 Tab / 跳去另一行）时，这一行还没选商品就直接丢掉。
   * 那一行本来就是为了选品才插的，没选就没有存在意义 —— 留着就是客户 20260918 截图里
   * 那种空白行。已经有商品的行（重选商品时也会走这里）不动。
   */
  function discardEmptyLine(id: string) {
    setLines(prev => prev.filter(l => l.id !== id || !!l.productId))
  }

  function patchLine(id: string, patch: Partial<QuotationLine>) {
    setLines(prev => prev.map(l => (l.id === id ? { ...l, ...patch } : l)))
  }

  function updateUnitPrice(line: QuotationLine, rawValue: string) {
    const unitPrice = parseFloat(rawValue) || 0
    const product = products.find(p => p.id === line.productId)
    const resolved = product
      ? computeLinePrice(product, line.orderedQty, line.uomId)
      : null
    const matchesResolvedPrice = resolved != null && round2(unitPrice) === round2(resolved.unitPrice)

    if (matchesResolvedPrice && resolved) {
      patchLine(line.id, {
        unitPrice,
        priceManual: false,
        priceLabel: resolved.priceLabel,
        priceLabelDetail: resolved.priceLabelDetail,
      })
    }
  }

  // 取消赠品勾选、行上又没有勾选前的快照时（页面打开时这行就是赠品）按当前客户/单位重新询价，
  // 不能把操作员丢在一个 0 上自己去翻价格表。见 lib/order-line-gift.ts。
  function repriceGiftLine(line: QuotationLine): GiftPriceSnapshot | null {
    const p = products.find(pp => pp.id === line.productId)
    if (!p) return null
    const { unitPrice, priceLabel, priceLabelDetail } = computeLinePrice(p, line.orderedQty || 1, line.uomId)
    return { unitPrice, priceLabel, priceLabelDetail }
  }

  function updateQty(lineId: string, qty: number) {
    const line = lines.find(l => l.id === lineId)
    if (!line) return
    let unitPrice = line.unitPrice
    // 手改过的价不随数量（阶梯价）重算
    if (effectiveCustomer && line.productId && !line.priceManual) {
      const p = products.find(pp => pp.id === line.productId)
      if (p) unitPrice = computeLinePrice(p, qty, line.uomId).unitPrice
    }
    // 改数量同样让赠品快照过期（阶梯价会随数量变），取消勾选时重新询价
    patchLine(lineId, { orderedQty: qty, unitPrice, preGiftPrice: null })
  }

  // ── 当 priceType / pricelistId / customerId / lastPrices 变化时，重算所有已添加 line。
  // - 切下拉 Multi/Default/Last → 立即生效
  // - 切价格表（本单选其他价格体系）→ 现有行立即按新价格表重算
  // - 切客户 → effectiveCustomer 重建，价格重算
  // - 后台批量拉到 lastPrice → 现有行立即用上历史价
  useEffect(() => {
    if (!effectiveCustomer) return
    setLines(prev => {
      if (prev.length === 0) return prev
      let changed = false
      const next = prev.map(l => {
        // 手改过的价不重算：原来加一个新商品 → 拉回它的最近成交价 → lastPrices 变了 → 这里把
        // 所有行（包括手改成 16.5 的那行）全部按定价引擎覆盖回去（20261022 客户反馈）
        if (!l.productId || l.priceManual) return l
        const p = products.find(pp => pp.id === l.productId)
        if (!p) return l
        const { unitPrice, priceLabel: newLabel, priceLabelDetail: newDetail } = computeLinePrice(p, l.orderedQty || 1, l.uomId)
        if (l.unitPrice === unitPrice && l.priceLabel === newLabel && l.priceLabelDetail === newDetail) return l
        changed = true
        // 切价格表/价格口径后赠品快照同样过期，见 switchLineUnit 同处注释
        return { ...l, unitPrice, priceLabel: newLabel, priceLabelDetail: newDetail, preGiftPrice: null }
      })
      return changed ? next : prev
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [priceType, pricelistId, customerId, lastPrices])

  // 切客户后，对当前已有行批量拉一次 lastPrice
  useEffect(() => {
    if (!customerId) return
    const ids = Array.from(new Set(lines.map(l => l.productId).filter(Boolean)))
    if (ids.length === 0) return
    void fetchLastPrices(ids)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId])

  // Forecast Qty 实时值：与商品列表页、订单/报价单详情页用同一个 /api/products/forecast 接口
  // 现算（口径见该接口内注释：订单一确认 qtyOnHand 就已扣减，forecast 立刻反映，不必等分配
  // 司机）。此前这里一直硬编码 forecastQty: null，整列常年只显示"—"（20260904 客户反馈）。
  // 只按本单已选中的商品拉取，不整表预取——避免撞上该接口一次最多 200 个 id 的上限。
  const lineProductIds = lines.map(l => l.productId).filter(Boolean).join(',')
  useEffect(() => {
    const ids = Array.from(new Set(lineProductIds ? lineProductIds.split(',') : []))
    if (ids.length === 0) return
    apiGet<ProductForecast[]>(`/api/products/forecast?ids=${ids.join(',')}`)
      .then(rows => {
        const m = new Map(rows.map(r => [r.productId, r]))
        setStockForecasts(prev => ({ ...prev, ...Object.fromEntries(rows.map(r => [r.productId, r])) }))
        setLines(prev => prev.map(l => (l.productId && m.has(l.productId) && m.get(l.productId)!.forecast !== l.forecastQty)
          ? { ...l, forecastQty: m.get(l.productId)!.forecast }
          : l))
      })
      .catch(() => {})
  }, [lineProductIds])

  // salesTeam 存的是 salesUserId,打印/预览要显示姓名
  const salesTeamName = salesUsers.find(u => u.id === salesTeam)?.name ?? ''

  // ── Totals ────────────────────────────────────────────────────────────────
  const untaxed   = lines.reduce((s, l) => s + l.unitPrice * l.orderedQty, 0)
  const taxes     = lines.reduce((s, l) => s + l.unitPrice * l.orderedQty * (l.taxRate / 100), 0)
  const total     = untaxed + taxes
  const cost      = lines.reduce((s, l) => s + l.cost * l.orderedQty, 0)
  const margin    = untaxed - cost

  // ── Submit ────────────────────────────────────────────────────────────────

  function buildOrderPayload(statusOverride: string) {
    const valid = lines.filter(l => l.productId)
    return {
      restaurantId:   customer!.id,
      restaurantName: customer!.name,
      items: valid.map(l => ({
        productId:   l.productId,
        productName: l.productName,
        spec:        l.description,
        note:        l.note || undefined,
        price:       l.isGift ? 0 : l.unitPrice,
        quantity:    Math.max(0.001, Number(l.orderedQty)),
        subtotal:    l.isGift ? 0 : l.unitPrice * l.orderedQty,
        uomId:       l.uomId || undefined,
        uomName:     l.uom || undefined,
        taxRate:     l.taxRate,
        isGift:      !!l.isGift,
      })),
      totalAmount:    untaxed,
      status:         statusOverride,
      paymentMethod:  'online',
      pricelistId:    pricelistId || null,
      priceType,
      salesUserId:    salesTeam || null,
      internalNote:   internalNotes || null,
      externalNote:   externalNote || null,
      quotationDate:  orderDate ? new Date(orderDate).toISOString() : null,
      deliveryDate:   deliveryDate ? new Date(deliveryDate).toISOString() : null,
    }
  }

  async function persistServerDraft(showToast = false) {
    if (!customer || !lines.some(l => l.productId) || draftSaving) return
    setDraftSaving(true)
    try {
      const payload = buildOrderPayload('pending')
      const editableLines = lines.filter(l => l.productId).map((l, sequence) => ({
        productId: l.productId, productName: l.productName, spec: l.description || null,
        note: l.note || null, unitPrice: l.isGift ? 0 : l.unitPrice,
        orderedQty: Math.max(0.001, Number(l.orderedQty)), uomId: l.uomId || null,
        uomName: l.uom || null, taxRate: l.taxRate, isGift: !!l.isGift, sequence,
      }))
      const updatePayload = {
        ...payload, lines: editableLines, totalAmount: untaxed,
        paymentTerm: paymentTerms || null,
      }
      const saved = serverOrderId
        ? await apiPut<{ id: string }>(`/api/orders/${serverOrderId}`, updatePayload)
        : await apiPost<{ id: string }>('/api/orders', { ...payload, silentDraft: true })
      if (!serverOrderId && saved?.id) setServerOrderId(saved.id)
      setDraftSavedAt(Date.now())
      if (showToast) toast.success(isEn ? 'Draft saved' : '草稿已保存')
    } catch (e) {
      if (showToast) toast.error(e instanceof Error ? e.message : (isEn ? 'Draft save failed' : '草稿保存失败'))
      else console.error('[Place Order draft autosave]', e)
    } finally {
      setDraftSaving(false)
    }
  }

  // 五分钟没有新的表单输入时，将有内容的草稿保存到服务端；每次修改都会重新计时。
  useEffect(() => {
    if (!customer || !lines.some(l => l.productId) || submitting) return
    const timer = window.setTimeout(() => { void persistServerDraft() }, 5 * 60 * 1000)
    return () => window.clearTimeout(timer)
  }, [customerId, lines, orderDate, deliveryDate, salesTeam, pricelistId, paymentTerms, priceType, internalNotes, externalNote, submitting])

  async function handleSave() {
    if (!customer) { toast.warning(isEn ? 'Please select a customer first' : '请先选择客户'); return }
    const valid = lines.filter(l => l.productId)
    if (valid.length === 0) { toast.warning(isEn ? 'Please add at least one product' : '请至少添加一个商品'); return }
    if (submitting) return
    setSubmitting(true)
    try {
      const created = serverOrderId
        ? await apiPut<{ id: string }>(`/api/orders/${serverOrderId}`, { ...buildOrderPayload('pending'), lines: lines.filter(l => l.productId).map((l, sequence) => ({ productId: l.productId, productName: l.productName, spec: l.description || null, note: l.note || null, unitPrice: l.unitPrice, orderedQty: l.orderedQty, uomId: l.uomId, uomName: l.uom, taxRate: l.taxRate, isGift: !!l.isGift, sequence })), totalAmount: untaxed })
        : await apiPost<{ id: string }>('/api/orders', buildOrderPayload('pending'))
      toast.success(isEn ? 'Quotation saved' : '报价单已保存')
      draft.clearDraft()
      router.push(
        created?.id
          ? `${prefix}/classic/operator/quotations/${created.id}`
          : `${prefix}/classic/operator/quotations`,
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Save failed, please retry' : '保存失败，请重试'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleConfirm() {
    if (!customer) { toast.warning(isEn ? 'Please select a customer first' : '请先选择客户'); return }
    const valid = lines.filter(l => l.productId)
    if (valid.length === 0) { toast.warning(isEn ? 'Please add at least one product' : '请至少添加一个商品'); return }
    if (submitting) return
    setSubmitting(true)
    try {
      const created = serverOrderId
        ? await apiPut<{ id: string }>(`/api/orders/${serverOrderId}`, { ...buildOrderPayload('confirmed'), lines: lines.filter(l => l.productId).map((l, sequence) => ({ productId: l.productId, productName: l.productName, spec: l.description || null, note: l.note || null, unitPrice: l.unitPrice, orderedQty: l.orderedQty, uomId: l.uomId, uomName: l.uom, taxRate: l.taxRate, isGift: !!l.isGift, sequence })), totalAmount: untaxed })
        : await apiPost<{ id: string }>('/api/orders', buildOrderPayload('confirmed'))
      setStatus('sale')
      toast.success(isEn ? 'Order confirmed' : '订单已确认')
      draft.clearDraft()
      router.push(
        created?.id
          ? `${prefix}/classic/operator/quotations/${created.id}`
          : `${prefix}/classic/operator/quotations`,
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Order failed, please retry' : '下单失败，请重试'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleDiscard() {
    if ((lines.length > 0 || customerId) && !confirm(isEn ? 'Discard current changes and return to the list?' : '放弃当前修改并返回列表？')) return
    if (serverOrderId) {
      try {
        await apiPut(`/api/orders/${serverOrderId}`, { status: 'CANCELLED' })
      } catch (e) {
        toast.error(e instanceof Error ? e.message : (isEn ? 'Could not discard saved draft' : '无法放弃已保存的草稿'))
        return
      }
    }
    draft.clearDraft()
    router.push(`${prefix}/classic/operator/quotations`)
  }

  // ── Preview / Print / Email handlers ─────────────────────────────────────

  function handlePrint() {
    const el = document.getElementById('quotation-print-source')
    if (!el) return
    const w = window.open('', '_blank', 'noopener,width=900,height=720')
    if (!w) { toast.error(isEn ? 'Please allow pop-ups to print' : '请允许弹出窗口以打印'); return }
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Quotation ${quotationNo}</title><style>
      *{margin:0;padding:0;box-sizing:border-box}
      body{font-family:Arial,sans-serif;background:#fff}
      @media print{@page{margin:1cm;size:A4 portrait}}
    </style></head><body>${el.innerHTML}<script>window.print();<\/script></body></html>`)
    w.document.close()
    w.focus()
  }

  function openEmailDialog() {
    if (!customer) { toast.warning(isEn ? 'Please select a customer first' : '请先选择客户'); return }
    setEmailTo(customer.email ?? '')
    setEmailSubject(`${customer.name} Quotation (Ref ${quotationNo})`)
    setEmailBody(
      `Dear ${customer.name},\n\nHere is the quotation ${quotationNo} amounting in €${total.toFixed(2)} from Johnstone Bros.\n\nDo not hesitate to contact us if you have any question.`
    )
    setShowEmailDialog(true)
  }

  async function handleSendEmail() {
    if (!emailTo.trim()) { toast.warning(isEn ? 'Please enter a recipient' : '请填写收件人'); return }
    setEmailSending(true)
    await new Promise(r => setTimeout(r, 900))
    setEmailSending(false)
    setShowEmailDialog(false)
    setStatus('sent')
    setLogs(prev => [
      ...prev,
      { type: 'message', text: isEn ? `Email sent to ${emailTo}: ${emailSubject}` : `邮件已发送至 ${emailTo}：${emailSubject}`, time: formatDateTime(new Date()) },
    ])
    toast.success(isEn ? 'Email sent' : '邮件已发送')
  }

  // ── Status bar ────────────────────────────────────────────────────────────
  const STEPS: { key: QuotationStatus; label: string }[] = [
    { key: 'draft', label: 'Quotation' },
    { key: 'sent',  label: 'Quotation Sent' },
    { key: 'sale',  label: 'Sales Order' },
  ]
  const stepIdx = STEPS.findIndex(s => s.key === status)

  // ─────────────────────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="flex items-center justify-center h-64 text-gray-400 text-sm">
        {isEn ? 'Loading…' : '加载中…'}
      </div>
    )
  }

  return (
    <div className="bg-[#f9f9f9] -my-6 min-h-screen overflow-x-hidden">

      {/* ══ Top action bar ════════════════════════════════════════════════════ */}
      <div className="bg-white border-b border-gray-200 sticky top-0 z-20">

        {/* Breadcrumb */}
        <div className="px-6 pt-2.5 pb-0.5 text-[13px] text-gray-500 flex items-center gap-1">
          <button
            onClick={() => router.push(`${prefix}/classic/operator/orders`)}
            className="hover:text-[#875A7B] transition-colors"
          >
            Quotations
          </button>
          <span className="text-gray-300 mx-1">›</span>
          <span className="text-gray-800 font-medium">New</span>
        </div>

        {/* Action buttons + status bar */}
        <div className="px-6 py-2 flex items-center gap-2 flex-wrap min-h-[44px]">

          {/* Primary: Save — 保存为待确认的报价单 */}
          <button
            onClick={handleSave}
            disabled={submitting}
            className="h-8 px-4 text-sm font-medium rounded text-white transition-colors disabled:opacity-50"
            style={{ background: '#00adef' }}
            onMouseEnter={e => ((e.currentTarget as HTMLElement).style.background = '#0098d4')}
            onMouseLeave={e => ((e.currentTarget as HTMLElement).style.background = '#00adef')}
          >
            {submitting ? 'Saving…' : 'Save'}
          </button>

          <button
            onClick={() => { void persistServerDraft(true) }}
            disabled={draftSaving || !customer || !lines.some(l => l.productId)}
            className="h-8 px-3 text-sm rounded border border-[#875A7B] bg-white text-[#69445f] hover:bg-[#875A7B]/5 disabled:opacity-50"
            title={isEn ? 'Save this order as a draft' : '将当前订单保存为草稿'}
          >
            {draftSaving ? (isEn ? 'Saving draft…' : '正在保存草稿…') : (isEn ? 'Save Draft' : '保存草稿')}
          </button>
          {draftSavedAt && <span className="text-xs text-gray-500">{isEn ? 'Draft saved' : '草稿已保存'} · {new Date(draftSavedAt).toLocaleTimeString()}</span>}

          <button
            onClick={handleDiscard}
            className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
          >
            Discard
          </button>

          <div className="w-px h-5 bg-gray-200" />

          <button
            onClick={openEmailDialog}
            className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
          >
            Send by Email
          </button>
          <button
            onClick={handlePrint}
            className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
          >
            Print
          </button>
          <button
            onClick={handleConfirm}
            disabled={submitting || status === 'sale' || (!!creditInfo && !creditInfo.canOrder && !['BOSS', 'FINANCE'].includes(userRole))}
            className="h-8 px-3 text-sm rounded text-white disabled:opacity-50 transition-colors"
            style={{ background: '#875A7B' }}
            onMouseEnter={e => ((e.currentTarget as HTMLElement).style.background = '#7a5070')}
            onMouseLeave={e => ((e.currentTarget as HTMLElement).style.background = '#875A7B')}
          >
            Confirm
          </button>
          <button
            onClick={() => setShowPreview(true)}
            className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
          >
            Preview
          </button>
          {status !== 'cancel' && (
            <button
              onClick={() => { if (confirm(isEn ? 'Cancel this quotation?' : '取消此报价单？')) setStatus('cancel') }}
              className="h-8 px-3 text-sm rounded border border-gray-300 bg-white text-red-500 hover:bg-red-50"
            >
              Cancel
            </button>
          )}

          {/* Status bar — right side */}
          <div className="ml-auto flex items-center">
            {STEPS.map((step, i) => {
              const isActive = i === stepIdx && status !== 'cancel'
              const isDone   = i < stepIdx  && status !== 'cancel'
              const isCancel = status === 'cancel'
              const bg = isCancel && i === stepIdx
                ? '#ef4444'
                : isActive ? '#875A7B'
                  : isDone  ? '#b08da8'
                    : '#e5e7eb'
              const fg = (isActive || isDone || (isCancel && i === stepIdx)) ? '#fff' : '#6b7280'

              return (
                <div key={step.key} className="flex items-center">
                  {/* Left arrow gap for steps after first */}
                  {i > 0 && (
                    <div
                      className="w-0 h-0 -ml-[1px]"
                      style={{
                        borderTop:    '18px solid transparent',
                        borderBottom: '18px solid transparent',
                        borderLeft:   `12px solid ${
                          (i - 1 < stepIdx && status !== 'cancel') ? '#b08da8'
                            : (i - 1 === stepIdx && status !== 'cancel') ? '#875A7B'
                              : '#e5e7eb'
                        }`,
                      }}
                    />
                  )}
                  {/* Step label */}
                  <div
                    className="relative h-9 flex items-center px-4 text-xs font-medium select-none"
                    style={{
                      background: bg,
                      color: fg,
                      paddingLeft: i === 0 ? '16px' : '20px',
                    }}
                  >
                    {step.label}
                    {/* Right arrow */}
                    {i < STEPS.length - 1 && (
                      <div
                        className="absolute right-0 translate-x-full top-0 w-0 h-0 z-10"
                        style={{
                          borderTop:    '18px solid transparent',
                          borderBottom: '18px solid transparent',
                          borderLeft:   `12px solid ${bg}`,
                        }}
                      />
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {/* ══ Form body ════════════════════════════════════════════════════════ */}
      <div className="px-6 py-4">

        {draft.pendingDraft && (
          <DraftRestoreBanner onRestore={restoreDraft} onDiscard={draft.discard} />
        )}

        {/* Two-column header form */}
        <div className="bg-white rounded border border-gray-200 p-5 mb-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-10 gap-y-3">

            {/* ── Left column ────────────────────────────────────────────── */}
            <div className="space-y-3">

              {/* Customer */}
              <div className="flex items-start gap-3">
                <label className="text-sm text-gray-600 w-36 pt-1.5 shrink-0">
                  Customer <span className="text-red-400">*</span>
                </label>
                <div ref={custRef} className="relative flex-1" onKeyDown={handleCustKey}>
                  <div
                    tabIndex={0}
                    onClick={() => setCustOpen(o => !o)}
                    className="border border-gray-300 rounded px-3 py-1.5 text-sm flex items-center justify-between cursor-pointer bg-white hover:border-[#875A7B] min-h-[34px]"
                  >
                    <span className={customer ? 'text-gray-900' : 'text-gray-400'}>
                      {customer ? customer.name : (isEn ? 'Search customer…' : '搜索客户…')}
                    </span>
                    <span className="text-gray-400 text-xs ml-2">▾</span>
                  </div>
                  {custOpen && (
                    <div className="absolute top-full left-0 right-0 z-50 mt-1 bg-white border border-gray-200 rounded shadow-lg">
                      <div className="p-2 border-b border-gray-100">
                        <input
                          autoFocus
                          type="text"
                          value={custSearch}
                          onChange={e => setCustSearch(e.target.value)}
                          placeholder={isEn ? 'Search customer…' : '搜索客户…'}
                          className="w-full px-3 py-1.5 text-sm border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                          onClick={e => e.stopPropagation()}
                        />
                      </div>
                      <div ref={custListRef} className="max-h-52 overflow-y-auto">
                        {filteredCustomers.length === 0 ? (
                          <div className="px-3 py-2 text-sm text-gray-400 text-center">{isEn ? 'No matching customers' : '没有匹配客户'}</div>
                        ) : (
                          filteredCustomers.map((c, idx) => (
                            <div
                              key={c.id}
                              data-idx={idx}
                              onMouseEnter={() => setCustHighlight(idx)}
                              onClick={() => selectCustomer(c)}
                              className={`px-3 py-2 text-sm cursor-pointer hover:bg-[#875A7B]/20 ${
                                idx === custHighlight ? 'bg-[#875A7B]/20' : ''
                              } ${
                                c.id === customerId
                                  ? 'text-[#875A7B] font-medium'
                                  : 'text-gray-700'
                              }`}
                            >
                              {c.name}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Credit Info */}
              {customerId && (
                <div className={`rounded px-3 py-2 text-xs ${
                  creditInfo
                    ? !creditInfo.canOrder
                      ? 'bg-red-50 border border-red-200 text-red-700'
                      : creditInfo.overdueAmount > 0
                        ? 'bg-amber-50 border border-amber-200 text-amber-700'
                        : 'bg-green-50 border border-green-200 text-green-700'
                    : 'bg-gray-50 border border-gray-200 text-gray-400'
                }`}>
                  {!creditInfo ? (
                    <span>{isEn ? 'Loading credit info...' : '加载信用信息...'}</span>
                  ) : (
                    <>
                      <div className="flex items-center justify-between flex-wrap gap-1">
                        <span className="font-medium">
                          {!creditInfo.canOrder
                            ? (isEn ? '⛔ Credit Frozen' : '⛔ 信用冻结')
                            : creditInfo.overdueAmount > 0
                              ? (isEn ? '⚠️ Overdue Balance' : '⚠️ 有逾期欠款')
                              : (isEn ? '✅ Credit OK' : '✅ 信用正常')}
                        </span>
                        <span>
                          {isEn ? 'Owed' : '欠款'} €{creditInfo.outstandingBalance.toFixed(2)}
                          {creditInfo.creditLimit > 0 && (isEn ? ` / Limit €${creditInfo.creditLimit.toFixed(2)}` : ` / 额度 €${creditInfo.creditLimit.toFixed(2)}`)}
                        </span>
                      </div>
                      {!creditInfo.canOrder && creditInfo.blockReason && (
                        <div className="mt-1">{creditInfo.blockReason}</div>
                      )}
                      {!creditInfo.canOrder && !['BOSS', 'FINANCE'].includes(userRole) && (
                        <div className="mt-1 font-medium">{isEn ? 'Requires BOSS or Finance approval' : '需 BOSS 或财务特批'}</div>
                      )}
                      {creditInfo.isTermExtended && creditInfo.termExtendedUntil && (
                        <div className="mt-1">
                          {isEn ? 'Term temporarily extended until' : '账期已临时延长至'} {new Date(creditInfo.termExtendedUntil).toLocaleDateString('en-CA')}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Customer Address (read-only, shown after customer selected) */}
              {customer?.address && (
                <div className="flex items-start gap-3">
                  <span className="text-sm text-gray-600 w-36 shrink-0">Address</span>
                  <span className="text-sm text-gray-500">{customer.address}</span>
                </div>
              )}

              {/* Sales */}
              <div className="flex items-center gap-3">
                <label className="text-sm text-gray-600 w-36 shrink-0">Sales</label>
                <div
                  className="flex-1"
                  onKeyDown={e => {
                    if (e.key === 'Tab') {
                      e.preventDefault()
                      paymentTermsRef.current?.focus()
                    }
                  }}
                >
                  <SearchableDropdown
                    ref={salesRef}
                    options={[{ value: '', label: isEn ? '— Select Salesperson —' : '— 选择业务员 —' }, ...userPickerOptions(salesUsers, salesTeam, isEn)]}
                    value={salesTeam}
                    onChange={setSalesTeam}
                    placeholder={isEn ? '— Select Salesperson —' : '— 选择业务员 —'}
                  />
                </div>
              </div>

              {/* Payment Terms */}
              <div className="flex items-center gap-3">
                <label className="text-sm text-gray-600 w-36 shrink-0">Payment Terms</label>
                <input
                  ref={paymentTermsRef}
                  type="text"
                  value={paymentTerms}
                  onChange={e => setPaymentTerms(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Tab') {
                      e.preventDefault()
                      priceTypeRef.current?.focus()
                    }
                  }}
                  placeholder={isEn ? 'Payment terms' : '付款条件'}
                  className="flex-1 text-sm border border-gray-300 rounded px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                />
              </div>

            </div>

            {/* ── Right column ───────────────────────────────────────────── */}
            <div className="space-y-3">

              {/* Order Date */}
              <div className="flex items-center gap-3">
                <label className="text-sm text-gray-600 w-36 shrink-0">Order Date</label>
                <input
                  ref={orderDateRef}
                  type="datetime-local"
                  value={orderDate}
                  onChange={e => setOrderDate(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Tab') {
                      e.preventDefault()
                      salesRef.current?.focus()
                    }
                  }}
                  className="text-sm border border-gray-300 rounded px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                />
              </div>

              {/* Delivery Date */}
              <div className="flex items-center gap-3">
                <label className="text-sm text-gray-600 w-36 shrink-0">Delivery Date</label>
                <DatePicker
                  value={deliveryDate}
                  onChange={setDeliveryDate}
                  className="text-sm border border-gray-300 rounded px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                />
              </div>

              {/* Pricelist */}
              <div className="flex items-center gap-3">
                <label className="text-sm text-gray-600 w-36 shrink-0">Pricelist</label>
                <div ref={plRef} className="relative flex-1" onKeyDown={handlePlKey}>
                  <div
                    tabIndex={0}
                    onClick={() => setPlOpen(o => !o)}
                    className="border border-gray-300 rounded px-3 py-1.5 text-sm flex items-center justify-between cursor-pointer bg-white hover:border-[#875A7B] min-h-[34px]"
                  >
                    <span
                      title={pricelistDisplayName}
                      className={`min-w-0 truncate ${pricelistId || customerPricelistNames.length > 0 ? 'text-gray-900' : 'text-gray-400'}`}
                    >
                      {pricelistDisplayName}
                    </span>
                    <span className="text-gray-400 text-xs ml-2">▾</span>
                  </div>
                  {plOpen && (
                    <div className="absolute top-full left-0 right-0 z-50 mt-1 bg-white border border-gray-200 rounded shadow-lg">
                      <div className="p-2 border-b border-gray-100">
                        <input
                          autoFocus
                          type="text"
                          value={plSearch}
                          onChange={e => setPlSearch(e.target.value)}
                          placeholder={isEn ? 'Search pricelist…' : '搜索价格表…'}
                          className="w-full px-3 py-1.5 text-sm border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                          onClick={e => e.stopPropagation()}
                        />
                      </div>
                      <div ref={plListRef} className="max-h-48 overflow-y-auto">
                        <div
                          data-idx={0}
                          onMouseEnter={() => setPlHighlight(0)}
                          onClick={() => { setPricelistId(''); setPlOpen(false) }}
                          className={`px-3 py-2 text-sm cursor-pointer text-gray-400 hover:bg-gray-50 ${plHighlight === 0 ? 'bg-gray-100' : ''}`}
                        >
                          {isEn ? 'Customer pricelists (priority order)' : '沿用客户价格表（按优先级）'}
                        </div>
                        {filteredPricelists.map((pl, idx) => (
                          <div
                            key={pl.id}
                            data-idx={idx + 1}
                            onMouseEnter={() => setPlHighlight(idx + 1)}
                            onClick={() => { setPricelistId(pl.id); setPlOpen(false); setPlSearch('') }}
                            className={`px-3 py-2 text-sm cursor-pointer hover:bg-[#875A7B]/20 ${
                              idx + 1 === plHighlight ? 'bg-[#875A7B]/20' : ''
                            } ${
                              pl.id === pricelistId
                                ? 'text-[#875A7B] font-medium'
                                : 'text-gray-700'
                            }`}
                          >
                            {pl.name}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Price Type */}
              <div className="flex items-center gap-3">
                <label className="text-sm text-gray-600 w-36 shrink-0">Price Type</label>
                <select
                  ref={priceTypeRef}
                  value={priceType}
                  onChange={e => setPriceType(e.target.value as CustomerPriceType)}
                  onKeyDown={e => {
                    if (e.key === 'Tab') {
                      e.preventDefault()
                      addLine()
                    }
                  }}
                  className="flex-1 text-sm border border-gray-300 rounded px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40 bg-white"
                >
                  <option value="multi">Multi Price</option>
                  <option value="default">Default Price</option>
                  <option value="last">Last Purchase Price</option>
                </select>
              </div>
            </div>
          </div>
        </div>

        {/* ══ Tabs ══════════════════════════════════════════════════════════ */}
        <div className="order-lines-zoom bg-white rounded border border-gray-200 mb-4">

          {/* Tab headers */}
          <div className="flex border-b border-gray-200 overflow-x-auto">
            {([
              { key: 'lines',    label: 'Order Lines' },
              // 以下 tab 已隐藏：Optional Products / Automation Information / Other Information
            ] as { key: typeof activeTab; label: string }[]).map(tab => (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={`px-5 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${
                  activeTab === tab.key
                    ? 'border-[#875A7B] text-[#875A7B]'
                    : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* ── Order Lines tab ──────────────────────────────────────────── */}
          {activeTab === 'lines' && (
            <div>
              {/* 复制历史订单工具条 */}
              <div className="px-3 pt-3 flex items-center gap-2 flex-wrap">
                <button
                  onClick={openHistory}
                  className="px-3 py-1.5 rounded text-sm font-medium text-white inline-flex items-center gap-1.5"
                  style={{ background: '#875A7B' }}
                >
                  📋 {isEn ? 'Copy History Order' : '复制历史订单'}
                </button>
                <span className="text-xs text-gray-400">{isEn ? "Copy products from the selected customer's last 5 orders into the current order — you can still add/remove/edit after importing" : '按所选客户最近 5 单复制商品到当前订单，导入后可继续增删改'}</span>
              </div>

              {showHistory && createPortal(
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setShowHistory(false)}>
                  <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg mx-4" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
                      <h2 className="text-base font-semibold" style={{ color: '#875A7B' }}>{isEn ? 'Copy History Order · Last 5' : '复制历史订单 · 最近 5 单'}</h2>
                      <button onClick={() => setShowHistory(false)} className="text-gray-400 hover:text-gray-600 text-lg leading-none">✕</button>
                    </div>
                    <div className="px-5 py-4 max-h-[60vh] overflow-y-auto space-y-2">
                      {historyLoading && <div className="py-10 text-center text-sm text-gray-400">{isEn ? 'Loading…' : '加载中…'}</div>}
                      {!historyLoading && historyOrders.length === 0 && <div className="py-10 text-center text-sm text-gray-400">{isEn ? 'No history orders for this customer' : '该客户暂无历史订单'}</div>}
                      {!historyLoading && historyOrders.map(o => {
                        const hl = o.lines ?? o.items ?? []
                        return (
                          <div key={o.id} className="border rounded-lg px-4 py-3 flex items-center justify-between gap-3" style={{ borderColor: '#e5e7eb' }}>
                            <div className="min-w-0">
                              <div className="text-sm font-medium" style={{ color: '#875A7B' }}>{o.code ?? o.id.slice(0, 8)}</div>
                              <div className="text-xs text-gray-500 mt-0.5">{formatDateOnly(o.createdAt)} · {hl.length} {isEn ? 'items' : '项'} · €{Number(o.totalAmount).toFixed(2)}</div>
                              <div className="text-xs text-gray-400 mt-0.5 truncate">{hl.slice(0, 3).map(x => x.productName).join(isEn ? ', ' : '、')}{hl.length > 3 ? (isEn ? ` and ${hl.length} more` : ` 等 ${hl.length} 项`) : ''}</div>
                            </div>
                            <button onClick={() => importHistoryOrder(o)} className="px-3 py-1.5 rounded text-sm font-medium text-white shrink-0" style={{ background: '#875A7B' }}>{isEn ? 'Import' : '导入'}</button>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>,
                document.body,
              )}

              {/* Forecast is used for low-stock alerts; Available Quantity is used for immediate availability. */}
              {(() => {
                const linesWithStock = lines.filter(l => l.productId).map(l => ({
                  ...l,
                  stock: stockForecasts[l.productId],
                }))
                const outOfStockLines = linesWithStock.filter(l => l.stock && l.stock.availableQty <= 0)
                const lowStockLines = linesWithStock.filter(l => l.stock && l.stock.availableQty > 0 && l.stock.safetyStockMin > 0 && l.stock.forecast <= l.stock.safetyStockMin)
                if (outOfStockLines.length === 0 && lowStockLines.length === 0) return null
                return (
                  <div className="mx-3 mt-3 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 flex items-start gap-3">
                    <span className="text-lg leading-none mt-0.5">🚨</span>
                    <div className="text-sm">
                      <span className="font-semibold text-red-700">{isEn ? 'Stock Warning: ' : '库存警告：'}</span>
                      {outOfStockLines.length > 0 && (
                        <span className="text-red-600">
                          {isEn ? `${outOfStockLines.length} product(s) unavailable` : `${outOfStockLines.length} 个商品无可用库存`}
                          <span className="text-xs text-red-500 ml-1">
                            ({outOfStockLines.map(l => `${l.productName} (${isEn ? 'Available' : '可用'}: ${l.stock!.availableQty.toFixed(1)})`).join(isEn ? ', ' : '、')})
                          </span>
                        </span>
                      )}
                      {outOfStockLines.length > 0 && lowStockLines.length > 0 && (
                        <span className="text-gray-400 mx-1.5">|</span>
                      )}
                      {lowStockLines.length > 0 && (
                        <span className="text-amber-700">
                          {isEn ? `${lowStockLines.length} product(s) low stock` : `${lowStockLines.length} 个商品低库存`}
                          <span className="text-xs text-amber-600 ml-1">
                            ({lowStockLines.map(l => `${l.productName}(${isEn ? 'Forecast' : '预测'}: ${l.stock!.forecast.toFixed(1)} / ${isEn ? 'Min' : '预警值'}: ${l.stock!.safetyStockMin.toFixed(1)})`).join(isEn ? ', ' : '、')})
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                )
              })()}

              {/* 重复商品提醒 banner */}
              <DuplicateProductAlert
                lines={lines}
                duplicateCounts={duplicateCounts}
                isEn={isEn}
                onMerge={mergeDuplicates}
              />

              {/* Order lines: compact fixed-width control columns, with product name given room to breathe. */}
              <OrderLineEditor
                lines={lines}
                editing={true}
                wrapperClassName="overflow-x-hidden"
                tableClassName="w-full table-fixed border-collapse"
                tableStyle={{ width: '100%' }}
                tbodyClassName="divide-y divide-gray-100"
                emptyColSpan={13}
                emptyMessage={isEn ? 'No order lines yet. Click "+ Add a product" below to start' : '暂无订单行，点击下方 "+ Add a product" 开始添加'}
                renderHeaders={() => (
                  <tr className="bg-gray-50 border-b border-gray-200 text-gray-500 font-medium">
                    <th className="w-16 min-w-16 px-1.5 py-2 text-left">NO</th>
                    <th className="w-[220px] px-1.5 py-2 text-left">Product</th>
                    <th className="px-1.5 py-2 text-left">Description</th>
                    <th className="px-1.5 py-2 text-left">UoM</th>
                    <th className="w-24 px-1.5 py-2 text-right">Ordered Qty</th>
                    <th className="w-24 px-1.5 py-2 text-right">Unit Price</th>
                    <th className="hidden xl:table-cell px-1.5 py-2 text-right">Cost</th>
                    <th className="hidden xl:table-cell px-1.5 py-2 text-left">Price</th>
                    <th className="w-20 px-1.5 py-2 text-left">Taxes</th>
                    <th className="w-24 px-1.5 py-2 text-right">Total</th>
                    <th className="px-1.5 py-2 text-left">Note</th>
                    <th className="w-14 px-1.5 py-2 text-center" title={isEn ? 'Gift — excluded from sales/margin/commission, still deducts stock and appears on picking sheets' : '赠品——不计销售额/毛利/提成，仍正常扣库存、出现在拣货单'}>{isEn ? 'Gift' : '赠品'}</th>
                    <th className="hidden 2xl:table-cell px-1.5 py-2 text-right">Forecast Qty</th>
                  </tr>
                )}
                renderRow={(line, idx, opts) => {
                  const lineTotal = line.isGift ? 0 : line.unitPrice * line.orderedQty
                  const stock = line.productId ? stockForecasts[line.productId] : undefined
                  const isOutOfStock = !!stock && stock.availableQty <= 0
                  const isLowStock = !!stock && stock.safetyStockMin > 0 && stock.forecast <= stock.safetyStockMin
                  const isDuplicate  = !!line.productId && (duplicateCounts.get(dupKey(line)) ?? 0) > 1
                  return (
                    <>
                      {/* NO + 删除。删除按钮必须常显：录单过程中选错商品是常事，
                          此前它藏在 Total 后面且 opacity-0 只在 hover 整行时才浮现，
                          客户 20260918 反馈「创建的过程就要允许删除商品」——功能一直在，
                          只是看不见。这里换成两个编辑页用的那个红色垃圾桶（OrderLineEditor
                          的 deleteButton），三个订单页的删除入口至此长一个样。 */}
                      <td className="w-16 min-w-16 px-1.5 py-1 text-gray-400 select-none">
                        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                          {opts.deleteButton}
                          <span className="inline-block min-w-4 text-center">{idx + 1}</span>
                          {isDuplicate && <span className="text-[10px] text-purple-600" title={isEn ? 'Duplicate product' : '重复商品'}>🔁</span>}
                        </span>
                      </td>

                      {/* Product — 就地搜索，与编辑页共用同一份实现 */}
                      <td className="w-[220px] px-1.5 py-1 relative">
                        {opts.productCell({ lineId: line.id, productName: line.productName })}
                      </td>

                      {/* Description */}
                      <td className="px-1.5 py-1">
                        <input
                          type="text"
                          data-desc-line={line.id}
                          value={line.description}
                          onChange={e => patchLine(line.id, { description: e.target.value })}
                          onKeyDown={e => handleFieldKey(e)}
                          className="w-full px-1.5 py-0.5 text-xs border border-transparent rounded hover:border-gray-200 focus:border-[#875A7B] focus:outline-none bg-transparent"
                        />
                      </td>

                      {/* UoM — placed before quantity for faster entry */}
                      <td className="px-1.5 py-1 text-gray-500 truncate">
                        {line.productId && (saleUomOptions[line.productId] ?? []).some(o => o.active) ? (
                          (() => {
                            const p = products.find(pp => pp.id === line.productId)
                            const anchorUomId = p?.uomId
                            const opts = saleUomOptions[line.productId] ?? []
                            // 基础单位没有独立行时(从没配过 sale-uoms)视为默认可下单；
                            // 有行则以那行的 active 为准 —— 关掉了就不能再出现在下拉里(20260901)
                            const anchorActive = opts.find(o => o.uomId === anchorUomId)?.active ?? true
                            return (
                              <select
                                value={line.uomId ?? anchorUomId ?? ''}
                                onChange={e => switchLineUnit(line.id, e.target.value)}
                                className="w-full text-xs border border-transparent rounded hover:border-gray-200 focus:border-[#875A7B] focus:outline-none bg-transparent"
                              >
                                {anchorUomId && anchorActive && <option value={anchorUomId}>{p?.uomName ?? UNSET_UOM_LABEL}</option>}
                                {/* ⛔ 排除锚点：saleUomOptions 本来就含默认单位，避免默认单位在下拉中重复 */}
                                {opts
                                  .filter(o => o.uomId !== anchorUomId && o.active)
                                  .map(o => (
                                    <option key={o.uomId} value={o.uomId}>{o.uomName}</option>
                                  ))}
                              </select>
                            )
                          })()
                        ) : (line.uom || '—')}
                      </td>
                      {/* Ordered Qty */}
                      <td className="px-1.5 py-1">
                        <input
                          data-qty-line={line.id}
                          type="text"
                          inputMode="decimal"
                          value={qtyRawMap[line.id] ?? String(line.orderedQty)}
                          onChange={e => {
                            const raw = e.target.value
                            setQtyRawMap(prev => ({ ...prev, [line.id]: raw }))
                            const n = parseFloat(raw)
                            if (!isNaN(n) && n >= 0) updateQty(line.id, n)
                          }}
                          onBlur={() => {
                            const raw = qtyRawMap[line.id]
                            // 未编辑过(仅 Tab 跳过)→ 保持原数量,不提交 0
                            if (raw !== undefined) {
                              const n = parseFloat(raw)
                              // 空/非法/非正数 → 回退为 1(数量至少 1),不允许变成 0
                              const committed = isNaN(n) || n <= 0 ? 1 : n
                              updateQty(line.id, committed)
                            }
                            setQtyRawMap(prev => { const next = { ...prev }; delete next[line.id]; return next })
                          }}
                          onFocus={e => e.target.select()}
                          onKeyDown={e => handleFieldKey(e)}
                          className="w-full text-right px-1.5 py-0.5 text-xs border border-transparent rounded hover:border-gray-200 focus:border-[#875A7B] focus:outline-none bg-transparent"
                        />
                      </td>

                      {/* Unit Price */}
                      <td className="w-24 px-1.5 py-1">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={line.isGift ? 0 : line.unitPrice}
                          disabled={!!line.isGift}
                          title={line.isGift ? (isEn ? 'Gift line — price locked at 0' : '赠品行——单价锁定为 0') : undefined}
                          onChange={e => {
                            patchLine(line.id, { unitPrice: parseFloat(e.target.value) || 0, priceManual: true, priceLabel: 'Manual', priceLabelDetail: undefined })
                            updateUnitPrice(line, e.target.value)
                          }}
                          onFocus={e => e.target.select()}
                          onKeyDown={e => handleFieldKey(e)}
                          className="w-full text-right px-1.5 py-0.5 text-xs border border-transparent rounded hover:border-gray-200 focus:border-[#875A7B] focus:outline-none bg-transparent"
                        />
                      </td>

                      {/* Cost */}
                      <td className="hidden xl:table-cell px-1.5 py-1 text-right text-gray-500">
                        {line.cost > 0 ? eur(line.cost) : '—'}
                      </td>

                      {/* Price label */}
                      <td className="hidden xl:table-cell px-1.5 py-1">
                        {line.productId ? (
                          <span
                            title={
                              line.priceLabel === 'PriceList'
                                ? (line.priceLabelDetail ? (isEn ? `Pricelist: ${line.priceLabelDetail}` : `价格表：${line.priceLabelDetail}`) : (isEn ? 'Pricelist' : '价格表'))
                                : line.priceLabel === 'Last'
                                  ? (line.priceLabelDetail
                                      ? (isEn ? `Last transaction: ${new Date(line.priceLabelDetail).toLocaleDateString('en-CA')}` : `最近成交时间：${new Date(line.priceLabelDetail).toLocaleDateString('zh-CN')}`)
                                      : (isEn ? 'Last transaction price' : '最近成交价'))
                                  : line.priceLabel === 'Special'
                                    ? (isEn ? 'Customer special price' : '客户专属特殊价格')
                                    : line.priceLabel === 'Manual'
                                      ? (isEn ? 'Price entered manually — kept when other lines change' : '手动改价——加商品、改数量都不会再被自动覆盖')
                                      : (isEn ? 'Default list price' : '直接牌价')
                            }
                            className={`inline-flex items-center text-[10px] px-1.5 py-0.5 rounded font-medium cursor-help ${
                            line.priceLabel === 'Special'
                              ? 'bg-green-100 text-green-700'
                              : line.priceLabel === 'PriceList'
                                ? 'bg-blue-100 text-blue-700'
                                : line.priceLabel === 'Last'
                                  ? 'bg-amber-100 text-amber-700'
                                  : line.priceLabel === 'Manual'
                                    ? 'bg-purple-100 text-purple-700'
                                    : 'bg-gray-100 text-gray-600'
                          }`}>
                            {line.priceLabel}
                          </span>
                        ) : <span className="text-gray-300">—</span>}
                      </td>

                      {/* Taxes */}
                      <td className="w-20 px-1.5 py-1">
                        <select
                          value={line.taxRate}
                          onChange={e => patchLine(line.id, { taxRate: Number(e.target.value) })}
                          onKeyDown={e => handleFieldKey(e, { last: true })}
                          className="w-full text-xs px-1 py-0.5 border border-transparent rounded hover:border-gray-200 focus:border-[#875A7B] focus:outline-none bg-transparent cursor-pointer"
                        >
                          <option value={0}>0%</option>
                          <option value={13.5}>13.5%</option>
                          <option value={23}>23%</option>
                        </select>
                      </td>

                      {/* Total（删除按钮已移到 NO 列常显，见该处注释） */}
                      <td className="w-24 px-1.5 py-1 text-right">
                        <span className="font-medium text-gray-700">
                          {lineTotal > 0 ? eur(lineTotal) : '—'}
                        </span>
                      </td>

                      {/* Note — 客户可见，会在拣货单上以警告徽章突出显示（如临期/不新鲜提醒） */}
                      <td className="px-1.5 py-1">
                        <input
                          type="text"
                          data-note-line={line.id}
                          value={line.note}
                          onChange={e => patchLine(line.id, { note: e.target.value })}
                          onKeyDown={e => handleFieldKey(e)}
                          placeholder={isEn ? 'Note…' : '备注…'}
                          className="w-full px-1.5 py-0.5 text-xs border border-transparent rounded hover:border-gray-200 focus:border-amber-400 focus:outline-none bg-transparent placeholder:text-gray-300"
                        />
                      </td>

                      {/* 赠品(20260913)：勾选后单价锁定为 0，不计销售额/毛利/提成，仍正常扣库存+拣货单 */}
                      <td className="w-14 px-1.5 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={!!line.isGift}
                          onChange={e => patchLine(line.id, applyGiftToggle(line, e.target.checked, () => repriceGiftLine(line)))}
                          title={isEn ? 'Gift — excluded from sales/margin/commission' : '赠品——不计销售额/毛利/提成'}
                        />
                      </td>

                      {/* Forecast Qty */}
                      <td className="hidden 2xl:table-cell px-1.5 py-1 text-right text-gray-400">
                        {line.forecastQty != null ? line.forecastQty.toFixed(3) : '—'}
                      </td>

                    </>
                  )
                }}
                rowStyle={(line) => ({
                  background: (line.productId && stockForecasts[line.productId]?.availableQty <= 0) ? '#fee2e2'
                    : (line.productId && stockForecasts[line.productId]?.safetyStockMin > 0 && stockForecasts[line.productId]!.forecast <= stockForecasts[line.productId]!.safetyStockMin) ? '#fffbeb'
                    : undefined,
                  boxShadow: (!!line.productId && (duplicateCounts.get(dupKey(line)) ?? 0) > 1) ? 'inset 3px 0 0 0 #875A7B' : undefined,
                })}
                defaultRowCls="group align-middle"
                products={products}
                onDeleteLine={lineId => removeLine(lineId)}
                onPickProduct={(lineId, p) => selectProduct(lineId, p)}
                onPickByEnter={lineId => addLine({ force: true, keepLineId: lineId })}
                onPickerActivate={fetchLatestProducts}
                onPickerCancel={discardEmptyLine}
                onAddBlankLine={() => addLine()}
                pickerDropdownClassName="order-lines-zoom"
                pickerDropdownMinWidth={380}
                pickerTexts={{
                  empty: isEn ? 'No matching products' : '没有匹配商品',
                  placeholder: isEn ? 'Click to select product…' : '点击选择商品…',
                  search: isEn ? 'Search product…' : '搜索商品…',
                }}
                onReady={api => { activatePickerRef.current = api.activateProductPicker }}
              />
              {/* 备注(内部/外部)：20261007 客户要求从表头左栏挪到商品行下面，与订单/报价详情页一致 */}
              <div className="px-6 py-3 border-t border-gray-100">
                <div className="flex items-start gap-3">
                  <label className="text-sm text-gray-600 w-36 pt-1 shrink-0">{isEn ? 'Notes' : '备注'}</label>
                  <div className="flex-1">
                    <div className="flex border-b border-gray-200 mb-1">
                      {(['internal', 'external'] as const).map(tab => (
                        <button key={tab} onClick={() => setNoteTab(tab)}
                          className={`px-3 py-1 text-xs font-medium border-b-2 transition-colors ${noteTab === tab ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
                          {tab === 'internal' ? (isEn ? 'Internal Note' : '内部备注') : (isEn ? 'External Note' : '外部备注')}
                        </button>
                      ))}
                    </div>
                    {noteTab === 'internal' ? (
                      <div className="relative">
                        <textarea
                          rows={2}
                          maxLength={500}
                          value={internalNotes}
                          onChange={e => setInternalNotes(e.target.value.slice(0, 500))}
                          placeholder={isEn ? 'Internal only, will not be printed for the customer' : '仅内部可见，不会打印给客户'}
                          className="w-full text-sm border border-gray-300 rounded px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40 resize-none"
                        />
                        <span className="absolute bottom-2 right-2 text-xs text-gray-400 pointer-events-none">
                          {internalNotes.length}/500
                        </span>
                      </div>
                    ) : (
                      <textarea
                        rows={3}
                        value={externalNote}
                        onChange={e => setExternalNote(e.target.value)}
                        placeholder={isEn ? 'Will be printed on the quotation and delivery note, visible to the customer' : '会打印在报价单和送货单上，客户可见'}
                        className="w-full text-sm border border-gray-300 rounded px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40 resize-none"
                      />
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Other tabs — placeholder */}
          {activeTab !== 'lines' && (
            <div className="px-6 py-10 text-center text-sm text-gray-400">
              {activeTab === 'optional' && 'Optional Products — not configured'}
              {activeTab === 'auto'     && 'Automation Information — not configured'}
              {activeTab === 'other'    && 'Other Information — not configured'}
            </div>
          )}
        </div>

        {/* ══ Summary row ═══════════════════════════════════════════════════ */}
        <div className="order-summary-zoom grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">

          {/* Left: commission total + terms */}
          <div className="bg-white rounded border border-gray-200 p-4 space-y-3">
            <div>
              <label className="text-sm text-gray-600 block mb-1">{isEn ? 'Customer Note' : '客户外部备注 / Customer Note'}</label>
              {customerExternalNote ? (
                <div className="w-full text-sm border border-gray-200 rounded px-3 py-2 bg-gray-50 text-gray-700 whitespace-pre-wrap min-h-[3.5rem]">
                  {customerExternalNote}
                </div>
              ) : (
                <div className="w-full text-sm border border-gray-200 rounded px-3 py-2 bg-gray-50 text-gray-400 min-h-[3.5rem]">
                  {customerId
                    ? (isEn ? 'This customer has no external note (can be added on the customer profile Internal Notes page)' : '该客户暂无外部备注（可在客户档案 Internal Notes 页录入）')
                    : (isEn ? "Select a customer to show their external note" : '选择客户后显示其外部备注')}
                </div>
              )}
              <p className="text-xs text-gray-400 mt-1">{isEn ? 'Read-only, will be printed on the quotation/delivery note. Edit on the customer profile page.' : '只读，会打印在报价单/送货单上。修改请到客户档案页。'}</p>
            </div>
          </div>

          {/* Right: financial summary */}
          <div className="bg-white rounded border border-gray-200 p-4 space-y-2">
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Untaxed Amount</span>
              <span className="text-gray-700">{eur(untaxed)}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Taxes</span>
              <span className="text-gray-700">{eur(taxes)}</span>
            </div>
            <div className="flex justify-between border-t border-gray-100 pt-2">
              <span className="font-semibold text-gray-800 text-base">Total</span>
              <span className="text-xl font-bold text-[#875A7B]">{eur(total)}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Margin</span>
              <span className={`font-medium ${margin >= 0 ? 'text-green-600' : 'text-red-500'}`}>
                {eur(margin)}
                {untaxed > 0 && (
                  <span className="text-xs text-gray-400 ml-1">
                    ({((margin / untaxed) * 100).toFixed(1)}%)
                  </span>
                )}
              </span>
            </div>
            <div className="flex justify-between text-sm pt-1 border-t border-gray-100">
              <span className="font-semibold text-gray-800">Amount Due</span>
              <span className="font-bold text-gray-800">{eur(total)}</span>
            </div>
          </div>
        </div>

        {/* ══ Chatter ═══════════════════════════════════════════════════════ */}
        <div className="bg-white rounded border border-gray-200 p-4">
          <h3 className="text-sm font-semibold text-gray-700 mb-3">{isEn ? 'Activity Log' : '操作日志'}</h3>

          {/* Log entries */}
          <div className="mt-4 space-y-0 divide-y divide-gray-50">
            {logs.slice().reverse().map((entry, i) => (
              <div key={i} className="flex items-start gap-3 py-2.5">
                <div className="w-7 h-7 rounded-full bg-gray-100 flex items-center justify-center text-xs text-gray-500 shrink-0 mt-0.5">
                  {entry.type === 'system'   ? '⚙'
                    : entry.type === 'note'  ? '📝'
                    : entry.type === 'activity' ? '📅'
                    : '💬'}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-gray-800">{entry.text}</p>
                  <p className="text-[11px] text-gray-400 mt-0.5">{entry.time}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ── Hidden print source (always rendered, invisible on screen) ────────── */}
      <div id="quotation-print-source" style={{ display: 'none' }}>
        <QuotationContent
          customer={customer ? { ...customer, externalNote: customerExternalNote } : null}
          lines={lines}
          orderDate={orderDate}
          salesTeam={salesTeamName}
          quotationNo={quotationNo}
          untaxed={untaxed}
          total={total}
          externalNote={externalNote}
        />
      </div>

      {/* ── Preview modal ──────────────────────────────────────────────────── */}
      {showPreview && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto"
          style={{ background: 'rgba(0,0,0,0.55)' }}
          onClick={e => { if (e.target === e.currentTarget) setShowPreview(false) }}
        >
          <div className="bg-white rounded shadow-2xl mt-10 mb-10 w-full max-w-3xl relative">
            {/* Modal header */}
            <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200 bg-gray-50 rounded-t">
              <span className="text-sm font-semibold text-gray-700">Quotation Preview — {quotationNo}</span>
              <div className="flex items-center gap-2">
                <button
                  onClick={handlePrint}
                  className="h-7 px-3 text-xs rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
                >
                  🖨 Print
                </button>
                <button
                  onClick={() => setShowPreview(false)}
                  className="h-7 w-7 flex items-center justify-center rounded text-gray-400 hover:bg-gray-200 text-lg leading-none"
                >
                  ×
                </button>
              </div>
            </div>
            {/* PDF layout */}
            <div className="overflow-y-auto" style={{ maxHeight: 'calc(100vh - 140px)' }}>
              <QuotationContent
                customer={customer ? { ...customer, externalNote: customerExternalNote } : null}
                lines={lines}
                orderDate={orderDate}
                salesTeam={salesTeamName}
                quotationNo={quotationNo}
                untaxed={untaxed}
                total={total}
                externalNote={externalNote}
              />
            </div>
          </div>
        </div>
      )}

      {/* ── Send by Email dialog ────────────────────────────────────────────── */}
      {showEmailDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: 'rgba(0,0,0,0.45)' }}
          onClick={e => { if (e.target === e.currentTarget) setShowEmailDialog(false) }}
        >
          <div className="bg-white rounded shadow-2xl w-full max-w-2xl" style={{ maxHeight: '90vh', overflowY: 'auto' }}>

            {/* Dialog header */}
            <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200">
              <span className="font-semibold text-gray-800">Odoo</span>
              <button
                onClick={() => setShowEmailDialog(false)}
                className="w-7 h-7 flex items-center justify-center rounded text-gray-400 hover:bg-gray-100 text-xl leading-none"
              >
                ×
              </button>
            </div>

            {/* Body */}
            <div className="px-5 py-4 space-y-4">

              {/* Recipients */}
              <div className="flex items-start gap-3">
                <label className="text-sm font-medium text-gray-700 w-24 pt-2 shrink-0">Recipients</label>
                <div className="flex-1 space-y-1.5">
                  <div className="text-sm text-gray-500">Followers of the document and</div>
                  <input
                    type="text"
                    value={emailTo}
                    onChange={e => setEmailTo(e.target.value)}
                    placeholder="Add contacts to notify..."
                    className="w-full border border-gray-300 rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                  />
                </div>
              </div>

              {/* Subject */}
              <div className="flex items-center gap-3">
                <label className="text-sm font-medium text-gray-700 w-24 shrink-0">Subject</label>
                <input
                  type="text"
                  value={emailSubject}
                  onChange={e => setEmailSubject(e.target.value)}
                  className="flex-1 border border-[#c0a8d0] bg-[#f3ecf8] rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40"
                />
              </div>

              {/* Body */}
              <div className="border border-gray-200 rounded">
                {/* Mini toolbar */}
                <div className="flex items-center gap-1 px-2 py-1.5 border-b border-gray-100 bg-gray-50 rounded-t flex-wrap">
                  {['✏', 'B', 'I', 'U'].map(t => (
                    <button key={t} className="w-6 h-6 text-xs rounded hover:bg-gray-200 text-gray-600 font-medium">{t}</button>
                  ))}
                  <div className="w-px h-4 bg-gray-200 mx-1" />
                  <button className="w-6 h-6 text-xs rounded hover:bg-gray-200 text-gray-500">A</button>
                  <button className="w-6 h-6 text-xs rounded hover:bg-gray-200 text-gray-500">≡</button>
                </div>
                <textarea
                  rows={6}
                  value={emailBody}
                  onChange={e => setEmailBody(e.target.value)}
                  className="w-full px-3 py-2 text-sm focus:outline-none resize-none rounded-b"
                />
              </div>

              {/* Attachment */}
              <div className="flex items-start gap-4 flex-wrap">
                <div className="flex items-start gap-2">
                  {/* PDF attachment chip */}
                  <div className="flex flex-col items-center">
                    <div
                      className="w-16 h-16 border border-gray-200 rounded flex flex-col items-center justify-center bg-gray-50 cursor-pointer hover:bg-gray-100 relative group"
                      title={`${quotationNo}.pdf`}
                    >
                      <svg viewBox="0 0 24 24" className="w-8 h-8 text-red-500" fill="currentColor">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm4 18H6V4h7v5h5v11zM8 15h2v2H8zm0-4h8v2H8zm4-4h4v2h-4z"/>
                      </svg>
                      <span className="absolute -top-1 -right-1 w-4 h-4 bg-white rounded-full flex items-center justify-center text-gray-400 text-xs border border-gray-200 opacity-0 group-hover:opacity-100 cursor-pointer">×</span>
                    </div>
                    <span className="text-[10px] text-gray-500 mt-1 max-w-[64px] truncate text-center">{quotationNo}.pdf</span>
                  </div>
                  <button className="text-xs text-[#875A7B] hover:underline mt-1 flex items-center gap-1">
                    <span>📎</span> Attach a file
                  </button>
                </div>

                {/* Use template */}
                <div className="ml-auto flex items-center gap-2">
                  <span className="text-sm text-gray-600">Use template</span>
                  <select className="text-sm border border-gray-300 rounded px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-[#875A7B]/40">
                    <option>Sales Order: Send by email</option>
                    <option>Sales Order: Quotation</option>
                  </select>
                  <button className="text-gray-400 hover:text-[#875A7B]">↗</button>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="flex items-center gap-2 px-5 py-3 border-t border-gray-200 bg-gray-50 rounded-b">
              <button
                onClick={handleSendEmail}
                disabled={emailSending}
                className="h-8 px-5 text-sm font-medium rounded text-white disabled:opacity-60 transition-colors"
                style={{ background: '#875A7B' }}
              >
                {emailSending ? 'Sending…' : 'Send'}
              </button>
              <button
                onClick={() => setShowEmailDialog(false)}
                className="h-8 px-4 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
              >
                Cancel
              </button>
              <button className="ml-auto text-xs text-gray-400 hover:text-gray-600 flex items-center gap-1">
                💾 Save as new template
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
