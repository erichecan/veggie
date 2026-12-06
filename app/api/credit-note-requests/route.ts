
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { lockReturnOrders } from '@/lib/return-invoice-guard'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { isRowVisible, salesRowScope } from '@/lib/row-scope'
import { serializeApi } from '@/lib/api-serializer'
import { nextSequenceName } from '@/lib/sequence-number'
import { round2, toNum } from '@/lib/decimal-helpers'
import { writeLog } from '@/lib/action-log'

type RequestLineInput = { orderLineId: string; creditAmountIncTax?: number; reason?: string }

export async function GET(req: Request) {
  return withAuth(req, async () => {
    try {
      const rows = await prisma.creditNoteRequest.findMany({
        orderBy: { createdAt: 'desc' }, take: 500,
      })
      const returnIds = rows.map(row => row.sourceReturnId?.startsWith('ORDER_RETURN:') ? row.sourceReturnId.slice('ORDER_RETURN:'.length) : '').filter(Boolean)
      const evidence = returnIds.length ? await prisma.orderReturn.findMany({ where: { id: { in: returnIds } }, select: { id: true, quantity: true, approvedQuantity: true, warehouseAcceptedQuantity: true, warehouseNote: true, salesNote: true, disposition: true, photo: true, returnKind: true, sourceTrip: { select: { driverName: true, vehiclePlate: true } } } }) : []
      const sourceOrderIds = [...new Set(rows.filter(row => row.sourceReturnId?.startsWith('ORDER_RETURN:')).map(row => row.sourceOrderId))]
      const posted = sourceOrderIds.length ? await prisma.invoice.findMany({
        where: { saleOrderIds: { hasSome: sourceOrderIds }, status: { in: ['POSTED', 'PAID'] } },
        select: { saleOrderIds: true },
      }) : []
      const postedOrderIds = new Set(posted.flatMap(invoice => invoice.saleOrderIds))
      const evidenceById = new Map(evidence.map(row => [row.id, row]))
      return NextResponse.json(serializeApi(rows.map(row => ({ ...row, redReturn: Boolean(row.sourceReturnId?.startsWith('ORDER_RETURN:') && postedOrderIds.has(row.sourceOrderId)), returnEvidence: row.sourceReturnId ? evidenceById.get(row.sourceReturnId.slice('ORDER_RETURN:'.length)) ?? null : null }))))
    } catch (error) {
      console.error('[GET /api/credit-note-requests]', error)
      return apiRouteErrorResponse(error, '获取贷记申请失败')
    }
  }, { require: 'finance.credit_note.read' })
}

