import { createPluginUsageReader } from './pluginUsage'
import type { LocalDeviceApp } from '@wegent/chat-core/runtime-composer-catalog'
import { displayAppName } from './composerMentionCandidates'

export const RECENT_PLUGIN_APPS_KEY = 'wework:composer:recent-plugin-apps'

export function readRecentPluginAppIds(): Map<string, number> {
  try {
    const raw = window.localStorage.getItem(RECENT_PLUGIN_APPS_KEY) || '[]'
    const recent = JSON.parse(raw) as unknown
    if (!Array.isArray(recent) || !recent.every(item => typeof item === 'string')) {
      return new Map()
    }
    return new Map(recent.map((id, index) => [id, index]))
  } catch {
    return new Map()
  }
}

/**
 * Sort installed composer plugins by personal 30-day usage (desc),
 * then recent picker selection, then display name.
 * Usage keys match mention display names recorded by recordPluginUsageFromInput.
 */
export function createComposerPluginComparator(recentIds?: Map<string, number>) {
  let count: ReturnType<typeof createPluginUsageReader> | undefined
  return (left: LocalDeviceApp, right: LocalDeviceApp): number => {
    count ??= createPluginUsageReader()
    const leftName = displayAppName(left)
    const rightName = displayAppName(right)
    const difference = count(rightName) - count(leftName)
    if (difference) return difference

    recentIds ??= readRecentPluginAppIds()
    const leftRecent = recentIds.get(left.id) ?? Number.MAX_SAFE_INTEGER
    const rightRecent = recentIds.get(right.id) ?? Number.MAX_SAFE_INTEGER
    return leftRecent - rightRecent || leftName.localeCompare(rightName)
  }
}

export function sortComposerPluginsByUsage(
  apps: LocalDeviceApp[],
  recentIds?: Map<string, number>
): LocalDeviceApp[] {
  return [...apps].sort(createComposerPluginComparator(recentIds))
}
