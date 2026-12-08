'use client'
import { useEffect, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import OdooNav from '@/components/classic/OdooNav'
import { getSession, toRoleSession } from '@/lib/session'
import type { RoleSession } from '@/lib/types'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { canEnterPage } from '@/lib/rbac/page-guard'

export default function ClassicOperatorLayout({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<RoleSession | null>(null)
  const router = useRouter()
  const pathname = usePathname()
  const locale = useLocale()
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`

  // 顶部菜单固定按业务模块分组；页面权限只决定具体入口是否显示，不改变分组结构。
  const en = locale !== routing.defaultLocale
  const route = (path: string) => `${prefix}${path}`
  const menuGroups = [
    { label: en ? 'Sales' : '销售', legacyRoles: ['OPERATOR'], items: [
      { href: route('/classic/operator/quotations'), label: en ? 'Place Order' : '下单', activePaths: [route('/classic/operator/place-order')] },
      { href: route('/classic/operator/orders'), label: en ? 'Orders' : '销售单' },
      { href: route('/classic/operator/daily-sales'), label: en ? 'Daily Sales' : '日销售中心' },
      { href: route('/classic/operator/credit-note-requests'), label: en ? 'Submit Credit Request' : '销售申请贷记' },
      { href: route('/classic/operator/products'), label: en ? 'Products' : '商品' },
      { href: route('/classic/operator/customers'), label: en ? 'Customers' : '客户' },
      { href: route('/classic/operator/pricelists'), label: en ? 'Pricelists' : '价格表' },
    ] },
    { label: en ? 'Delivery' : '配送', legacyRoles: ['OPERATOR'], items: [
      { href: route('/classic/operator/dispatch-console'), label: en ? 'Dispatch Center' : '配送中心' },
      { href: route('/classic/operator/dispatch-console/credit-requests'), label: en ? 'Credit Request Confirmations' : '贷记配送确认' },
    ] },
    { label: en ? 'Warehouse' : '仓库', legacyRoles: ['OPERATOR'], items: [
      { href: route('/classic/operator/inventory'), label: en ? 'Inventory' : '库存管理' },
      { href: route('/classic/operator/purchases'), label: en ? 'Purchases' : '采购' },
    ] },
    { label: en ? 'Finance' : '财务', legacyRoles: ['OPERATOR'], items: [
      { href: route('/classic/finance'), label: en ? 'Finance Overview' : '财务总览' },
      { href: route('/classic/finance/invoices'), label: en ? 'Invoices' : '发票' },
      { href: route('/classic/finance/vendor-bills'), label: en ? 'Vendor Bills' : '供应商账单' },
      { href: route('/classic/finance/statements'), label: en ? 'Customer Statements' : '客户对账单' },
      { href: route('/classic/operator/credit-notes'), label: en ? 'Credit Notes' : '贷记单' },
      { href: route('/classic/finance/accounting'), label: en ? 'Write-off' : '核销管理' },
      { href: route('/classic/finance/ledger-check'), label: en ? 'Ledger Check' : '账本核对' },
    ] },
    { label: en ? 'Analysis' : '分析', legacyRoles: ['OPERATOR'], items: [
      { href: route('/classic/boss'), label: en ? 'Data Center' : '数据中心' },
    ] },
    { label: en ? 'Setup' : '设置', legacyRoles: ['OPERATOR'], items: [
      { href: route('/classic/operator/settings/units'), label: en ? 'Units' : '计量单位' },
      { href: route('/classic/operator/banners'), label: en ? 'Banners' : '轮播图' },
    ] },
  ]
  const accessUser = getSession()
  const MENU_ITEMS = menuGroups.map(group => ({
    label: group.label,
    items: group.items.filter(item => {
      const barePath = prefix && item.href.startsWith(prefix) ? item.href.slice(prefix.length) || '/' : item.href
      return canEnterPage(accessUser, barePath, group.legacyRoles)
    }),
  })).filter(group => group.items.length > 0)

  useEffect(() => {
    const user = getSession()
    // ⛔ 必须传实际访问路径，不能写死 '/classic/operator'：/orders 20260924 起
    // 对财务角色单开了子路径例外（见 route-map.ts），写死根路径会让这层客户端
    // 守卫忽略那条例外规则，把 middleware 已经放行的人又弹回去（同一个坑
    // finance/layout.tsx 20260923 已经踩过一次）。
    const barePath = prefix && pathname.startsWith(prefix) ? pathname.slice(prefix.length) || '/' : pathname
    if (!user || !canEnterPage(user, barePath, ['OPERATOR'])) {
      router.push(`${prefix}/enter`)
      return
    }
    setSession(toRoleSession(user))
  }, [router, prefix, pathname])

  return (
    <div className="min-h-screen odoo-shell" style={{ background: '#f5f5f5' }}>
      <OdooNav session={session} appName={en ? 'Sales' : '销售'} menuItems={MENU_ITEMS} />
      <main>{children}</main>
    </div>
  )
}
