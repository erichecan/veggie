'use client'
import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import Link from 'next/link'
import ReceiptManifestBoard from '@/components/accounting/ReceiptManifestBoard'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { apiGet, apiPost } from '@/lib/api'
import { openAuthedPdf } from '@/lib/print/open-pdf'
import type { Order } from '@/lib/types'
import type { ReturnRow } from '@/lib/accounting/returns'
import type { GoodsReturnFlag } from '@/lib/accounting/goods-return-flags'
import { SearchableDropdown } from '@/components/shared/searchable-dropdown'
import { SortTh, sortRows, type SortDir } from '@/components/shared/sort-th'
import { DatePicker } from '@/components/ui/date-picker'

const ACCENT = '#875A7B'
const TIME_TEXT: Record<string, string> = { am: '上午', pm: '下午' }

function awaitsReturnReview(row: ReturnRow) {
  return row.goodsReturn?.stage === 'warehouse_pending' || row.goodsReturn?.stage === 'sales_pending'
}

type SortKey = 'code' | 'deliveryDate' | 'restaurantName' | 'timeOfDay' | 'driver' | 'amount' | 'paymentMethod' | 'returnStatus' | 'scanOrder' | 'daysOut'
type CardKey = 'open' | 'returned' | 'issue' | 'pending' | 'cashPending' | 'pendingConfirm'

interface ReturnsSummary {
  pending: number
  issue: number
  returned: number
  openAmount: number
  cashOpenAmount: number
  oldestDays: number
  byDriver: Array<{ driver: string; count: number; amount: number; cash: number; oldestDays: number }>
  drivers: string[]
}

interface ReturnsResponse { today: string; floor: string; rows: ReturnRow[]; summary: ReturnsSummary }
interface DraftCreditNoteRow {
  id: string
  name: string
  customerName: string
  totalIncTax: number | string
  createdAt: string
  lines: Array<{ sourceOrderCode?: string | null }>
}

const isCash = (r: { paymentMethod: string }) => r.paymentMethod.toUpperCase() === 'CASH'

