
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'
import { serializeApi } from '@/lib/api-serializer'
import { postJournalEntry } from '@/lib/accounting'
import { round2, toNum } from '@/lib/decimal-helpers'
import { recomputeInvoiceBalance } from '@/lib/finance/invoice-balance'
import { paymentJournalByCode } from '@/lib/finance/payment-journals'
import { allocateBatchPayment } from '@/lib/finance/batch-payment-allocation'

function irelandMonth(date: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit' }).formatToParts(date)
  return `${parts.find(part => part.type === 'year')?.value}-${parts.find(part => part.type === 'month')?.value}`
}

/** Register one customer receipt, allocate it across selected invoices, and post one balanced journal entry atomically. */
export async function POST(req: Request) {
  return withAuth(req, async user => {
    let requestIdempotencyKey = ''
    let requestTransactionMonth = ''
    let requestCustomerId = ''
    try {
      const data = await req.json()
      const invoiceIds: string[] = Array.from(new Set<string>((Array.isArray(data.invoiceIds) ? data.invoiceIds : []).map((id: unknown) => String(id).trim()).filter(Boolean)))
      const code = String(data.paymentJournalCode ?? '').trim().toUpperCase()
      const idempotencyKey = String(data.idempotencyKey ?? '').trim()
      requestIdempotencyKey = idempotencyKey
      const amount = Number(data.amount)
      const paidAt = data.paidAt ? new Date(data.paidAt) : new Date()
      const config = paymentJournalByCode(code)
      if (invoiceIds.length < 2 || invoiceIds.length > 100) return NextResponse.json({ error: '请选择 2 至 100 张发票' }, { status: 400 })
      if (!config) return NextResponse.json({ error: '收款账簿无效' }, { status: 400 })
      if (!idempotencyKey || idempotencyKey.length > 100) return NextResponse.json({ error: '收款请求标识无效，请关闭窗口后重试' }, { status: 400 })
      if (!Number.isFinite(amount) || amount <= 0 || round2(amount) !== amount) return NextResponse.json({ error: '实收金额必须大于 0，且最多保留两位小数' }, { status: 400 })
      if (!Number.isFinite(paidAt.getTime())) return NextResponse.json({ error: '收款日期无效' }, { status: 400 })
      const transactionMonth = irelandMonth(paidAt)
      requestTransactionMonth = transactionMonth
      const previous = await prisma.paymentBatch.findUnique({ where: { idempotencyKey }, include: { payments: true } })
      if (previous) return NextResponse.json(serializeApi(previous), { status: 200 })
      const journal = await prisma.paymentJournal.findUnique({ where: { code: config.code }, include: { account: { select: { code: true } } } })
      if (!journal?.active) return NextResponse.json({ error: '收款账簿未配置或已停用' }, { status: 503 })
      const result = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ANY(${invoiceIds}::text[]) ORDER BY id FOR UPDATE`
        const invoices = await tx.invoice.findMany({ where: { id: { in: invoiceIds } }, orderBy: { id: 'asc' } })
        if (invoices.length !== invoiceIds.length) throw Object.assign(new Error('部分发票不存在'), { status: 404 })
        if (invoices.some(i => String(i.status) !== 'POSTED' || toNum(i.amountDue) <= 0)) {
          throw Object.assign(new Error('所选发票必须全部为已过账且尚有待收款'), { status: 400 })
        }
        const customerId = invoices[0].customerId
        requestCustomerId = customerId
        if (invoices.some(i => i.customerId !== customerId)) throw Object.assign(new Error('一次合并收款只能选择同一客户的发票'), { status: 400 })
        const monthlyBatch = await tx.paymentBatch.findUnique({ where: { customerId_transactionMonth: { customerId, transactionMonth } }, select: { id: true } })
        if (monthlyBatch) throw Object.assign(new Error(`该客户 ${transactionMonth} 月的收款交易已登记（${monthlyBatch.id}）`), { status: 409 })
        const allocation = allocateBatchPayment(invoices.map(i => ({
          id: i.id, name: i.name, invoiceDate: i.invoiceDate, amountDue: toNum(i.amountDue),
        })), amount)
        const invoiceById = new Map(invoices.map(i => [i.id, i]))
        const allocations = allocation.allocations.filter(x => x.allocated > 0).map(x => ({ invoice: invoiceById.get(x.id)!, amount: x.allocated }))
        const note = data.note ? String(data.note).trim().slice(0, 500) : null
        const batch = await tx.paymentBatch.create({ data: {
          customerId, paymentJournalId: journal.id, amount, idempotencyKey, transactionMonth, method: config.method,
          paidAt, note,
          createdBy: user.name ?? user.email,
        } })
        const payments = []
        for (const { invoice, amount } of allocations) {
          const payment = await tx.payment.create({ data: {
            invoiceId: invoice.id, paymentBatchId: batch.id, customerId,
            paymentJournalId: journal.id, amount, method: config.method,
            paidAt: batch.paidAt, note: note ?? `Combined receipt ${batch.id}`, createdBy: user.name ?? user.email,
          } })
          payments.push(payment)
          await recomputeInvoiceBalance(tx, invoice.id)
        }
        if (allocation.prepaymentAmount > 0) {
          payments.push(await tx.payment.create({ data: {
            paymentBatchId: batch.id, customerId, amount: allocation.prepaymentAmount,
            paymentJournalId: journal.id, method: config.method, source: 'PREPAYMENT_RECEIVED',
            paidAt: batch.paidAt, note: note ?? `Excess from combined receipt ${batch.id}`,
            createdBy: user.name ?? user.email,
          } }))
        }
        if (allocation.prepaymentAmount > 0 && !await tx.account.findUnique({ where: { code: '2300' }, select: { id: true } })) {
          throw Object.assign(new Error('客户预收款科目 2300 未配置，无法将超额款项转为预存款'), { status: 503 })
        }
        const entry = await postJournalEntry(tx as never, {
          narration: `Combined customer receipt ${batch.id} for ${invoices.map(i => i.name).join(', ')}`,
          sourceType: 'payment_batch', sourceId: batch.id,
          lines: [
            { code: journal.account.code, debit: amount, description: `${journal.name} - combined customer receipt` },
            ...allocations.map(({ invoice, amount }) => ({ code: '1100', credit: amount, description: `AR settle - ${invoice.name}`, partnerId: customerId })),
            ...(allocation.prepaymentAmount > 0 ? [{ code: '2300', credit: allocation.prepaymentAmount, description: `Customer prepayment - ${batch.id}`, partnerId: customerId }] : []),
          ],
        }, user.userId)
        if (!entry) throw new Error('找不到收款或应收科目，合并收款已取消')
        return { batch, payments, allocations: allocation.allocations, totalDue: allocation.totalDue, prepaymentAmount: allocation.prepaymentAmount, invoices: await tx.invoice.findMany({ where: { id: { in: invoiceIds } } }), journalEntry: entry }
      })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'CREATE', resource: 'payment_batch', resourceId: result.batch.id,
        detail: `客户 ${result.batch.customerId} 合并收款，共 €${Number(result.batch.amount).toFixed(2)}，分配 ${result.payments.filter(payment => payment.source !== 'PREPAYMENT_RECEIVED').length} 张发票，转预存款 €${result.prepaymentAmount.toFixed(2)}` })
      return NextResponse.json(serializeApi(result), { status: 201 })
    } catch (error) {
      const err = error as { status?: number; message?: string }
      if (err.status && err.status >= 400 && err.status < 500) return NextResponse.json({ error: err.message }, { status: err.status })
      if ((error as { code?: string }).code === 'P2002') {
        if (requestIdempotencyKey) {
          const existing = await prisma.paymentBatch.findUnique({ where: { idempotencyKey: requestIdempotencyKey }, include: { payments: true } }).catch(() => null)
          if (existing) return NextResponse.json(serializeApi(existing), { status: 200 })
        }
        if (requestCustomerId && requestTransactionMonth) {
          const monthlyBatch = await prisma.paymentBatch.findUnique({ where: { customerId_transactionMonth: { customerId: requestCustomerId, transactionMonth: requestTransactionMonth } }, select: { id: true } }).catch(() => null)
          if (monthlyBatch) return NextResponse.json({ error: `该客户 ${requestTransactionMonth} 月的收款交易已登记（${monthlyBatch.id}）` }, { status: 409 })
        }
      }
      console.error('[POST /api/payments/batch]', error)
      return apiRouteErrorResponse(error, err.message ?? '合并收款失败')
    }
  }, { require: 'finance.payment.create' })
}
