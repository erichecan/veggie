import type { GiftPriceSnapshot } from './order-line-gift'
import type { SaleUomPriceMode } from './sale-uom'

// ─── 系统用户 ─────────────────────────────────────────────────────────────────
export type UserRole = 'OPERATOR' | 'RESTAURANT' | 'PICKER' | 'SORTER' | 'DRIVER' | 'BOSS' | 'FINANCE' | 'WAREHOUSE' | 'SALES' | 'EXTERNAL_SALES' | 'DISPATCH' | 'OTHER'

export interface SystemUser {
  id: string
  /** 用户友好的自增编号，仅展示/搜索/导出用（主键仍是 id） */
  userNo: number
  email: string
  name: string
  role: UserRole
  /** 全部角色。列表接口对老数据会回填成 [role]，所以这里不是可选的空数组 */
  roles?: string[]
  isActive: boolean
  /** 自助注册（/register）产生、尚未内部审核通过的账号；管理员手工建号恒为 false */
  pendingApproval?: boolean
  customerId?: string | null
  /** 餐馆账号关联的客户（列表接口附带）；customerId 指向的客户已不存在时也是 null */
  customer?: { id: string; name: string } | null
  /** 上级。数据范围为「本人及下属」的角色靠这条链决定能看到谁的单据 */
  managerId?: string | null
  manager?: { id: string; name: string } | null
  createdAt: string
  updatedAt: string
}

// ─── 商品属性（对应 Odoo product.attribute / product.attribute.value）────────
export interface ProductAttributeValue {
  id: string
  name: string        // e.g. "1kg", "5kg", "BAG", "Loose"
  sequence: number
}

export interface ProductAttribute {
  id: string
  name: string        // e.g. "Weight", "Packaging"
  sequence: number
  values: ProductAttributeValue[]
}

// ─── 商品模板（对应 Odoo product.template）────────────────────────────────────
export type ProductType = 'product' | 'consu' | 'service'
export type ProductStatus = 'draft' | 'active' | 'archived'
export type WebsiteAvailability = 'CONTINUE_SALE_IF_OUT_OF_STOCK' | 'STOP_SALE_IF_OUT_OF_STOCK'

export interface TemplateAttributeLine {
  attributeId: string
  valueIds: string[]   // 勾选了哪些属性值 → 生成变体
}

/** 商品列表页「可售单位」列的摘要行——GET /api/products?page=... 一次 include 带出来，见该路由注释。
 *  跟同一接口里的顶层 `uom` 字段一样保持 Prisma include 的原始嵌套形状，不在服务端拍平，
 *  列表页渲染时跟顶层 uom 用同一套取名逻辑（isEn ? uom.name : uom.nameZh ?? uom.name）。 */
export interface ProductSaleUomSummary {
  uomId: string
  isDefault: boolean
  factor: number
  active: boolean
  /** 装货顺序（ProductSaleUom.sequence，20260907）：数字越小越先装/放最下 */
  sequence: number | null
  /** 该单位的规格说明（20260912）：商品列表页「Product Spec」列改显示/编辑默认单位这个值——
   *  Product.spec（商品级）已废弃清空，规格现在按可售单位各自维护 */
  spec: string | null
  uom: { name: string; nameZh?: string | null }
}

/** GET /api/products/by-sale-unit 的一行——一个可售单位一行（20260912）。
 *  商品级字段（internalRef 只在默认单位行/name/saleDescription/customerTaxRate/
 *  vendorTaxRate/category/qtyOnHand/qtyForecast/sequence）同一商品的所有行理应相同；
 *  单位级字段（spec/uom/salePrice/costPrice/grossWeight/packSequence/
 *  commissionPrice/updatedAt/updatedBy）按各自 ProductSaleUom 行取。
 *  uom/category 保持 Prisma 原始嵌套形状不在服务端拍平，跟 ProductSaleUomSummary
 *  同一套取名逻辑（isEn ? name ?? nameZh : nameZh ?? name），在前端按 locale 解析。
 *  ⚠️ sequence（Product.sequence，商品单据排序）与 packSequence（ProductSaleUom.sequence，
 *  按单位装货顺序）是两个独立字段——客户反馈这页此前只显示后者，混在一起看不出商品本身
 *  的排序位置，20260912 补上前者单独一列。 */
export interface SaleUnitRow {
  rowId: string
  productId: string
  uomId: string | null
  /** 这一行是不是该商品的默认/基础单位——决定是否缩进显示、是否带库存数量 */
  isDefault: boolean
  internalRef?: string | null
  name: string
  saleDescription?: string | null
  /** Product.sequence——商品本身的排序位置，同一商品的所有可售单位行取值相同 */
  sequence: number | null
  spec: string | null
  uom: { name: string; nameZh?: string | null } | null
  /** 商品基础售价 Product.listPrice——只在该商品第一行有值，其余单位行为 null */
  baseSalePrice: number | null
  /** 商品基础成本 Product.standardPrice——同上，只在第一行有值 */
  baseCost: number | null
  /** 按该单位换算/公式得出的展示售价 */
  salePrice: number
  customerTaxRate: number | null
  costPrice: number
  vendorTaxRate: number | null
  /** 有可售单位行时是 ProductSaleUom.grossWeight；没配可售单位的商品是 Product.weight */
  grossWeight: number | null
  qtyOnHand: number | null
  qtyForecast: number | null
  category: { name: string; nameZh?: string | null } | null
  /** ProductSaleUom.sequence——按该可售单位的装货顺序，同一商品的不同单位行可以不同 */
  packSequence: number | null
  commissionPrice: number | null
  updatedAt: string | null
  updatedBy: string | null
}

