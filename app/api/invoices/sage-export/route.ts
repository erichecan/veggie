
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth } from '@/lib/auth'
import { buildCsv, csvResponseHeaders } from '@/lib/export/csv'

const HEADERS = [
  'Number',
  'Invoice Date',
  'Source Document',
  'Partner/Sage Account',
  'Partner/Display Name',
  'Total in Invoice Currency',
  'Tax in Invoice Currency',
] as const

function sageDate(invoiceDate: Date): string {
  const value = invoiceDate
  if (Number.isNaN(value.getTime())) return ''
  const day = String(value.getUTCDate()).padStart(2, '0')
  const month = String(value.getUTCMonth() + 1).padStart(2, '0')
  return `${day}/${month}/${value.getUTCFullYear()}`
}

export async function POST(req: Request) {
  return withAuth(req, async user => {
    try {
      const data = await req.json()
      const ids: string[] = Array.from(new Set<string>(
        (Array.isArray(data?.invoiceIds) ? data.invoiceIds : [])
          .map((id: unknown) => String(id).trim())
          .filter(Boolean),
      ))
      if (ids.length < 1 || ids.length > 500) {
        return NextResponse.json({ error: '请选择 1 至 500 张发票进行 Sage 导出' }, { status: 400 })
      }

      const invoices = await prisma.invoice.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          name: true,
          status: true,
          invoiceDate: true,
          customerId: true,
          customerName: true,
          saleOrderIds: true,
          totalIncTax: true,
          totalTax: true,
        },
      })
      if (invoices.length !== ids.length) {
        return NextResponse.json({ error: '部分所选发票不存在，请刷新列表后重试' }, { status: 404 })
      }
      const invalid = invoices.find(invoice => invoice.status !== 'POSTED' && invoice.status !== 'PAID')
      if (invalid) {
        return NextResponse.json({ error: `发票 ${invalid.name} 尚未过账，不能导出到 Sage` }, { status: 409 })
      }

      // 保持用户列表中勾选的顺序，避免导出结果顺序与所选记录不同。
      const byId = new Map(invoices.map(invoice => [invoice.id, invoice]))
      const selected = ids.map(id => byId.get(id)!)
      const customerIds = [...new Set(selected.map(invoice => invoice.customerId))]
      const orderIds = [...new Set(selected.flatMap(invoice => invoice.saleOrderIds))]
      const [customers, orders] = await Promise.all([
        prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, sageAccount: true } }),
        orderIds.length
          ? prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, code: true } })
          : Promise.resolve([]),
      ])
      const sageAccountByCustomer = new Map(customers.map(customer => [customer.id, customer.sageAccount ?? '']))
      const orderCodeById = new Map(orders.map(order => [order.id, order.code ?? order.id.slice(-6).toUpperCase()]))
      const missingAccount = selected.find(invoice => !sageAccountByCustomer.get(invoice.customerId)?.trim())
      if (missingAccount) {
        return NextResponse.json({
          error: `客户「${missingAccount.customerName}」缺少 Sage Account Code。请先补齐客户财务资料再导出。`,
        }, { status: 409 })
      }
      const rows = selected.map(invoice => [
        invoice.name,
        sageDate(invoice.invoiceDate),
        invoice.saleOrderIds.map(id => orderCodeById.get(id)).filter(Boolean).join(', '),
        sageAccountByCustomer.get(invoice.customerId) ?? '',
        invoice.customerName,
        Number(invoice.totalIncTax).toFixed(2),
        Number(invoice.totalTax) === 0 ? '' : Number(invoice.totalTax).toFixed(2),
      ])

      const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const fileName = `Sage_Invoices_${dateTag}.csv`
      const batchNumber = `SAGE-INV-${dateTag}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`
      const batch = await prisma.sageExportBatch.create({
        data: {
          batchNumber, entityType: 'INVOICE', fileName, rowCount: selected.length,
          netAmount: selected.reduce((sum, invoice) => sum + Number(invoice.totalIncTax) - Number(invoice.totalTax), 0),
          taxAmount: selected.reduce((sum, invoice) => sum + Number(invoice.totalTax), 0),
          grossAmount: selected.reduce((sum, invoice) => sum + Number(invoice.totalIncTax), 0),
          recordIds: selected.map(invoice => invoice.id),
          snapshot: { headers: HEADERS, rows, invoiceNumbers: selected.map(invoice => invoice.name) },
          createdById: user.userId, createdByName: user.name,
        },
      })
      return new Response(buildCsv(HEADERS, rows), {
        headers: {
          ...csvResponseHeaders(fileName),
          'Cache-Control': 'no-store',
          'X-Sage-Export-Batch': batch.batchNumber,
        },
      })
    } catch (error) {
      console.error('[POST /api/invoices/sage-export]', error)
      return apiRouteErrorResponse(error, 'Sage 导出失败')
    }
  }, { require: 'finance.invoice.read' })
}
