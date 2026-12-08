
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'
import { serializeApi } from '@/lib/api-serializer'
import { postCreditNoteToJournal, postJournalEntry } from '@/lib/accounting'
import { toNum, round2 } from '@/lib/decimal-helpers'
import { suggestInvoicesForCreditNote } from '@/lib/finance/credit-note-allocation'
import { hasCreditNoteOrderSource, resolveCreditNoteSourceInvoice, UNLINKED_ORDER_CREDIT_ERROR } from '@/lib/finance/credit-note-source'
import { returnError } from '@/lib/return-invoice-guard'
import { parseCreditNoteDate, validateCreditNoteDate } from '@/lib/finance/credit-note-date'

/**
 * P0-3: CreditNote CRUD — single record
 *
 * GET    /api/credit-notes/:id  — 获取详情
 * PUT    /api/credit-notes/:id  — 更新（仅 DRAFT 状态可改行；任意状态可改 notes/status）
 * DELETE /api/credit-notes/:id  — 删除（仅 DRAFT）
 */

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params
    const cn = await prisma.creditNote.findUnique({
      where: { id },
      include: {
        lines: { orderBy: { sequence: 'asc' } },
        allocations: { orderBy: { createdAt: 'asc' }, include: { invoice: { select: { id: true, name: true } } } },
        payments: { where: { source: { in: ['CREDIT_NOTE_RECEIVED', 'CREDIT_NOTE_APPLIED'] } }, select: { source: true, amount: true } },
        sourceInvoice: { select: { id: true, name: true, invoiceDate: true } },
      },
    })
    if (!cn) return NextResponse.json({ error: '退款单不存在' }, { status: 404 })
    const sourceOrderIds = [...new Set(cn.lines.map(line => line.sourceOrderId).filter((orderId): orderId is string => Boolean(orderId)))]
    const [orders, candidateInvoices] = await Promise.all([
      sourceOrderIds.length ? prisma.order.findMany({ where: { id: { in: sourceOrderIds } }, select: { id: true, code: true } }) : [],
      !cn.sourceInvoiceId && !cn.unbilledOrderCredit && sourceOrderIds.length && cn.lines.every(line => line.sourceOrderId)
        ? prisma.invoice.findMany({ where: { customerId: cn.customerId, saleOrderIds: { hasSome: sourceOrderIds }, status: { in: ['POSTED', 'PAID'] } }, select: { id: true, name: true, invoiceDate: true, saleOrderIds: true, lines: true } })
        : [],
    ])
    const recovered = candidateInvoices.filter(invoice => sourceOrderIds.every(orderId => invoice.saleOrderIds.includes(orderId)) && cn.lines.every(line => {
      const invoiceLines = Array.isArray(invoice.lines) ? invoice.lines as Array<Record<string, unknown>> : []
      return invoiceLines.some(invoiceLine => line.sourceOrderLineId
        ? invoiceLine.orderLineId === line.sourceOrderLineId
        : invoiceLine.productId === line.productId)
    }))
    const sourceOrderCodeById = new Map(orders.map(order => [order.id, order.code]))
    const used = round2(cn.allocations.reduce((s, a) => s + toNum(a.amount), 0))
    const reversed = new Set(cn.allocations.map(a => a.reversalOfId).filter(Boolean))
    const usable = ['CONFIRMED', 'SETTLED'].includes(String(cn.status))
    const remaining = round2(toNum(cn.totalIncTax) - used)
    const funded = round2(cn.payments.reduce((sum, payment) => sum + (payment.source === 'CREDIT_NOTE_RECEIVED' ? toNum(payment.amount) : 0), 0))
    const fundingBalance = round2(cn.payments.reduce((sum, payment) => sum + (payment.source === 'CREDIT_NOTE_RECEIVED' ? toNum(payment.amount) : -toNum(payment.amount)), 0))
    const amountAvailable = cn.unbilledOrderCredit ? Math.max(0, Math.min(remaining, fundingBalance)) : remaining
    return NextResponse.json(serializeApi({
      ...cn,
      lines: cn.lines.map(line => ({ ...line, sourceOrderCode: line.sourceOrderId ? sourceOrderCodeById.get(line.sourceOrderId) ?? null : null })),
      sourceInvoice: cn.sourceInvoice ?? (recovered.length === 1 ? { id: recovered[0].id, name: recovered[0].name } : null),
      allocations: cn.allocations.map(a => ({ ...a, reversed: reversed.has(a.id) })),
      amountFunded: Math.max(0, funded),
      amountAvailable,
      refundAllowed: !cn.lines.some(line => line.sourceReturnId != null),
      amountAllocated: used,
      amountRemaining: amountAvailable,
      // 可抵扣的发票（同客户、已过账未付清，来源订单对得上的排前面）
      invoiceSuggestions: usable && amountAvailable > 0.005 ? await suggestInvoicesForCreditNote(prisma, id) : [],
    }))
  } catch (error) {
    console.error('[GET /api/credit-notes/[id]]', error)
    return apiRouteErrorResponse(error, '获取退款单详情失败')
  }
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withAuth(req, async (user) => {
    try {
      const { id } = await params
      const data = await req.json()

      const existing = await prisma.creditNote.findUnique({
        where: { id },
        include: { lines: true, sourceInvoice: { select: { invoiceDate: true } } },
      })
      if (!existing) return NextResponse.json({ error: '退款单不存在' }, { status: 404 })

      const updateData: Record<string, unknown> = {}

      // 状态流转：DRAFT → CONFIRMED；CONFIRMED ⇄ SETTLED 由抵扣/退款自动切换（20261014 L1），
      // 不再接受手工「标记已结算」——那样贷项去了哪里没有任何记录，发票余额也不会减
      if (data.status !== undefined) {
        const s = String(data.status).toUpperCase()
        if (s === 'SETTLED') {
          return NextResponse.json({ error: '请用「抵扣发票」或「退款」处理贷记单余额，用完会自动变为已结算' }, { status: 400 })
        }
        const validTransitions: Record<string, string[]> = {
          DRAFT: ['CONFIRMED', 'CANCELLED'],
          CONFIRMED: ['CANCELLED'],
        }
        const allowed = validTransitions[String(existing.status)] ?? []
        if (!allowed.includes(s)) {
          return NextResponse.json(
            { error: `无法从 ${existing.status} 转为 ${s}` },
            { status: 400 },
          )
        }
        if (s === 'CONFIRMED') {
          const effectiveLines = Array.isArray(data.lines) ? data.lines : existing.lines
          const effectiveTotal = data.lines ? undefined : toNum(existing.totalIncTax)
          if (effectiveLines.length === 0 || (effectiveTotal !== undefined && effectiveTotal <= 0)) {
            return NextResponse.json({ error: '确认前请至少添加一条金额大于零的商品明细' }, { status: 400 })
          }
        }
        updateData.status = s
      }

      if (data.notes !== undefined) {
        updateData.notes = data.notes ? String(data.notes).trim().slice(0, 1000) : null
      }

      if (data.creditDate !== undefined) {
        if (String(existing.status) !== 'DRAFT') {
          return NextResponse.json({ error: '贷记单确认后日期已锁定，不能修改' }, { status: 400 })
        }
        const creditDate = parseCreditNoteDate(data.creditDate)
        if (!creditDate) return NextResponse.json({ error: '贷记单日期格式无效，请选择有效日期' }, { status: 400 })
        const dateError = validateCreditNoteDate(creditDate, new Date(), existing.sourceInvoice?.invoiceDate)
        if (dateError) return NextResponse.json({ error: dateError }, { status: 400 })
        updateData.creditDate = creditDate
      }

      // 仅 DRAFT 状态允许修改行项
      if (Array.isArray(data.lines) && String(existing.status) === 'DRAFT') {
        const invalidLine = (data.lines as Array<{ productId?: unknown; productName?: unknown; quantity?: unknown; unitPrice?: unknown; taxRate?: unknown }>).find((line) =>
          !String(line.productId ?? '').trim() || !String(line.productName ?? '').trim() || !(toNum(line.quantity) > 0) || toNum(line.unitPrice) < 0 || toNum(line.taxRate) < 0,
        )
        if (invalidLine) {
          return NextResponse.json({ error: '商品必须有效，数量必须大于 0，单价和税率不能为负数' }, { status: 400 })
        }
        let subtotalExTax = 0
        let totalTax = 0
        const lineData = (data.lines as Array<{
          productId: string; productName: string
          quantity: number; unitPrice: number; taxRate?: number
          reason?: string; sourceOrderId?: string; sourceTripId?: string
          sourceOrderLineId?: string; sourceReturnId?: string
          sequence?: number
        }>).map((l, idx) => {
          const qty = toNum(l.quantity)
          const price = toNum(l.unitPrice)
          const taxRate = toNum(l.taxRate)
          const lineSubtotal = round2(qty * price)
          const lineTax = round2(lineSubtotal * taxRate)
          subtotalExTax += lineSubtotal
          totalTax += lineTax
          return {
            creditNoteId: id,
            productId: String(l.productId).trim(),
            productName: String(l.productName).trim(),
            quantity: qty,
            unitPrice: price,
            taxRate,
            subtotalExTax: lineSubtotal,
            taxAmount: lineTax,
            subtotalIncTax: round2(lineSubtotal + lineTax),
            reason: l.reason ? String(l.reason).trim().slice(0, 500) : null,
            sourceOrderId: l.sourceOrderId || null,
            sourceOrderLineId: l.sourceOrderLineId || null,
            sourceTripId: l.sourceTripId || null,
            sourceReturnId: l.sourceReturnId || null,
            sequence: l.sequence ?? idx,
          }
        })

        const nextTotal = round2(subtotalExTax + totalTax)
        if (updateData.status === 'CONFIRMED' && nextTotal <= 0) {
          return NextResponse.json({ error: '确认前请至少添加一条金额大于零的商品明细' }, { status: 400 })
        }
        // 删除旧行，重建新行
        await prisma.creditNoteLine.deleteMany({ where: { creditNoteId: id } })
        if (lineData.length > 0) await prisma.creditNoteLine.createMany({ data: lineData })
        updateData.subtotalExTax = round2(subtotalExTax)
        updateData.totalTax = round2(totalTax)
        updateData.totalIncTax = nextTotal
      }

      if (Object.keys(updateData).length === 0) {
        return NextResponse.json({ error: '没有可更新的字段' }, { status: 400 })
      }

      updateData.updatedAt = new Date()
      // SSOT: 确认贷记单时生成总账凭证 Dr Revenue+VAT / Cr AR(此前 CreditNote 游离总账 — P1-6)
      const willConfirm = updateData.status === 'CONFIRMED'
      // 已确认的贷记单作废：确认时出过 Cr AR 凭证，作废要反向冲回（20261014 L1 补；此前作废后总账应收仍被多冲）。
      // 已经抵扣/退款过的不能直接作废——先撤销那些抵扣，否则发票余额和退款凭证都悬空。
      const willVoidConfirmed = updateData.status === 'CANCELLED' && String(existing.status) === 'CONFIRMED'
      if (willVoidConfirmed) {
        const used = await prisma.creditNoteAllocation.aggregate({ where: { creditNoteId: id }, _sum: { amount: true } })
        if (Math.abs(toNum(used._sum.amount ?? 0)) > 0.005) {
          return NextResponse.json({ error: '这张贷记单已经抵扣过发票或退过款，请先撤销那些记录再作废' }, { status: 400 })
        }
        if (existing.unbilledOrderCredit) {
          const funded = await prisma.payment.aggregate({ where: { creditNoteId: id, source: 'CREDIT_NOTE_RECEIVED' }, _sum: { amount: true } })
          if (toNum(funded._sum.amount ?? 0) > 0.005) return NextResponse.json({ error: '这张客户信用额已经有对应收款，不能直接作废；请先冲正收款' }, { status: 409 })
        }
      }
      const updated = await prisma.$transaction(async (tx) => {
        let u = await tx.creditNote.update({
          where: { id },
          data: updateData,
          include: { lines: { orderBy: { sequence: 'asc' } } },
        })
        if (willConfirm) {
          const sourceInvoice = u.unbilledOrderCredit ? null : await resolveCreditNoteSourceInvoice(tx, u.customerId, u.lines)
          if (hasCreditNoteOrderSource(u.lines) && !sourceInvoice && !u.unbilledOrderCredit) {
            returnError(UNLINKED_ORDER_CREDIT_ERROR)
          }
          if (u.sourceInvoiceId && u.sourceInvoiceId !== sourceInvoice?.id) {
            returnError('贷记单来源发票与订单商品不一致，不能确认')
          }
          if (sourceInvoice && !u.sourceInvoiceId) {
            u = await tx.creditNote.update({
              where: { id }, data: { sourceInvoiceId: sourceInvoice.id },
              include: { lines: { orderBy: { sequence: 'asc' } } },
            })
          }
          const sourceInvoiceDate = sourceInvoice
            ? await tx.invoice.findUnique({ where: { id: sourceInvoice.id }, select: { invoiceDate: true } })
            : null
          const accountingDateError = validateCreditNoteDate(u.creditDate, new Date(), sourceInvoiceDate?.invoiceDate)
          if (accountingDateError) returnError(accountingDateError)
          if (!u.unbilledOrderCredit) await postCreditNoteToJournal(
            tx as never,
            { id: u.id, name: u.name, customerId: u.customerId, subtotalExTax: u.subtotalExTax, totalTax: u.totalTax, totalIncTax: u.totalIncTax },
            user.userId,
          )
        }
        if (willVoidConfirmed && !u.unbilledOrderCredit) {
          const sub = toNum(u.subtotalExTax), tax = toNum(u.totalTax), total = toNum(u.totalIncTax)
          await postJournalEntry(tx, {
            narration: `Credit Note ${u.name} cancelled`,
            sourceType: 'credit_note_void',
            sourceId: u.id,
            lines: [
              { code: '1100', debit: total, description: `AR credit reversal - ${u.name}`, partnerId: u.customerId },
              { code: '4000', credit: sub, description: `Sales return reversal - ${u.name}` },
              ...(tax > 0 ? [{ code: '2200', credit: tax, description: `VAT reversal - ${u.name}` }] : []),
            ],
          }, user.userId)
        }
        return u
      })

      await writeLog({
        userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'UPDATE', resource: 'credit-note', resourceId: id,
        detail: `更新退款单 ${existing.name}: ${Object.keys(updateData).join(', ')}`,
      })

      return NextResponse.json(serializeApi(updated))
    } catch (error) {
      console.error('[PUT /api/credit-notes/[id]]', error)
      return apiRouteErrorResponse(error, '更新退款单失败')
    }
  }, { require: 'finance.credit_note.update' })
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withAuth(req, async (user) => {
    try {
      const { id } = await params
      const existing = await prisma.creditNote.findUnique({ where: { id } })
      if (!existing) return NextResponse.json({ error: '退款单不存在' }, { status: 404 })
      if (String(existing.status) !== 'DRAFT') {
        return NextResponse.json({ error: '仅 DRAFT 状态可删除' }, { status: 400 })
      }

      await prisma.creditNote.delete({ where: { id } })

      await writeLog({
        userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'DELETE', resource: 'credit-note', resourceId: id,
        detail: `删除退款单 ${existing.name}`,
      })

      return NextResponse.json({ ok: true })
    } catch (error) {
      console.error('[DELETE /api/credit-notes/[id]]', error)
      return apiRouteErrorResponse(error, '删除退款单失败')
    }
  }, { require: 'finance.credit_note.delete' })
}
