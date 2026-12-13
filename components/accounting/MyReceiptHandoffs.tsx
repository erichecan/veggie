'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { api, apiGet } from '@/lib/api'
import { useAbility, hasPermission } from '@/lib/permissions'
import { routing } from '@/i18n/routing'

interface HandoffRow {
  id: string
  customer: { name: string }
  invoices: Array<{ id: string; name: string; status: string; orderCodes: string[] }>
  amount: number
  method: string
  paidAt: string
  status: string
  confirmedByName: string | null
}

const METHODS: Record<string, string> = { cash: '现金', transfer: '转账', cheque: '支票', pos_card: '刷卡', direct_debit: 'SEPA 扣款' }

export default function MyReceiptHandoffs() {
  const ability = useAbility()
  const canRead = hasPermission(ability, 'finance.payment.read')
  const canCreate = hasPermission(ability, 'finance.payment.create')
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const [rows, setRows] = useState<HandoffRow[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const load = useCallback(async () => {
    setRows(await apiGet<HandoffRow[]>('/api/accounting/receipt-handoffs?mine=1&status=all'))
  }, [])
  useEffect(() => { if (canRead) void load().catch(e => setError(e instanceof Error ? e.message : '收款交接加载失败')) }, [canRead, load])
  if (!canRead) return null

  async function cancel(row: HandoffRow) {
    setBusy(row.id); setError('')
    try { await api(`/api/accounting/receipt-handoffs/${row.id}`, { method: 'DELETE' }); await load() }
    catch (e) { setError(e instanceof Error ? e.message : '撤回失败') }
    finally { setBusy(null) }
  }

  return <section className="mb-4 overflow-hidden rounded-lg border border-orange-200 bg-white">
    <div className="border-b border-orange-100 bg-orange-50 px-4 py-3">
      <h2 className="font-semibold text-orange-950">{isEn ? 'My receipt handoffs' : '我的收款交接'}</h2>
      <p className="mt-0.5 text-xs text-orange-800">{isEn ? 'The invoice stays open after receipt entry. Its balance changes after accounting A verifies the papers and posts the receipt.' : '登记收款后发票余额暂不变化；会计 A 核对纸单并销账后，状态才会更新。'}</p>
    </div>
    {error && <p role="status" className="px-4 py-2 text-sm text-red-700">{error}</p>}
    {rows.length === 0 ? <p className="px-4 py-5 text-sm text-gray-500">{isEn ? 'No receipt handoffs yet.' : '暂无交接记录。'}</p> : <div className="divide-y divide-gray-100">
      {rows.map(row => <div key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm">
        <span className="font-medium">{row.customer.name}</span>
        <span>€{Number(row.amount).toFixed(2)} · {METHODS[row.method] ?? row.method}</span>
        <span className="text-gray-500">{new Date(row.paidAt).toLocaleDateString()}</span>
        <span className={row.status === 'PENDING' ? 'rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800' : row.status === 'CONFIRMED' ? 'rounded bg-green-100 px-2 py-0.5 text-xs text-green-800' : 'rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-600'}>
          {row.status === 'PENDING' ? (isEn ? 'Waiting for accounting A' : '待会计 A 核对纸单') : row.status === 'CONFIRMED' ? (isEn ? `Verified by ${row.confirmedByName ?? 'accounting A'}` : `已由 ${row.confirmedByName ?? '会计 A'} 核对销账`) : (isEn ? 'Withdrawn' : '已撤回')}
        </span>
        <span className="flex flex-wrap gap-x-2 text-xs">{row.invoices.map(invoice => <a key={invoice.id} className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices/${invoice.id}`}>{invoice.name}{invoice.orderCodes.length ? ` · ${invoice.orderCodes.join('、')}` : ''}</a>)}</span>
        {canCreate && row.status === 'PENDING' && <button type="button" disabled={busy === row.id} onClick={() => void cancel(row)} className="ml-auto rounded border px-2 py-1 text-xs text-red-700 disabled:opacity-50">{isEn ? 'Withdraw to correct' : '撤回并更正'}</button>}
      </div>)}
    </div>}
  </section>
}