export interface ProductTemplate {
  id: string
  /** 用户友好的自增编号，仅供内部展示/搜索；不是主键，真正的主键/外键目标仍是 id(cuid) */
  productNo?: number
  name: string
  internalRef?: string
  categoryId?: string
  /** ⛔ 20260912 起废弃：Product.spec 是导入时留下的旧数据，已被 saleDescription(商品说明)
   *  和 ProductSaleUom.spec(按单位的规格，如"6*2kg")取代，全库已清空，不要再往这个字段写。
   *  商品列表页「Product Spec」列改读/写 saleUoms 里默认单位的 spec，见该列注释。 */
  spec?: string
  /** 只在列表分页接口 (?page=...) 里附带；其它 GET 端点不返回 */
  saleUoms?: ProductSaleUomSummary[]
  listPrice: number          // 默认销售单价
  standardPrice: number      // 默认成本价
  customerTaxRate?: number   // 客户税率 0.135 / 0.23 / 0，可为空（未填写）
  type: ProductType
  canBeSold: boolean
  /** 客户门户是否展示 / 能否在门户下单，默认 true（见 schema Product.showInPortal） */
  showInPortal?: boolean
  websiteAvailability?: WebsiteAvailability
  canBePurchased: boolean
  description?: string       // 内部备注
  saleDescription?: string   // 销售描述（打印到报价单）
  images: string[]
  /** @deprecated 合表重构(20260825)后 Product 表无此列，不再持久化，仅历史 mock 数据兼容读取 */
  attributeLines?: TemplateAttributeLine[]
  status: ProductStatus
  createdAt: string
  updatedAt?: string
  // Odoo 对齐
  externalId?: string
  sequence?: number
  weight?: number
  /** 净重（kg），物流/报关/称重用，独立于 weight */
  netWeight?: number
  volume?: number
  commissionPrice?: number
  // Odoo 商品选项
  isPackaging?: boolean
  canBeExpensed?: boolean
  // 计量单位
  /** @deprecated 旧字符串字段，逐步迁移到 uomId，仅保留兼容读取 */
  unitOfMeasure?: string
  /** @deprecated 旧字符串字段，逐步迁移到 purchaseUomId，仅保留兼容读取 */
  purchaseUoM?: string
  uomId?: string
  purchaseUomId?: string
  uomName?: string
  // 库存追踪方式
  tracking?: 'none' | 'lot' | 'serial'
  // 电商
  websitePublished?: boolean
  websiteName?: string
  // Odoo 新增对齐字段
  vendorTaxRate?: number
  forecastQty?: number
  createdBy?: string
  updatedBy?: string
  barcode?: string
  /** 实时在手库存，来自 /api/product-templates 逐行附加，非模型本身字段 */
  qtyOnHand?: number
  /** 库存预警值：qtyOnHand ≤ 此值时触发低库存提醒；≤0（含默认值 0）视为未设置，不参与告警 */
  safetyStockMin?: number
}

// ─── 商品变体（对应 Odoo product.product）────────────────────────────────────
export interface VariantAttributeValue {
  attributeId: string
  attributeName: string
  valueId: string
  valueName: string
}

export interface Product {
  id: string
  /** 自增商品编号(同 ProductTemplate.productNo)，/api/products 原样返回 */
  productNo?: number
  name: string
  variantAttributes: VariantAttributeValue[]   // 空数组 = 单变体（20260825 合表重构后无变体场景，恒为空）

  internalRef?: string
  listPrice?: number
  standardPrice?: number
  qtyOnHand: number
  active: boolean

  categoryId?: string
  customerTaxRate?: number
  commissionPrice?: number
  images: string[]

  // 旧版兼容（保持订单引用正常）
  spec?: string
  /** 按采购单位区分的规格（如 10KG/20KG 两袋同名商品）——来自 ProductSaleUom.spec，
   *  跟上面的 spec（Product.spec）是两张不同的表，那个字段早清空了（见 lib/order-line-description.ts） */
  purchaseUomSpec?: string | null
  /** 20261025：GET /api/products（非分页、非 slim）带的逐单位规格+定价摘要——
   *  价格表规则按自己限定的单位(uomId)取规格/换算 Cost、Sale Price 要用这个，不能恒用
   *  purchaseUomSpec/商品主档的基础单位值（那是采购/箱规那一个单位的，规则限定成别的单位时
   *  用它会显示错单位、或者不同单位的规则在列表里显示成一样的价）。factor/priceMode 等四个
   *  字段跟 lib/sale-uom.ts 的 SaleUomRow 形状一致，可直接喂 priceOf()。完整可售单位配置仍要
   *  另查 /api/products/[id]/sale-uoms，这里只是省一次往返的轻量摘要。 */
  saleUoms?: {
    uomId: string; spec: string | null; isDefault: boolean; factor: number
    priceMode: SaleUomPriceMode; priceOverride: number | null
    priceDiscountPct: number; priceSurcharge: number
  }[]
  price?: number
  stock?: number
  status: ProductStatus
  uomId?: string
  uomName?: string
  createdAt: string
  updatedAt?: string
  externalId?: string
  sequence?: number

