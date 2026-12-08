'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { apiGet, apiPost, apiPut } from '@/lib/api'
import { toast } from 'sonner'
import { useAbility, hasPermission } from '@/lib/permissions'
import type { Order } from '@/lib/types'

type RequestLine = { orderLineId: string; productId: string; productName: string; quantity: number; unitPrice: number; taxRate: number; amountSemantics?: string; creditAmountIncTax?: number; creditAmountExTax?: number; adjustedUnitPriceExTax?: number; discountAmount?: number; subtotalExTax: number; taxAmount: number; subtotalIncTax: number; reason: string }
type RequestRow = { redReturn?: boolean; deliveryConfirmationRequired?: boolean; deliveryConfirmedAt?: string | null; deliveryConfirmedByName?: string | null; deliveryConfirmationNote?: string | null; returnEvidence?: { quantity: number; approvedQuantity: number; warehouseAcceptedQuantity: number; warehouseNote?: string; salesNote?: string; disposition: string; photo?: string; sourceTrip?: { driverName?: string; vehiclePlate?: string } };  id: string; name: string; customerName: string; sourceOrderId: string; sourceReturnId?: string | null; sourceOrderCode?: string; requestDate: string; reason: string; lines: RequestLine[]; totalIncTax: number; status: string; requestedByName?: string | null; reviewNote?: string | null; creditNoteId?: string | null }

