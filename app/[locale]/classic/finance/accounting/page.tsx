'use client'
import { useState } from 'react'
import { DriverCashBoard } from '@/components/accounting/DriverCashBoard'
import { WriteOffBoard } from '@/components/accounting/WriteOffBoard'
import ReceiptManifestBoard from '@/components/accounting/ReceiptManifestBoard'
import ReceiptHandoffBoard from '@/components/accounting/ReceiptHandoffBoard'
import UnpaidDocumentsBoard from '@/components/accounting/UnpaidDocumentsBoard'

const FLOW_STEPS = [
  { step: 1, icon: '📷', title: '扫描纸单与逐单点收', desc: '扫码登记客户/订单实收及现金、转账，查看应回与缺单' },
  { step: 2, icon: '🗂️', title: '会计分类', desc: '需调整、无改动已付款、无改动未付款' },
  { step: 3, icon: '✅', title: '会计核销', desc: '使用已登记的逐单收款核销发票并入账' },
]

/**
 * 会计核销：原「司机交账」「司机对账」「会计核销」三个独立入口（20260924）合并
 * 成这一个页面，钱和单各自成一块，见 DEV-PLAN 20260924-会计核销重构-tasks.md。
 * 20260925：从独立顶层路由 /classic/accounting 搬进 /classic/finance/accounting，
 * 跟发票/供应商账单/对账单共用同一套财务模块布局，不再有自己单独的导航栏
 * （之前每次从财务其它页面点过来都会整个导航条重新挂载，体验上像切去另一个系统）。
 * 20261021：「单」板块改成常驻的待核销清单（不再只看今天），原「按时间段查漏单」并入其中，已删除。
 */
export default function AccountingPage() {
  const [showGuide, setShowGuide] = useState(true)
  const [cashSectionOpen, setCashSectionOpen] = useState(false)
  const [businessDate, setBusinessDate] = useState<string | null>(null)
  const [writeOffRefreshKey, setWriteOffRefreshKey] = useState(0)

  return (
    <div className="space-y-5">
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
        <button className="w-full flex items-center justify-between px-5 py-3 bg-gray-50 hover:bg-gray-100 transition-colors" onClick={() => setShowGuide(g => !g)}>
          <span className="font-semibold text-gray-700 text-sm">📌 三步业务流程</span>
          <span className="text-xs" style={{ color: '#875A7B' }}>{showGuide ? '收起 ▲' : '展开 ▼'}</span>
        </button>
        {showGuide && (
          <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-3">
            {FLOW_STEPS.map((s, i) => (
              <div key={s.step} className={`rounded-lg border p-4 ${['border-sky-200 bg-sky-50', 'border-violet-200 bg-violet-50', 'border-emerald-200 bg-emerald-50'][i]}`}>
                <div className="flex items-center gap-2"><span className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-lg shadow-sm">{s.icon}</span><span className="text-xs font-bold uppercase tracking-wide text-gray-500">步骤 {s.step}</span></div>
                <div className="mt-2 text-sm font-semibold text-gray-800">{s.title}</div>
                <div className="mt-1 text-xs leading-relaxed text-gray-600">{s.desc}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <a href="#global-unpaid-documents" className="inline-flex rounded border border-violet-300 bg-violet-50 px-3 py-2 text-sm font-medium text-violet-900">查看跨批次未付款跟进清单 ↓</a>

      <ReceiptManifestBoard onReconciled={() => setWriteOffRefreshKey(key => key + 1)} />

      <UnpaidDocumentsBoard />

      <ReceiptHandoffBoard />

      <section className="overflow-hidden rounded-xl border border-emerald-200 bg-white shadow-sm">
        <button type="button" aria-expanded={cashSectionOpen} className="w-full border-b border-emerald-200 bg-emerald-50 px-5 py-4 text-left hover:bg-emerald-100/70" onClick={() => setCashSectionOpen(open => !open)}>
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-600 text-sm font-bold text-white">3</span>
            <div className="min-w-0 flex-1"><h2 className="font-semibold text-emerald-950">会计核销与入账</h2><p className="mt-0.5 text-sm text-emerald-800">使用第一步登记的客户/订单实收及收款方式，将已付款订单分配到对应发票。无需重复点收。</p></div>
            <span className="ml-auto text-xs font-medium text-emerald-800">{cashSectionOpen ? '收起 ▲' : '展开 ▼'}</span>
          </div>
        </button>
        {cashSectionOpen && <div className="p-4"><DriverCashBoard onBusinessDate={setBusinessDate} /></div>}
      </section>

      <details className="group overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
        <summary className="cursor-pointer bg-gray-50 px-5 py-4 text-sm font-semibold text-gray-700">配送单回收状态与退货异常处理</summary>
        <div className="p-4"><WriteOffBoard key={writeOffRefreshKey} businessDate={businessDate} /></div>
      </details>
    </div>
  )
}