// Avoid coupling creation of a Sales request to the accounting CN permission.
export async function POST(req: Request) {
  return withAuth(req, async user => {
    try {
      const body = await req.json() as { orderId?: string; reason?: string; lines?: RequestLineInput[] }
      const orderId = String(body.orderId ?? '')
      const reason = String(body.reason ?? '').trim()
      if (!orderId || !reason || !Array.isArray(body.lines) || !body.lines.length) {
        return NextResponse.json({ error: '请选择订单、填写申请原因并至少添加一项商品' }, { status: 400 })
      }
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: {
          lines: { orderBy: { sequence: 'asc' } },
          salesUser: { select: { id: true, managerId: true } },
        },
      })
      if (!order) return NextResponse.json({ error: '销售订单不存在' }, { status: 404 })
      if (!isRowVisible(order, salesRowScope(user), row => (row as { createdById?: string | null }).createdById === user.userId)) {
        return NextResponse.json({ error: '销售订单不存在' }, { status: 404 })
      }
      if (!order.restaurantId || !order.restaurantName) return NextResponse.json({ error: '订单缺少客户信息，无法提交贷记申请' }, { status: 409 })
      if (!['COMPLETED', 'LOCKED'].includes(String(order.status))) {
        return NextResponse.json({ error: '只能为已完成配送的订单申请价格贷记；商品数量和库存不会因此改变' }, { status: 409 })
      }
      const now = new Date()
      const prefix = `CNR-${now.toISOString().slice(0, 10).replace(/-/g, '')}-`
      const created = await prisma.$transaction(async tx => {
        await lockReturnOrders(tx, [order.id])
        const currentOrder = await tx.order.findUnique({ where: { id: order.id }, include: { lines: { orderBy: { sequence: 'asc' } } } })
        if (!currentOrder || !['COMPLETED', 'LOCKED'].includes(String(currentOrder.status))) {
          throw Object.assign(new Error('订单配送状态已变化，请刷新后重试'), { status: 409 })
        }
        const postedInvoices = await tx.invoice.findMany({
          where: { saleOrderIds: { has: order.id }, customerId: order.restaurantId, status: { in: ['POSTED', 'PAID'] } },
          orderBy: { createdAt: 'desc' }, select: { id: true, lines: true },
        })
        const requestedLineIds = new Set(body.lines!.map(line => line.orderLineId))
        if (requestedLineIds.size !== body.lines!.length) throw Object.assign(new Error('同一商品请合并为一行申请'), { status: 400 })
        const matchingInvoices = postedInvoices.filter(invoice => {
          const invoiceLines = Array.isArray(invoice.lines) ? invoice.lines as Array<Record<string, unknown>> : []
          const invoicedLineIds = new Set(invoiceLines.map(line => String(line.orderLineId ?? '')).filter(Boolean))
          return [...requestedLineIds].every(lineId => invoicedLineIds.has(lineId))
        })
        if (postedInvoices.length > 0 && matchingInvoices.length !== 1) {
          throw Object.assign(new Error('该订单已有已过账发票，但申请商品无法唯一匹配原发票，请先核对发票明细'), { status: 409 })
        }
        const postedInvoice = matchingInvoices[0]
        const invoiceLines = Array.isArray(postedInvoice?.lines) ? postedInvoice.lines as Array<Record<string, unknown>> : []
        const priorRequests = await tx.creditNoteRequest.findMany({
          where: { sourceOrderId: order.id, status: 'PENDING' }, select: { lines: true },
        })
        const priorCreditNotes = await tx.creditNote.findMany({
          where: { status: { in: ['DRAFT', 'CONFIRMED', 'SETTLED'] }, lines: { some: { sourceOrderId: order.id } } },
          select: { lines: { select: { sourceOrderLineId: true, subtotalIncTax: true } } },
        })
        const lines = body.lines!.map((input, index) => {
          const source = currentOrder.lines.find(line => line.id === input.orderLineId)
          const invoiceMatches = invoiceLines.filter(row => String(row.orderLineId ?? '') === input.orderLineId)
          if (!source || toNum(source.deliveredQty) <= 0) throw Object.assign(new Error(`第 ${index + 1} 行商品没有有效实送数量`), { status: 400 })
          if (postedInvoice && invoiceMatches.length !== 1) throw Object.assign(new Error(`第 ${index + 1} 行商品无法唯一匹配发票明细`), { status: 409 })
          const invoiceLine = invoiceMatches[0]
          const quantity = invoiceLine ? toNum(invoiceLine.qty ?? invoiceLine.quantity) : toNum(source.deliveredQty)
          const originalUnitPrice = invoiceLine ? toNum(invoiceLine.unitPrice) : toNum(source.unitPrice)
          const rawTaxRate = invoiceLine ? toNum(invoiceLine.taxRate) : toNum(source.taxRate)
          const taxRate = rawTaxRate > 1 ? rawTaxRate / 100 : rawTaxRate
          const creditAmountIncTax = round2(toNum(input.creditAmountIncTax))
          if (!(quantity > 0) || !Number.isFinite(quantity) || !Number.isFinite(creditAmountIncTax) || creditAmountIncTax <= 0
            || Math.abs(toNum(input.creditAmountIncTax) * 100 - Math.round(toNum(input.creditAmountIncTax) * 100)) > 0.00001) {
            throw Object.assign(new Error(`第 ${index + 1} 行请输入有效金额（大于零，最多两位小数）`), { status: 400 })
          }
          const maximumLineCredit = round2(quantity * originalUnitPrice * (1 + taxRate))
          const priorPendingAmount = priorRequests.reduce((sum, request) => {
            const rows = Array.isArray(request.lines) ? request.lines as Array<Record<string, unknown>> : []
            return sum + rows.reduce((lineSum, row) => lineSum + (String(row.orderLineId ?? '') === input.orderLineId ? toNum(row.subtotalIncTax) : 0), 0)
          }, 0)
          const priorCreditNoteAmount = priorCreditNotes.reduce((sum, note) => sum + note.lines.reduce((lineSum, row) => lineSum + (row.sourceOrderLineId === input.orderLineId ? toNum(row.subtotalIncTax) : 0), 0), 0)
          const remainingCredit = round2(maximumLineCredit - priorPendingAmount - priorCreditNoteAmount)
          if (creditAmountIncTax > remainingCredit + 0.005) {
            throw Object.assign(new Error(`第 ${index + 1} 行最多还能贷记 €${Math.max(0, remainingCredit).toFixed(2)}（原商品金额减去已申请/已贷记金额）`), { status: 400 })
          }
          const subtotalExTax = round2(creditAmountIncTax / (1 + taxRate))
          const taxAmount = round2(creditAmountIncTax - subtotalExTax)
          const subtotalIncTax = round2(subtotalExTax + taxAmount)
          return {
            amountSemantics: 'LINE_CREDIT_INCL_TAX',
            orderLineId: source.id, productId: source.productId, productName: source.productName,
            quantity, unitPrice: originalUnitPrice, taxRate,
            creditAmountIncTax: subtotalIncTax, creditAmountExTax: subtotalExTax,
            adjustedUnitPriceExTax: round2(Math.max(0, originalUnitPrice - subtotalExTax / quantity)),
            subtotalExTax, taxAmount, subtotalIncTax,
            reason: String(input.reason ?? '').trim() || reason,
          }
        })
        const total = round2(lines.reduce((sum, line) => sum + line.subtotalIncTax, 0))
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`
        const name = await nextSequenceName(tx, 'CreditNoteRequest', prefix, 4)
        return tx.creditNoteRequest.create({
          data: {
            name, customerId: order.restaurantId, customerName: order.restaurantName,
            sourceOrderId: order.id, sourceOrderCode: order.code ?? order.id, requestDate: now, reason, lines: lines as never,
            sourceInvoiceId: postedInvoice?.id ?? null,
            totalIncTax: round2(total), status: 'PENDING',
            requestedById: user.userId, requestedByName: user.name,
          },
        })
      })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name, action: 'CREATE', resource: 'credit-note-request', resourceId: created.id, detail: `提交贷记申请 ${created.name} — ${order.restaurantName} — ${order.code}` })
      return NextResponse.json(serializeApi(created), { status: 201 })
    } catch (error) {
      const status = Number((error as { status?: number })?.status) || 500
      if (status === 500) console.error('[POST /api/credit-note-requests]', error)
      return NextResponse.json({ error: error instanceof Error ? error.message : '提交贷记申请失败' }, { status })
    }
  }, { require: 'sales.order.update' })
}

