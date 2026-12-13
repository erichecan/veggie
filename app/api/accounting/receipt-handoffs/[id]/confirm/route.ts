import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'
import { serializeApi } from '@/lib/api-serializer'
import { postPaymentToJournal } from '@/lib/accounting'
import { recordPrepaymentReceived } from '@/lib/prepayments'
import { recomputeInvoiceBalance } from '@/lib/finance/invoice-balance'
import { round2, toNum } from '@/lib/decimal-helpers'

/** A confirms the physical papers, then applies C's received funds to the referenced invoices. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return withAuth(req, async user => {
    try {
      const { id } = await params
      const body = await req.json().catch(() => ({}))
      if (body.documentsChecked !== true) return NextResponse.json({ error: '请先确认已收到并核对对应纸单' }, { status: 400 })
      const result = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "ReceiptHandoff" WHERE "id" = ${id} FOR UPDATE`
        const handoff = await tx.receiptHandoff.findUnique({ where: { id } })
        if (!handoff) throw Object.assign(new Error('收款交接不存在'), { status: 404 })
        if (handoff.status !== 'PENDING') throw Object.assign(new Error('此交接已处理，请刷新列表'), { status: 409 })
        const sortedInvoiceIds = [...handoff.invoiceIds].sort()
        await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ANY(${sortedInvoiceIds}::text[]) ORDER BY id FOR UPDATE`
        const rows = await tx.invoice.findMany({ where: { id: { in: handoff.invoiceIds } } })
        if (rows.length !== handoff.invoiceIds.length) throw Object.assign(new Error('交接引用的发票有缺失，暂不能核销'), { status: 409 })
        const byId = new Map(rows.map(invoice => [invoice.id, invoice]))
        const invoices = handoff.invoiceIds.map(invoiceId => byId.get(invoiceId)!)
        if (invoices.some(invoice => invoice.customerId !== handoff.customerId)) throw Object.assign(new Error('交接中的发票客户不一致，暂不能核销'), { status: 409 })
        if (invoices.some(invoice => !['POSTED', 'PAID'].includes(String(invoice.status)))) throw Object.assign(new Error('交接关联的发票尚未过账；会计 B 过账后，会计 A 才能核销'), { status: 409 })
        const journal = await tx.paymentJournal.findUnique({ where: { id: handoff.paymentJournalId }, include: { account: { select: { code: true } } } })
        if (!journal?.active) throw Object.assign(new Error('原收款账簿已停用，不能入账'), { status: 409 })

        let remaining = round2(Number(handoff.amount))
        const payments: Array<{ id: string; amount: number; invoiceName: string }> = []
        for (const invoice of invoices) {
          const due = Math.max(0, toNum(invoice.amountDue))
          const allocation = round2(Math.min(remaining, due))
          if (allocation <= 0) continue
          const payment = await tx.payment.create({ data: {
            invoiceId: invoice.id, customerId: invoice.customerId, paymentJournalId: journal.id,
            amount: allocation, method: handoff.method, paidAt: handoff.paidAt,
            note: `Receipt handoff ${handoff.id}${handoff.note ? ` · ${handoff.note}` : ''}`,
            createdBy: user.name ?? user.email,
          } })
          const entry = await postPaymentToJournal(tx as never, {
            id: payment.id, invoiceName: invoice.name, customerId: invoice.customerId,
            amount: allocation, paymentJournalId: journal.id, method: handoff.method,
          }, user.userId)
          if (!entry) throw Object.assign(new Error(`发票 ${invoice.name} 收款凭证未生成，整笔交接未入账`), { status: 503 })
          await recomputeInvoiceBalance(tx, invoice.id)
          payments.push({ id: payment.id, amount: allocation, invoiceName: invoice.name })
          remaining = round2(remaining - allocation)
        }
        let prepaymentId: string | null = null
        if (remaining > 0) {
          const prepayment = await recordPrepaymentReceived(tx, {
            customerId: handoff.customerId, amount: remaining, method: handoff.method,
            paymentJournalId: journal.id, paidAt: handoff.paidAt,
            note: `Excess from receipt handoff ${handoff.id}${handoff.note ? ` · ${handoff.note}` : ''}`,
            actor: { userId: user.userId, name: user.name, email: user.email },
          })
          if (!prepayment.journalEntry) throw Object.assign(new Error('多收部分的预收款凭证未生成，整笔交接未入账'), { status: 503 })
          prepaymentId = prepayment.payment.id
        }
        const confirmed = await tx.receiptHandoff.update({ where: { id }, data: {
          status: 'CONFIRMED', confirmedAt: new Date(), confirmedById: user.userId,
          confirmedByName: user.name ?? user.email, paymentIds: [...payments.map(payment => payment.id), ...(prepaymentId ? [prepaymentId] : [])],
        } })
        return { handoff: confirmed, payments, prepaymentId, remaining }
      }, { timeout: 60000, maxWait: 10000 })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'UPDATE', resource: 'receipt_handoff', resourceId: id,
        detail: `核对纸单并核销客户收款交接 ${id}；分配 ${result.payments.length} 张发票${result.prepaymentId ? `，超额转预收款 €${result.remaining.toFixed(2)}` : ''}` })
      return NextResponse.json(serializeApi(result))
    } catch (error) {
      const err = error as { status?: number; message?: string }
      if (err.status) return NextResponse.json({ error: err.message }, { status: err.status })
      console.error('[POST /api/accounting/receipt-handoffs/:id/confirm]', error)
      return NextResponse.json({ error: '核对并核销交接失败，请重试' }, { status: 500 })
    }
  }, { require: 'finance.write_off.confirm' })
}
