/**
 * 客户门户商品卡片构建 —— 从 GET /api/customer-portal/products 抽出来的共用逻辑
 * ================================================================================
 * 三处消费方共用同一套「商品 + 客户 => 客户专属价卡片」计算，避免各自维护一份
 * resolveCustomerPrice 拼装逻辑（历史上只有 /products 一处，价格公式改了容易漏改别处）：
 *   - GET /products（分页浏览）
 *   - GET /frequently-ordered（常购清单，需要卡片全量字段而不是只有 productId）
 *   - GET /products?ids=（"再来一单"用来核对历史订单里的商品现在还在不在、价格变没变）
 */
import type { PrismaClient, Prisma } from './generated/prisma/client'
import type { OdooPricelist as OdooPricelistType, Product as ProductType, Customer as CustomerType } from './types'
import { resolveCustomerPrice } from './pricing-engine'
import { queryLastSoldPrices } from './server-pricing'
import { toNum, toNumOpt } from './decimal-helpers'
import { lineDescription } from './order-line-description'
import { priceOf, type SaleUomRow, type SaleUomPriceMode } from './sale-uom'

/** 带其它可售单位（箱/包等）才需要查的那部分 include，单独抽出来给三处消费方共用 */
export const CUSTOMER_PRODUCT_SALE_UOM_INCLUDE = {
  where: { active: true },
  orderBy: { factor: 'desc' as const },
  select: {
    uomId: true,
    factor: true,
    isDefault: true,
    priceOverride: true,
    priceMode: true,
    priceDiscountPct: true,
    priceSurcharge: true,
    spec: true,
    uom: { select: { name: true, nameZh: true } },
  },
} as const

export type ProductRowWithUom = Prisma.ProductGetPayload<{
  include: {
    uom: { select: { id: true; name: true; nameZh: true } }
    saleUoms: typeof CUSTOMER_PRODUCT_SALE_UOM_INCLUDE
  }
}>

/**
 * 门户的物理缺货判断：现存量 qtyOnHand <= 0，不分商品类型。是否因此禁止购买，
 * 还要看 Product.websiteAvailability。
 */
export function isPortalOutOfStock(qtyOnHand: unknown): boolean {
  return toNum(qtyOnHand) <= 0
}

export function isPortalSaleBlockedByStock(
  qtyOnHand: unknown,
  websiteAvailability: string | null | undefined,
): boolean {
  return isPortalOutOfStock(qtyOnHand)
    && websiteAvailability === 'STOP_SALE_IF_OUT_OF_STOCK'
}

/**
 * 门户下单前的商品闸门：返回不能下单的商品名，按原因分组。
 * - unavailable：取消了 Can be Sold，或取消了「在客户门户显示」——客户端看不到它，
 *   但购物车（localStorage）里可能还留着之前加进去的
 * - outOfStock：现存量 <= 0 且商品策略为 STOP_SALE_IF_OUT_OF_STOCK
 * 同一商品两者都命中时只算 unavailable，提示里不重复出现。
 */
export function portalOrderBlockers(
  products: ReadonlyArray<{
    name: string
    canBeSold: boolean
    showInPortal: boolean
    qtyOnHand: unknown
    websiteAvailability?: string | null
  }>,
): { unavailable: string[]; outOfStock: string[] } {
  const unavailable: string[] = []
  const outOfStock: string[] = []
  for (const p of products) {
    if (!p.canBeSold || !p.showInPortal) unavailable.push(p.name)
    else if (isPortalSaleBlockedByStock(p.qtyOnHand, p.websiteAvailability)) outOfStock.push(p.name)
  }
  return { unavailable, outOfStock }
}

/** 20260926：客户门户"新品"角标阈值——超过这个天数不再算新品，可按需调整 */
const NEW_PRODUCT_DAYS = 30

export interface CustomerProductCard {
  id: string
  name: string
  nameZh: string | null
  spec: string | null
  images: string[]
  uomId: string | null
  uomName: string | null
  uomNameZh: string | null
  customerTaxRate: number
  customerPrice: number | null
  priceSource: string | null
  pricelistName: string | null
  isSpecialPrice: boolean
  lastPrice: number | null
  internalRef: string | null
  categoryId: string | null
  /** ACTIVE / INACTIVE 等，商品状态快照 —— "再来一单"要靠它判断商品是否还能买 */
  status: string
  /** 缺货且策略为 STOP_SALE_IF_OUT_OF_STOCK 时为 true；作为门户缺货提示和购买拦截 */
  outOfStock: boolean
  /** createdAt 在 NEW_PRODUCT_DAYS 天内 */
  isNew: boolean
  /** 命中带 badgeLabel 的价格表规则时的角标文案，未命中为 null */
  promoLabel: string | null
  /** 命中促销规则时的折前基准价，配合 promoLabel 画划线原价；未命中为 null */
  originalPrice: number | null
  /** 20261026：商品配了多个可售单位（如 CASE + PACK）时才有值，门户用来渲染单位切换器；
   *  只有 1 个单位（含没配 ProductSaleUom、只按基准单位卖）时为 null，UI 不显示切换器，行为与改造前一致 */
  saleUoms: Array<{ uomId: string; uomName: string | null; uomNameZh: string | null; isDefault: boolean; price: number; spec: string | null }> | null
}

/**
 * Some legacy products have their Chinese portal name saved in Sale Description
 * instead of the dedicated websiteName field. Keep values that look like pack
 * specifications (for example 24x75g) in the spec row, and promote plain Chinese
 * names such as “W90钢丝球” to the Chinese-name row until they are explicitly
 * maintained in websiteName.
 */
function isLegacyChinesePortalName(value: string | null | undefined): boolean {
  const text = value?.trim()
  if (!text || !/[\u3400-\u9fff]/.test(text)) return false
  return !/\d\s*(?:kg|g|mg|ml|l|pc|pcs|pkt|case|pack|×|\*)/i.test(text)
}