  // ↓ 20260825 从 ProductTemplate 并入（合表重构，ProductTemplate 已删）
  type?: ProductType
  canBeSold?: boolean
  showInPortal?: boolean
  websiteAvailability?: WebsiteAvailability
  canBePurchased?: boolean
  description?: string
  saleDescription?: string
  weight?: number
  /** 净重（kg），物流/报关/称重用，独立于 weight */
  netWeight?: number
  volume?: number
  isPackaging?: boolean
  canBeExpensed?: boolean
  purchaseUomId?: string
  /** @deprecated 旧字符串字段，逐步迁移到 uomId，仅保留兼容读取 */
  unitOfMeasure?: string
  /** @deprecated 旧字符串字段，逐步迁移到 purchaseUomId，仅保留兼容读取 */
  purchaseUoM?: string
  tracking?: 'none' | 'lot' | 'serial'
  websitePublished?: boolean
  websiteName?: string
  vendorTaxRate?: number
  forecastQty?: number
  createdBy?: string
  updatedBy?: string
  barcode?: string
  /** 库存预警值：qtyOnHand ≤ 此值时触发低库存提醒；≤0（含默认值 0）视为未设置，不参与告警 */
  safetyStockMin?: number
}

// ─── 商品分类 ─────────────────────────────────────────────────────────────────
export interface ProductCategory {
  parentId?: string | null
  id: string
  name: string
  nameZh?: string
  externalId?: string
}

// ─── 客户专属特殊价格（对应 Odoo 客户专属价格列表 / 手动价格覆盖）─────────────
/**
 * 优先级：specialPrices > pricelistId 对应的价格表规则 > 商品牌价
 * 对应 Odoo 里在价格表中为特定客户设置高优先级固定价格条目的场景。
 */
export interface CustomerSpecialPrice {
  id: string
  /** 关联的商品变体 ID（Product.id） */
  productId: string
  /** 最低数量，≥ 该数量才触发（0 = 始终适用） */
  minQty: number
  /** 固定单价（EUR） */
  fixedPrice: number
  /** 有效期开始（ISO date string，可选） */
  dateStart?: string
  /** 有效期结束（ISO date string，可选） */
  dateEnd?: string
  /** 内部备注 */
  note?: string
}

// ─── 客户定价模式（对应 Odoo 的 price_type 概念）──────────────────────────────
/**
 * multi   — 价格表链 → last price → 牌价，三级回退（75.2% 客户默认值）
 * default — 价格表链 → 牌价，两级回退（不查 last price）
 * last    — 用该客户最近一次购买该商品的实际成交价，与价格表无关
 */
export type CustomerPriceType = 'multi' | 'default' | 'last'

/** 客户挂载的一张价格表 + 优先级（数字越小优先级越高） */
export interface CustomerPricelistLink {
  pricelistId: string
  sequence: number
}

// ─── 客户 ───────────────────────────────────────────────────────────────────
export interface Customer {
  customerNo?: number
  individualOrCompany?: 'individual' | 'company'
  mobile?: string
  id: string
  name: string
  address: string
  phone: string
  email: string
  vatNumber: string
  paymentTerm: 'cash' | 'weekly' | 'monthly'
  creditLimit?: number
  commissionRate?: number
  createdAt: string
  updatedAt?: string
  /** 最后修改人（自由文本，同 Product.updatedBy 的模式，不关联 User 表） */
  updatedBy?: string | null
  isActive?: boolean
  // Odoo 对齐
  externalId?: string
  street?: string
  street2?: string
  city?: string
  zip?: string
  notes?: string
  /** 客户级外部备注（客户可见，打印在报价单/送货单上）；与内部 notes 区分 */
  externalNote?: string
  /** 客户挂载的价格表列表，按 sequence 升序 = 优先级从高到低。第一张命中即用，全部未命中才继续下一级（last price / 牌价） */
  pricelists?: CustomerPricelistLink[]
  /**
   * 定价模式（Odoo price_type）
   * multi = 价格表引擎 | default = 直接牌价 | last = 最近成交价
   * @default 'multi'
   */
  priceType?: CustomerPriceType
  /** 客户专属特殊价格（优先级最高，覆盖价格表规则） */
  specialPrices?: CustomerSpecialPrice[]
  /** 关联业务员用户 ID（写入用） */
  salesUserId?: string | null
  /** Sage 会计系统中的客户编码；仅财务/管理权限接口返回 */
  sageAccount?: string | null
  /** 关联业务员姓名（只读展示，由 API 从 salesUserId 关联展平） */
  salesman?: string
  /** 自由标签（Odoo res.partner.category 简化版） */
  tags?: string[]
  /** 这个 Partner 是否是客户（客户/供应商共用同一张表，Odoo is_customer 语义） */
  isCustomer?: boolean
  /** 这个 Partner 是否是供应商（Odoo is_vendor 语义） */
  isVendor?: boolean
  /** 供应商专属：付款条款（与客户自己的 paymentTerm 是两个字段） */
  supplierPaymentTerm?: string | null
  /** 供应商专属：默认采购税率（小数，如 0.135 表示 13.5%），采购建议页读它兜底默认税率 */
  vendorTaxRate?: number | null
}

