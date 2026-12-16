'use client'

import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { apiGet } from '@/lib/api'

type UnpaidOrder = {
  id: string; code: string; customerId: string; customerName: string; deliveryDate: string | null
  paymentTerm: string | null; expectedAmount: number; collectedAmount: number | null
  accountingClass: 'UNPAID' | 'NEEDS_ADJUSTMENT'
  driverName: string | null; tripDate: string; scannedAt: string | null
  paperIssue: string | null; held: boolean; holdReason: string | null; stage: 'HELD' | 'UNBILLED'
}
type InvoiceRow = {
  id: string; name: string; customerId: string; customerName: string; orderCodes: string[]
  totalIncTax: number; amountDue: number; amountPaid?: number; amountCredited?: number
  invoiceDate: string; paymentTerms: string; dueDate: string | null
  stage: 'DRAFT_INVOICE' | 'OUTSTANDING' | 'WAITING_ACCOUNTING_A'
  paymentTerm?: string | null
  pendingHandoff?: { id: string; amount: number; paidAt: string; method: string; createdBy: string | null } | null
  deliveryDates?: Array<string | null>
  heldOrderCodes?: string[]
  holdReasons?: string[]
}
type BoardData = {
  generatedAt: string
  summary: { unbilled: number; held: number; drafts: number; outstanding: number; waitingAccountingA: number }
  unbilledOrders: UnpaidOrder[]
  draftInvoices: InvoiceRow[]
  outstandingInvoices: InvoiceRow[]
}