function PaymentTermBadge({ term }: { term: string | null }) {
  const normalized = (term ?? '').trim().toLowerCase()
  const badges: Record<string, { icon: string; label: string; className: string }> = {
    cash: { icon: '💵', label: '现付客户', className: 'bg-rose-50 text-rose-700 border-rose-200' },
    cod: { icon: '💵', label: '货到付款', className: 'bg-rose-50 text-rose-700 border-rose-200' },
    weekly: { icon: '📅', label: '周结客户', className: 'bg-sky-50 text-sky-700 border-sky-200' },
    biweekly: { icon: '📅', label: '双周结', className: 'bg-sky-50 text-sky-700 border-sky-200' },
    monthly: { icon: '🗓️', label: '月结客户', className: 'bg-violet-50 text-violet-700 border-violet-200' },
    bimonthly: { icon: '🗓️', label: '双月结', className: 'bg-violet-50 text-violet-700 border-violet-200' },
  }
  const key = /bi.?weekly|双周/.test(normalized) ? 'biweekly'
    : /bi.?monthly|双月/.test(normalized) ? 'bimonthly'
      : /weekly|周结/.test(normalized) ? 'weekly'
        : /monthly|月结/.test(normalized) ? 'monthly'
          : /cash|cod|immediate|现付|现金/.test(normalized) ? 'cash' : normalized
  const badge = badges[key]
  if (!term) return <span className="text-[10px] text-gray-400">账期未设置</span>
  return <span title={`客户结算类型：${term}`} className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] leading-none ${badge?.className ?? 'bg-gray-50 text-gray-600 border-gray-200'}`}>
    <span aria-hidden="true">{badge?.icon ?? '📄'}</span>{badge?.label ?? term}
  </span>
}

function CreditNoteIndicators({ row }: { row: ReturnRow }) {
  if (!row.creditNotes.length) return null
  return <div className="mt-1 space-y-0.5 text-left">{row.creditNotes.map(note => {
    const applied = note.appliedAmount > 0.005
    const statusLabel: Record<string, string> = { DRAFT: '草稿', CONFIRMED: '已确认', APPLIED: '已处理', SETTLED: '已结清' }
    return <div key={note.name} className={`text-[10px] ${applied ? 'text-blue-700' : 'text-amber-700'}`} title={applied ? '已抵扣金额已计入核销金额' : '该贷记单尚未抵扣到发票'}>
      {applied ? '↘' : '◷'} {note.name} · 额度 €{note.amount.toFixed(2)} · 已抵 €{note.appliedAmount.toFixed(2)} · {statusLabel[note.status] ?? note.status}
    </div>
  })}</div>
}

/**
 * 会计核销页「单」板块。
 * 20261021 改造（客户：「列表要一直在，看得出还有多少单司机送出去了还没回来核销」）：
 *   - 原来只看「今天送货日期」的单，当天没送货就是空的，前几天没回的单只能去最底下折叠的「查漏单」里翻；
 *     还把已确认/已排波次（货根本没出仓）的单也算成「未回」。
 *   - 现在：「待核销」tab = 所有已出发（配送中/已完成/已锁定）、还没核销的单，不限日期；刚核销的在这里留 24 小时；
 *     「已核销」tab = 全部已核销，可按司机 / 送货日期筛选、按单号/客户搜索。数据见 lib/accounting/returns.ts。
 *   - 未核销清单可按日期或按司机分组打印（服务端 PDF：/api/print/returns-pdf）。
 * 两步核销不变：扫中先标记「待确认」，会计再点「确认核销」才落库；单据有问题点「退回核实」写明原因。
 */
export function WriteOffBoard({ businessDate }: { businessDate: string | null }) {
  const [tab, setTab] = useState<'open' | 'returned'>('open')
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  return (
    <div className="space-y-4">
      <DraftCreditNotesPanel isEn={isEn} href={`${prefix}/classic/operator/credit-notes`} />
      <div className="flex gap-1 border-b border-gray-200">
        {([['open', '待核销'], ['returned', '已核销']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)} data-testid={`writeoff-tab-${k}`}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${tab === k ? 'text-gray-900' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
            style={tab === k ? { borderColor: ACCENT, color: ACCENT } : {}}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'open' ? <OpenReturns businessDate={businessDate} /> : <ReturnedList />}
    </div>
  )
}

function DraftCreditNotesPanel({ isEn, href }: { isEn: boolean; href: string }) {
  const [notes, setNotes] = useState<DraftCreditNoteRow[]>([])
  const [loading, setLoading] = useState(true)
  const load = useCallback(async () => {
    try {
      setNotes(await apiGet<DraftCreditNoteRow[]>('/api/credit-notes?status=DRAFT'))
    } catch {
      // The main order write-off flow remains available if the user lacks credit-note access.
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [load])

  if (loading || notes.length === 0) return null
  const drafts = notes.slice(0, 6)
  return (
    <section className="rounded border border-amber-200 bg-amber-50 px-4 py-3" data-testid="draft-credit-notes">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold text-amber-900">{isEn ? `Draft credit notes to review (${notes.length})` : `待会计处理的草稿贷记单（${notes.length}）`}</h2>
          <p className="mt-0.5 text-xs text-amber-800">{isEn ? 'Approve pending Sales credit requests from CN Requests. Confirm generated drafts before applying credit to invoices or issuing refunds.' : '请先在“贷记申请”审核销售及历史退货申请；批准后生成草稿，确认后再抵扣发票或退款。'}</p>
        </div>
        <Link href={href} className="rounded border border-amber-300 bg-white px-3 py-1.5 text-sm font-medium text-amber-900 hover:bg-amber-100">
          {isEn ? 'Review credit notes' : '查看并处理'} →
        </Link>
      </div>
      <div className="mt-3 divide-y divide-amber-200/70">
        {drafts.map(note => {
          const orderCodes = [...new Set(note.lines.map(line => line.sourceOrderCode).filter(Boolean))]
          return (
            <div key={note.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <div className="min-w-0">
                <span className="font-mono font-medium text-amber-950">{note.name}</span>
                <span className="mx-2 text-amber-700">{note.customerName}</span>
                {orderCodes.length > 0 && <span className="text-xs text-amber-800">{isEn ? 'Order' : '订单'} {orderCodes.join(', ')}</span>}
              </div>
              <span className="font-semibold text-amber-950">€{Number(note.totalIncTax).toFixed(2)}</span>
            </div>
          )
        })}
        {notes.length > drafts.length && <div className="pt-2 text-xs text-amber-800">{isEn ? `and ${notes.length - drafts.length} more…` : `另有 ${notes.length - drafts.length} 张…`}</div>}
      </div>
    </section>
  )
}

function OpenReturns({ businessDate }: { businessDate: string | null }) {
  const [data, setData] = useState<ReturnsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [filterDriver, setFilterDriver] = useState('')
  const [filterTime, setFilterTime] = useState('')
  const [filterPayment, setFilterPayment] = useState('')
  const [filterStatus, setFilterStatus] = useState<'all' | 'PENDING' | 'RETURNED' | 'ISSUE'>('all')
  const [printGroup, setPrintGroup] = useState<'date' | 'driver'>('date')
  const [bulkLoading, setBulkLoading] = useState(false)
  const [invoiceLoading, setInvoiceLoading] = useState(false)
  const [scanInput, setScanInput] = useState('')
  const [scanSearching, setScanSearching] = useState(false)
  const [scanMsg, setScanMsg] = useState<{ type: 'ok' | 'err' | 'warn'; text: string } | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [sortKey, setSortKey] = useState<SortKey>('scanOrder')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [flashId, setFlashId] = useState<string | null>(null)
  const [activeCard, setActiveCard] = useState<CardKey | null>(null)
  const [driverSummaryExpanded, setDriverSummaryExpanded] = useState(false)
  const [issueMode, setIssueMode] = useState<'batch' | string | null>(null)
  const [issueNote, setIssueNote] = useState('')
  const scanSeqCounter = useRef(0)
  const [scanSeq, setScanSeq] = useState<Record<string, number>>({})
  const rowRefs = useRef<Record<string, HTMLTableRowElement | null>>({})
  const tableRef = useRef<HTMLDivElement>(null)

  // 日期区间走服务端（送货日期）；司机/上午下午/付款方式/状态在已拉回的待核销单上筛——这批单量不大
  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const p = new URLSearchParams({ tab: 'open' })
      if (from) p.set('from', from)
      if (to) p.set('to', to)
      setData(await apiGet<ReturnsResponse>(`/api/accounting/returns?${p}`))
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [from, to])

  useEffect(() => { load() }, [load])

  const rows = useMemo(() => data?.rows ?? [], [data])
  const today = data?.today ?? businessDate

  function markScanned(ids: string[]) {
    setScanSeq(prev => {
      let changed = false
      const next = { ...prev }
      for (const id of ids) {
        if (!(id in next)) { scanSeqCounter.current += 1; next[id] = scanSeqCounter.current; changed = true }
      }
      return changed ? next : prev
    })
  }

  function flashRow(id: string) {
    setFlashId(id)
    setTimeout(() => setFlashId(null), 1400)
    setTimeout(() => rowRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 30)
  }

  // 连续扫码时上一条提示的计时器不能把新提示提前清掉
  const msgTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  function flash(type: 'ok' | 'err' | 'warn', text: string, ms = 4500) {
    setScanMsg({ type, text })
    if (msgTimer.current) clearTimeout(msgTimer.current)
    msgTimer.current = setTimeout(() => setScanMsg(null), ms)
  }

  function selectFound(target: ReturnRow) {
    if (target.returnStatus === 'RETURNED') flash('warn', `${target.code} 已经核销过了`)
    else if (target.returnStatus === 'ISSUE') flash('warn', `${target.code} 之前标记了「有问题」，请电话联系销售处理`)
    else if (awaitsReturnReview(target)) {
      markScanned([target.id])
      flash('warn', `${target.code} 的退货尚待审核，请电话联系处理人`)
    } else {
      setSelected(prev => new Set(prev).add(target.id))
      markScanned([target.id])
      flash('ok', `✅ ${target.code} 已标记待确认`)
    }
    flashRow(target.id)
  }

  async function handleScan(e: React.FormEvent) {
    e.preventDefault()
    const code = scanInput.trim()
    if (!code) return
    const codeUpper = code.toUpperCase()
    const local = rows.find(o => o.code?.toUpperCase() === codeUpper)
    if (local) {
      // 扫中的单如果被下拉筛选挡住了，清掉筛选让它露出来
      setFilterDriver(''); setFilterTime(''); setFilterPayment(''); setFilterStatus('all'); setActiveCard(null)
      if (local.returnStatus !== 'RETURNED') {
        setScanSearching(true)
        try {
          const result = await apiPost<{ scanned: boolean; manifestFound: boolean }>('/api/accounting/receipt-manifests', { action: 'scan_order', orderId: local.id })
          if (!result.manifestFound) {
            markScanned([local.id])
            selectFound({ ...local, receiptExpected: false, receiptScanned: false })
            flash('warn', `${local.code} 未列入应回清单；系统没有可登记的签收扫码记录`, 6000)
          } else if (!result.scanned) {
            flashRow(local.id)
            flash('err', `${local.code} 扫码记录失败，请刷新后重试`, 6000)
          } else {
            selectFound({ ...local, receiptExpected: true, receiptScanned: true })
            await load()
          }
        } catch (err) {
          flash('err', err instanceof Error ? err.message : '扫码记录失败', 5000)
        } finally {
          setScanSearching(false)
          setScanInput('')
        }
        return
      }
      selectFound(local)
      setScanInput('')
      return
    }
    // 待核销里没有：要么已经核销超过 24 小时，要么货还没出仓，要么单号不存在——分别告诉会计
    setScanSearching(true)
    try {
      const done = await apiGet<ReturnsResponse>(`/api/accounting/returns?tab=returned&q=${encodeURIComponent(code)}`)
      const hit = done.rows.find(r => r.code?.toUpperCase() === codeUpper)
      if (hit) {
        flash('warn', `${hit.code} 已于 ${hit.returnConfirmedAt ? new Date(hit.returnConfirmedAt).toLocaleString('en-GB') : '之前'} 核销（见「已核销」tab）`)
      } else {
        const list = await apiGet<Order[]>(`/api/orders?include_lines=false&colCode=${encodeURIComponent(code)}&limit=5`)
        const exact = (list ?? []).find(o => o.code?.toUpperCase() === codeUpper)
        if (exact) flash('warn', `${exact.code} 当前状态「${exact.status}」，货还没出仓，不在核销范围`)
        else flash('err', `找不到订单：${code}`, 3500)
      }
    } catch (err) {
      flash('err', err instanceof Error ? err.message : '查询失败', 3500)
    } finally {
      setScanSearching(false)
      setScanInput('')
    }
  }

  function toggle(id: string) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function applyStatus(ids: string[], status: 'PENDING' | 'RETURNED' | 'ISSUE', note?: string) {
    if (ids.length === 0) return
    setBulkLoading(true)
    try {
      await apiPost('/api/orders/bulk', { ids, action: 'mark_returned', status, note })
      setSelected(prev => { const next = new Set(prev); ids.forEach(id => next.delete(id)); return next })
      setIssueMode(null)
      setIssueNote('')
      await load()
    } catch (e) {
      alert(e instanceof Error ? e.message : '操作失败，请重试')
    } finally {
      setBulkLoading(false)
    }
  }

  async function generateInvoices(ids: string[]) {
    if (ids.length === 0) return
    setInvoiceLoading(true)
    try {
      const r = await apiPost<{
        total: number
        created: Array<{ code: string; invoiceId: string }>
        skipped: Array<{ code: string; reason: string }>
        failed: Array<{ code: string; error: string }>
      }>('/api/accounting/returns/bulk-invoice', { ids })
      const parts = [`成功生成 ${r.created.length} 张`]
      if (r.skipped.length) parts.push(`跳过 ${r.skipped.length} 张（已开过票/无可开票数量）`)
      if (r.failed.length) parts.push(`失败 ${r.failed.length} 张`)
      flash(r.failed.length ? 'warn' : 'ok', parts.join('，'), 6000)
    } catch (e) {
      alert(e instanceof Error ? e.message : '批量生成发票失败，请重试')
    } finally {
      setInvoiceLoading(false)
    }
  }

  function submitIssue() {
    const ids = issueMode === 'batch' ? [...selected] : issueMode ? [issueMode] : []
    if (!issueNote.trim()) return
    applyStatus(ids, 'ISSUE', issueNote.trim())
  }

  const visible = rows.filter(o => {
    if (scanInput.trim() && !o.code?.toUpperCase().includes(scanInput.trim().toUpperCase())
      && !o.restaurantName.toUpperCase().includes(scanInput.trim().toUpperCase())) return false
    if (filterDriver && (o.driver || '未分配') !== filterDriver) return false
    if (filterTime && o.timeOfDay !== filterTime) return false
    if (filterPayment && o.paymentMethod.toUpperCase() !== filterPayment) return false
    if (filterStatus !== 'all' && o.returnStatus !== filterStatus) return false
    if (activeCard === 'pendingConfirm' && !selected.has(o.id)) return false
    return true
  })

  const s = data?.summary
  const openCount = (s?.pending ?? 0) + (s?.issue ?? 0)

  function applyCardFilter(key: CardKey) {
    if (activeCard === key) { setActiveCard(null); setFilterStatus('all'); setFilterPayment(''); return }
    setActiveCard(key)
    setFilterPayment('')
    if (key === 'open') setFilterStatus('all')
    else if (key === 'returned') setFilterStatus('RETURNED')
    else if (key === 'issue') setFilterStatus('ISSUE')
    else if (key === 'pending') setFilterStatus('PENDING')
    else if (key === 'cashPending') { setFilterStatus('PENDING'); setFilterPayment('CASH') }
    else setFilterStatus('all')
    setTimeout(() => tableRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
  }

  const withScan = useMemo(() => visible.map(o => ({ ...o, scanOrder: scanSeq[o.id] })), [visible, scanSeq])
  const sorted = sortKey === 'scanOrder'
    ? [...withScan].sort((a, b) => {
        const aScanned = a.scanOrder != null
        const bScanned = b.scanOrder != null
        if (aScanned !== bScanned) return aScanned ? -1 : 1
        if (aScanned && bScanned && a.scanOrder !== b.scanOrder) return a.scanOrder! - b.scanOrder!
        const dateCompare = String(a.deliveryDate ?? '').localeCompare(String(b.deliveryDate ?? ''))
        return dateCompare || String(a.code ?? '').localeCompare(String(b.code ?? ''))
      })
    : sortRows(withScan, sortKey, sortDir)

  function toggleSort(k: SortKey) {
    if (sortKey === k) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortKey(k); setSortDir('asc') }
  }

  const selectableIds = sorted.filter(o => o.returnStatus === 'PENDING' && !awaitsReturnReview(o)).map(o => o.id)
  const visibleSelectedCount = visible.filter(o => selected.has(o.id)).length
  const allVisibleSelected = selectableIds.length > 0 && selectableIds.every(id => selected.has(id))
  const selectedUnscannedCount = [...selected].filter(id => {
    const row = rows.find(candidate => candidate.id === id)
    return !row || (row.receiptExpected && !row.receiptScanned)
  }).length
  const selectedHasUnscanned = selectedUnscannedCount > 0

  function openPrint() {
    const p = new URLSearchParams({ groupBy: printGroup })
    if (from) p.set('from', from)
    if (to) p.set('to', to)
    if (filterDriver && filterDriver !== '未分配') p.set('driver', filterDriver)
    if (filterTime) p.set('timeOfDay', filterTime)
    if (filterPayment) p.set('payment', filterPayment)
    p.set('status', filterStatus === 'PENDING' || filterStatus === 'ISSUE' ? filterStatus : 'PENDING,ISSUE')
    // 服务端 PDF，与送货单 / 日报同一套打印模板（20261021 客户：打印要符合整体模板风格）
    openAuthedPdf(`/api/print/returns-pdf?${p}`).catch(e => alert(e instanceof Error ? e.message : '生成打印失败'))
  }

  return (
    <div className="space-y-4">
      <ReceiptManifestBoard onReconciled={load} />
      <div className="grid grid-cols-6 gap-3">
        <StatCard label="未核销合计" value={openCount} sub={s ? `€${s.openAmount.toFixed(2)}${s.oldestDays ? ` · 最久 ${s.oldestDays} 天` : ''}` : undefined} urgent={openCount > 0} active={activeCard === 'open'} onClick={() => applyCardFilter('open')} testId="card-open" />
        <StatCard label="未回" value={s?.pending ?? 0} urgent={(s?.pending ?? 0) > 0} active={activeCard === 'pending'} onClick={() => applyCardFilter('pending')} testId="card-pending" />
        <StatCard label="有问题" value={s?.issue ?? 0} urgent={(s?.issue ?? 0) > 0} active={activeCard === 'issue'} onClick={() => applyCardFilter('issue')} />
        <StatCard label="待确认" value={selected.size} urgent={selected.size > 0} active={activeCard === 'pendingConfirm'} onClick={() => applyCardFilter('pendingConfirm')} />
        <StatCard label="24 小时内已核销" value={s?.returned ?? 0} active={activeCard === 'returned'} onClick={() => applyCardFilter('returned')} />
        <StatCard label="现金未核（€）" value={(s?.cashOpenAmount ?? 0).toFixed(2)} urgent={(s?.cashOpenAmount ?? 0) > 0} active={activeCard === 'cashPending'} onClick={() => applyCardFilter('cashPending')} />
      </div>

      {s && s.byDriver.length > 0 && (
        <div className="bg-white rounded border border-gray-200 shadow-sm px-5 py-3" data-testid="open-by-driver">
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="text-xs font-semibold text-gray-600">按司机：还没回来核销的单（点一下只看这位司机）</div>
            <button type="button" className="text-xs text-purple-700 hover:underline" onClick={() => setDriverSummaryExpanded(v => !v)} aria-expanded={driverSummaryExpanded}>
              {driverSummaryExpanded ? '收起' : `展开（${s.byDriver.length} 位司机）`}
            </button>
          </div>
          {driverSummaryExpanded && <div className="flex flex-wrap gap-2">
            {s.byDriver.map(d => (
              <button key={d.driver} onClick={() => { setFilterDriver(prev => prev === d.driver ? '' : d.driver); setActiveCard(null) }}
                className={`text-xs px-2.5 py-1.5 rounded border ${filterDriver === d.driver ? 'bg-purple-50' : 'bg-white hover:bg-gray-50'}`}
                style={filterDriver === d.driver ? { borderColor: ACCENT } : { borderColor: '#e5e7eb' }}>
                <span className="font-semibold text-gray-800">{d.driver}</span>
                <span className="ml-1.5 text-red-600 font-semibold">{d.count} 张</span>
                <span className="ml-1.5 text-gray-600">€{d.amount.toFixed(2)}</span>
                {d.cash > 0 && <span className="ml-1.5 text-red-500">现付 €{d.cash.toFixed(2)}</span>}
                {d.oldestDays > 0 && <span className="ml-1.5 text-amber-600">最久 {d.oldestDays} 天</span>}
              </button>
            ))}
          </div>}
        </div>
      )}

      <div className="bg-white rounded border border-gray-200 shadow-sm px-5 py-4">
        <div className="text-sm font-semibold text-gray-700 mb-1">📷 扫码枪 / 输入单号</div>
        <div className="text-xs text-gray-400 mb-3">扫描完整单号会先记录应回清单扫码，再标记「待确认」；还要点「确认核销」才完成核销。只输入一部分会实时筛选下方列表（单号或客户）。下方列表是所有已出发、还没核销的单，不限日期</div>
        <form onSubmit={handleScan} className="flex gap-2">
          <input
            value={scanInput} onChange={e => setScanInput(e.target.value)}
            placeholder="扫描二维码或输入订单号"
            className="flex-1 border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-300"
            autoFocus data-testid="writeoff-scan"
          />
          <button type="submit" disabled={scanSearching} className="px-4 py-2 text-white rounded text-sm font-medium disabled:opacity-50" style={{ background: ACCENT }}>{scanSearching ? '查询中…' : '标记选中'}</button>
        </form>
        {scanMsg && (
          <div className={`mt-2 px-3 py-2 rounded text-sm font-medium ${scanMsg.type === 'ok' ? 'bg-green-50 text-green-700' : scanMsg.type === 'warn' ? 'bg-yellow-50 text-yellow-700' : 'bg-red-50 text-red-700'}`} data-testid="writeoff-scan-msg">
            {scanMsg.text}
          </div>
        )}
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <div className="w-full flex flex-wrap items-center gap-2 text-[11px] text-gray-500" aria-label="客户结算类型图例">
          <span>客户账期：</span><PaymentTermBadge term="cash" /><PaymentTermBadge term="weekly" /><PaymentTermBadge term="monthly" />
          <span className="ml-2">贷记单：已抵扣金额计入核销金额；草稿或未抵扣金额会单独标明。</span>
        </div>
        <span className="text-xs text-gray-500">送货日期</span>
        <DatePicker value={from} onChange={setFrom} className="border border-gray-300 rounded px-2 py-1.5 text-sm w-36" />
        <span className="text-xs text-gray-400">至</span>
        <DatePicker value={to} onChange={setTo} className="border border-gray-300 rounded px-2 py-1.5 text-sm w-36" />
        {(from || to) && <button onClick={() => { setFrom(''); setTo('') }} className="text-xs text-gray-500 underline">全部日期</button>}
        <SearchableDropdown
          options={[{ value: '', label: '全部司机' }, ...[...(s?.drivers ?? []), ...(rows.some(r => !r.driver) ? ['未分配'] : [])].map(d => ({ value: d, label: d }))]}
          value={filterDriver} onChange={setFilterDriver}
        />
        <select value={filterTime} onChange={e => setFilterTime(e.target.value)} className="border border-gray-300 rounded px-3 py-1.5 text-sm bg-white">
          <option value="">上午 + 下午</option>
          <option value="am">上午</option>
          <option value="pm">下午</option>
        </select>
        <select value={filterPayment} onChange={e => setFilterPayment(e.target.value)} className="border border-gray-300 rounded px-3 py-1.5 text-sm bg-white">
          <option value="">全部付款方式</option>
          <option value="CASH">现付</option>
          <option value="ONLINE">转账</option>
        </select>
        <select value={filterStatus} onChange={e => { setFilterStatus(e.target.value as typeof filterStatus); setActiveCard(null) }} className="border border-gray-300 rounded px-3 py-1.5 text-sm bg-white" data-testid="writeoff-status">
          <option value="all">全部回单状态</option>
          <option value="PENDING">仅未回</option>
          <option value="ISSUE">仅有问题</option>
          <option value="RETURNED">仅 24 小时内已核销</option>
        </select>
        <div className="flex items-center gap-1 ml-2">
          <select value={printGroup} onChange={e => setPrintGroup(e.target.value as 'date' | 'driver')} className="border border-gray-300 rounded px-2 py-1.5 text-sm bg-white" data-testid="print-group">
            <option value="date">按日期分组</option>
            <option value="driver">按司机分组</option>
          </select>
          <button onClick={openPrint} className="px-3 py-1.5 border rounded text-sm font-medium bg-white hover:bg-gray-50" style={{ borderColor: ACCENT, color: ACCENT }} data-testid="print-open">
            🖨 打印未核销清单
          </button>
        </div>

        {selected.size > 0 ? (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <span className="text-sm text-gray-600 font-medium">已选 {visibleSelectedCount} / {visible.length} 张</span>
        {selectedHasUnscanned && <span role="status" className="text-xs font-medium text-amber-700">还有 {selectedUnscannedCount} 张应回签收单未扫码；请扫描完整单号后再核销</span>}
            <button onClick={() => applyStatus([...selected], 'RETURNED')} disabled={bulkLoading || selectedHasUnscanned} className="px-3 py-1.5 text-white rounded text-sm font-medium disabled:opacity-50" style={{ background: ACCENT }} data-testid="writeoff-confirm" title={selectedHasUnscanned ? '所选订单中有未在应回清单记录扫码的订单，请先扫描单号' : '批量确认核销按默认送达数量（全送）'}>
              {bulkLoading ? '处理中…' : '✅ 确认核销'}
            </button>
            <button onClick={() => setIssueMode('batch')} disabled={bulkLoading} className="px-3 py-1.5 rounded text-sm font-medium bg-amber-50 text-amber-700 disabled:opacity-50">❗ 退回核实</button>
            <button onClick={() => generateInvoices([...selected])} disabled={invoiceLoading || selectedHasUnscanned} className="px-3 py-1.5 border rounded text-sm font-medium bg-white disabled:opacity-50" style={{ borderColor: ACCENT, color: ACCENT }} data-testid="writeoff-bulk-invoice" title={selectedHasUnscanned ? '所选订单中有未在应回清单记录扫码的订单，请先扫描单号' : '核销确认时已自动开票，这里只用于补开当时失败/遗漏的发票'}>
              {invoiceLoading ? '生成中…' : '🧾 补开漏开的发票'}
            </button>
            <button onClick={() => setSelected(new Set())} className="px-3 py-1.5 border border-gray-300 rounded text-sm text-gray-500 bg-white">取消选择</button>
          </div>
        ) : (
          <span className="ml-auto text-xs text-gray-400">共 {visible.length} 条{today ? ` · 今天 ${today}` : ''}</span>
        )}
      </div>

      {issueMode && (
        <div className="flex gap-2 items-center px-4 py-3 bg-amber-50 border border-amber-200 rounded">
          <span className="text-sm font-medium text-amber-700 shrink-0">问题说明：</span>
          <input value={issueNote} onChange={e => setIssueNote(e.target.value)} placeholder="如：少了 2 箱 / 签收单字迹不清"
            className="flex-1 border border-amber-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-300" autoFocus />
          <button onClick={submitIssue} disabled={!issueNote.trim() || bulkLoading} className="px-3 py-1.5 rounded text-sm font-medium bg-amber-600 text-white disabled:opacity-50">确认退回</button>
          <button onClick={() => { setIssueMode(null); setIssueNote('') }} className="px-3 py-1.5 border border-gray-300 rounded text-sm text-gray-500 bg-white">取消</button>
        </div>
      )}

      {loadError ? (
        <div className="text-center py-16 text-red-500">{loadError}</div>
      ) : loading && !data ? (
        <div className="text-center py-16 text-gray-400">加载中…</div>
      ) : rows.length === 0 ? (
        <div className="text-center py-16 text-green-600">✅ 所有已出发的单都已核销{from || to ? '（当前日期范围内）' : ''}</div>
      ) : visible.length === 0 ? (
        <div className="text-center py-16 text-gray-400">没有匹配的订单（共 {rows.length} 张待核销，被筛选条件挡住了）</div>
      ) : (
        <div ref={tableRef} className="bg-white rounded border border-gray-200 shadow-sm overflow-x-auto scroll-mt-6">
          <table className="w-full text-sm" data-testid="writeoff-table">
            <thead className="bg-gray-50 border-b text-xs text-gray-500">
              <tr>
                <th className="px-3 py-2.5 text-center w-8">
                  <input type="checkbox" checked={allVisibleSelected}
                    onChange={() => setSelected(prev => {
                      const allSel = selectableIds.every(id => prev.has(id))
                      const next = new Set(prev)
                      if (allSel) selectableIds.forEach(id => next.delete(id))
                      else selectableIds.forEach(id => next.add(id))
                      return next
                    })}
                    style={{ accentColor: ACCENT }} />
                </th>
                <SortTh label="扫描顺序" sk="scanOrder" cur={sortKey} dir={sortDir} onClick={toggleSort} align="left" />
                <SortTh label="送货日期" sk="deliveryDate" cur={sortKey} dir={sortDir} onClick={toggleSort} align="left" />
                <SortTh label="订单号" sk="code" cur={sortKey} dir={sortDir} onClick={toggleSort} align="left" />
                <SortTh label="客户" sk="restaurantName" cur={sortKey} dir={sortDir} onClick={toggleSort} align="left" />
                <SortTh label="上午/下午" sk="timeOfDay" cur={sortKey} dir={sortDir} onClick={toggleSort} align="center" />
                <SortTh label="司机" sk="driver" cur={sortKey} dir={sortDir} onClick={toggleSort} align="left" />
                <SortTh label="核销金额" sk="amount" cur={sortKey} dir={sortDir} onClick={toggleSort} align="right" />
                <SortTh label="付款方式" sk="paymentMethod" cur={sortKey} dir={sortDir} onClick={toggleSort} align="center" />
                <SortTh label="已送出" sk="daysOut" cur={sortKey} dir={sortDir} onClick={toggleSort} align="center" />
                <SortTh label="状态" sk="returnStatus" cur={sortKey} dir={sortDir} onClick={toggleSort} align="center" />
                <th className="px-4 py-2.5 text-center">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {sorted.map(o => (
                <WriteOffRow
                  key={o.id} row={o}
                  isSelected={selected.has(o.id)} isFlashing={flashId === o.id}
                  scanOrder={scanSeq[o.id]}
                  rowRef={el => { rowRefs.current[o.id] = el }}
                  onToggle={() => toggle(o.id)}
                  onConfirm={() => applyStatus([o.id], 'RETURNED')}
                  onReturn={() => setIssueMode(o.id)}
                  onReset={() => applyStatus([o.id], 'PENDING')}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(s?.pending ?? 0) > 0 && (
        <div className="bg-red-50 border border-red-200 rounded px-5 py-4">
          <div className="font-semibold text-red-700 mb-1">⚠️ 共有 {s!.pending} 张已送出的单还没回来核销{s!.oldestDays > 0 ? `，最久的已送出 ${s!.oldestDays} 天` : ''}</div>
          <div className="text-sm text-red-600">请联系对应司机追回签收单，可打印清单交给司机。现付漏单风险最高，优先处理现付订单。</div>
        </div>
      )}
    </div>
  )
}

/**
 * 退换货异常徽章（20261028 M6）——仓库确认/销售确认两个未完成子状态标红「待确认」，
 * 已批准/已拒绝/已结算标灰，纯提示会计这单货还有退换货没走完，不挡核销操作。
 */
function GoodsReturnBadge({ flag }: { flag: GoodsReturnFlag }) {
  if (flag.stage === 'warehouse_pending' || flag.stage === 'sales_pending') {
    const label = flag.stage === 'warehouse_pending' ? '待仓库确认' : '待销售确认'
    return (
      <div className="text-[11px] text-red-600 font-medium mt-0.5">
        ⚠️ 退换货：{label}{flag.productName ? ` · ${flag.productName}` : ''}
      </div>
    )
  }
  const label = flag.stage === 'approved' ? '已批准' : flag.stage === 'rejected' ? '已拒绝' : '已结算'
  return <div className="text-[11px] text-gray-400 mt-0.5">退换货：{label}</div>
}

function WriteOffRow({ row: o, isSelected, isFlashing, scanOrder, rowRef, onToggle, onConfirm, onReturn, onReset }: {
  row: ReturnRow
  isSelected: boolean
  isFlashing: boolean
  scanOrder: number | undefined
  rowRef: (el: HTMLTableRowElement | null) => void
  onToggle: () => void
  onConfirm: () => void
  onReturn: () => void
  onReset: () => void
}) {
  const status = o.returnStatus
  const reviewPending = awaitsReturnReview(o)
  const cash = isCash(o)
  let rowBg = ''
  if (isFlashing) rowBg = 'bg-purple-50 transition-colors duration-500'
  else if (isSelected) rowBg = 'bg-purple-50/50'
  else if (status === 'ISSUE' || reviewPending) rowBg = 'bg-amber-50'
  else if (status === 'PENDING' && cash) rowBg = 'bg-red-50'
  else if (status === 'PENDING') rowBg = 'bg-yellow-50'

  return (
    <tr ref={rowRef} className={`hover:bg-gray-50 transition-colors ${rowBg}`} data-testid={`writeoff-row-${o.code}`}>
      <td className="px-3 py-2.5 text-center">
        <input type="checkbox" checked={isSelected} onChange={onToggle} disabled={status !== 'PENDING' || reviewPending}
          style={{ accentColor: ACCENT }} className="disabled:opacity-40 disabled:cursor-not-allowed" />
      </td>
      <td className="px-4 py-2.5 text-gray-500 text-xs">{scanOrder != null ? `#${scanOrder}` : <span className="text-gray-300">—</span>}</td>
      <td className="px-4 py-2.5 text-gray-700 text-xs whitespace-nowrap">{o.deliveryDate ?? '—'}</td>
      <td className="px-4 py-2.5 font-mono text-xs text-gray-700 whitespace-nowrap">{o.code ?? o.id.slice(-8)}</td>
      <td className="px-4 py-2.5 text-gray-800 max-w-[160px]">
        <div className="truncate" title={o.restaurantName}>{o.restaurantName}</div>
        <div className="mt-1"><PaymentTermBadge term={o.paymentTerm} /></div>
        {o.goodsReturn && <GoodsReturnBadge flag={o.goodsReturn} />}
      </td>
      <td className="px-4 py-2.5 text-center text-xs text-gray-600">{TIME_TEXT[o.timeOfDay] ?? <span className="text-gray-300">—</span>}</td>
      <td className="px-4 py-2.5 text-gray-700">{o.driver || <span className="text-gray-300">未分配</span>}</td>
      <td className="px-4 py-2.5 text-right font-semibold text-gray-800">
        <div>€{o.amount.toFixed(2)}</div>
        {o.creditNotes.length > 0 && <div className="text-[10px] font-normal text-gray-500">原额 €{o.grossAmount.toFixed(2)} − 已抵扣贷记 €{o.creditNoteAmount.toFixed(2)}</div>}
        <CreditNoteIndicators row={o} />
      </td>
      <td className="px-4 py-2.5 text-center">
        <span className="inline-block px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-700">{cash ? '现付' : '转账'}</span>
      </td>
      <td className={`px-4 py-2.5 text-center text-xs ${status !== 'RETURNED' && o.daysOut >= 2 ? 'text-red-600 font-semibold' : 'text-gray-500'}`}>
        {status === 'RETURNED' ? '—' : o.daysOut === 0 ? '今天' : `${o.daysOut} 天`}
      </td>
      <td className="px-4 py-2.5 text-center">
        {status === 'RETURNED' && (
          <div>
            <span className="text-green-600 font-semibold text-xs">✅ 已核销</span>
            {o.returnConfirmedAt && <div className="text-[10px] text-gray-400 mt-0.5">{new Date(o.returnConfirmedAt).toLocaleString('en-GB')}{o.returnConfirmedBy ? ` · ${o.returnConfirmedBy}` : ''}</div>}
          </div>
        )}
        {status === 'ISSUE' && (
          <div>
            <span className="text-amber-600 font-semibold text-xs">❗ 有问题</span>
            {o.returnIssueNote && <div className="text-[11px] text-amber-600 mt-0.5">{o.returnIssueNote}</div>}
          </div>
        )}
        {status === 'PENDING' && <span className={reviewPending ? 'text-amber-700 text-xs' : 'text-gray-500 text-xs'}>{reviewPending ? '待人工确认' : !o.receiptExpected ? '无需扫码' : o.receiptScanned ? '已扫码' : isSelected ? '已选待确认' : '未扫码'}</span>}
      </td>
      <td className="px-4 py-2.5 text-center">
        {status === 'RETURNED' && <button onClick={onReset} className="text-xs text-gray-400 hover:text-red-500 underline">撤销</button>}
        {status === 'ISSUE' && <span className="text-xs text-amber-700">请联系销售核对</span>}
        {status === 'PENDING' && isSelected && !reviewPending && (
          <div className="flex gap-1 justify-center">
            <button onClick={onConfirm} disabled={o.receiptExpected && !o.receiptScanned} title={o.receiptExpected && !o.receiptScanned ? '请先扫描订单上的签收单条码' : undefined} className="px-2 py-1 text-white text-xs rounded font-medium disabled:opacity-50 disabled:cursor-not-allowed" style={{ background: ACCENT }}>确认核销</button>
            <button onClick={onReturn} className="px-2 py-1 text-xs rounded font-medium bg-amber-50 text-amber-700">退回</button>
          </div>
        )}
        {status === 'PENDING' && reviewPending && <span className="text-amber-700 text-xs">电话催办</span>}
        {status === 'PENDING' && !reviewPending && !isSelected && <span className="text-gray-300 text-xs">扫码后可操作</span>}
      </td>
    </tr>
  )
}

