
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth, userHasPermission } from '@/lib/auth'
import { markUnreportedReceiptIssues } from '@/lib/receipt-manifest'
import { serializeApi } from '@/lib/api-serializer'
import { businessDayRange, toDayKey } from '@/lib/analytics/metrics'
import { assertReturnReviewComplete, lockReturnOrders, returnError } from '@/lib/return-invoice-guard'

const permissions = ['finance.write_off.confirm', 'dispatch.goods_return.review'] as const

export async function GET(req: Request) {
  return withAuth(req, async () => {
    const date = new URL(req.url).searchParams.get('date') || toDayKey(new Date())
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: '日期无效' }, { status: 400 })
    // Paper returns follow the order's delivery date. A trip can be dispatched
    // on a different day (or have old orders assigned later), so filtering the
    // manifest's departure businessDate hides the slips finance is looking for.
    const { start, end } = businessDayRange(new Date(`${date}T12:00:00Z`))
    const deliveryOrderIds = (await prisma.order.findMany({
      where: { deliveryDate: { gte: start, lt: end } }, select: { id: true },
    })).map(order => order.id)
    const [manifests, claims, reviews, exceptions, legacyIssues] = await Promise.all([
      deliveryOrderIds.length ? prisma.receiptManifest.findMany({
        where: { entries: { some: { orderId: { in: deliveryOrderIds } } } },
        include: {
          entries: { where: { orderId: { in: deliveryOrderIds } }, orderBy: { orderCode: 'asc' } },
          _count: { select: { entries: true } },
        }, orderBy: { departedAt: 'asc' },
      }) : Promise.resolve([]),
      prisma.returnIntake.findMany({ where: { status: { in: ['OPEN', 'CUSTOMER_IDENTIFIED'] } }, select: { id: true, customerName: true, productName: true, createdAt: true, vehiclePlate: true, candidateOrderIds: true }, orderBy: { createdAt: 'asc' } }),
      prisma.orderReturn.findMany({ where: { status: { in: ['PENDING_REVIEW', 'WAREHOUSE_PENDING'] } }, select: { id: true, orderId: true, productName: true, createdAt: true, status: true }, orderBy: { createdAt: 'asc' } }),
      prisma.receiptManifest.findMany({ where: { OR: [
        { businessDate: { lt: toDayKey(new Date()) }, handedOverAt: null },
        { businessDate: { lt: toDayKey(new Date()) }, scanClosedAt: null, entries: { some: { scannedAt: null } } }, { scanClosedAt: { not: null }, entries: { some: { scannedAt: null } } },
        { entries: { some: { paperIssue: { not: null }, paperReviewedAt: null } } },
      ] }, select: { tripId: true, businessDate: true, driverName: true, handedOverAt: true, departedAt: true, scanClosedAt: true,
        entries: { where: { OR: [{ scannedAt: null }, { paperIssue: { not: null }, paperReviewedAt: null }] }, select: { orderId: true, orderCode: true, scannedAt: true, paperIssue: true, paperReviewedAt: true } },
      }, orderBy: { businessDate: 'asc' } }),
      prisma.order.findMany({ where: { returnStatus: 'ISSUE' }, select: { id: true, code: true, restaurantName: true, returnIssueNote: true, returnIssueAt: true, createdAt: true }, orderBy: { returnIssueAt: 'asc' } }),
    ])
    const orderIds = [...new Set(manifests.flatMap(manifest => manifest.entries.map(entry => entry.orderId)))]
    const [orders, returns, invoices, warehouseDiscoveries] = await Promise.all([
      prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, returnStatus: true, paymentTerm: true, restaurantId: true } }),
      prisma.orderReturn.findMany({ where: { orderId: { in: orderIds } }, select: { id: true, orderId: true, status: true, sourceTripId: true, registeredById: true } }),
      prisma.invoice.findMany({ where: { saleOrderIds: { hasSome: orderIds }, status: { in: ['DRAFT', 'POSTED', 'PAID'] } }, select: { id: true, name: true, status: true, saleOrderIds: true }, orderBy: { createdAt: 'asc' } }),
      prisma.returnIntake.groupBy({ by: ['sourceTripId'], where: { sourceType: 'WAREHOUSE', sourceTripId: { in: manifests.map(manifest => manifest.tripId) }, status: { not: 'REJECTED' } }, _count: { _all: true } }),
    ])
    const customers = await prisma.customer.findMany({ where: { id: { in: [...new Set(orders.map(order => order.restaurantId))] } }, select: { id: true, paymentTerm: true } })
    const unclaimedDetections = new Map(warehouseDiscoveries.map(row => [row.sourceTripId, row._count._all]))
    const byOrder = new Map(orders.map(order => [order.id, order.returnStatus]))
    const orderById = new Map(orders.map(order => [order.id, order]))
    const termByCustomer = new Map(customers.map(customer => [customer.id, customer.paymentTerm]))
    const invoiceByOrder = new Map<string, typeof invoices[number]>()
    for (const invoice of invoices) for (const orderId of invoice.saleOrderIds) if (!invoiceByOrder.has(orderId) || invoice.status !== 'DRAFT') invoiceByOrder.set(orderId, invoice)
    const hasReturn = new Set(returns.map(ret => ret.orderId))
    const pending = new Set(reviews.map(ret => ret.orderId))
    const unresolvedPhotos = new Set(claims.flatMap(claim => claim.candidateOrderIds))
    return NextResponse.json(serializeApi({ date, claims, reviews, exceptions, legacyIssues, manifests: manifests.map(manifest => ({
      ...manifest, businessDate: date, canCloseScan: manifest.entries.length === manifest._count.entries,
      unmatchedDiscoveries: unclaimedDetections.get(manifest.tripId) ?? 0, entries: manifest.entries.map(entry => {
        const paperPending = Boolean(entry.paperIssue && !entry.paperReviewedAt)
        const problem = hasReturn.has(entry.orderId) || unresolvedPhotos.has(entry.orderId) || Boolean(entry.paperIssue) || byOrder.get(entry.orderId) === 'ISSUE'
        const held = pending.has(entry.orderId) || unresolvedPhotos.has(entry.orderId) || paperPending || byOrder.get(entry.orderId) === 'ISSUE'
        const order = orderById.get(entry.orderId)
        const invoice = invoiceByOrder.get(entry.orderId)
        return { ...entry, invoice: invoice ? { id: invoice.id, name: invoice.name, status: invoice.status } : null,
          paymentTerm: order?.paymentTerm ?? termByCustomer.get(order?.restaurantId ?? ''), held, reconciled: byOrder.get(entry.orderId) === 'RETURNED',
          lane: !entry.scannedAt ? (manifest.scanClosedAt ? 'missing' : 'expected') : problem ? invoice?.status === 'POSTED' || invoice?.status === 'PAID' ? 'red' : 'yellow' : 'green',
          unreported: entry.unreportedDetectedAt != null,
        }
      }),
    })) }))
  }, { require: ['finance.write_off.confirm', 'dispatch.goods_return.review'] })
}

