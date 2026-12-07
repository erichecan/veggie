'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useLocale } from 'next-intl'
import { toast } from 'sonner'
import { routing } from '@/i18n/routing'
import { apiDelete, apiGet, apiPut } from '@/lib/api'
import { Button } from '@/components/ui/button'
import ProductSearchInput from '@/components/classic/ProductSearchInput'
import CreditNoteAllocations from '@/components/classic/CreditNoteAllocations'
import { formatDateOnly } from '@/lib/format-date'

type Status = 'DRAFT' | 'CONFIRMED' | 'SETTLED' | 'CANCELLED'
interface Product { id: string; name: string; internalRef?: string | null; listPrice?: number; price?: number; standardPrice?: number }
interface Line {
  id: string
  productId: string
  productName: string
  quantity: number
  unitPrice: number
  taxRate: number
  reason?: string | null
  sourceOrderId?: string | null
  sourceOrderLineId?: string | null
  sourceOrderCode?: string | null
  sourceTripId?: string | null
  sourceReturnId?: string | null
  sequence: number
}
interface Note {
  id: string; name: string; customerId: string; customerName: string; creditDate: string
  currency: string; subtotalExTax: number; totalTax: number; totalIncTax: number
  amountRemaining?: number; amountFunded?: number; amountAvailable?: number; status: Status; notes?: string | null; lines: Line[]
  unbilledOrderCredit?: boolean
  sourceInvoice?: { id: string; name: string; invoiceDate?: string } | null
}
const statusLabel: Record<Status, { zh: string; en: string }> = {
  DRAFT: { zh: '草稿', en: 'Draft' }, CONFIRMED: { zh: '已确认', en: 'Confirmed' },
  SETTLED: { zh: '已付款', en: 'Paid' }, CANCELLED: { zh: '已作废', en: 'Cancelled' },
}