// ─── 订单 ───────────────────────────────────────────────────────────────────
export type OrderStatus = 'pending' | 'confirmed' | 'wave_assigned' | 'in_delivery' | 'completed' | 'locked' | 'cancelled'
export type OrderDisplayStatus = OrderStatus | 'picking'
export type PaymentMethod = 'online' | 'cash'

export interface OrderItem {
  /** Canonical source OrderLine id; required when a driver reports a return. */
  orderLineId?: string
  orderId?: string
  productId: string
  productName: string
  spec: string
  /** 行级备注（商品级 note，如"free"赠品/注意事项） */
  note?: string
  price: number
  quantity: number
  subtotal: number
  /** 计量单位 ID，关联 Uom 表 */
  uomId?: string
  /** 计量单位名称快照，如"kg"、"件" */
  uomName?: string
  /** 行级税率：place-order 存百分比（如 13.5），restaurant 存分数（如 0.135）；读取时用 >1 判断 */
  taxRate?: number
  commissionPrice?: number
  /** 已交货数量（Trip 标记送达后回写） */
  deliveredQty?: number
  /** 已开票数量（Invoice 生成时回写） */
  invoicedQty?: number
}

/** 订单行（OrderLine 表）— 与 Order.items JSON 双写 */
export interface OrderLine {
  id: string
  orderId: string
  productId: string
  productName: string
  spec?: string | null
  uomId?: string | null
  uomName?: string | null
  /** 行级备注（商品级 note，如"free"赠品/注意事项），客户可见，打印在明细行下 */
  note?: string | null
  unitPrice: number
  taxRate?: number | null
  orderedQty: number
  deliveredQty: number
  invoicedQty: number
  subtotal: number
  /**
   * 订单内的行序号。⚠️ 实测 77.5% 的多行订单这个值所有行都相同（历史创建路径没给它
   * 分配递增序号），**不要拿它当排序依据** —— 打印排序统一用 productSequence，
   * 见 lib/print/line-sort.ts 与 docs/20260818-print-sequence-and-density-tasks.md
   */
  sequence: number
  /** 商品的 sequence（ProductTemplate.sequence），打印排序次级键用。GET /api/orders/[id] 会带出来 */
  productSequence?: number | null
  /** 装货顺序（ProductSaleUom.sequence），打印排序主键用（20260914，见 lib/print/line-sort.ts）。GET /api/orders/[id] 会带出来 */
  uomSequence?: number | null
  /** 商品件提成单价·下单快照（不下发到下单/报价/销售单详情页，见 PRD 20260703） */
  commissionPrice?: number | null
  /** 该行按下单单位换算后的单位成本（GET /api/orders/[id] 展平自 Product.standardPrice × ProductSaleUom.factor），非 DB 列 */
  cost?: number | null
  /** 单价来源快照：PRICELIST/DEFAULT/LAST/SPECIAL，历史订单为 null */
  priceSourceType?: string | null
  /** 来源明细：PRICELIST 时为命中的价格表名字 */
  priceSourceDetail?: string | null
  /** LAST 来源时，最近一次成交发生的时间 */
  priceSourceDate?: string | null
  /** 赠品标记：true 时不计入销售额/毛利/提成，但仍正常扣库存、正常出现在拣货单 */
  isGift?: boolean
  /**
   * 勾选赠品前的价格快照，用于取消勾选时把单价与来源徽章还原（见 lib/order-line-gift.ts）。
   * ⛔ 前端编辑缓冲区专用，非 DB 列，提交前由 stripGiftSnapshot 剔除。
   */
  preGiftPrice?: GiftPriceSnapshot | null
  createdAt: string
  updatedAt: string
}

