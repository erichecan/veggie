import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { serializeApi } from '@/lib/api-serializer'
import { writeLog } from '@/lib/action-log'

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return withAuth(req, async user => {
    try {
      const { id } = await params
      const body = await req.json().catch(() => ({})) as { note?: string }
      const result = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "CreditNoteRequest" WHERE id = ${id} FOR UPDATE`
        const request = await tx.creditNoteRequest.findUnique({ where: { id } })
        if (!request) throw Object.assign(new Error('贷记申请不存在'), { status: 404 })
        if (!request.deliveryConfirmationRequired) throw Object.assign(new Error('该申请不需要配送确认'), { status: 409 })
        if (request.status !== 'PENDING') throw Object.assign(new Error('申请已进入后续处理，不能再确认配送事实'), { status: 409 })
        if (request.deliveryConfirmedAt) throw Object.assign(new Error('配送事实已确认'), { status: 409 })
        return tx.creditNoteRequest.update({ where: { id }, data: {
          deliveryConfirmedAt: new Date(), deliveryConfirmedById: user.userId,
          deliveryConfirmedByName: user.name, deliveryConfirmationNote: String(body.note ?? '').trim() || null,
        } })
      })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name, action: 'UPDATE', resource: 'credit-note-request-delivery', resourceId: id, detail: `配送确认贷记申请 ${result.name}${result.deliveryConfirmationNote ? `：${result.deliveryConfirmationNote}` : ''}` })
      return NextResponse.json(serializeApi(result))
    } catch (error) {
      const status = Number((error as { status?: number })?.status) || 500
      if (status === 500) console.error('[POST /api/credit-note-requests/[id]/delivery-confirmation]', error)
      return NextResponse.json({ error: error instanceof Error ? error.message : '配送确认失败' }, { status })
    }
  }, { require: 'dispatch.trip.verify' })
}