export default function CreditNoteDetailPage() {
  const params = useParams<{ id: string }>()
  const id = params.id
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const router = useRouter()
  const [note, setNote] = useState<Note | null>(null)
  const [products, setProducts] = useState<Product[]>([])
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [lines, setLines] = useState<Line[]>([])
  const [notes, setNotes] = useState('')
  const [creditDate, setCreditDate] = useState('')
  const [actionFeedback, setActionFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const [cn, ps] = await Promise.all([
        apiGet<Note>(`/api/credit-notes/${id}`),
        apiGet<Product[]>('/api/products?status=ACTIVE&sellable=1&slim=1'),
      ])
      setNote(cn)
      setProducts(ps)
      setLines(cn.lines.map((line, i) => ({ ...line, sequence: line.sequence ?? i })))
      setNotes(cn.notes ?? '')
      setCreditDate(cn.creditDate.slice(0, 10))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to load credit note' : '加载贷记单失败'))
    }
  }, [id, isEn])
  useEffect(() => { load() }, [load])

  const total = useMemo(() => lines.reduce((sum, line) => sum + Number(line.quantity || 0) * Number(line.unitPrice || 0) * (1 + Number(line.taxRate || 0)), 0), [lines])
  const canEdit = note?.status === 'DRAFT'

  function addLine() {
    setLines(current => [...current, { id: `new-${Date.now()}-${Math.random()}`, productId: '', productName: '', quantity: 1, unitPrice: 0, taxRate: 0, reason: '', sequence: current.length }])
  }

  async function save() {
    if (!note) return
    setBusy(true)
    setActionFeedback(null)
    try {
      const saved = await apiPut<Note>(`/api/credit-notes/${note.id}`, {
        notes,
        creditDate,
        lines: lines.map(({ productId, productName, quantity, unitPrice, taxRate, reason, sourceOrderId, sourceOrderLineId, sourceTripId, sourceReturnId, sequence }) => ({ productId, productName, quantity, unitPrice, taxRate, reason, sourceOrderId, sourceOrderLineId, sourceTripId, sourceReturnId, sequence })),
      })
      setNote(saved)
      setLines(saved.lines.map((line, i) => ({ ...line, sequence: line.sequence ?? i })))
      setEditing(false)
      setActionFeedback({ type: 'success', text: isEn ? 'Draft saved; status updated.' : '草稿已保存；当前状态已更新。' })
      toast.success(isEn ? 'Draft saved' : '草稿已保存')
      await load()
    } catch (e) {
      const message = e instanceof Error ? e.message : (isEn ? 'Failed to save draft' : '保存草稿失败')
      setActionFeedback({ type: 'error', text: message })
      toast.error(message)
    } finally { setBusy(false) }
  }

  async function changeStatus(status: 'CONFIRMED' | 'CANCELLED') {
    if (!note) return
    if (status === 'CONFIRMED' && (!lines.length || total <= 0)) {
      toast.error(isEn ? 'Add at least one line with an amount greater than zero before confirming.' : '确认前请至少添加一条金额大于零的商品明细。')
      return
    }
    if (status === 'CANCELLED' && !window.confirm(isEn ? `Cancel ${note.name}?` : `确认作废 ${note.name}？`)) return
    setBusy(true)
    setActionFeedback(null)
    try {
      if (editing) {
        await apiPut(`/api/credit-notes/${note.id}`, {
          notes,
          creditDate,
          lines: lines.map(({ productId, productName, quantity, unitPrice, taxRate, reason, sourceOrderId, sourceOrderLineId, sourceTripId, sourceReturnId, sequence }) => ({ productId, productName, quantity, unitPrice, taxRate, reason, sourceOrderId, sourceOrderLineId, sourceTripId, sourceReturnId, sequence })),
        })
      }
      const updated = await apiPut<Note>(`/api/credit-notes/${note.id}`, { status })
      setNote(updated)
      setEditing(false)
      setActionFeedback({ type: 'success', text: status === 'CONFIRMED'
        ? (isEn ? 'Credit note confirmed; the status is now Confirmed.' : '贷记单已确认；状态已更新为“已确认”。')
        : (isEn ? 'Credit note cancelled; the status is now Cancelled.' : '贷记单已作废；状态已更新为“已作废”。') })
      toast.success(status === 'CONFIRMED'
        ? (note.unbilledOrderCredit
          ? (isEn ? 'Credit note confirmed. Customer credit becomes available as driver collection is verified.' : '贷记单已确认；司机收款核实后，客户信用额会自动开放使用。')
          : (isEn ? 'Credit note confirmed' : '贷记单已确认'))
        : (isEn ? 'Credit note cancelled' : '贷记单已作废'))
      await load()
    } catch (e) {
      const message = e instanceof Error ? e.message : (isEn ? 'Operation failed' : '操作失败')
      setActionFeedback({ type: 'error', text: message })
      toast.error(message)
    } finally { setBusy(false) }
  }

  async function removeDraft() {
    if (!note || !window.confirm(isEn ? `Delete draft ${note.name}?` : `确认删除草稿 ${note.name}？`)) return
    setBusy(true)
    try {
      await apiDelete(`/api/credit-notes/${note.id}`)
      toast.success(isEn ? 'Draft deleted' : '草稿已删除')
      router.push(`${prefix}/classic/operator/credit-notes`)
    } catch (e) { toast.error(e instanceof Error ? e.message : (isEn ? 'Delete failed' : '删除失败')) }
    finally { setBusy(false) }
  }

  if (!note) return <div className="p-6 text-sm text-gray-500">{isEn ? 'Loading credit note…' : '正在加载贷记单…'}</div>
  const editableNow = editing && canEdit
  const activeLines = editableNow ? lines : note.lines
  const orderBasedWithoutInvoice = activeLines.some(line => line.sourceOrderId || line.sourceReturnId) && !note.sourceInvoice && !note.unbilledOrderCredit
  const effectiveCreditDate = editableNow ? creditDate : note.creditDate.slice(0, 10)
  const sourceInvoiceDate = note.sourceInvoice?.invoiceDate?.slice(0, 10)
  const dateBeforeInvoice = Boolean(sourceInvoiceDate && effectiveCreditDate && effectiveCreditDate < sourceInvoiceDate)
  const confirmationBlockers = [
    (!activeLines.length || total <= 0) ? (isEn ? 'Add at least one line with an amount greater than zero.' : '至少添加一条金额大于零的明细。') : null,
    orderBasedWithoutInvoice ? (isEn ? 'The source order/return has no uniquely matched posted invoice.' : '来源订单/退货尚未匹配到唯一的已过账发票。') : null,
    dateBeforeInvoice ? (isEn ? 'The credit note date cannot be earlier than the source invoice date.' : '贷记单日期不能早于来源发票日期。') : null,
  ].filter((item): item is string => Boolean(item))
  const awaitingFunding = Boolean(note.unbilledOrderCredit && note.status === 'CONFIRMED' && Number(note.amountFunded ?? 0) + 0.005 < Number(note.totalIncTax))
  const badge = note.status === 'CONFIRMED' ? 'bg-blue-100 text-blue-700' : note.status === 'SETTLED' ? 'bg-green-100 text-green-700' : note.status === 'CANCELLED' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-700'
  const badgeLabel = awaitingFunding ? (isEn ? 'Awaiting collection' : '待收款核实') : statusLabel[note.status][isEn ? 'en' : 'zh']

  return <div className="min-h-full bg-gray-50 p-4 md:p-6">
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href={`${prefix}/classic/operator/credit-notes`} className="text-sm text-[#714B67] hover:underline">← {isEn ? 'Back to credit notes' : '返回贷记单列表'}</Link>
          <div className="mt-2 flex items-center gap-3"><h1 className="font-mono text-2xl font-semibold">{note.name}</h1><span className={`rounded-full px-2.5 py-1 text-xs font-medium ${awaitingFunding ? 'bg-amber-100 text-amber-800' : badge}`}>{badgeLabel}</span></div>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEdit && !editing && <Button variant="outline" onClick={() => setEditing(true)}>{isEn ? 'Edit draft' : '编辑草稿'}</Button>}
          {canEdit && editing && <><Button variant="outline" disabled={busy} onClick={() => { setEditing(false); setLines(note.lines); setNotes(note.notes ?? ''); setCreditDate(note.creditDate.slice(0, 10)) }}>{isEn ? 'Discard' : '放弃修改'}</Button><Button disabled={busy} onClick={save}>{isEn ? 'Save draft' : '保存草稿'}</Button></>}
          {canEdit && <><Button variant="outline" disabled={busy} onClick={removeDraft}>{isEn ? 'Delete' : '删除'}</Button><Button disabled={busy || editing || confirmationBlockers.length > 0} onClick={() => changeStatus('CONFIRMED')}>{busy ? (isEn ? 'Confirming…' : '确认中…') : (isEn ? 'Confirm' : '确认贷记单')}</Button></>}
          {note.status === 'CONFIRMED' && <Button variant="outline" disabled={busy} onClick={() => changeStatus('CANCELLED')}>{isEn ? 'Cancel credit note' : '作废贷记单'}</Button>}
        </div>
      </div>

      <section aria-label={isEn ? 'Credit note process' : '贷记单处理进度'} className="rounded-xl border border-violet-200 bg-white p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-violet-950">{isEn ? 'Process status' : '处理进度'}</h2>
          <span className="text-sm font-medium text-gray-700">{isEn ? 'Current step' : '当前步骤'}：{note.status === 'DRAFT' ? (isEn ? 'Ready for confirmation' : '待确认贷记单') : note.status === 'CONFIRMED' ? (awaitingFunding ? (isEn ? 'Awaiting collection verification' : '待司机收款核实') : (isEn ? 'Ready to allocate or refund' : '待抵扣发票或退款')) : note.status === 'SETTLED' ? (isEn ? 'Completed' : '已结清') : (isEn ? 'Cancelled' : '已作废')}</span>
        </div>
        <div className="grid gap-2 md:grid-cols-3">
          {[
            { label: isEn ? '1 · Prepare lines and source' : '1 · 准备明细与来源', done: note.status !== 'DRAFT', active: note.status === 'DRAFT' },
            { label: isEn ? '2 · Confirm and post journal' : '2 · 确认并生成会计凭证', done: note.status === 'CONFIRMED' || note.status === 'SETTLED', active: note.status === 'DRAFT' },
            { label: isEn ? '3 · Allocate or refund' : '3 · 抵扣发票或退款', done: note.status === 'SETTLED', active: note.status === 'CONFIRMED' },
          ].map(step => <div key={step.label} className={`rounded border px-3 py-2 text-sm ${step.done ? 'border-green-200 bg-green-50 text-green-800' : step.active ? 'border-violet-200 bg-violet-50 text-violet-900' : 'border-gray-200 bg-gray-50 text-gray-500'}`}>
            <span className="mr-2">{step.done ? '✓' : step.active ? '●' : '○'}</span>{step.label}{step.active && <span className="ml-2 text-xs">{isEn ? 'Current' : '当前'}</span>}
          </div>)}
        </div>
        {note.status === 'DRAFT' && confirmationBlockers.length > 0 && <div role="alert" className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <div className="font-semibold">{isEn ? 'Confirmation is blocked. Resolve:' : '暂不能确认，请先处理：'}</div>
          <ul className="mt-1 list-inside list-disc">{confirmationBlockers.map(blocker => <li key={blocker}>{blocker}</li>)}</ul>
          <p className="mt-1 text-xs">{isEn ? 'Until confirmed, no accounting journal is posted and the note cannot be allocated or refunded.' : '确认完成前不会生成会计凭证，也不能抵扣发票或退款。'}</p>
        </div>}
        {note.unbilledOrderCredit && <div className="mt-3 rounded border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
          {isEn ? 'Driver cash verification is a separate follow-up step. It does not block confirming this credit note; it determines how much customer credit becomes available to allocate or refund.' : '司机交款核实是独立的后续步骤，不阻止确认这张贷记单；它决定有多少客户信用额可供抵扣或退款。'}
          {note.status === 'CONFIRMED' && <Link className="ml-2 font-medium text-[#714B67] underline" href={`${prefix}/classic/finance/accounting`}>{isEn ? 'Go to driver cash confirmation' : '前往司机交款确认'} →</Link>}
        </div>}
        {actionFeedback && <p role={actionFeedback.type === 'error' ? 'alert' : 'status'} className={`mt-3 rounded border px-3 py-2 text-sm ${actionFeedback.type === 'error' ? 'border-red-200 bg-red-50 text-red-800' : 'border-green-200 bg-green-50 text-green-800'}`}>
          {actionFeedback.type === 'success' ? '✓ ' : ''}{actionFeedback.text}
        </p>}
      </section>

      <section className="grid gap-4 rounded-xl border bg-white p-5 md:grid-cols-2">
        <div><div className="text-xs uppercase text-gray-500">{isEn ? 'Customer' : '客户'}</div><div className="mt-1 font-semibold">{note.customerName}</div></div>
        <div><div className="text-xs uppercase text-gray-500">{isEn ? 'Credit note date' : '贷记单日期'}</div>{editableNow ? <><input aria-label={isEn ? 'Credit note date' : '贷记单日期'} type="date" required value={creditDate} onChange={e => setCreditDate(e.target.value)} className="mt-1 rounded border px-2 py-1.5" /><p className="mt-1 text-xs text-gray-500">{isEn ? 'Choose the accounting date that matches the related invoice period.' : '可选择与关联发票所属期间相符的会计日期。'}</p></> : <div className="mt-1">{formatDateOnly(note.creditDate)}</div>}</div>
        <div><div className="text-xs uppercase text-gray-500">{isEn ? 'Source invoice reference' : '来源发票参考'}</div>{note.sourceInvoice ? <Link className="mt-1 inline-block font-mono text-[#714B67] hover:underline" href={`${prefix}/classic/finance/invoices/${note.sourceInvoice.id}`}>{note.sourceInvoice.name}</Link> : note.unbilledOrderCredit ? <div className="mt-1 text-blue-700">{isEn ? 'Customer credit · no invoice linked' : '客户信用额 · 未关联发票'}</div> : <div className="mt-1 text-gray-400">—</div>}</div>
        <div><div className="text-xs uppercase text-gray-500">{isEn ? 'Notes' : '备注'}</div>{editableNow ? <textarea value={notes} onChange={e => setNotes(e.target.value)} maxLength={1000} rows={2} className="mt-1 w-full rounded border px-2 py-1" /> : <div className="mt-1 whitespace-pre-wrap">{note.notes || '—'}</div>}</div>
      </section>
      {orderBasedWithoutInvoice && <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
        {isEn
          ? 'This credit note has an order/return source but no uniquely matched posted invoice. Finance must review it. For an unbilled same-day return, adjust the delivered quantity and invoice the net quantity; do not issue a credit note.'
          : '此贷记单有订单/退货来源，但未匹配到唯一的已过账原发票，须由会计核查。若属于尚未开票的当日退货，应调整最终实送数量后开票，不应开具 Credit Note。'}
      </div>}
      {note.unbilledOrderCredit && <div role="status" className={`rounded-lg border px-4 py-3 text-sm ${awaitingFunding ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-blue-200 bg-blue-50 text-blue-800'}`}>
          {note.status === 'CONFIRMED' && Number(note.amountFunded ?? 0) + 0.005 < Number(note.totalIncTax)
            ? (isEn
              ? `Confirmed; awaiting driver collection. Verified €${Number(note.amountFunded ?? 0).toFixed(2)} of €${Number(note.totalIncTax).toFixed(2)}. Available now: €${Number(note.amountAvailable ?? 0).toFixed(2)}.`
              : `贷记单已确认，待司机交账核实。已核实 €${Number(note.amountFunded ?? 0).toFixed(2)} / €${Number(note.totalIncTax).toFixed(2)}；当前可用 €${Number(note.amountAvailable ?? 0).toFixed(2)}。`)
            : note.status === 'DRAFT'
              ? (isEn
                ? 'After confirmation, the system will verify the driver’s collection. Only verified excess will be available as customer credit.'
                : '确认后，系统会核实司机实收；只有核实后的超收金额才可作为客户信用额使用。')
              : (isEn
                ? `Driver collection verified: €${Number(note.amountFunded ?? 0).toFixed(2)}. Available to apply or refund: €${Number(note.amountAvailable ?? 0).toFixed(2)}.`
                : `司机已核实收款 €${Number(note.amountFunded ?? 0).toFixed(2)}；当前可抵扣或退款 €${Number(note.amountAvailable ?? 0).toFixed(2)}。`)}
      </div>}

      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="flex items-center justify-between border-b bg-[#f3eff5] px-5 py-3"><h2 className="font-semibold">{isEn ? 'Credit note lines' : '贷记单明细'}</h2>{editableNow && <Button variant="outline" size="sm" onClick={addLine}>+ {isEn ? 'Add a product' : '添加商品'}</Button>}</div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[920px] text-sm">
            <thead className="border-b bg-gray-50 text-xs text-gray-500"><tr><th className="px-4 py-3 text-left">{isEn ? 'Product' : '商品'}</th><th className="px-4 py-3 text-left">{isEn ? 'Source order' : '来源订单'}</th><th className="px-4 py-3 text-right">{isEn ? 'Qty' : '数量'}</th><th className="px-4 py-3 text-right">{isEn ? 'Unit price' : '单价'}</th><th className="px-4 py-3 text-right">{isEn ? 'Tax %' : '税率 %'}</th><th className="px-4 py-3 text-right">{isEn ? 'Total incl. tax' : '含税小计'}</th><th className="px-4 py-3 text-left">{isEn ? 'Reason' : '原因'}</th>{editableNow && <th />}</tr></thead>
            <tbody className="divide-y divide-gray-100">
              {lines.map((line, index) => <tr key={line.id}>
                <td className="min-w-64 px-4 py-3">{editableNow ? <ProductSearchInput<Product> value={line.productName} onChange={value => setLines(rows => rows.map((row, i) => i === index ? { ...row, productName: value, productId: '' } : row))} onSelect={product => setLines(rows => rows.map((row, i) => i === index ? { ...row, productId: product.id, productName: product.name } : row))} products={products} placeholder={isEn ? 'Search products…' : '搜索商品…'} inputClassName="w-full rounded border px-2 py-1.5" portalDropdown /> : line.productName}</td>
                <td className="px-4 py-3">{line.sourceOrderId ? <Link className="font-mono text-[#714B67] hover:underline" href={`${prefix}/classic/operator/orders/${line.sourceOrderId}`}>{line.sourceOrderCode || line.sourceOrderId.slice(-8)}</Link> : '—'}</td>
                <td className="px-4 py-3 text-right">{editableNow ? <input aria-label="Quantity" type="number" min="0.001" step="0.001" value={line.quantity} onChange={e => setLines(rows => rows.map((row, i) => i === index ? { ...row, quantity: Number(e.target.value) } : row))} className="w-24 rounded border px-2 py-1 text-right" /> : line.quantity}</td>
                <td className="px-4 py-3 text-right">{editableNow ? <input aria-label="Unit price" type="number" min="0" step="0.01" value={line.unitPrice} onChange={e => setLines(rows => rows.map((row, i) => i === index ? { ...row, unitPrice: Number(e.target.value) } : row))} className="w-28 rounded border px-2 py-1 text-right" /> : `€${Number(line.unitPrice).toFixed(2)}`}</td>
                <td className="px-4 py-3 text-right">{editableNow ? <input aria-label="Tax rate" type="number" min="0" step="0.01" value={Number(line.taxRate) * 100} onChange={e => setLines(rows => rows.map((row, i) => i === index ? { ...row, taxRate: Number(e.target.value) / 100 } : row))} className="w-20 rounded border px-2 py-1 text-right" /> : `${(Number(line.taxRate) * 100).toFixed(1)}%`}</td>
                <td className="px-4 py-3 text-right font-medium">€{(Number(line.quantity) * Number(line.unitPrice) * (1 + Number(line.taxRate))).toFixed(2)}</td>
                <td className="px-4 py-3">{editableNow ? <input value={line.reason ?? ''} onChange={e => setLines(rows => rows.map((row, i) => i === index ? { ...row, reason: e.target.value } : row))} className="w-full min-w-40 rounded border px-2 py-1" /> : (line.reason || '—')}</td>
                {editableNow && <td className="px-3 py-3"><button className="text-red-600" onClick={() => setLines(rows => rows.filter((_, i) => i !== index).map((row, i) => ({ ...row, sequence: i })))}>{isEn ? 'Remove' : '删除'}</button></td>}
              </tr>)}
              {lines.length === 0 && <tr><td colSpan={editableNow ? 8 : 7} className="px-4 py-12 text-center text-gray-400">{editableNow ? (isEn ? 'Blank draft. Add products when ready.' : '空白草稿，可按需添加商品明细。') : (isEn ? 'No lines' : '暂无明细')}</td></tr>}
            </tbody>
            <tfoot className="border-t bg-gray-50"><tr><td colSpan={5} className="px-4 py-3 font-semibold">{isEn ? 'Total (incl. tax)' : '含税合计'}</td><td className="px-4 py-3 text-right text-base font-bold">€{(editableNow ? total : Number(note.totalIncTax)).toFixed(2)}</td><td colSpan={editableNow ? 2 : 1} /></tr></tfoot>
          </table>
        </div>
      </section>

      {!canEdit && <CreditNoteAllocations key={note.id} creditNoteId={note.id} isEn={isEn} onChanged={load} />}
    </div>
  </div>
}