export interface Order {
  id: string
  /** 业务编号：D-YYMMDD-NNN（例：D-260424-001，20261008 起固定 D 前缀），历史订单可能是老的创建者缩写格式或为空 */
  code?: string | null
  /** 创建者用户 ID（历史订单可能为空） */
  createdById?: string | null
  /** 创建者姓名快照 */
  createdByName?: string | null
  /** 下单渠道：PORTAL 餐厅自助 / INTERNAL 后台代下 / IMPORT 外部导入 */
  source?: 'PORTAL' | 'INTERNAL' | 'IMPORT'
  restaurantId: string
  restaurantName: string
  items: OrderItem[]
  /** 税前总额（SSOT，= Σ行 subtotal，见 docs/20260701 A-2） */
  totalAmount: number
  /** 税后总额（派生，财务/对账「销售额」用；无行的历史订单退回 totalAmount，见 B-1） */
  totalAmountIncTax?: number
  status: OrderStatus
  /** 销售单列表展示状态：由拣货锁推导，不写回订单业务状态。 */
  displayStatus?: OrderDisplayStatus
  /** API 只读展示元数据：订单是否属于仍锁定且未出发/未完成的配送波次。 */
  isPickingLocked?: boolean
  paymentMethod: PaymentMethod
  createdAt: string
  /** 下单时快照客户的价格表 ID（对应 Odoo sale.order.pricelist_id） */
  pricelistId?: string
  /** 下单时快照客户的定价模式（multi/default/last） */
  priceType?: CustomerPriceType
  /** 内部备注（仅内部可见，不打印在客户单据上） */
  internalNote?: string
  /** 关联业务员姓名（只读展示，用于订单打印与报表） */
  salesman?: string | null
  /** 外部备注（打印在报价单/送货单上，客户可见） */
  externalNote?: string
  /** 第三方送货备注（第三方替我们送货时的具体信息，打印在送货单上） */
  deliveryNote?: string | null
  /** 报价日期 */
  quotationDate?: string
  /** 确认日期 */
  confirmationDate?: string
  /** 交货日期 */
  deliveryDate?: string
  /** 发票日期 */
  invoiceDate?: string
  /** 送货单回收状态：PENDING 未回 / RETURNED 已核销 / ISSUE 有问题待司机核实 */
  returnStatus?: 'PENDING' | 'RETURNED' | 'ISSUE'
  /** 「退回核实」时会计填的问题说明，仅 returnStatus=ISSUE 时有意义 */
  returnIssueNote?: string | null
  /** 配送批次+司机，格式 "1 am BAO" / "2 pm AFZAAL"（旧字段，已弃用，显示改用 deliveryBatchDisplay） */
  deliveryBatch?: string
  /** 调度归属显示（由所属 PickingWave + 实时 DriverSlot 派生，单一真相，SSOT P0-1） */
  deliveryBatchDisplay?: string | null
  /** 关联 DriverSlot ID（下单意向；实际 wave 归属见 deliveryBatchDisplay） */
  driverSlotId?: string | null
  /** 关联 DriverSlot 详情（API include 时返回） */
  driverSlot?: { id: string; batchNum: number; timeOfDay: string; driverName: string } | null
  /** OrderLine 表的关联记录（API include 时返回） */
  lines?: OrderLine[]
  /** 报价单发送时间（PENDING + sentAt → "Quotation Sent"） */
  sentAt?: string | null
  /** 锁定时间（LOCKED 状态时不空） */
  lockedAt?: string | null
  /** 最近一次打印时间（销售单打印追踪） */
  printedAt?: string | null
  /** 最近一次打印人用户 ID */
  printedById?: string | null
  /** 最近一次打印人姓名快照 */
  printedByName?: string | null
  /** 最近一次打印的单据类型：DELIVERY | SALES */
  printType?: string | null
  /** 累计打印次数 */
  printCount?: number
  /** 客户抽成率·下单快照 */
  commissionRate?: number | null
  /** 客户固定辛苦费·下单快照（EUR/单） */
  commissionFixed?: number | null
  /** 每单最终司机提成金额（EUR）——送达时按实送量冻结，结算/财务/利润分析共用此数 */
  driverCommissionTotal?: number | null
  /** 提成冻结时间 */
  commissionFrozenAt?: string | null
  /** 退换货只读角标（源头是 ReturnItem 或 OrderReturn，不在订单页直接改）：'APPROVED' 已退货/'REJECTED' 已拒绝，null 无退货 */
  goodsReturnStatus?: 'PENDING' | 'APPROVED' | 'REJECTED' | null
  /** 退货处置通过时间，goodsReturnStatus=APPROVED 时有值 */
  goodsReturnedAt?: string | null
}

// ─── 订单审计日志 ────────────────────────────────────────────────────────────
export interface OrderAuditLog {
  id: string
  orderId: string
  userId: string
  action: string
  changedFields?: Record<string, { before: unknown; after: unknown }>
  totalBefore?: number
  totalAfter?: number
  createdAt: string
}

// ─── 送货单 ──────────────────────────────────────────────────────────────────
export interface DeliverySlip {
  id: string
  orderId: string
  customerId: string
  customerName: string
  deliveryDate?: string
  createdAt: string
}

// ─── 拣货波次 ────────────────────────────────────────────────────────────────
export type WaveStatus = 'pending' | 'picking' | 'picked' | 'sorting' | 'sorted'

export interface PickingItem {
  productId: string
  productName: string
  spec: string
  /** 行级备注（如"15个正常价+5个打折处理"），拣货时需要醒目提示 */
  note?: string
  image: string
  requiredQty: number
  pickedQty: number
  restaurants: string[]
  done: boolean
  /** 计量单位名称快照，如 "kg"、"件"、"箱" */
  uomName?: string
}

export interface PickingZone {
  name: string
  items: PickingItem[]
}

export interface PickingWave {
  id: string
  name?: string
  orderIds: string[]
  zones: PickingZone[]
  status: WaveStatus
  createdAt: string
  waveDate?: string
  waveNumber?: number
  waveType?: string
  driverSlotId?: string
  driverName?: string
  dispatchedAt?: string | null
  completedAt?: string | null
}

// ─── 配送行程 ────────────────────────────────────────────────────────────────
export type TripStatus = 'pending' | 'pending_assignment' | 'verifying' | 'in_progress' | 'completed'

export interface ReturnItem {
  returnKind?: string
  approvedQuantity?: number | null

