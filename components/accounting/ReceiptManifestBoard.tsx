'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { apiGet, apiPost } from '@/lib/api'
import { useAbility, hasPermission } from '@/lib/permissions'

interface Entry {
  orderId: string
  orderCode: string | null
  customerName: string
  paymentTerm?: string | null
  expectedAmount: number
  scannedAt?: string | null
  accountingClass?: 'NEEDS_ADJUSTMENT' | 'PAID' | 'UNPAID' | null
  collectedAmount?: number | null
  collectionMethod?: 'cash' | 'transfer' | 'cheque' | 'pos_card' | 'none' | null
  classifiedAt?: string | null
  classifiedBy?: string | null
  paperIssue: string | null
  paperReviewedAt: string | null
  lane: 'expected' | 'missing' | 'yellow' | 'red' | 'green'
  held: boolean
  reconciled: boolean
  unreported: boolean
  invoice?: { id: string; name: string; status: 'DRAFT' | 'POSTED' | 'PAID' } | null
}
interface Manifest {
  tripId: string
  timeSlot?: string | null
  driverId: string | null
  driverName: string | null
  vehiclePlate: string | null
  departedAt: string
  handedOverAt: string | null
  actualReceived: number | null
  returnPieces: number | null
  scanClosedAt: string | null
  canCloseScan?: boolean
  unmatchedDiscoveries: number
  entries: Entry[]
}
interface BoardData {
  date: string
  manifests: Manifest[]
  legacyIssues: Array<{ id: string; code: string | null; restaurantName: string; returnIssueNote: string | null; returnIssueAt: string | null; createdAt: string }>
  claims: Array<{ id: string; customerName: string; productName: string; createdAt: string }>
  reviews: Array<{ id: string; productName: string; createdAt: string; status: string }>
  exceptions: Array<Pick<Manifest, 'tripId' | 'departedAt' | 'driverName' | 'handedOverAt' | 'scanClosedAt' | 'entries'> & { businessDate: string }>
}

const COLUMN = { expected: '应回', missing: '缺单', yellow: '黄色问题单', red: '红色历史单', green: '绿色正常单' }
const TONE = { expected: 'text-gray-600', missing: 'text-red-700', yellow: 'text-amber-700', red: 'text-red-700', green: 'text-green-700' }
const BUTTON = 'rounded border bg-white px-3 py-1.5 text-sm disabled:opacity-50'
const ACCOUNTING_CLASSES = [
  { value: '', label: '待分类', tone: 'border-gray-200 bg-gray-50' },
  { value: 'NEEDS_ADJUSTMENT', label: '需调整 · 先处理', tone: 'border-amber-200 bg-amber-50' },
  { value: 'PAID', label: '无改动 · 已付款', tone: 'border-emerald-200 bg-emerald-50' },
  { value: 'UNPAID', label: '无改动 · 未付款', tone: 'border-violet-200 bg-violet-50' },
]

