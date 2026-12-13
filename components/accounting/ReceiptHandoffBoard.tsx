'use client'

import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { apiGet, apiPost } from '@/lib/api'
import { hasPermission, useAbility } from '@/lib/permissions'

interface Handoff {
  id: string
  customerId: string
  customer: { name: string; customerNo: number }
  paymentJournal: { code: string; name: string }
  invoiceIds: string[]
  invoices: Array<{ id: string; name: string; status: string; amountDue: number; orderCodes: string[] }>
  amount: number
  method: string
  paidAt: string
  note: string | null
  status: string
  createdBy: string | null
  confirmedByName: string | null
  confirmedAt: string | null
}

const METHOD_ZH: Record<string, string> = { cash: '现金', transfer: '转账', cheque: '支票', pos_card: '刷卡', direct_debit: 'SEPA 扣款', other: '其他' }

export default function ReceiptHandoffBoard() {
  const ability = useAbility()
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const isEn = locale !== routing.defaultLocale
  const canReview = hasPermission(ability, 'finance.write_off.confirm')
  const [rows, setRows] = useState<Handoff[]>([])
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  async function load() { setRows(await apiGet<Handoff[]>('/api/accounting/receipt-handoffs')) }
  useEffect(() => { if (canReview) void load().catch(error => setMessage(error instanceof Error ? error.message : '交接队列加载失败')) }, [canReview])
  if (!canReview) return null

  async function confirm(row: Handoff) {
    if (!checked[row.id]) return
    setBusy(row.id); setMessage('')
    try {
      await apiPost(`/api/accounting/receipt-handoffs/${row.id}/confirm`, { documentsChecked: true })
      setMessage(isEn ? `Receipt from ${row.customer.name} was verified and posted to its invoices.` : `已核对 ${row.customer.name} 的纸单，收款已分配到对应发票。`)
      setChecked(current => ({ ...current, [row.id]: false }))
      await load()
    } catch (error) { setMessage(error instanceof Error ? error.message : (isEn ? 'Confirmation failed' : '核销失败')) }
    finally { setBusy(null) }
  }

  return <section className="overflow-hidden rounded-xl border border-orange-200 bg-white shadow-sm" data-testid="receipt-handoff-board">
    <div className="border-b border-orange-200 bg-orange-50 px-5 py-4">
      <h2 className="font-semibold text-orange-950">{isEn ? 'Customer receipts awaiting paper verification' : '客户收款交接 · 待会计 A 核对纸单'}</h2>
      <p className="mt-1 text-sm text-orange-800">{isEn ? 'Accounting C records received monthly, weekly, card or other customer payments. Accounting A retrieves the listed invoice/order slips and confirms before write-off.' : '会计 C 登记月付、周付、刷卡等客户实收后，系统列出对应发票和销售单；会计 A 找出纸单并核对后，才能销账。'}</p>
    </div>
    {message && <p role="status" className="border-b border-orange-100 bg-orange-50/50 px-5 py-2 text-sm text-orange-900">{message}</p>}
    {rows.length === 0 ? <p className="px-5 py-8 text-center text-sm text-gray-500">{isEn ? 'No customer receipts are waiting for document verification.' : '目前没有待核对的客户收款。'}</p> : <div className="divide-y divide-gray-100">
      {rows.map(row => <article key={row.id} className="space-y-3 p-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <strong>{row.customer.name} · #{row.customer.customerNo}</strong>
          <span className="font-mono font-semibold">€{Number(row.amount).toFixed(2)}</span>
          <span>{METHOD_ZH[row.method] ?? row.paymentJournal.name}</span>
          <span className="text-sm text-gray-500">收款日 {new Date(row.paidAt).toLocaleDateString()}</span>
          <span className="text-xs text-gray-500">会计 C：{row.createdBy ?? '—'}</span>
        </div>
        {row.note && <p className="text-sm text-gray-600">备注：{row.note}</p>}
        <div className="overflow-x-auto rounded border">
          <table className="w-full text-left text-sm"><thead className="bg-gray-50"><tr><th className="p-2">发票</th><th className="p-2">销售单据</th><th className="p-2 text-right">待收</th><th className="p-2">状态</th></tr></thead>
            <tbody>{row.invoices.map(invoice => <tr className="border-t" key={invoice.id}>
              <td className="p-2"><a className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices/${invoice.id}`}>{invoice.name}</a></td>
              <td className="p-2">{invoice.orderCodes.length ? invoice.orderCodes.join('、') : '—'}</td>
              <td className="p-2 text-right">€{Number(invoice.amountDue).toFixed(2)}</td>
              <td className="p-2">{invoice.status === 'DRAFT' ? '草稿 · 待会计 B 过账' : invoice.status === 'PAID' ? '已结清' : '已过账'}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {row.status === 'PENDING' ? <div className="flex flex-wrap items-center justify-between gap-3 rounded bg-gray-50 p-3">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!checked[row.id]} onChange={event => setChecked(current => ({ ...current, [row.id]: event.target.checked }))} />{isEn ? 'I retrieved and checked the matching paper slips' : '我已找出并核对以上发票及销售单对应纸单'}</label>
          <button type="button" disabled={!checked[row.id] || busy === row.id} onClick={() => void confirm(row)} className="rounded bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40">{busy === row.id ? '处理中…' : '确认纸单并销账'}</button>
        </div> : <p className="text-sm text-green-700">已由 {row.confirmedByName ?? '会计 A'} 核对并销账 · {row.confirmedAt ? new Date(row.confirmedAt).toLocaleString() : ''}</p>}
      </article>)}
    </div>}
  </section>
}
