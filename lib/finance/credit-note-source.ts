import type { Prisma } from '@/lib/generated/prisma/client'

type InvoiceReader = Pick<Prisma.TransactionClient, 'invoice'>

export interface CreditNoteSourceLine {
  sourceOrderId?: string | null
  sourceOrderLineId?: string | null
  orderLineId?: string | null
  sourceReturnId?: string | null
  productId: string
}

export const UNINVOICED_RETURN_CREDIT_ERROR =
  '原订单商品尚无已过账发票，不能生成或确认 Credit Note。若为当日退货，请完成退货审核并按最终实送数量开票；只有已过账发票中的退货才可生成关联原发票的 Credit Note。'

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
  if (!invoices.length) {
    throw Object.assign(new Error(UNINVOICED_RETURN_CREDIT_ERROR), { status: 409 })
  }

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
