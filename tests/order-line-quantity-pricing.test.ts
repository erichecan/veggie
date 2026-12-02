import { test } from 'node:test'
import assert from 'node:assert/strict'
import { repriceLineForQuantity } from '../lib/order-customer-switch'
import type { Customer, OdooPricelist, OdooPricelistItem, Product } from '../lib/types'

test('数量从 1 增至价格表阶梯后，新行改用阶梯价而不是继续保留牌价', () => {
  const product = {
    id: 'tier-product', name: 'Medium SOS Grab Bag Premium', listPrice: 25,
    variantAttributes: [],
  } as unknown as Product
  const pricelist = {
    id: 'customer-pricelist', name: 'Customer tier prices', currency: 'EUR', sequence: 1,
    active: true, selectable: true,
    items: [{
      id: 'qty-tier', applyOn: 'variant', productVariantId: product.id,
      minQty: 3, computeType: 'fixed', fixedPrice: 23.5, sequence: 1,
    } as OdooPricelistItem],
  } as OdooPricelist
  const customer = {
    id: 'tier-customer', name: 'JIN-M8', address: '', phone: '', email: '', vatNumber: '',
    paymentTerm: 'monthly', createdAt: '', priceType: 'default',
    pricelists: [{ pricelistId: pricelist.id, sequence: 1 }], specialPrices: [],
  } as unknown as Customer

  const result = repriceLineForQuantity({
    line: {
      uomId: null, unitPrice: 25, orderedQty: 1,
      priceSourceType: 'DEFAULT', priceSourceDetail: null, priceSourceDate: null,
    },
    quantity: 5,
    product,
    effectiveCustomer: customer,
    pricelists: [pricelist],
    saleUoms: [],
  })

  assert.deepEqual(result, {
    unitPrice: 23.5,
    subtotal: 117.5,
    priceSourceType: 'PRICELIST',
    priceSourceDetail: 'Customer tier prices',
    priceSourceDate: null,
  })
})

test('数量变化不覆盖手动改价来源（编辑中的未保存改价由 null 标记）', () => {
  const customer = {
    id: 'c', name: 'Customer', address: '', phone: '', email: '', vatNumber: '',
    paymentTerm: 'monthly', createdAt: '', priceType: 'default', pricelists: [], specialPrices: [],
  } as unknown as Customer
  const result = repriceLineForQuantity({
    line: { uomId: null, unitPrice: 25, orderedQty: 1, priceSourceType: 'MANUAL' },
    quantity: 5,
    product: { id: 'p', name: 'P', listPrice: 25 } as unknown as Product,
    effectiveCustomer: customer,
    pricelists: [],
    saleUoms: [],
  })
  assert.equal(result, null)
  assert.equal(repriceLineForQuantity({
    line: { uomId: null, unitPrice: 25, orderedQty: 1, priceSourceType: null },
    quantity: 5,
    product: { id: 'p', name: 'P', listPrice: 25 } as unknown as Product,
    effectiveCustomer: customer,
    pricelists: [],
    saleUoms: [],
  }), null)
})
