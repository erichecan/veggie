'use client'
import { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { toast } from 'sonner'
import { apiGet, apiPut, apiPost } from '@/lib/api'
import type { Invoice } from '@/lib/types'
import { Button } from '@/components/ui/button'
import ActionLogPanel from '@/components/shared/action-log-panel'
import { GiftAmount } from '@/components/shared/gift-amount'
import Link from 'next/link'
import { toInvoiceLineViews, isOrderBasedInvoice, formatMoney } from '@/lib/invoice-lines-view'
import { useRefetchOnFocus } from '@/lib/hooks/use-refetch-on-focus'
import { hasPermission, useAbility } from '@/lib/permissions'
import InvoiceCreditNotes from '@/components/classic/InvoiceCreditNotes'
import { formatDateOnly } from '@/lib/format-date'

const PURPLE = '#875A7B'

interface PaymentRow {
  id: string
  amount: number
  method: string
  paidAt: string
  note?: string | null
  createdBy?: string | null
  paymentJournal?: { id: string; code: string; name: string } | null
}

interface PaymentJournalOption {
  id: string
  code: string
  name: string
  type: string
  currencyCode: string
}

const METHOD_LABEL_ZH: Record<string, string> = { cash: '现金', transfer: '转账', cheque: '支票', pos_card: '银行卡', direct_debit: 'Direct Debit', other: '其他' }
const METHOD_LABEL_EN: Record<string, string> = { cash: 'Cash', transfer: 'Bank transfer', cheque: 'Cheque', pos_card: 'POS card', direct_debit: 'Direct Debit', other: 'Other' }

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
  draft: 'bg-gray-100 text-gray-700',
  posted: 'bg-purple-100 text-purple-700',
  paid: 'bg-green-100 text-green-700',
  cancelled: 'bg-red-100 text-red-700',
  superseded: 'bg-amber-100 text-amber-700',
}

function todayDateInput() {
  const today = new Date()
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
}

