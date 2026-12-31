import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import {
  localQuotaAvailability,
  observeLocalQuotaCapability,
} from '@/api/local/localQuotaAvailability'
import type {
  RuntimeProviderUsageService,
  RuntimeUsageAvailability,
  RuntimeUsageDisplay,
  RuntimeUsageGroupDisplay,
  RuntimeUsageWindowDisplay,
} from '../contracts'
import { getLocalCodexAuthStatus } from './auth'

export interface CodexRateLimitWindow {
  usedPercent: number
  windowDurationMins: number | null
  resetsAt: number | null
}

export interface CodexRateLimitSnapshot {
  limitId: string | null
  limitName: string | null
  primary: CodexRateLimitWindow | null
  secondary: CodexRateLimitWindow | null
}

export interface CodexRateLimitsResponse {
  rateLimits?: CodexRateLimitSnapshot | null
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot | undefined> | null
}

const EMPTY_VALUE = '无'
const FIVE_HOUR_MINUTES = 5 * 60
const SEVEN_DAY_MINUTES = 7 * 24 * 60
const MILLISECONDS_PER_SECOND = 1000

function remainingPercent(window: CodexRateLimitWindow | null | undefined): number | null {
  if (!window || !Number.isFinite(window.usedPercent)) return null
  return Math.min(100, Math.max(0, Math.round(100 - window.usedPercent)))
}

function emptyWindow(label: '5h' | '7d'): RuntimeUsageWindowDisplay {
  return {
    id: label,
    label,
    title: label === '5h' ? '5小时额度' : '7天额度',
    value: EMPTY_VALUE,
    percent: null,
    resetsAt: null,
    hideWhenNull: label === '5h',
  }
}

function formatWindow(
  label: '5h' | '7d',
  window: CodexRateLimitWindow | null | undefined
): RuntimeUsageWindowDisplay {
  const percent = remainingPercent(window)
  if (percent === null) {
    return emptyWindow(label)
  }
  return {
    id: label,
    label,
    title: label === '5h' ? '5小时额度' : '7天额度',
    value: `${percent}%`,
    percent,
    resetsAt: window?.resetsAt ?? null,
    hideWhenNull: label === '5h',
  }
}

function windowsFromSnapshot(snapshot: CodexRateLimitSnapshot | null | undefined) {
  const windows = [snapshot?.primary, snapshot?.secondary]
  const fiveHour = formatWindow(
    '5h',
    windows.find(window => window?.windowDurationMins === FIVE_HOUR_MINUTES)
  )
  const sevenDay = formatWindow(
    '7d',
    windows.find(window => window?.windowDurationMins === SEVEN_DAY_MINUTES)
  )
  const display = [fiveHour, sevenDay]
  // Model-specific limits may omit the window length. Never assign a period by position.
  for (const key of ['primary', 'secondary'] as const) {
    const window = snapshot?.[key]
    const minutes = window?.windowDurationMins
    if (minutes === FIVE_HOUR_MINUTES || minutes === SEVEN_DAY_MINUTES) continue
    const percent = remainingPercent(window)
    if (percent === null) continue
    const label = minutes && minutes > 0 ? `${minutes}m` : key
    display.push({
      id: key,
      label,
      title: label,
      percent,
      value: `${percent}%`,
      resetsAt: window?.resetsAt ?? null,
    })
  }
  return {
    fiveHour,
    sevenDay,
    display: display.length > 2 ? display.filter(window => window.percent !== null) : display,
  }
}

function isEnglishLocale(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }
  return navigator.language.toLowerCase().startsWith('en')
}

function isSameLocalDate(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function formatCodexUsageResetTime(
  resetsAt: number | null,
  now = new Date()
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) {
    return null
  }

  const resetDate = new Date(resetsAt * MILLISECONDS_PER_SECOND)
  if (Number.isNaN(resetDate.getTime())) {
    return null
  }

  const english = isEnglishLocale()
  if (english) {
    const time = resetDate.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    })
    if (isSameLocalDate(resetDate, now)) {
      return time
    }
    const date = resetDate.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })
    return `${date}, ${time}`
  }

  const time = resetDate.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  if (isSameLocalDate(resetDate, now)) {
    return time
  }
  return `${resetDate.getMonth() + 1}月${resetDate.getDate()}日 ${time}`
}

