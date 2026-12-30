import { requestLocalExecutor } from '@/desktop/localExecutor'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import type {
  LocalExecutorRequest,
  RuntimeProviderUsageService,
  RuntimeUsageAvailability,
  RuntimeUsageDisplay,
  RuntimeUsageGroupDisplay,
  RuntimeUsageWindowDisplay,
} from '../../../contracts'

export interface AntigravityUsageBucket {
  id?: string | null
  name?: string
  window?: string
  remainingFraction?: number
  resetsAt?: number | null
}

export interface AntigravityUsageGroup {
  name?: string
  buckets?: AntigravityUsageBucket[]
}

export interface AntigravityUsageResponse {
  groups?: AntigravityUsageGroup[]
}

const MILLISECONDS_PER_SECOND = 1000

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

function isEnglishLocale(locale?: string): boolean {
  const candidate = locale?.trim()
  if (candidate) {
    return candidate.toLowerCase().startsWith('en')
  }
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

export function formatAntigravityUsageResetTime(
  resetsAt: number | null,
  now = new Date(),
  locale?: string
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) {
    return null
  }

  const resetDate = new Date(resetsAt * MILLISECONDS_PER_SECOND)
  if (Number.isNaN(resetDate.getTime())) {
    return null
  }

  if (isEnglishLocale(locale)) {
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

function normalizeGroupTitle(rawName: string): string {
  const trimmed = rawName.trim()
  if (/^gemini(?:\s+models)?$/i.test(trimmed)) {
    return 'Gemini'
  }
  if (/^claude\s+(?:and|&|\/)\s+gpt(?:\s+models)?$/i.test(trimmed)) {
    return 'Claude / GPT'
  }
  return trimmed.replace(/\s+models$/i, '').trim() || trimmed
}

function windowSortRank(windowKey: string): number {
  const normalized = windowKey.trim().toLowerCase()
  if (normalized === '5h') return 0
  if (normalized === 'weekly' || normalized === '7d') return 1
  return 2
}

function formatBucketTitle(bucket: AntigravityUsageBucket, english: boolean): string {
  const windowKey = (bucket.window ?? '').trim().toLowerCase()
  if (windowKey === '5h') {
    return english ? '5-hour quota' : '5小时额度'
  }
  if (windowKey === 'weekly' || windowKey === '7d') {
    return english ? '7-day quota' : '7天额度'
  }
  return bucket.name?.trim() || bucket.window?.trim() || (english ? 'Quota' : '额度')
}

export function formatAntigravityUsageDisplay(
  response: AntigravityUsageResponse | null | undefined
): RuntimeUsageDisplay {
  const english = isEnglishLocale()
  const rawGroups = Array.isArray(response?.groups) ? response.groups : []
  const groups: RuntimeUsageGroupDisplay[] = []
  const flatWindows: RuntimeUsageWindowDisplay[] = []

  rawGroups.forEach((group, groupIndex) => {
    const rawTitle = typeof group?.name === 'string' ? group.name.trim() : ''
    if (!rawTitle) return
    const title = normalizeGroupTitle(rawTitle)
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    const indexedBuckets = rawBuckets
      .map((bucket, index) => ({ bucket, index }))
      .filter(
        ({ bucket }) =>
          typeof bucket?.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
      )
      .sort((left, right) => {
        const rankDelta =
          windowSortRank(left.bucket.window ?? '') - windowSortRank(right.bucket.window ?? '')
        return rankDelta !== 0 ? rankDelta : left.index - right.index
      })

    const windows: RuntimeUsageWindowDisplay[] = indexedBuckets.map(({ bucket }, bucketIndex) => {
      const percent = clampPercent((bucket.remainingFraction ?? 0) * 100)
      const label = (bucket.window ?? '').trim() || `w-${bucketIndex}`
      const id = bucket.id?.trim() || `${groupIndex}-${label}-${bucketIndex}`
      const resetsAt =
        typeof bucket.resetsAt === 'number' && Number.isFinite(bucket.resetsAt)
          ? bucket.resetsAt
          : null
      return {
        id,
        label,
        title: formatBucketTitle(bucket, english),
        value: `${percent}%`,
        percent,
        resetsAt,
      }
    })

    if (windows.length > 0) {
      groups.push({
        id: `group-${groupIndex}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        title,
        windows,
      })
      flatWindows.push(...windows)
    }
  })

  return {
    status: groups.length > 0 ? 'available' : 'none',
    windows: flatWindows,
    groups,
    trayTitle: '',
    tooltip: english ? 'Antigravity quota' : 'Antigravity 额度',
  }
}

export function emptyAntigravityUsageDisplay(): RuntimeUsageDisplay {
  return formatAntigravityUsageDisplay(null)
}

export async function getAntigravityUsageAvailability(
  request: LocalExecutorRequest = requestLocalExecutor,
  desktopRuntime: boolean = isDesktopRuntime()
): Promise<RuntimeUsageAvailability> {
  if (!desktopRuntime) {
    return { available: false, scope: null }
  }
  try {
    const result = await request<{ available?: boolean; scope?: string | null }>(
      'runtime.runner.acp_provider.usage',
      {
        checkOnly: true,
      }
    )
    const available = result.available === true
    const scope =
      available && typeof result.scope === 'string' && result.scope.trim()
        ? result.scope.trim()
        : null
    return { available, scope }
  } catch {
    return { available: false, scope: null }
  }
}

export async function getAntigravityUsageDisplay(
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<RuntimeUsageDisplay> {
  const response = await request<AntigravityUsageResponse>('runtime.runner.acp_provider.usage')
  return formatAntigravityUsageDisplay(response)
}

export const antigravityUsageService: RuntimeProviderUsageService = {
  getUsageAvailability: () => getAntigravityUsageAvailability(),
  getUsageDisplay: () => getAntigravityUsageDisplay(),
  getEmptyUsageDisplay: emptyAntigravityUsageDisplay,
  formatUsageResetTime: formatAntigravityUsageResetTime,
}
