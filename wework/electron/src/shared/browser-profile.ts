export const AI_PERMISSIONS = [
  'browse',
  'interact',
  'upload',
  'download',
  'clipboard',
  'webTools',
  'history',
] as const
export const DEVICE_PERMISSIONS = ['camera', 'microphone', 'geolocation', 'notifications'] as const
export const SITE_PERMISSIONS = [...AI_PERMISSIONS, ...DEVICE_PERMISSIONS, 'annotations'] as const
export type SitePermission = (typeof SITE_PERMISSIONS)[number]
export type SiteDecision = 'allow' | 'ask' | 'block' | 'inherit'
export type BrowserRule = { origin: string; permission: SitePermission; decision: SiteDecision }
export type BrowserBookmark = { id: string; title: string; url: string; folder: string }
export type BrowserDataRange = 'hour' | 'day' | 'week' | 'month' | 'all'
export const RANGE_DAYS = { hour: 1 / 24, day: 1, week: 7, month: 30 } as const
export function validateDataRange(
  range: unknown,
  kinds: readonly string[] | null
): asserts range is BrowserDataRange {
  if (range === 'all') return
  if (
    typeof range !== 'string' ||
    !Object.hasOwn(RANGE_DAYS, range) ||
    !kinds?.length ||
    kinds.some(kind => !['history', 'downloads', 'permissions'].includes(kind))
  ) {
    throw new Error('This time range cannot be applied safely to all selected categories.')
  }
}
export interface BrowserImportItem {
  url: string
  title?: string
  folder?: string
  visitTimeMs?: number
}
export interface BrowserExtensionInfo {
  key: string
  name: string
  version: string
  permissions: string[]
  enabled: boolean
  pinned: boolean
  hasPopup: boolean
  failed?: boolean
}
export type BrowserHistoryActor = 'user' | 'agent' | 'unknown'
export interface BrowserDisplayOptions {
  fullUrl: boolean
  deviceToolbar: boolean
  bookmarks: 'always' | 'newTab' | 'never'
  memoryLimit: number
  recordHistory: boolean
}
export const DEFAULT_BROWSER_DISPLAY: BrowserDisplayOptions = {
  fullUrl: true,
  deviceToolbar: false,
  bookmarks: 'never',
  memoryLimit: 0,
  recordHistory: true,
}

export function siteOrigin(url: string) {
  try {
    const { origin, protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:' ? origin : null
  } catch {
    return null
  }
}

export function siteAccessOrigin(url: string) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin
    if (parsed.protocol === 'view-source:') {
      return siteOrigin(parsed.href.slice('view-source:'.length))
    }
    if (parsed.protocol === 'blob:') {
      return siteOrigin(parsed.origin)
    }
    return null
  } catch {
    return null
  }
}

/** True for view-source: or blob: URLs that must fail closed when lacking a valid web origin. */
export function isRestrictedSchemeUrl(url: string) {
  try {
    const { protocol } = new URL(url)
    return protocol === 'view-source:' || protocol === 'blob:'
  } catch {
    return /^\s*(?:view-source|blob)\s*:/i.test(url)
  }
}
