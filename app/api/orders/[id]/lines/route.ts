
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { withAuth, userHasPermission } from '@/lib/auth'
import { writeLog } from '@/lib/action-log'
import { resolveOrderLines } from '@/lib/server-pricing'
import { assertOrderNotPickLocked, WavePickLockedError } from '@/lib/wave-pick-lock'
import { UNSET_UOM_LABEL } from '@/lib/sale-uom'
import { findInvalidLineUom } from '@/lib/sale-uom-server'
import { syncOrderStock } from '@/lib/order-stock'

/**
 * POST /api/orders/:id/lines
 * 追加单行商品到订单，并重算订单合计。
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withAuth(req, async (user) => {
    try {
      const { id } = await params
      const body = await req.json()

      const order = await prisma.order.findUnique({
        where: { id },
        select: { id: true, code: true, status: true, restaurantId: true, pricelistId: true, priceType: true },
      })
      if (!order) {
        return NextResponse.json({ error: '订单不存在' }, { status: 404 })
      }

      const lockedStatuses = ['LOCKED', 'CANCELLED', 'COMPLETED']
      if (lockedStatuses.includes(order.status)) {
        return NextResponse.json({ error: '该订单状态不允许修改明细' }, { status: 403 })
      }
      await assertOrderNotPickLocked(id)

      const {
        productId,
        productName,
        uomId,
        uomName,
        unitPrice,
        orderedQty,
        taxRate,
        sequence,
        isGift,
      } = body

      const productToAdd = await prisma.product.findUnique({
        where: { id: String(productId) },
        select: { name: true, canBeSold: true },
      })
      if (productToAdd?.canBeSold === false) {
        return NextResponse.json(
          { error: `商品「${productToAdd.name}」已下架，不可加入订单` },
          { status: 400 },
        )
      }

      // 多单位销售：追加的这行是新行，恒校验单位合法（锚点单位或已启用的
      // ProductSaleUom）——「Sellable」开关的服务端兜底，见 lib/sale-uom.ts。
      const uomError = await findInvalidLineUom([{
        productId: String(productId),
        productName: productName ? String(productName) : productToAdd?.name,
        uomId: uomId ? String(uomId) : null,
      }])
      if (uomError) return NextResponse.json({ error: uomError }, { status: 400 })

      // 服务端权威定价：追加行与下单同一套引擎，前端传的 unitPrice 只作参考，
      // 容差外一律按引擎权威价入库（见 lib/server-pricing.ts 顶部注释）。
      // 本单覆盖：沿用订单已选的 pricelistId/priceType，而非客户档案默认链
      // （否则订单编辑页里选好的 pricelist/priceType 对新追加的行不生效）。
      const { lines: resolvedLines, warnings } = await resolveOrderLines(
        { prisma, restaurantId: order.restaurantId },
        [{
          productId: String(productId),
          productName: productName ? String(productName) : undefined,
          price: unitPrice != null ? Number(unitPrice) : undefined,
          quantity: Number(orderedQty),
          uomId: uomId ? String(uomId) : undefined,
          uomName: uomName ? String(uomName) : undefined,
          taxRate: taxRate != null ? Number(taxRate) : undefined,
        }],
        {
          // null records “inherit the customer's priority chain” on an order.
          // resolveOrderLines treats explicit null as “disable pricelists”, so
          // restore undefined at this call boundary to preserve inheritance.
          pricelistId: order.pricelistId ?? undefined, priceType: order.priceType,
          // 手动改价（台账 X1/X2）：与编辑行同一把闸，否则「改已有行能改、加新行改不了」
          allowManualPrice: userHasPermission(user, 'sales.order.override_price'),
        },
      )
      const resolved = resolvedLines[0]

      // SSOT: 追加行同样要写件提成快照,否则该行提成恒为 null。20260901 起
      // resolveOrderLines 顺带按该行选用单位折算好提成价，不用再单独查一次。
      const commissionPrice = resolved.resolvedCommissionPrice
      // 赠品标记(20260913)：与 PUT /api/orders/[id] 同一条铁律——isGift=true 时
      // 强制单价/小计/提成归零，见 OrderLine.isGift 字段注释。
      const isGiftLine = isGift === true
      const finalUnitPrice = isGiftLine ? 0 : resolved.finalUnitPrice
      const finalSubtotal = isGiftLine ? 0 : resolved.subtotal
      const finalCommissionPrice = isGiftLine ? 0 : commissionPrice

      const newLine = await prisma.orderLine.create({
        data: {
          orderId: id,
          productId,
          productName: resolved.productName,
          isGift: isGiftLine,
          uomId: uomId ?? null,
          // ⛔ 不直接信前端传的 uomName——它是按操作员当时的界面语言现算的中/英文本，
          // 同一个 uomId 会因为不同订单在不同语言环境下追加/编辑，快照出"1公斤"/"1KG"这种
          // 一中一英的不一致文本（20260904 客户反馈：History price 弹窗同一商品的历史行 Unit
          // 列中英文混显，看着像两个不同单位）。改用 resolveOrderLines 按 uomId 解析出的正式
          // 名（resolved.uomName），与 POST /api/orders 新建订单那条路径保持一致。
          uomName: resolved.uomName ?? UNSET_UOM_LABEL,
          unitPrice: finalUnitPrice,
          orderedQty: Number(orderedQty),
          deliveredQty: 0,
          invoicedQty: 0,
          subtotal: finalSubtotal,
          taxRate: taxRate != null ? Number(taxRate) : null,
          sequence: sequence ?? 0,
          commissionPrice: finalCommissionPrice,
          // 采购成本快照(20260902)：该行选用单位下的 Product.standardPrice
          unitCost: resolved.unitCost,
          priceSourceType: resolved.manualOverride ? 'MANUAL' : resolved.resolution.sourceType.toUpperCase(),
          priceSourceDetail: resolved.manualOverride
            ? `手动改价（价格表价 €${resolved.authoritativeUnitPrice.toFixed(2)}）`
            : (resolved.resolution.sourceType === 'pricelist' ? resolved.resolution.pricelistName : null),
          priceSourceDate: resolved.lastPriceDate ?? null,
        },
      })

      const allLines = await prisma.orderLine.findMany({
        where: { orderId: id },
        select: { subtotal: true },
      })
      const newTotal = allLines.reduce((s, l) => s + Number(l.subtotal), 0)
      await prisma.order.update({
        where: { id },
        data: { totalAmount: Math.round(newTotal * 100) / 100 },
      })

      // 已确认的单追加行要占用库存（以前这条路径不扣库存，订单删掉这行时又会「释放」——凭空多出库存）
      await prisma.$transaction(tx => syncOrderStock(tx, id, {
        reason: '追加行占用库存', userId: user.userId, createdBy: user.name ?? user.email,
      }), { maxWait: 10000, timeout: 60000 })

      await writeLog({
        userId: user.userId,
        userEmail: user.email,
        userName: user.name,
        action: 'CREATE',
        resource: 'order',
        resourceId: id,
        // 单价记**落库值** —— 记权威价的话，手动改价/赠品归零后日志与订单行会各说各话
        detail: `追加订单行: ${productName}（数量 ${Number(orderedQty)}，单价 ${finalUnitPrice}`
          + `${isGiftLine ? '，赠品不计销售额/提成' : ''}`
          + `${!isGiftLine && resolved.manualOverride ? `，手动改价，价格表价 ${resolved.authoritativeUnitPrice}` : ''}）`
          + `${warnings.length ? '，警告: ' + warnings.join('; ') : ''}`,
      })

      return NextResponse.json({ ...newLine, pricingWarnings: warnings }, { status: 201 })
    } catch (e) {
      if (e instanceof WavePickLockedError) {
        return NextResponse.json({ error: e.message }, { status: 409 })
      }
      const err = e as { status?: number; message?: string }
      if (err.status && err.status >= 400 && err.status < 500) {
        return NextResponse.json({ error: err.message ?? '请求无效' }, { status: err.status })
      }
      console.error('[POST order line]', e)
      return apiRouteErrorResponse(e, e instanceof Error ? e.message : '添加失败')
    }
  }, { require: 'sales.order.update' })
}
