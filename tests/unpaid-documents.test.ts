import test from 'node:test'
import assert from 'node:assert/strict'
import {
  hasActiveLinkedInvoice,
  isUnpaidPaperEntry,
  isOutstandingInvoice,
  receiptWorklistHoldReason,
  uniqueScannedUnpaidEntries,
} from '../lib/accounting/unpaid-documents'

test('duplicate return slips across trips produce one global order row', () => {
  const unique = uniqueScannedUnpaidEntries([
    { orderId: 'order-1', tripId: 'trip-a', scannedAt: '2026-12-01T10:00:00Z' },
    { orderId: 'order-1', tripId: 'trip-b', scannedAt: '2026-12-02T10:00:00Z' },
    { orderId: 'order-2', tripId: 'trip-b', scannedAt: null },
  ])
  assert.deepEqual(unique.map(row => row.tripId), ['trip-a'])
})

test('only live draft/posted/paid invoices suppress the unbilled queue row', () => {
  assert.equal(hasActiveLinkedInvoice([{ status: 'DRAFT' }]), true)
  assert.equal(hasActiveLinkedInvoice([{ status: 'POSTED' }]), true)
  assert.equal(hasActiveLinkedInvoice([{ status: 'CANCELLED' }]), false)
  assert.equal(hasActiveLinkedInvoice([{ status: 'SUPERSEDED' }]), false)
  assert.equal(hasActiveLinkedInvoice([{ status: 'POSTED', supersededBy: { id: 'replacement' } }]), false)
})

test('an unresolved adjustment document joins the unpaid queue only when no money was collected', () => {
  assert.equal(isUnpaidPaperEntry('NEEDS_ADJUSTMENT', 0), true)
  assert.equal(isUnpaidPaperEntry('NEEDS_ADJUSTMENT', 12), false)
  assert.equal(isUnpaidPaperEntry('NEEDS_ADJUSTMENT', null), false)
  assert.equal(isUnpaidPaperEntry('UNPAID', 0), true)
  assert.equal(isUnpaidPaperEntry('UNPAID', 12), false)
  assert.equal(isUnpaidPaperEntry('PAID', 0), false)
})

test('current invoice balance, not original receipt classification, drives outstanding status', () => {
  assert.equal(isOutstandingInvoice('POSTED', 12.5), true)
  assert.equal(isOutstandingInvoice('PAID', 0), false)
  assert.equal(isOutstandingInvoice('DRAFT', 12.5), false)
  assert.equal(isOutstandingInvoice('POSTED', 12.5, true), false)
})

test('paper issues and unresolved returns remain held until their specific review clears', () => {
  assert.equal(receiptWorklistHoldReason({ paperIssue: 'quantity mismatch' }), '签收单问题待销售核查')
  assert.equal(receiptWorklistHoldReason({ paperIssue: 'quantity mismatch', paperReviewedAt: '2026-12-01T12:00:00Z' }), null)
  assert.equal(receiptWorklistHoldReason({ returnStatus: 'ISSUE', returnIssueNote: '少货' }), '少货')
  assert.equal(receiptWorklistHoldReason({ unresolvedIntake: true }), '退货或收货问题待处理')
  assert.equal(receiptWorklistHoldReason({}), null)
})
