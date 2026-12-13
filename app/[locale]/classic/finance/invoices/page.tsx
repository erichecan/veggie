'use client'
import { useState, useEffect, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { toast } from 'sonner'
import { apiGet, apiPost } from '@/lib/api'
import { Pagination } from '@/components/ui/pagination'
import type { Invoice, InvoiceLine, Order, Customer } from '@/lib/types'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'
import OdooControlPanel from '@/components/classic/OdooControlPanel'
import { useCsvExport } from '@/hooks/use-csv-export'
import { invoiceExportColumns } from '@/lib/export/columns/invoices'
import { downloadAuthedFile } from '@/lib/print/open-pdf'
import { useFacets } from '@/lib/use-facets'
import { filterByFacets } from '@/lib/facet-client'
import { INVOICE_FACET_DEFS, fieldsOf } from '@/lib/facets/client-defs'
import { SortTh, sortRows, type SortDir } from '@/components/shared/sort-th'
import { SearchableDropdown } from '@/components/shared/searchable-dropdown'
import { useRefetchOnFocus } from '@/lib/hooks/use-refetch-on-focus'
import { formatDateOnly } from '@/lib/format-date'
import { allocateBatchPayment } from '@/lib/finance/batch-payment-allocation'
import MyReceiptHandoffs from '@/components/accounting/MyReceiptHandoffs'

const STATUS_LABEL_ZH: Record<Invoice['status'], string> = {
  draft: '草稿',
  posted: '已确认',
  paid: '已付款',
  cancelled: '已取消',
  superseded: '已换开新票',
}

const STATUS_LABEL_EN: Record<Invoice['status'], string> = {
  draft: 'Draft',
  posted: 'Posted',
  paid: 'Paid',
  cancelled: 'Cancelled',
  superseded: 'Superseded',
}

const STATUS_COLOR: Record<Invoice['status'], string> = {
  draft: 'bg-gray-100 text-gray-600',
  posted: 'bg-blue-100 text-blue-700',
  paid: 'bg-green-100 text-green-700',
  cancelled: 'bg-red-100 text-red-600',
  superseded: 'bg-amber-100 text-amber-700',
}

const PAYMENT_LABELS_ZH: Record<string, string> = { cash: '现付', weekly: '周结', monthly: '月结' }
const PAYMENT_LABELS_EN: Record<string, string> = { cash: 'Cash', weekly: 'Weekly', monthly: 'Monthly' }

function buildInvoicePayload(
  orderIds: string[],
  orders: Order[],
  customers: Customer[],
  invoiceCount: number,
): Omit<Invoice, 'id'> | null {
  const selectedOrders = orders.filter(o => orderIds.includes(o.id))
  if (selectedOrders.length === 0) return null

  const firstOrder = selectedOrders[0]
  const customer = customers.find(c => c.id === firstOrder.restaurantId)

  const lineMap = new Map<string, InvoiceLine>()
  selectedOrders.forEach(order => {
    order.items.forEach(item => {
      const key = item.productId
      // Normalize: place-order stores percentage (e.g. 13.5), restaurant stores fraction (e.g. 0.135)
      const rawRate = item.taxRate ?? 0
      const taxRate = rawRate > 1 ? rawRate / 100 : rawRate
      if (lineMap.has(key)) {
        const l = lineMap.get(key)!
        l.qty += item.quantity
        l.subtotalExTax = Math.round(l.qty * l.unitPrice * (1 / (1 + taxRate)) * 100) / 100
        l.taxAmount = Math.round(l.subtotalExTax * taxRate * 100) / 100
        l.subtotalIncTax = Math.round(l.qty * l.unitPrice * 100) / 100
      } else {
        const subtotalIncTax = Math.round(item.price * item.quantity * 100) / 100
        const subtotalExTax = Math.round(subtotalIncTax / (1 + taxRate) * 100) / 100
        lineMap.set(key, {
          productId: item.productId,
          productName: item.productName,
          spec: item.spec,
          qty: item.quantity,
          unitPrice: item.price,
          taxRate,
          subtotalExTax,
          taxAmount: Math.round(subtotalIncTax - subtotalExTax),
          subtotalIncTax,
        })
      }
    })
  })

  const lines = Array.from(lineMap.values())
  const subtotalExTax = lines.reduce((acc, l) => acc + l.subtotalExTax, 0)
  const totalTax = lines.reduce((acc, l) => acc + l.taxAmount, 0)
  const totalIncTax = lines.reduce((acc, l) => acc + l.subtotalIncTax, 0)

  const invNum = String(invoiceCount + 1).padStart(4, '0')

  return {
    name: `INV-${invNum}`,
    customerId: firstOrder.restaurantId,
    customerName: firstOrder.restaurantName,
    saleOrderIds: orderIds,
    lines,
    subtotalExTax: Math.round(subtotalExTax * 100) / 100,
    totalTax: Math.round(totalTax * 100) / 100,
    totalIncTax: Math.round(totalIncTax * 100) / 100,
    amountPaid: 0,
    amountDue: Math.round(totalIncTax * 100) / 100,
    status: 'draft',
    paymentTerms: customer?.paymentTerm ?? 'cash',
    createdAt: new Date().toISOString(),
  }
}

function normalizeInvoice(inv: Record<string, unknown>): Invoice {
  return {
    ...(inv as unknown as Invoice),
    status: (inv.status as string).toLowerCase() as Invoice['status'],
    lines: (inv.lines as Invoice['lines']) ?? [],
    saleOrderIds: (inv.saleOrderIds as string[]) ?? [],
    saleOrderCodes: (inv.saleOrderCodes as string[] | undefined) ?? [],
  }
}

function InvoiceRow({ inv, locale, isEn, onClick, selected, onSelect }: {
  inv: Invoice
  locale: string
  isEn: boolean
  onClick: () => void
  selected: boolean
  onSelect: (checked: boolean) => void
}) {
  const [hover, setHover] = useState(false)
  const STATUS_LABEL = isEn ? STATUS_LABEL_EN : STATUS_LABEL_ZH
  const PAYMENT_LABELS = isEn ? PAYMENT_LABELS_EN : PAYMENT_LABELS_ZH
  return (
    <tr
      style={{ background: hover ? '#f3eff5' : undefined, cursor: 'pointer' }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <td className="px-3 py-3" onClick={e => e.stopPropagation()}>
        <input type="checkbox" checked={selected} onChange={e => onSelect(e.target.checked)} aria-label={`${isEn ? 'Select' : '选择'} ${inv.name}`} />
      </td>
      <td className="px-4 py-3 font-mono font-medium" style={{ color: '#875A7B' }}>
        {inv.name}
      </td>
      {/* 关联销售单号（20261028）：一张发票可合并多张单，最多列 3 个，其余用 +N 收起，悬停看全部 */}
      <td className="px-4 py-3 font-mono text-xs text-gray-600" title={(inv.saleOrderCodes ?? []).join(', ')}>
        {(inv.saleOrderCodes ?? []).slice(0, 3).map(c => <div key={c}>{c}</div>)}
        {(inv.saleOrderCodes ?? []).length > 3 && (
          <div className="text-gray-400">+{(inv.saleOrderCodes ?? []).length - 3}</div>
        )}
      </td>
      <td className="px-4 py-3 text-gray-800">{inv.customerName}</td>
      <td className="px-4 py-3 text-center">
        <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${STATUS_COLOR[inv.status]}`}>
          {STATUS_LABEL[inv.status]}
        </span>
      </td>
      <td className="px-4 py-3 text-right font-medium">€{inv.totalIncTax.toFixed(2)}</td>
      <td className={`px-4 py-3 text-right font-medium ${inv.amountDue > 0 ? 'text-orange-600' : 'text-green-600'}`}>
        €{inv.amountDue.toFixed(2)}
      </td>
      <td className="px-4 py-3 text-center text-gray-500">
        {PAYMENT_LABELS[inv.paymentTerms]}
      </td>
      <td className="px-4 py-3 text-center text-xs text-gray-400">
        {formatDateOnly(inv.invoiceDate ?? inv.createdAt)}
      </td>
      <td className="px-4 py-3 text-center" onClick={e => e.stopPropagation()}>
        <button
          onClick={onClick}
          className="text-xs hover:underline"
          style={{ color: '#875A7B' }}
        >
          {isEn ? 'View' : '查看'}
        </button>
      </td>
    </tr>
  )
}

export default function ClassicInvoicesPage() {
  const router = useRouter()
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const isEn = locale !== routing.defaultLocale
  const STATUS_LABEL = isEn ? STATUS_LABEL_EN : STATUS_LABEL_ZH
  const PAYMENT_LABELS = isEn ? PAYMENT_LABELS_EN : PAYMENT_LABELS_ZH
  const [invoices, setInvoices] = useState<Invoice[]>([])
  // 发票总数由服务端给（列表只加载最近 200 张），发票号 INV-${total+1} 依赖它
  const [invoiceTotal, setInvoiceTotal] = useState(0)
  const [orders, setOrders] = useState<Order[]>([])
  const [customers, setCustomers] = useState<Customer[]>([])
  const [genOpen, setGenOpen] = useState(false)
  const [selectedCustomerId, setSelectedCustomerId] = useState('')
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([])
  const [generating, setGenerating] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [page, setPage] = useState(1)
  const [sortKey, setSortKey] = useState('invoiceDate')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [statusFilter, setStatusFilter] = useState<Invoice['status'] | ''>('')
  const [groupBy, setGroupBy] = useState('')
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<Set<string>>(new Set())
  const [invoiceDateFrom, setInvoiceDateFrom] = useState('')
  const [invoiceDateTo, setInvoiceDateTo] = useState('')
  const [appliedInvoiceDateRange, setAppliedInvoiceDateRange] = useState<{ from: string; to: string } | null>(null)
  const [dateFilteredInvoices, setDateFilteredInvoices] = useState<Invoice[]>([])
  const [dateFilterTotal, setDateFilterTotal] = useState(0)
  const [dateFilterBusy, setDateFilterBusy] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchPayOpen, setBatchPayOpen] = useState(false)
  const [batchPayAmount, setBatchPayAmount] = useState('')
  const [batchPayDate, setBatchPayDate] = useState(() => {
    const today = new Date()
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  })
  const [batchPayIdempotencyKey, setBatchPayIdempotencyKey] = useState('')
  const [batchPayNote, setBatchPayNote] = useState('')
  const [batchPayJournal, setBatchPayJournal] = useState('BANK')
  const [batchPayJournals, setBatchPayJournals] = useState<Array<{ code: string; name: string }>>([])
  const [sageExporting, setSageExporting] = useState(false)

  async function load() {
    try {
      // 只取最近 200 张。以前这里拉全部 148,285 张（74 MB / 15 秒，且能把服务端内存
      // 推到 1.09 GiB），只为在浏览器里做搜索排序 —— 翻到第 700 页的需求并不存在。
      // total 必须来自服务端：发票号是 `INV-${total+1}`，用前端数组长度会和已有号撞
      // 车（Invoice.name 有唯一约束）。
      const [invPage, rawOrders, rawCustomers] = await Promise.all([
        apiGet<{ data: Record<string, unknown>[]; total: number }>('/api/invoices?page=1&pageSize=200'),
        apiGet<Record<string, unknown>[]>('/api/orders?status=COMPLETED,IN_DELIVERY,WAVE_ASSIGNED,CONFIRMED&include_lines=false'),
        apiGet<Customer[]>('/api/customers'),
      ])
      const normalizedInvoices: Invoice[] = (invPage.data ?? []).map(normalizeInvoice)
      const normalizedOrders: Order[] = rawOrders.map(o => ({
        ...(o as unknown as Order),
        status: (o.status as string).toLowerCase() as Order['status'],
        items: (o.items as Order['items']) ?? [],
      }))
      setInvoices(normalizedInvoices)
      setInvoiceTotal(invPage.total ?? normalizedInvoices.length)
      setOrders(normalizedOrders)
      setCustomers(rawCustomers)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to load data' : '加载数据失败'))
    }
  }

  useEffect(() => { load() }, [])

  // 发票列表在别的 tab 改了之后，切回这个已打开的页面希望看到最新结果
  useRefetchOnFocus([load])

  // 「该客户还没开票的已完成订单」。以前是拿全量发票在前端 some() 判断，现在只把
  // 这个客户的已完成订单 id 发过去精确反查 —— 判断 20 张单的开票状态不必扫全表。
  const [billedOrderIds, setBilledOrderIds] = useState<Set<string>>(new Set())
  const customerCompletedOrders = useMemo(
    () => orders.filter(o => o.restaurantId === selectedCustomerId && o.status === 'completed'),
    [orders, selectedCustomerId],
  )

  useEffect(() => {
    if (!selectedCustomerId || customerCompletedOrders.length === 0) {
      setBilledOrderIds(new Set())
      return
    }
    let cancelled = false
    const ids = customerCompletedOrders.map(o => o.id)
    apiGet<{ id: string; saleOrderIds: string[] }[]>(
      `/api/invoices?slim=1&orderIds=${encodeURIComponent(ids.join(','))}`,
    )
      .then(rows => {
        if (cancelled) return
        setBilledOrderIds(new Set(rows.flatMap(r => r.saleOrderIds ?? [])))
      })
      .catch(() => { if (!cancelled) setBilledOrderIds(new Set()) })
    return () => { cancelled = true }
  }, [selectedCustomerId, customerCompletedOrders])

  const unbilledOrders = customerCompletedOrders.filter(o => !billedOrderIds.has(o.id))

  function toggleOrder(id: string) {
    setSelectedOrderIds(prev =>
      prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
    )
  }

  async function handleGenerate() {
    if (generating) return
    if (!selectedOrderIds.length) {
      toast.error(isEn ? 'Please select at least one order' : '请至少选择一个订单')
      return
    }
    const payload = buildInvoicePayload(selectedOrderIds, orders, customers, invoiceTotal)
    if (!payload) { toast.error(isEn ? 'Failed to generate' : '生成失败'); return }

    setGenerating(true)
    try {
      const created = await apiPost<Invoice>('/api/invoices', payload)
      await load()
      setGenOpen(false)
      setSelectedOrderIds([])
      setSelectedCustomerId('')
      toast.success(isEn ? `Invoice ${created.name} generated` : `发票 ${created.name} 已生成`)
      router.push(`${prefix}/classic/finance/invoices/${created.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to generate invoice' : '生成发票失败'))
    } finally {
      setGenerating(false)
    }
  }

  const { facets, chips, controlPanelProps, clear: clearFacets } = useFacets(fieldsOf(INVOICE_FACET_DEFS, isEn))

  // 一键清除（20261017 客户反馈“清不掉筛选条件”）：本页全是前端 useMemo 过滤，
  // 重置 state 后 filtered 自动重算，无需手动重拉
  function clearAllFilters() {
    setSearchInput('')
    setStatusFilter('')
    setGroupBy('')
    setSortKey('invoiceDate')
    setSortDir('desc')
    setInvoiceDateFrom('')
    setInvoiceDateTo('')
    setAppliedInvoiceDateRange(null)
    setDateFilteredInvoices([])
    setDateFilterTotal(0)
    setSelectedInvoiceIds(new Set())
    clearFacets()
    setPage(1)
  }

  async function applyInvoiceDateFilter(from = invoiceDateFrom, to = invoiceDateTo) {
    if (from && to && from > to) {
      toast.error(isEn ? 'Start date must be before end date' : '开始日期不能晚于结束日期')
      return
    }
    setDateFilterBusy(true)
    setSelectedInvoiceIds(new Set())
    setPage(1)
    try {
      if (!from && !to) {
        setAppliedInvoiceDateRange(null)
        setDateFilteredInvoices([])
        setDateFilterTotal(0)
        return
      }
      const loadPage = async (pageNumber: number) => {
        const params = new URLSearchParams({ page: String(pageNumber), pageSize: '200' })
        if (from) params.set('invoiceDateFrom', from)
        if (to) params.set('invoiceDateTo', to)
        return apiGet<{ data: Record<string, unknown>[]; total: number }>(`/api/invoices?${params}`)
      }
      const first = await loadPage(1)
      const resultLimit = Math.min(first.total ?? first.data.length, 500)
      const pageCount = Math.ceil(resultLimit / 200)
      const rest = await Promise.all(Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) => loadPage(index + 2)))
      const rows = [first, ...rest].flatMap(result => (result.data ?? []).map(normalizeInvoice))
      setDateFilteredInvoices(rows)
      setDateFilterTotal(first.total ?? rows.length)
      setAppliedInvoiceDateRange({ from, to })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (isEn ? 'Date filter failed' : '日期筛选失败'))
    } finally {
      setDateFilterBusy(false)
    }
  }

  // 销售单号分面（20261028）：列表只加载了最近 200 张，SO 号对应的发票可能更早——有这个维度时
  // 向服务端按 ?saleOrder= 拉命中集合作为过滤底表；其它分面 / 状态照常在其上做前端过滤
  const saleOrderTerms = useMemo(
    () => facets.filter(f => f.key === 'saleOrder').map(f => f.value.trim()).filter(Boolean),
    [facets],
  )
  const [soResults, setSoResults] = useState<Invoice[] | null>(null)
  useEffect(() => {
    if (saleOrderTerms.length === 0) { setSoResults(null); return }
    let cancelled = false
    const params = new URLSearchParams({ page: '1', pageSize: '200', saleOrder: saleOrderTerms.join(',') })
    if (appliedInvoiceDateRange?.from) params.set('invoiceDateFrom', appliedInvoiceDateRange.from)
    if (appliedInvoiceDateRange?.to) params.set('invoiceDateTo', appliedInvoiceDateRange.to)
    apiGet<{ data: Record<string, unknown>[] }>(
      `/api/invoices?${params}`,
    )
      .then(r => { if (!cancelled) setSoResults((r.data ?? []).map(normalizeInvoice)) })
      .catch(() => { if (!cancelled) setSoResults(null) })
    return () => { cancelled = true }
  }, [saleOrderTerms, appliedInvoiceDateRange])

  const invoiceRows = saleOrderTerms.length > 0 && soResults
    ? soResults
    : appliedInvoiceDateRange ? dateFilteredInvoices : invoices

  const filtered = useMemo(() => {
    let base = invoiceRows
    if (statusFilter) base = base.filter(inv => inv.status === statusFilter)
    if (searchInput) base = base.filter(inv =>
      inv.name.toLowerCase().includes(searchInput.toLowerCase()) ||
      inv.customerName.toLowerCase().includes(searchInput.toLowerCase()) ||
      (inv.saleOrderCodes ?? []).some(c => c.toLowerCase().includes(searchInput.toLowerCase()))
    )
    // 分面：同维度 OR、跨维度 AND（与服务端类页面同一套语义，见 lib/facet-client.ts）
    base = filterByFacets(base, facets, INVOICE_FACET_DEFS)
    return sortRows(base, sortKey, sortDir)
  }, [invoiceRows, searchInput, statusFilter, sortKey, sortDir, facets])
  const sageExportableFiltered = filtered.filter(inv => inv.status === 'posted' || inv.status === 'paid')

  // 这一页是全量拉取 + 客户端筛选，所以导出走本地模式：导的就是屏幕上这批已筛好的行。
  // 走服务端导出的话，服务端不认识这些客户端筛选条件，会变成「导出全部」。
  const exportAction = useCsvExport({
    columns: invoiceExportColumns(isEn),
    rows: () => filtered,
    filenameZh: '发票',
    filenameEn: 'Invoices',
  })

  async function exportForSage() {
    if (sageExporting) return
    if (selectedInvoices.length === 0) {
      toast.error(isEn ? 'Select invoices to export' : '请先勾选要导出的发票')
      return
    }
    const unsupported = selectedInvoices.find(inv => inv.status !== 'posted' && inv.status !== 'paid')
    if (unsupported) {
      toast.error(isEn
        ? `${unsupported.name} is not posted; Sage export only supports posted or paid invoices`
        : `${unsupported.name} 尚未过账；Sage 导出只支持已过账或已付款发票`)
      return
    }
    setSageExporting(true)
    try {
      const exported = await downloadAuthedFile('/api/invoices/sage-export', 'Sage_Invoices.csv', {
        method: 'POST',
        body: { invoiceIds: selectedInvoices.map(inv => inv.id) },
      })
      toast.success(isEn
        ? `${selectedInvoices.length} Sage invoice(s) exported · Batch ${exported.sageBatchNumber ?? 'created'}`
        : `已导出所选 ${selectedInvoices.length} 张 Sage 发票 · 批次 ${exported.sageBatchNumber ?? '已创建'}`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (isEn ? 'Sage export failed' : 'Sage 导出失败'))
    } finally {
      setSageExporting(false)
    }
  }

  const INVOICE_GB_FIELD: Record<string, keyof Invoice> = {
    customer: 'customerName',
    status: 'status',
    paymentTerms: 'paymentTerms',
  }

  const PAGE_SIZE = 20
  const pageRows = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  const selectedInvoices = invoiceRows.filter(inv => selectedInvoiceIds.has(inv.id))
  const orderedSelectedInvoices = [...selectedInvoices].sort((a, b) =>
    new Date(a.invoiceDate ?? a.createdAt).getTime() - new Date(b.invoiceDate ?? b.createdAt).getTime()
    || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    || a.id.localeCompare(b.id),
  )
  const batchPayPreview = (() => {
    if (!batchPayAmount.trim()) return null
    try {
      return allocateBatchPayment(orderedSelectedInvoices.map(inv => ({
        id: inv.id, name: inv.name, invoiceDate: new Date(inv.invoiceDate ?? inv.createdAt), amountDue: inv.amountDue,
      })), Number(batchPayAmount))
    } catch { return null }
  })()
  const selectedDrafts = selectedInvoices.filter(inv => inv.status === 'draft')
  const canBatchPay = selectedInvoices.length >= 2 && selectedInvoices.every(inv => inv.status === 'posted' && inv.amountDue > 0 && inv.customerId === selectedInvoices[0].customerId)

  async function batchPost() {
    const ids = selectedDrafts.map(inv => inv.id)
    if (!ids.length) return
    if (!confirm(isEn ? `Post ${ids.length} draft invoice(s)? All selected invoices will post together or none will post.` : `确认批量过账 ${ids.length} 张草稿发票？整批要么全部成功，要么全部不执行。`)) return
    setBatchBusy(true)
    try {
      await apiPost('/api/invoices/batch-post', { invoiceIds: ids })
      toast.success(isEn ? `${ids.length} invoices posted` : `${ids.length} 张发票已批量过账`)
      setSelectedInvoiceIds(new Set())
      await load()
    } catch (error) { toast.error(error instanceof Error ? error.message : (isEn ? 'Batch post failed' : '批量过账失败')) }
    finally { setBatchBusy(false) }
  }

  async function batchPay() {
    if (!canBatchPay || !batchPayPreview || !batchPayIdempotencyKey) return
    if (!/^\d{4}-\d{2}-\d{2}$/.test(batchPayDate)) return
    if (Number(batchPayDate.slice(0, 4)) !== new Date().getFullYear() && !window.confirm(isEn
      ? `The payment date is outside the current financial year (${new Date().getFullYear()}). Keep this date?`
      : `收款日期不属于当前财年（${new Date().getFullYear()}），可能录入有误。仍要使用 ${batchPayDate} 吗？`)) return
    setBatchBusy(true)
    try {
      await apiPost('/api/accounting/receipt-handoffs', { invoiceIds: orderedSelectedInvoices.map(inv => inv.id), amount: Number(batchPayAmount), idempotencyKey: batchPayIdempotencyKey, paymentJournalCode: batchPayJournal, paidAt: `${batchPayDate}T00:00:00.000Z`, note: batchPayNote || undefined })
      toast.success(isEn ? `Receipt of €${Number(batchPayAmount).toFixed(2)} handed to accounting A for paper verification` : `已登记实收 €${Number(batchPayAmount).toFixed(2)}，已交会计 A 核对纸单后销账`)
      setBatchPayOpen(false); setBatchPayNote(''); setBatchPayAmount(''); setBatchPayIdempotencyKey(''); setSelectedInvoiceIds(new Set())
      await load()
    } catch (error) { toast.error(error instanceof Error ? error.message : (isEn ? 'Combined payment failed' : '合并收款失败')) }
    finally { setBatchBusy(false) }
  }

  useEffect(() => {
    apiGet<Array<{ code: string; name: string }>>('/api/payments?journals=1').then(setBatchPayJournals).catch(() => {})
  }, [])

  return (
    <div>
      <MyReceiptHandoffs />
      <OdooControlPanel
        breadcrumb={isEn ? ['Finance', 'Invoices'] : ['财务', '发票']}
        permanentActions={[
          { label: isEn ? 'New' : '新建', onClick: () => { setGenOpen(true); setSelectedCustomerId(''); setSelectedOrderIds([]) }, primary: true },
          ...(selectedDrafts.length ? [{ label: batchBusy ? (isEn ? 'Posting…' : '过账中…') : (isEn ? `Post selected (${selectedDrafts.length})` : `批量过账（${selectedDrafts.length}）`), onClick: batchPost, disabled: batchBusy }] : []),
          ...(canBatchPay ? [{ label: isEn ? `Settle selected (${selectedInvoices.length})` : `合并收款（${selectedInvoices.length}）`, onClick: () => { setBatchPayAmount(''); setBatchPayIdempotencyKey(crypto.randomUUID()); setBatchPayOpen(true) }, disabled: batchBusy }] : []),
          ...(selectedInvoiceIds.size ? [{ label: sageExporting ? (isEn ? 'Exporting Sage…' : 'Sage 导出中…') : (isEn ? `Export selected for Sage (${selectedInvoiceIds.size})` : `导出所选到 Sage（${selectedInvoiceIds.size}）`), onClick: exportForSage, disabled: sageExporting }] : []),
          exportAction,
        ]}
        searchValue={searchInput}
        onSearch={v => { setSearchInput(v); setPage(1) }}
        onSearchSubmit={() => setPage(1)}
        {...controlPanelProps}
        activeFilters={[
          ...chips,
          ...(statusFilter ? [{ label: isEn ? `Status: ${STATUS_LABEL[statusFilter]}` : `状态：${STATUS_LABEL[statusFilter]}`, onRemove: () => setStatusFilter('') }] : []),
        ]}
        filterOptions={[
          { label: isEn ? 'Draft' : '草稿', value: 'draft' },
          { label: isEn ? 'Posted' : '已确认', value: 'posted' },
          { label: isEn ? 'Paid' : '已付款', value: 'paid' },
          { label: isEn ? 'Cancelled' : '已取消', value: 'cancelled' },
          { label: isEn ? 'Superseded' : '已换开新票', value: 'superseded' },
        ]}
        onFilterSelect={v => { setStatusFilter(prev => prev === v ? '' : v as Invoice['status']); setPage(1) }}
        groupByOptions={[
          { label: isEn ? 'Customer' : '客户', value: 'customer' },
          { label: isEn ? 'Status' : '状态', value: 'status' },
          { label: isEn ? 'Payment Terms' : '结款方式', value: 'paymentTerms' },
        ]}
        groupByValue={groupBy}
        onGroupByChange={v => setGroupBy(prev => prev === v ? '' : v)}
        favouriteState={{ searchInput, statusFilter, groupBy }}
        onFavouriteApply={s => {
          setSearchInput(String(s.searchInput ?? ''))
          setStatusFilter((s.statusFilter as Invoice['status']) ?? '')
          setGroupBy(String(s.groupBy ?? ''))
          setPage(1)
        }}
        storageKey="classic_invoices_favs"
        onClearAll={clearAllFilters}
        total={filtered.length}
        page={page}
        pageSize={PAGE_SIZE}
        onPageChange={setPage}
      />
      <div className="mx-4 mt-4 flex flex-wrap items-end gap-3 rounded border border-gray-200 bg-white px-4 py-3">
        <div className="text-sm font-medium text-gray-700">{isEn ? 'Invoice created date' : '发票创建日期'}</div>
        <label className="flex items-center gap-2 text-sm text-gray-600">
          {isEn ? 'From' : '从'}
          <input type="date" value={invoiceDateFrom} onChange={e => setInvoiceDateFrom(e.target.value)} className="rounded border border-gray-300 px-2 py-1.5 text-sm" />
        </label>
        <label className="flex items-center gap-2 text-sm text-gray-600">
          {isEn ? 'To' : '至'}
          <input type="date" value={invoiceDateTo} onChange={e => setInvoiceDateTo(e.target.value)} className="rounded border border-gray-300 px-2 py-1.5 text-sm" />
        </label>
        <Button onClick={() => applyInvoiceDateFilter()} disabled={dateFilterBusy}>
          {dateFilterBusy ? (isEn ? 'Filtering…' : '筛选中…') : (isEn ? 'Filter' : '筛选')}
        </Button>
        {(appliedInvoiceDateRange || invoiceDateFrom || invoiceDateTo) && (
          <Button variant="outline" onClick={() => { setInvoiceDateFrom(''); setInvoiceDateTo(''); void applyInvoiceDateFilter('', '') }} disabled={dateFilterBusy}>
            {isEn ? 'Clear dates' : '清除日期'}
          </Button>
        )}
        {appliedInvoiceDateRange && (
          <span className="text-xs text-gray-500">
            {isEn ? `${dateFilterTotal} invoices matched` : `筛出 ${dateFilterTotal} 张发票`}
            {dateFilterTotal > dateFilteredInvoices.length && ` · ${isEn ? `showing ${dateFilteredInvoices.length}; narrow the range to export all` : `当前显示 ${dateFilteredInvoices.length} 张，请缩小日期范围后导出全部`}`}
          </span>
        )}
        {appliedInvoiceDateRange && sageExportableFiltered.length > 0 && (
          <Button variant="outline" onClick={() => setSelectedInvoiceIds(new Set(sageExportableFiltered.map(inv => inv.id)))}>
            {isEn ? `Select Sage-ready invoices (${sageExportableFiltered.length})` : `全选可导出发票（${sageExportableFiltered.length}）`}
          </Button>
        )}
      </div>
      <div className="p-4">
        <div className="bg-white border border-gray-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead style={{ background: '#f3eff5', borderBottom: '1px solid #ddd' }}>
              <tr>
                <th className="px-3 py-3"><input type="checkbox" checked={pageRows.length > 0 && pageRows.every(inv => selectedInvoiceIds.has(inv.id))} onChange={e => setSelectedInvoiceIds(prev => { const next = new Set(prev); for (const inv of pageRows) e.target.checked ? next.add(inv.id) : next.delete(inv.id); return next })} aria-label={isEn ? 'Select current page' : '选择当前页'} /></th>
                <SortTh sk="name" cur={sortKey} dir={sortDir} label={isEn ? 'Invoice No.' : '发票号'} onClick={k => { if (k === sortKey) setSortDir(d => d === 'asc' ? 'desc' : 'asc'); else { setSortKey(k); setSortDir('asc') } }} />
                <th className="text-left px-4 py-3 font-medium text-gray-600">{isEn ? 'Sales Orders' : '销售单号'}</th>
                <SortTh sk="customerName" cur={sortKey} dir={sortDir} label={isEn ? 'Customer' : '客户'} onClick={k => { if (k === sortKey) setSortDir(d => d === 'asc' ? 'desc' : 'asc'); else { setSortKey(k); setSortDir('asc') } }} />
                <th className="text-center px-4 py-3 font-medium text-gray-600">{isEn ? 'Status' : '状态'}</th>
                <SortTh sk="totalIncTax" cur={sortKey} dir={sortDir} label={isEn ? 'Total (incl. tax)' : '含税总额'} align="right" onClick={k => { if (k === sortKey) setSortDir(d => d === 'asc' ? 'desc' : 'asc'); else { setSortKey(k); setSortDir('asc') } }} />
                <SortTh sk="amountDue" cur={sortKey} dir={sortDir} label={isEn ? 'Amount Due' : '待收款'} align="right" onClick={k => { if (k === sortKey) setSortDir(d => d === 'asc' ? 'desc' : 'asc'); else { setSortKey(k); setSortDir('asc') } }} />
                <th className="text-center px-4 py-3 font-medium text-gray-600">{isEn ? 'Payment Terms' : '结款方式'}</th>
                <SortTh sk="invoiceDate" cur={sortKey} dir={sortDir} label={isEn ? 'Invoice Date' : '发票日期'} align="center" onClick={k => { if (k === sortKey) setSortDir(d => d === 'asc' ? 'desc' : 'asc'); else { setSortKey(k); setSortDir('asc') } }} />
                <th className="text-center px-4 py-3 font-medium text-gray-600">{isEn ? 'Actions' : '操作'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={10} className="text-center py-12 text-gray-400">
                    {isEn ? 'No invoices yet. Click "New" to generate one from completed orders.' : '暂无发票，点击「生成发票」从已完成订单创建'}
                  </td>
                </tr>
              )}
              {(() => {
                const field = INVOICE_GB_FIELD[groupBy]
                if (!groupBy || !field || pageRows.length === 0) {
                  return pageRows.map(inv => (
                    <InvoiceRow key={inv.id} inv={inv} locale={locale} isEn={isEn} selected={selectedInvoiceIds.has(inv.id)} onSelect={checked => setSelectedInvoiceIds(prev => { const next = new Set(prev); checked ? next.add(inv.id) : next.delete(inv.id); return next })} onClick={() => router.push(`${prefix}/classic/finance/invoices/${inv.id}`)} />
                  ))
                }
                const groups = new Map<string, Invoice[]>()
                for (const inv of pageRows) {
                  const key = String(inv[field] ?? '')
                  if (!groups.has(key)) groups.set(key, [])
                  groups.get(key)!.push(inv)
                }
                return Array.from(groups.entries()).flatMap(([key, groupInvs]) => [
                  <tr key={`__group__${key}`} style={{ background: '#f5f0f7', borderBottom: '2px solid #d4b8d0' }}>
                    <td colSpan={10} className="px-3 py-1.5 font-semibold text-sm" style={{ color: '#6d4a66' }}>
                      {groupBy === 'status' ? STATUS_LABEL[key as Invoice['status']] ?? key
                        : groupBy === 'paymentTerms' ? PAYMENT_LABELS[key] ?? key
                        : key || (isEn ? '(empty)' : '（空）')}
                      {' '}<span className="font-normal text-xs ml-1" style={{ color: '#a07898' }}>({groupInvs.length})</span>
                    </td>
                  </tr>,
                  ...groupInvs.map(inv => (
                    <InvoiceRow key={inv.id} inv={inv} locale={locale} isEn={isEn} selected={selectedInvoiceIds.has(inv.id)} onSelect={checked => setSelectedInvoiceIds(prev => { const next = new Set(prev); checked ? next.add(inv.id) : next.delete(inv.id); return next })} onClick={() => router.push(`${prefix}/classic/finance/invoices/${inv.id}`)} />
                  )),
                ])
              })()}
            </tbody>
          </table>
        </div>
        <Pagination page={page} totalPages={Math.ceil(filtered.length / PAGE_SIZE)} onPageChange={setPage} />
      </div>

      <Dialog open={genOpen} onOpenChange={setGenOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{isEn ? 'Generate Invoice from Orders' : '从订单生成发票'}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <label className="text-sm font-medium text-gray-700">{isEn ? 'Select Customer' : '选择客户'}</label>
              <SearchableDropdown
                className="mt-1"
                options={[{ value: '', label: isEn ? 'Please select a customer...' : '请选择客户...' }, ...customers.map(c => ({ value: c.id, label: c.name }))]}
                value={selectedCustomerId}
                onChange={v => { setSelectedCustomerId(v); setSelectedOrderIds([]) }}
                placeholder={isEn ? 'Please select a customer...' : '请选择客户...'}
                searchPlaceholder={isEn ? 'Search customer…' : '搜索客户…'}
              />
            </div>

            {selectedCustomerId && (
              <div>
                <label className="text-sm font-medium text-gray-700">
                  {isEn
                    ? `Select uninvoiced completed orders (${unbilledOrders.length} available)`
                    : `选择未开票的已完成订单（${unbilledOrders.length} 个可选）`}
                </label>
                {unbilledOrders.length === 0 ? (
                  <p className="mt-2 text-sm text-gray-400">{isEn ? 'This customer has no uninvoiced completed orders' : '该客户暂无未开票的已完成订单'}</p>
                ) : (
                  <div className="mt-2 space-y-2 max-h-60 overflow-y-auto border border-gray-200 rounded-lg p-2">
                    {unbilledOrders.map(o => (
                      <label key={o.id} className="flex items-center gap-3 p-2 rounded hover:bg-gray-50 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={selectedOrderIds.includes(o.id)}
                          onChange={() => toggleOrder(o.id)}
                          className="w-4 h-4 accent-[#875A7B]"
                        />
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-gray-800">{o.id.slice(-8)}</p>
                          <p className="text-xs text-gray-500">
                            {new Date(o.createdAt).toLocaleDateString('en-GB')} · {isEn ? `${o.items.length} items` : `${o.items.length} 种商品`}
                          </p>
                        </div>
                        <span className="text-sm font-medium text-orange-600">€{o.totalAmount.toFixed(2)}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setGenOpen(false)} disabled={generating}>{isEn ? 'Cancel' : '取消'}</Button>
            <Button
              disabled={selectedOrderIds.length === 0 || generating}
              onClick={handleGenerate}
              style={{ background: '#875A7B', borderColor: '#875A7B' }}
              className="text-white hover:opacity-90"
            >
              {generating ? (isEn ? 'Generating…' : '生成中…') : (isEn ? 'Generate Invoice' : '生成发票')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={batchPayOpen} onOpenChange={open => { if (!batchBusy) setBatchPayOpen(open) }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>{isEn ? `One monthly receipt for ${selectedInvoices.length} invoices` : `本月一笔收款 · ${selectedInvoices.length} 张发票`}</DialogTitle></DialogHeader>
          <div className="space-y-3 py-2">
            <p className="text-sm text-gray-600">{selectedInvoices[0]?.customerName} · {isEn ? 'Selected invoices total due' : '所选发票未结总额'}: €{selectedInvoices.reduce((sum, inv) => sum + inv.amountDue, 0).toFixed(2)}</p>
            <div className="grid gap-1">
              <label htmlFor="batch-received-amount" className="text-sm font-medium">{isEn ? 'Amount received (€)' : '本次实收金额（€）'} <span className="text-red-600">*</span></label>
              <input id="batch-received-amount" type="number" min="0.01" step="0.01" inputMode="decimal" required value={batchPayAmount} onChange={e => setBatchPayAmount(e.target.value)} placeholder="0.00" className="w-full border rounded px-3 py-2 text-sm" />
            </div>
            <div className="grid gap-1">
              <label htmlFor="batch-payment-date" className="text-sm font-medium">{isEn ? 'Payment date' : '收款日期'}</label>
              <input id="batch-payment-date" type="date" required value={batchPayDate} onChange={e => setBatchPayDate(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" />
            </div>
            <div className="max-h-56 overflow-y-auto rounded border divide-y">
              <div className="grid grid-cols-[1fr_auto_auto_auto] gap-3 bg-gray-50 px-3 py-2 text-xs font-medium text-gray-600">
                <span>{isEn ? 'Invoice (oldest first)' : '发票（旧账优先）'}</span><span>{isEn ? 'Due' : '原欠款'}</span><span>{isEn ? 'Allocated' : '本次抵扣'}</span><span>{isEn ? 'Remaining' : '收款后余额'}</span>
              </div>
              {orderedSelectedInvoices.map(inv => {
                const allocation = batchPayPreview?.allocations.find(item => item.id === inv.id)
                return <div key={inv.id} className="grid grid-cols-[1fr_auto_auto_auto] gap-3 px-3 py-2 text-sm items-center">
                  <span>{inv.name} · {formatDateOnly(inv.invoiceDate)}{inv.saleOrderCodes?.length ? ` · ${inv.saleOrderCodes.join(', ')}` : ''}</span>
                  <span>€{inv.amountDue.toFixed(2)}</span><span>€{(allocation?.allocated ?? 0).toFixed(2)}</span><span>€{(allocation?.remaining ?? inv.amountDue).toFixed(2)}</span>
                </div>
              })}
            </div>
            {batchPayAmount.trim() && !batchPayPreview && <p role="alert" className="text-sm text-red-700">{isEn ? 'Enter a positive amount with up to two decimal places.' : '请输入大于 0 且最多两位小数的金额。'}</p>}
            {batchPayPreview && <div className="rounded bg-gray-50 px-3 py-2 text-sm space-y-1">
              <div className="flex justify-between"><span>{isEn ? 'Amount received' : '本次实收'}</span><strong>€{batchPayPreview.receivedAmount.toFixed(2)}</strong></div>
              {batchPayPreview.prepaymentAmount > 0 && <div className="flex justify-between text-amber-800"><span>{isEn ? 'Added to customer prepayment balance' : '转入客户预存款'}</span><strong>€{batchPayPreview.prepaymentAmount.toFixed(2)}</strong></div>}
            </div>}
            <select value={batchPayJournal} onChange={e => setBatchPayJournal(e.target.value)} className="w-full border rounded px-3 py-2 text-sm">
              {batchPayJournals.map(j => <option key={j.code} value={j.code}>{j.name}</option>)}
            </select>
            <input value={batchPayNote} onChange={e => setBatchPayNote(e.target.value)} placeholder={isEn ? 'Receipt reference / note (optional)' : '收款参考号 / 备注（可选）'} className="w-full border rounded px-3 py-2 text-sm" />
            <p className="text-xs text-gray-500">{isEn ? 'Records the received amount and hands the selected invoice/order slips to accounting A. A verifies the papers before the receipt is allocated; any excess becomes customer prepayment.' : '登记本次实收，并把所选发票和销售单据交给会计 A；A 核对纸单后才分配收款，超出欠款的部分转为客户预收款。'}</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBatchPayOpen(false)} disabled={batchBusy}>{isEn ? 'Cancel' : '取消'}</Button>
            <Button onClick={batchPay} disabled={batchBusy || !batchPayJournal || !batchPayPreview} style={{ background: '#875A7B' }} className="text-white">{batchBusy ? (isEn ? 'Processing…' : '处理中…') : (isEn ? `Confirm receipt €${batchPayPreview?.receivedAmount.toFixed(2) ?? '0.00'}` : `确认收款 €${batchPayPreview?.receivedAmount.toFixed(2) ?? '0.00'}`)}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
