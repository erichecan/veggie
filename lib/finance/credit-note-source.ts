import type { Prisma } from '@/lib/generated/prisma/client'

type InvoiceReader = Pick<Prisma.TransactionClient, 'invoice'>

export interface CreditNoteSourceLine {
  sourceOrderId?: string | null
  sourceOrderLineId?: string | null
  orderLineId?: string | null
  sourceReturnId?: string | null
  productId: string
}

/** Legacy batch-return flow intentionally accepts only returns from posted invoices. */
export const UNINVOICED_RETURN_CREDIT_ERROR =
  '此历史退货批量开具贷记单的流程要求原订单商品已有已过账发票；当日未开票退货请通过退货审核流程处理。'
export const UNLINKED_ORDER_CREDIT_ERROR =
  '有订单来源的贷记单尚未关联已过账发票，也未登记为客户信用额；请核对来源或重新走贷记申请流程。'

export function hasCreditNoteOrderSource(lines: CreditNoteSourceLine[]): boolean {
  return lines.some(line => line.sourceOrderId || line.sourceReturnId)
}

/** Resolve one posted invoice containing every source order line in a credit note. */
export async function resolveCreditNoteSourceInvoice(
  tx: InvoiceReader,
  customerId: string,
  lines: CreditNoteSourceLine[],
) {
  const hasSource = lines.some(line => line.sourceOrderId || line.sourceReturnId)
  if (!hasSource) return null
  if (!lines.length || lines.some(line => !line.sourceOrderId)) {
    throw Object.assign(new Error('有订单或退货来源的 Credit Note 必须为每一行指定原订单，不能生成无来源贷记单'), { status: 409 })
  }

  const orderIds = [...new Set(lines.map(line => line.sourceOrderId!))]
  const invoices = await tx.invoice.findMany({
    where: { customerId, saleOrderIds: { hasSome: orderIds }, status: { in: ['POSTED', 'PAID'] } },
    select: { id: true, saleOrderIds: true, lines: true },
  })
  // No posted invoice means this is an order-backed customer credit, not an
  // invoice correction. Callers persist that distinction on the CreditNote so
  // confirmation will not attach it to an invoice posted at a later date.
  if (!invoices.length) return null

  const matching = invoices.filter(invoice => orderIds.every(orderId => invoice.saleOrderIds.includes(orderId))
    && lines.every(line => {
      const invoiceLines = Array.isArray(invoice.lines) ? invoice.lines as Array<Record<string, unknown>> : []
      const sourceLineId = line.sourceOrderLineId ?? line.orderLineId
      return invoiceLines.some(invoiceLine => sourceLineId
        ? String(invoiceLine.orderLineId ?? '') === sourceLineId
        : String(invoiceLine.productId ?? '') === line.productId)
    }))
  if (matching.length !== 1) {
    throw Object.assign(new Error('来源订单商品无法唯一匹配一张已过账发票；请先核对订单和发票明细，不能生成或确认 Credit Note'), { status: 409 })
  }
  return matching[0]
}