function formatTooltipLine(window: RuntimeUsageWindowDisplay): string {
  const resetTime = formatCodexUsageResetTime(window.resetsAt)
  const resetText = resetTime
    ? isEnglishLocale()
      ? ` (resets ${resetTime})`
      : `（${resetTime} 重置）`
    : ''
  return `${window.title} ${window.value}${resetText}`
}

function formatLimitGroups(
  response: CodexRateLimitsResponse,
  summaryWindows: readonly RuntimeUsageWindowDisplay[]
): RuntimeUsageGroupDisplay[] | undefined {
  const byId = response.rateLimitsByLimitId
  const summary = byId?.codex ?? response.rateLimits
  const limits = new Map<string, CodexRateLimitSnapshot>()
  if (byId?.codex) limits.set('codex', byId.codex)
  if (response.rateLimits) {
    const id = response.rateLimits.limitId?.trim() || 'codex'
    if (!limits.has(id)) limits.set(id, response.rateLimits)
  }
  for (const [key, limit] of Object.entries(byId ?? {})) {
    if (limit && key.trim()) limits.set(key.trim(), limit)
  }
  if (limits.size === 1 && limits.has('codex')) return undefined

  const groups: RuntimeUsageGroupDisplay[] = []
  for (const [id, limit] of limits) {
    const formatted = limit === summary ? summaryWindows : windowsFromSnapshot(limit).display
    const windows = formatted.filter(window => window.percent !== null)
    if (!windows.length) continue
    const title = limit.limitName?.trim() || (id === 'codex' ? 'Codex' : id)
    groups.push({ id, title, windows })
  }
  return groups.some(group => group.id !== 'codex') ? groups : undefined
}

export function formatCodexUsageDisplay(
  response: CodexRateLimitsResponse | null | undefined
): RuntimeUsageDisplay {
  const snapshot = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits
  const { fiveHour, sevenDay, display: windows } = windowsFromSnapshot(snapshot)
  const groups = response && formatLimitGroups(response, windows)
  const status = groups || windows.some(window => window.percent !== null) ? 'available' : 'none'
  const trayFiveHourValue = fiveHour.percent === null ? '--' : fiveHour.value
  const traySevenDayValue = sevenDay.percent === null ? '--' : sevenDay.value
  const trayTitle = `5h ${trayFiveHourValue}\n7d ${traySevenDayValue}`
  return {
    status,
    windows,
    ...(groups && { groups }),
    trayTitle,
    tooltip: `${isEnglishLocale() ? 'Codex quota' : 'Codex 额度'}\n${formatTooltipLine(fiveHour)}\n${formatTooltipLine(sevenDay)}`,
  }
}

export function emptyCodexUsageDisplay(): RuntimeUsageDisplay {
  return formatCodexUsageDisplay(null)
}

async function discoverCodexAccount(): Promise<RuntimeUsageAvailability> {
  const publish = observeLocalQuotaCapability('codex')
  const status = await getLocalCodexAuthStatus({ startRuntime: false })
  publish(status.quota)
  return localQuotaAvailability.getSnapshot().codex ?? { available: false, scope: null }
}

export async function getLocalCodexUsageDisplay({
  readOnly = true,
} = {}): Promise<RuntimeUsageDisplay> {
  const availability = localQuotaAvailability.getSnapshot().codex
  if (!availability?.available) return emptyCodexUsageDisplay()
  const changedAccount = () => availability !== localQuotaAvailability.getSnapshot().codex
  try {
    // A manual refresh also detects accounts changed outside the workbench.
    // The new scope owns its own read when discovery publishes a different account.
    if (!readOnly) {
      await discoverCodexAccount()
      if (changedAccount()) return emptyCodexUsageDisplay()
    }
    await ensureLocalExecutorStarted()
    if (changedAccount()) return emptyCodexUsageDisplay()
    const response = await requestLocalExecutor<CodexRateLimitsResponse>(
      'runtime.codex.rate_limits.read'
    )
    return changedAccount() ? emptyCodexUsageDisplay() : formatCodexUsageDisplay(response)
  } catch (error) {
    if (error instanceof DshExecutorTransportError && error.code === 'codex_not_installed') {
      return emptyCodexUsageDisplay()
    }
    throw error
  }
}

export const codexUsageService: RuntimeProviderUsageService = {
  getUsageAvailability: discoverCodexAccount,
  getUsageDisplay: getLocalCodexUsageDisplay,
  getEmptyUsageDisplay: emptyCodexUsageDisplay,
  formatUsageResetTime: formatCodexUsageResetTime,
}
