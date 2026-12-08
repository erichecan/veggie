import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { serializeApi } from '@/lib/api-serializer'

export async function GET(req: Request) {
  return withAuth(req, async () => {
    const rows = await prisma.creditNoteRequest.findMany({
      where: { deliveryConfirmationRequired: true, deliveryConfirmedAt: null, status: 'PENDING' },
      orderBy: { createdAt: 'asc' }, take: 500,
    })
    const returnIds = rows.map(row => row.sourceReturnId?.startsWith('ORDER_RETURN:') ? row.sourceReturnId.slice('ORDER_RETURN:'.length) : '').filter(Boolean)
    const evidence = returnIds.length ? await prisma.orderReturn.findMany({
      where: { id: { in: returnIds } },
      select: { id: true, quantity: true, approvedQuantity: true, warehouseAcceptedQuantity: true, warehouseNote: true, disposition: true, sourceTrip: { select: { driverName: true, vehiclePlate: true } } },
    }) : []
    const evidenceById = new Map(evidence.map(row => [row.id, row]))
    return NextResponse.json(serializeApi(rows.map(row => ({
      ...row,
      returnEvidence: row.sourceReturnId?.startsWith('ORDER_RETURN:')
        ? evidenceById.get(row.sourceReturnId.slice('ORDER_RETURN:'.length)) ?? null
        : null,
    }))))
  }, { require: 'dispatch.trip.read_verify' })
}