/**
 * 批量把 Product 行算成客户专属价卡片。products 需带 uom 关联（见 ProductRowWithUom）。
 */
export async function buildCustomerProductCards(
  prisma: PrismaClient,
  customer: CustomerType,
  products: ProductRowWithUom[],
): Promise<CustomerProductCard[]> {
  if (products.length === 0) return []

  const pricelistsDb = await prisma.odooPricelist.findMany()
  const allPricelists: OdooPricelistType[] = pricelistsDb.map((p) => ({
    id: p.id,
    externalId: p.externalId ?? undefined,
    name: p.name,
    currency: p.currency,
    items: (p.items as unknown as OdooPricelistType['items']) ?? [],
    sequence: p.sequence,
    selectable: p.selectable,
    active: p.active,
    updatedAt: p.updatedAt.toISOString(),
  }))

  const productIds = products.map((p) => p.id)
  const lastPrices = await queryLastSoldPrices(prisma, customer.id, productIds)

  return products.map((p) => {
    const productForEngine: ProductType = {
      id: p.id,
      name: p.name,
      variantAttributes: (p.variantAttributes as unknown as ProductType['variantAttributes']) ?? [],
      internalRef: p.internalRef ?? undefined,
      listPrice: toNum(p.listPrice ?? p.price ?? 0),
      standardPrice: toNum(p.standardPrice ?? 0),
      qtyOnHand: toNum(p.qtyOnHand),
      active: p.active,
      categoryId: p.categoryId ?? undefined,
      customerTaxRate: toNumOpt(p.customerTaxRate),
      commissionPrice: toNumOpt(p.commissionPrice),
      images: p.images,
      spec: p.spec ?? undefined,
      price: toNumOpt(p.price),
      stock: toNumOpt(p.qtyOnHand),
      status: (p.status?.toLowerCase() as ProductType['status']) ?? 'active',
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      externalId: p.externalId ?? undefined,
      sequence: p.sequence ?? undefined,
    }

    const lastPrice = lastPrices[p.id]
    const resolution = resolveCustomerPrice(productForEngine, customer, allPricelists, 1, lastPrice)
    const isNew = Date.now() - p.createdAt.getTime() <= NEW_PRODUCT_DAYS * 24 * 60 * 60 * 1000
    const baseUomId = p.uom?.id ?? p.uomId ?? null

    // 商品配了 >1 个可售单位（如 CHICKEN FEET 的 CASE/PACK）才算一遍每个单位各自的客户价，
    // 镶边口径跟内部下单页 computeLinePrice 一致：命中单位限定价格表规则直接用那个价，
    // 否则按 ProductSaleUom.factor/priceMode 从基准单价换算（见 lib/sale-uom.ts priceOf）
    let saleUomCards: CustomerProductCard['saleUoms'] = null
    // 活跃可售单位只剩一个时也要使用它。比如商品基础单位是 CASE，但 CASE 已停用、
    // 仅 LOOSE 可售；若只在多单位时构建卡片，门户会错误回退到商品基础单位 CASE。
    if (p.saleUoms.length > 0) {
      const rows: SaleUomRow[] = p.saleUoms.map((s) => ({
        uomId: s.uomId,
        isDefault: s.isDefault,
        factor: toNum(s.factor),
        priceOverride: toNumOpt(s.priceOverride) ?? null,
        priceMode: s.priceMode as SaleUomPriceMode,
        priceDiscountPct: toNumOpt(s.priceDiscountPct),
        priceSurcharge: toNumOpt(s.priceSurcharge),
      }))
      saleUomCards = p.saleUoms.map((s) => {
        if (s.uomId === baseUomId) {
          return { uomId: s.uomId, uomName: s.uom.name, uomNameZh: s.uom.nameZh, isDefault: s.isDefault, price: resolution.price, spec: s.spec }
        }
        const unitResolution = resolveCustomerPrice(productForEngine, customer, allPricelists, 1, undefined, s.uomId)
        const price = unitResolution.matchedUomId ? unitResolution.price : priceOf(rows, s.uomId, unitResolution.price)
        return { uomId: s.uomId, uomName: s.uom.name, uomNameZh: s.uom.nameZh, isDefault: s.isDefault, price, spec: s.spec }
      })
    }

    const explicitWebsiteName = p.websiteName?.trim() || null
    const legacyChinesePortalName = !explicitWebsiteName && isLegacyChinesePortalName(p.saleDescription)
      ? p.saleDescription?.trim() || null
      : null

    return {
      id: p.id,
      name: p.name,
      nameZh: explicitWebsiteName || legacyChinesePortalName,
      spec: lineDescription({
        name: p.name,
        saleDescription: legacyChinesePortalName ? null : p.saleDescription,
        spec: p.spec,
      }),
      images: p.images,
      uomId: baseUomId,
      uomName: p.uom?.name ?? null,
      uomNameZh: p.uom?.nameZh ?? null,
      customerTaxRate: toNumOpt(p.customerTaxRate) ?? 0,
      customerPrice: resolution.price,
      priceSource: resolution.itemDesc,
      pricelistName: resolution.pricelistName,
      isSpecialPrice: resolution.isSpecialPrice ?? false,
      lastPrice: lastPrice ?? null,
      internalRef: p.internalRef,
      categoryId: p.categoryId ?? null,
      status: p.status ?? 'ACTIVE',
      outOfStock: isPortalSaleBlockedByStock(p.qtyOnHand, p.websiteAvailability),
      isNew,
      promoLabel: resolution.promoLabel ?? null,
      originalPrice: resolution.originalPrice ?? null,
      saleUoms: saleUomCards,
    }
  })
}