export default function ClassicInvoiceDetailPage() {
  const params = useParams()
  const router = useRouter()
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const METHOD_LABEL = isEn ? METHOD_LABEL_EN : METHOD_LABEL_ZH
  const STATUS_LABEL = isEn ? STATUS_LABEL_EN : STATUS_LABEL_ZH
  const ability = useAbility()
  const canCreateCreditNote = hasPermission(ability, 'finance.credit_note.create')
  const canEditInvoice = hasPermission(ability, 'finance.invoice.update')
  const canCancelInvoice = hasPermission(ability, 'finance.invoice.cancel')
  const [inv, setInv] = useState<Invoice | null>(null)
  const [payments, setPayments] = useState<PaymentRow[]>([])
  const [paymentJournals, setPaymentJournals] = useState<PaymentJournalOption[]>([])
  const [payAmount, setPayAmount] = useState('')
  const [payJournalCode, setPayJournalCode] = useState('BANK')
  const [payNote, setPayNote] = useState('')
  const [payDate, setPayDate] = useState(todayDateInput)
  const [payBusy, setPayBusy] = useState(false)
  const [editingLines, setEditingLines] = useState(false)
  const [editLines, setEditLines] = useState<Array<Record<string, unknown>>>([])
  const [editBusy, setEditBusy] = useState(false)
  const [creditNoteBusy, setCreditNoteBusy] = useState(false)
  const [invoiceDateBusy, setInvoiceDateBusy] = useState(false)

  async function load() {
    try {
      const found = await apiGet<Invoice>(`/api/invoices/${params.id}`)
      if (!found) { setInv(null); return }
      setInv({ ...found, status: found.status?.toLowerCase() as Invoice['status'] ?? found.status })
      apiGet<PaymentRow[]>(`/api/payments?invoiceId=${params.id}`)
        .then(setPayments)
        .catch(() => {})
      apiGet<PaymentJournalOption[]>('/api/payments?journals=1')
        .then(setPaymentJournals)
        .catch(() => {})
    } catch {
      setInv(null)
    }
  }

  useEffect(() => { load() }, [params.id])

  // 发票/收款记录在别的 tab 改了之后，切回这个已打开的页面希望看到最新结果；
  // 不接 M2——这页没有常驻编辑态表单，payAmount/payMethod/payNote 是记一笔付款就提交
  // 的快捷小表单，load() 只换 inv/payments 不碰这几个 state，不会被背景刷新冲掉
  useRefetchOnFocus([load])

  async function addPayment(amount: number) {
    if (!inv) return
    if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) {
      toast.error(isEn ? 'Please choose a payment date' : '请选择收款日期')
      return
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error(isEn ? 'Please enter a valid payment amount' : '请输入有效的收款金额')
      return
    }
    const selectedYear = Number(payDate.slice(0, 4))
    const currentYear = new Date().getFullYear()
    if (selectedYear !== currentYear && !window.confirm(isEn
      ? `The payment date is outside the current financial year (${currentYear}). Keep this date?`
      : `收款日期不属于当前财年（${currentYear}），可能录入有误。仍要使用 ${payDate} 吗？`)) return
    setPayBusy(true)
    try {
      await apiPost('/api/accounting/receipt-handoffs', {
        invoiceIds: [inv.id], idempotencyKey: crypto.randomUUID(), amount, paymentJournalCode: payJournalCode,
        paidAt: `${payDate}T00:00:00.000Z`, note: payNote || undefined,
      })
      toast.success(isEn ? `€${amount.toFixed(2)} received and sent to accounting A for paper verification` : `已登记实收 €${amount.toFixed(2)}，并转交会计 A 核对纸单后销账`)
      setPayAmount(''); setPayNote('')
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : (isEn ? 'Failed to record payment' : '登记收款失败'))
    } finally {
      setPayBusy(false)
    }
  }

  async function updateInvoiceDate(value: string) {
    if (!inv || !value || value === (inv.invoiceDate ?? '').slice(0, 10)) return
    setInvoiceDateBusy(true)
    try {
      const updated = await apiPut<Invoice>(`/api/invoices/${inv.id}`, { invoiceDate: value })
      setInv({ ...inv, ...updated })
      toast.success(isEn ? 'Invoice date updated' : '发票日期已更新')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (isEn ? 'Date update failed' : '更新日期失败'))
    } finally { setInvoiceDateBusy(false) }
  }

  async function handlePost() {
    if (!inv) return
    try {
      // 走专用过账接口:生成会计凭证 + 回写 invoicedQty(不能用 PUT 直接改状态绕过)
      const res = await apiPost<{ warning?: string }>(`/api/invoices/${inv.id}/post`, {})
      setInv({ ...inv, status: 'posted', postedAt: new Date().toISOString() })
      toast.success(res?.warning
        ? (isEn ? `Posted, but ${res.warning}` : `已确认,但${res.warning}`)
        : (isEn ? 'Invoice posted' : '发票已确认（Posted）'))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : (isEn ? 'Operation failed' : '操作失败'))
    }
  }

  // 全额收款:走 payments API 留分笔流水,付清后服务端自动转 PAID
  async function handlePay() {
    if (!inv) return
    await addPayment(inv.amountDue)
  }

  async function handleCancel() {
    if (!inv) return
    if (!confirm(isEn ? 'Confirm cancelling this invoice?' : '确认取消此发票？')) return
    const updated: Invoice = { ...inv, status: 'cancelled' }
    try {
      await apiPut(`/api/invoices/${inv.id}`, { status: 'cancelled' })
      setInv(updated)
      toast.success(isEn ? 'Invoice cancelled' : '发票已取消')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : (isEn ? 'Operation failed' : '操作失败'))
    }
  }

  async function handleResetToDraft() {
    if (!inv || !confirm(isEn ? 'Reset this unpaid invoice to draft? Its posted journal entry will be reversed.' : '将这张未收款发票退回草稿？系统会保留原凭证并生成一张冲销凭证。')) return
    try {
      await apiPost(`/api/invoices/${inv.id}/reset-to-draft`, {})
      toast.success(isEn ? 'Invoice reset to draft' : '发票已退回草稿')
      await load()
    } catch (err) { toast.error(err instanceof Error ? err.message : (isEn ? 'Reset failed' : '退回草稿失败')) }
  }

  async function handleCreateCreditNote() {
    if (!inv) return
    setCreditNoteBusy(true)
    try {
      const creditNote = await apiPost<{ id: string; name: string }>(`/api/invoices/${inv.id}/credit-note`, {})
      toast.success(isEn ? `Blank draft credit note ${creditNote.name} created` : `已创建空白贷记单草稿 ${creditNote.name}`)
      router.push(`${prefix}/classic/operator/credit-notes/${creditNote.id}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : (isEn ? 'Failed to create credit note' : '创建贷记单失败'))
    } finally {
      setCreditNoteBusy(false)
    }
  }

  async function saveDraftLines() {
    if (!inv) return
    setEditBusy(true)
    try {
      await apiPut(`/api/invoices/${inv.id}`, { lines: editLines })
      setEditingLines(false)
      toast.success(isEn ? 'Invoice lines saved' : '发票明细已保存')
      await load()
    } catch (err) { toast.error(err instanceof Error ? err.message : (isEn ? 'Save failed' : '保存失败')) }
    finally { setEditBusy(false) }
  }

  if (!inv) {
    return (
      <div className="text-center py-20 text-gray-400">
        {isEn ? 'Invoice not found or has been deleted' : '发票不存在或已删除'}
        <div className="mt-4">
          <Button variant="outline" onClick={() => router.push(`${prefix}/classic/finance/invoices`)}>
            {isEn ? 'Back to list' : '返回列表'}
          </Button>
        </div>
      </div>
    )
  }

  // 发票行有两种结构（Odoo 历史按订单 / 现在开票按商品明细），归一后再渲染
  const lineViews = toInvoiceLineViews(inv.lines ?? [], isEn)
  const orderBased = isOrderBasedInvoice(inv.lines ?? [])

  return (
    <div className="w-full p-4">
      {/* 顶部操作栏 */}
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <button
            onClick={() => router.push(`${prefix}/classic/finance/invoices`)}
            className="text-sm text-gray-500 hover:text-gray-700"
          >
            {isEn ? '← Back to invoices' : '← 返回发票列表'}
          </button>
          <h1 className="text-2xl font-bold text-gray-900">{inv.name}</h1>
          <span className={`px-2.5 py-1 rounded-full text-xs font-semibold ${STATUS_COLOR[inv.status]}`}>
            {STATUS_LABEL[inv.status]}
          </span>
        </div>
        <div className="flex gap-2">
          {canCreateCreditNote && ['posted', 'paid'].includes(inv.status) && (
            <Button variant="outline" onClick={handleCreateCreditNote} disabled={creditNoteBusy}>
              {creditNoteBusy ? (isEn ? 'Creating…' : '创建中…') : (isEn ? 'Add credit note' : '创建贷记单')}
            </Button>
          )}
          <Link
            href={`${prefix}/classic/finance/invoices/${inv.id}/print`}
            target="_blank"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
          >
            {isEn ? '↓ Download PDF' : '↓ 下载 PDF'}
          </Link>
          {inv.status === 'draft' && (
            <>
              {canEditInvoice && !editingLines && <Button variant="outline" onClick={() => { setEditLines(inv.lines.map(line => ({ ...line } as unknown as Record<string, unknown>))); setEditingLines(true) }}>{isEn ? 'Edit lines' : '编辑明细'}</Button>}
              {canEditInvoice && editingLines && <>
                <Button variant="outline" disabled={editBusy} onClick={() => setEditingLines(false)}>{isEn ? 'Discard changes' : '放弃修改'}</Button>
                <Button disabled={editBusy} onClick={saveDraftLines} style={{ background: PURPLE }} className="text-white">{editBusy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save lines' : '保存明细')}</Button>
              </>}
              {canCancelInvoice && <Button variant="outline" onClick={handleCancel} className="text-red-600 border-red-200">
                {isEn ? 'Cancel invoice' : '取消发票'}
              </Button>}
              <Button
                onClick={handlePost}
                style={{ background: PURPLE, borderColor: PURPLE }}
                className="text-white hover:opacity-90"
              >
                {isEn ? 'Post invoice' : '确认发票'}
              </Button>
            </>
          )}
          {inv.status === 'posted' && (
            <>
              <Button variant="outline" onClick={handleResetToDraft} disabled={payBusy || Number(inv.amountPaid) > 0 || Number(inv.amountCredited) > 0}>{isEn ? 'Reset to draft' : '退回草稿'}</Button>
              <Button onClick={handlePay} disabled={payBusy} style={{ background: PURPLE, borderColor: PURPLE }} className="text-white hover:opacity-90">{isEn ? 'Pay in full' : '全额收款'}</Button>
            </>
          )}
        </div>
      </div>

      {/* 客户信息 */}
      <div className="bg-white rounded-xl border border-gray-200 p-5 mb-4">
        <div className="grid grid-cols-2 gap-4">
          <div>
            <p className="text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Customer' : '客户'}</p>
            <p className="mt-1 font-semibold text-gray-900">{inv.customerName}</p>
          </div>
          <div>
            <p className="text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Payment Terms' : '结款方式'}</p>
            <p className="mt-1 font-medium text-gray-800">
              {(isEn
                ? { cash: 'Cash on delivery', weekly: 'Weekly', monthly: 'Monthly' }
                : { cash: '现付', weekly: '周结', monthly: '月结' })[inv.paymentTerms]}
            </p>
          </div>
          <div>
            <p className="text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Invoice Date' : '发票日期'}</p>
            {inv.status === 'draft' && canEditInvoice ? <input
              aria-label={isEn ? 'Invoice date' : '发票日期'}
              type="date"
              value={(inv.invoiceDate ?? inv.createdAt).slice(0, 10)}
              disabled={invoiceDateBusy}
              onChange={event => updateInvoiceDate(event.target.value)}
              className="mt-1 rounded border border-gray-300 px-2 py-1 text-sm"
            /> : <p className="mt-1 text-gray-700">{formatDateOnly(inv.invoiceDate ?? inv.createdAt)}</p>}
            <p className="mt-2 text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Created At' : '创建时间'}</p>
            <p className="mt-1 text-gray-700">{new Date(inv.createdAt).toLocaleString('en-GB')}</p>
          </div>
          {inv.postedAt && (
            <div>
              <p className="text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Posted At' : '确认时间'}</p>
              <p className="mt-1 text-gray-700">{new Date(inv.postedAt).toLocaleString('en-GB')}</p>
            </div>
          )}
          {inv.paidAt && (
            <div>
              <p className="text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Paid At' : '付款时间'}</p>
              <p className="mt-1 text-green-700 font-medium">{new Date(inv.paidAt).toLocaleString('en-GB')}</p>
            </div>
          )}
          <div>
            <p className="text-xs text-gray-500 uppercase tracking-wide">{isEn ? 'Related Orders' : '关联订单'}</p>
            <div className="mt-1 text-gray-600 text-sm">
              {(inv.saleOrderCodes?.length ? inv.saleOrderCodes : inv.saleOrderIds).map((code, index) => (
                <span key={`${code}-${index}`} className="mr-2 inline-block font-mono">{code}</span>
              ))}
              {inv.saleOrderIds.length === 0 && (isEn ? 'No linked orders' : '无关联订单')}
            </div>
          </div>
        </div>
      </div>

      {/* 发票明细 */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden mb-4">
        <div className="px-5 py-3 border-b border-gray-200" style={{ background: '#f3eff5' }}>
          <h2 className="font-semibold text-gray-700">{isEn ? 'Invoice Lines' : '发票明细'}</h2>
        </div>
        {/* 两种行结构共用视图模型：Odoo 历史发票按订单记，没有商品/数量/税额这些列 */}
        <table className="w-full text-sm">
          <thead className="border-b border-gray-100">
            <tr className="text-xs text-gray-500 uppercase">
              <th className="text-left px-4 py-2 font-medium">{orderBased ? (isEn ? 'Sales Order' : '销售订单') : (isEn ? 'Product' : '商品')}</th>
              {!orderBased && <>
                <th className="text-center px-4 py-2 font-medium">{isEn ? 'Qty' : '数量'}</th>
                <th className="text-right px-4 py-2 font-medium">{isEn ? 'Unit Price (incl. tax)' : '单价（含税）'}</th>
                <th className="text-center px-4 py-2 font-medium">{isEn ? 'Tax Rate' : '税率'}</th>
                <th className="text-right px-4 py-2 font-medium">{isEn ? 'Subtotal (ex. tax)' : '税前小计'}</th>
                <th className="text-right px-4 py-2 font-medium">{isEn ? 'Tax Amount' : '税额'}</th>
              </>}
              <th className="text-right px-4 py-2 font-medium">{orderBased ? (isEn ? 'Amount' : '金额') : (isEn ? 'Subtotal (incl. tax)' : '含税小计')}</th>
              {editingLines && canEditInvoice && <th className="px-2 py-2 font-medium">{isEn ? 'Actions' : '操作'}</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {editingLines && canEditInvoice ? editLines.map((line, i) => (
              <tr key={`edit-${i}`}>
                <td className="px-3 py-2">
                  {orderBased ? <span className="font-mono">{String(line.orderCode ?? line.orderId ?? '')}</span> : <>
                    <input value={String(line.productName ?? '')} onChange={e => setEditLines(rows => rows.map((row, index) => index === i ? { ...row, productName: e.target.value } : row))} placeholder={isEn ? 'Product name' : '商品名称'} className="w-full border rounded px-2 py-1" />
                    <input value={String(line.spec ?? '')} onChange={e => setEditLines(rows => rows.map((row, index) => index === i ? { ...row, spec: e.target.value } : row))} placeholder={isEn ? 'Specification' : '规格'} className="mt-1 w-full border rounded px-2 py-1 text-xs" />
                  </>}
                </td>
                {!orderBased && <>
                  <td className="px-2 py-2"><input type="number" min="0.001" step="0.001" value={String(line.qty ?? 1)} onChange={e => setEditLines(rows => rows.map((row, index) => index === i ? { ...row, qty: Number(e.target.value) } : row))} className="w-20 border rounded px-2 py-1 text-right" /></td>
                  <td className="px-2 py-2"><input type="number" min="0" step="0.01" value={String(line.unitPrice ?? 0)} onChange={e => setEditLines(rows => rows.map((row, index) => index === i ? { ...row, unitPrice: Number(e.target.value) } : row))} className="w-24 border rounded px-2 py-1 text-right" /></td>
                  <td className="px-2 py-2"><input type="number" min="0" max="100" step="0.1" value={String(Number(line.taxRate ?? 0) <= 1 ? Number(line.taxRate ?? 0) * 100 : line.taxRate)} onChange={e => setEditLines(rows => rows.map((row, index) => index === i ? { ...row, taxRate: Number(e.target.value) / 100 } : row))} className="w-20 border rounded px-2 py-1 text-right" /></td>
                  <td className="px-3 py-2 text-right text-xs text-gray-500">€{(Number(line.qty ?? 0) * Number(line.unitPrice ?? 0)).toFixed(2)}</td>
                  <td className="px-3 py-2 text-right text-xs text-gray-500">{isEn ? 'Recalculated' : '自动计算'}</td>
                  <td className="px-3 py-2 text-right font-medium">€{(Number(line.qty ?? 0) * Number(line.unitPrice ?? 0) * (1 + (Number(line.taxRate ?? 0) > 1 ? Number(line.taxRate) / 100 : Number(line.taxRate ?? 0)))).toFixed(2)}</td>
                </>}
                {orderBased && <td className="px-3 py-2"><input type="number" min="0" step="0.01" value={String(line.amount ?? 0)} onChange={e => setEditLines(rows => rows.map((row, index) => index === i ? { ...row, amount: Number(e.target.value) } : row))} className="w-28 border rounded px-2 py-1 text-right" /></td>}
                <td className="px-2 py-2 text-center"><button type="button" onClick={() => setEditLines(rows => rows.filter((_, index) => index !== i))} className="text-red-600">{isEn ? 'Remove' : '删除'}</button></td>
              </tr>
            )) : lineViews.map((line, i) => (
              <tr key={i} className="hover:bg-gray-50">
                <td className="px-4 py-3">
                  <p className="font-medium text-gray-800">{line.title}</p>
                  {line.subtitle && <p className="text-xs text-gray-400">{line.subtitle}</p>}
                </td>
                {!orderBased && <>
                  <td className="px-4 py-3 text-center">{line.qty}</td>
                  <td className="px-4 py-3 text-right"><GiftAmount isGift={line.isGift} value={formatMoney(line.unitPrice)} /></td>
                  <td className="px-4 py-3 text-center text-gray-500">{((line.taxRate ?? 0) * 100).toFixed(1)}%</td>
                  <td className="px-4 py-3 text-right"><GiftAmount isGift={line.isGift} value={formatMoney(line.subtotalExTax)} /></td>
                  <td className="px-4 py-3 text-right text-gray-500">{formatMoney(line.taxAmount)}</td>
                </>}
                <td className="px-4 py-3 text-right font-medium"><GiftAmount isGift={line.isGift} value={formatMoney(line.amount)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {editingLines && canEditInvoice && !orderBased && <div className="border-t px-4 py-2"><button type="button" onClick={() => setEditLines(rows => [...rows, { productId: '', productName: '', spec: '', qty: 1, unitPrice: 0, taxRate: 0 }])} className="text-sm" style={{ color: PURPLE }}>+ {isEn ? 'Add a line' : '增加明细行'}</button></div>}
      </div>

      {/* 汇总 */}
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        <div className="space-y-2">
          <div className="flex justify-between text-sm text-gray-600">
            <span>{isEn ? 'Subtotal (ex. tax)' : '税前小计'}</span>
            <span>€{Number(inv.subtotalExTax ?? 0).toFixed(2)}</span>
          </div>
          <div className="flex justify-between text-sm text-gray-600">
            <span>{isEn ? 'Total VAT' : 'VAT 合计'}</span>
            <span>€{Number(inv.totalTax ?? 0).toFixed(2)}</span>
          </div>
          <div className="flex justify-between text-base font-bold text-gray-900 border-t border-gray-200 pt-2 mt-2">
            <span>{isEn ? 'Total (incl. tax)' : '含税总额'}</span>
            <span>€{Number(inv.totalIncTax ?? 0).toFixed(2)}</span>
          </div>
          {Number(inv.amountPaid ?? 0) > 0 && (
            <div className="flex justify-between text-sm text-green-600">
              <span>{isEn ? 'Paid' : '已付款'}</span>
              <span>€{Number(inv.amountPaid ?? 0).toFixed(2)}</span>
            </div>
          )}
          {Number(inv.amountCredited ?? 0) > 0 && (
            <div className="flex justify-between text-sm text-blue-600">
              <span>{isEn ? 'Credit notes applied' : '贷记单抵扣'}</span>
              <span>€{Number(inv.amountCredited ?? 0).toFixed(2)}</span>
            </div>
          )}
          {Number(inv.writeOffAmount ?? 0) > 0 && (
            <div className="flex justify-between text-sm text-amber-700">
              <span>{isEn ? 'Cash rounding write-off' : '收款抹零'}</span>
              <span>€{Number(inv.writeOffAmount).toFixed(2)}</span>
            </div>
          )}
          <div className={`flex justify-between text-base font-bold ${Number(inv.amountDue ?? 0) > 0 ? 'text-orange-600' : 'text-green-600'}`}>
            <span>{isEn ? 'Amount Due' : '待收款'}</span>
            <span>€{Number(inv.amountDue ?? 0).toFixed(2)}</span>
          </div>
        </div>
      </div>

      {['posted', 'paid'].includes(inv.status) && (Number(inv.amountDue ?? 0) > 0.005 || (inv.creditAllocations ?? []).length > 0) && (
        <InvoiceCreditNotes
          invoiceId={inv.id}
          customerId={inv.customerId}
          amountDue={Number(inv.amountDue)}
          allocations={inv.creditAllocations ?? []}
          isEn={isEn}
          onApplied={() => load()}
        />
      )}

      {/* 收款记录 */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden mt-4">
        <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between" style={{ background: '#f3eff5' }}>
          <h2 className="font-semibold text-gray-700">{isEn ? 'Payment History' : '收款记录'}</h2>
          <span className="text-xs text-gray-500">
            {isEn
              ? `Received €${inv.amountPaid.toFixed(2)} / Total €${inv.totalIncTax.toFixed(2)}`
              : `已收 €${inv.amountPaid.toFixed(2)} / 共 €${inv.totalIncTax.toFixed(2)}`}
          </span>
        </div>

        {(inv.creditAllocations ?? []).length > 0 && (
          <div className="px-5 py-2 border-b border-gray-100 text-xs" data-testid="invoice-credit-allocations">
            {(inv.creditAllocations ?? []).map(a => (
              <div key={a.id} className={`flex gap-4 py-1 ${Number(a.amount) < 0 ? 'text-gray-400' : 'text-blue-700'}`}>
                <span className="w-40">{new Date(a.createdAt).toLocaleString('en-GB')}</span>
                <span className="flex-1">
                  {Number(a.amount) < 0 ? (isEn ? 'Credit reversal' : '撤销抵扣') : (isEn ? 'Credit note applied' : '贷记单抵扣')} · <span className="font-mono">{a.creditNote?.name}</span>
                </span>
                <span className="font-semibold">€{Number(a.amount).toFixed(2)}</span>
                <span className="w-32 text-gray-500">{a.createdBy ?? '—'}</span>
              </div>
            ))}
          </div>
        )}
        {payments.length === 0 ? (
          <div className="px-5 py-6 text-center text-sm text-gray-400">{isEn ? 'No payment records yet' : '暂无收款流水'}</div>
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-gray-100">
              <tr className="text-xs text-gray-500 uppercase">
                <th className="text-left px-4 py-2 font-medium">{isEn ? 'Paid At' : '收款时间'}</th>
                <th className="text-center px-4 py-2 font-medium">{isEn ? 'Method' : '方式'}</th>
                <th className="text-right px-4 py-2 font-medium">{isEn ? 'Amount' : '金额'}</th>
                <th className="text-left px-4 py-2 font-medium">{isEn ? 'Note' : '备注'}</th>
                <th className="text-left px-4 py-2 font-medium">{isEn ? 'Handled By' : '经办人'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {payments.map(p => (
                <tr key={p.id}>
                  <td className="px-4 py-2.5 text-gray-700">{new Date(p.paidAt).toLocaleString('en-GB')}</td>
                  <td className="px-4 py-2.5 text-center">
                    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                      p.method === 'cash' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'
                    }`}>
                      {p.paymentJournal?.name ?? METHOD_LABEL[p.method] ?? p.method}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold text-green-700">€{Number(p.amount).toFixed(2)}</td>
                  <td className="px-4 py-2.5 text-gray-500 text-xs">{p.note ?? '—'}</td>
                  <td className="px-4 py-2.5 text-gray-500 text-xs">{p.createdBy ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {inv.status === 'posted' && inv.amountDue > 0 && (
          <div className="px-5 py-3 border-t border-gray-100 bg-amber-50 flex flex-wrap items-center gap-2">
            <span className="text-xs text-amber-700">{isEn ? 'Record received amount €' : '登记客户实收 €'}</span>
            <input
              type="number" min="0.01" step="0.01"
              value={payAmount}
              onChange={e => setPayAmount(e.target.value)}
              placeholder={inv.amountDue.toFixed(2)}
              className="w-28 border border-amber-300 rounded px-2 py-1 text-sm"
            />
            <input
              type="date"
              value={payDate}
              onChange={e => setPayDate(e.target.value)}
              aria-label={isEn ? 'Payment date' : '收款日期'}
              className="border border-amber-300 rounded px-2 py-1 text-sm"
            />
            <select
              value={payJournalCode}
              onChange={e => setPayJournalCode(e.target.value)}
              className="border border-amber-300 rounded px-2 py-1 text-sm bg-white"
              aria-label={isEn ? 'Payment Journal' : '收款账簿'}
            >
              {paymentJournals.map(journal => {
                const zhLabels: Record<string, string> = {
                  BANK: 'Bank (EUR) · 银行转账',
                  CHEQUE: 'Cheque (EUR) · 支票',
                  POS: 'POS Card (EUR) · 刷卡',
                  CASH: 'Cash (EUR) · 现金',
                  DIRECT_DEBIT: 'Direct Debit (EUR) · SEPA 直接扣款',
                }
                return <option key={journal.id} value={journal.code}>{isEn ? journal.name : zhLabels[journal.code] ?? journal.name}</option>
              })}
            </select>
            <input
              value={payNote}
              onChange={e => setPayNote(e.target.value)}
              placeholder={isEn ? 'Note (optional)' : '备注(可选)'}
              className="flex-1 min-w-32 border border-amber-300 rounded px-2 py-1 text-sm"
            />
            <Button size="sm" disabled={payBusy} onClick={() => addPayment(Number(payAmount))}>{isEn ? 'Hand off to accounting A' : '交会计 A 核对纸单'}</Button>
            <span className="text-[11px] text-amber-600">{isEn ? 'Invoice stays open until accounting A verifies the papers and posts the receipt.' : '会计 A 核对纸单并确认销账后，发票才会更新为已付款。'}</span>
            <span className="w-full text-[11px] text-amber-700">{isEn ? 'The received amount and payment method are recorded now. A will match the physical invoice and delivery slips before allocating the receipt.' : '此处只登记客户实收和付款方式；系统会把关联发票与送货单交给会计 A，核对纸单后再分配收款。'}</span>
            {payJournalCode === 'DIRECT_DEBIT' && (
              <span className="w-full text-[11px] text-amber-700">
                {isEn ? 'Record this only after the SEPA debit has actually been collected; this does not initiate a debit or create a mandate.' : '请在 SEPA 扣款实际到账后登记；此操作不会发起扣款或创建授权书。'}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Demo 提示 */}
      <div className="mt-4 p-3 rounded-lg text-xs border bg-purple-50 border-purple-100 text-purple-700">
        <strong>{isEn ? 'Demo: ' : 'Demo 演示：'}</strong>
        {isEn
          ? 'Draft → post the invoice → record the received amount and hand the paper slips to accounting A; A verifies them before the receipt is allocated.'
          : '草稿 → 会计 B 确认发票 → 登记客户实收并交会计 A 核对纸单；A 确认后才分配收款并更新发票余额。'}
      </div>
      <ActionLogPanel resource="invoice" resourceId={String(params.id)} />
    </div>
  )
}