const RETURNED_PAGE_SIZE = 50

/** 「已核销」tab：全部已核销的单，按送货日期 / 司机筛选、按单号或客户搜索（20261021） */
function ReturnedList() {
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10))
  const [to, setTo] = useState('')
  const [driver, setDriver] = useState('')
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [data, setData] = useState<ReturnsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [page, setPage] = useState(1)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => { const t = setTimeout(() => setDebouncedQ(q.trim()), 400); return () => clearTimeout(t) }, [q])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const p = new URLSearchParams({ tab: 'returned' })
      if (from) p.set('from', from)
      if (to) p.set('to', to)
      if (driver) p.set('driver', driver)
      if (debouncedQ) p.set('q', debouncedQ)
      setData(await apiGet<ReturnsResponse>(`/api/accounting/returns?${p}`))
      setPage(1)
    } finally {
      setLoading(false)
    }
  }, [from, to, driver, debouncedQ])

  useEffect(() => { load() }, [load])

  async function undo(r: ReturnRow) {
    if (!confirm(`撤销 ${r.code} 的核销？它会回到「待核销」的未回状态。`)) return
    setBusyId(r.id)
    try {
      await apiPost('/api/orders/bulk', { ids: [r.id], action: 'mark_returned', status: 'PENDING' })
      await load()
    } catch (e) {
      alert(e instanceof Error ? e.message : '撤销失败')
    } finally {
      setBusyId(null)
    }
  }

  const rows = [...(data?.rows ?? [])].sort((a, b) => (b.returnConfirmedAt ?? '').localeCompare(a.returnConfirmedAt ?? ''))
  const pageRows = rows.slice((page - 1) * RETURNED_PAGE_SIZE, page * RETURNED_PAGE_SIZE)
  const pages = Math.max(1, Math.ceil(rows.length / RETURNED_PAGE_SIZE))
  const total = rows.reduce((s, r) => s + r.amount, 0)

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs text-gray-500">送货日期</span>
        <DatePicker value={from} onChange={setFrom} className="border border-gray-300 rounded px-2 py-1.5 text-sm w-36" />
        <span className="text-xs text-gray-400">至</span>
        <DatePicker value={to} onChange={setTo} className="border border-gray-300 rounded px-2 py-1.5 text-sm w-36" />
        <SearchableDropdown
          options={[{ value: '', label: '全部司机' }, ...(data?.summary.drivers ?? []).map(d => ({ value: d, label: d }))]}
          value={driver} onChange={setDriver}
        />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="搜索单号 / 客户"
          className="border border-gray-300 rounded px-3 py-1.5 text-sm w-56" data-testid="returned-search" />
        <span className="ml-auto text-xs text-gray-400">{loading ? '加载中…' : `共 ${rows.length} 张已核销 · €${total.toFixed(2)}`}</span>
      </div>

      {rows.length === 0 ? (
        <div className="text-center py-16 text-gray-400">{loading ? '加载中…' : '这段时间没有已核销的单'}</div>
      ) : (
        <div className="bg-white rounded border border-gray-200 shadow-sm overflow-x-auto">
          <table className="w-full text-sm" data-testid="returned-table">
            <thead className="bg-gray-50 border-b text-xs text-gray-500">
              <tr>
                <th className="px-4 py-2.5 text-left">送货日期</th>
                <th className="px-4 py-2.5 text-left">订单号</th>
                <th className="px-4 py-2.5 text-left">客户</th>
                <th className="px-4 py-2.5 text-center">上午/下午</th>
                <th className="px-4 py-2.5 text-left">司机</th>
                <th className="px-4 py-2.5 text-right">核销金额</th>
                <th className="px-4 py-2.5 text-center">付款方式</th>
                <th className="px-4 py-2.5 text-left">核销时间</th>
                <th className="px-4 py-2.5 text-left">核销人</th>
                <th className="px-4 py-2.5 text-center">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {pageRows.map(r => (
                <tr key={r.id} className="hover:bg-gray-50">
                  <td className="px-4 py-2 text-xs text-gray-700 whitespace-nowrap">{r.deliveryDate ?? '—'}</td>
                  <td className="px-4 py-2 font-mono text-xs text-gray-700 whitespace-nowrap">{r.code ?? r.id.slice(-8)}</td>
                  <td className="px-4 py-2 text-gray-800 max-w-[180px]" title={r.restaurantName}><div className="truncate">{r.restaurantName}</div><div className="mt-1"><PaymentTermBadge term={r.paymentTerm} /></div></td>
                  <td className="px-4 py-2 text-center text-xs text-gray-600">{TIME_TEXT[r.timeOfDay] ?? '—'}</td>
                  <td className="px-4 py-2 text-gray-700">{r.driver || '—'}</td>
                  <td className="px-4 py-2 text-right font-semibold text-gray-800"><div>€{r.amount.toFixed(2)}</div>{r.creditNotes.length > 0 && <div className="text-[10px] font-normal text-gray-500">原额 €{r.grossAmount.toFixed(2)} − 已抵扣贷记 €{r.creditNoteAmount.toFixed(2)}</div>}<CreditNoteIndicators row={r} /></td>
                  <td className="px-4 py-2 text-center text-xs">{isCash(r) ? '现付' : '转账'}</td>
                  <td className="px-4 py-2 text-xs text-gray-600 whitespace-nowrap">{r.returnConfirmedAt ? new Date(r.returnConfirmedAt).toLocaleString('en-GB') : '—'}</td>
                  <td className="px-4 py-2 text-xs text-gray-600">{r.returnConfirmedBy ?? '—'}</td>
                  <td className="px-4 py-2 text-center">
                    <button onClick={() => undo(r)} disabled={busyId === r.id} className="text-xs text-gray-400 hover:text-red-500 underline disabled:opacity-50">撤销</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {pages > 1 && (
            <div className="flex items-center justify-end gap-2 px-4 py-2 border-t text-xs text-gray-600">
              <button disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="px-2 py-1 border rounded disabled:opacity-40">‹</button>
              <span>{page} / {pages}</span>
              <button disabled={page >= pages} onClick={() => setPage(p => p + 1)} className="px-2 py-1 border rounded disabled:opacity-40">›</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function StatCard({ label, value, sub, urgent, active, onClick, testId }: { label: string; value: number | string; sub?: string; urgent?: boolean; active?: boolean; onClick?: () => void; testId?: string }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId}
      className={`text-left w-full rounded border px-4 py-3 transition-all bg-white ${active ? 'shadow-md' : 'border-gray-200 hover:shadow-md hover:border-gray-300'}`}
      style={active ? { borderColor: ACCENT, boxShadow: '0 0 0 2px #e8d5f0' } : {}}>
      <div className="text-xs font-medium text-gray-500 flex items-center gap-1">{label}<span className="text-[10px] opacity-60">{active ? '●' : '›'}</span></div>
      <div className="text-2xl font-bold mt-1" style={{ color: urgent ? '#dc2626' : active ? ACCENT : '#1f2937' }}>{value}</div>
      {sub && <div className="text-[11px] text-gray-500 mt-0.5">{sub}</div>}
    </button>
  )
}
