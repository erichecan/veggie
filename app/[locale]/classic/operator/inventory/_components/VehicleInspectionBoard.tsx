'use client'
import ReturnRegistration from './ReturnRegistration'
import WarehouseUnreportedReturnForm from './WarehouseUnreportedReturnForm'
import { useEffect, useMemo, useState } from 'react'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import type { OrderReturn } from '@/lib/types'
import { hasPermission, useAbility } from '@/lib/permissions'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { useGoodsReturnData } from '@/lib/hooks/use-goods-return-data'
import { VerifyReturnDialog, type PendingReturn } from '@/components/warehouse/VerifyReturnDialog'
import { OrderReturnDialog } from './OrderReturnDialog'
import { buildWarehousePendingRows, type WarehousePendingRow } from './warehouse-pending-rows'
import { apiGet, apiPut } from '@/lib/api'
import { toast } from 'sonner'

interface ChecklistProduct {
  orderLineId: string
  productId: string
  productName: string
  orderedQuantity: number
  deliveredQuantity: number
  unitName?: string | null
}
interface ChecklistStop {
  customerId: string
  customerName: string
  orders: Array<{ orderId: string; orderCode: string; products: ChecklistProduct[] }>
}
interface ChecklistTrip {
  tripId: string
  tripName: string
  deliveredAt: string
  driverName: string
  vehiclePlate?: string | null
  stops: ChecklistStop[]
}
interface ChecklistResponse { date: string; trips: ChecklistTrip[] }
interface VehiclePendingGroup { key: string; plate: string; drivers: string[]; rows: WarehousePendingRow[] }
interface SalesOrderPendingGroup { key: string; orderCode: string; customerName: string; rows: OrderReturn[] }

