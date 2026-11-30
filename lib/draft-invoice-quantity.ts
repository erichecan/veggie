import type { Prisma } from '@/lib/generated/prisma/client'

/**
 * An unposted invoice must represent the delivered quantity of each exact
 * source order line. Return settlement relies on this identity to reduce the
 * correct draft invoice row safely.
 *
 * `replacementLines` can be an edited invoice's candidate lines, or the lines
 * of a new draft invoice (`invoiceId` omitted).
 */
export async function assertDraftInvoiceQuantitiesMatchOrders(
  tx: Prisma.TransactionClient,
  orderIds: string[],
  replacementLines: unknown,
  invoiceId?: string,
) {
  if (!orderIds.length) return
  const [orders, invoices] = await Promise.all([
    tx.order.findMany({
      where: { id: { in: orderIds } },
      select: { id: true, code: true, lines: { select: { id: true, productId: true, productName: true, deliveredQty: true } } },
    }),
    tx.invoice.findMany({
      where: { saleOrderIds: { hasSome: orderIds }, status: { in: ['DRAFT', 'POSTED', 'PAID'] } },
      select: { id: true, status: true, saleOrderIds: true, lines: true },
    }),
  ])
  const sourceLines = orders.flatMap(order => order.lines.map(line => ({
    ...line, orderId: order.id, orderCode: order.code ?? order.id,
  })))
  const sourceById = new Map(sourceLines.map(line => [line.id, line]))
  const postedOrderIds = new Set(invoices.filter(invoice => invoice.status !== 'DRAFT').flatMap(invoice => invoice.saleOrderIds))
  const qtyByLineId = new Map<string, number>()

  function addLines(rawLines: unknown) {
    if (!Array.isArray(rawLines)) return
    for (const raw of rawLines) {
      if (!raw || typeof raw !== 'object') continue
      const row = raw as Record<string, unknown>
      const lineId = String(row.orderLineId ?? '')
      if (!lineId) continue
      const source = sourceById.get(lineId)
      if (!source) continue
      if (row.productId && String(row.productId) !== source.productId) {
        throw Object.assign(new Error(`发票商品「${String(row.productName ?? '')}」与原订单行商品不一致，请核对明细`), { status: 409 })
      }
      const qty = Number(row.qty ?? row.quantity ?? 0)
      qtyByLineId.set(lineId, (qtyByLineId.get(lineId) ?? 0) + (Number.isFinite(qty) ? qty : 0))
    }
  }

  for (const invoice of invoices) {
    if (invoice.status !== 'DRAFT') continue
    addLines(invoice.id === invoiceId ? replacementLines : invoice.lines)
  }
  if (!invoiceId) addLines(replacementLines)

  for (const source of sourceLines) {
    // Returns against posted invoices produce credit notes; they do not reduce
    // draft invoice quantities. This invariant only applies to unposted orders.
    if (postedOrderIds.has(source.orderId)) continue
    const expected = Number(source.deliveredQty)
    const actual = qtyByLineId.get(source.id) ?? 0
    if (Math.abs(actual - expected) > 0.0005) {
      throw Object.assign(new Error(
        `草稿发票中「${source.productName}」(${source.orderCode})数量为 ${actual}，订单实送数量为 ${expected}。请先将草稿发票数量与订单核对一致，再处理退货。`,
      ), { status: 409 })
    }
  }
}
