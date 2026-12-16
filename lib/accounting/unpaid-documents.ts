export interface ReceiptEntryForWorklist {
  orderId: string
  scannedAt: Date | string | null
}

export interface LinkedInvoiceForWorklist {
  status: string
  supersededBy?: unknown | null
}

/** The receipt-time "needs adjustment" bucket can still contain unpaid orders. */
export function isUnpaidPaperEntry(accountingClass: string | null, collectedAmount: number | null): boolean {
  const noCollection = collectedAmount != null && Number.isFinite(collectedAmount) && collectedAmount <= 0.005
  return noCollection && ['UNPAID', 'NEEDS_ADJUSTMENT'].includes(String(accountingClass))
}

/** One order can occur in old/rebuilt manifests; keep one source slip in the queue. */
export function uniqueScannedUnpaidEntries<T extends ReceiptEntryForWorklist>(entries: readonly T[]): T[] {
  const firstByOrder = new Map<string, T>()
  for (const entry of entries) {
    if (!entry.scannedAt || firstByOrder.has(entry.orderId)) continue
    firstByOrder.set(entry.orderId, entry)
  }
  return [...firstByOrder.values()]
}

/** Draft/posted/paid invoices all mean an invoice exists; cancelled and replaced ones do not. */
export function hasActiveLinkedInvoice(invoices: readonly LinkedInvoiceForWorklist[]): boolean {
  return invoices.some(invoice => !invoice.supersededBy && ['DRAFT', 'POSTED', 'PAID'].includes(invoice.status))
}

/** Use the current invoice balance, never the original paper classification, for live AR. */
export function isOutstandingInvoice(status: string, amountDue: number, superseded = false): boolean {
  return !superseded && ['POSTED', 'PAID'].includes(status) && Number.isFinite(amountDue) && amountDue > 0.005
}

export function receiptWorklistHoldReason(input: {
  returnStatus?: string | null
  pendingReturn?: boolean
  unresolvedIntake?: boolean
  paperIssue?: string | null
  paperReviewedAt?: Date | string | null
  returnIssueNote?: string | null
}): string | null {
  if (input.paperIssue && !input.paperReviewedAt) return '签收单问题待销售核查'
  if (input.returnStatus === 'ISSUE' || input.pendingReturn || input.unresolvedIntake) {
    return input.returnIssueNote || '退货或收货问题待处理'
  }
  return null
}
