import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { prisma } from '@/lib/db'
import { serializeApi } from '@/lib/api-serializer'
import { withAuth } from '@/lib/auth'
import { hasActiveLinkedInvoice, isOutstandingInvoice, isUnpaidPaperEntry, receiptWorklistHoldReason, uniqueScannedUnpaidEntries } from '@/lib/accounting/unpaid-documents'
import { NextResponse } from 'next/server'

/**
 * Global accounts-receivable worklist.
 * ReceiptManifestEntry.accountingClass is the collection classification at
 * paper return time; current outstanding balances always come from invoices.
 */
export async function GET(req: Request) {
  return withAuth(req, async () => {
    try {
      const candidateEntries = await prisma.receiptManifestEntry.findMany({
        where: { accountingClass: { in: ['UNPAID', 'NEEDS_ADJUSTMENT'] }, scannedAt: { not: null } },
        select: {
          tripId: true, orderId: true, orderCode: true, customerName: true,
          expectedAmount: true, collectedAmount: true, scannedAt: true, accountingClass: true,
          paperIssue: true, paperReviewedAt: true,
          manifest: { select: { driverName: true, businessDate: true, departedAt: true } },
        },
        orderBy: [{ scannedAt: 'asc' }, { tripId: 'asc' }, { orderId: 'asc' }],
      })
      const unpaidEntries = candidateEntries.filter(entry => isUnpaidPaperEntry(entry.accountingClass, entry.collectedAmount == null ? null : Number(entry.collectedAmount)))
      const uniqueUnpaidEntries = uniqueScannedUnpaidEntries(unpaidEntries)
      const unpaidOrderIds = uniqueUnpaidEntries.map(entry => entry.orderId)
      const unpaidOrderIdSet = new Set(unpaidOrderIds)

      const [orders, draftInvoices, openInvoices, pendingReturns, unresolvedIntakes, pendingHandoffs] = await Promise.all([
        unpaidOrderIds.length ? prisma.order.findMany({
          where: { id: { in: unpaidOrderIds } },
          select: { id: true, code: true, restaurantId: true, restaurantName: true, deliveryDate: true, paymentTerm: true, returnStatus: true, returnIssueNote: true },
        }) : Promise.resolve([]),
        unpaidOrderIds.length ? prisma.invoice.findMany({
          where: { saleOrderIds: { hasSome: unpaidOrderIds }, status: 'DRAFT' },
          select: { id: true, name: true, customerId: true, customerName: true, saleOrderIds: true, totalIncTax: true, amountDue: true, invoiceDate: true, paymentTerms: true, dueDate: true, supersededBy: { select: { id: true } } },
          orderBy: [{ invoiceDate: 'asc' }, { id: 'asc' }],
        }) : Promise.resolve([]),
        prisma.invoice.findMany({
          where: { status: { in: ['POSTED', 'PAID'] }, amountDue: { gt: 0.005 } },
          select: { id: true, name: true, customerId: true, customerName: true, saleOrderIds: true, totalIncTax: true, amountPaid: true, amountCredited: true, amountDue: true, invoiceDate: true, paymentTerms: true, dueDate: true, status: true },
          orderBy: [{ invoiceDate: 'asc' }, { id: 'asc' }],
        }),
        unpaidOrderIds.length ? prisma.orderReturn.findMany({
          where: { orderId: { in: unpaidOrderIds }, status: { in: ['PENDING_REVIEW', 'WAREHOUSE_PENDING'] } },
          select: { orderId: true },
        }) : Promise.resolve([]),
        unpaidOrderIds.length ? prisma.returnIntake.findMany({
          where: { status: { in: ['OPEN', 'CUSTOMER_IDENTIFIED'] }, candidateOrderIds: { hasSome: unpaidOrderIds } },
          select: { candidateOrderIds: true },
        }) : Promise.resolve([]),
        prisma.receiptHandoff.findMany({
          where: { status: 'PENDING' },
          select: { id: true, invoiceIds: true, amount: true, paidAt: true, method: true, createdBy: true },
        }),
      ])

      const customers = await prisma.customer.findMany({
        where: { id: { in: [...new Set(orders.map(order => order.restaurantId))] } },
        select: { id: true, paymentTerm: true },
      })
      const termByCustomer = new Map(customers.map(customer => [customer.id, customer.paymentTerm]))
      const orderById = new Map(orders.map(order => [order.id, order]))
      const linkedInvoices = unpaidOrderIds.length ? await prisma.invoice.findMany({
        where: { saleOrderIds: { hasSome: unpaidOrderIds }, status: { in: ['DRAFT', 'POSTED', 'PAID'] } },
        select: { id: true, name: true, saleOrderIds: true, status: true, supersededBy: { select: { id: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }) : []
      const activeInvoiceByOrder = new Map<string, typeof linkedInvoices[number]>()
      for (const invoice of linkedInvoices) {
        if (!hasActiveLinkedInvoice([invoice])) continue
        for (const orderId of invoice.saleOrderIds) {
          if (unpaidOrderIdSet.has(orderId) && !activeInvoiceByOrder.has(orderId)) activeInvoiceByOrder.set(orderId, invoice)
        }
      }
      const pendingReturnIds = new Set(pendingReturns.map(item => item.orderId))
      const intakeCandidates = new Set(unresolvedIntakes.flatMap(item => item.candidateOrderIds))
      const holdReasonByOrder = new Map<string, string>()
      for (const entry of uniqueUnpaidEntries) {
        const order = orderById.get(entry.orderId)
        if (!order) continue
        const reason = receiptWorklistHoldReason({
          returnStatus: order.returnStatus,
          pendingReturn: pendingReturnIds.has(order.id),
          unresolvedIntake: intakeCandidates.has(order.id),
          paperIssue: entry.paperIssue,
          paperReviewedAt: entry.paperReviewedAt,
          returnIssueNote: order.returnIssueNote,
        })
        if (reason) holdReasonByOrder.set(order.id, reason)
      }
      const draftOrderIdsForLookup = [...new Set(draftInvoices.flatMap(invoice => invoice.saleOrderIds))]
      const missingDraftOrderIds = draftOrderIdsForLookup.filter(id => !orderById.has(id))
      const additionalDraftOrders = missingDraftOrderIds.length ? await prisma.order.findMany({
        where: { id: { in: missingDraftOrderIds } },
        select: { id: true, code: true, restaurantId: true, deliveryDate: true, paymentTerm: true },
      }) : []
      const draftOrderById = new Map([...orders, ...additionalDraftOrders].map(order => [order.id, order]))
      const draftInvoiceRows = draftInvoices
        .filter(invoice => !invoice.supersededBy)
        .map(invoice => ({
          ...invoice,
          orderCodes: invoice.saleOrderIds.map(id => draftOrderById.get(id)?.code ?? id.slice(-6).toUpperCase()),
          deliveryDates: invoice.saleOrderIds.map(id => draftOrderById.get(id)?.deliveryDate ?? null),
          paymentTerm: invoice.paymentTerms || invoice.saleOrderIds.map(id => draftOrderById.get(id)?.paymentTerm ?? termByCustomer.get(draftOrderById.get(id)?.restaurantId ?? '')).find(Boolean) || null,
          heldOrderCodes: invoice.saleOrderIds.filter(id => holdReasonByOrder.has(id)).map(id => draftOrderById.get(id)?.code ?? id.slice(-6).toUpperCase()),
          holdReasons: [...new Set(invoice.saleOrderIds.map(id => holdReasonByOrder.get(id)).filter((reason): reason is string => Boolean(reason)))],
          stage: 'DRAFT_INVOICE' as const,
        }))
      const draftOrderIds = new Set(draftInvoiceRows.flatMap(invoice => invoice.saleOrderIds))
      const unbilledOrders = uniqueUnpaidEntries.flatMap(entry => {
        if (activeInvoiceByOrder.has(entry.orderId) || draftOrderIds.has(entry.orderId)) return []
        const order = orderById.get(entry.orderId)
        if (!order) return []
        const holdReason = holdReasonByOrder.get(order.id) ?? null
        return [{
          id: order.id, code: order.code ?? entry.orderCode ?? order.id.slice(-6).toUpperCase(),
          customerId: order.restaurantId, customerName: order.restaurantName,
          deliveryDate: order.deliveryDate, paymentTerm: order.paymentTerm ?? termByCustomer.get(order.restaurantId) ?? null,
          expectedAmount: entry.expectedAmount, collectedAmount: entry.collectedAmount,
          accountingClass: entry.accountingClass,
          driverName: entry.manifest.driverName, tripDate: entry.manifest.businessDate,
          scannedAt: entry.scannedAt, paperIssue: entry.paperIssue,
          held: Boolean(holdReason), holdReason,
          stage: holdReason ? 'HELD' as const : 'UNBILLED' as const,
        }]
      })

      const openOrderIds = [...new Set(openInvoices.flatMap(invoice => invoice.saleOrderIds))]
      const openOrders = openOrderIds.length ? await prisma.order.findMany({
        where: { id: { in: openOrderIds } },
        select: { id: true, code: true, deliveryDate: true, paymentTerm: true, restaurantId: true },
      }) : []
      const openOrderById = new Map(openOrders.map(order => [order.id, order]))
      const pendingHandoffByInvoice = new Map<string, typeof pendingHandoffs[number]>()
      for (const handoff of pendingHandoffs) for (const invoiceId of handoff.invoiceIds) {
        if (!pendingHandoffByInvoice.has(invoiceId)) pendingHandoffByInvoice.set(invoiceId, handoff)
      }
      const outstandingInvoices = openInvoices.filter(invoice => isOutstandingInvoice(invoice.status, Number(invoice.amountDue))).map(invoice => {
        const linkedOrders = invoice.saleOrderIds.map(id => openOrderById.get(id)).filter((order): order is NonNullable<typeof order> => Boolean(order))
        const handoff = pendingHandoffByInvoice.get(invoice.id)
        return {
          ...invoice,
          orderCodes: invoice.saleOrderIds.map(id => openOrderById.get(id)?.code ?? id.slice(-6).toUpperCase()),
          deliveryDates: linkedOrders.map(order => order.deliveryDate).filter(Boolean),
          paymentTerm: invoice.paymentTerms || linkedOrders.find(order => order.paymentTerm)?.paymentTerm || termByCustomer.get(invoice.customerId) || null,
          pendingHandoff: handoff ? { id: handoff.id, amount: handoff.amount, paidAt: handoff.paidAt, method: handoff.method, createdBy: handoff.createdBy } : null,
          stage: handoff ? 'WAITING_ACCOUNTING_A' as const : 'OUTSTANDING' as const,
        }
      })

      return NextResponse.json(serializeApi({
        generatedAt: new Date(),
        summary: {
          unbilled: unbilledOrders.filter(order => !order.held).length,
          held: new Set([
            ...unbilledOrders.filter(order => order.held).map(order => order.id),
            ...draftInvoiceRows.flatMap(invoice => invoice.saleOrderIds.filter(id => holdReasonByOrder.has(id))),
          ]).size,
          drafts: draftInvoiceRows.length,
          outstanding: outstandingInvoices.length,
          waitingAccountingA: outstandingInvoices.filter(invoice => invoice.pendingHandoff).length,
        },
        unbilledOrders,
        draftInvoices: draftInvoiceRows,
        outstandingInvoices,
      }))
    } catch (error) {
      console.error('[GET /api/accounting/unpaid-documents]', error)
      return apiRouteErrorResponse(error, '获取全局未付款单据失败')
    }
  }, { require: ['finance.write_off.confirm', 'finance.payment.read'] })
}
