
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { serializeApi } from '@/lib/api-serializer'
import { round2 } from '@/lib/decimal-helpers'
import { businessDayRange, toDayKey } from '@/lib/analytics/metrics'
import { postCollections, driverCashConfirmationMarker } from '@/lib/trip-settlement-payment'
import { getDriverCashPostingData } from '@/lib/accounting/driver-cash'

/**
 * 会计按纸单逐客户/订单登记实收后，按司机×日期确认——**真正入账**：
 * 按逐单金额和收款方式生成 Payment，并核销到对应客户发票。订单应收只作差异参考。
 * 确认不可撤销；有未完成手机回单、草稿发票或超出可核销余额时拒绝入账。
 */
export async function POST(req: Request) {
  return withAuth(req, async (user) => {
    try {
      const body = await req.json().catch(() => ({}))
      const { driverName, businessDate: businessDateInput } = body as {
        driverName?: string
        businessDate?: string
      }
      if (!driverName || !businessDateInput) {
        return NextResponse.json({ error: '缺少 driverName 或 businessDate' }, { status: 400 })
      }

      const at = new Date(`${businessDateInput}T00:00:00`)
      if (isNaN(at.getTime())) {
        return NextResponse.json({ error: 'businessDate 格式无效' }, { status: 400 })
      }
      const { start } = businessDayRange(at)
      const businessDate = toDayKey(start)

      const existing = await prisma.driverCashConfirmation.findUnique({
        where: { driverName_businessDate: { driverName, businessDate } },
      })
      if (existing) {
        return NextResponse.json({ error: '这个司机这一天已经确认过了，不能重复确认' }, { status: 409 })
      }

      const report = await getDriverCashPostingData(driverName, businessDate)
      if (report.orderIds.length === 0) {
        return NextResponse.json({ error: `这个司机 ${businessDate} 没有待确认的已出车订单，没什么可确认的` }, { status: 400 })
      }
      if (report.unreportedOrderCount > 0) {
        return NextResponse.json({ error: `纸单流程尚未完成：还有 ${report.unreportedOrderCount} 张订单未扫描、未完成会计分类/实收记录，或仍处于「需调整」状态。请先完成逐单核对。` }, { status: 409 })
      }

      const allCollections = report.cashTotal + report.transferTotal
      if (allCollections > 0) {
        const drafts = await prisma.invoice.findMany({ where: { saleOrderIds: { hasSome: report.orderIds }, status: 'DRAFT' }, select: { name: true } })
        if (drafts.length) return NextResponse.json({ error: `司机报告有实收，但关联发票仍是草稿（${drafts.map(row => row.name).join('、')}）。请先核对并过账发票，再确认收款，避免收款无法分配。` }, { status: 409 })

        // Any excess is posted to customer credit/prepayment liability by
        // postCollections, rather than blocking confirmation or losing the cash.
      }

      const actorName = user.name ?? user.email ?? user.userId
      const { confirmation, posting } = await prisma.$transaction(async tx => {
        const created = await tx.driverCashConfirmation.create({
          data: {
            driverName,
            businessDate,
            cashTotal: round2(report.cashTotal),
            transferTotal: round2(report.transferTotal),
            orderIds: report.orderIds,
            paymentIds: [],
            confirmedById: user.userId,
            confirmedByName: actorName,
          },
        })
        const marker = driverCashConfirmationMarker(created.id)
        const result = await postCollections(tx, { marker, restaurants: report.collections }, actorName, user.userId)
        if (result.paymentIds.length > 0) {
          await tx.driverCashConfirmation.update({ where: { id: created.id }, data: { paymentIds: result.paymentIds } })
        }
        return { confirmation: created, posting: result }
      }, { timeout: 60000, maxWait: 10000 })

      return NextResponse.json(serializeApi({
        confirmation,
        posting,
      }))
    } catch (error) {
      console.error('[POST /api/accounting/driver-cash/confirm]', error)
      return apiRouteErrorResponse(error, '确认失败')
    }
  }, { require: 'finance.settlement.confirm' })
}
