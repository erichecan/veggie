
import { apiRouteErrorResponse } from '@/lib/api-route-error'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { writeLog } from '@/lib/action-log'
import { withAuth } from '@/lib/auth'
import { serializeApi } from '@/lib/api-serializer'
import { buildProductTemplatesWhere, productStockAlertCounts, buildProductTemplatesOrderBy, sortProductIdsByPackSequence, sortProductIdsBySpec } from '@/lib/products-query'

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url)

    // 商品管理列表页(?page=...)：分页/分面/库存告警，where 构造与导出
    // (/api/export/product-templates) 共用同一份 lib/products-query.ts，保证屏幕与导出口径一致。
    // 20260825 合表重构前这条路径在已删除的 GET /api/product-templates 上，现搬回 /api/products。
    if (searchParams.has('page')) {
      const page = Math.max(1, parseInt(searchParams.get('page') ?? '1', 10))
      const rawSize = searchParams.get('pageSize') ?? searchParams.get('limit') ?? '20'
      const limit = Math.min(200, Math.max(1, parseInt(rawSize, 10)))
      const sortDir: 'asc' | 'desc' = searchParams.get('sortDir') === 'desc' ? 'desc' : 'asc'
      const sortKey = searchParams.get('sortKey')
      const [where, alertCounts] = await Promise.all([
        buildProductTemplatesWhere(searchParams),
        productStockAlertCounts(),
      ])
      const productInclude = {
        uom: true,
        // 商品列表页「可售单位」列用的摘要（20260908）：只取徽章渲染需要的字段，
        // 一次 include 查完，不是逐行再查一次 —— 一页 50 个商品，逐行查就是 50 次往返。
        // 只取 active——这一列展示的是"当前能按哪些单位卖"，已停用的单位不该出现在这个提示灯里
        // （详情页/弹窗里改可售单位仍能看到并重新启用它，这里只是列表快速浏览的摘要）。
        saleUoms: {
          where: { active: true },
          orderBy: { sequence: 'asc' as const },
          // spec（20260912）：Product.spec 已废弃清空，商品列表页「Product Spec」列改
          // 显示/编辑默认单位的 ProductSaleUom.spec ——同一份 include 顺带取，不加往返。
          select: { uomId: true, isDefault: true, factor: true, active: true, sequence: true, spec: true, uom: { select: { name: true, nameZh: true } } },
        },
      }

      let total: number
      let products: Awaited<ReturnType<typeof prisma.product.findMany<{ where: typeof where; include: typeof productInclude }>>>
      if (sortKey === 'packSequence' || sortKey === 'spec') {
        // Pack Sequence 列按可售单位的装货顺序值排——Prisma 的 findMany.orderBy 对一对多关系
        // 只支持按 _count 排，_min 不支持（见 lib/products-query.ts 里 sortProductIdsByPackSequence
        // 的注释），只能先拿候选 id 再原始 SQL 聚合排序、分页后按顺序查详情。
        const allCandidates = await prisma.product.findMany({ where, select: { id: true, name: true } })
        const sortedIds = sortKey === 'spec'
          ? await sortProductIdsBySpec(allCandidates, sortDir)
          : await sortProductIdsByPackSequence(allCandidates, sortDir)
        total = sortedIds.length
        const pageIds = sortedIds.slice((page - 1) * limit, (page - 1) * limit + limit)
        const rows = await prisma.product.findMany({ where: { id: { in: pageIds } }, include: productInclude })
        const byId = new Map(rows.map(r => [r.id, r]))
        products = pageIds.map(id => byId.get(id)).filter((r): r is typeof rows[number] => !!r)
      } else {
        const orderBy = buildProductTemplatesOrderBy(sortKey, sortDir)
        ;[total, products] = await Promise.all([
          prisma.product.count({ where }),
          prisma.product.findMany({ where, include: productInclude, orderBy, skip: (page - 1) * limit, take: limit }),
        ])
      }
      const serialized = serializeApi(products)
      return NextResponse.json({
        data: serialized, items: serialized, total, page, pageSize: limit, totalPages: Math.ceil(total / limit),
        alertCounts,
      })
    }

    const statusFilter = searchParams.get('status')?.toUpperCase()
    const search = searchParams.get('search')?.trim()
    // purchasable=1：只给采购模块选品用，只返回 canBePurchased 的商品
    const purchasableOnly = searchParams.get('purchasable') === '1'
    // sellable=1：只给下单/报价单/销售单选品用，只返回 canBeSold 的商品
    const sellableOnly = searchParams.get('sellable') === '1'
    // templateType=PRODUCT：只要实物商品（报废/批次这类只对实物有意义）。
    const templateType = searchParams.get('templateType')?.toUpperCase()
    const where: Record<string, unknown> = {}
    if (statusFilter) where.status = statusFilter as never
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { internalRef: { contains: search, mode: 'insensitive' } },
      ]
    }
    if (purchasableOnly) where.canBePurchased = true
    if (sellableOnly) where.canBeSold = true
    if (templateType) where.type = templateType

    if (searchParams.get('view') === 'warehouse-intake') {
      const unitFields = { name: true, nameZh: true, active: true } as const
      const products = await prisma.product.findMany({
        where,
        orderBy: [{ sequence: 'asc' }, { createdAt: 'desc' }],
        select: {
          id: true, name: true, internalRef: true, category: { select: { name: true } },
          spec: true, unitOfMeasure: true, purchaseUoM: true, purchaseUomId: true,
          uom: { select: unitFields }, purchaseUom: { select: unitFields },
          saleUoms: {
            orderBy: { sequence: 'asc' },
            select: { uomId: true, spec: true, isDefault: true, active: true, uom: { select: unitFields } },
          },
        },
      })
      return NextResponse.json(products.map(product => {
        const units = new Map<string, { name: string; nameZh: string | null }>()
        function addUnit(unit: typeof product.uom, legacyName?: string | null) {
          const name = (unit?.name ?? legacyName)?.trim()
          if (name && unit?.active !== false && !units.has(name)) {
            units.set(name, { name, nameZh: unit?.nameZh ?? null })
          }
        }
        const activeRows = product.saleUoms.filter(row => row.active && row.uom.active)
        // First choice is the product's default unit, including older text-only records.
        addUnit(product.uom, product.unitOfMeasure)
        addUnit(activeRows.find(row => row.isDefault)?.uom ?? null)
        addUnit(product.purchaseUom, product.purchaseUoM)
        for (const row of activeRows) addUnit(row.uom)
        return {
          id: product.id, name: product.name, internalRef: product.internalRef,
          category: product.category?.name,
          purchaseUomSpec: product.saleUoms.find(row => row.uomId === product.purchaseUomId)?.spec?.trim()
            || activeRows.find(row => row.isDefault)?.spec?.trim() || product.spec?.trim() || '',
          units: Array.from(units.values()),
        }
      }))
    }

    // ?slim=1 → 只回选品下拉框真正会用到的字段。
    // 全量版一次 3.5 MB（5,479 个商品 × 全字段），而它被 8+ 个页面在加载时调用，
    // 光是序列化就把单线程的事件循环占住。命名与 /api/customers?slim=1 保持一致。
    // ⛔ 不传 slim 时字段与改造前逐字相同 —— 现有调用方不受影响。
    const slim = searchParams.get('slim') === '1'
    if (slim) {
      const rows = await prisma.product.findMany({
        where,
        orderBy: [{ sequence: 'asc' }, { createdAt: 'desc' }],
        select: {
          id: true, name: true, internalRef: true, spec: true, saleDescription: true,
          listPrice: true, price: true, standardPrice: true, qtyOnHand: true,
          customerTaxRate: true, vendorTaxRate: true, status: true, categoryId: true,
          // 采购单运费分摊要排除 SERVICE 类行（20261017），采购选品下拉得知道商品类型
          type: true,
          // images 留着：实测全库 5,480 条**全是空数组**，总共才 74 KB，
          // 但少了它下单页就没法显示商品图，得为一个字段再开一套接口。
          images: true,
          category: { select: { name: true } },
          uomId: true, uom: { select: { id: true, name: true } },
          purchaseUomId: true, purchaseUom: { select: { id: true, name: true } },
          canBeSold: true, canBePurchased: true,
          // 20261009：同名商品靠这个区分规格（如 10KG/20KG 两袋），
          // 规格挂在按单位维度的 ProductSaleUom，不在 Product.spec（那个字段早清空了）
          // factor：采购运费分摊按基础单位换算要用（20261017）。⛔不能用全局 Uom.factor
          // ——同名 CASE 在不同商品里箱规不同，换算系数是挂在 ProductSaleUom 上的（见 schema 注释）
          saleUoms: { select: { uomId: true, spec: true, isDefault: true, factor: true } },
        },
      })
      const slimResult = rows.map(({ category, uom, purchaseUom, saleUoms, purchaseUomId, ...p }) => ({
        ...p,
        purchaseUomId,
        uomName: uom?.name ?? null,
        // 采购单位名——之前只取了裸 purchaseUomId 没 join 名字，采购单页面拿不到显示文本
        purchaseUomName: purchaseUom?.name ?? null,
        category: category?.name ?? null,
        // 优先取跟采购单位同一个 UOM 的规格，没有就退回默认规格
        purchaseUomSpec: saleUoms.find(su => su.uomId === purchaseUomId)?.spec
          ?? saleUoms.find(su => su.isDefault)?.spec
          ?? null,
        saleUoms: saleUoms.map(su => ({ uomId: su.uomId, factor: su.factor })),
      }))
      return NextResponse.json(serializeApi(slimResult))
    }

    const products = await prisma.product.findMany({
      where,
      orderBy: [{ sequence: 'asc' }, { createdAt: 'desc' }],
      include: {
        category: { select: { name: true } },
        uom: { select: { id: true, name: true } },
        // 20261014：同名商品靠这个区分规格（价格表等页面展示商品名时要带规格），
        // 跟 ?slim=1 分支同一套口径，见上方 20261009 注释
        // 20261025 补 factor/priceMode/priceOverride/priceDiscountPct/priceSurcharge：
        // 价格表列表(Public Cost Price/Sale Price 两列)要按规则自己限定的单位换算显示，
        // 不能恒显示基础单位的值——这几个字段跟 priceOf() 要的 SaleUomRow 形状一致。
        saleUoms: {
          select: {
            uomId: true, spec: true, isDefault: true, factor: true,
            priceMode: true, priceOverride: true, priceDiscountPct: true, priceSurcharge: true,
          },
        },
      },
    })
    const result = products.map(({ category, uom, saleUoms, purchaseUomId, ...p }) => ({
      ...p,
      purchaseUomId,
      uomName: uom?.name ?? null,
      category: category?.name ?? null,
      purchaseUomSpec: saleUoms.find(su => su.uomId === purchaseUomId)?.spec
        ?? saleUoms.find(su => su.isDefault)?.spec
        ?? null,
      // 20261025：之前这里只算出 purchaseUomSpec（采购/箱规那个单位的规格）就把 saleUoms 丢了，
      // 价格表列表想按规则自己限定的单位（item.uomId，可能是罐/袋等非采购单位）显示规格就没数据可查，
      // 导致不管规则限定成哪个单位都显示成箱规（客户反馈：选了 can 列表却还写着 6*2950g 的箱规）。
      // factor/priceMode 等同理：主表格 Public Cost Price/Sale Price 两列同一个商品所有规则
      // 共享基础单位的值，CASE 规则和 PACK 规则显示成一样的价（客户反馈：要分别做一箱和一包的价）。
      saleUoms: saleUoms.map(su => ({
        uomId: su.uomId, spec: su.spec, isDefault: su.isDefault, factor: Number(su.factor) || 1,
        priceMode: su.priceMode, priceOverride: su.priceOverride != null ? Number(su.priceOverride) : null,
        priceDiscountPct: Number(su.priceDiscountPct) || 0, priceSurcharge: Number(su.priceSurcharge) || 0,
      })),
    }))
    return NextResponse.json(serializeApi(result))
  } catch (error) {
    console.error('[GET /api/products]', error)
    return apiRouteErrorResponse(error, '获取商品失败')
  }
}

