import type {
  ElectronExecutorReader,
  ElectronProviderTrayUsageService,
  ElectronTrayUsageDisplay,
} from '../providers/contracts.js'

const FIVE_HOUR_MINUTES = 5 * 60
const SEVEN_DAY_MINUTES = 7 * 24 * 60

interface CodexRateLimitWindow {
  usedPercent?: unknown
  windowDurationMins?: unknown
}

interface CodexRateLimitSnapshot {
  primary?: CodexRateLimitWindow | null
  secondary?: CodexRateLimitWindow | null
}

interface CodexRateLimitsResponse {
  rateLimits?: CodexRateLimitSnapshot | null
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot | undefined> | null
}

interface CodexHomeStatus {
  shouldPromptMigration?: unknown
  accountUsageReady?: boolean
}

function remainingPercent(window: CodexRateLimitWindow | null | undefined): number | null {
  if (typeof window?.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return null
  return Math.min(100, Math.max(0, Math.round(100 - window.usedPercent)))
}

function compactCodexTitle(title: string): string {
  const percentages = title
    .match(/\d+%/g)
    ?.map(value => Number(value.slice(0, -1)))
    .filter(Number.isFinite)
  return `Codex  ${percentages?.length ? `${Math.min(...percentages)}%` : '--'}`
}

async function readCodexRateLimits(
  read: ElectronExecutorReader
): Promise<CodexRateLimitsResponse | null> {
  const home = await read<CodexHomeStatus>('executor.codex_home.status')
  if (!home || home.shouldPromptMigration === true || home.accountUsageReady === false) {
    return null
  }
  return read<CodexRateLimitsResponse>('runtime.codex.rate_limits.read')
}

function formatCodexUsage(raw: unknown, language: 'en' | 'zh-CN'): ElectronTrayUsageDisplay | null {
  const response = raw as CodexRateLimitsResponse | null
  const snapshot = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits
  const windows = [snapshot?.primary, snapshot?.secondary]
  const fiveHour = remainingPercent(
    windows.find(window => window?.windowDurationMins === FIVE_HOUR_MINUTES)
  )
  const sevenDay = remainingPercent(
    windows.find(window => window?.windowDurationMins === SEVEN_DAY_MINUTES)
  )
  if (fiveHour === null && sevenDay === null) return null
  const fiveHourText = fiveHour === null ? '--' : `${fiveHour}%`
  const sevenDayText = sevenDay === null ? '--' : `${sevenDay}%`
  const title = `5h ${fiveHourText}\n7d ${sevenDayText}`
  return {
    title,
    compactTitle: compactCodexTitle(title),
    tooltip:
      language === 'en'
        ? `Codex quota\n5-hour quota ${fiveHourText}\n7-day quota ${sevenDayText}`
        : `Codex 额度\n5小时额度 ${fiveHourText}\n7天额度 ${sevenDayText}`,
  }
}

export const codexElectronTrayUsageService: ElectronProviderTrayUsageService = {
  readUsage: readCodexRateLimits,
  formatUsage: formatCodexUsage,
}
