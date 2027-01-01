import { requestLocalExecutor } from '@/desktop/localExecutor'
import type { RuntimeProviderUsageService, RuntimeUsageDisplay } from '../contracts'
import { formatUsageResetTime } from '../usageWindow'

type Reading = { remainingFraction: number; resetsAt: number }
type Report = Partial<Record<'5h' | '7d', Reading | null>>

function formatReport(report: Report | null): RuntimeUsageDisplay {
  const now = Date.now() / 1000
  const windows = (['5h', '7d'] as const).flatMap(label => {
    const reading = report?.[label]
    if (
      !reading ||
      !Number.isFinite(reading.remainingFraction) ||
      reading.remainingFraction < 0 ||
      reading.remainingFraction > 1 ||
      !Number.isSafeInteger(reading.resetsAt) ||
      reading.resetsAt <= now ||
      reading.resetsAt > now + 7 * 86400
    )
      return []
    const percent = Math.round(reading.remainingFraction * 100)
    return [
      {
        id: label,
        label,
        title: label,
        percent,
        value: `${percent}%`,
        resetsAt: reading.resetsAt,
      },
    ]
  })
  return { status: windows.length ? 'available' : 'none', windows, trayTitle: '', tooltip: '' }
}

export const claudeUsageService: RuntimeProviderUsageService = {
  async getUsageDisplay() {
    return formatReport(
      await requestLocalExecutor<Report | null>('runtime.claude.rate_limits.read')
    )
  },
  getEmptyUsageDisplay: () => formatReport(null),
  formatUsageResetTime,
}
