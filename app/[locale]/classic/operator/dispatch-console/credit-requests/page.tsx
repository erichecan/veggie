'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { apiGet, apiPost } from '@/lib/api'
import { toast } from 'sonner'
import { routing } from '@/i18n/routing'

type DeliveryRequest = {
  id: string
  name: string
  customerName: string
  sourceOrderCode?: string
  reason: string
  totalIncTax: number
  requestedByName?: string | null
  requestDate: string
  returnEvidence?: {
    quantity: number
    approvedQuantity: number
    warehouseAcceptedQuantity: number
    warehouseNote?: string | null
    disposition: string
    sourceTrip?: { driverName?: string | null; vehiclePlate?: string | null } | null
  } | null
}

export default function DeliveryCreditRequestChecksPage() {
  const isEn = useLocale() !== routing.defaultLocale
  const [rows, setRows] = useState<DeliveryRequest[]>([])
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const prefix = isEn ? '€' : '€'

  const load = useCallback(async () => {
    try { setRows(await apiGet<DeliveryRequest[]>('/api/credit-note-requests/delivery-queue')) }
    catch (error) { toast.error(error instanceof Error ? error.message : (isEn ? 'Could not load delivery checks' : '加载配送确认队列失败')) }
  }, [isEn])
  useEffect(() => { void load() }, [load])

  async function confirm(row: DeliveryRequest) {
    setBusyId(row.id)
    try {
      await apiPost(`/api/credit-note-requests/${row.id}/delivery-confirmation`, { note: notes[row.id] ?? '' })
      toast.success(isEn ? 'Delivery confirmation completed; request is ready for Finance review' : '配送确认已完成，申请已进入财务审核')
      await load()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : (isEn ? 'Confirmation failed' : '确认失败'))
    } finally { setBusyId(null) }
  }

  return <div className="mx-auto max-w-6xl p-4 md:p-6">
    <header className="mb-5">
      <h1 className="text-xl font-semibold text-gray-900">{isEn ? 'Delivery Confirmation Queue' : '配送确认队列'}</h1>
      <p className="mt-1 text-sm text-gray-600">{isEn ? 'Sales submits Credit Requests. Delivery verifies return and driver facts here. Finance separately approves the amount and creates the draft Credit Note.' : '销售提交贷记申请后，由配送在此核实退货和司机交接事实。贷记金额审批及草稿生成由财务在独立队列处理。'}</p>
    </header>
    {rows.length === 0 ? <div className="rounded-lg border bg-white p-10 text-center text-sm text-gray-500">{isEn ? 'No delivery checks are waiting.' : '当前没有待配送确认的申请。'}</div> : <div className="space-y-3">
      {rows.map(row => <article key={row.id} className="rounded-lg border bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><div className="font-mono text-sm font-semibold">{row.name}</div><div className="mt-1 text-sm">{row.customerName} · {row.sourceOrderCode ?? '—'}</div><div className="mt-1 text-xs text-gray-500">{isEn ? 'Sales request by' : '销售申请人'}：{row.requestedByName ?? '—'} · {new Date(row.requestDate).toLocaleDateString(isEn ? 'en-GB' : 'zh-CN')}</div></div>
          <div className="text-right"><div className="text-lg font-semibold">{prefix}{Number(row.totalIncTax).toFixed(2)}</div><span className="rounded-full bg-amber-100 px-2 py-1 text-xs text-amber-800">{isEn ? 'Awaiting delivery check' : '待配送确认'}</span></div>
        </div>
        <div className="mt-3 rounded bg-gray-50 p-3 text-sm">
          <div>{isEn ? 'Request reason' : '申请原因'}：{row.reason}</div>
          {row.returnEvidence && <div className="mt-2 space-y-1 text-gray-600">
            <div>{isEn ? 'Driver / vehicle' : '司机 / 车辆'}：{row.returnEvidence.sourceTrip?.driverName || '—'} / {row.returnEvidence.sourceTrip?.vehiclePlate || '—'}</div>
            <div>{isEn ? 'Returned / accepted / approved qty' : '退回 / 仓库实收 / 批准数量'}：{row.returnEvidence.quantity} / {row.returnEvidence.warehouseAcceptedQuantity} / {row.returnEvidence.approvedQuantity} · {row.returnEvidence.disposition}</div>
            {row.returnEvidence.warehouseNote && <div>{isEn ? 'Warehouse note' : '仓库备注'}：{row.returnEvidence.warehouseNote}</div>}
          </div>}
        </div>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input value={notes[row.id] ?? ''} onChange={event => setNotes(current => ({ ...current, [row.id]: event.target.value }))} placeholder={isEn ? 'Difference note (optional)' : '差异备注（可选）'} className="min-w-0 flex-1 rounded border px-3 py-2 text-sm" />
          <button disabled={busyId !== null} onClick={() => void confirm(row)} className="rounded bg-[#875A7B] px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{busyId === row.id ? (isEn ? 'Confirming…' : '确认中…') : (isEn ? 'Confirm delivery facts' : '确认配送事实')}</button>
        </div>
      </article>)}
    </div>}
  </div>
}
