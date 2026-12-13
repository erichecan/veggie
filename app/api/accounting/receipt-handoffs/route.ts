import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'
import { serializeApi } from '@/lib/api-serializer'
import { paymentJournalByCode } from '@/lib/finance/payment-journals'
import { round2, toNum } from '@/lib/decimal-helpers'

/** C records a received customer payment and hands its invoice/order papers to A. */
export async function POST(req: Request) {
  return withAuth(req, async user => {
    let requestIdempotencyKey = ''
    try {
      const body = await req.json()
      const invoiceIds = [...new Set<string>((Array.isArray(body.invoiceIds) ? body.invoiceIds : []).map((id: unknown) => String(id).trim()).filter(Boolean))]
      const idempotencyKey = String(body.idempotencyKey ?? '').trim()
      requestIdempotencyKey = idempotencyKey
      const amount = round2(Number(body.amount))
      const paidAt = body.paidAt ? new Date(body.paidAt) : new Date()
      const journalConfig = paymentJournalByCode(String(body.paymentJournalCode ?? '').trim().toUpperCase())
      if (!invoiceIds.length || invoiceIds.length > 100) return NextResponse.json({ error: '请选择 1 至 100 张对应发票' }, { status: 400 })
      if (!Number.isFinite(amount) || amount <= 0 || amount !== Number(body.amount)) return NextResponse.json({ error: '实收金额必须大于 0，且最多保留两位小数' }, { status: 400 })
      if (!Number.isFinite(paidAt.getTime())) return NextResponse.json({ error: '收款日期无效' }, { status: 400 })
      if (!journalConfig) return NextResponse.json({ error: '收款账簿无效' }, { status: 400 })
      if (!idempotencyKey || idempotencyKey.length > 100) return NextResponse.json({ error: '交接请求标识无效，请刷新后重试' }, { status: 400 })
      const existing = await prisma.receiptHandoff.findUnique({ where: { idempotencyKey } })
      if (existing) return NextResponse.json(serializeApi(existing), { status: 200 })
      const journal = await prisma.paymentJournal.findUnique({ where: { code: journalConfig.code } })
      if (!journal?.active) return NextResponse.json({ error: '收款账簿未配置或已停用' }, { status: 503 })
      const handoff = await prisma.$transaction(async tx => {
        const sortedIds = [...invoiceIds].sort()
        await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ANY(${sortedIds}::text[]) ORDER BY id FOR UPDATE`
        const invoices = await tx.invoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, customerId: true, status: true, amountDue: true } })
        if (invoices.length !== invoiceIds.length) throw Object.assign(new Error('部分发票不存在，请刷新后重试'), { status: 404 })
        if (invoices.some(invoice => !['POSTED', 'PAID'].includes(String(invoice.status)) || toNum(invoice.amountDue) <= 0)) throw Object.assign(new Error('只能将款项交接到已过账且仍有欠款的发票'), { status: 409 })
        const customerId = invoices[0].customerId
        if (invoices.some(invoice => invoice.customerId !== customerId)) throw Object.assign(new Error('一次交接只能对应同一客户的发票'), { status: 400 })
        const pending = await tx.receiptHandoff.findFirst({ where: { status: 'PENDING', invoiceIds: { hasSome: invoiceIds } }, select: { id: true } })
        if (pending) throw Object.assign(new Error(`所选发票已有待会计 A 核对的收款交接（${pending.id}），请先处理`), { status: 409 })
        return tx.receiptHandoff.create({ data: {
          idempotencyKey, customerId, paymentJournalId: journal.id, invoiceIds, amount,
          method: journalConfig.method, paidAt, note: body.note ? String(body.note).trim().slice(0, 500) : null,
          createdById: user.userId, createdBy: user.name ?? user.email,
        } })
      })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'CREATE', resource: 'receipt_handoff', resourceId: handoff.id,
        detail: `客户 ${handoff.customerId} 实收 €${Number(handoff.amount).toFixed(2)}，待会计 A 核对 ${handoff.invoiceIds.length} 张发票纸单` })
      return NextResponse.json(serializeApi(handoff), { status: 201 })
    } catch (error) {
      const err = error as { status?: number; code?: string; message?: string }
      if (err.status) return NextResponse.json({ error: err.message }, { status: err.status })
      if (err.code === 'P2002') {
        const existing = requestIdempotencyKey ? await prisma.receiptHandoff.findUnique({ where: { idempotencyKey: requestIdempotencyKey } }).catch(() => null) : null
        if (existing) return NextResponse.json(serializeApi(existing), { status: 200 })
      }
      console.error('[POST /api/accounting/receipt-handoffs]', error)
      return NextResponse.json({ error: '收款交接登记失败，请重试' }, { status: 500 })
    }
  }, { require: 'finance.payment.create' })
}

/** A's review queue: each row contains the invoices and sale-order papers to retrieve. */
export async function GET(req: Request) {
  return withAuth(req, async user => {
    const params = new URL(req.url).searchParams
    const mine = params.get('mine') === '1'
    const status = params.get('status') === 'all' ? undefined : 'PENDING'
    const handoffs = await prisma.receiptHandoff.findMany({
      where: { ...(status ? { status } : {}), ...(mine ? { createdBy: user.name ?? user.email } : {}) },
      include: { customer: { select: { id: true, name: true, customerNo: true } }, paymentJournal: { select: { code: true, name: true } } },
      orderBy: [{ status: 'asc' }, { paidAt: 'asc' }], take: 500,
    })
    const invoiceIds = [...new Set(handoffs.flatMap(row => row.invoiceIds))]
    const invoices = invoiceIds.length ? await prisma.invoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, name: true, status: true, saleOrderIds: true, amountDue: true } }) : []
    const orderIds = [...new Set(invoices.flatMap(invoice => invoice.saleOrderIds))]
    const orders = orderIds.length ? await prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, code: true } }) : []
    const byInvoice = new Map(invoices.map(invoice => [invoice.id, invoice]))
    const byOrder = new Map(orders.map(order => [order.id, order.code]))
    return NextResponse.json(serializeApi(handoffs.map(handoff => ({
      ...handoff,
      invoices: handoff.invoiceIds.map(id => byInvoice.get(id)).filter(Boolean).map(invoice => ({
        ...invoice!, orderCodes: invoice!.saleOrderIds.map(id => byOrder.get(id)).filter(Boolean),
      })),
    }))))
  }, { require: ['finance.write_off.confirm', 'finance.payment.read'] })
}
