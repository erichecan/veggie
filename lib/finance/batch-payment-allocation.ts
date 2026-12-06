import { round2 } from '@/lib/decimal-helpers'

export interface BatchInvoiceDue {
  id: string
  name: string
  invoiceDate: Date
  amountDue: number
}

export interface BatchInvoiceAllocation extends BatchInvoiceDue {
  allocated: number
  remaining: number
}

/** Allocate a single receipt to the oldest selected invoice balances first. */
export function allocateBatchPayment(invoices: BatchInvoiceDue[], receivedAmount: number) {
  if (!Number.isFinite(receivedAmount) || receivedAmount <= 0 || round2(receivedAmount) !== receivedAmount) {
    throw new Error('实收金额必须大于 0，且最多保留两位小数')
  }

  const ordered = [...invoices].sort((a, b) =>
    a.invoiceDate.getTime() - b.invoiceDate.getTime()
    || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    || a.id.localeCompare(b.id),
  )
  const totalDue = round2(ordered.reduce((sum, invoice) => sum + Math.max(0, invoice.amountDue), 0))
  let unapplied = round2(receivedAmount)
  const allocations = ordered.map(invoice => {
    const due = round2(Math.max(0, invoice.amountDue))
    const allocated = round2(Math.min(unapplied, due))
    unapplied = round2(unapplied - allocated)
    return { ...invoice, amountDue: due, allocated, remaining: round2(due - allocated) }
  })
  return { allocations, totalDue, receivedAmount: round2(receivedAmount), prepaymentAmount: round2(unapplied) }
}