function yesterdayDateString() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? ''
  const date = new Date(Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day')) - 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/**
 * 退换货补全 M1：次日仓库验车专用队列，从「退换货」tab 的三栏看板里拆出来单独
 * 占一个 tab——验车是仓库一次性动作，只需要看"待核实"，不需要在这里也看
 * 已经转去销售审核或已处理完的历史（那些留在「退换货」tab 里）。
 *
 * 数据与弹窗都复用 buildWarehousePendingRows + VerifyReturnDialog/OrderReturnDialog，
 * 跟「退换货」tab 第一栏共享同一套逻辑，不重复实现。
 */

type DialogState =
  | { kind: 'trip-verify'; item: PendingReturn }
  | { kind: 'order-return'; item: OrderReturn }
  | null

export default function VehicleInspectionBoard() {
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale

  const [vehicleQuery, setVehicleQuery] = useState('')
  const [dialog, setDialog] = useState<DialogState>(null)
  const [manifestDate, setManifestDate] = useState(yesterdayDateString)
  const [manifest, setManifest] = useState<ChecklistResponse | null>(null)
  const [manifestLoading, setManifestLoading] = useState(false)
  const [manifestExpanded, setManifestExpanded] = useState(false)
  const [fleetPlates, setFleetPlates] = useState<string[]>([])
  const [returnRegistration, setReturnRegistration] = useState<{ orderCode: string; orderLineId: string; sourceTripId: string } | null>(null)
  const [selectedWarehouseKeys, setSelectedWarehouseKeys] = useState<Set<string>>(new Set())
  const [selectedSalesIds, setSelectedSalesIds] = useState<Set<string>>(new Set())
  const [bulkDialog, setBulkDialog] = useState<'warehouse' | 'sales' | null>(null)
  const [bulkNote, setBulkNote] = useState('')
  const [bulkDisposition, setBulkDisposition] = useState<'SELLABLE' | 'SCRAP'>('SELLABLE')
  const [bulkScrapReason, setBulkScrapReason] = useState('CUSTOMER_RETURN_DAMAGED')
  const [bulkSaving, setBulkSaving] = useState(false)

  const ability = useAbility()
  const canVerify = hasPermission(ability, 'dispatch.goods_return.warehouse_verify')
  const canReview = hasPermission(ability, 'dispatch.goods_return.review')
  const canReadFleet = hasPermission(ability, 'dispatch.driver_slot.read')

  const { trips, orderReturns, loading, reload: load } = useGoodsReturnData(isEn)

  useEffect(() => {
    if (!canReadFleet) { setFleetPlates([]); return }
    let active = true
    apiGet<Array<{ plate: string }>>('/api/fleet-vehicles')
      .then(rows => { if (active) setFleetPlates(Array.isArray(rows) ? rows.map(row => row.plate) : []) })
      .catch(() => { if (active) setFleetPlates([]) })
    return () => { active = false }
  }, [canReadFleet])

  const vehiclePlates = Array.from(new Set([
    ...fleetPlates,
    ...trips.map(trip => trip.vehiclePlate ?? ''),
    ...(manifest?.trips ?? []).map(trip => trip.vehiclePlate ?? ''),
  ].map(plate => plate.trim()).filter(Boolean)))

  useEffect(() => {
    if (!canVerify) return
    let active = true
    setManifestLoading(true)
    apiGet<ChecklistResponse>(`/api/order-returns/delivery-checklist?date=${encodeURIComponent(manifestDate)}`)
      .then(data => { if (active) setManifest(data) })
      .catch(error => { if (active) toast.error(error instanceof Error ? error.message : (isEn ? 'Could not load delivery manifest' : '加载配送清单失败')) })
      .finally(() => { if (active) setManifestLoading(false) })
    return () => { active = false }
  }, [manifestDate, canVerify, isEn])

  const rows = buildWarehousePendingRows(trips, orderReturns)
  const vehicleGroups = useMemo(() => {
    const groups = new Map<string, VehiclePendingGroup>()
    for (const row of rows) {
      const tripId = row.pendingRow?.tripId ?? row.orderReturnRow?.sourceTripId ?? ''
      const trip = trips.find(item => item.id === tripId)
      const plate = row.orderReturnRow?.vehiclePlateSnapshot?.trim() || row.orderReturnRow?.sourceTrip?.vehiclePlate?.trim() || trip?.vehiclePlate?.trim() || ''
      const driver = row.orderReturnRow?.driverNameSnapshot || row.orderReturnRow?.sourceTrip?.driverName || trip?.driverName || ''
      const key = plate || '__no_plate__'
      const group = groups.get(key) ?? { key, plate, drivers: [], rows: [] }
      if (driver && !group.drivers.includes(driver)) group.drivers.push(driver)
      group.rows.push(row)
      groups.set(key, group)
    }
    return [...groups.values()].sort((a, b) => a.plate.localeCompare(b.plate))
  }, [rows, trips])
  const salesGroups = useMemo(() => {
    const groups = new Map<string, SalesOrderPendingGroup>()
    for (const row of orderReturns.filter(item => item.status === 'PENDING_REVIEW')) {
      const key = row.orderId
      const group = groups.get(key) ?? { key, orderCode: row.order?.code || key.slice(-8), customerName: row.order?.restaurantName || '—', rows: [] }
      group.rows.push(row)
      groups.set(key, group)
    }
    return [...groups.values()].sort((a, b) => a.orderCode.localeCompare(b.orderCode))
  }, [orderReturns])
  const selectedWarehouseRows = rows.filter(row => selectedWarehouseKeys.has(row.key))
  const selectedSalesRows = orderReturns.filter(row => selectedSalesIds.has(row.id) && row.status === 'PENDING_REVIEW')

  function toggleKeys(setter: (value: Set<string> | ((current: Set<string>) => Set<string>)) => void, keys: string[], checked: boolean) {
    setter(current => {
      const next = new Set(current)
      for (const key of keys) checked ? next.add(key) : next.delete(key)
      return next
    })
  }

  function beginBulk(action: 'warehouse' | 'sales', keys?: string[]) {
    if (action === 'warehouse' && keys) setSelectedWarehouseKeys(new Set(keys))
    if (action === 'sales' && keys) setSelectedSalesIds(new Set(keys))
    setBulkNote('')
    setBulkDisposition('SELLABLE')
    setBulkDialog(action)
  }

  async function submitBulk() {
    if (bulkDialog === 'warehouse' && selectedWarehouseRows.some(row => row.source === 'order_return') && !bulkNote.trim()) {
      toast.error(isEn ? 'Enter a shared warehouse inspection note' : '请填写本批次仓库核实备注')
      return
    }
    setBulkSaving(true)
    let succeeded = 0
    const failures: string[] = []
    const failedWarehouseKeys: string[] = []
    const failedSalesIds: string[] = []
    try {
      if (bulkDialog === 'warehouse') {
        for (const row of selectedWarehouseRows) {
          try {
            if (row.source === 'order_return' && row.orderReturnRow) {
              const item = row.orderReturnRow
              await apiPut(`/api/order-returns/${item.id}/warehouse-verify`, {
                action: 'verify', note: bulkNote.trim(),
                acceptedQuantity: item.warehouseAcceptedQuantity ?? item.quantity,
                disposition: bulkDisposition,
                scrapReason: bulkDisposition === 'SCRAP' ? bulkScrapReason : undefined,
                actualReturnedProductId: item.actualReturnedProductId ?? undefined,
                actualReturnedProductName: item.actualReturnedProductName ?? undefined,
                actualReturnedStockQuantity: item.actualReturnedStockQuantity ?? undefined,
              })
            } else if (row.pendingRow) {
              const item = row.pendingRow
              await apiPut(`/api/trips/${item.tripId}/returns/warehouse-verify`, {
                restaurantId: item.restaurantId, productId: item.productId, returnId: item.id,
                action: 'verify', note: bulkNote.trim() || undefined,
              })
            }
            succeeded++
          } catch (error) {
            failedWarehouseKeys.push(row.key)
            failures.push(`${row.restaurantName} · ${row.productName}: ${error instanceof Error ? error.message : 'Failed'}`)
          }
        }
      } else if (bulkDialog === 'sales') {
        for (const item of selectedSalesRows) {
          try {
            await apiPut(`/api/order-returns/${item.id}/review`, { action: 'approve' })
            succeeded++
          } catch (error) {
            failedSalesIds.push(item.id)
            failures.push(`${item.order?.code || item.orderId} · ${item.productName}: ${error instanceof Error ? error.message : 'Failed'}`)
          }
        }
      }
      if (succeeded) {
        toast.success(bulkDialog === 'warehouse'
          ? (isEn ? `Verified ${succeeded} return item(s)` : `已核实 ${succeeded} 条退货记录`)
          : (isEn ? `Approved ${succeeded} return item(s)` : `已批准 ${succeeded} 条退货记录`))
        await load()
      }
      if (failures.length) toast.error(failures.slice(0, 3).join('\n'))
      setSelectedWarehouseKeys(new Set(failedWarehouseKeys))
      setSelectedSalesIds(new Set(failedSalesIds))
      if (!failures.length) setBulkDialog(null)
    } finally {
      setBulkSaving(false)
    }
  }

  function openCard(row: WarehousePendingRow) {
    if (row.source === 'trip') setDialog({ kind: 'trip-verify', item: row.pendingRow! })
    else setDialog({ kind: 'order-return', item: row.orderReturnRow! })
  }

  return (
    <div>
      <WarehouseUnreportedReturnForm isEn={isEn} onSaved={load} vehiclePlates={vehiclePlates} />
      {canVerify && <section className="mb-4 overflow-hidden rounded-lg border border-gray-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-gray-50 px-3 py-3">
          <button type="button" aria-expanded={manifestExpanded} onClick={() => setManifestExpanded(value => !value)} className="flex items-start gap-2 text-left">
            <span aria-hidden="true" className={`mt-0.5 text-xs text-gray-500 transition-transform ${manifestExpanded ? 'rotate-90' : ''}`}>▶</span>
            <span><span className="block text-sm font-semibold text-gray-800">{isEn ? 'Delivery reconciliation manifest' : '昨日配送核对清单'}</span><span className="block text-xs text-gray-500">{isEn ? 'Review each driver, vehicle, customer, order and delivered item.' : '按司机和车牌逐项核对配送客户、订单、商品和实送数量。'}</span></span>
          </button>
          <label className="flex items-center gap-2 text-xs text-gray-600">{isEn ? 'Delivery date' : '配送日期'}<input type="date" value={manifestDate} onChange={event => setManifestDate(event.target.value)} className="rounded border px-2 py-1.5 text-sm" /></label>
        </div>
        {manifestExpanded && <div className="max-h-[55vh] space-y-3 overflow-auto p-3">
          {manifestLoading ? <p className="py-8 text-center text-sm text-gray-400">{isEn ? 'Loading manifest…' : '正在加载配送清单…'}</p>
            : !manifest?.trips.length ? <p className="py-8 text-center text-sm text-gray-400">{isEn ? 'No deliveries for this date' : '该日期没有配送记录'}</p>
            : manifest.trips.map(trip => (
              <article key={trip.tripId} className="overflow-hidden rounded-lg border border-gray-200">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 bg-purple-50 px-3 py-2 text-sm">
                  <div className="font-medium text-gray-800">{trip.driverName}<span className="font-normal text-gray-500"> · {trip.vehiclePlate || (isEn ? 'Plate missing' : '未登记车牌')} · {trip.tripName}</span></div>
                  <time className="text-xs text-gray-500">{new Date(trip.deliveredAt).toLocaleString('en-GB', { timeZone: 'Europe/Dublin' })}</time>
                </div>
                <div className="divide-y divide-gray-100">
                  {trip.stops.map(stop => (
                    <div key={`${trip.tripId}-${stop.customerId}`} className="px-3 py-2">
                      <div className="mb-1 text-sm font-medium text-gray-800">🏪 {stop.customerName}</div>
                      {stop.orders.map(order => (
                        <div key={order.orderId} className="mb-2 last:mb-0">
                          <div className="mb-1 text-xs font-medium text-[#714B67]">{isEn ? 'Order' : '订单'} {order.orderCode}</div>
                          {order.products.map(product => (
                            <div key={product.orderLineId} className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-gray-200 bg-gray-50 py-1.5 text-xs transition-colors hover:bg-gray-200">
                              <span className="min-w-[180px] flex-1 text-gray-700">{product.productName}</span>
                              <span className="whitespace-nowrap text-gray-500">{isEn ? 'Delivered' : '实送'} {product.deliveredQuantity}{product.unitName ? ` ${product.unitName}` : ''}</span>
                              {product.deliveredQuantity > 0 && <button onClick={() => setReturnRegistration({ orderCode: order.orderCode, orderLineId: product.orderLineId, sourceTripId: trip.tripId })} className="rounded border border-purple-200 px-2 py-1 font-medium text-[#714B67] hover:bg-purple-50">{isEn ? 'Register return' : '登记退货'}</button>}
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </article>
            ))}
        </div>}
      </section>}
      {canVerify && <details open={!!returnRegistration} onToggle={event => { if (!event.currentTarget.open && returnRegistration) setReturnRegistration(null) }} className="mb-3 rounded border bg-white p-3"><summary className="cursor-pointer font-semibold text-sm">{isEn ? 'Register unreported returned goods' : '仓库登记退回商品（司机漏报）'}</summary>{returnRegistration && <div className="mb-2 flex items-center justify-between rounded bg-blue-50 px-3 py-2 text-xs text-blue-800"><span>{isEn ? 'From delivery manifest' : '关联配送清单'}: {returnRegistration.orderCode}</span><button onClick={() => setReturnRegistration(null)} className="underline">{isEn ? 'Clear selection' : '清除关联'}</button></div>}<ReturnRegistration key={`${returnRegistration?.orderCode ?? 'manual'}-${returnRegistration?.orderLineId ?? ''}`} refreshKey={0} initialOrderCode={returnRegistration?.orderCode} initialOrderLineId={returnRegistration?.orderLineId} sourceTripId={returnRegistration?.sourceTripId} /></details>}
      <div className="mb-3 rounded border bg-white p-3"><h3 className="mb-2 text-sm font-semibold">{isEn ? 'Vehicle / driver trip history (including trips without reported returns)' : '车辆 / 司机配送记录（包含未申报退货的行程）'}</h3><input aria-label={isEn ? 'Find vehicle or driver' : '查找车牌或司机'} value={vehicleQuery} onChange={e => setVehicleQuery(e.target.value)} placeholder={isEn ? 'Vehicle plate / driver…' : '输入车牌 / 司机…'} className="mb-2 rounded border p-2 text-sm" /><div className="max-h-48 overflow-y-auto text-xs space-y-1">{[...trips].filter(trip => !vehicleQuery.trim() || `${trip.vehiclePlate ?? ''} ${trip.driverName ?? ''} ${trip.name ?? ''}`.toLowerCase().includes(vehicleQuery.trim().toLowerCase())).sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0,100).map(trip => <div key={trip.id} className="flex flex-wrap gap-3 border-b py-1"><b>{trip.vehiclePlate || '—'}</b><span>{trip.driverName || '—'}</span><span>{trip.name}</span><span>{new Date(trip.createdAt).toLocaleDateString('en-GB')}</span><span>{trip.restaurants.reduce((sum, stop) => sum + (stop.returns?.length ?? 0), 0)} {isEn ? 'legacy reports' : '旧退货记录'} / {orderReturns.filter(row => row.sourceTripId === trip.id).length} {isEn ? 'return reports' : '退货申报'}</span><div className="w-full text-gray-600">{orderReturns.filter(row => row.sourceTripId === trip.id).map(row => `${row.productName} × ${row.quantity} (${row.status})`).join(' · ')}</div></div>)}</div></div>
      {loading && trips.length === 0 && orderReturns.length === 0 ? (
        <div className="py-10 text-center text-gray-400 text-sm">{isEn ? 'Loading…' : '加载中…'}</div>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {canVerify && <section className="min-w-0 rounded-lg border border-gray-200 bg-white p-3">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-gray-700">{isEn ? `Warehouse check by vehicle (${rows.length})` : `待仓库核实 · 按车牌分组 (${rows.length})`}</h3>
              <div className="flex items-center gap-3 text-xs">
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={rows.length > 0 && rows.every(row => selectedWarehouseKeys.has(row.key))} onChange={event => setSelectedWarehouseKeys(event.target.checked ? new Set(rows.map(row => row.key)) : new Set())} />{isEn ? 'Select all' : '全选'}</label>
                <button type="button" disabled={!selectedWarehouseRows.length} onClick={() => beginBulk('warehouse')} className="rounded bg-[#875A7B] px-3 py-1.5 font-medium text-white disabled:opacity-40">{isEn ? `Verify selected (${selectedWarehouseRows.length})` : `核实所选 (${selectedWarehouseRows.length})`}</button>
              </div>
            </div>
            <div className="max-h-[70vh] space-y-3 overflow-y-auto rounded bg-gray-50 p-2">
              {vehicleGroups.length === 0 ? <p className="py-6 text-center text-xs text-gray-400">{isEn ? 'Nothing pending check' : '暂无待核实记录'}</p> : vehicleGroups.map(group => {
                const keys = group.rows.map(row => row.key)
                const allChecked = keys.length > 0 && keys.every(key => selectedWarehouseKeys.has(key))
                const count = keys.filter(key => selectedWarehouseKeys.has(key)).length
                return <article key={group.key} className="overflow-hidden rounded-lg border border-gray-200 bg-white">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-purple-50 px-3 py-2">
                    <label className="flex min-w-0 items-center gap-2 text-sm font-semibold text-gray-800"><input type="checkbox" checked={allChecked} ref={element => { if (element) element.indeterminate = count > 0 && !allChecked }} onChange={event => toggleKeys(setSelectedWarehouseKeys, keys, event.target.checked)} /><span className="truncate">{group.plate || (isEn ? 'No plate recorded' : '未记录车牌')}</span><span className="text-xs font-normal text-gray-500">{group.drivers.join(' / ')}</span><span className="text-xs font-normal text-gray-500">{group.rows.length} {isEn ? 'item(s)' : '条'}</span></label>
                    <button type="button" disabled={!group.rows.length} onClick={() => beginBulk('warehouse', keys)} className="rounded border border-purple-200 px-2.5 py-1 text-xs font-medium text-[#714B67] hover:bg-purple-100">{isEn ? 'Verify vehicle' : '整车核实'}</button>
                  </div>
                  <div className="divide-y divide-gray-100">
                    {group.rows.map(row => <div key={row.key} className="flex items-center gap-2 px-3 py-2 text-xs">
                      <input aria-label={isEn ? `Select ${row.productName}` : `选择${row.productName}`} type="checkbox" checked={selectedWarehouseKeys.has(row.key)} onChange={event => toggleKeys(setSelectedWarehouseKeys, [row.key], event.target.checked)} />
                      <span className="min-w-0 flex-1"><span className="font-medium text-gray-800">{row.restaurantName}</span><span className="mx-1 text-gray-300">·</span><span className="text-gray-700">{row.productName}</span><span className="ml-2 whitespace-nowrap font-semibold text-orange-700">×{row.quantity}</span></span>
                      <button type="button" onClick={() => openCard(row)} className="shrink-0 rounded border px-2 py-1 text-[#714B67] hover:bg-purple-50">{isEn ? 'Details' : '详情'}</button>
                    </div>)}
                  </div>
                </article>
              })}
            </div>
          </section>}

          {canReview && <section className="min-w-0 rounded-lg border border-gray-200 bg-white p-3">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-gray-700">{isEn ? `Sales approval by order (${selectedSalesRows.length}/${orderReturns.filter(row => row.status === 'PENDING_REVIEW').length})` : `待销售审批 · 按销售订单分组 (${orderReturns.filter(row => row.status === 'PENDING_REVIEW').length})`}</h3>
              <div className="flex items-center gap-3 text-xs">
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={salesGroups.length > 0 && salesGroups.every(group => group.rows.every(row => selectedSalesIds.has(row.id)))} onChange={event => setSelectedSalesIds(event.target.checked ? new Set(salesGroups.flatMap(group => group.rows.map(row => row.id))) : new Set())} />{isEn ? 'Select all' : '全选'}</label>
                <button type="button" disabled={!selectedSalesRows.length} onClick={() => beginBulk('sales')} className="rounded bg-[#875A7B] px-3 py-1.5 font-medium text-white disabled:opacity-40">{isEn ? `Approve selected (${selectedSalesRows.length})` : `批准所选 (${selectedSalesRows.length})`}</button>
              </div>
            </div>
            <div className="max-h-[70vh] space-y-3 overflow-y-auto rounded bg-gray-50 p-2">
              {salesGroups.length === 0 ? <p className="py-6 text-center text-xs text-gray-400">{isEn ? 'Nothing pending sales approval' : '暂无待销售审批记录'}</p> : salesGroups.map(group => {
                const ids = group.rows.map(row => row.id)
                const allChecked = ids.length > 0 && ids.every(id => selectedSalesIds.has(id))
                const count = ids.filter(id => selectedSalesIds.has(id)).length
                return <article key={group.key} className="overflow-hidden rounded-lg border border-gray-200 bg-white">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-purple-50 px-3 py-2">
                    <label className="flex min-w-0 items-center gap-2 text-sm font-semibold text-gray-800"><input type="checkbox" checked={allChecked} ref={element => { if (element) element.indeterminate = count > 0 && !allChecked }} onChange={event => toggleKeys(setSelectedSalesIds, ids, event.target.checked)} /><span className="truncate">{group.orderCode}</span><span className="truncate text-xs font-normal text-gray-500">{group.customerName}</span></label>
                    <button type="button" disabled={!group.rows.length} onClick={() => beginBulk('sales', ids)} className="rounded border border-purple-200 px-2.5 py-1 text-xs font-medium text-[#714B67] hover:bg-purple-100">{isEn ? 'Approve order' : '整单批准'}</button>
                  </div>
                  <div className="divide-y divide-gray-100">
                    {group.rows.map(row => <div key={row.id} className="flex items-center gap-2 px-3 py-2 text-xs">
                      <input aria-label={isEn ? `Select ${row.productName}` : `选择${row.productName}`} type="checkbox" checked={selectedSalesIds.has(row.id)} onChange={event => toggleKeys(setSelectedSalesIds, [row.id], event.target.checked)} />
                      <span className="min-w-0 flex-1 text-gray-700">{row.productName}<span className="ml-2 whitespace-nowrap font-semibold text-orange-700">×{row.quantity}</span></span>
                      <span className="shrink-0 text-gray-400">{row.order?.restaurantName || '—'}</span>
                    </div>)}
                  </div>
                </article>
              })}
            </div>
          </section>}
        </div>
      )}

      <Dialog open={bulkDialog !== null} onOpenChange={open => { if (!open && !bulkSaving) setBulkDialog(null) }}>
        {bulkDialog && <DialogContent className="max-h-[85vh] overflow-y-auto" style={{ maxWidth: 560 }}>
          <div className="space-y-3">
            <div><h2 className="text-base font-semibold text-[#714B67]">{bulkDialog === 'warehouse' ? (isEn ? `Verify ${selectedWarehouseRows.length} return item(s)` : `批量核实 ${selectedWarehouseRows.length} 条退货`) : (isEn ? `Approve ${selectedSalesRows.length} return item(s)` : `批量批准 ${selectedSalesRows.length} 条退货`)}</h2><p className="mt-1 text-xs text-gray-500">{bulkDialog === 'warehouse' ? (isEn ? 'The shared inspection note and disposition will be applied to each selected item. Quantities remain at the reported amount.' : '备注和货物去向将应用于所选每一条记录；实收数量按登记数量处理。') : (isEn ? 'Each selected return will be approved with its recorded warehouse quantity and disposition.' : '所选记录将按仓库确认的数量和货物去向逐条批准。')}</p></div>
            {bulkDialog === 'warehouse' ? <>
              <label className="block text-xs font-medium text-gray-600">{isEn ? 'Shared warehouse inspection note' : '仓库核实备注'}<textarea value={bulkNote} onChange={event => setBulkNote(event.target.value)} rows={3} className="mt-1 w-full rounded border px-2 py-1.5 text-sm" placeholder={isEn ? 'Describe the vehicle inspection performed' : '记录本次车辆检查情况'} /></label>
              <label className="block text-xs font-medium text-gray-600">{isEn ? 'Disposition for selected items' : '所选商品去向'}<select value={bulkDisposition} onChange={event => setBulkDisposition(event.target.value as 'SELLABLE' | 'SCRAP')} className="mt-1 w-full rounded border px-2 py-1.5 text-sm"><option value="SELLABLE">{isEn ? 'Sellable — return to stock' : '可再售 — 回补库存'}</option><option value="SCRAP">{isEn ? 'Scrap — record as loss' : '报废 — 计入损耗'}</option></select></label>
              {bulkDisposition === 'SCRAP' && <label className="block text-xs font-medium text-gray-600">{isEn ? 'Scrap reason' : '报废原因'}<select value={bulkScrapReason} onChange={event => setBulkScrapReason(event.target.value)} className="mt-1 w-full rounded border px-2 py-1.5 text-sm"><option value="CUSTOMER_RETURN_DAMAGED">{isEn ? 'Damaged' : '损坏'}</option><option value="CUSTOMER_RETURN_EXPIRED">{isEn ? 'Expired' : '过期'}</option><option value="OTHER">{isEn ? 'Other' : '其他'}</option></select></label>}
            </> : <div className="max-h-48 overflow-auto rounded border p-2 text-xs">{selectedSalesRows.map(row => <div key={row.id} className="border-b py-1 last:border-0">{row.order?.code || row.orderId} · {row.order?.restaurantName} · {row.productName} × {row.quantity}</div>)}</div>}
          </div>
          <div className="mt-5 flex justify-end gap-2"><button type="button" disabled={bulkSaving} onClick={() => setBulkDialog(null)} className="rounded border px-3 py-1.5 text-sm">{isEn ? 'Cancel' : '取消'}</button><button type="button" disabled={bulkSaving || (bulkDialog === 'warehouse' && !bulkNote.trim())} onClick={submitBulk} className="rounded bg-[#875A7B] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40">{bulkSaving ? (isEn ? 'Processing…' : '处理中…') : bulkDialog === 'warehouse' ? (isEn ? 'Verify selected' : '核实所选') : (isEn ? 'Approve selected' : '批准所选')}</button></div>
        </DialogContent>}
      </Dialog>

      {dialog?.kind === 'trip-verify' && (
        <Dialog open onOpenChange={o => { if (!o) setDialog(null) }}>
          <VerifyReturnDialog item={dialog.item} onClose={() => setDialog(null)} onSaved={load} readOnly={!canVerify} />
        </Dialog>
      )}
      {dialog?.kind === 'order-return' && (
        <OrderReturnDialog item={dialog.item} onClose={() => setDialog(null)} onSaved={load} readOnly={!canVerify} />
      )}
    </div>
  )
}