export default function ReceiptManifestBoard({ salesOnly = false, onReconciled }: { salesOnly?: boolean; onReconciled?: () => void }) {
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const ability = useAbility()
  const canScan = !salesOnly && hasPermission(ability, 'finance.write_off.confirm')
  const canReview = hasPermission(ability, 'dispatch.goods_return.review')
  const [expanded, setExpanded] = useState(!salesOnly)
  const [scanSectionOpen, setScanSectionOpen] = useState(true)
  const [classificationOpen, setClassificationOpen] = useState(false)
  const [date, setDate] = useState('')
  const [data, setData] = useState<BoardData | null>(null)
  const [tripId, setTripId] = useState('')
  const [code, setCode] = useState('')
  const [issue, setIssue] = useState('')
  const [paperMarked, setPaperMarked] = useState(false)
  const [scans, setScans] = useState<Record<string, string>>({})
  const [received, setReceived] = useState('')
  const [pieces, setPieces] = useState('')
  const [paper, setPaper] = useState(false)
  const [goods, setGoods] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [collectionDrafts, setCollectionDrafts] = useState<Record<string, { collectedAmount: string; collectionMethod: string }>>({})
  const [classDrafts, setClassDrafts] = useState<Record<string, string>>({})
  const manifest = data?.manifests.find(row => row.tripId === tripId)

  async function load(day: string) {
    const next = await apiGet<BoardData>(`/api/accounting/receipt-manifests${day ? `?date=${day}` : ''}`)
    setData(next)
    const entries = next.manifests.flatMap(row => row.entries)
    setCollectionDrafts(Object.fromEntries(entries.map(entry => [entry.orderId, {
      collectedAmount: entry.collectedAmount == null ? '' : String(entry.collectedAmount),
      collectionMethod: entry.collectionMethod ?? 'none',
    }])))
    setClassDrafts(Object.fromEntries(entries.map(entry => [entry.orderId, entry.accountingClass ?? ''])))
    setDate(next.date)
    setTripId(current => next.manifests.some(row => row.tripId === current) ? current : next.manifests[0]?.tripId ?? '')
  }

  useEffect(() => {
    if (expanded) void load('').catch(error => setFeedback(error instanceof Error ? error.message : '清单加载失败'))
  }, [expanded])

  function resetInputs() {
    setScans({}); setCode(''); setIssue(''); setPaperMarked(false); setReceived(''); setPieces(''); setPaper(false); setGoods(false)
  }

  async function run(action: () => Promise<unknown>, success: string, refresh = true) {
    setBusy(true)
    setFeedback('')
    try {
      await action()
      if (refresh) await load(date)
      setFeedback(success)
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '处理失败')
    } finally {
      setBusy(false)
    }
  }

  const daily = useMemo(() => {
    const rows = new Map<string, { driver: string; expected: number; returned: number; missing: number; due: number; received: number; recorded: number; pieces: number; unreported: number; pendingHandover: boolean }>()
    for (const trip of data?.manifests ?? []) {
      // Handover totals belong to the whole trip. Do not compare them against a
      // partial set of orders if a trip contains orders for multiple dates.
      if (trip.canCloseScan === false) continue
      const key = trip.driverId || trip.driverName || 'unassigned'
      const row = rows.get(key) ?? { driver: trip.driverName || '未分配', expected: 0, returned: 0, missing: 0, due: 0, received: 0, recorded: 0, pieces: 0, unreported: 0, pendingHandover: false }
      row.expected += trip.entries.length
      row.returned += trip.entries.filter(entry => !['expected', 'missing'].includes(entry.lane)).length
      row.missing += trip.entries.filter(entry => entry.lane === 'missing').length
      row.due += trip.entries.reduce((sum, entry) => sum + Number(entry.expectedAmount), 0)
      row.received += Number(trip.actualReceived ?? 0)
      row.recorded += trip.entries.reduce((sum, entry) => sum + (entry.collectedAmount == null ? 0 : Number(entry.collectedAmount)), 0)
      row.pieces += Number(trip.returnPieces ?? 0)
      row.unreported += trip.unmatchedDiscoveries + trip.entries.filter(entry => entry.unreported).length
      row.pendingHandover ||= !trip.handedOverAt
      rows.set(key, row)
    }
    return [...rows.entries()]
  }, [data])
  if (!canScan && !canReview) return null
  const ready = manifest?.entries.filter(entry => !entry.held && !entry.reconciled && (entry.lane === 'green' || entry.lane === 'yellow')) ?? []

  return <div id="receipt-manifest-board" className="space-y-5">
    {salesOnly && <button type="button" aria-expanded={expanded} className="rounded border bg-white px-4 py-3 font-semibold text-purple-800" onClick={() => setExpanded(value => !value)}>
      签收单销售审核 {expanded ? '收起 ▲' : '展开 ▼'}
    </button>}
    {expanded && <>
      <section className="overflow-hidden rounded-xl border border-sky-200 bg-white shadow-sm">
        <button type="button" aria-expanded={scanSectionOpen} className="w-full border-b border-sky-200 bg-sky-50 px-5 py-4 text-left hover:bg-sky-100/70" onClick={() => setScanSectionOpen(open => !open)}>
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-sky-600 text-sm font-bold text-white">1</span>
            <div className="min-w-0 flex-1"><h2 className="font-semibold text-sky-950">扫描纸单与逐单点收</h2><p className="mt-0.5 text-sm text-sky-800">扫描带回的订单纸单，同时记录每位客户/订单的实收金额和收款方式；未扫描的单据会列为缺单。</p></div>
            <span className="ml-auto text-xs font-medium text-sky-800">{scanSectionOpen ? '收起 ▲' : '展开 ▼'}</span>
          </div>
        </button>
        {scanSectionOpen && <>
        <div className="space-y-4 p-5">
      <div className="flex flex-wrap gap-3">
        <label>配送日期 <input type="date" className="rounded border p-1" value={date} disabled={busy} onChange={event => {
          const nextDate = event.target.value
          setDate(nextDate)
          setData(null)
          setTripId('')
          resetInputs()
          if (nextDate) void run(() => load(nextDate), '', false)
        }} /></label>
        <span className="self-center text-xs text-gray-500">按订单配送日期自动筛选应回单</span>
        <label>司机行程 <select className="rounded border p-1" value={tripId} disabled={busy} onChange={event => { resetInputs(); setTripId(event.target.value) }}>
          <option value="">请选择</option>
          {data?.manifests.map(row => <option key={row.tripId} value={row.tripId}>{row.driverName ?? '未分配'} · {row.timeSlot === 'AM' ? '上午' : row.timeSlot === 'PM' ? '下午' : '时段未设'} · {row.vehiclePlate ?? '无车牌'} · {new Date(row.departedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</option>)}
        </select></label>
      </div>
      {manifest && <div className="flex flex-wrap items-center gap-2 rounded border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-950">
        <span className="font-semibold">当前行程：{manifest.driverName ?? '未分配'} · {manifest.timeSlot === 'AM' ? '上午配送' : manifest.timeSlot === 'PM' ? '下午配送' : '配送时段未设置'}</span>
        <span className="text-sky-800">{manifest.vehiclePlate ?? '无车牌'} · {new Date(manifest.departedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
      </div>}
      {feedback && <p role="status" className="rounded border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">{feedback}</p>}
      {data && data.manifests.length === 0 && <p role="status" className="rounded border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-600">所选配送日期没有找到应回单。</p>}
      {manifest && <>
        {canScan && <div className="rounded-lg border-2 border-sky-300 bg-sky-50/60 p-3">
          <div className="mb-2 text-sm font-semibold text-sky-950">第一步 · 扫描回单</div>
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
            event.preventDefault()
            const key = code.trim().toUpperCase()
            if (!key) return
            if (!manifest.entries.some(entry => entry.orderCode?.toUpperCase() === key)) { setFeedback(`单号 ${key} 不在此行程应回清单`); return }
            setScans(previous => ({ ...previous, [key]: issue.trim() || (paperMarked ? '纸质签收单有手写问题' : previous[key] || '') }))
            setCode(''); setIssue(''); setPaperMarked(false); setFeedback('')
          }}>
            <input aria-label="扫码单号" placeholder="点击此处后用扫码枪扫描单号" value={code} onChange={event => setCode(event.target.value)} className="min-w-64 flex-1 rounded border border-sky-300 bg-white p-2" disabled={busy || manifest.canCloseScan === false} />
            <label className="text-sm"><input type="checkbox" checked={paperMarked} onChange={event => setPaperMarked(event.target.checked)} disabled={busy || manifest.canCloseScan === false} /> 纸上有标记</label>
            <input aria-label="纸单手写问题" placeholder="纸上有标记时填写" value={issue} onChange={event => setIssue(event.target.value)} className="rounded border p-2" disabled={busy || manifest.canCloseScan === false} />
            <button className="rounded bg-sky-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" disabled={busy || manifest.canCloseScan === false}>加入批次</button>
            <span className="text-sm font-medium text-sky-950">待提交 {Object.keys(scans).length} 张</span>
          </form>
        </div>}
        {canScan && !manifest.handedOverAt && <div className="flex flex-wrap items-center gap-3 rounded bg-gray-50 p-3">
          <label><input type="checkbox" checked={paper} onChange={event => setPaper(event.target.checked)} /> 签收单已交</label>
          <label><input type="checkbox" checked={goods} onChange={event => setGoods(event.target.checked)} /> 退货实物已交接</label>
          <label>实交款 € <input type="number" min="0" step="0.01" className="w-24 rounded border p-1" value={received} onChange={event => setReceived(event.target.value)} /></label>
          <label>退货件数 <input type="number" min="0" className="w-20 rounded border p-1" value={pieces} onChange={event => setPieces(event.target.value)} /></label>
          <button className={BUTTON} disabled={busy || !paper || !goods || received === '' || pieces === ''} onClick={() => void run(() => apiPost('/api/accounting/receipt-manifests', {
            action: 'handover', tripId, paperDelivered: paper, goodsDelivered: goods, actualReceived: Number(received), returnPieces: Number(pieces),
          }), '已完成交接')}>确认三项交接</button>
        </div>}
        {canScan && <>
          {Object.keys(scans).length > 0 && <details className="text-sm"><summary>本批扫码明细</summary>
            {Object.entries(scans).map(([key, note]) => <div className="flex items-center gap-2" key={key}><span className="w-32">{key}</span><input aria-label={`${key} 手写问题`} placeholder="纸上有标记时填写" className="rounded border p-1" value={note} onChange={event => setScans(previous => ({ ...previous, [key]: event.target.value }))} /><button type="button" onClick={() => setScans(previous => { const next = { ...previous }; delete next[key]; return next })}>移除</button></div>)}
          </details>}
          <div className="flex flex-wrap gap-2">
            <button className={BUTTON} disabled={busy || manifest.canCloseScan === false || (Boolean(manifest.scanClosedAt) && !Object.keys(scans).length)} onClick={() => void run(async () => {
              await apiPost('/api/accounting/receipt-manifests', { action: 'scan', tripId, date, close: true, scans: Object.entries(scans).map(([entryCode, paperIssue]) => ({ code: entryCode, paperIssue })) })
              setScans({})
            }, '扫码已入账，未扫到的应回单列入缺单。')}>{manifest.scanClosedAt ? '保存补交回单' : '完成扫码并判定缺单'}</button>
            {manifest.canCloseScan === false && <p className="basis-full text-xs text-amber-700">此行程还包含其他配送日期的单据。当前可查看所选日期的应回单，但暂不能提交扫码或判定缺单；请先核对行程订单日期。</p>}
            <button className={BUTTON} disabled={busy || !ready.length} onClick={() => void run(async () => {
              const result = await apiPost<{ detail?: string }>('/api/orders/bulk', { action: 'mark_returned', status: 'RETURNED', ids: ready.map(entry => entry.orderId) })
              onReconciled?.()
              return result
            }, '纸单回收状态已更新。')}>确认纸单已回收 · {ready.length} 单</button>
          </div>
        </>}
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          {Object.entries(COLUMN).filter(([lane]) => !salesOnly || lane === 'yellow' || lane === 'red').map(([lane, label]) => {
            const rows = manifest.entries.filter(entry => entry.lane === lane)
            return <div key={lane} className="rounded border p-2 text-sm">
              <h3 className={`font-medium ${TONE[lane as Entry['lane']]}`}>{label}（{rows.length}）</h3>
              {rows.map(entry => <div key={entry.orderId} className="mt-1 border-t py-1">
                {entry.orderCode ?? entry.orderId} · {entry.customerName}{entry.reconciled && ' · 已核销'}
                {canScan && entry.scannedAt && !entry.reconciled && <div className="mt-1 grid gap-1 rounded bg-sky-50 p-2 sm:grid-cols-[1fr_120px_120px_auto] sm:items-center">
                  <span className="text-xs text-gray-600">应收 €{Number(entry.expectedAmount).toFixed(2)}</span>
                  <input aria-label={`${entry.orderCode ?? entry.orderId} 实收金额`} type="number" min="0" step="0.01" placeholder="实收 €" className="rounded border p-1" value={collectionDrafts[entry.orderId]?.collectedAmount ?? ''} disabled={busy} onChange={event => setCollectionDrafts(current => ({ ...current, [entry.orderId]: { ...(current[entry.orderId] ?? { collectedAmount: '', collectionMethod: 'none' }), collectedAmount: event.target.value } }))} />
                  <select aria-label={`${entry.orderCode ?? entry.orderId} 收款方式`} className="rounded border p-1" value={collectionDrafts[entry.orderId]?.collectionMethod ?? 'none'} disabled={busy} onChange={event => setCollectionDrafts(current => ({ ...current, [entry.orderId]: { ...(current[entry.orderId] ?? { collectedAmount: '', collectionMethod: 'none' }), collectionMethod: event.target.value } }))}>
                    <option value="none">无收款</option><option value="cash">现金</option><option value="cheque">支票</option><option value="pos_card">刷卡</option><option value="transfer">转账</option>
                  </select>
                  <button type="button" className={BUTTON} disabled={busy || collectionDrafts[entry.orderId]?.collectedAmount === ''} onClick={() => {
                    const draft = collectionDrafts[entry.orderId]
                    if (!draft) return
                    void run(() => apiPost('/api/accounting/receipt-manifests', { action: 'record_collection', tripId, orderId: entry.orderId, collectedAmount: Number(draft.collectedAmount), collectionMethod: draft.collectionMethod }), '逐单点收已保存')
                  }}>保存点收</button>
                  {entry.collectedAmount != null && <span className="text-xs text-sky-900 sm:col-span-4">已登记实收 €{Number(entry.collectedAmount).toFixed(2)} · {{ cash: '现金', cheque: '支票', pos_card: '刷卡', transfer: '转账', none: '无收款' }[entry.collectionMethod ?? 'none']} · 差额 {(Number(entry.collectedAmount) - Number(entry.expectedAmount) >= 0 ? '+' : '')}€{(Number(entry.collectedAmount) - Number(entry.expectedAmount)).toFixed(2)}</span>}
                </div>}
                {entry.held && <div className="text-amber-700">待人工确认 · 电话催办</div>}
                {canScan && entry.lane === 'missing' && <button className={BUTTON} disabled={busy} onClick={() => {
                  const note = window.prompt('填写人工确认签收的依据')
                  if (note?.trim()) void run(() => apiPost('/api/accounting/receipt-manifests', { action: 'manual_receipt', tripId, orderId: entry.orderId, note }), '已记录人工确认依据')
                }}>人工确认</button>}
                {entry.paperIssue && <div>{entry.paperIssue}{entry.paperReviewedAt && ' · 销售已核对'}</div>}
                {canReview && entry.paperIssue && !entry.paperReviewedAt && <button className={BUTTON} disabled={busy} onClick={() => {
                  const note = window.prompt('填写销售核对结果')
                  if (note?.trim()) void run(() => apiPost('/api/accounting/receipt-manifests', { action: 'review_paper', tripId, orderId: entry.orderId, note }), '销售核对已记录')
                }}>销售核对</button>}
              </div>)}
            </div>
          })}
        </div>
      </>}
      {canScan && daily.length > 0 && <div className="overflow-x-auto rounded-lg border border-sky-200">
        <div className="border-b border-sky-100 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-900">司机交回总额与逐单点收核对</div>
        <table className="w-full text-left text-sm">
          <thead><tr>{['司机', '应回单', '已扫', '缺单', '订单应收', '司机交回总额', '逐单登记实收', '退货件数'].map(label => <th key={label} className="p-2">{label}</th>)}</tr></thead>
          <tbody>{daily.map(([key, row]) => <tr key={key} className={row.missing || row.unreported || row.pendingHandover || Math.abs(row.received - row.recorded) > 0.005 ? 'bg-amber-50 text-amber-950' : ''}>
            {[row.driver, row.expected, row.returned, row.missing, `€${row.due.toFixed(2)}`, `€${row.received.toFixed(2)}`, `€${row.recorded.toFixed(2)}`, row.pieces].map((value, index) => <td key={index} className="p-2">{value}</td>)}
          </tr>)}</tbody>
        </table>
      </div>}
        </div>
        </>}
      </section>

      {!salesOnly && <section className="overflow-hidden rounded-xl border border-violet-200 bg-white shadow-sm">
        <button type="button" aria-expanded={classificationOpen} className="w-full border-b border-violet-200 bg-violet-50 px-5 py-4 text-left hover:bg-violet-100/70" onClick={() => setClassificationOpen(open => !open)}>
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-violet-600 text-sm font-bold text-white">2</span>
            <div className="min-w-0 flex-1"><h2 className="font-semibold text-violet-950">会计分类</h2><p className="mt-0.5 text-sm text-violet-800">把已扫描订单分为三类。需调整订单先处理；未付款订单按客户账期归档，实收点收已在第一步完成。</p></div>
            <span className="ml-auto text-xs font-medium text-violet-800">{classificationOpen ? '收起 ▲' : '展开 ▼'}</span>
          </div>
          {!manifest?.scanClosedAt && <p className="mt-3 rounded border border-violet-200 bg-white/70 px-3 py-2 text-xs text-violet-900">完成第一步的纸单扫描并判定缺单后，这里会显示可分类订单。</p>}
        </button>
        {classificationOpen && <>
        <div className="grid gap-3 p-5 xl:grid-cols-4">
          {ACCOUNTING_CLASSES.map(group => {
            const entries = (manifest?.entries ?? []).filter(entry => entry.scannedAt && (entry.accountingClass ?? '') === group.value)
            return <div key={group.value || 'unclassified'} className={`min-h-32 rounded-lg border p-3 ${group.tone}`}>
              <h3 className="flex items-center justify-between font-semibold text-gray-800"><span>{group.label}</span><span className="rounded-full bg-white px-2 py-0.5 text-xs">{entries.length}</span></h3>
              {entries.length === 0 ? <p className="mt-3 text-xs text-gray-500">暂无订单</p> : <div className="mt-2 space-y-2">
                {entries.map(entry => <div key={entry.orderId} className="rounded border border-white bg-white p-2 text-sm shadow-sm">
                  <div className="font-medium">{entry.orderCode ?? entry.orderId} · {entry.customerName}</div>
                  <div className="mt-1 text-xs text-gray-600">应收 €{Number(entry.expectedAmount).toFixed(2)} · 实收 {entry.collectedAmount == null ? '未登记' : `€${Number(entry.collectedAmount).toFixed(2)}`} · {{ cash: '现金', cheque: '支票', pos_card: '刷卡', transfer: '转账', none: '无收款' }[entry.collectionMethod ?? 'none']}</div>
                  <div className="mt-1 flex items-center gap-2 text-xs">
                    <span>发票：{entry.invoice ? entry.invoice.status === 'DRAFT' ? `草稿 ${entry.invoice.name}（待会计 B 核对并过账）` : `${entry.invoice.name} · ${entry.invoice.status === 'PAID' ? '已结清' : '已过账'}` : '未开具'}</span>
                    {entry.invoice && <a className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices/${entry.invoice.id}`}>打开发票</a>}
                    {!entry.invoice && entry.accountingClass !== 'NEEDS_ADJUSTMENT' && <a className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices`}>前往开票</a>}
                    {entry.accountingClass === 'NEEDS_ADJUSTMENT' && <span className="text-amber-700">销售处理完成后再开票</span>}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <select aria-label={`${entry.orderCode ?? entry.orderId} 会计分类`} className="min-w-0 flex-1 rounded border px-2 py-1 text-xs" value={classDrafts[entry.orderId] ?? entry.accountingClass ?? ''} disabled={busy} onChange={event => setClassDrafts(current => ({ ...current, [entry.orderId]: event.target.value }))}>
                      <option value="">选择分类…</option><option value="NEEDS_ADJUSTMENT">需调整</option><option value="PAID">无改动 · 已付款</option><option value="UNPAID">无改动 · 未付款</option>
                    </select>
                    <button type="button" className={BUTTON} disabled={busy || entry.collectedAmount == null || !(classDrafts[entry.orderId] ?? entry.accountingClass)} onClick={() => {
                      const accountingClass = classDrafts[entry.orderId] ?? entry.accountingClass
                      if (!accountingClass) return
                      void run(() => apiPost('/api/accounting/receipt-manifests', { action: 'classify_collection', tripId, orderId: entry.orderId, accountingClass }), '订单分类已保存')
                    }}>保存</button>
                  </div>
                  {entry.accountingClass === 'UNPAID' && <p className="mt-1 text-[11px] text-violet-700">按 {entry.paymentTerm ?? '客户付款条件'} 归档</p>}
                </div>)}
              </div>}
            </div>
          })}
        </div>
        </>}
      </section>}
      {data && <details className="text-sm"><summary className="font-medium">异常待办</summary>
        <ul className="space-y-1">
          {data.legacyIssues.map(row => <li key={row.id}>待处理 · 销售核对 · {row.code ?? row.id} {row.restaurantName} · {row.returnIssueNote} · {new Date(row.returnIssueAt ?? row.createdAt).toLocaleString()}
            {canReview && <button className={BUTTON} disabled={busy} onClick={() => {
              const note = window.prompt('填写销售核对结果')
              if (note?.trim()) void run(() => apiPost('/api/accounting/receipt-manifests', { action: 'review_legacy', orderId: row.id, note }), '销售核对已记录')
            }}>销售核对</button>}
          </li>)}
          {data.claims.map(row => <li key={row.id}>待处理 · 销售认领 · {row.customerName} {row.productName} · {new Date(row.createdAt).toLocaleString()}</li>)}
          {data.reviews.map(row => <li key={row.id}>处理中 · {row.status === 'WAREHOUSE_PENDING' ? '仓库核实' : '销售审核'} · {row.productName} · {new Date(row.createdAt).toLocaleString()}</li>)}
          {(canScan ? data.exceptions : data.exceptions.filter(row => row.entries.some(entry => entry.paperIssue && !entry.paperReviewedAt))).map(row => <li key={row.tripId}>
            <button className="text-purple-800 underline" onClick={() => {
              resetInputs()
              void run(async () => { await load(row.businessDate); setTripId(row.tripId) }, '', false)
            }}>{row.businessDate} · {row.driverName ?? '未分配'}</button>
            {canScan && !row.handedOverAt && ' · 待处理 · 司机未交接'}
            {canScan && !row.scanClosedAt && row.entries.some(entry => !entry.scannedAt) && ' · 待处理 · 会计扫码尚未结束'}
            {canScan && row.scanClosedAt && row.entries.some(entry => !entry.scannedAt) && ' · 待处理 · 缺单补交'}
            {row.entries.some(entry => entry.paperIssue && !entry.paperReviewedAt) && ' · 待处理 · 销售核对签收单'}
          </li>)}
        </ul>
      </details>}
    </>}
  </div>
}