export async function POST(req: Request) {
  return withAuth(req, async (user) => {
    try {
      // saleUoms 不是 Product 自身字段（关系名同名，直接透传会被 Prisma 当成嵌套写入报错）——
      // 商品详情页新建流程创建后另调 PUT /api/products/[id]/sale-uoms 落库。
      // id/productNo 是数据库生成的，不该由调用方指定——"复制商品"(详情页 handleDuplicate)
      // 把原商品整份字段原样带过来创建新商品，如果不剥掉这两个会直接撞 productNo 的唯一约束，
      // Prisma 抛 P2002 被下面 catch 吞成笼统的 500(20261001 客户反馈复制商品报
      // "Server temporarily unavailable" 定位到的根因)。
      const { saleUoms: _saleUoms, id: _id, productNo: _productNo, ...data } = await req.json()
      if (data.websiteAvailability !== undefined && ![
        'CONTINUE_SALE_IF_OUT_OF_STOCK',
        'STOP_SALE_IF_OUT_OF_STOCK',
      ].includes(String(data.websiteAvailability))) {
        return NextResponse.json({ error: '无效的缺货销售策略' }, { status: 400 })
      }
      const product = await prisma.product.create({
        data: {
          ...data,
          websiteName: data.websiteName == null || String(data.websiteName).trim() === ''
            ? null
            : String(data.websiteName).trim().slice(0, 200),
          status: data.status?.toUpperCase() ?? 'ACTIVE',
          // 商品详情页新建流程的 tmpl.type 是小写('product'/'consu'/'service')，枚举必须大写。
          type: data.type !== undefined ? String(data.type).toUpperCase() : undefined,
          variantAttributes: data.variantAttributes ?? [],
          images: data.images ?? [],
          createdBy: user.name || user.email,
          updatedBy: user.name || user.email,
        },
      })
      await writeLog({ userId: user.userId, userEmail: user.email, userName: user.name,
        action: 'CREATE', resource: 'product', resourceId: product.id,
        detail: `创建商品: ${data.name || '未命名'}` })
      return NextResponse.json(serializeApi(product), { status: 201 })
    } catch (error) {
      console.error('[POST /api/products]', error)
      return apiRouteErrorResponse(error, '创建商品失败')
    }
  }, { require: 'master.product.create' })
}
