'use client'
import { useState } from 'react'
import { eur } from '@/lib/format-money'
import { Pagination } from '@/components/ui/pagination'
import type { CartItem } from './cart-utils'
import type { Product } from './product-types'

const PRIMARY = '#356b2f'

export function ProductGrid({
  products, cart, addToCart, setQty,
  page, totalPages, setPage, activeSearch, isEn, loadError,
}: {
  products: Product[]
  cart: CartItem[]
  addToCart: (p: Product, quantity?: number) => void
  setQty: (productId: string, qty: number, uomName?: string | null) => void
  page: number
  totalPages: number
  setPage: (p: number) => void
  activeSearch: string
  isEn: boolean
  /** 加载失败的原因（如账号未关联客户）；有它时空状态显示原因，而不是「暂无商品」 */
  loadError?: string | null
}) {
  // 商品配了多个可售单位（如 CASE + PACK）时，每张卡片各自记自己当前选中的单位；
  // key 是 productId，没选过（或该商品只有 1 个单位）时按 saleUoms 里的默认单位走
  const [selectedUom, setSelectedUom] = useState<Record<string, string>>({})
  const [quantityInputs, setQuantityInputs] = useState<Record<string, string>>({})

  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {products.map((p, idx) => {
          const saleUoms = p.saleUoms ?? null
          const activeUnit = saleUoms
            ? saleUoms.find((u) => u.uomId === selectedUom[p.id]) ?? saleUoms.find((u) => u.isDefault) ?? saleUoms[0]
            : null
          const effectiveUomName = activeUnit?.uomName ?? p.uomName
          const effectiveUomNameDisplay = isEn
            ? effectiveUomName
            : (activeUnit?.uomNameZh || p.uomNameZh || effectiveUomName)
          const effectivePrice = activeUnit?.price ?? p.customerPrice
          const inCart = cart.find((c) => c.productId === p.id && c.uomName === effectiveUomName)
          const quantityKey = `${p.id}:${activeUnit?.uomId ?? p.uomId ?? 'default'}`
          const quantityDraft = quantityInputs[quantityKey] ?? '1'
          const selectedQuantity = Number(quantityDraft)
          const displayQuantity = quantityInputs[quantityKey] ?? String(inCart?.quantity ?? 1)
          // 原型演示：起订量提示——真实规则(哪些商品有起订量、门槛多少)还没定，只在第一页第一张卡片上演示样式
          const showMoqDemo = idx === 0 && page === 1 && !activeSearch
          return (
            <div key={p.id} className="bg-white rounded-xl border p-4 flex flex-col justify-between hover:shadow-md transition-shadow">
              <div>
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                {/* 缺货不再用卡片顶部的灰色角标提示，改为下方按钮置灰并写明「暂时缺货」（20261028 客户需求） */}
                {(p.promoLabel || p.isNew) && (
                  <div className="flex flex-wrap gap-1 mb-1.5">
                    {p.promoLabel && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded text-white bg-rose-600">
                        {p.promoLabel}
                      </span>
                    )}
                    {p.isNew && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">
                        {isEn ? 'New' : '新品'}
                      </span>
                    )}
                  </div>
                )}
                <h3 className="font-medium text-sm break-words">{p.name}</h3>
                {p.nameZh && <h3 className="font-medium text-sm break-words">{p.nameZh}</h3>}
                {(activeUnit?.spec || p.spec) && (
                  <p className="text-xs text-gray-400 mt-0.5">
                    {isEn ? 'Product Spec: ' : '产品规格：'}{activeUnit?.spec || p.spec}
                  </p>
                )}
                {p.internalRef && (
                  <p className="text-xs text-gray-400 mt-0.5">
                    {p.internalRef}
                  </p>
                )}
                {saleUoms && saleUoms.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={isEn ? `Choose a size for ${p.name}` : `选择${p.name}的包装规格`}>
                    {saleUoms.map((u) => {
                      const selected = u.uomId === activeUnit?.uomId
                      return (
                        <button
                          key={u.uomId}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setSelectedUom((prev) => ({ ...prev, [p.id]: u.uomId }))}
                          className={`min-h-9 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-700 focus-visible:ring-offset-1 ${selected
                            ? 'border-green-800 bg-green-800 text-white'
                            : 'border-gray-300 bg-white text-gray-800 hover:border-green-700 hover:text-green-800'
                          }`}
                        >
                          {(isEn ? u.uomName : u.uomNameZh || u.uomName) || (isEn ? 'unit' : '个')}
                        </button>
                      )
                    })}
                  </div>
                ) : effectiveUomNameDisplay ? (
                  <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={isEn ? `Sales unit for ${p.name}` : `${p.name}销售单位`}>
                    <span aria-current="true" className="inline-flex min-h-9 items-center rounded-md border border-green-800 bg-green-800 px-3 py-1.5 text-xs font-medium text-white">
                      {effectiveUomNameDisplay}
                    </span>
                  </div>
                ) : null}
                {showMoqDemo && (
                  <p className="text-xs text-amber-600 mt-1 border border-dashed border-amber-300 bg-amber-50 rounded px-2 py-0.5 inline-block">
                    {isEn ? '[Prototype] Min order: 5 units' : '【原型演示】最小起订 5 件'}
                  </p>
                )}
                  </div>
                  <div className="flex h-[120px] w-[120px] shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gray-50">
                    {p.images?.[0] ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={p.images[0]} alt={p.name} loading="lazy" className="h-full w-full object-contain" onError={(e) => { e.currentTarget.style.display = 'none' }} />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-gray-400" aria-label={isEn ? 'No product image' : '暂无商品图片'}>
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="h-8 w-8" stroke="currentColor" strokeWidth="1.5">
                          <rect x="3" y="3" width="18" height="18" rx="2" />
                          <circle cx="8.5" cy="8.5" r="1.5" />
                          <path d="m21 15-5-5L5 21" />
                        </svg>
                        <span className="text-xs">{isEn ? 'No image' : '暂无图片'}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
                <span className="flex items-baseline gap-1.5">
                  {p.promoLabel && p.originalPrice != null && p.customerPrice != null && p.originalPrice !== p.customerPrice && (
                    <span className="text-xs text-gray-400 line-through">{eur(p.originalPrice)}</span>
                  )}
                  <span className="text-lg font-bold" style={{ color: PRIMARY }}>
                    {effectivePrice != null ? eur(effectivePrice) : (isEn ? 'Price on request' : '询价')}
                  </span>
                </span>
                {p.outOfStock ? (
                  // 缺货不能加入购物车（20261028 客户需求）；已在购物车里的同样不给加数量——
                  // 下单接口按同一口径拒收，见 lib/customer-portal-products.ts isPortalOutOfStock
                  <button disabled
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-200 text-gray-500 cursor-not-allowed">
                    {isEn ? 'Out of stock' : '暂时缺货'}
                  </button>
                ) : effectivePrice != null ? (
                  <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                    <div className="flex shrink-0 items-center gap-1.5" aria-label={isEn ? `Quantity for ${p.name}` : `${p.name}数量`}>
                      <button type="button" aria-label={isEn ? `Decrease ${p.name} quantity` : `减少${p.name}数量`} disabled={!inCart && (!Number.isFinite(selectedQuantity) || selectedQuantity <= 1)} onClick={() => {
                        const next = Math.max(0, (Number.isFinite(Number(displayQuantity)) ? Number(displayQuantity) : 1) - 1)
                        if (inCart) setQty(p.id, next, effectiveUomName)
                        else setQuantityInputs(current => ({ ...current, [quantityKey]: String(Math.max(1, next)) }))
                      }}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-lg border text-base hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40">−</button>
                      <input
                        type="number"
                        min="1"
                        step="0.5"
                        inputMode="decimal"
                        aria-label={isEn ? `Quantity for ${p.name}` : `${p.name}数量`}
                        value={displayQuantity}
                        onChange={event => {
                          setQuantityInputs(current => ({ ...current, [quantityKey]: event.target.value }))
                        }}
                        onBlur={event => {
                          const value = Number(event.currentTarget.value)
                          if (!Number.isFinite(value) || value < 1) {
                            setQuantityInputs(current => { const next = { ...current }; delete next[quantityKey]; return next })
                          } else {
                            if (inCart) {
                              if (value !== inCart.quantity) setQty(p.id, value, effectiveUomName)
                              setQuantityInputs(current => { const next = { ...current }; delete next[quantityKey]; return next })
                            } else {
                              setQuantityInputs(current => ({ ...current, [quantityKey]: String(value) }))
                            }
                          }
                        }}
                        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
                        className="h-8 w-14 rounded-lg border border-gray-200 px-1 text-center text-sm focus:border-green-700 focus:outline-none"
                      />
                      <button type="button" aria-label={isEn ? `Increase ${p.name} quantity` : `增加${p.name}数量`} onClick={() => {
                        const next = (Number.isFinite(Number(displayQuantity)) ? Number(displayQuantity) : 1) + 1
                        if (inCart) setQty(p.id, next, effectiveUomName)
                        else setQuantityInputs(current => ({ ...current, [quantityKey]: String(next) }))
                      }}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-lg border text-base hover:bg-gray-100">+</button>
                    </div>
                    {!inCart && <button type="button" onClick={() => {
                      addToCart(activeUnit ? { ...p, uomId: activeUnit.uomId, uomName: activeUnit.uomName, uomNameZh: activeUnit.uomNameZh, customerPrice: activeUnit.price } : p, selectedQuantity)
                      setQuantityInputs(current => { const next = { ...current }; delete next[quantityKey]; return next })
                    }}
                      className="shrink-0 rounded-lg px-3 py-2 text-xs font-medium text-white transition-colors"
                      style={{ background: PRIMARY }}>
                      {isEn ? 'Add to Cart' : '加入购物车'}
                    </button>}
                  </div>
                ) : (
                  <span className="text-xs text-gray-400">{isEn ? 'No price available' : '暂无报价'}</span>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {products.length === 0 && loadError && (
        <div className="max-w-md mx-auto my-12 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-center text-sm text-amber-800" data-testid="portal-load-error">
          {loadError}
        </div>
      )}
      {products.length === 0 && !loadError && (
        <div className="text-center py-16 text-gray-400">
          {activeSearch
            ? (isEn ? `No products found for "${activeSearch}"` : `没有找到 "${activeSearch}" 相关商品`)
            : (isEn ? 'No products available' : '暂无商品')}
        </div>
      )}

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
    </>
  )
}