  /// 稳定的单条记录 id（20260922 补），仓库核实/销售审核靠它精确定位这一条，
  /// 不再只靠 productId+status 匹配——同一商品在不同时间报告两次时，
  /// 后者匹配会误命中前一条。历史遗留记录（此字段上线前提交的）没有 id，
  /// 相关接口对缺 id 的旧记录仍按 productId+status 兜底匹配。
  id?: string
  /** Original array positions for deep links to historical Trip JSON rows. */
  _sourceStopIndex?: number
  _sourceArrayIndex?: number
  productId: string
  orderLineId?: string
  orderId?: string
  sourceTripId?: string
  productName: string
  actualReturnedProductName?: string
  actualReturnedProductId?: string
  warehouseAcceptedQuantity?: number | null
  quantity: number
  photo?: string
  unitPrice?: number
  refundMode?: 'pct' | 'fixed'
  refundPct?: number
  refundAmount?: number
  refundNote?: string
  /// WAREHOUSE_PENDING（20260922 新增）= 司机刚上报，待仓库核实实物；仓库核实通过后
  /// 转 PENDING_REVIEW 才进入现有销售/运营审核队列。此前已存在的记录不受影响——
  /// 没有回填迁移，各调用点缺失时仍按 `?? 'PENDING_REVIEW'` 兜底（如
  /// `app/[locale]/classic/operator/inventory/_components/ReturnsBoard.tsx` 的 `flattenTripReturns()`）
  status?: 'WAREHOUSE_PENDING' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SETTLED'
  restaurantId?: string
  restaurantName?: string
  tripId?: string
  createdAt?: string
  approvedAt?: string
  settledAt?: string
  reason?: string
  actionType?: 'return' | 'exchange'
  /// 审批通过时必填：货物去向。SELLABLE=可再售(回补库存)，SCRAP=报废(计入损耗)。审批前为空
  disposition?: 'SELLABLE' | 'SCRAP'
  /// 报废去向对应的批次消耗，便于批次追溯反查
  scrapLotId?: string
  /// 仓库核实（20260922）：次日仓库工作人员核对实物是否真的在车上、与纸质单是否一致
  warehouseVerifiedById?: string
  warehouseVerifiedByName?: string
  warehouseVerifiedAt?: string
  warehouseNote?: string
  /// 司机手写签名确认已上报（20260922），与客户签收（TripRestaurant.signature）是两回事
  driverSignature?: string
  driverSignedAt?: string
  /// 换货场景关联的新开订单 id（20260922 拍板：换货一律新开单，不在本记录里维护第二套商品明细）
  exchangeOrderId?: string
  /// 补报场景专用备注（20261028，退换货补全 M3）：司机补报几天前发生的退换货时，
  /// 说明"为什么现在才报"，跟 reason（退换货本身的原因）彻底分开，不混在一起
  lateReportNote?: string
}

/** Shared driver/manual return ledger. Driver reports have sourceTripId and refund/evidence fields;
 * manual registrations omit those. Both retain the exact original orderLineId. */
export interface OrderReturn {
  reviewOutcome?: string | null
  scrapQuantity?: number | null
  workflowVersion?: number
  returnKind?: string
  approvedQuantity?: number | null
  actualReturnedStockQuantity?: number | null
  scrapReason?: string | null
  sourceTrip?: { id: string; driverName?: string | null; vehiclePlate?: string | null; createdAt: string } | null

  id: string
  orderId: string
  orderLineId?: string | null
  sourceTripId?: string | null
  vehiclePlateSnapshot?: string | null
  driverNameSnapshot?: string | null
  unitPrice?: number | null
  photo?: string | null
  lateReportNote?: string | null
  refundMode?: 'pct' | 'fixed' | null
  refundPct?: number | null
  refundAmount?: number | null
  refundNote?: string | null
  order?: { code: string; restaurantId: string; restaurantName: string }
  orderLine?: { deliveredQty?: number | null } | null
  productId: string
  productName: string
  actualReturnedProductName?: string | null
  actualReturnedProductId?: string | null
  warehouseAcceptedQuantity?: number | null
  quantity: number
  reason?: string
  actionType: 'return' | 'exchange'
  exchangeOrderId?: string
  status: 'WAREHOUSE_PENDING' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SETTLED'
  disposition?: 'SELLABLE' | 'SCRAP'
  warehouseVerifiedById?: string
  warehouseVerifiedByName?: string
  warehouseVerifiedAt?: string
  warehouseNote?: string
  salesNote?: string
  approvedById?: string
  approvedByName?: string
  approvedAt?: string
  registeredById: string
  registeredByName?: string
  createdAt: string
}

export interface TripRestaurant {
  restaurantId: string
  restaurantName: string
  address?: string
  orderIds: string[]
  /** 对应销售单号，顺序与 orderIds 一致 */
  orderCodes?: string[]
  /** Server-stamped start/end times for each sales order in this restaurant stop. */
  orderTimings?: Record<string, { startedAt?: string; endedAt?: string }>
  items: OrderItem[]
  delivered: boolean
  payment?: number
  /** Driver-reported way this stop's actual collection was received. */
  paymentMethod?: 'CASH' | 'ONLINE' | null
  /** Server-derived driver instruction based on the customer's credit limit. */
  collectionInstruction?: 'CASH_ON_DELIVERY' | 'SIGN'
  returns: ReturnItem[]
  pods: string[]
  cargoVerified: boolean
  /**
   * 客户手写电子签名（Sign on Glass），PNG data URI。
   * 与 pods（拍照存证）互补：照片证明货送到了，签名证明客户认可收货。
   * 合同第二条点名此能力，第四条把「司机电子签收」写进验收闭环。
   */
  signature?: string
  /** 签名人姓名，司机现场填写——签名图像本身认不出是谁签的 */
  signerName?: string
  /** 签名时间（ISO 字符串），由服务端在收到签名时打戳，不信客户端时间 */
  signedAt?: string
  /**
   * 签名纠错历史。现场签错（签错人、签错站）时由主管走纠错接口更正，
   * **旧签名归档到这里而不是被覆盖掉**——凭证一旦销毁就没法举证了。
   */
  signatureCorrections?: SignatureCorrection[]
}

