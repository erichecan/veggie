'use client'
import { useState, useRef, useEffect } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { logout as clearSession, getSession } from '@/lib/session'
import { decodePermissions } from '@/lib/rbac/bitmap'
import { canEnterPage } from '@/lib/rbac/page-guard'
import type { RoleSession } from '@/lib/types'
import { useLocale } from 'next-intl'
import { routing } from '@/i18n/routing'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { apiGet, apiPost, apiPatch } from '@/lib/api'
import { assessNewPassword, PASSWORD_MIN_LENGTH } from '@/lib/password-policy'
import { toast } from 'sonner'
import HelpDrawer from '@/components/onboarding/HelpDrawer'
import { formatDateTime } from '@/lib/format-date'

interface MenuLeaf {
  href: string
  label: string
  activePaths?: string[]
  /** true 时在新标签页打开（用于跳去另一个独立模块，避免用户进去后回不来） */
  newTab?: boolean
}

/** 折叠为下拉菜单的一组次要入口（如"主数据""系统"），不占用顶层导航宽度 */
interface MenuGroup {
  label: string
  items: MenuLeaf[]
}

type MenuItem = MenuLeaf | MenuGroup

function isMenuGroup(item: MenuItem): item is MenuGroup {
  return 'items' in item
}

interface OdooNavProps {
  session: RoleSession | null
  appName: string
  menuItems: MenuItem[]
  /** Hide cross-app shortcuts in focused experiences such as the driver app. */
  showAppSwitcher?: boolean
}

// 20260927：九宫格定位收窄为"切换到另一个独立 app"的粗粒度入口，
// 不再和当前 app 自己的顶部二级导航重复列同样的页面。
// 按可进入的业务模块提供快捷入口；链接按页面权限过滤，多角色账号按权限位图判断。
const APPS = [
  { label: '销售', labelEn: 'Sales', icon: '🧾', href: '/classic/operator/quotations', permissionPath: '/classic/operator/quotations', legacyRoles: ['OPERATOR'] },
  { label: '配送', labelEn: 'Delivery', icon: '🚚', href: '/classic/operator/dispatch-console', permissionPath: '/classic/operator/dispatch-console', legacyRoles: ['OPERATOR'] },
  { label: '仓库', labelEn: 'Warehouse', icon: '🏪', href: '/classic/warehouse', permissionPath: '/classic/warehouse', legacyRoles: ['WAREHOUSE', 'OPERATOR', 'BOSS'] },
  { label: '财务', labelEn: 'Finance', icon: '💰', href: '/classic/finance', permissionPath: '/classic/finance', legacyRoles: ['FINANCE', 'OPERATOR', 'BOSS'] },
  { label: '数据中心', labelEn: 'Analytics', icon: '📊', href: '/classic/boss', permissionPath: '/classic/boss', legacyRoles: ['BOSS', 'OPERATOR'] },
]

