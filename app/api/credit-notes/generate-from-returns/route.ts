
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { currentCreditNoteDate } from '@/lib/finance/credit-note-date'
import { withAuth } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'
import { serializeApi } from '@/lib/api-serializer'
import { toNum, round2 } from '@/lib/decimal-helpers'
import type { TripRestaurant } from '@/lib/types'
import { UNINVOICED_RETURN_CREDIT_ERROR } from '@/lib/finance/credit-note-source'

function requestTimestamp(value: Date | string | null | undefined, fallback: Date): Date {
  if (!value) return fallback
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : fallback
}

/**
 * P0-3: 从已审批退货批量生成 CreditNote
 *
 * POST /api/credit-notes/generate-from-returns
 * body: { tripIds?: string[], orderReturnIds?: string[] }（至少给一个非空数组）
 *
 * 逻辑：
 * 1. 扫描指定行程中所有 APPROVED 状态的退货记录（Trip 路径，司机报备）；
 *    扫描指定 id 中所有 APPROVED 状态的 OrderReturn（手工登记路径，20261028 M7 补）
 * 2. 两条路径按客户（restaurantId）合并，每个客户生成一张 CreditNote
 * 3. 将退货记录状态更新为 SETTLED
 * 4. CreditNote 日期沿用退货申请创建时间；审核/生成时间只用于记录实际操作时间
 */