/** 一次签名更正的完整留痕 */
export interface SignatureCorrection {
  /** 被替换掉的旧签名（PNG data URI）。作废时同样保留 */
  previousSignature: string
  previousSignerName: string | null
  previousSignedAt: string | null
  /** 更正原因，必填 */
  reason: string
  /** 操作人 */
  correctedBy: string
  correctedByName: string
  /** 服务端时间 */
  correctedAt: string
  /** void = 作废签名回到未签收；replace = 换成新签名 */
  action: 'void' | 'replace'
}

export interface Trip {
  returnIntakes?: Array<{ id: string; customerName: string; productName: string; spec: string; uomLabel: string; quantity: number; status: string }>

  vehiclePlate?: string | null

  id: string
  /** 关联拣货波次（手动创建的行程可为空） */
  waveId?: string
  /** 行程名称，如"上午 · 王师傅 · 4家餐馆" */
  name?: string
  /** 配送时段：AM（上午）或 PM（下午） */
  timeSlot?: string
  driverId?: string
  driverName?: string
  departTime?: string
  status: TripStatus
  restaurants: TripRestaurant[]
  totalPayment: number
  createdAt: string
}

// ─── 购物车 ──────────────────────────────────────────────────────────────────
export interface CartItem {
  productId: string
  productName: string
  spec: string
  price: number
  image: string
  quantity: number
  uomId?: string
  uomName?: string
  /** 行级税率（覆盖商品默认税率），如 0.135 / 0.23 / 0；未设置则按商品默认税率计算 */
  taxRate?: number
}

// ─── 采购记录 ────────────────────────────────────────────────────────────────
export interface PurchaseRecord {
  id: string
  productId: string
  productName: string
  spec: string
  quantity: number
  unitCost: number
  supplier: string
  arrivedAt: string
  createdAt: string
}

// ─── 用户角色 ────────────────────────────────────────────────────────────────
export type Role = 'operator' | 'restaurant' | 'picker' | 'sorter' | 'driver' | 'boss' | 'finance' | 'warehouse'

export interface RoleSession {
  role: Role
  id: string
  name: string
}

// ─── Odoo Pricelist（对应 product.pricelist + product.pricelist.item）──────────

/** 价格表条目适用范围，对应 Odoo applied_on */
export type PricelistApplyOn = 'global' | 'category' | 'product' | 'variant'

/** 价格计算方式，对应 Odoo compute_price */
export type PricelistComputeType = 'fixed' | 'percentage' | 'formula'

/** 公式定价基准来源，对应 Odoo base */
export type PricelistFormulaBase = 'list_price' | 'standard_price' | 'pricelist'

export interface OdooPricelistItem {
  id: string
  /** 适用范围 */
  applyOn: PricelistApplyOn
  /** applyOn='product'：对应 product_tmpl_id（ProductTemplate.id） */
  productTemplateId?: string
  /** applyOn='variant'：对应 product_id（Product.id） */
  productVariantId?: string
  /** applyOn='category'：对应 categ_id */
  categoryId?: string
  /** 最小数量 */
  minQty: number
  /** 有效期开始 */
  dateStart?: string
  /** 有效期结束 */
  dateEnd?: string
  /** 计算方式 */
  computeType: PricelistComputeType
  /** fixed: 固定单价 */
  fixedPrice?: number
  /** percentage: 折扣 % (e.g. 10 = 打九折，即减10%) */
  percentDiscount?: number
  /** formula: 基准来源 */
  formulaBase?: PricelistFormulaBase
  /** formulaBase='pricelist': 嵌套价格表 ID */
  basedOnPricelistId?: string
  /** formula: 折扣 % (e.g. 5 = 减5%) */
  priceDiscount?: number
  /** formula: 额外加价（€） */
  priceSurcharge?: number
  /** formula: 最低利润（€） */
  priceMinMargin?: number
  /** formula: 最高利润（€） */
  priceMaxMargin?: number
  /** formula: 四舍五入精度 */
  roundingMethod?: number
  /** 排序序号（小的优先） */
  sequence: number
  /** 20260823：仅 applyOn ∈ {product, variant} 时可选填。填了则这条规则只对该商品/变体的这一个
   *  可售单位（ProductSaleUom.uomId）生效；不填 = 对该商品所有可售单位（含基准单位）都生效，与现状一致。
   *  命中单位限定规则后，算出的价格就是该单位的最终价，不再叠加 ProductSaleUom.factor。 */
  uomId?: string
  /** 20260926：客户门户促销角标文案（如"限时8折"）。填了才会在门户显示角标+划线原价；
   *  只建议配合 dateStart/dateEnd 一起填——永久生效的规则不该顶着"限时促销"的名义展示。 */
  badgeLabel?: string
  /** 20261017：该条规则是否仍可售。缺省/未设为 true（向后兼容旧数据）；设为 false 时：
   *  下单定价跳过这条规则（继续往下一条/回退牌价，见 lib/pricing-engine.ts matchesItem），
   *  价格表打印/导出也不再列出这一行（见 app/api/pricelists/print/route.ts）。
   *  季节性/运输原因导致某商品暂时不按这张表的价卖，但库存未必为零——不是"删规则"而是"暂停这条规则"。 */
  selectable?: boolean
}

