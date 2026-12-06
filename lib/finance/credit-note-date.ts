import { BUSINESS_TIMEZONE } from '@/lib/analytics/metrics'

function partsInBusinessTimeZone(date: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const value = (type: string) => Number(parts.find(part => part.type === type)?.value)
  return { year: value('year'), month: value('month'), day: value('day') }
}

/** Return a date-only value in YYYY-MM-DD using the accounting/business timezone. */
export function businessDateKey(date: Date): string {
  const { year, month, day } = partsInBusinessTimeZone(date)
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Store accounting dates at UTC midnight so every browser displays the same calendar day. */
export function parseCreditNoteDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date
}

export function currentCreditNoteDate(now = new Date()): Date {
  return parseCreditNoteDate(businessDateKey(now))!
}

export function validateCreditNoteDate(
  date: Date,
  now = new Date(),
  sourceInvoiceDate?: Date | null,
): string | null {
  const selectedKey = date.toISOString().slice(0, 10)
  const selectedYear = Number(selectedKey.slice(0, 4))
  const { year: currentYear, month: currentMonth, day: currentDay } = partsInBusinessTimeZone(now)

  if (selectedYear !== currentYear) {
    const priorYearStillOpen = selectedYear === currentYear - 1
      && (currentMonth < 9 || (currentMonth === 9 && currentDay <= 30))
    if (!priorYearStillOpen) {
      return `贷记单日期必须在本财年（${currentYear}-01-01 至 ${currentYear}-12-31），或在上一财年结账截止日（${currentYear}-09-30）前使用上一年度日期。`
    }
  }

  if (sourceInvoiceDate && selectedKey < businessDateKey(sourceInvoiceDate)) {
    return '贷记单日期不能早于来源发票日期。'
  }
  return null
}
