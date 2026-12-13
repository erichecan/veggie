import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'

/** C may withdraw an unconfirmed handoff to correct a data-entry mistake. */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return withAuth(_req, async user => {
    try {
      const { id } = await params
      const result = await prisma.receiptHandoff.updateMany({
        where: { id, status: 'PENDING', createdById: user.userId },
        data: { status: 'CANCELLED' },
      })
      if (!result.count) return NextResponse.json({ error: '交接已处理、不存在或不是你登记的记录' }, { status: 409 })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'UPDATE', resource: 'receipt_handoff', resourceId: id, detail: '会计 C 撤回待核对收款交接并准备更正' })
      return NextResponse.json({ cancelled: true })
    } catch (error) {
      console.error('[DELETE /api/accounting/receipt-handoffs/:id]', error)
      return NextResponse.json({ error: '撤回交接失败' }, { status: 500 })
    }
  }, { require: 'finance.payment.create' })
}