export interface OdooPricelist {
  id: string
  externalId?: string
  name: string
  currency: string      // 'EUR'
  items: OdooPricelistItem[]
  sequence: number
  selectable: boolean
  active: boolean
  updatedAt: string
  /** 创建者用户名/邮箱快照；无可靠历史记录时为 null */
  createdBy?: string | null
  /** 最后更新人（用户名/邮箱快照）；历史上没记录的为 null */
  updatedBy?: string | null
  /** 促销码 */
  promotionalCode?: string
  /** 备注 */
  notes?: string
  /** 网站 */
  website?: string
  /** 国家组 */
  countryGroups?: string[]
}

// ─── 发票 ─────────────────────────────────────────────────────────────────────
export type InvoiceStatus = 'draft' | 'posted' | 'paid' | 'cancelled' | 'superseded'

export interface InvoiceLine {
  productId: string
  /** 商品的 sequence，打印排序次级键用。GET /api/invoices/[id] 回查后附上（JSON 快照里没有） */
  productSequence?: number | null
  /** 装货顺序（ProductSaleUom.sequence），打印排序主键用（20260914）。GET /api/invoices/[id] 回查后附上；
   * 发票行 JSON 快照没存 uomId，只能按 productId 落回该商品基础单位的顺序，非精确匹配 */
  uomSequence?: number | null
  productName: string
  spec: string
  qty: number
  unitPrice: number
  taxRate: number
  subtotalExTax: number
  taxAmount: number
  subtotalIncTax: number
  /**
   * 赠品行（快照自 OrderLine.isGift，20260918）：打印/详情的金额列印 GIFT 而不是 €0.00。
   * 本次改动前开出的发票快照里没有这个键 → undefined，按非赠品渲染。
   */
  isGift?: boolean
}

/**
 * Odoo 迁移进来的老发票行（20260718 那次一次性导入，见
 * `scripts/import-odoo-invoices-20260718.ts`）：按**订单**汇总，一张订单一行，
 * 没有商品明细。生产库 14.8 万张历史发票用的都是这个形状。
 *
 * 现在线上两条开票路径（`POST /api/invoices`、`lib/invoice-from-order.ts`）写的
 * 仍然是 InvoiceLine（商品明细），所以库里是两种结构混存——读的一方必须判型。
 */
export interface InvoiceOrderLine {
  orderId: string
  orderCode: string
  amount: number
}

/** 判型：拿到一行发票明细时，先问它是不是「按订单」的那种 */
export function isInvoiceOrderLine(
  line: InvoiceLine | InvoiceOrderLine,
): line is InvoiceOrderLine {
  return 'orderCode' in line && !('productName' in line)
}

export interface Invoice {
  id: string
  name: string
  invoiceDate?: string
  customerId: string
  customerName: string
  saleOrderIds: string[]
  /** 列表接口附带：关联销售单的订单号，顺序同 saleOrderIds（20261028） */
  saleOrderCodes?: string[]
  lines: Array<InvoiceLine | InvoiceOrderLine>
  subtotalExTax: number
  totalTax: number
  totalIncTax: number
  amountPaid: number
  /** 贷记单抵扣合计（20261014 L1） */
  amountCredited?: number
  amountDue: number
  writeOffAmount?: number
  status: InvoiceStatus
  paymentTerms: 'cash' | 'weekly' | 'monthly'
  /** 详情接口附带：贷记单抵扣明细（负数 = 撤销） */
  creditAllocations?: Array<{
    id: string
    amount: number
    kind?: string
    reversalOfId?: string | null
    createdAt: string
    createdBy?: string | null
    note?: string | null
    creditNote?: { id: string; name: string } | null
  }>
  dueDate?: string
  createdAt: string
  postedAt?: string
  paidAt?: string
}

// ─── 库存移动 ─────────────────────────────────────────────────────────────────
export type StockMoveType = 'in' | 'out' | 'adjustment' | 'return' | 'scrap'

export interface StockMove {
  id: string
  productId: string
  productName: string
  type: StockMoveType
  qty: number
  note?: string
  sourceType?: string | null
  sourceId?: string | null
  sourceRef?: string | null
  createdAt: string
}

// ─── 整体 Store ───────────────────────────────────────────────────────────────
export interface AppStore {
  productTemplates: ProductTemplate[]
  products: Product[]                    // variants
  productCategories: ProductCategory[]
  productAttributes: ProductAttribute[]
  customers: Customer[]
  orders: Order[]
  waves: PickingWave[]
  trips: Trip[]
  purchases: PurchaseRecord[]
  invoices: Invoice[]
  stockMoves: StockMove[]
  roleSession: RoleSession | null
  odooLists: OdooPricelist[]
}

export interface BackupJob {
  id: string
  status: 'running' | 'success' | 'failed'
  triggerType: 'AUTO' | 'MANUAL'
  triggeredBy: string | null
  gcsPath: string | null
  sizeBytes: number | null
  errorMessage: string | null
  startedAt: string
  finishedAt: string | null
}