export async function POST(req: Request) {
  return withAuth(req, async user => {
    try {
      const body = await req.json()
      const sales = ['review_paper', 'review_legacy'].includes(body.action)
      if (!userHasPermission(user, sales ? permissions[1] : permissions[0])) returnError('权限不足', 403)
      if (body.action === 'record_collection') {
        const tripId = typeof body.tripId === 'string' ? body.tripId : ''
        const orderId = typeof body.orderId === 'string' ? body.orderId : ''
        if (!tripId || !orderId) returnError('请选择有效订单', 400)
        if (body.collectedAmount == null || (typeof body.collectedAmount === 'string' && !body.collectedAmount.trim())) returnError('请录入逐单实收金额；未付款单录入 0', 400)
        const collectedAmount = Number(body.collectedAmount)
        const collectionMethod = String(body.collectionMethod ?? '')
        if (!Number.isFinite(collectedAmount) || collectedAmount < 0 || collectedAmount >= 1e12) returnError('实收金额无效', 400)
        if (!['cash', 'transfer', 'cheque', 'pos_card', 'none'].includes(collectionMethod) || (collectedAmount > 0 && collectionMethod === 'none')) returnError('有实收金额时请选择现金、支票、刷卡或转账', 400)
        const manifestInfo = await prisma.receiptManifest.findUnique({ where: { tripId }, select: { businessDate: true, driverName: true } })
        if (!manifestInfo) returnError('司机交接清单不存在', 404)
        if (manifestInfo.driverName && await prisma.driverCashConfirmation.findUnique({
          where: { driverName_businessDate: { driverName: manifestInfo.driverName, businessDate: manifestInfo.businessDate } },
          select: { id: true },
        })) returnError('该司机此配送日已确认入账，纸单金额和分类已锁定', 409)
        const updated = await prisma.receiptManifestEntry.updateMany({
          where: { tripId, orderId, scannedAt: { not: null } },
          data: {
            collectedAmount,
            collectionMethod,
            accountingClass: null,
            classifiedAt: null,
            classifiedBy: null,
          },
        })
        if (!updated.count) returnError('此订单尚未扫描纸质回单，请先完成第一步扫码', 409)
        return NextResponse.json({ completed: true })
      }
      if (body.action === 'classify_collection') {
        const tripId = typeof body.tripId === 'string' ? body.tripId : ''
        const orderId = typeof body.orderId === 'string' ? body.orderId : ''
        const accountingClass = String(body.accountingClass ?? '')
        if (!tripId || !orderId || !['NEEDS_ADJUSTMENT', 'PAID', 'UNPAID'].includes(accountingClass)) returnError('请选择有效单据分类', 400)
        const entry = await prisma.receiptManifestEntry.findUnique({ where: { tripId_orderId: { tripId, orderId } }, select: { scannedAt: true, collectedAmount: true, collectionMethod: true } })
        if (!entry?.scannedAt) returnError('此订单尚未扫描纸质回单，请先完成第一步扫码', 409)
        if (entry.collectedAmount == null || !entry.collectionMethod) returnError('请先在第一步登记此订单的实收金额和收款方式', 409)
        if (accountingClass === 'UNPAID' && (Number(entry.collectedAmount) !== 0 || entry.collectionMethod !== 'none')) returnError('未付款单应在第一步登记实收 0、收款方式「无」', 409)
        if (accountingClass === 'PAID' && (Number(entry.collectedAmount) <= 0 || entry.collectionMethod === 'none')) returnError('已付款单必须登记大于 0 的实际收款及收款方式', 409)
        const manifestInfo = await prisma.receiptManifest.findUnique({ where: { tripId }, select: { businessDate: true, driverName: true } })
        if (!manifestInfo) returnError('司机交接清单不存在', 404)
        if (manifestInfo.driverName && await prisma.driverCashConfirmation.findUnique({
          where: { driverName_businessDate: { driverName: manifestInfo.driverName, businessDate: manifestInfo.businessDate } },
          select: { id: true },
        })) returnError('该司机此配送日已确认入账，纸单分类已锁定', 409)
        await prisma.receiptManifestEntry.update({ where: { tripId_orderId: { tripId, orderId } }, data: {
          accountingClass, classifiedAt: new Date(), classifiedBy: user.name ?? user.email,
        } })
        return NextResponse.json({ completed: true })
      }
      // The main write-off scanner must persist the same scan fact checked by
      // assertReceiptIssuesResolved; its former selection marker was client-only.
      if (body.action === 'scan_order') {
        const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : ''
        if (!orderId) returnError('请选择有效订单', 400)
        const result = await prisma.$transaction(async tx => {
          // Match the write-off transaction's lock order so a scan cannot race
          // with confirmation and get rejected using an older scan state.
          await lockReturnOrders(tx, [orderId])
          const order = await tx.order.findUnique({ where: { id: orderId }, select: { id: true } })
          if (!order) returnError('订单不存在或已变更，请刷新后重试', 404)
          const entries = await tx.receiptManifestEntry.findMany({
            where: { orderId }, select: { tripId: true, scannedAt: true },
          })
          if (!entries.length) return { scanned: false, manifestFound: false, updated: 0 }
          const updated = await tx.receiptManifestEntry.updateMany({
            where: { orderId, scannedAt: null }, data: { scannedAt: new Date() },
          })
          return { scanned: true, manifestFound: true, updated: updated.count }
        })
        return NextResponse.json(result)
      }
      if (body.action === 'review_legacy') {
        const orderId = typeof body.orderId === 'string' ? body.orderId : ''
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : ''
        if (!orderId || !note) returnError('请选择问题单并填写销售核对结果', 400)
        await prisma.$transaction(async tx => {
          await lockReturnOrders(tx, [orderId])
          await assertReturnReviewComplete(tx, [orderId])
          const updated = await tx.order.updateMany({ where: { id: orderId, returnStatus: 'ISSUE' }, data: { returnStatus: 'PENDING', returnIssueNote: null, returnIssueAt: null } })
          if (!updated.count) returnError('该订单已处理或无需销售核对')
          await tx.orderAuditLog.create({ data: { orderId, userId: user.userId, action: 'updated', changedFields: { detail: '签收单问题经销售核对', note } } })
        })
        return NextResponse.json({ completed: true })
      }
      const tripId = typeof body.tripId === 'string' ? body.tripId : ''
      if (!tripId) returnError('请选择司机行程', 400)

      const selectedDate = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null
      if (body.date != null && !selectedDate) returnError('日期无效', 400)
      const manifest = await prisma.receiptManifest.findUnique({ where: { tripId }, select: { entries: { select: { orderId: true, orderCode: true } } } })
      if (!manifest) returnError('应回清单不存在', 404)

      if (body.action === 'handover') {
        const received = body.actualReceived, pieces = body.returnPieces
        if (body.paperDelivered !== true || body.goodsDelivered !== true || typeof received !== 'number' || !Number.isFinite(received) || received < 0 || received >= 1e12 || !Number.isInteger(pieces) || pieces < 0 || pieces >= 1e11) {
          returnError('请确认已交签收单和退货实物，并填写实交款、退货件数（没有填 0）', 400)
        }
        const updated = await prisma.receiptManifest.updateMany({ where: { tripId, handedOverAt: null }, data: {
          handedOverAt: new Date(), handedOverBy: user.name ?? user.email, actualReceived: received, returnPieces: pieces,
        } })
        return NextResponse.json({ completed: Boolean(updated.count) })
      }
      if (sales) {
        const orderId = String(body.orderId ?? '')
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : ''
        if (!note) returnError('请填写销售核对结果', 400)
        await prisma.$transaction(async tx => {
          await lockReturnOrders(tx, [orderId])
          const updated = await tx.receiptManifestEntry.updateMany({ where: { tripId, orderId, paperIssue: { not: null }, paperReviewedAt: null }, data: {
            paperReviewedAt: new Date(), paperReviewedBy: user.name ?? user.email, paperReviewNote: note,
          } })
          if (!updated.count) returnError('该签收单已处理或无需销售核对')
        })
        return NextResponse.json({ completed: true })
      }

      if (body.action === 'manual_receipt') {
        const orderId = String(body.orderId ?? '')
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : ''
        if (!orderId || !note) returnError('请选择缺单并填写人工确认依据', 400)
        await prisma.$transaction(async tx => {
          await lockReturnOrders(tx, [orderId])
          const updated = await tx.receiptManifestEntry.updateMany({
            where: { tripId, orderId, scannedAt: null, manifest: { scanClosedAt: { not: null } } },
            data: { scannedAt: new Date() },
          })
          if (!updated.count) returnError('该单不是待确认的缺单')
          await tx.orderAuditLog.create({ data: { orderId, userId: user.userId, action: 'updated', changedFields: { detail: '人工确认缺失签收单', note, tripId } } })
        })
        return NextResponse.json({ completed: true })
      }

      if (body.action !== 'scan' || !Array.isArray(body.scans) || body.scans.length > 1000) returnError('请选择有效扫码批次', 400)
      let entriesForDate = manifest.entries
      if (selectedDate) {
        const { start, end } = businessDayRange(new Date(`${selectedDate}T12:00:00Z`))
        const ordersForDate = await prisma.order.findMany({ where: { id: { in: manifest.entries.map(entry => entry.orderId) }, deliveryDate: { gte: start, lt: end } }, select: { id: true } })
        const idsForDate = new Set(ordersForDate.map(order => order.id))
        entriesForDate = manifest.entries.filter(entry => idsForDate.has(entry.orderId))
        if (!entriesForDate.length) returnError('此行程没有所选配送日期的应回单，请重新选择日期', 409)
        if (body.close === true && entriesForDate.length !== manifest.entries.length) {
          returnError('此行程包含其他配送日期的订单，不能按单日关闭扫码；请先核对行程订单日期', 409)
        }
      }
      const byCode = new Map(entriesForDate.filter(entry => entry.orderCode).map(entry => [entry.orderCode!.toUpperCase(), entry.orderId]))
      const scanned = new Map<string, string | null>()
      const unknown = new Set<string>()
      for (const item of body.scans) {
        if (typeof item?.code !== 'string' || !item.code.trim()) returnError('扫码单号不能为空', 400)
        const code = item.code.trim().toUpperCase()
        const id = byCode.get(code)
        if (!id) { unknown.add(code); continue }
        const note = typeof item.paperIssue === 'string' ? item.paperIssue.trim().slice(0, 500) : ''
        scanned.set(id, note || scanned.get(id) || null)
      }
      if (unknown.size) return NextResponse.json({ error: `以下单号不在此行程应回清单：${[...unknown].join('、')}` }, { status: 400 })
      const now = new Date()
      await prisma.$transaction(async tx => {
        await lockReturnOrders(tx, [...scanned.keys()])
        await tx.$queryRaw`SELECT "tripId" FROM "ReceiptManifest" WHERE "tripId" = ${tripId} FOR UPDATE`
        if (scanned.size) {
          const payload = JSON.stringify([...scanned].map(([orderId, issue]) => ({ orderId, issue })))
          await tx.$executeRaw`
            UPDATE "ReceiptManifestEntry" AS entry
            SET "scannedAt" = COALESCE(entry."scannedAt", ${now}),
                "paperIssue" = COALESCE(incoming.issue, entry."paperIssue"),
                "paperReviewedAt" = CASE WHEN incoming.issue IS NOT NULL AND incoming.issue IS DISTINCT FROM entry."paperIssue" THEN NULL ELSE entry."paperReviewedAt" END,
                "paperReviewedBy" = CASE WHEN incoming.issue IS NOT NULL AND incoming.issue IS DISTINCT FROM entry."paperIssue" THEN NULL ELSE entry."paperReviewedBy" END,
                "paperReviewNote" = CASE WHEN incoming.issue IS NOT NULL AND incoming.issue IS DISTINCT FROM entry."paperIssue" THEN NULL ELSE entry."paperReviewNote" END
            FROM jsonb_to_recordset(${payload}::jsonb) AS incoming("orderId" text, issue text)
            WHERE entry."tripId" = ${tripId} AND entry."orderId" = incoming."orderId"
          `
        }
        const problemOrderIds = [...scanned].filter(([, issue]) => issue).map(([orderId]) => orderId)
        await markUnreportedReceiptIssues(tx, problemOrderIds, tripId)
        if (body.close === true) await tx.receiptManifest.updateMany({ where: { tripId, scanClosedAt: null }, data: { scanClosedAt: now } })
      })
      return NextResponse.json({ scanned: scanned.size, closed: body.close === true })
    } catch (error) {
      const err = error as { status?: number; message?: string }
      if (err.status) return NextResponse.json({ error: err.message }, { status: err.status })
      console.error('[receipt-manifests]', error)
      return apiRouteErrorResponse(error, '回单处理失败')
    }
  }, { require: ['finance.write_off.confirm', 'dispatch.goods_return.review'] })
}
