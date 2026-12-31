const PLUGIN_USAGE_STORAGE_KEY = 'wework:plugin-usage-30d'
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

function normalizePluginKey(pluginName: string): string {
  return pluginName.trim().toLowerCase()
}

function readUsageMap(): Record<string, number[]> {
  const usage: Record<string, number[]> = Object.create(null)
  try {
    const raw = window.localStorage.getItem(PLUGIN_USAGE_STORAGE_KEY)
    if (!raw) return usage
    const parsed = JSON.parse(raw) as Record<string, unknown>
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value) && value.every(item => typeof item === 'number')) usage[key] = value
    }
  } catch {
    // Unavailable storage or a malformed history has no usable entries.
  }
  return usage
}

function writeUsageMap(map: Record<string, number[]>): void {
  window.localStorage.setItem(PLUGIN_USAGE_STORAGE_KEY, JSON.stringify(map))
}

// Scope a consistent cutoff and storage snapshot to one ranking operation.
export function createPluginUsageReader() {
  const cutoff = Date.now() - THIRTY_DAYS_MS
  const usage = readUsageMap()
  const counts = new Map<string, number>()
  return (pluginName: string) => {
    const key = normalizePluginKey(pluginName)
    const cached = counts.get(key)
    if (cached !== undefined) return cached
    let count = 0
    for (const timestamp of usage[key] ?? []) if (timestamp >= cutoff) count++
    counts.set(key, count)
    return count
  }
}

export function getPluginUseCount30d(pluginName: string): number {
  return pluginName.trim() ? createPluginUsageReader()(pluginName) : 0
}

function recordUsage(names: Set<string>): void {
  if (!names.size) return
  const map = readUsageMap()
  const now = Date.now()
  const cutoff = now - THIRTY_DAYS_MS
  for (const name of names) {
    const key = normalizePluginKey(name)
    map[key] = [...(map[key] ?? []).filter(timestamp => timestamp >= cutoff), now]
  }
  writeUsageMap(map)
}

export function recordPluginUsage(pluginName: string): void {
  if (pluginName.trim()) recordUsage(new Set([pluginName]))
}

const PLUGIN_MENTION_PATTERN = /\[\$([^\]]+)\]\((plugin:\/\/[^)]+)\)/g

export function recordPluginUsageFromInput(input: string): void {
  const seen = new Set<string>()
  for (const match of input.matchAll(PLUGIN_MENTION_PATTERN)) {
    const pluginName = match[1]?.trim()
    if (!pluginName || seen.has(pluginName)) continue
    seen.add(pluginName)
  }
  recordUsage(seen)
}
