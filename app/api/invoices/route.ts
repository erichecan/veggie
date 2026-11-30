
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { assertReturnsResolved, invoiceSourceOrderIds, lockReturnOrders } from '@/lib/return-invoice-guard'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { writeLog } from '@/lib/action-log'
import { withAuth } from '@/lib/auth'
import { serializeApi } from '@/lib/api-serializer'
import { writebackInvoicedQty } from '@/lib/invoice-invoiced-qty'
import { computeDueDate } from '@/lib/payment-terms'
import { nextInvoiceName, type InvoiceTx } from '@/lib/invoice-from-order'
import { assertDraftInvoiceQuantitiesMatchOrders } from '@/lib/draft-invoice-quantity'

/**
 * 不分页调用的兜底上限。
 *
 * 由来（2026-08-05 实测）：这个路由原本无分页也无上限，一次返回全部 148,285 张发票
 * 的**全字段**（`lines` 是 Json，存着整张发票的明细）= 74 MB / 10 秒，且单次请求就把
 * 应用容器内存从 408 MB 推到 1.09 GiB —— 两个人同时打开发票页就会 OOM。
 *
 * 所以这个上限不是"优化"，是**安全阀**：即使将来有人写了个不带分页的新调用方，
 * 也不能再把内存拉爆。要全量请显式分页翻页。
 */
const FLAT_LIMIT = 500

/** 按订单号搜索时最多取多少张命中订单去反查发票——关键词太短（如 "D-"）会命中几万张单，截断防止 hasSome 数组过大 */
const SEARCH_ORDER_LIMIT = 500

/**
 * 给发票附上关联销售单的订单号（20261028 客户需求：发票列表显示关联 SO 号）。
 * Invoice 只存 saleOrderIds，订单号要一次批量反查，不能逐张查。
 * 顺序与 saleOrderIds 一致；查不到的订单（已删）不显示，没有 code 的老单显示 id 尾 6 位。
 */
async function attachSaleOrderCodes<T extends { saleOrderIds: string[] }>(invoices: T[]): Promise<Array<T & { saleOrderCodes: string[] }>> {
  const ids = [...new Set(invoices.flatMap(i => i.saleOrderIds))]
  const orders = ids.length > 0
    ? await prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, code: true } })
    : []
  const codeById = new Map(orders.map(o => [o.id, o.code ?? o.id.slice(-6).toUpperCase()]))
  return invoices.map(i => ({
    ...i,
    saleOrderCodes: i.saleOrderIds.map(id => codeById.get(id)).filter((c): c is string => !!c),
  }))
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url)
    const customerId = searchParams.get('customerId')
    const createdFrom = searchParams.get('invoiceDateFrom') ?? searchParams.get('createdFrom')
    const createdTo = searchParams.get('invoiceDateTo') ?? searchParams.get('createdTo')
    // ?slim=1 → only id + saleOrderIds (used by orders/quotations pages to detect invoiced orders)
    const slim = searchParams.get('slim') === '1'
    // ?orderIds=a,b,c → 只回传涉及这些订单的发票。配合 slim 用于"这批订单开票了没"，
    // 不必再为判断 20 张单的开票状态而扫全表。
    const orderIdsRaw = searchParams.get('orderIds')?.trim()
    const orderIds = orderIdsRaw ? orderIdsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null
    // ?saleOrder=a,b → 关联销售单号包含任一关键词的发票（20261028 客户需求：发票页按 SO 号搜索）。
    // 发票页列表只加载最近 200 张，SO 号分面若只在前端过滤会漏掉更早的发票，所以命中集合由服务端给
    const saleOrderTerms = (searchParams.get('saleOrder') ?? '').split(',').map(t => t.trim()).filter(Boolean)

    const page = Math.max(1, parseInt(searchParams.get('page') ?? '1', 10))
    const rawPageSize = parseInt(searchParams.get('pageSize') ?? '0', 10)
    const paginated = Number.isFinite(rawPageSize) && rawPageSize > 0
    const pageSize = paginated ? Math.min(200, Math.max(1, rawPageSize)) : 0

    const where: Record<string, unknown> = {}
    if (customerId) where.customerId = customerId
    if (createdFrom || createdTo) {
      const invoiceDate: { gte?: Date; lte?: Date } = {}
      if (createdFrom && /^\d{4}-\d{2}-\d{2}$/.test(createdFrom)) invoiceDate.gte = new Date(`${createdFrom}T00:00:00.000Z`)
      if (createdTo && /^\d{4}-\d{2}-\d{2}$/.test(createdTo)) invoiceDate.lte = new Date(`${createdTo}T23:59:59.999Z`)
      if (invoiceDate.gte || invoiceDate.lte) where.invoiceDate = invoiceDate
    }
    // saleOrderIds 是 String[]，hasSome 命中"这张发票涉及了其中任一订单"
    if (orderIds && orderIds.length > 0) where.saleOrderIds = { hasSome: orderIds }
    if (saleOrderTerms.length > 0) {
      const matchedOrders = await prisma.order.findMany({
        where: { OR: saleOrderTerms.map(t => ({ code: { contains: t, mode: 'insensitive' as const } })) },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
        take: SEARCH_ORDER_LIMIT,
      })
      // 没有任何订单命中 → 必然没有发票命中；用一个不可能的 id 让查询返回空，而不是退化成不过滤
      const soCond = { saleOrderIds: { hasSome: matchedOrders.length > 0 ? matchedOrders.map(o => o.id) : ['__none__'] } }
      // 与 ?orderIds= 同时出现时两者 AND，不互相覆盖
      if (where.saleOrderIds) where.AND = [soCond]
      else Object.assign(where, soCond)
    }

    if (slim) {
      const invoices = await prisma.invoice.findMany({
        where,
        select: { id: true, saleOrderIds: true },
        orderBy: { createdAt: 'desc' },
        // 按 orderIds 精确查时不截断（结果集本来就小）；否则套用安全阀
        take: orderIds ? undefined : FLAT_LIMIT,
      })
      return NextResponse.json(serializeApi(invoices))
    }

    // 分页模式：返回 { data, total, page, pageSize, totalPages }，与 /api/customers 一致
    if (paginated) {
      const [total, invoices] = await Promise.all([
        prisma.invoice.count({ where }),
        prisma.invoice.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ])
      return NextResponse.json(serializeApi({
        data: await attachSaleOrderCodes(invoices),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      }))
    }

    // Legacy：不传 pageSize 仍返回 flat array（保持旧调用方不炸），但受 FLAT_LIMIT 约束
    const invoices = await prisma.invoice.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: FLAT_LIMIT,
    })
    return NextResponse.json(serializeApi(invoices))
  } catch (error) {
    console.error('[GET /api/invoices]', error)
    return apiRouteErrorResponse(error, '获取发票失败')
  }
}