const money = (amount: number | null | undefined) => `€${Number(amount ?? 0).toFixed(2)}`
const dateText = (value: string | null | undefined) => value ? new Date(value).toLocaleDateString() : '—'
const overdueDays = (value: string | null | undefined) => {
  if (!value) return 0
  const due = Date.parse(`${value.slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(due)) return 0
  return Math.max(0, Math.floor((Date.now() - due) / 86_400_000))
}
const PAYMENT_TERMS: Record<string, string> = { monthly: '月付', weekly: '周付', cod: '货到付款', cash: '现金', immediate: '即时付款' }
const METHOD: Record<string, string> = { cash: '现金', cheque: '支票', pos_card: '刷卡', transfer: '转账', direct_debit: 'SEPA 扣款', other: '其他' }

export default function UnpaidDocumentsBoard() {
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const [data, setData] = useState<BoardData | null>(null)
  const [search, setSearch] = useState('')
  const [stage, setStage] = useState('ALL')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [paymentTerm, setPaymentTerm] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    apiGet<BoardData>('/api/accounting/unpaid-documents')
      .then(result => { if (!cancelled) setData(result) })
      .catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : '未付款清单加载失败') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [])

  const normalizedSearch = search.trim().toLocaleLowerCase()
  const matches = (values: Array<string | null | undefined>) => !normalizedSearch || values.some(value => value?.toLocaleLowerCase().includes(normalizedSearch))
  const dateMatches = (dates: Array<string | null | undefined>) => {
    const days = dates.filter((date): date is string => Boolean(date)).map(date => date.slice(0, 10))
    if (!fromDate && !toDate) return true
    return days.some(day => (!fromDate || day >= fromDate) && (!toDate || day <= toDate))
  }
  const termMatches = (term: string | null | undefined) => !paymentTerm || term === paymentTerm
  const heldOrders = (data?.unbilledOrders ?? []).filter(row => row.held && matches([row.customerName, row.code, row.driverName, row.paymentTerm]) && dateMatches([row.deliveryDate]) && termMatches(row.paymentTerm))
  const unbilledOrders = (data?.unbilledOrders ?? []).filter(row => !row.held && matches([row.customerName, row.code, row.driverName, row.paymentTerm]) && dateMatches([row.deliveryDate]) && termMatches(row.paymentTerm))
  const draftInvoices = (data?.draftInvoices ?? []).filter(row => matches([row.customerName, row.name, ...row.orderCodes]) && dateMatches(row.deliveryDates?.length ? row.deliveryDates : [row.invoiceDate]) && termMatches(row.paymentTerm ?? row.paymentTerms))
  const outstandingInvoices = (data?.outstandingInvoices ?? []).filter(row => (stage !== 'A' || Boolean(row.pendingHandoff)) && matches([row.customerName, row.name, ...row.orderCodes, row.paymentTerms]) && dateMatches(row.deliveryDates?.length ? row.deliveryDates : [row.invoiceDate]) && termMatches(row.paymentTerms))

  return <section id="global-unpaid-documents" className="overflow-hidden rounded-xl border border-violet-200 bg-white shadow-sm" data-testid="unpaid-documents-board">
    <div className="border-b border-violet-200 bg-violet-50 px-5 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1"><h2 className="font-semibold text-violet-950">全局未付款单据</h2><p className="mt-1 text-sm text-violet-800">汇总所有配送批次；回单分类保留为收单时记录，当前欠款以发票未结余额为准。</p></div>
        <button type="button" className="rounded border border-violet-300 bg-white px-3 py-1.5 text-sm" onClick={() => { setLoading(true); setError(''); void apiGet<BoardData>('/api/accounting/unpaid-documents').then(setData).catch(reason => setError(reason instanceof Error ? reason.message : '刷新失败')).finally(() => setLoading(false)) }}>刷新</button>
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-xs">
        <span className="rounded-full bg-white px-3 py-1 text-violet-900">待开票 {data?.summary.unbilled ?? '—'}</span>
        <span className="rounded-full bg-white px-3 py-1 text-amber-800">问题待处理 {data?.summary.held ?? '—'}</span>
        <span className="rounded-full bg-white px-3 py-1 text-violet-900">草稿待过账 {data?.summary.drafts ?? '—'}</span>
        <span className="rounded-full bg-white px-3 py-1 text-violet-900">发票未结 {data?.summary.outstanding ?? '—'}</span>
        <span className="rounded-full bg-white px-3 py-1 text-orange-800">待会计 A 核单 {data?.summary.waitingAccountingA ?? '—'}</span>
      </div>
    </div>

    <div className="flex flex-wrap items-center gap-2 border-b p-4">
      <input aria-label="搜索未付款单据" className="min-w-56 flex-1 rounded border px-3 py-2 text-sm" placeholder="搜索客户、订单号、发票号或司机" value={search} onChange={event => setSearch(event.target.value)} />
      <label className="flex items-center gap-1 text-xs text-gray-600">送货日 <input aria-label="送货日期从" type="date" className="rounded border px-2 py-2 text-sm" value={fromDate} onChange={event => setFromDate(event.target.value)} /><span>至</span><input aria-label="送货日期到" type="date" className="rounded border px-2 py-2 text-sm" value={toDate} onChange={event => setToDate(event.target.value)} /></label>
      <select aria-label="筛选客户账期" className="rounded border px-3 py-2 text-sm" value={paymentTerm} onChange={event => setPaymentTerm(event.target.value)}><option value="">全部账期</option><option value="monthly">月付</option><option value="weekly">周付</option><option value="cod">货到付款</option></select>
      <select aria-label="筛选未付款单据阶段" className="rounded border px-3 py-2 text-sm" value={stage} onChange={event => setStage(event.target.value)}>
        <option value="ALL">全部阶段</option><option value="UNBILLED">待开票</option><option value="HELD">问题待处理</option><option value="DRAFT">草稿待过账</option><option value="OPEN">发票未结</option><option value="A">待会计 A 核单</option>
      </select>
      <a className="rounded border px-3 py-2 text-sm text-blue-700 underline" href={`${prefix}/classic/finance/invoices`}>打开发票管理</a>
    </div>

    {loading && !data ? <p className="p-6 text-center text-sm text-gray-500">正在汇总所有批次…</p> : error ? <p role="alert" className="p-4 text-sm text-red-700">{error}</p> : <div className="space-y-5 p-4">
      {(stage === 'ALL' || stage === 'HELD') && <section>
        <h3 className="mb-2 font-semibold text-amber-900">待销售 / 仓库处理 <span className="text-xs font-normal text-gray-500">{heldOrders.length} 张 · 处理完成前不进入开票队列</span></h3>
        {heldOrders.length ? <div className="overflow-x-auto rounded border"><table className="w-full min-w-[700px] text-left text-sm"><thead className="bg-amber-50 text-xs text-gray-600"><tr><th className="p-2">客户 / 订单</th><th className="p-2">配送日期 / 司机</th><th className="p-2">问题</th><th className="p-2">应收</th></tr></thead><tbody>{heldOrders.map(row => <tr className="border-t" key={row.id}><td className="p-2">{row.customerName}<div className="text-xs text-gray-500">{row.code}</div></td><td className="p-2">{dateText(row.deliveryDate)}<div className="text-xs text-gray-500">{row.driverName ?? '司机未记录'}</div></td><td className="p-2 text-amber-800">{row.holdReason}</td><td className="p-2">{money(row.expectedAmount)}</td></tr>)}</tbody></table></div> : <p className="rounded border bg-gray-50 p-4 text-center text-sm text-gray-500">没有待销售 / 仓库处理的未付款单据</p>}
      </section>}

      {(stage === 'ALL' || stage === 'UNBILLED') && <section>
        <h3 className="mb-2 font-semibold text-gray-800">待开票的未付款送货单 <span className="text-xs font-normal text-gray-500">{unbilledOrders.length} 张 · 跨配送日期和司机</span></h3>
        {unbilledOrders.length ? <div className="overflow-x-auto rounded border"><table className="w-full min-w-[850px] text-left text-sm"><thead className="bg-gray-50 text-xs text-gray-600"><tr><th className="p-2">客户 / 订单</th><th className="p-2">配送日期 / 司机</th><th className="p-2">账期</th><th className="p-2 text-right">应收</th><th className="p-2">单据状态</th><th className="p-2">操作</th></tr></thead><tbody>{unbilledOrders.map(row => <tr className="border-t" key={row.id}><td className="p-2"><div className="font-medium">{row.customerName}</div><div className="text-xs text-gray-500">{row.code}</div></td><td className="p-2">{dateText(row.deliveryDate)}<div className="text-xs text-gray-500">{row.driverName ?? '司机未记录'} · 行程 {row.tripDate}</div></td><td className="p-2">{PAYMENT_TERMS[row.paymentTerm ?? ''] ?? row.paymentTerm ?? '—'}</td><td className="p-2 text-right">{money(row.expectedAmount)}</td><td className="p-2"><span className="text-violet-700">{row.accountingClass === 'NEEDS_ADJUSTMENT' ? '问题已处理 · 等待开票' : '回单已收 · 等待开票'}</span></td><td className="p-2"><a className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices?saleOrder=${encodeURIComponent(row.code)}`}>查找 / 开票</a></td></tr>)}</tbody></table></div> : <p className="rounded border bg-gray-50 p-4 text-center text-sm text-gray-500">没有符合条件的待开票单据</p>}
      </section>}

      {(stage === 'ALL' || stage === 'DRAFT') && <section>
        <h3 className="mb-2 font-semibold text-gray-800">草稿发票 · 待会计 B 过账 <span className="text-xs font-normal text-gray-500">{draftInvoices.length} 张</span></h3>
        {draftInvoices.length ? <div className="overflow-x-auto rounded border"><table className="w-full min-w-[700px] text-left text-sm"><thead className="bg-gray-50 text-xs text-gray-600"><tr><th className="p-2">客户 / 发票</th><th className="p-2">销售单</th><th className="p-2">账期 / 发票日</th><th className="p-2 text-right">金额</th><th className="p-2">状态 / 操作</th></tr></thead><tbody>{draftInvoices.map(row => <tr className="border-t" key={row.id}><td className="p-2">{row.customerName}<div className="text-xs text-gray-500">{row.name}</div></td><td className="p-2">{row.orderCodes.join('、') || '—'}{row.heldOrderCodes?.length ? <div className="text-xs text-amber-700">受阻订单：{row.heldOrderCodes.join('、')} · {row.holdReasons?.join('、')}</div> : null}</td><td className="p-2">{row.paymentTerm ?? row.paymentTerms}<div className="text-xs text-gray-500">{dateText(row.invoiceDate)}</div></td><td className="p-2 text-right">{money(row.totalIncTax)}</td><td className="p-2">{row.heldOrderCodes?.length ? <span className="text-amber-700">先处理关联问题单</span> : <span className="text-violet-700">待会计 B 过账</span>}<div><a className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices/${row.id}`}>{row.heldOrderCodes?.length ? '查看受阻发票' : '核对并过账'}</a></div></td></tr>)}</tbody></table></div> : <p className="rounded border bg-gray-50 p-4 text-center text-sm text-gray-500">没有待过账的相关草稿发票</p>}
      </section>}

      {(stage === 'ALL' || stage === 'OPEN' || stage === 'A') && <section>
        <h3 className="mb-2 font-semibold text-gray-800">已过账但仍有余额的发票 <span className="text-xs font-normal text-gray-500">{outstandingInvoices.length} 张 · 按当前未结余额</span></h3>
        {outstandingInvoices.length ? <div className="overflow-x-auto rounded border"><table className="w-full min-w-[1000px] text-left text-sm"><thead className="bg-gray-50 text-xs text-gray-600"><tr><th className="p-2">客户 / 发票</th><th className="p-2">销售单</th><th className="p-2">账期 / 到期日</th><th className="p-2 text-right">发票总额</th><th className="p-2 text-right">已收</th><th className="p-2 text-right">贷记抵扣</th><th className="p-2 text-right">未结</th><th className="p-2">状态 / 操作</th></tr></thead><tbody>{outstandingInvoices.map(row => { const overdue = overdueDays(row.dueDate); return <tr className="border-t" key={row.id}><td className="p-2">{row.customerName}<div className="text-xs text-gray-500">{row.name} · {dateText(row.invoiceDate)}</div></td><td className="p-2">{row.orderCodes.join('、') || '—'}{row.deliveryDates?.some(Boolean) && <div className="text-xs text-gray-500">送货 {dateText(row.deliveryDates.find(Boolean))}</div>}</td><td className="p-2">{PAYMENT_TERMS[row.paymentTerms] ?? row.paymentTerms}<div className="text-xs text-gray-500">{row.dueDate ? `到期 ${row.dueDate}${overdue ? ` · 逾期 ${overdue} 天` : ''}` : '未设到期日'}</div></td><td className="p-2 text-right">{money(row.totalIncTax)}</td><td className="p-2 text-right">{money(row.amountPaid)}</td><td className="p-2 text-right">{money(row.amountCredited)}</td><td className="p-2 text-right font-semibold">{money(row.amountDue)}</td><td className="p-2">{row.pendingHandoff ? <><span className="text-orange-700">待 A 核纸单</span><div className="text-xs text-gray-500">已收 {money(row.pendingHandoff.amount)} · {METHOD[row.pendingHandoff.method] ?? row.pendingHandoff.method}</div></> : <span className="text-violet-700">待收款</span>}<div><a className="text-blue-700 underline" href={`${prefix}/classic/finance/invoices/${row.id}`}>查看 / 收款</a></div></td></tr>})}</tbody></table></div> : <p className="rounded border bg-gray-50 p-4 text-center text-sm text-gray-500">没有未结发票</p>}
      </section>}
      <p className="text-right text-[11px] text-gray-400">数据刷新于 {data?.generatedAt ? new Date(data.generatedAt).toLocaleString() : '—'} · 搜索当前全部汇总结果</p>
    </div>}
  </section>
}