export default function CreditNoteRequestsPage() {
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const ability = useAbility()
  const canRequest = hasPermission(ability, 'sales.order.update')
  const canReview = hasPermission(ability, 'finance.credit_note.read') && hasPermission(ability, 'finance.credit_note.create')
  const [rows, setRows] = useState<RequestRow[]>([])
  const [query, setQuery] = useState('')
  const [orders, setOrders] = useState<Order[]>([])
  const [order, setOrder] = useState<Order | null>(null)
  const [reason, setReason] = useState('')
  const [selected, setSelected] = useState<Record<string, { creditAmountIncTax: number }>>({})
  const complaint = useRef<{ key: string; id: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try { setRows(await apiGet<RequestRow[]>(canReview ? '/api/credit-note-requests' : '/api/credit-note-requests/mine')) }
    catch (e) { toast.error(e instanceof Error ? e.message : '加载贷记申请失败') }
  }, [canReview])
  useEffect(() => { load() }, [load])

  async function searchOrders() {
    if (!query.trim()) return
    try {
      const result = await apiGet<{ data: Order[] }>(`/api/orders?colCode=${encodeURIComponent(query.trim())}&include_lines=true&pageSize=20`)
      setOrders(result.data ?? [])
    } catch (e) { toast.error(e instanceof Error ? e.message : '搜索订单失败') }
  }

  async function submitRequest() {
    if (!order || !reason.trim()) { toast.error(isEn ? 'Select an order and enter the reason' : '请选择订单并填写申请原因'); return }
    const lines = (order.lines ?? []).filter(line => selected[line.id] && selected[line.id].creditAmountIncTax > 0).map(line => ({ orderLineId: line.id, creditAmountIncTax: selected[line.id].creditAmountIncTax }))
    if (!lines.length) { toast.error(isEn ? 'Select at least one product' : '至少选择一项商品'); return }
    setBusy(true)
    try {
      await apiPost('/api/credit-note-requests', { orderId: order.id, reason: reason.trim(), lines })
      toast.success(isEn ? 'Credit request submitted' : '贷记申请已提交')
      setOrder(null); setOrders([]); setQuery(''); setReason(''); setSelected({})
      await load()
    } catch (e) { toast.error(e instanceof Error ? e.message : '提交失败') }
    finally { setBusy(false) }
  }

  async function issueHistoricalComplaint() {
    if (!order || !reason.trim()) { toast.error(isEn ? 'Select the order and enter the complaint' : '请选择原订单并填写客诉原因'); return }
    const ids = Object.keys(selected)
    if (ids.length !== 1) { toast.error(isEn ? 'Select one invoice line' : '请选择一条原发票对应商品'); return }
    const input = window.prompt(isEn ? 'Credit amount before tax (€)' : '贷记金额（未税，€）')
    if (input === null) return
    const amount = Number(input)
    if (!/^\d+(?:\.\d{1,2})?$/.test(input.trim()) || !(amount > 0)) { toast.error(isEn ? 'Enter a valid positive amount' : '请输入有效贷记金额'); return }
    const key = JSON.stringify([order.id, ids[0], reason.trim(), amount])
    if (complaint.current?.key !== key) complaint.current = { key, id: crypto.randomUUID() }
    setBusy(true)
    try {
      const note = await apiPost<{ name: string }>('/api/credit-notes', {
        action: 'historical_complaint', orderId: order.id, orderLineId: ids[0],
        reason: reason.trim(), creditAmountExTax: amount, complaintId: complaint.current.id,
      })
      complaint.current = null
      toast.success(`${isEn ? 'Credit note issued' : '贷记单已开具'} ${note.name}`)
      setOrder(null); setOrders([]); setQuery(''); setReason(''); setSelected({})
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '开具贷记单失败')
    } finally {
      setBusy(false)
    }
  }

  async function decide(row: RequestRow, action: 'approve' | 'reject') {
    const amountInput = row.redReturn ? window.prompt(isEn ? 'Credit amount before tax (€)' : '贷记金额（未税，€）') : null
    if (row.redReturn && amountInput === null) return
    const creditAmountExTax = row.redReturn ? Number(amountInput) : undefined
    if (row.redReturn && (!/^\d+(?:\.\d{1,2})?$/.test(amountInput?.trim() ?? '') || !(Number(creditAmountExTax) > 0))) {
      toast.error(isEn ? 'Enter a positive amount with up to two decimal places' : '请输入大于零的金额，最多两位小数')
      return
    }
    const reviewNote = row.redReturn ? '' : window.prompt(isEn ? 'Review note (optional)' : '审核备注（可选）') ?? ''
    if (action === 'reject' && !reviewNote.trim()) { toast.error(isEn ? 'A reason is required to reject' : '拒绝时请填写原因'); return }
    setBusy(true)
    try {
      const result = await apiPut<{ creditNote?: { id: string; name: string } }>(`/api/credit-note-requests/${row.id}`, { action, reviewNote, creditAmountExTax })
      toast.success(action === 'approve' ? `${isEn ? 'Request confirmed' : '申请已确认'} ${result.creditNote?.name ?? ''}` : (isEn ? 'Request rejected' : '已拒绝申请'))
      await load()
    } catch (e) { toast.error(e instanceof Error ? e.message : '处理失败') }
    finally { setBusy(false) }
  }

  const statusLabel = (row: RequestRow) => {
    if (row.status === 'PENDING' && row.deliveryConfirmationRequired && !row.deliveryConfirmedAt) return isEn ? 'Awaiting delivery confirmation' : '待配送确认'
    return ({ PENDING: isEn ? 'Awaiting Finance review' : '待财务审核', APPROVED: isEn ? 'Approved' : '已批准', REJECTED: isEn ? 'Rejected' : '已拒绝' }[row.status] ?? row.status)
  }
  const statusColor = (status: string) => status === 'PENDING' ? 'bg-amber-100 text-amber-800' : status === 'APPROVED' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'

  const fmt = (value: number) => `€${Number(value || 0).toFixed(2)}`
  const selectedTotal = (order?.lines ?? []).reduce((sum, line) => sum + (selected[line.id]?.creditAmountIncTax ?? 0), 0)

  return <main className="min-h-screen bg-gray-50 p-4 md:p-6">
    <div className="mx-auto max-w-7xl space-y-5">
      <header><h1 className="text-xl font-semibold text-gray-900">{canReview ? (isEn ? 'Finance Credit Request Review' : '财务贷记申请审核') : (isEn ? 'Sales Credit Requests' : '销售贷记申请')}</h1><p className="mt-1 text-sm text-gray-500">{isEn ? 'Sales submits a request. Delivery confirms delivery or return facts when required. Finance reviews the amount and creates the draft Credit Note. Actual goods returns continue through warehouse return review.' : '销售负责提交申请；需要时由配送确认配送或退货事实；财务审核金额并生成贷记单草稿。实际商品退回继续走仓库退货验收。'}</p></header>

      {canRequest && <section className="rounded-lg border bg-white p-4 space-y-4">
        <h2 className="font-medium">{isEn ? 'Price correction (no goods returned)' : '价格调整（无商品退回）'}</h2>
        {!order ? <>
          <div className="flex gap-2"><input value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') searchOrders() }} placeholder={isEn ? 'Search order number' : '搜索销售订单号'} className="min-w-0 flex-1 rounded border px-3 py-2 text-sm" /><button onClick={searchOrders} className="rounded bg-[#875A7B] px-4 py-2 text-sm text-white">{isEn ? 'Search' : '搜索'}</button></div>
          {orders.map(o => <button key={o.id} onClick={() => { setOrder(o); setSelected({}) }} className="block w-full rounded border px-3 py-2 text-left text-sm hover:bg-purple-50"><b>{o.code}</b><span className="ml-3 text-gray-600">{o.restaurantName}</span><span className="ml-3 text-gray-400">{o.deliveryDate}</span></button>)}
        </> : <>
          <div className="flex items-center justify-between rounded bg-gray-50 p-3 text-sm"><div><b>{order.code}</b><span className="ml-3">{order.restaurantName}</span></div><button onClick={() => setOrder(null)} className="text-[#714B67]">{isEn ? 'Change order' : '更换订单'}</button></div>
          <label className="block text-sm">{isEn ? 'Reason' : '申请原因'}<textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} className="mt-1 w-full rounded border px-3 py-2" /></label>
          <p className="text-xs text-gray-500">{isEn ? 'Enter the total amount to credit for each product line, including VAT. Delivered quantities stay unchanged; VAT is calculated from the original order line.' : '直接填写每行要退给客户的金额（含税）。实送数量保持不变，税额按原订单商品税率计算。'}</p>
          <div className="overflow-x-auto rounded border"><table className="w-full min-w-[840px] text-sm"><thead className="bg-gray-50"><tr><th className="p-2 text-left">{isEn ? 'Product' : '商品'}</th><th className="p-2 text-right">{isEn ? 'Delivered qty' : '实送数量'}</th><th className="p-2 text-right">{isEn ? 'Original unit price (ex. VAT)' : '原单价（未税）'}</th><th className="p-2 text-right">{isEn ? 'Credit for this line (inc. VAT)' : '本行贷记金额（含税）'}</th><th className="p-2 text-right">{isEn ? 'Adjusted unit price (ex. VAT)' : '调整后单价（未税）'}</th></tr></thead><tbody className="divide-y">{(order.lines ?? []).map(line => {
            const value = selected[line.id]
            const quantity = Number(line.invoicedQty || line.deliveredQty || 0)
            const rawTax = Number(line.taxRate ?? 0)
            const taxRate = rawTax > 1 ? rawTax / 100 : rawTax
            const creditInc = Number(value?.creditAmountIncTax ?? 0)
            const creditEx = creditInc > 0 ? Math.round((creditInc / (1 + taxRate)) * 100) / 100 : 0
            const adjusted = quantity > 0 ? Math.max(0, Number(line.unitPrice) - creditEx / quantity) : Number(line.unitPrice)
            const max = Math.round(quantity * Number(line.unitPrice) * (1 + taxRate) * 100) / 100
            return <tr key={line.id}>
              <td className="p-2"><label className="flex items-center gap-2"><input type="checkbox" disabled={quantity <= 0} checked={!!value} onChange={e => setSelected(s => ({ ...s, [line.id]: e.target.checked ? { creditAmountIncTax: 0 } : undefined as never }))} />{line.productName}</label></td>
              <td className="p-2 text-right">{quantity || '—'}</td>
              <td className="p-2 text-right">{fmt(Number(line.unitPrice))}</td>
              <td className="p-2 text-right"><input disabled={!value} type="number" min="0" max={max} step="0.01" value={value?.creditAmountIncTax || ''} onChange={e => setSelected(s => ({ ...s, [line.id]: { ...value!, creditAmountIncTax: Number(e.target.value) } }))} className="w-32 rounded border px-2 py-1 text-right" placeholder={isEn ? `Max ${fmt(max)}` : `最多 ${fmt(max)}`} /></td>
              <td className="p-2 text-right">{creditInc > 0 ? fmt(adjusted) : '—'}</td>
            </tr>
          })}</tbody><tfoot className="border-t bg-gray-50"><tr><td colSpan={3} className="p-2 text-right font-semibold">{isEn ? 'Total credit (inc. VAT)' : '贷记总额（含税）'}</td><td className="p-2 text-right font-bold">{fmt(selectedTotal)}</td><td /></tr></tfoot></table></div>
          <div className="flex flex-wrap justify-end gap-2">{canReview && <button disabled={busy} onClick={issueHistoricalComplaint} className="rounded border px-4 py-2 text-sm">{isEn ? 'Issue historical complaint credit' : '开具历史单客诉贷记'}</button>}{canRequest && <button disabled={busy || selectedTotal <= 0} onClick={submitRequest} className="rounded bg-[#875A7B] px-4 py-2 text-sm text-white disabled:opacity-50">{isEn ? 'Submit credit request' : '提交贷记申请'}</button>}</div>
        </>}
      </section>}

      <section className="rounded-lg border bg-white overflow-hidden"><div className="border-b bg-[#f3eff5] px-4 py-3 font-medium">{canReview ? (isEn ? 'Finance review queue' : '财务审核队列') : (isEn ? 'My submitted requests' : '我的申请')}</div><div className="overflow-x-auto"><table className="w-full min-w-[850px] text-sm"><thead className="bg-gray-50 text-gray-600"><tr><th className="p-3 text-left">{isEn ? 'Request' : '申请单号'}</th><th className="p-3 text-left">{isEn ? 'Customer / Order' : '客户／订单'}</th><th className="p-3 text-left">{isEn ? 'Reason' : '原因'}</th><th className="p-3 text-right">{isEn ? 'Credit total' : '贷记总额'}</th><th className="p-3 text-center">{isEn ? 'Status' : '状态'}</th><th className="p-3 text-left">{isEn ? 'Submitted by' : '申请人'}</th><th className="p-3 text-right">{isEn ? 'Action' : '处理'}</th></tr></thead><tbody className="divide-y">{rows.map(row => <tr key={row.id}><td className="p-3 font-mono">{row.name}<div className="text-xs text-gray-400">{new Date(row.requestDate).toLocaleDateString('en-GB')}</div></td><td className="p-3">{row.customerName}<div className="text-xs text-gray-400">{row.sourceOrderCode ?? row.sourceOrderId}</div></td><td className="p-3">{row.reason}{row.returnEvidence && <div className="mt-1 space-y-1 text-xs text-gray-600"><div>{isEn ? 'Received / credit qty: ' : '仓库实收 / 批准退货：'}{row.returnEvidence.warehouseAcceptedQuantity} / {row.returnEvidence.approvedQuantity} · {row.returnEvidence.disposition}</div><div>{row.returnEvidence.warehouseNote}</div><div>{row.returnEvidence.salesNote}</div><div>{row.returnEvidence.sourceTrip?.driverName} {row.returnEvidence.sourceTrip?.vehiclePlate}</div>{row.returnEvidence.photo && <a href={row.returnEvidence.photo} target="_blank" rel="noreferrer" className="underline">{isEn ? 'Return photo' : '退货照片'}</a>}</div>}<details className="mt-1 text-xs text-gray-500"><summary className="cursor-pointer">{isEn ? `${row.lines?.length ?? 0} item(s) — view details` : `${row.lines?.length ?? 0} 项商品 — 查看明细`}</summary><div className="mt-1 space-y-1">{row.lines?.map((line, index) => <div key={`${row.id}-${index}`} className="flex justify-between gap-3"><span>{line.productName} × {line.quantity}{line.amountSemantics === 'LINE_CREDIT_INCL_TAX' ? ` · ${isEn ? 'credit' : '本行贷记'} ${fmt(Number(line.creditAmountIncTax ?? line.subtotalIncTax))} · ${isEn ? 'original unit' : '原单价'} ${fmt(line.unitPrice)} · ${isEn ? 'adjusted unit' : '调整后单价'} ${fmt(line.adjustedUnitPriceExTax ?? 0)}` : line.discountAmount != null ? ` · ${isEn ? 'legacy discount' : '旧版折扣'} ${fmt(line.discountAmount)}` : ''}</span><span>{fmt(line.subtotalIncTax)}</span></div>)}</div></details></td><td className="p-3 text-right font-medium">{row.redReturn && row.status === 'PENDING' ? (isEn ? 'Set by Finance' : '会计定额') : fmt(row.totalIncTax)}</td><td className="p-3 text-center"><span className={`rounded-full px-2 py-1 text-xs ${statusColor(row.status)}`}>{statusLabel(row)}</span>{row.deliveryConfirmationRequired && row.deliveryConfirmedAt && <div className="mt-1 text-xs text-green-700">{isEn ? 'Delivery confirmed' : '配送已确认'} · {row.deliveryConfirmedByName ?? '—'}{row.deliveryConfirmationNote ? ` · ${row.deliveryConfirmationNote}` : ''}</div>}{row.reviewNote && <div className="mt-1 text-xs text-gray-500">{row.reviewNote}</div>}</td><td className="p-3">{row.requestedByName ?? '—'}</td><td className="p-3 text-right">{canReview && row.status === 'PENDING' ? <span className="inline-flex gap-2">{!row.redReturn && <button disabled={busy} onClick={() => decide(row, 'reject')} className="rounded border px-2 py-1 text-red-700">{isEn ? 'Reject' : '拒绝'}</button>}<button disabled={busy || (row.deliveryConfirmationRequired === true && !row.deliveryConfirmedAt)} onClick={() => decide(row, 'approve')} className="rounded bg-[#875A7B] px-2 py-1 text-white disabled:opacity-50">{row.deliveryConfirmationRequired && !row.deliveryConfirmedAt ? (isEn ? 'Awaiting delivery check' : '等待配送确认') : row.redReturn ? (isEn ? 'Issue credit note' : '开具贷记单') : row.sourceReturnId ? (isEn ? 'Confirm return' : '确认退货') : (isEn ? 'Approve & create draft' : '批准并生成草稿')}</button></span> : row.creditNoteId ? <a className="text-[#714B67] underline" href={`${locale === routing.defaultLocale ? '' : `/${locale}`}/classic/operator/credit-notes/${row.creditNoteId}`}>{isEn ? 'Open credit note' : '查看贷记单'}</a> : '—'}</td></tr>)}</tbody></table>{!rows.length && <p className="p-10 text-center text-sm text-gray-400">{isEn ? 'No requests yet' : '暂无申请'}</p>}</div></section>
    </div>
  </main>
}