/**
 * POST /api/invoices
 * ── 商业级修复 ─────────────────────────────────────────────────────────
 * 1. 服务端重算金额：subtotalExTax / totalTax / totalIncTax / amountDue 由后端根据 lines 权威计算
 *    前端传入金额仅作参考；与服务端偏差 > €0.01 按服务端为准
 * 2. 事务：发票创建 + 源订单状态更新（saleOrderIds → 该订单的 invoice 外链信息）作为原子事务
 * 3. amountPaid 默认 0；amountDue = totalIncTax
 */
function round2(n: number): number {
  return Math.round(n * 100) / 100
}

interface InboundLine {
  orderLineId?: string
  productId?: string
  productName?: string
  spec?: string
  qty?: number
  quantity?: number
  unitPrice?: number
  taxRate?: number
}

export async function POST(req: Request) {
  return withAuth(req, async (user) => {
    try {
      const data = await req.json()

      // 发票号由服务端发（20261020）：发票页原来传 `INV-${总数+1}`，和订单完成自动生成的草稿发票
      // （INV-##### 数字最大号 + 1）是两套算法，迟早撞号。没传、或传的是 INV-数字 这种序列号，都改由
      // 服务端按数字最大号发；传了别的（如手工录的外部发票号）照用
      const requestedName = String(data.name ?? '').trim().slice(0, 100)
      const autoName = !requestedName || /^INV-\d+$/.test(requestedName)
      const customerId = String(data.customerId ?? '').trim()
      const customerName = String(data.customerName ?? '').trim().slice(0, 200)
      if (!customerId) return NextResponse.json({ error: '客户 ID 不能为空' }, { status: 400 })

      const rawLines = Array.isArray(data.lines) ? data.lines : []
      if (rawLines.length === 0) {
        return NextResponse.json({ error: '发票行不能为空' }, { status: 400 })
      }

      // 服务端重算每一行
      let subtotalExTax = 0
      let totalTax = 0
      const recomputedLines = rawLines.map((raw: InboundLine) => {
        const qty = Number(raw.qty ?? raw.quantity ?? 0)
        const unitPrice = Number(raw.unitPrice ?? 0)
        // taxRate 兼容两种存法：百分数(>1，如 23)归一为小数(0.23)；发票内部一律以小数计税
        const taxRateRaw = Number(raw.taxRate ?? 0)
        const taxRate = taxRateRaw > 1 ? taxRateRaw / 100 : taxRateRaw
        if (!Number.isFinite(qty) || qty <= 0 || qty > 100_000) {
          throw Object.assign(new Error(`发票行数量无效：${raw.productName ?? raw.productId}`), { status: 400 })
        }
        if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 1_000_000) {
          throw Object.assign(new Error(`发票行单价无效：${raw.productName ?? raw.productId}`), { status: 400 })
        }
        if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) {
          throw Object.assign(new Error(`发票行税率无效：${raw.productName ?? raw.productId}`), { status: 400 })
        }
        const exTax = round2(qty * unitPrice)
        const taxAmt = round2(exTax * taxRate)
        const incTax = round2(exTax + taxAmt)
        subtotalExTax += exTax
        totalTax += taxAmt
        return {
          // B-2: 保留前端传入的 orderLineId(若有),供过账按行回写 invoicedQty
          ...(raw.orderLineId ? { orderLineId: String(raw.orderLineId) } : {}),
          productId: String(raw.productId ?? ''),
          productName: String(raw.productName ?? '').trim().slice(0, 200),
          spec: String(raw.spec ?? '').trim().slice(0, 100),
          qty,
          unitPrice,
          taxRate,
          subtotalExTax: exTax,
          taxAmount: taxAmt,
          subtotalIncTax: incTax,
        }
      })
      subtotalExTax = round2(subtotalExTax)
      totalTax = round2(totalTax)
      const totalIncTax = round2(subtotalExTax + totalTax)

      const suppliedOrderIds = Array.isArray(data.saleOrderIds)
        ? data.saleOrderIds.filter((id: unknown): id is string => typeof id === 'string').map((id: string) => id.trim()).filter(Boolean)
        : []
      const saleOrderIds = await invoiceSourceOrderIds(prisma, [{ saleOrderIds: suppliedOrderIds, lines: recomputedLines }])
      const sourceOrders = saleOrderIds.length > 0 ? await prisma.order.findMany({
        where: { id: { in: saleOrderIds } },
        select: { id: true, restaurantId: true, deliveryDate: true },
      }) : []
      if (sourceOrders.some(order => order.restaurantId !== customerId)) {
        return NextResponse.json({ error: '发票关联的销售单必须属于同一客户' }, { status: 400 })
      }
      const deliveryDays = [...new Set(sourceOrders
        .map(order => order.deliveryDate?.toISOString().slice(0, 10))
        .filter((day): day is string => Boolean(day)))]
      if (deliveryDays.length > 1) {
        return NextResponse.json({ error: '一张发票只能包含同一配送日期的销售单，请按配送日期分别开票' }, { status: 400 })
      }
      const invoiceDate = deliveryDays[0]
        ? new Date(`${deliveryDays[0]}T00:00:00.000Z`)
        : new Date()

      // dueDate 未显式传入时按账期天数自动推算（20260826）：此前这里永远是
      // `data.dueDate ?? null`，没有任何调用方会传 dueDate，导致新开的发票
      // dueDate 恒为 null——逾期检测（lib/credit-check.ts）因此从来查不到任何
      // 逾期发票，形同虚设。paymentTerms 优先用调用方传的值，没传则回退客户档案。
      let paymentTerms = typeof data.paymentTerms === 'string' ? data.paymentTerms : undefined
      if (!paymentTerms) {
        const cust = await prisma.customer.findUnique({ where: { id: customerId }, select: { paymentTerm: true } })
        paymentTerms = cust?.paymentTerm ?? 'monthly'
      }
      const dueDate = typeof data.dueDate === 'string' && data.dueDate
        ? data.dueDate
        : computeDueDate(invoiceDate, paymentTerms).toISOString().slice(0, 10)

      // 事务：发票创建 + 回写 OrderLine.invoicedQty = deliveredQty。
      // 自动发号时两人并发可能取到同一个号：撞唯一约束就整笔重来，最多 3 次
      const createOnce = async () => {
        const name = autoName ? await nextInvoiceName(prisma as unknown as InvoiceTx) : requestedName
        return prisma.$transaction(async (tx) => {
          await lockReturnOrders(tx, saleOrderIds)
          await assertReturnsResolved(tx, saleOrderIds)
          await assertDraftInvoiceQuantitiesMatchOrders(tx, saleOrderIds, recomputedLines)
          const created = await tx.invoice.create({
            data: {
              name,
              customerId,
              customerName,
              invoiceDate,
              saleOrderIds,
              lines: recomputedLines as unknown as object,
              subtotalExTax,
              totalTax,
              totalIncTax,
              amountPaid: 0,
              amountDue: totalIncTax,
              status: String(data.status ?? 'DRAFT').toUpperCase() as 'DRAFT',
              paymentTerms,
              dueDate,
            },
          })

          // 回写：开票数量 = 已交货数量(B-2: 优先按发票行 orderLineId 精确到行,回退整单)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await writebackInvoicedQty(tx as any, recomputedLines, saleOrderIds)

          return created
        })
      }
      let invoice: Awaited<ReturnType<typeof createOnce>>
      for (let attempt = 0; ; attempt++) {
        try {
          invoice = await createOnce()
          break
        } catch (e) {
          const dup = (e as { code?: string })?.code === 'P2002'
          if (dup && !autoName) return NextResponse.json({ error: `发票号 ${requestedName} 已存在` }, { status: 409 })
          if (!dup || attempt >= 2) throw e
        }
      }

      await writeLog({
        userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'CREATE', resource: 'invoice', resourceId: invoice.id,
        detail: `创建发票: ${invoice.name}, 金额 €${totalIncTax}`,
      })

      return NextResponse.json(serializeApi(invoice), { status: 201 })
    } catch (error: unknown) {
      const err = error as { status?: number; message?: string }
      if (err.status && err.status >= 400 && err.status < 500) {
        return NextResponse.json({ error: err.message ?? 'Bad Request' }, { status: err.status })
      }
      console.error('[POST /api/invoices]', error)
      return apiRouteErrorResponse(error, '创建发票失败')
    }
  }, { require: 'finance.invoice.create' })
}
