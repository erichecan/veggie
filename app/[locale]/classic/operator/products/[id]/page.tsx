'use client'
import { useState, useEffect, useRef } from 'react'
import { useRouter, useParams, useSearchParams } from 'next/navigation'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { toast } from 'sonner'
import { apiGet, apiPut, apiPost, apiDelete, apiUpload } from '@/lib/api'
import { NumericInput } from '@/components/ui/numeric-input'
import ChatterFeed from '@/components/shared/chatter-feed'
import SimilarProductAlert from '@/components/shared/similar-product-alert'
import type { ProductTemplate, ProductCategory, Order } from '@/lib/types'
import { categoryPathMap } from '@/lib/category-path'
import {
  validateSaleUomItems, withBaseUomFallback, mapSaleUomApiRows,
  type SaleUomFormRow, type SaleUomApiRow,
} from '@/lib/sale-uom'
import SaleUomsEditor from '@/components/classic/SaleUomsEditor'
import ProductPricelistRules from '@/components/classic/ProductPricelistRules'
import ProductLotMoveDrawer from '@/components/classic/ProductLotMoveDrawer'
import { SearchableDropdown } from '@/components/shared/searchable-dropdown'
import { readProductNavList } from '@/lib/product-nav-list'
import { formatDateTime, formatDateOnly } from '@/lib/format-date'
import { getSession, type UserSession } from '@/lib/session'
import { DatePicker } from '@/components/ui/date-picker'
import { useRefetchOnFocus } from '@/lib/hooks/use-refetch-on-focus'
import { useDraftAutosave } from '@/lib/hooks/use-draft-autosave'
import DraftRestoreBanner from '@/components/shared/DraftRestoreBanner'

interface PriceHistoryEntry {
  value: number
  changedAt: string
  changedBy: string
}

interface PurchaseReceiptEntry {
  supplierName: string | null
  poName: string | null
  supplierRef: string | null
  confirmedAt: string | null
  qty: number
  unitCost: number | null
  bestBefore: string | null
  updatedBy: string | null
  movedAt: string
}

// ── SVG Smart Button Icons ─────────────────────────────────────────────────────
function IconSales() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2 9m12-9l2 9M9 22a1 1 0 100-2 1 1 0 000 2zm6 0a1 1 0 100-2 1 1 0 000 2z"/>
    </svg>
  )
}

function IconLotMove() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7l9-4 9 4-9 4-9-4z M3 7v10l9 4 9-4V7 M12 11v10"/>
    </svg>
  )
}

// ── SmartButton ────────────────────────────────────────────────────────────────
// onClick 可选(20261001)：之前是纯展示的死按钮，客户反馈"Sales 数字应该能点进去看分析"。
// 传了 onClick 就渲染成真正的 <button>(带 hover 反馈)，不传保持原来的纯展示 <div>。
function SmartButton({ icon, value, label, onClick, title }: { icon: React.ReactNode; value: string | number; label: string; onClick?: () => void; title?: string }) {
  const content = (
    <>
      <div className="flex items-center gap-1 text-xs font-semibold" style={{ color: '#875A7B' }}>
        {icon}
        <span>{value}</span>
      </div>
      <span className="text-xs text-gray-500 whitespace-nowrap">{label}</span>
    </>
  )
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title}
        className="flex flex-col items-center gap-0.5 px-4 py-2 rounded border text-center min-w-[90px] hover:bg-purple-50 transition-colors cursor-pointer"
        style={{ borderColor: '#d4b8d0' }}
      >
        {content}
      </button>
    )
  }
  return (
    <div
      className="flex flex-col items-center gap-0.5 px-4 py-2 rounded border text-center min-w-[90px]"
      style={{ borderColor: '#d4b8d0' }}
    >
      {content}
    </div>
  )
}

// ── ReadField ─────────────────────────────────────────────────────────────────
function ReadField({ label, value, wide }: { label: string; value?: React.ReactNode; wide?: boolean }) {
  return (
    <div className={`flex items-start gap-3 min-w-0 ${wide ? 'col-span-2' : ''}`}>
      <span className="text-sm text-gray-500 w-44 flex-shrink-0 pt-0.5">{label}</span>
      <span className="text-sm text-gray-800 flex-1 min-w-0">{value ?? <span className="text-gray-300">—</span>}</span>
    </div>
  )
}

// ── Section ───────────────────────────────────────────────────────────────────
function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-6">
      <h4 className="text-sm font-semibold mb-3 pb-1 border-b border-gray-100" style={{ color: '#875A7B' }}>{title}</h4>
      {children}
    </div>
  )
}

// ── Types ─────────────────────────────────────────────────────────────────────
const TAX_OPTIONS = [
  { value: '0', label: '0%' },
  { value: '0.135', label: '13.5%' },
  { value: '0.23', label: '23%' },
]
const TAX_LABEL: Record<string, string> = { '0': '0%', '0.135': '13.5%', '0.23': '23%' }
const TYPE_OPTIONS = [
  { value: 'product', label: 'Storable Product' },
  { value: 'consu', label: 'Consumable' },
  { value: 'service', label: 'Service' },
]
const TYPE_LABEL: Record<string, string> = { product: 'Storable Product', consu: 'Consumable', service: 'Service' }


