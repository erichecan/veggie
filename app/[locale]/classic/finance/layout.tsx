'use client'
import { useEffect, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import OdooNav from '@/components/classic/OdooNav'
import { getSession, toRoleSession } from '@/lib/session'
import type { RoleSession } from '@/lib/types'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { canEnterPage } from '@/lib/rbac/page-guard'

export default function ClassicFinanceLayout({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<RoleSession | null>(null)
  const router = useRouter()
  const pathname = usePathname()
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const prefix = locale === routing.defaultLocale ? '' : `/${locale}`

  const route = (path: string) => `${prefix}${path}`
  const menuGroups = [
    { label: isEn ? 'Finance' : '财务', legacyRoles: ['FINANCE', 'OPERATOR', 'BOSS'], items: [
      { href: route('/classic/finance'), label: isEn ? 'Finance Overview' : '财务总览' },
      { href: route('/classic/finance/invoices'), label: isEn ? 'Invoices' : '发票' },
      { href: route('/classic/finance/vendor-bills'), label: isEn ? 'Vendor Bills' : '供应商账单' },
      { href: route('/classic/finance/statements'), label: isEn ? 'Customer Statements' : '客户对账单' },
      { href: route('/classic/operator/credit-notes'), label: isEn ? 'Credit Notes' : '贷记单' },
      { href: route('/classic/operator/credit-note-requests'), label: isEn ? 'Credit Request Review' : '贷记申请审核' },
      { href: route('/classic/finance/accounting'), label: isEn ? 'Write-off' : '核销管理' },
      { href: route('/classic/finance/ledger-check'), label: isEn ? 'Ledger Check' : '账本核对' },
    ] },
    // 财务人员可查看销售订单时仍保留入口，但明确与财务功能分组。
    { label: isEn ? 'Sales Records' : '销售查询', legacyRoles: ['FINANCE', 'OPERATOR', 'BOSS'], items: [
      { href: route('/classic/operator/orders'), label: isEn ? 'Sales Orders' : '销售订单' },
    ] },
  ]
  const accessUser = getSession()
  const LINKS = menuGroups.map(group => ({
    label: group.label,
    items: group.items.filter(item => {
      const barePath = prefix && item.href.startsWith(prefix) ? item.href.slice(prefix.length) || '/' : item.href
      return canEnterPage(accessUser, barePath, group.legacyRoles)
    }),
  })).filter(group => group.items.length > 0)

  useEffect(() => {
    const user = getSession()
    // ⛔ 必须传实际访问路径，不能写死 '/classic/finance'：发票/供应商账单
    // 20260923 并入本模块后，在 route-map 里对这两个子路径单独放宽了权限
    // （原销售模块的角色也要能进），写死根路径会让这层客户端守卫忽略那条例外规则。
    const barePath = prefix && pathname.startsWith(prefix) ? pathname.slice(prefix.length) || '/' : pathname
    if (!user || !canEnterPage(user, barePath, ['FINANCE', 'OPERATOR', 'BOSS'])) {
      router.push(`${prefix}/enter`)
      return
    }
    setSession(toRoleSession(user))
  }, [router, prefix, pathname])

  return (
    <div className="min-h-screen bg-white">
      <OdooNav appName={isEn ? 'Finance' : '财务'} menuItems={LINKS} session={session} />
      <main className="w-full max-w-none px-4 py-6">{children}</main>
    </div>
  )
}
