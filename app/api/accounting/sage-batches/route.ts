import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { serializeApi } from '@/lib/api-serializer'

export async function GET(req: Request) {
  return withAuth(req, async () => {
    try {
      const { searchParams } = new URL(req.url)
      const entityType = searchParams.get('entityType')
      const batches = await prisma.sageExportBatch.findMany({
        where: entityType ? { entityType } : undefined,
        orderBy: { createdAt: 'desc' },
        take: 100,
      })
      return NextResponse.json(serializeApi(batches))
    } catch (error) {
      console.error('[GET /api/accounting/sage-batches]', error)
      return apiRouteErrorResponse(error, '获取 Sage 导出批次失败')
    }
  }, { require: 'finance.invoice.read' })
}