export default function OdooNav({ session, appName, menuItems, showAppSwitcher = true }: OdooNavProps) {
  const router = useRouter()
  const pathname = usePathname()
  const locale = useLocale()
  const isEn = locale !== routing.defaultLocale
  const accessSession = getSession()
  const visibleApps = APPS.filter(app => canEnterPage(accessSession, app.permissionPath, app.legacyRoles))
  // ⛔ 20260901：这两个下拉项原来按 session.role（单值，来自 toRoleSession 里的
  // user.role 主角色）显隐——多角色账号（如主角色 SALES、兼任 BOSS）主角色
  // 永远不等于 'boss'，入口就永远不出现，即使该账号确实拥有对应权限点。
  // 改按权限位图判，与 lib/rbac/page-guard.ts 的 canEnterPage 同一套依据。
  const perms = decodePermissions(session ? getSession()?.pm : undefined)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [appSwitcherOpen, setAppSwitcherOpen] = useState(false)
  const [pwdOpen, setPwdOpen] = useState(false)
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [saving, setSaving] = useState(false)
  const [notifOpen, setNotifOpen] = useState(false)
  const [notifItems, setNotifItems] = useState<Array<{ id: string; type: string; title: string; body: string; read: boolean; createdAt: string }>>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const userMenuRef = useRef<HTMLDivElement>(null)
  const appSwitcherRef = useRef<HTMLDivElement>(null)
  const notifRef = useRef<HTMLDivElement>(null)
  // 二级导航折叠为下拉菜单的分组（如"系统设置"），键为 MenuGroup.label
  const [openGroup, setOpenGroup] = useState<string | null>(null)
  const groupRefs = useRef<Record<string, HTMLDivElement | null>>({})
  // 面板必须 fixed 定位：二级导航是 overflow-x-auto 容器，CSS 规范下 overflow-y 会被一并
  // 提升为 auto，absolute 面板会被整块裁掉（表现为"按钮点了没反应"）。
  const [groupAnchor, setGroupAnchor] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false)
      }
      if (appSwitcherRef.current && !appSwitcherRef.current.contains(e.target as Node)) {
        setAppSwitcherOpen(false)
      }
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false)
      }
      if (openGroup) {
        const ref = groupRefs.current[openGroup]
        if (ref && !ref.contains(e.target as Node)) {
          setOpenGroup(null)
        }
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [openGroup])

  useEffect(() => {
    if (!session) return
    let cancelled = false
    async function fetchUnread() {
      try {
        const data = await apiGet<{ unreadCount: number }>('/api/notifications?unreadOnly=false&pageSize=1')
        if (!cancelled) setUnreadCount(data.unreadCount)
      } catch { /* ignore */ }
    }
    fetchUnread()
    const interval = setInterval(fetchUnread, 60_000)
    return () => { cancelled = true; clearInterval(interval) }
  }, [session])

  function doLogout() {
    clearSession()
    const enterPath = locale === routing.defaultLocale ? '/enter' : `/${locale}/enter`
    router.push(enterPath)
  }

  function switchLocale() {
    setUserMenuOpen(false)
    const newLocale = locale === 'zh' ? 'en' : 'zh'
    // Strip current locale prefix if present
    let pathWithoutLocale = pathname
    for (const loc of routing.locales) {
      if (pathWithoutLocale.startsWith(`/${loc}/`)) {
        pathWithoutLocale = pathWithoutLocale.slice(loc.length + 1)
        break
      } else if (pathWithoutLocale === `/${loc}`) {
        pathWithoutLocale = '/'
        break
      }
    }
    if (!pathWithoutLocale.startsWith('/')) pathWithoutLocale = '/' + pathWithoutLocale
    const newPath = newLocale === routing.defaultLocale ? pathWithoutLocale || '/' : `/${newLocale}${pathWithoutLocale}`
    // Write cookie so next-intl keeps the chosen locale across navigation
    document.cookie = `NEXT_LOCALE=${newLocale}; path=/; max-age=${365 * 24 * 3600}; SameSite=Lax`
    window.location.href = newPath
  }

  function openChangePwd() {
    setOldPwd('')
    setNewPwd('')
    setConfirmPwd('')
    setUserMenuOpen(false)
    setPwdOpen(true)
  }

  async function handleChangePwd() {
    if (!oldPwd) { toast.error(isEn ? 'Please enter current password' : '请输入当前密码'); return }
    // RoleSession 里没有 email，前端只能按姓名预检；「不得包含邮箱名」那条由后端把关
    const verdict = assessNewPassword(newPwd, { name: session?.name })
    if (!verdict.ok) {
      toast.error(isEn ? `Password rejected: ${verdict.reason}` : `密码不符合要求：${verdict.reason}`)
      return
    }
    if (newPwd !== confirmPwd) { toast.error(isEn ? 'Passwords do not match' : '两次密码不一致'); return }
    setSaving(true)
    try {
      // ⛔ 字段名必须是 currentPassword —— 接口读的是这个。
      //    这里曾写成 oldPassword，后端 destructure 成 undefined，
      //    于是导航栏的「修改密码」100% 报「请填写当前密码与新密码」，改不了密码。
      await apiPost('/api/auth/change-password', { currentPassword: oldPwd, newPassword: newPwd })
      toast.success(isEn ? 'Password changed, please log in again' : '密码已修改，请重新登录')
      setPwdOpen(false)
      setTimeout(doLogout, 1000)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : (isEn ? 'Failed, please try again' : '修改失败，请重试'))
    } finally {
      setSaving(false)
    }
  }

  async function openNotifications() {
    setNotifOpen(v => !v)
    if (!notifOpen) {
      try {
        const data = await apiGet<{ items: typeof notifItems; unreadCount: number }>('/api/notifications?pageSize=20')
        setNotifItems(data.items)
        setUnreadCount(data.unreadCount)
      } catch { /* ignore */ }
    }
  }

  async function markAllRead() {
    try {
      await apiPatch('/api/notifications', { markAllRead: true })
      setNotifItems(prev => prev.map(n => ({ ...n, read: true })))
      setUnreadCount(0)
    } catch { /* ignore */ }
  }

  async function markRead(id: string) {
    try {
      await apiPatch('/api/notifications', { ids: [id] })
      setNotifItems(prev => prev.map(n => n.id === id ? { ...n, read: true } : n))
      setUnreadCount(prev => Math.max(0, prev - 1))
    } catch { /* ignore */ }
  }

  function appHref(href: string) {
    return locale === routing.defaultLocale ? href : `/${locale}${href}`
  }

  return (
    <>
    <Dialog open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
      <DialogContent className="top-0 left-0 h-dvh w-80 max-w-[calc(100%-2rem)] translate-x-0 translate-y-0 rounded-none flex flex-col overflow-y-auto">
        <DialogHeader><DialogTitle>{appName} · {isEn ? 'Navigation' : '导航'}</DialogTitle></DialogHeader>
        <nav aria-label={isEn ? 'Mobile navigation' : '手机导航'} className="space-y-1">
          {menuItems.map((item, index) => {
            const renderLink = (leaf: MenuLeaf) => <Link key={leaf.href} href={leaf.href} target={leaf.newTab ? '_blank' : undefined} rel={leaf.newTab ? 'noopener noreferrer' : undefined} aria-current={pathname === leaf.href ? 'page' : undefined} onClick={() => setMobileMenuOpen(false)} className={`block px-3 py-3 rounded text-sm break-words ${pathname === leaf.href || pathname.startsWith(leaf.href + '/') ? 'bg-purple-50 text-purple-800 font-semibold' : 'text-gray-700 hover:bg-gray-50'}`}>{leaf.label}</Link>
            if (isMenuGroup(item)) return <div key={item.label} className="border-t pt-2"><p className="px-3 text-xs text-gray-500">{item.label}</p>{item.items.map(renderLink)}</div>
            return item.href ? renderLink(item) : <hr key={index} className="my-2" />
          })}
        </nav>
      </DialogContent>
    </Dialog>
    <header className="sticky top-0 z-40" style={{ background: '#875A7B' }}>
      <div className="flex items-center h-11 px-2 md:px-4 gap-0">
        <button type="button" aria-label={isEn ? 'Open navigation' : '打开导航'} aria-expanded={mobileMenuOpen} onClick={() => setMobileMenuOpen(true)} className="md:hidden w-11 h-11 shrink-0 text-white text-xl">☰</button>
        {/* 应用切换器 */}
        {showAppSwitcher && visibleApps.length > 0 && <div className="relative mr-1" ref={appSwitcherRef}>
          <button
            onClick={() => setAppSwitcherOpen(v => !v)}
            className="flex items-center justify-center w-9 h-9 rounded hover:bg-white/10 transition-colors"
            title={isEn ? 'Switch app' : '切换应用'}
          >
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <rect x="2" y="2" width="6" height="6" rx="1" fill="white" opacity="0.9"/>
              <rect x="12" y="2" width="6" height="6" rx="1" fill="white" opacity="0.9"/>
              <rect x="2" y="12" width="6" height="6" rx="1" fill="white" opacity="0.9"/>
              <rect x="12" y="12" width="6" height="6" rx="1" fill="white" opacity="0.9"/>
            </svg>
          </button>

          {appSwitcherOpen && (
            <div
              className="absolute left-0 top-full mt-1 bg-white rounded shadow-xl border border-gray-200 z-50 p-3"
              style={{ width: 272 }}
            >
              <p className="text-xs text-gray-400 px-1 pb-2 font-medium uppercase tracking-wide">{isEn ? 'Apps' : '应用'}</p>
              <div className="grid grid-cols-4 gap-1">
                {visibleApps.map(app => (
                  <Link
                    key={app.href}
                    href={appHref(app.href)}
                    onClick={() => setAppSwitcherOpen(false)}
                    className="flex flex-col items-center gap-1 p-2 rounded hover:bg-gray-50 transition-colors text-center"
                  >
                    <span className="text-2xl leading-none">{app.icon}</span>
                    <span className="text-xs text-gray-700 leading-tight">{isEn ? app.labelEn : app.label}</span>
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>}

        {/* 应用名 */}
        <span className="text-white font-semibold text-sm mr-auto md:mr-6 whitespace-nowrap">{appName}</span>

        {/* 二级导航 */}
        <nav
          className="hidden md:flex items-center gap-0 flex-1 min-w-0 overflow-x-auto"
          onScroll={() => setOpenGroup(null)}
        >
          {menuItems.map((item, i) => {
            // 折叠分组（如"主数据""系统"）：渲染为下拉按钮，不占用顶层导航宽度
            if (isMenuGroup(item)) {
              const isGroupActive = item.items.some(sub => {
                const extraPaths = sub.activePaths ?? []
                return pathname === sub.href || pathname.startsWith(sub.href + '/') ||
                  extraPaths.some(p => pathname === p || pathname.startsWith(p + '/'))
              })
              const isOpen = openGroup === item.label
              return (
                <div
                  key={`group-${item.label}`}
                  className="relative flex-shrink-0"
                  ref={el => { groupRefs.current[item.label] = el }}
                >
                  <button
                    type="button"
                    onClick={e => {
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                setGroupAnchor({ left: rect.left, top: rect.bottom })
                setOpenGroup(v => (v === item.label ? null : item.label))
              }}
                    className="px-1.5 h-11 flex items-center gap-1 text-[13px] whitespace-nowrap transition-colors"
                    style={{
                      color: 'white',
                      background: isGroupActive || isOpen ? 'rgba(0,0,0,0.15)' : 'transparent',
                      borderBottom: isGroupActive ? '2px solid rgba(255,255,255,0.9)' : '2px solid transparent',
                    }}
                    onMouseEnter={e => {
                      if (!isGroupActive && !isOpen) (e.currentTarget as HTMLElement).style.background = 'rgba(0,0,0,0.08)'
                    }}
                    onMouseLeave={e => {
                      if (!isGroupActive && !isOpen) (e.currentTarget as HTMLElement).style.background = 'transparent'
                    }}
                  >
                    {item.label}
                    <svg
                      width="10" height="10" viewBox="0 0 10 6" fill="none"
                      className="transition-transform"
                      style={{ transform: isOpen ? 'rotate(180deg)' : 'none' }}
                    >
                      <path d="M1 1l4 4 4-4" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                  {isOpen && (
                    <div
              className="fixed bg-white rounded-b shadow-xl border border-gray-200 z-50 py-1 min-w-[170px]"
              style={{ left: groupAnchor?.left ?? 0, top: groupAnchor?.top ?? 0 }}
            >
                      {item.items.map(sub => {
                        const extraPaths = sub.activePaths ?? []
                        const subActive = pathname === sub.href || pathname.startsWith(sub.href + '/') ||
                          extraPaths.some(p => pathname === p || pathname.startsWith(p + '/'))
                        return (
                          <Link
                            key={sub.href}
                            href={sub.href}
                            onClick={() => setOpenGroup(null)}
                            className="block px-4 py-2 text-sm whitespace-nowrap hover:bg-gray-50"
                            style={{ color: subActive ? '#875A7B' : '#374151', fontWeight: subActive ? 600 : 400 }}
                          >
                            {sub.label}
                          </Link>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            }
            // 空 href 作分隔符
            if (item.href === '') {
              return (
                <span
                  key={`sep-${i}`}
                  className="px-0.5 text-white/40 select-none flex-shrink-0"
                  aria-hidden
                >│</span>
              )
            }
            // 精确匹配，或以 href+'/' 开头（子页面继承高亮）
            // 但若存在更长的菜单项也匹配当前路径，则本项不激活
            // 这样可防止 /classic/operator 永远匹配所有子页面
            // activePaths 允许额外路径归属到本菜单项
            const extraPaths = item.activePaths ?? []
            const matchesExtra = extraPaths.some(p => pathname === p || pathname.startsWith(p + '/'))
            const isActive = matchesExtra || pathname === item.href || (
              pathname.startsWith(item.href + '/') &&
              !menuItems.some(other => {
                if (isMenuGroup(other)) return false
                return other.href !== item.href &&
                  (
                    (other.href && other.href.length > item.href.length && pathname.startsWith(other.href)) ||
                    (other.activePaths ?? []).some(p => pathname === p || pathname.startsWith(p + '/'))
                  )
              })
            )
            if (item.newTab) {
              return (
                <a
                  key={item.href}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-1.5 h-11 flex items-center gap-1 text-[13px] whitespace-nowrap transition-colors flex-shrink-0"
                  style={{ color: 'white' }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = 'rgba(0,0,0,0.08)' }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = 'transparent' }}
                >
                  {item.label}
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" opacity="0.7">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                    <polyline points="15 3 21 3 21 9" />
                    <line x1="10" y1="14" x2="21" y2="3" />
                  </svg>
                </a>
              )
            }
            return (
              <Link
                key={item.href}
                href={item.href}
                className="px-1.5 h-11 flex items-center text-[13px] whitespace-nowrap transition-colors flex-shrink-0"
                style={{
                  color: 'white',
                  background: isActive ? 'rgba(0,0,0,0.15)' : 'transparent',
                  borderBottom: isActive ? '2px solid rgba(255,255,255,0.9)' : '2px solid transparent',
                }}
                onMouseEnter={e => {
                  if (!isActive) (e.currentTarget as HTMLElement).style.background = 'rgba(0,0,0,0.08)'
                }}
                onMouseLeave={e => {
                  if (!isActive) (e.currentTarget as HTMLElement).style.background = 'transparent'
                }}
              >
                {item.label}
              </Link>
            )
          })}
        </nav>

        {/* 帮助按钮 */}
        <div className="flex-shrink-0 mr-2">
          <HelpDrawer role={session?.role?.toUpperCase() ?? 'OPERATOR'} />
        </div>

        {/* P1-11 通知铃铛 */}
        {session && (
          <div className="relative flex-shrink-0 mr-2" ref={notifRef}>
            <button
              onClick={openNotifications}
              className="relative flex items-center justify-center w-9 h-9 rounded hover:bg-white/10 transition-colors"
              title={isEn ? 'Notifications' : '通知'}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
              </svg>
              {unreadCount > 0 && (
                <span className="absolute -top-0.5 -right-0.5 bg-red-500 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] flex items-center justify-center px-1">
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </button>

            {notifOpen && (
              <div className="absolute right-0 top-full mt-1 w-80 bg-white rounded-lg shadow-xl border border-gray-200 z-50 max-h-96 flex flex-col">
                <div className="flex items-center justify-between px-4 py-2.5 border-b">
                  <span className="font-semibold text-sm text-gray-800">{isEn ? 'Notifications' : '通知'}</span>
                  {unreadCount > 0 && (
                    <button onClick={markAllRead} className="text-xs hover:underline" style={{ color: '#875A7B' }}>
                      {isEn ? 'Mark all read' : '全部已读'}
                    </button>
                  )}
                </div>
                {/* 信息广场入口：不单开导航项，塞进铃铛面板里，所有内部角色都能从这进 */}
                {session?.role !== 'restaurant' && (
                  <Link
                    href={appHref('/classic/bulletin')}
                    onClick={() => setNotifOpen(false)}
                    className="flex items-center gap-1.5 px-4 py-2 text-xs border-b text-gray-600 hover:bg-gray-50"
                    style={{ color: '#875A7B' }}
                  >
                    📋 {isEn ? 'Info Board' : '信息广场'}
                  </Link>
                )}
                <div className="flex-1 overflow-y-auto">
                  {notifItems.length === 0 ? (
                    <p className="text-center text-gray-400 text-sm py-8">{isEn ? 'No notifications' : '暂无通知'}</p>
                  ) : (
                    notifItems.map(n => (
                      <div
                        key={n.id}
                        onClick={() => { if (!n.read) markRead(n.id) }}
                        className={`px-4 py-3 border-b last:border-b-0 cursor-pointer hover:bg-gray-50 transition-colors ${!n.read ? 'bg-purple-50/40' : ''}`}
                      >
                        <div className="flex items-start gap-2">
                          {!n.read && <span className="w-2 h-2 rounded-full bg-purple-500 mt-1.5 flex-shrink-0" />}
                          <div className="flex-1 min-w-0">
                            <p className={`text-sm ${!n.read ? 'font-medium text-gray-900' : 'text-gray-600'}`}>{n.title}</p>
                            <p className="text-xs text-gray-400 mt-0.5 line-clamp-2">{n.body}</p>
                            <p className="text-xs text-gray-300 mt-1">{formatDateTime(n.createdAt)}</p>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 用户菜单（含语言切换和修改密码） */}
        {session && (
          <div className="relative flex-shrink-0" ref={userMenuRef}>
            <button
              onClick={() => setUserMenuOpen(v => !v)}
              className="flex items-center gap-2 h-9 px-3 rounded text-sm text-white hover:bg-white/10 transition-colors"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="5" r="3" fill="white" opacity="0.9"/>
                <path d="M2 13c0-3.314 2.686-5 6-5s6 1.686 6 5" stroke="white" strokeWidth="1.5" strokeLinecap="round" opacity="0.9"/>
              </svg>
              <span className="max-w-20 md:max-w-none truncate">{session.name}</span>
              <svg className={`w-3 h-3 transition-transform ${userMenuOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 10 6">
                <path d="M1 1l4 4 4-4" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            </button>

            {userMenuOpen && (
              <div className="absolute right-0 top-full mt-1 w-44 bg-white rounded shadow-lg border border-gray-200 py-1 z-50 text-sm">
                <button
                  onClick={switchLocale}
                  className="w-full text-left px-4 py-2 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                >
                  <span>🌐</span> {locale === 'zh' ? 'Switch to English' : '切换为中文'}
                </button>
                <div className="border-t border-gray-100 my-1" />
                <button
                  onClick={openChangePwd}
                  className="w-full text-left px-4 py-2 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                >
                  <span>🔑</span> {isEn ? 'Change Password' : '修改密码'}
                </button>
                {perms.has('page.operator.access') && (
                  <>
                    <div className="border-t border-gray-100 my-1" />
                    <button
                      onClick={() => { setUserMenuOpen(false); router.push(appHref('/classic/operator/flow')) }}
                      className="w-full text-left px-4 py-2 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    >
                      <span>🗺️</span> {isEn ? 'Process Map' : '业务流程图'}
                    </button>
                    <button
                      onClick={() => { setUserMenuOpen(false); router.push(appHref('/classic/operator/help')) }}
                      className="w-full text-left px-4 py-2 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    >
                      <span>📖</span> {isEn ? 'Help Center' : '帮助中心'}
                    </button>
                    <div className="border-t border-gray-100 my-1" />
                    <button
                      onClick={() => { setUserMenuOpen(false); router.push(appHref('/classic/operator/settings')) }}
                      className="w-full text-left px-4 py-2 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    >
                      <span>⚙️</span> {isEn ? 'Settings' : '设置'}
                    </button>
                  </>
                )}
                {perms.has('system.user.read') && (
                  <>
                    <div className="border-t border-gray-100 my-1" />
                    <button
                      onClick={() => { setUserMenuOpen(false); router.push(appHref('/classic/operator/users')) }}
                      className="w-full text-left px-4 py-2 text-gray-700 hover:bg-gray-50 flex items-center gap-2"
                    >
                      <span>👤</span> {isEn ? 'User Management' : '用户管理'}
                    </button>
                  </>
                )}
                <div className="border-t border-gray-100 my-1" />
                <button
                  onClick={doLogout}
                  className="w-full text-left px-4 py-2 text-red-600 hover:bg-red-50 flex items-center gap-2"
                >
                  <span>🚪</span> {isEn ? 'Log Out' : '退出登录'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </header>

      <Dialog open={pwdOpen} onOpenChange={setPwdOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{isEn ? 'Change Password' : '修改密码'}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <Label htmlFor="odoo-old-pwd">{isEn ? 'Current Password' : '当前密码'}</Label>
              <Input
                id="odoo-old-pwd"
                type="password"
                className="mt-1"
                value={oldPwd}
                onChange={e => setOldPwd(e.target.value)}
                placeholder={isEn ? 'Enter current password' : '请输入当前密码'}
                autoComplete="current-password"
              />
            </div>
            <div>
              <Label htmlFor="odoo-new-pwd">
                {isEn ? <>New Password <span className="text-gray-400 font-normal text-xs">{`(min ${PASSWORD_MIN_LENGTH} chars)`}</span></> : <>新密码 <span className="text-gray-400 font-normal text-xs">{`（至少 ${PASSWORD_MIN_LENGTH} 位）`}</span></>}
              </Label>
              <Input
                id="odoo-new-pwd"
                type="password"
                className="mt-1"
                value={newPwd}
                onChange={e => setNewPwd(e.target.value)}
                placeholder={isEn ? 'Enter new password' : '请输入新密码'}
                autoComplete="new-password"
              />
            </div>
            <div>
              <Label htmlFor="odoo-confirm-pwd">{isEn ? 'Confirm Password' : '确认新密码'}</Label>
              <Input
                id="odoo-confirm-pwd"
                type="password"
                className="mt-1"
                value={confirmPwd}
                onChange={e => setConfirmPwd(e.target.value)}
                placeholder={isEn ? 'Re-enter new password' : '再次输入新密码'}
                autoComplete="new-password"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPwdOpen(false)} disabled={saving}>{isEn ? 'Cancel' : '取消'}</Button>
            <Button
              onClick={handleChangePwd}
              disabled={saving}
              style={{ background: '#875A7B' }}
              className="text-white hover:opacity-90"
            >
              {saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Confirm' : '确认修改')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