export default function ClassicProductDetailPage() {
  const router = useRouter()
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`
  const params = useParams()
  const searchParams = useSearchParams()
  const id = params.id as string
  const isNew = id === 'new'

  const [session, setSession] = useState<UserSession | null>(null)
  useEffect(() => { setSession(getSession()) }, [])

  const [draftId] = useState(() => searchParams.get('draftId') || `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  useEffect(() => {
    if (!isNew) return
    if (searchParams.get('draftId') === draftId) return
    const next = new URLSearchParams(searchParams.toString())
    next.set('draftId', draftId)
    router.replace(`?${next.toString()}`, { scroll: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 上一个/下一个翻页（20261001）：列表页点进来前存的那一页商品 id 顺序，只读一次——
  // 同一趟浏览（prev/next 互相跳转）用的都是同一份，不用每次 id 变了重新去读。
  // 不是从列表页点进来的（直接开链接/刷新页面）navList 是空数组，"1 / —" 原样保留。
  const [navList] = useState(readProductNavList)
  const navIndex = navList.indexOf(id)
  const canGoPrev = navIndex > 0
  const canGoNext = navIndex >= 0 && navIndex < navList.length - 1
  function goToNav(offset: number) {
    const target = navList[navIndex + offset]
    if (target) router.push(`${prefix}/classic/operator/products/${target}`)
  }

  const [tmpl, setTmpl] = useState<ProductTemplate | null>(isNew ? {
    id: 'new',
    name: '',
    internalRef: '',
    listPrice: 0,
    standardPrice: 0,
    customerTaxRate: 0,
    vendorTaxRate: 0,
    type: 'product',
    canBeSold: true,
    showInPortal: true,
    websiteAvailability: 'CONTINUE_SALE_IF_OUT_OF_STOCK',
    canBePurchased: true,
    isPackaging: false,
    canBeExpensed: false,
    images: [],
    status: 'active',
    createdAt: new Date().toISOString(),
    sequence: 0,
    commissionPrice: 0,
    weight: 0,
  } : null)
  const [original, setOriginal] = useState<ProductTemplate | null>(null)
  const [categories, setCategories] = useState<ProductCategory[]>([])
  const [uoms, setUoms] = useState<{ id: string; name: string; nameZh?: string | null; categoryId?: string; factor?: number; type?: string; category?: { name: string } }[]>([])
  const [editMode, setEditMode] = useState(isNew)
  const [saving, setSaving] = useState(false)

  // Smart button stats
  const [soldCount, setSoldCount] = useState(0)
  // 「Lot/Move」智能按钮（20261021 客户需求：在商品页看这个商品的批次 / 库存流水完整信息）
  const [moveCount, setMoveCount] = useState<number | null>(null)
  const [showLotMove, setShowLotMove] = useState(false)
  const [onHandQty, setOnHandQty] = useState(0)
  // 预测库存(20261015 客户反馈)：复用 /api/products/forecast 既有口径(在手+采购在途-待出库)，
  // 不读 Product.forecastQty——那是收货后不更新的死字段
  const [forecastQty, setForecastQty] = useState<number | null>(null)
  // 保质期(20261015 展示 / 20261016 可订正)：展示"最近一批进货"的 Lot.bestBefore，
  // 没有商品级字段；随每次收货变化，从没进过货/没登记过保质期都显示"暂无"。
  // 订正直接改这条 Lot 本身（PUT /api/lots/[id]），不是新开一个商品级字段。
  const [latestBestBefore, setLatestBestBefore] = useState<string | null>(null)
  const [latestLotId, setLatestLotId] = useState<string | null>(null)
  const [bbdEditing, setBbdEditing] = useState(false)
  const [bbdDraft, setBbdDraft] = useState('')
  const [bbdSaving, setBbdSaving] = useState(false)

  // 手动库存调整（针对本商品的库存单元 variant）
  const [variants, setVariants] = useState<{ id: string; name: string; qtyOnHand: number; uomName?: string }[]>([])
  const [showAdjust, setShowAdjust] = useState(false)
  const [adjVariantId, setAdjVariantId] = useState('')
  const [adjDir, setAdjDir] = useState<'in' | 'out'>('in')
  const [adjQty, setAdjQty] = useState('')
  const [adjNote, setAdjNote] = useState('')
  const [adjSubmitting, setAdjSubmitting] = useState(false)

  // 价格历史（20261001 客户反馈 #22）：Sales Price/Cost 各自的变更时间线，弹窗展示
  // 价格 + 改动时间 + 改动人。两个字段共用一次请求(GET /api/products/[id]/price-change-log
  // 一次把两份列表都返回)，懒加载——只在第一次点开任意一个历史按钮时才拉，之后复用。
  const [priceHistoryField, setPriceHistoryField] = useState<'listPrice' | 'standardPrice' | null>(null)
  const [priceHistory, setPriceHistory] = useState<{ listPrice: PriceHistoryEntry[]; standardPrice: PriceHistoryEntry[] } | null>(null)
  const [priceHistoryLoading, setPriceHistoryLoading] = useState(false)
  // Cost 旁的历史改成查"这批货哪个供应商/哪张单/确认日期/数量/经手人"(20261015 客户反馈)，
  // 跟 Sales Price 的字段编辑历史数据源不同，分开一份 state/请求；Sales Price 不变
  const [purchaseReceiptHistory, setPurchaseReceiptHistory] = useState<PurchaseReceiptEntry[] | null>(null)
  const [purchaseReceiptHistoryLoading, setPurchaseReceiptHistoryLoading] = useState(false)
  // 收货历史抽屉自带的小搜索/排序，只作用于这 ≤20 行里，不触后端(20261018 客户要求改抽屉+加排序+加小搜索)
  const [receiptSearch, setReceiptSearch] = useState('')
  const [receiptSortDir, setReceiptSortDir] = useState<'asc' | 'desc'>('desc')

  async function openPriceHistory(field: 'listPrice' | 'standardPrice') {
    setPriceHistoryField(field)
    if (isNew) return
    if (field === 'standardPrice') {
      setReceiptSearch('')
      if (purchaseReceiptHistory || purchaseReceiptHistoryLoading) return
      setPurchaseReceiptHistoryLoading(true)
      try {
        const data = await apiGet<{ history: PurchaseReceiptEntry[] }>(`/api/products/${id}/purchase-receipt-history`)
        setPurchaseReceiptHistory(data.history)
      } catch (e) {
        toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to load receipt history' : '加载收货历史失败'))
      } finally {
        setPurchaseReceiptHistoryLoading(false)
      }
      return
    }
    if (priceHistory || priceHistoryLoading) return
    setPriceHistoryLoading(true)
    try {
      const data = await apiGet<{ listPrice: PriceHistoryEntry[]; standardPrice: PriceHistoryEntry[] }>(`/api/products/${id}/price-change-log`)
      setPriceHistory(data)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to load price history' : '加载价格历史失败'))
    } finally {
      setPriceHistoryLoading(false)
    }
  }

  function startBbdEdit() {
    setBbdDraft(latestBestBefore ? new Date(latestBestBefore).toISOString().slice(0, 10) : '')
    setBbdEditing(true)
  }

  async function saveBbd() {
    if (!latestLotId) return
    setBbdSaving(true)
    try {
      const updated = await apiPut<{ bestBefore: string | null }>(`/api/lots/${latestLotId}`, { bestBefore: bbdDraft || null })
      setLatestBestBefore(updated.bestBefore)
      setBbdEditing(false)
      toast.success(isEn ? 'BBD updated' : 'BBD 已订正')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to save' : '保存失败'))
    } finally {
      setBbdSaving(false)
    }
  }

  // 多单位销售(20260714 试点)：可售单位配置，挂在该商品模板下唯一/主变体 Product 上
  const [primaryProductId, setPrimaryProductId] = useState<string | null>(null)
  const [saleUoms, setSaleUoms] = useState<SaleUomFormRow[]>([])
  const [saleUomsSaving, setSaleUomsSaving] = useState(false)

  // 分类/计量单位是别的 tab 也会改的参考数据；被下单销量统计用的 orders 列表和商品本身
  // 不属于这类"参考数据"，不纳入 fetchReferenceData/焦点刷新，留在 load() 里按原节奏取。
  async function fetchReferenceData() {
    const [cats, uomList] = await Promise.all([
      apiGet<ProductCategory[]>('/api/product-categories'),
      apiGet<{ id: string; name: string; nameZh?: string | null; categoryId?: string; factor?: number; type?: string; category?: { name: string } }[]>('/api/uoms').catch(() => [] as { id: string; name: string; nameZh?: string | null; categoryId?: string; factor?: number; type?: string; category?: { name: string } }[]),
    ])
    const HIDDEN_CATEGORIES = ['Length', 'Time']
    const filteredUoms = uomList.filter(u => !HIDDEN_CATEGORIES.includes(u.category?.name ?? ''))
    setUoms(filteredUoms)
    setCategories(cats)
    // 下拉可选单位要过滤掉 Length/Time；但商品自己已经绑定的基础单位不受这条限制
    // （历史数据里本来就可能是这两类），查自己的单位名字要用没过滤的全量表，否则
    // 命中 Length/Time 的商品 uomName 会显示空白。
    return { filteredUoms, allUoms: uomList }
  }

  async function load() {
    try {
      const [found, { allUoms: uomList }, orders, forecastRows, lots] = await Promise.all([
        isNew ? Promise.resolve(null) : apiGet<ProductTemplate>(`/api/products/${id}`),
        fetchReferenceData(),
        apiGet<Order[]>('/api/orders?include_lines=false'),
        isNew ? Promise.resolve([]) : apiGet<{ productId: string; forecast: number }[]>(`/api/products/forecast?ids=${id}`).catch(() => []),
        isNew ? Promise.resolve([]) : apiGet<{ id: string; bestBefore: string | null; arrivedAt: string }[]>(`/api/lots?productId=${id}&status=ALL&limit=500`).catch(() => []),
      ])
      if (!isNew) {
        if (!found) { router.push(`${prefix}/classic/operator/products`); return }
        const normalized = {
          ...found,
          status: found.status?.toLowerCase() as ProductTemplate['status'] ?? found.status,
          type: found.type?.toLowerCase() as ProductTemplate['type'] ?? found.type,
        }
        setTmpl(normalized)
        setOriginal({ ...normalized })
        let count = 0
        for (const order of orders) {
          const matching = (order.items ?? []).filter(item => item.productId === found.id)
          if (matching.length > 0) count++
        }
        setSoldCount(count)
        apiGet<{ total: number }>(`/api/stock-moves?paged=1&pageSize=1&productId=${encodeURIComponent(found.id)}`)
          .then(r => setMoveCount(r.total))
          .catch(() => setMoveCount(null))
        // 20260825 合表重构：Product 自己就是唯一的库存单元(不再有"模板下多个变体"这层)，
        // 在手库存/库存单元直接取这一条记录，不用再拉全量 /api/products 过滤。
        const qty = Number((found as unknown as { qtyOnHand?: number }).qtyOnHand ?? 0)
        setOnHandQty(qty)
        setForecastQty(forecastRows.find(r => r.productId === found.id)?.forecast ?? null)
        const sortedLots = [...lots].sort((a, b) => new Date(b.arrivedAt).getTime() - new Date(a.arrivedAt).getTime())
        setLatestBestBefore(sortedLots[0]?.bestBefore ?? null)
        setLatestLotId(sortedLots[0]?.id ?? null)
        const uom = uomList.find(u => u.id === found.uomId)
        setVariants([{
          id: found.id, name: found.name, qtyOnHand: qty,
          uomName: (isEn ? (uom?.name ?? uom?.nameZh) : (uom?.nameZh ?? uom?.name)) ?? undefined,
        }])
        setAdjVariantId(found.id)
        setPrimaryProductId(found.id)
        try {
          const rows = await apiGet<SaleUomApiRow[]>(`/api/products/${found.id}/sale-uoms`)
          // 基础单位这一行只在「保存过一次可售单位」之后才会真的落库(见 PUT 路由注释里
          // "提交列表里没有基准单位时自动补一行")——从没保存过的商品，GET 回来的列表里
          // 压根没有它，「基础单位是否可下单」这个开关就没地方挂。withBaseUomFallback 补一份
          // 默认 active:true 的虚拟行，保证这个开关任何时候都在，不用逼用户先随便加一个
          // 额外单位、保存一次才能看到。
          setSaleUoms(withBaseUomFallback(mapSaleUomApiRows(rows), found.uomId))
        } catch { setSaleUoms([]) }
      }
    } catch {
      if (!isNew) router.push(`${prefix}/classic/operator/products`)
    }
  }

  useEffect(() => { load() }, [id])

  // 分类/计量单位在别的 tab 改了之后，切回这个已打开的页面希望看到最新结果
  useRefetchOnFocus([fetchReferenceData])

  // 编辑态内容防抖存本地：切去别的 tab 改参考数据被上面的 hook 自动刷新回来时，
  // 不至于把正在填的内容也一起冲掉——保存成功/放弃编辑后清掉，不是永久草稿。
  type ProductDraft = { tmpl: ProductTemplate; saleUoms: SaleUomFormRow[] }
  const draft = useDraftAutosave<ProductDraft>({
    userId: session?.userId,
    entity: 'product',
    recordKey: isNew ? draftId : id,
    // tmpl 在编辑已有商品时初始为 null（等 load() 回来才有值）；不等它加载好就启用，
    // 会在短暂窗口内把一份空白"新建商品"模板存进这个真实商品 id 的草稿里，把真内容冲掉
    enabled: editMode && !!tmpl,
    data: { tmpl: tmpl as ProductTemplate, saleUoms },
  })
  function restoreDraft() {
    const d = draft.restore()
    if (!d) return
    setTmpl(d.tmpl)
    setSaleUoms(d.saleUoms)
  }

  async function submitAdjust() {
    const vid = adjVariantId || variants[0]?.id
    if (!vid) { toast.error(isEn ? 'This product has no inventory unit to adjust' : '该商品暂无可调整的库存单元'); return }
    const n = Number(adjQty)
    if (!Number.isFinite(n) || n <= 0) { toast.error(isEn ? 'Please enter an adjustment quantity greater than 0' : '请输入大于 0 的调整数量'); return }
    const qty = adjDir === 'in' ? n : -n
    const v = variants.find(x => x.id === vid)
    setAdjSubmitting(true)
    try {
      await apiPost('/api/stock-moves', {
        productId: vid,
        productName: v?.name ?? tmpl?.name ?? (isEn ? 'Product' : '商品'),
        qty,
        type: 'ADJUSTMENT',
        note: adjNote.trim() || (adjDir === 'in' ? (isEn ? 'Manual stock gain' : '手动盘盈') : (isEn ? 'Manual stock loss' : '手动盘亏')),
      })
      toast.success(isEn ? 'Inventory adjusted successfully' : '库存调整成功')
      setShowAdjust(false); setAdjQty(''); setAdjNote(''); setAdjDir('in')
      load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Adjustment failed' : '调整失败'))
    } finally {
      setAdjSubmitting(false)
    }
  }

  function setField<K extends keyof ProductTemplate>(key: K, value: ProductTemplate[K]) {
    setTmpl(prev => prev ? { ...prev, [key]: value } : null)
  }

  // 商品图片上传(20261001 客户反馈点了没反应——之前那个圆形区域只有 cursor:pointer
  // 样式和 title 提示，压根没挂 onClick/没有真正的 <input type="file">，纯摆设)。
  // 复用 components/classic/banner-manager.tsx 同一套：隐藏 file input + apiUpload('/api/upload-image')。
  const imageFileInputRef = useRef<HTMLInputElement>(null)
  const [uploadingImage, setUploadingImage] = useState(false)
  async function handleImageFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadingImage(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      const { url } = await apiUpload<{ url: string }>('/api/upload-image', fd)
      setField('images', [url])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : (isEn ? 'Upload failed' : '上传失败'))
    } finally {
      setUploadingImage(false)
      if (imageFileInputRef.current) imageFileInputRef.current.value = ''
    }
  }

  // ── 可售单位(ProductSaleUom)本地编辑 ──────────────────────────────────────────
  // 行的增删改渲染都在共享组件 components/classic/SaleUomsEditor.tsx 里（20260908 抽取，
  // 商品列表页的可售单位弹窗也用它），这里只留数据获取/保存这两件事。
  async function saveSaleUoms() {
    if (!primaryProductId) return
    if (saleUoms.some(r => !r.uomId)) { toast.error(isEn ? 'Please select a unit for every row' : '请为每一行选择单位'); return }
    const dupes = new Set(saleUoms.map(r => r.uomId))
    if (dupes.size !== saleUoms.length) { toast.error(isEn ? 'Duplicate unit selected' : '同一单位不能重复配置'); return }
    // 基准单位固定用页头选的那个；提交行里没有匹配行时服务端会自动补一行，这里不用先挡
    if (!tmpl?.uomId && saleUoms.length > 0 && saleUoms.filter(r => r.isDefault).length !== 1) {
      toast.error(isEn ? 'Exactly one unit must be default' : '必须且只能有一个默认单位')
      return
    }
    setSaleUomsSaving(true)
    try {
      // 页头 Unit of Measure 是基准单位的唯一入口，但它和这里的保存是两个独立请求；
      // 若用户刚改了还没点主表单 Save，后端这时查到的 product.uomId 还是旧值，会导致
      // 提交的行里没有一行匹配基准单位而报"必须且只能有一个默认单位"。这里先把 uomId
      // 落库，保证后端拿到的基准单位跟页面上看到的一致。
      if (tmpl?.uomId && tmpl.uomId !== original?.uomId) {
        await apiPut(`/api/products/${primaryProductId}`, { uomId: tmpl.uomId })
        setOriginal(prev => (prev ? { ...prev, uomId: tmpl.uomId } : prev))
      }
      const payload = saleUoms.map(r => ({ ...r, isDefault: tmpl?.uomId ? r.uomId === tmpl.uomId : r.isDefault }))
      const rows = await apiPut<SaleUomApiRow[]>(
        `/api/products/${primaryProductId}/sale-uoms`,
        { items: payload },
      )
      setSaleUoms(mapSaleUomApiRows(rows))
      toast.success(isEn ? 'Sellable units saved' : '可售单位已保存')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Save failed' : '保存失败'))
    } finally {
      setSaleUomsSaving(false)
    }
  }

  async function handleSave() {
    if (!tmpl || saving) return
    if (!tmpl.name.trim()) { toast.error(isEn ? 'Product name cannot be empty' : '商品名称不能为空'); return }
    if (isNew) {
      const saleUomsError = validateSaleUomItems(saleUoms)
      if (saleUomsError) { toast.error(saleUomsError); return }
    }
    setSaving(true)
    try {
      if (isNew) {
        const { id: _id, ...fields } = tmpl
        const created = await (await import('@/lib/api')).apiPost<ProductTemplate>('/api/products', {
          ...fields,
          createdAt: new Date().toISOString(),
        })
        // 20260825 合表重构：Product 自己就是唯一的库存单元，创建即是 primaryProductId，
        // 可售单位不再随创建事务一起落库，改成创建成功后单独调一次保存。
        if (saleUoms.length > 0) {
          try {
            await apiPut(`/api/products/${created.id}/sale-uoms`, { items: saleUoms })
          } catch (e) {
            toast.error(e instanceof Error ? e.message : (isEn ? 'Product created, but saving sellable units failed — please retry on the detail page' : '商品已创建，但可售单位保存失败——请到详情页重试'))
          }
        }
        toast.success(isEn ? `Created "${created.name}"` : `已创建「${created.name}」`)
        draft.clearDraft()
        router.push(`${prefix}/classic/operator/products/${created.id}`)
      } else {
        const updated = { ...tmpl, updatedAt: new Date().toISOString() }
        await apiPut(`/api/products/${tmpl.id}`, updated)
        setOriginal({ ...updated })
        setTmpl({ ...updated })
        setEditMode(false)
        draft.clearDraft()
        toast.success(isEn ? `Saved "${updated.name}"` : `已保存「${updated.name}」`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : (isEn ? 'Save failed' : '保存失败'))
    } finally {
      setSaving(false)
    }
  }

  function handleDiscard() {
    draft.clearDraft()
    if (isNew) { router.push(`${prefix}/classic/operator/products`); return }
    if (original) { setTmpl({ ...original }) }
    setEditMode(false)
  }

  // 复制商品(20260902)：整份字段原样带到新商品，只排除 id/时间戳/externalId(有唯一约束)/
  // qtyOnHand(库存是物理状态不是"内容"，新商品该从 0 开始，不带 Lot/StockMove)。
  // 可售单位配置(saleUoms)是关联表，跟 handleSave 的 isNew 分支一样，创建成功后单独 PUT 一次。
  const [duplicating, setDuplicating] = useState(false)
  async function handleDuplicate() {
    if (!tmpl || isNew || duplicating) return
    setDuplicating(true)
    try {
      const { id: _id, productNo: _productNo, createdAt: _createdAt, updatedAt: _updatedAt, externalId: _externalId, qtyOnHand: _qtyOnHand, ...fields } = tmpl
      const created = await apiPost<ProductTemplate>('/api/products', {
        ...fields,
        name: `${tmpl.name} (duplicated)`,
        createdAt: new Date().toISOString(),
      })
      if (saleUoms.length > 0) {
        try {
          await apiPut(`/api/products/${created.id}/sale-uoms`, { items: saleUoms })
        } catch (e) {
          toast.error(e instanceof Error ? e.message : (isEn ? 'Product duplicated, but copying sellable units failed — please retry on the new product page' : '商品已复制，但可售单位复制失败——请到新商品详情页重试'))
        }
      }
      toast.success(isEn ? `Duplicated as "${created.name}"` : `已复制为「${created.name}」`)
      router.push(`${prefix}/classic/operator/products/${created.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to duplicate product' : '复制商品失败'))
    } finally {
      setDuplicating(false)
    }
  }

  // 删除商品(20260904)：仅当这个商品从没在销售/采购里用过才允许——服务端会做真正的
  // 使用检查(DELETE /api/products/[id])，这里只负责二次确认(不可撤销)与失败提示。
  // 客户诉求场景是"复制出来的商品从没用过，想删掉，不想让它一直占着归档列表"。
  const [deleting, setDeleting] = useState(false)
  async function handleDelete() {
    if (!tmpl || isNew || deleting) return
    const ok = window.confirm(
      isEn
        ? `Delete "${tmpl.name}" permanently? This cannot be undone.`
        : `确定永久删除「${tmpl.name}」？此操作不可撤销。`
    )
    if (!ok) return
    setDeleting(true)
    try {
      await apiDelete(`/api/products/${tmpl.id}`)
      toast.success(isEn ? 'Product deleted' : '商品已删除')
      router.push(`${prefix}/classic/operator/products`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to delete product' : '删除商品失败'))
    } finally {
      setDeleting(false)
    }
  }

  // 归档/恢复(20260821)：独立于 Save/Discard 流程，点击即生效，不进编辑态、不需二次确认
  const [archiveToggling, setArchiveToggling] = useState(false)
  async function toggleActive() {
    if (!tmpl || isNew || archiveToggling) return
    const nextStatus: ProductTemplate['status'] = tmpl.status === 'active' ? 'archived' : 'active'
    setArchiveToggling(true)
    try {
      await apiPut(`/api/products/${tmpl.id}`, { status: nextStatus })
      setTmpl(prev => prev ? { ...prev, status: nextStatus } : prev)
      setOriginal(prev => prev ? { ...prev, status: nextStatus } : prev)
      toast.success(
        nextStatus === 'active'
          ? (isEn ? 'Product restored to Active' : '商品已恢复为 Active')
          : (isEn ? 'Product archived' : '商品已归档')
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed to update status' : '状态更新失败'))
    } finally {
      setArchiveToggling(false)
    }
  }

  if (!tmpl) return <div className="p-8 text-gray-400 text-sm">{isEn ? 'Loading...' : '加载中...'}</div>

  // ⛔ 20260819 曾把这里限成"只给纯计量单位选(kg/L/g/mL/件…)"，箱/袋/CASE/BAG
  // 这类容器单位(type=BIGGER)被挡在 Unit of Measure/Purchase UoM 下拉之外。
  // 20260825 查生产库发现这个限制跟实际数据完全脱节：229 个商品名里带"CASE/箱/kg"
  // 这种箱规写法的商品里，227 个的基准单位本来就是 BIGGER 型(CASE/BAG 等)，只有 2 个
  // (含 Broccoli 6KG CASE)例外卡在 KG——容器单位当基准早就是主流用法，不是要挡的例外，
  // 挡新选反而是挡在了正确用法上。改回给全部 uoms，不再按 type 过滤。
  const baseUoms = uoms
  const fieldClass = "w-full h-8 px-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-1 bg-white"
  const focusStyle = { '--tw-ring-color': '#875A7B' } as React.CSSProperties
  const btnBase = "h-8 px-3 text-sm rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 transition-colors"
  const selectedCategory = categories.find(c => c.id === tmpl.categoryId)
  const categoryPaths = categoryPathMap(categories, isEn ? 'name' : 'nameZh')
  const catName = selectedCategory ? (categoryPaths.get(selectedCategory.id) ?? selectedCategory.name).replaceAll(' / ', ' › ') : undefined
  const isActive = tmpl.status === 'active'
  // Active 开关（20260821）：与 Edit/Create、Save/Discard 并排，点击立即生效，不需二次确认
  const activeToggle = !isNew && (
    <button
      type="button"
      onClick={toggleActive}
      disabled={archiveToggling}
      role="switch"
      aria-checked={isActive}
      title={isEn ? (isActive ? 'Click to archive this product' : 'Click to restore this product to Active') : (isActive ? '点击归档该商品' : '点击恢复该商品为 Active')}
      className="h-8 px-2 flex items-center gap-2 text-sm rounded border border-gray-300 bg-white disabled:opacity-50 transition-colors"
    >
      <span className={isActive ? 'text-gray-700' : 'text-gray-400'}>{isEn ? 'Active' : 'Active'}</span>
      <span
        className="relative inline-block w-8 h-4 rounded-full transition-colors"
        style={{ background: isActive ? '#875A7B' : '#d1d5db' }}
      >
        <span
          className="absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform"
          style={{ left: isActive ? '18px' : '2px' }}
        />
      </span>
    </button>
  )

  return (
    <div className="min-h-screen bg-gray-50">
      {/*
        归档警示条（20260819）。
        客户在一个已归档商品上配了半天可售单位，回到报价页却怎么都搜不到它 ——
        下单/报价的选品只取 `status=ACTIVE`，而这个页面照常让人编辑保存，
        全程没有任何提示。事后再解释"它是归档的"，那半天已经白花了。
      */}
      {!isNew && tmpl.status === 'archived' && (
        <div className="px-4 py-2.5 text-sm flex items-center gap-2" style={{ background: '#fdecea', color: '#a33a2a' }}>
          <span>⚠</span>
          <span>
            {isEn
              ? 'This product is ARCHIVED — it will NOT appear when picking products on order / quotation pages. Set the status back to Active to sell it again.'
              : '该商品已归档 —— 下单 / 报价页的选品中不会出现它。要重新销售，请把状态改回 Active。'}
          </span>
        </div>
      )}
      {/* ── 顶部控制栏 ───────────────────────────────────────────────────────── */}
      <div className="bg-white border-b border-gray-200 px-4">
        {/* 面包屑 */}
        <div className="py-2 text-sm flex items-center gap-1 text-gray-500">
          <button onClick={() => router.push(`${prefix}/classic/operator/products`)} className="hover:underline" style={{ color: '#875A7B' }}>
            Product Variants
          </button>
          <span className="text-gray-300 mx-1">›</span>
          <span className="text-gray-800 font-medium">{isNew ? 'New' : (tmpl.name || (isEn ? '(Unnamed)' : '（未命名）'))}</span>
        </div>

        {/* 操作按钮行 */}
        <div className="pb-2 flex items-center gap-2 flex-wrap">
          {editMode ? (
            <>
              <button
                onClick={handleSave}
                disabled={saving}
                className="h-8 px-4 text-sm font-medium text-white rounded transition-colors"
                style={{ background: '#875A7B' }}
              >
                {saving ? 'Saving...' : 'Save'}
              </button>
              <button onClick={handleDiscard} disabled={saving} className={btnBase}>
                Discard
              </button>
              {activeToggle}
            </>
          ) : (
            <>
              <button
                onClick={() => setEditMode(true)}
                className="h-8 px-4 text-sm font-medium text-white rounded"
                style={{ background: '#875A7B' }}
              >
                Edit
              </button>
              <button
                onClick={() => router.push(`${prefix}/classic/operator/products/new`)}
                className={btnBase}
              >
                Create
              </button>
              <button
                onClick={handleDuplicate}
                disabled={duplicating}
                className={`${btnBase} disabled:opacity-50`}
              >
                {duplicating ? 'Duplicating...' : 'Duplicate'}
              </button>
              <button
                onClick={handleDelete}
                disabled={deleting}
                title={isEn
                  ? 'Only allowed when this product has never been used in any sales or purchase record'
                  : '仅当该商品从未在任何销售/采购记录里被使用过才能删除'}
                className="h-8 px-3 text-sm rounded border border-red-300 bg-white text-red-600 hover:bg-red-50 disabled:opacity-50 transition-colors"
              >
                {deleting ? (isEn ? 'Deleting...' : '删除中...') : (isEn ? 'Delete' : '删除')}
              </button>
              {activeToggle}

              {/* 上一个/下一个：navList 为空(不是从列表页点进来的)时原样显示 1 / —，按钮保持禁用 */}
              <div className="flex items-center gap-1 ml-auto text-sm text-gray-500">
                <span>{navIndex >= 0 ? `${navIndex + 1} / ${navList.length}` : '1 / —'}</span>
                <button
                  onClick={() => goToNav(-1)}
                  disabled={!canGoPrev}
                  title={isEn ? 'Previous product' : '上一个商品'}
                  className="w-6 h-6 flex items-center justify-center rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-30"
                >‹</button>
                <button
                  onClick={() => goToNav(1)}
                  disabled={!canGoNext}
                  title={isEn ? 'Next product' : '下一个商品'}
                  className="w-6 h-6 flex items-center justify-center rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-30"
                >›</button>
              </div>
            </>
          )}
        </div>
      </div>

      {editMode && draft.pendingDraft && (
        <div className="mx-4 mt-4">
          <DraftRestoreBanner onRestore={restoreDraft} onDiscard={draft.discard} />
        </div>
      )}

      {/* ── 主内容卡片 ───────────────────────────────────────────────────────── */}
      <div className="m-4 bg-white border border-gray-200 rounded">

        {/* 商品头部 */}
        <div className="p-5 border-b border-gray-100">
          <div className="flex items-start gap-4">
            <div className="flex gap-4 flex-1">
              {/* 图片 */}
              <div
                className="relative w-24 h-24 rounded-full border-2 border-dashed border-gray-300 flex items-center justify-center flex-shrink-0 overflow-hidden bg-gray-50"
                style={{ cursor: editMode && !uploadingImage ? 'pointer' : 'default' }}
                title={editMode ? (isEn ? 'Click to upload image' : '点击上传图片') : undefined}
                onClick={() => { if (editMode && !uploadingImage) imageFileInputRef.current?.click() }}
              >
                {tmpl.images?.[0] ? (
                  <img src={tmpl.images[0]} alt="" className="w-full h-full object-cover" />
                ) : (
                  <svg width="32" height="32" viewBox="0 0 24 24" fill="none" className="text-gray-300">
                    <rect x="3" y="3" width="18" height="18" rx="2" stroke="currentColor" strokeWidth="1.5"/>
                    <circle cx="8.5" cy="8.5" r="1.5" stroke="currentColor" strokeWidth="1.5"/>
                    <path d="M21 15l-5-5L5 21" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                )}
                {uploadingImage && (
                  <div className="absolute inset-0 flex items-center justify-center bg-white/70 text-[10px] text-gray-500">
                    {isEn ? 'Uploading…' : '上传中…'}
                  </div>
                )}
                {editMode && (
                  <input
                    ref={imageFileInputRef}
                    type="file"
                    accept="image/*"
                    onClick={e => e.stopPropagation()}
                    onChange={handleImageFileChange}
                    disabled={uploadingImage}
                    className="hidden"
                  />
                )}
              </div>

              <div className="flex-1">
                {editMode ? (
                  <input
                    value={tmpl.name}
                    onChange={e => setField('name', e.target.value)}
                    placeholder="Product Name"
                    // 20260924 用户反馈：编辑态商品名原来无边框(border-0)，跟旁边一堆有框的字段混在一起
                    // 不够显眼，容易改错商品都没意识到。加个明显的框，不用是黑色，只要够醒目。
                    className="w-full text-xl font-semibold text-gray-900 placeholder-gray-300 border-2 border-gray-400 rounded outline-none focus:border-[#875A7B] bg-white mb-2 px-2 py-1"
                  />
                ) : (
                  <h1 className="text-xl font-semibold text-gray-900 mb-2">{tmpl.name || (isEn ? '(Unnamed)' : '（未命名）')}</h1>
                )}
                {editMode && (
                  <SimilarProductAlert name={tmpl.name} excludeId={isNew ? undefined : tmpl.id} />
                )}
                <div className="flex flex-wrap gap-4">
                  {[
                    { key: 'isPackaging' as const, label: 'Is Packaging' },
                    { key: 'canBeSold' as const, label: 'Can be Sold' },
                    // 只管客户门户：取消后门户里看不到、门户下单被拒，内部下单照常（20261028）
                    { key: 'showInPortal' as const, label: isEn ? 'Show in Customer Portal' : '在客户门户显示' },
                    { key: 'canBePurchased' as const, label: 'Can be Purchased' },
                    { key: 'canBeExpensed' as const, label: 'Can be Expensed' },
                  ].map(({ key, label }) => (
                    <label key={key} className={`flex items-center gap-1.5 text-sm text-gray-700 select-none ${editMode ? 'cursor-pointer' : ''}`}>
                      <input
                        type="checkbox"
                        checked={(tmpl[key] as boolean) ?? false}
                        onChange={e => editMode && setField(key, e.target.checked)}
                        readOnly={!editMode}
                        className="rounded w-3.5 h-3.5"
                        style={{ accentColor: '#875A7B' }}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <div className="mt-3 max-w-xl">
                  <label htmlFor="website-availability" className="block text-sm font-medium text-gray-700">
                    {isEn ? 'Website availability' : '餐馆网站缺货销售策略'}
                  </label>
                  <select
                    id="website-availability"
                    value={tmpl.websiteAvailability ?? 'CONTINUE_SALE_IF_OUT_OF_STOCK'}
                    onChange={event => setField('websiteAvailability', event.target.value as ProductTemplate['websiteAvailability'])}
                    disabled={!editMode}
                    className="mt-1 w-full rounded border border-gray-300 bg-white px-3 py-2 text-sm disabled:bg-gray-50 disabled:text-gray-600"
                  >
                    <option value="CONTINUE_SALE_IF_OUT_OF_STOCK">
                      {isEn ? 'Continue sale if out of stock (default)' : '缺货时继续销售（默认）'}
                    </option>
                    <option value="STOP_SALE_IF_OUT_OF_STOCK">
                      {isEn ? 'Stop sale if out of stock' : '缺货时停止销售'}
                    </option>
                  </select>
                </div>
              </div>
            </div>

            {/* Smart Buttons */}
            {!isNew && (
              <div className="flex flex-wrap gap-2 justify-end flex-shrink-0 max-w-sm">
                <SmartButton
                  icon={<IconLotMove />}
                  value={moveCount ?? '—'}
                  label="Lot/Move"
                  title={isEn ? 'View all lots and stock moves of this product' : '查看这个商品的全部批次和库存流水'}
                  onClick={() => setShowLotMove(true)}
                />
                <SmartButton
                  icon={<IconSales />}
                  value={soldCount}
                  label="Sales"
                  title={isEn ? 'View sales analysis for this product' : '查看这个商品的销售分析'}
                  onClick={() => router.push(
                    `${prefix}/classic/boss/sales-analysis?productId=${tmpl.id}&productName=${encodeURIComponent(tmpl.name)}`
                  )}
                />
              </div>
            )}
          </div>
        </div>

        {/* 内容区：单页分区块 */}
        <div className="px-6 py-5">

          <Section title="Basic Info">
            {editMode ? (
              <div className="grid grid-cols-2 gap-x-12 gap-y-3 w-full">
                {!isNew && (
                  <Row label={isEn ? 'Product No.' : '产品编号'}>
                    <span className="text-sm text-gray-500">{tmpl.productNo ?? '—'}</span>
                  </Row>
                )}
                <Row label="Internal Reference">
                  <input value={tmpl.internalRef ?? ''} onChange={e => setField('internalRef', e.target.value)} className={fieldClass} style={{ ...focusStyle, color: '#875A7B' }} />
                </Row>
                <Row label="Product Type">
                  <select value={tmpl.type} onChange={e => setField('type', e.target.value as ProductTemplate['type'])} className={fieldClass} style={focusStyle}>
                    {TYPE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </Row>
                <Row label="Barcode">
                  <input value={tmpl.barcode ?? ''} onChange={e => setField('barcode', e.target.value || undefined)} className={fieldClass} style={focusStyle} />
                </Row>
                <Row label="Sequence">
                  <NumericInput value={tmpl.sequence ?? 0} onChange={e => setField('sequence', parseInt(e.target.value) || 0)} className={fieldClass} style={focusStyle} />
                </Row>
                <Row label="Product Category">
                  <SearchableDropdown
                    options={[{ value: '', label: '— All —' }, ...categories.map(c => ({ value: c.id, label: (categoryPaths.get(c.id) ?? c.name).replaceAll(' / ', ' › ') }))]}
                    value={tmpl.categoryId ?? ''}
                    onChange={v => setField('categoryId', v || undefined)}
                  />
                </Row>
                {!isNew && (
                  <Row label="BBD">
                    <BbdField
                      isEn={isEn} value={latestBestBefore} editing={bbdEditing} draft={bbdDraft}
                      saving={bbdSaving} canEdit={!!latestLotId}
                      onStartEdit={startBbdEdit} onDraftChange={setBbdDraft}
                      onSave={saveBbd} onCancel={() => setBbdEditing(false)}
                    />
                  </Row>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-x-12 gap-y-2 w-full">
                {!isNew && <ReadField label={isEn ? 'Product No.' : '产品编号'} value={tmpl.productNo} />}
                <ReadField label="Internal Reference" value={tmpl.internalRef ? <span style={{ color: '#875A7B' }}>{tmpl.internalRef}</span> : undefined} />
                <ReadField label="Product Type" value={TYPE_LABEL[tmpl.type] ?? tmpl.type} />
                <ReadField label="Barcode" value={tmpl.barcode} />
                <ReadField label="Sequence" value={tmpl.sequence ?? 0} />
                <ReadField label="Product Category" value={catName} />
                {!isNew && (
                  <ReadField
                    label="BBD"
                    value={
                      <BbdField
                        isEn={isEn} value={latestBestBefore} editing={bbdEditing} draft={bbdDraft}
                        saving={bbdSaving} canEdit={!!latestLotId}
                        onStartEdit={startBbdEdit} onDraftChange={setBbdDraft}
                        onSave={saveBbd} onCancel={() => setBbdEditing(false)}
                      />
                    }
                  />
                )}
              </div>
            )}
          </Section>

          <Section title="Pricing & Tax">
            {editMode ? (
              <div className="grid grid-cols-2 gap-x-12 gap-y-3 w-full">
                <Row label="Sales Price">
                  <div className="flex items-center gap-2 min-w-0">
                    <PriceInput value={tmpl.listPrice} onChange={v => setField('listPrice', v)} />
                    <PriceHistoryButton onClick={() => openPriceHistory('listPrice')} isEn={isEn} />
                  </div>
                </Row>
                <Row label="Cost">
                  <div className="flex items-center gap-2 min-w-0">
                    <PriceInput value={tmpl.standardPrice} onChange={v => setField('standardPrice', v)} />
                    <PriceHistoryButton onClick={() => openPriceHistory('standardPrice')} isEn={isEn} />
                  </div>
                </Row>
                <Row label="Customer Taxes">
                  <select value={String(tmpl.customerTaxRate ?? '')} onChange={e => setField('customerTaxRate', e.target.value ? parseFloat(e.target.value) : undefined)} className={fieldClass} style={focusStyle}>
                    <option value="">— None —</option>
                    {TAX_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </Row>
                <Row label="Vendor Taxes">
                  <select value={String(tmpl.vendorTaxRate ?? '')} onChange={e => setField('vendorTaxRate', e.target.value ? parseFloat(e.target.value) : undefined)} className={fieldClass} style={focusStyle}>
                    <option value="">— None —</option>
                    {TAX_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </Row>
                <Row label="Commission Price">
                  <PriceInput value={tmpl.commissionPrice ?? 0} onChange={v => setField('commissionPrice', v || undefined)} />
                </Row>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-x-12 gap-y-2 w-full">
                <ReadField label="Sales Price" value={
                  <div className="flex items-center gap-2 min-w-0">
                    <span>€{(tmpl.listPrice ?? 0).toFixed(2)}</span>
                    <PriceHistoryButton onClick={() => openPriceHistory('listPrice')} isEn={isEn} />
                  </div>
                } />
                <ReadField label="Cost" value={
                  <div className="flex items-center gap-2 min-w-0">
                    <span>€{(tmpl.standardPrice ?? 0).toFixed(2)}</span>
                    <PriceHistoryButton onClick={() => openPriceHistory('standardPrice')} isEn={isEn} />
                  </div>
                } />
                <ReadField label="Customer Taxes" value={tmpl.customerTaxRate != null ? (TAX_LABEL[String(tmpl.customerTaxRate)] ?? `${(tmpl.customerTaxRate * 100).toFixed(0)}%`) : undefined} />
                <ReadField label="Vendor Taxes" value={tmpl.vendorTaxRate != null ? (TAX_LABEL[String(tmpl.vendorTaxRate)] ?? `${(tmpl.vendorTaxRate * 100).toFixed(0)}%`) : undefined} />
                <ReadField label="Commission Price" value={tmpl.commissionPrice != null ? `€${tmpl.commissionPrice.toFixed(2)}` : undefined} />
              </div>
            )}
          </Section>

          <Section title="Inventory & UoM">
            {!isNew && (
              <div className="mb-4 pb-4 border-b border-gray-100 flex items-center gap-3 flex-wrap">
                <button onClick={() => setShowAdjust(true)} className="px-3 py-1.5 rounded text-sm font-medium text-white" style={{ background: '#875A7B' }}>{isEn ? '+ Manual Stock Adjustment' : '＋ 手动调整库存'}</button>
                <span className="text-xs text-gray-400">{isEn ? `Total on hand ${onHandQty.toFixed(2)}` : `当前在手合计 ${onHandQty.toFixed(2)}`}</span>
                {forecastQty != null && (
                  <span className="text-xs text-gray-400" title={isEn ? 'On hand + inbound POs − unfulfilled sales orders' : '在手 + 采购在途 − 待出库销售单'}>
                    {isEn ? `Forecast Qty ${forecastQty.toFixed(2)}` : `预测库存 ${forecastQty.toFixed(2)}`}
                  </span>
                )}
              </div>
            )}
            {editMode ? (
              <div className="grid grid-cols-2 gap-x-12 gap-y-3 w-full">
                <Row label="Unit of Measure">
                  <div>
                    <select value={tmpl.uomId ?? ''} onChange={e => setField('uomId', e.target.value || undefined)} className={fieldClass} style={focusStyle}>
                      <option value="">{isEn ? '— Select —' : '— 请选择 —'}</option>
                      {baseUoms.map(u => <option key={u.id} value={u.id}>{isEn ? (u.name || u.nameZh) : (u.nameZh ?? u.name)}</option>)}
                    </select>
                    <p className="text-xs text-gray-400 mt-1">
                      {isEn
                        ? 'Pick this based on how the product should appear on the picking list (its Goods Type, set under Settings → Units of Measure) — do not just copy the vendor\'s incoming packing unit.'
                        : '按拣货单希望它出现在哪张表来选（取决于该单位在「设置→计量单位」里配的货物类型），不要直接照抄供应商来货单的包装单位。'}
                    </p>
                    {saleUoms.length > 0 && (
                      <p className="text-xs text-amber-600 mt-1">
                        {isEn
                          ? 'This is the only place to change the base unit. Existing sellable-unit factors below are relative to the OLD base and will not auto-convert — please recheck them after changing.'
                          : '这是唯一能改基准单位的地方。下面「可售单位」各行的系数是相对旧基准算的，不会自动换算，改完请重新核对。'}
                      </p>
                    )}
                  </div>
                </Row>
                <Row label="Purchase UoM">
                  <select value={tmpl.purchaseUomId ?? ''} onChange={e => setField('purchaseUomId', e.target.value || undefined)} className={fieldClass} style={focusStyle}>
                    <option value="">{isEn ? '— Select —' : '— 请选择 —'}</option>
                    {baseUoms.map(u => <option key={u.id} value={u.id}>{isEn ? (u.name || u.nameZh) : (u.nameZh ?? u.name)}</option>)}
                  </select>
                </Row>
                <Row label={isEn ? 'Gross Weight (kg)' : '毛重 Gross Weight (kg)'}>
                  <NumericInput step="0.001" min={0} value={tmpl.weight ?? 0} onChange={e => setField('weight', parseFloat(e.target.value) || undefined)} className={fieldClass} style={focusStyle} />
                </Row>
                {/* 净重与上面的"毛重"（仍是同一个 weight 字段，只是改了名字）是两个独立字段，
                    供物流、报关、称重使用。独立的 grossWeight 字段 20260825 已删除——跟这个
                    字段重复,生产 5482 个商品无一个填过；20260828 客户要求把 weight 的显示名
                    从"默认重量"改成"毛重"，字段本身没变。 */}
                <Row label={isEn ? 'Net Weight (kg)' : '净重 Net Weight (kg)'}>
                  <NumericInput step="0.001" min={0} value={tmpl.netWeight ?? 0} onChange={e => setField('netWeight', parseFloat(e.target.value) || undefined)} className={fieldClass} style={focusStyle} />
                </Row>
                <Row label="Volume (L)">
                  <NumericInput step="0.001" min={0} value={tmpl.volume ?? 0} onChange={e => setField('volume', parseFloat(e.target.value) || undefined)} className={fieldClass} style={focusStyle} />
                </Row>
                <Row label="Tracking">
                  <select value={tmpl.tracking ?? 'none'} onChange={e => setField('tracking', e.target.value as ProductTemplate['tracking'])} className={fieldClass} style={focusStyle}>
                    <option value="none">No Tracking</option>
                    <option value="lot">By Lot</option>
                    <option value="serial">By Serial Number</option>
                  </select>
                </Row>
                <Row label={isEn ? 'Low Stock Alert Threshold' : '库存预警值'}>
                  <div>
                    <NumericInput step="0.001" min={0} value={tmpl.safetyStockMin ?? 0} onChange={e => setField('safetyStockMin', parseFloat(e.target.value) || 0)} className={fieldClass} style={focusStyle} />
                    <p className="text-xs text-gray-400 mt-1">
                      {isEn
                        ? 'When on-hand stock reaches or falls below this number, the product is flagged on the product list and the Inventory page. Leave as 0 to disable the alert for this product.'
                        : '在手库存达到或低于这个数字时，会在商品列表和库存管理页标出来。留 0 表示这个商品不参与库存预警。'}
                    </p>
                  </div>
                </Row>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-x-12 gap-y-2 w-full">
                <ReadField label="Unit of Measure" value={
                  tmpl.uomId
                    ? (() => { const u = uoms.find(u => u.id === tmpl.uomId); return isEn ? (u?.name || u?.nameZh) : (u?.nameZh ?? u?.name) })()
                    : 'Unit(s)'
                } />
                <ReadField label="Purchase UoM" value={
                  tmpl.purchaseUomId
                    ? (() => { const u = uoms.find(u => u.id === tmpl.purchaseUomId); return isEn ? (u?.name || u?.nameZh) : (u?.nameZh ?? u?.name) })()
                    : 'Unit(s)'
                } />
                <ReadField label={isEn ? 'Gross Weight (kg)' : '毛重 Gross Weight (kg)'} value={tmpl.weight != null ? `${tmpl.weight} kg` : undefined} />
                <ReadField label={isEn ? 'Net Weight (kg)' : '净重 Net Weight (kg)'} value={tmpl.netWeight != null ? `${tmpl.netWeight} kg` : undefined} />
                <ReadField label="Volume (L)" value={tmpl.volume != null ? `${tmpl.volume} L` : undefined} />
                <ReadField label="Tracking" value={
                  tmpl.tracking === 'lot' ? 'By Lot' :
                  tmpl.tracking === 'serial' ? 'By Serial Number' : 'No Tracking'
                } />
                <ReadField label={isEn ? 'Low Stock Alert Threshold' : '库存预警值'} value={
                  tmpl.safetyStockMin != null && tmpl.safetyStockMin > 0
                    ? tmpl.safetyStockMin.toFixed(2)
                    : (isEn ? 'Not set' : '未设置')
                } />
                {!isNew && <ReadField label={isEn ? 'Current Stock' : '当前库存'} value={onHandQty.toFixed(2)} />}
                {!isNew && forecastQty != null && (
                  <ReadField
                    label={isEn ? 'Forecast Qty' : '预测库存'}
                    value={<span title={isEn ? 'On hand + inbound POs − unfulfilled sales orders' : '在手 + 采购在途 − 待出库销售单'}>{forecastQty.toFixed(2)}</span>}
                  />
                )}
              </div>
            )}
          </Section>

          {(isNew || primaryProductId) && (
            <Section title={isEn ? 'Sellable Units (multi-UoM pilot)' : '可售单位（多单位销售试点）'}>
              <p className="text-xs text-gray-400 mb-3 max-w-3xl">
                {isEn
                  ? 'Configure the units this product can be sold in. The unit marked "Base" is what stock is counted in — set each other unit\'s factor to how many base units it contains (e.g. a case of 10 packets → 10). Leave the price blank to auto-scale from the base price by that factor.'
                  : '配置这个商品能按哪些单位卖。标为「基础」的那个单位就是库存的计数单位 —— 其余每个单位填「1 个它等于多少个基础单位」（如一箱装 10 包就填 10）。独立售价留空则按系数自动折算。'}
              </p>
              <SaleUomsEditor
                saleUoms={saleUoms}
                onChange={setSaleUoms}
                uoms={uoms}
                baseUomId={tmpl.uomId}
                baseListPrice={tmpl.listPrice}
                baseCommissionPrice={tmpl.commissionPrice ?? null}
                editMode={editMode}
                isEn={isEn}
                onSave={isNew ? handleSave : saveSaleUoms}
                saving={isNew ? saving : saleUomsSaving}
              />
            </Section>
          )}

          <Section title={isEn ? 'Customer Portal Display' : '客户门户显示'}>
            <div className="max-w-3xl">
              <label htmlFor="website-name" className="block text-sm font-medium text-gray-700">
                {isEn ? 'Chinese product name' : '中文商品名称'}
              </label>
              <input
                id="website-name"
                value={tmpl.websiteName ?? ''}
                onChange={event => setField('websiteName', event.target.value)}
                disabled={!editMode}
                maxLength={200}
                placeholder={isEn ? 'Optional name shown below the English name' : '选填，显示在英文商品名下方'}
                className="mt-1 w-full rounded border border-gray-300 bg-white px-3 py-2 text-sm disabled:bg-gray-50 disabled:text-gray-600"
              />
              <p className="mt-1 text-xs text-gray-500">
                {isEn
                  ? 'Shown as the second line on customer portal product cards. Product specification and sales unit are displayed separately.'
                  : '在客户门户商品卡片中显示为第二行；产品规格和销售单位分别显示。'}
              </p>
            </div>
          </Section>

          <Section title="Sale Description">
            {editMode ? (
              <textarea
                value={tmpl.saleDescription ?? ''}
                onChange={e => setField('saleDescription', e.target.value || undefined)}
                placeholder="This note will be printed on sales orders and invoices."
                rows={4}
                className="w-full max-w-3xl border border-gray-300 rounded px-3 py-2 text-sm resize-none focus:outline-none focus:ring-1"
                style={focusStyle}
              />
            ) : (
              <p className="text-sm text-gray-700 whitespace-pre-wrap max-w-3xl">
                {tmpl.saleDescription || <span className="text-gray-300">—</span>}
              </p>
            )}
          </Section>

          <Section title="Internal Notes">
            {editMode ? (
              <textarea
                value={tmpl.description ?? ''}
                onChange={e => setField('description', e.target.value || undefined)}
                placeholder="This note is only for internal purposes."
                rows={3}
                className="w-full max-w-3xl border border-gray-300 rounded px-3 py-2 text-sm resize-none focus:outline-none focus:ring-1 bg-white"
                style={focusStyle}
              />
            ) : (
              <p className="text-sm text-gray-700 whitespace-pre-wrap max-w-3xl">
                {tmpl.description || <span className="text-gray-300">—</span>}
              </p>
            )}
          </Section>

          {!isNew && tmpl.id && (
            <Section title={isEn ? 'Pricelists' : '价格表'}>
              <ProductPricelistRules productId={tmpl.id} prefix={prefix} isEn={isEn} />
            </Section>
          )}

        </div>
      </div>

      {/* ── Chatter ──────────────────────────────────────────────────────────── */}
      <div className="mx-4 mb-4 bg-white border border-gray-200 rounded p-4">
        <h3 className="text-sm font-semibold text-gray-700 pb-3 border-b border-gray-100">{isEn ? 'Activity Log' : '操作日志'}</h3>

        <div className="pt-4">
          <ChatterFeed
            resource="product"
            resourceId={isNew ? undefined : tmpl.id}
            isNew={isNew}
            fallbackCreatedAt={tmpl.createdAt}
            fallbackCreatedBy={tmpl.createdBy ?? 'Administrator'}
          />
        </div>
      </div>

      {showAdjust && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => { if (!adjSubmitting) setShowAdjust(false) }}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md mx-4" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
              <h2 className="text-base font-semibold truncate" style={{ color: '#875A7B' }}>{isEn ? `Manual Stock Adjustment · ${tmpl?.name}` : `手动库存调整 · ${tmpl?.name}`}</h2>
              <button onClick={() => setShowAdjust(false)} className="text-gray-400 hover:text-gray-600 text-lg leading-none shrink-0 ml-2">✕</button>
            </div>
            <div className="px-5 py-4 space-y-4">
              {variants.length > 1 ? (
                <div>
                  <label className="text-xs text-gray-500 block mb-1">{isEn ? 'Inventory Unit *' : '库存单元 *'}</label>
                  <select value={adjVariantId} onChange={e => setAdjVariantId(e.target.value)} className="border border-gray-300 rounded px-3 py-2 text-sm w-full outline-none">
                    <option value="">{isEn ? '— Select Inventory Unit —' : '— 选择库存单元 —'}</option>
                    {variants.map(v => <option key={v.id} value={v.id}>{isEn ? `${v.name} (on hand ${v.qtyOnHand})` : `${v.name}（在手 ${v.qtyOnHand}）`}</option>)}
                  </select>
                </div>
              ) : (
                <div className="text-xs text-gray-500">{isEn ? 'Current on hand: ' : '当前在手：'}{variants[0]?.qtyOnHand ?? onHandQty}{variants[0]?.uomName ? ' ' + variants[0].uomName : ''}</div>
              )}
              <div>
                <label className="text-xs text-gray-500 block mb-1">{isEn ? 'Adjustment Direction *' : '调整方向 *'}</label>
                <div className="flex gap-2">
                  <button onClick={() => setAdjDir('in')} className="flex-1 px-3 py-2 rounded text-sm font-medium border" style={adjDir === 'in' ? { background: '#dcfce7', borderColor: '#16a34a', color: '#15803d' } : { borderColor: '#d1d5db', color: '#6b7280' }}>{isEn ? 'Gain (+ Increase)' : '盘盈（+ 增加）'}</button>
                  <button onClick={() => setAdjDir('out')} className="flex-1 px-3 py-2 rounded text-sm font-medium border" style={adjDir === 'out' ? { background: '#fee2e2', borderColor: '#dc2626', color: '#b91c1c' } : { borderColor: '#d1d5db', color: '#6b7280' }}>{isEn ? 'Loss (− Decrease)' : '盘亏（− 减少）'}</button>
                </div>
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-1">{isEn ? 'Adjustment Quantity *' : '调整数量 *'}</label>
                <input type="number" min="0" step="any" value={adjQty} onChange={e => setAdjQty(e.target.value)} placeholder={isEn ? 'Enter quantity (positive number)' : '输入数量（正数）'} className="border border-gray-300 rounded px-3 py-2 text-sm w-full outline-none" />
                {Number(adjQty) > 0 && (
                  <p className="text-xs text-gray-400 mt-1">
                    {isEn ? 'On hand after adjustment: ' : '调整后在手：'}{(variants.find(v => v.id === (adjVariantId || variants[0]?.id))?.qtyOnHand ?? onHandQty)} → <span className="font-semibold" style={{ color: '#875A7B' }}>{(variants.find(v => v.id === (adjVariantId || variants[0]?.id))?.qtyOnHand ?? onHandQty) + (adjDir === 'in' ? 1 : -1) * Number(adjQty)}</span>
                  </p>
                )}
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-1">{isEn ? 'Reason / Note' : '调整原因 / 备注'}</label>
                <input value={adjNote} onChange={e => setAdjNote(e.target.value)} placeholder={isEn ? 'e.g. count discrepancy, spoilage, opening entry…' : '如：盘点差异、损耗、期初录入…'} className="border border-gray-300 rounded px-3 py-2 text-sm w-full outline-none" />
              </div>
            </div>
            <div className="flex justify-end gap-2 px-5 py-4 border-t border-gray-200">
              <button onClick={() => setShowAdjust(false)} className="px-4 py-2 text-sm rounded border border-gray-300 text-gray-600">{isEn ? 'Cancel' : '取消'}</button>
              <button onClick={submitAdjust} disabled={adjSubmitting} className="px-4 py-2 text-sm rounded text-white font-medium disabled:opacity-50" style={{ background: '#875A7B' }}>{adjSubmitting ? (isEn ? 'Submitting…' : '提交中…') : (isEn ? 'Confirm Adjustment' : '确认调整')}</button>
            </div>
          </div>
        </div>
      )}

      {priceHistoryField === 'listPrice' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setPriceHistoryField(null)}>
          <div
            className="bg-white rounded-xl shadow-2xl w-full mx-4 max-h-[80vh] flex flex-col"
            style={{ maxWidth: '28rem' }}
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 shrink-0">
              <h2 className="text-base font-semibold truncate" style={{ color: '#875A7B' }}>
                {isEn ? `Sales Price History · ${tmpl?.name}` : `销售价历史 · ${tmpl?.name}`}
              </h2>
              <button onClick={() => setPriceHistoryField(null)} className="text-gray-400 hover:text-gray-600 text-lg leading-none shrink-0 ml-2">✕</button>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-4">
              {priceHistoryLoading ? (
                <p className="text-sm text-gray-400">{isEn ? 'Loading…' : '加载中…'}</p>
              ) : (() => {
                const entries = priceHistory?.listPrice ?? []
                if (entries.length === 0) {
                  return (
                    <p className="text-sm text-gray-400">
                      {isEn ? 'No price changes recorded yet.' : '暂无价格变更记录。'}
                    </p>
                  )
                }
                return (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-gray-400 border-b border-gray-100">
                        <th className="pb-2 font-medium">{isEn ? 'Price' : '价格'}</th>
                        <th className="pb-2 font-medium">{isEn ? 'Changed At' : '更新时间'}</th>
                        <th className="pb-2 font-medium">{isEn ? 'Changed By' : '更新人'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {entries.map((e, i) => (
                        <tr key={i} className="border-b border-gray-50 last:border-0">
                          <td className="py-2 font-medium text-gray-800">€{e.value.toFixed(2)}</td>
                          <td className="py-2 text-gray-500">{formatDateTime(e.changedAt)}</td>
                          <td className="py-2 text-gray-500">{e.changedBy}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              })()}
            </div>
          </div>
        </div>
      )}

      {showLotMove && tmpl && (
        <ProductLotMoveDrawer productId={tmpl.id} productName={tmpl.name} isEn={isEn} prefix={prefix} onClose={() => setShowLotMove(false)} />
      )}

      {priceHistoryField === 'standardPrice' && (
        <div className="fixed inset-0 z-50" onClick={() => setPriceHistoryField(null)}>
          <div className="absolute inset-0 bg-black/20" />
          <div
            className="absolute top-0 right-0 h-full w-full sm:w-[680px] max-w-full bg-white shadow-2xl border-l border-gray-200 flex flex-col"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 shrink-0">
              <h2 className="text-base font-semibold truncate" style={{ color: '#875A7B' }}>
                {isEn ? `Receipt History · ${tmpl?.name}` : `收货历史 · ${tmpl?.name}`}
              </h2>
              <button onClick={() => setPriceHistoryField(null)} className="text-gray-400 hover:text-gray-600 text-lg leading-none shrink-0 ml-2">✕</button>
            </div>
            <div className="px-5 py-3 border-b border-gray-100 shrink-0">
              <input
                value={receiptSearch}
                onChange={e => setReceiptSearch(e.target.value)}
                placeholder={isEn ? 'Search supplier / ref / PO / updated by…' : '搜索供应商 / 参考号 / 单号 / 更新人…'}
                className="w-full border border-gray-300 rounded px-3 py-1.5 text-sm outline-none focus:border-[#875A7B]"
              />
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-4">
              {purchaseReceiptHistoryLoading ? (
                <p className="text-sm text-gray-400">{isEn ? 'Loading…' : '加载中…'}</p>
              ) : (() => {
                const all = purchaseReceiptHistory ?? []
                if (all.length === 0) {
                  return (
                    <p className="text-sm text-gray-400">
                      {isEn ? 'No purchase receipts recorded yet.' : '暂无收货记录。'}
                    </p>
                  )
                }
                const term = receiptSearch.trim().toLowerCase()
                const filtered = term
                  ? all.filter(e =>
                      (e.supplierName ?? '').toLowerCase().includes(term) ||
                      (e.supplierRef ?? '').toLowerCase().includes(term) ||
                      (e.poName ?? '').toLowerCase().includes(term) ||
                      (e.updatedBy ?? '').toLowerCase().includes(term),
                    )
                  : all
                const entries = [...filtered].sort((a, b) => {
                  const ta = a.confirmedAt ? new Date(a.confirmedAt).getTime() : 0
                  const tb = b.confirmedAt ? new Date(b.confirmedAt).getTime() : 0
                  return receiptSortDir === 'desc' ? tb - ta : ta - tb
                })
                if (entries.length === 0) {
                  return (
                    <p className="text-sm text-gray-400">
                      {isEn ? 'No matching receipts.' : '没有匹配的记录。'}
                    </p>
                  )
                }
                return (
                  <>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-xs text-gray-400 border-b border-gray-100">
                          <th className="pb-2 pr-3 font-medium">{isEn ? 'Supplier' : '供应商'}</th>
                          <th className="pb-2 pr-3 font-medium">{isEn ? 'Supplier Ref' : '供应商参考号'}</th>
                          <th className="pb-2 pr-3 font-medium text-right">{isEn ? 'Cost' : 'Cost'}</th>
                          <th
                            className="pb-2 pr-3 font-medium cursor-pointer select-none hover:text-gray-600"
                            onClick={() => setReceiptSortDir(d => d === 'desc' ? 'asc' : 'desc')}
                            title={isEn ? 'Click to sort' : '点击排序'}
                          >
                            {isEn ? 'Confirmed On' : '确认日期'} {receiptSortDir === 'desc' ? '↓' : '↑'}
                          </th>
                          <th className="pb-2 pr-3 font-medium">{isEn ? 'BBD' : '保质期'}</th>
                          <th className="pb-2 pr-6 font-medium text-right">{isEn ? 'Qty' : '数量'}</th>
                          <th className="pb-2 font-medium">{isEn ? 'Updated By' : '更新人'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entries.map((e, i) => (
                          <tr key={i} className="border-b border-gray-50 last:border-0">
                            <td className="py-2 pr-3 font-medium text-gray-800">{e.supplierName ?? '—'}{e.poName ? <span className="text-gray-400"> · {e.poName}</span> : null}</td>
                            <td className="py-2 pr-3 text-gray-500">{e.supplierRef ?? '—'}</td>
                            <td className="py-2 pr-3 text-gray-500 text-right">{e.unitCost != null ? `€${e.unitCost.toFixed(2)}` : '—'}</td>
                            <td className="py-2 pr-3 text-gray-500">{e.confirmedAt ? formatDateTime(e.confirmedAt) : '—'}</td>
                            <td className="py-2 pr-3 text-gray-500">{e.bestBefore ? formatDateOnly(e.bestBefore) : '—'}</td>
                            <td className="py-2 pr-6 text-gray-500 text-right">{e.qty.toFixed(2)}</td>
                            <td className="py-2 text-gray-500">{e.updatedBy ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="text-xs text-gray-400 mt-3">
                      {isEn
                        ? 'Supplier/qty/updated-by are blank for receipts recorded before 2026-10-14 (not tracked at the time).'
                        : '2026-10-14 之前的收货记录当时没存供应商/数量/更新人，这几列会是空的，不是 bug。'}
                    </p>
                  </>
                )
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Small helpers ─────────────────────────────────────────────────────────────

// 价格历史入口（20261001 #22）：一个小时钟图标，放在 Sales Price/Cost 输入框或只读值
// 旁边，不占多余空间，hover 有文字提示说明点进去看什么。
function PriceHistoryButton({ onClick, isEn }: { onClick: () => void; isEn: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={isEn ? 'View price change history' : '查看价格变更历史'}
      className="w-6 h-6 flex items-center justify-center rounded text-gray-400 hover:text-[#875A7B] hover:bg-gray-100 transition-colors flex-shrink-0"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="9"/>
        <path d="M12 7v5l3 3"/>
      </svg>
    </button>
  )
}

// BBD（最近一批进货的保质期）：订正的是那一条 Lot.bestBefore 本身，不是商品级字段
// （20261016 客户反馈：原先只读展示，需要能改、要带日历组件）。
function BbdField({ isEn, value, editing, draft, saving, canEdit, onStartEdit, onDraftChange, onSave, onCancel }: {
  isEn: boolean
  value: string | null
  editing: boolean
  draft: string
  saving: boolean
  canEdit: boolean
  onStartEdit: () => void
  onDraftChange: (v: string) => void
  onSave: () => void
  onCancel: () => void
}) {
  if (editing) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <DatePicker value={draft} onChange={onDraftChange} className="border border-gray-300 rounded px-1.5 py-0.5 text-xs" style={{ width: '120px' }} />
        <button type="button" onClick={onSave} disabled={saving} className="text-xs text-blue-600 hover:text-blue-800 disabled:opacity-50">{isEn ? 'Save' : '保存'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="text-xs text-gray-400 hover:text-gray-600">{isEn ? 'Cancel' : '取消'}</button>
      </span>
    )
  }
  return (
    <span className="text-sm text-gray-500" title={isEn ? 'Best-before date of the most recent incoming batch' : '最近一批进货的保质期'}>
      {value ? formatDateOnly(value) : (isEn ? 'None yet' : '暂无')}
      {canEdit && (
        <button type="button" onClick={onStartEdit} className="ml-1.5 text-xs text-gray-400 hover:text-blue-600 underline">{isEn ? 'Edit' : '订正'}</button>
      )}
    </span>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 min-w-0">
      <span className="text-sm text-gray-700 w-44 flex-shrink-0">{label}</span>
      {/* min-w-0：没有它，flex 子元素默认不会缩到比内容本身更窄——20261001 客户反馈
          "Cost 标签被遮盖了"实锤：Sales Price 行加了历史按钮后(见下方 PriceHistoryButton)，
          内容变宽但撑不开两栏 grid 的列宽，又因为缺这一行而拒绝收缩，溢出去盖住了右边
          Cost 那一列。这个坑在本会话之前修 CSV 导入弹窗溢出(ProductImportDialog)时
          踩过一次同款根因，这次是 Row 组件本身的这个 flex-1 容器没有同样加上。 */}
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  )
}

function PriceInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <div className="flex items-center flex-1 border border-gray-300 rounded h-8 overflow-hidden bg-white">
      <span className="px-2 text-sm text-gray-500 border-r border-gray-200 h-full flex items-center bg-gray-50">€</span>
      <NumericInput
        step="0.01"
        min={0}
        value={value}
        onChange={e => onChange(parseFloat(e.target.value) || 0)}
        className="flex-1 h-full px-2 text-sm outline-none"
      />
    </div>
  )
}