export async function POST(req: Request) {
  return withAuth(req, async (user) => {
    try {
      const body = await req.json()
      const tripIds = (body.tripIds as string[] | undefined) ?? []
      const orderReturnIds = (body.orderReturnIds as string[] | undefined) ?? []

      if (tripIds.length === 0 && orderReturnIds.length === 0) {
        return NextResponse.json({ error: '缺少 tripIds 或 orderReturnIds' }, { status: 400 })
      }
      if (tripIds.length > 50) {
        return NextResponse.json({ error: '一次最多处理 50 个行程' }, { status: 400 })
      }
      if (orderReturnIds.length > 50) {
        return NextResponse.json({ error: '一次最多处理 50 条退货登记' }, { status: 400 })
      }

      const trips = tripIds.length > 0 ? await prisma.trip.findMany({
        where: { id: { in: tripIds } },
        select: { id: true, name: true, restaurants: true, createdAt: true },
      }) : []

      // 按客户聚合所有 APPROVED 退货
      const customerReturns = new Map<string, {
        customerName: string
        lines: Array<{
          productId: string
          productName: string
          quantity: number
          unitPrice: number
          reason: string | null
          sourceOrderId: string | null
          sourceTripId: string | null
          sourceReturnId: string | null
          sourceInvoiceId?: string | null
          requestDate: Date
        }>
      }>()

      // 同时收集需要更新状态的退货位置
      const tripUpdates: Array<{
        tripId: string
        restaurants: TripRestaurant[]
      }> = []
      const settledOrderReturnIds: string[] = []
      const legacyTripReturns = trips.flatMap(trip => {
        const restaurants = (trip.restaurants ?? []) as unknown as TripRestaurant[]
        return restaurants.flatMap(restaurant => (restaurant.returns ?? []).flatMap((ret, index) =>
          ret.status === 'APPROVED'
            ? [`TRIP:${trip.id}:${ret.id ?? `${restaurant.restaurantId}:${index}:${ret.productId}`}`]
            : []))
      })
      const requestedOrderReturnIds = orderReturnIds.map(id => `ORDER_RETURN:${id}`)
      const tripOrderReturns = trips.length > 0 ? await prisma.orderReturn.findMany({
        where: { sourceTripId: { in: trips.map(trip => trip.id) }, status: 'APPROVED', workflowVersion: 1 },
        select: { id: true },
      }) : []
      const sourceIdsToCheck = [...legacyTripReturns, ...requestedOrderReturnIds, ...tripOrderReturns.map(row => `ORDER_RETURN:${row.id}`)]
      const existingSourceLines = sourceIdsToCheck.length > 0 ? await prisma.creditNoteLine.findMany({
        where: { sourceReturnId: { in: sourceIdsToCheck } }, select: { sourceReturnId: true },
      }) : []
      const existingSourceIds = new Set(existingSourceLines.map(line => line.sourceReturnId))

      for (const trip of trips) {
        const restaurants = (trip.restaurants ?? []) as unknown as TripRestaurant[]
        let tripModified = false

        for (const restaurant of restaurants) {
          const returns = restaurant.returns ?? []
          for (let i = 0; i < returns.length; i++) {
            const ret = returns[i]
            if (ret.status !== 'APPROVED') continue
            const sourceReturnId = `TRIP:${trip.id}:${ret.id ?? `${restaurant.restaurantId}:${i}:${ret.productId}`}`
            if (existingSourceIds.has(sourceReturnId)) continue

            const customerId = restaurant.restaurantId
            if (!customerReturns.has(customerId)) {
              customerReturns.set(customerId, {
                customerName: restaurant.restaurantName,
                lines: [],
              })
            }

            customerReturns.get(customerId)!.lines.push({
              productId: ret.productId,
              productName: ret.productName,
              quantity: toNum(ret.quantity),
              unitPrice: toNum(ret.unitPrice),
              reason: ret.reason ?? null,
              sourceOrderId: restaurant.orderIds?.[0] ?? null,
              sourceTripId: trip.id,
              sourceReturnId,
              requestDate: requestTimestamp(ret.createdAt, trip.createdAt),
            })

            // 标记为 SETTLED
            returns[i] = { ...ret, status: 'SETTLED', settledAt: new Date().toISOString() }
            tripModified = true
          }
        }

        // New driver returns use the same OrderReturn ledger as manual entries.
        const canonicalReturns = await prisma.orderReturn.findMany({
          where: { sourceTripId: trip.id, status: 'APPROVED', workflowVersion: 1 },
          include: { order: { select: { restaurantId: true, restaurantName: true, code: true } } },
        })
        for (const ret of canonicalReturns) {
          const sourceReturnId = `ORDER_RETURN:${ret.id}`
          if (existingSourceIds.has(sourceReturnId)) continue
          if (!customerReturns.has(ret.order.restaurantId)) {
            customerReturns.set(ret.order.restaurantId, { customerName: ret.order.restaurantName, lines: [] })
          }
          customerReturns.get(ret.order.restaurantId)!.lines.push({
            productId: ret.productId,
            productName: ret.productName,
            quantity: toNum(ret.quantity),
            unitPrice: toNum(ret.unitPrice),
            reason: ret.reason ?? null,
            sourceOrderId: ret.orderId,
            sourceTripId: trip.id,
            sourceReturnId,
            requestDate: ret.createdAt,
          })
          settledOrderReturnIds.push(ret.id)
        }

        if (tripModified) {
          tripUpdates.push({ tripId: trip.id, restaurants })
        }
      }

      // 手工登记路径（OrderReturn，20261028 M7）：按 id 精确查已批准的记录，
      // unitPrice 没有存在 OrderReturn 上（创建时只做了存在性校验），在这里按
      // orderId+productId 补查一次 OrderLine，跟登记时的查法一致。
      // 批量查（而非逐条 findFirst），同批 Trip 路径早就是这么做的。
      if (orderReturnIds.length > 0) {
        const orderReturns = await prisma.orderReturn.findMany({
          where: { id: { in: orderReturnIds, notIn: settledOrderReturnIds }, status: 'APPROVED', workflowVersion: 1 },
          include: { order: { select: { restaurantId: true, restaurantName: true } } },
        })
        const uncreditedOrderReturns = orderReturns.filter(ret => !existingSourceIds.has(`ORDER_RETURN:${ret.id}`))
        const lineIds = [...new Set(uncreditedOrderReturns.map(r => r.orderLineId).filter((v): v is string => Boolean(v)))]
        const priceLines = lineIds.length > 0 ? await prisma.orderLine.findMany({
          where: { id: { in: lineIds } },
          select: { id: true, orderId: true, productId: true, unitPrice: true },
        }) : []
        const priceMap = new Map(priceLines.map(l => [l.id, l.unitPrice]))
        const legacyPriceLines = uncreditedOrderReturns.filter(r => !r.orderLineId)
        const legacyPrices = legacyPriceLines.length > 0 ? await prisma.orderLine.findMany({
          where: { orderId: { in: [...new Set(legacyPriceLines.map(r => r.orderId))] }, productId: { in: [...new Set(legacyPriceLines.map(r => r.productId))] } },
          select: { orderId: true, productId: true, unitPrice: true },
        }) : []
        const legacyPriceMap = new Map(legacyPrices.map(l => [`${l.orderId}:${l.productId}`, l.unitPrice]))

        const getPrice = (ret: typeof orderReturns[number]) => ret.unitPrice ?? (ret.orderLineId
          ? priceMap.get(ret.orderLineId)
          : legacyPriceMap.get(`${ret.orderId}:${ret.productId}`))
        const unpriced = uncreditedOrderReturns.filter(ret => getPrice(ret) == null)
        if (unpriced.length > 0) {
          return NextResponse.json({
            error: `以下退货记录在原订单里找不到对应商品行，无法确定单价，已中止生成：${unpriced.map(r => r.id).join(', ')}`,
          }, { status: 400 })
        }

        for (const ret of uncreditedOrderReturns) {
          const customerId = ret.order.restaurantId
          if (!customerReturns.has(customerId)) {
            customerReturns.set(customerId, {
              customerName: ret.order.restaurantName,
              lines: [],
            })
          }
          customerReturns.get(customerId)!.lines.push({
            productId: ret.productId,
            productName: ret.productName,
            quantity: toNum(ret.quantity),
            unitPrice: toNum(getPrice(ret)!),
            reason: ret.reason ?? null,
            sourceOrderId: ret.orderId,
            sourceTripId: ret.sourceTripId,
            sourceReturnId: `ORDER_RETURN:${ret.id}`,
            requestDate: ret.createdAt,
          })
          settledOrderReturnIds.push(ret.id)
        }
      }

      if (customerReturns.size === 0) {
        return NextResponse.json({ error: '未找到已审批的退货记录' }, { status: 400 })
      }

      const sourceOrderIds = [...new Set([...customerReturns.values()].flatMap(group => group.lines.map(line => line.sourceOrderId).filter((id): id is string => Boolean(id))))]
      const postedInvoices = sourceOrderIds.length ? await prisma.invoice.findMany({
        where: { saleOrderIds: { hasSome: sourceOrderIds }, status: { in: ['POSTED', 'PAID'] } },
        select: { id: true, customerId: true, saleOrderIds: true, lines: true },
      }) : []
      for (const [customerId, group] of customerReturns) for (const line of group.lines) {
        if (!line.sourceOrderId) {
          return NextResponse.json({ error: '退货记录没有关联原订单，不能生成 Credit Note；请先匹配原订单并核实已过账发票' }, { status: 409 })
        }
        const orderInvoices = postedInvoices.filter(invoice => invoice.customerId === customerId && invoice.saleOrderIds.includes(line.sourceOrderId!))
        if (!orderInvoices.length) {
          return NextResponse.json({ error: UNINVOICED_RETURN_CREDIT_ERROR }, { status: 409 })
        }
        const matching = orderInvoices.filter(invoice => {
          const rows = Array.isArray(invoice.lines) ? invoice.lines as Array<Record<string, unknown>> : []
          return rows.some(row => row.productId === line.productId)
        })
        if (matching.length !== 1) return NextResponse.json({ error: `退货商品“${line.productName}”无法唯一匹配原发票，请先核对订单和发票明细；本批次未生成贷记单` }, { status: 409 })
        line.sourceInvoiceId = matching[0].id
      }

      // 生成 CreditNote（每个客户一张）
      const today = new Date()
      const dateStr = today.toISOString().slice(0, 10).replace(/-/g, '')
      let seqStart = await prisma.creditNote.count({
        where: {
          createdAt: {
            gte: new Date(today.getFullYear(), today.getMonth(), today.getDate()),
          },
        },
      })

      const createdNotes: Array<{ id: string; name: string; customerName: string; totalIncTax: number; lineCount: number }> = []

      await prisma.$transaction(async (tx) => {
        // 更新行程退货状态
        for (const upd of tripUpdates) {
          await tx.trip.update({
            where: { id: upd.tripId },
            data: { restaurants: upd.restaurants as never },
          })
        }

        // 更新手工登记退货状态（20261028 M7）。where 带 status:'APPROVED' + 校验受影响行数，
        // 防止与另一个并发请求结算同一条 OrderReturn 产生两张 CreditNote（TOCTOU）。
        if (settledOrderReturnIds.length > 0) {
          const settleResult = await tx.orderReturn.updateMany({
            where: { id: { in: settledOrderReturnIds }, status: 'APPROVED', workflowVersion: 1 },
            data: { status: 'SETTLED', settledAt: today },
          })
          if (settleResult.count !== settledOrderReturnIds.length) {
            throw new Error('ORDER_RETURN_ALREADY_SETTLED')
          }
        }

        // 为每个客户创建 CreditNote
        for (const [customerId, data] of customerReturns) {
          const invoiceGroups = new Map<string, typeof data.lines>()
          for (const line of data.lines) {
            const key = line.sourceInvoiceId ?? ''
            const bucket = invoiceGroups.get(key) ?? []
            bucket.push(line)
            invoiceGroups.set(key, bucket)
          }
          for (const [invoiceId, invoiceLines] of invoiceGroups) {
          seqStart++
          const name = `CN-${dateStr}-${String(seqStart).padStart(4, '0')}`

          let subtotalExTax = 0
          const lineData = invoiceLines.map((l, idx) => {
            const lineSubtotal = round2(l.quantity * l.unitPrice)
            subtotalExTax += lineSubtotal
            return {
              productId: l.productId,
              productName: l.productName,
              quantity: l.quantity,
              unitPrice: l.unitPrice,
              taxRate: 0,
              subtotalExTax: lineSubtotal,
              taxAmount: 0,
              subtotalIncTax: lineSubtotal,
              reason: l.reason,
              sourceOrderId: l.sourceOrderId,
              sourceTripId: l.sourceTripId,
              sourceReturnId: l.sourceReturnId,
              sequence: idx,
            }
          })

          subtotalExTax = round2(subtotalExTax)

          const cn = await tx.creditNote.create({
            data: {
              name,
              customerId,
              customerName: data.customerName,
              // This credit note is created and posted now; historical return timestamps
              // remain on their source records and must not shift its accounting year.
              creditDate: currentCreditNoteDate(),
              currency: 'EUR',
              subtotalExTax,
              totalTax: 0,
              totalIncTax: subtotalExTax,
              status: 'CONFIRMED',
              sourceInvoiceId: invoiceId || null,
              notes: `从退货自动生成 — ${tripIds.length}个行程 + ${settledOrderReturnIds.length}条登记`,
              createdBy: user.userId,
              lines: { create: lineData },
            },
          })

          createdNotes.push({
            id: cn.id,
            name,
            customerName: data.customerName,
            totalIncTax: subtotalExTax,
            lineCount: lineData.length,
          })
          }
        }
      })

      await writeLog({
        userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'CREATE', resource: 'credit-note',
        resourceId: createdNotes.map(n => n.id).join(','),
        detail: `从退货生成 ${createdNotes.length} 张退款单`,
      })

      return NextResponse.json(serializeApi({
        ok: true,
        created: createdNotes.length,
        creditNotes: createdNotes,
      }), { status: 201 })
    } catch (error) {
      if (error instanceof Error && error.message === 'ORDER_RETURN_ALREADY_SETTLED') {
        return NextResponse.json({ error: '部分退货记录已被其他请求结算，请刷新后重试' }, { status: 409 })
      }
      console.error('[POST /api/credit-notes/generate-from-returns]', error)
      return apiRouteErrorResponse(error, '生成退款单失败')
    }
  }, { require: 'finance.credit_note.create' })
}
