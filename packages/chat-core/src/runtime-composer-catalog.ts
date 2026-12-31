export interface LocalDeviceSkill {
  name: string
  description: string
  short_description?: string | null
  path: string
  source: 'claude' | 'codex' | string
  scope?: 'user' | 'system' | 'repo' | 'admin' | string
  source_label?: string | null
  source_priority?: number
  origin?: 'local' | 'wegent' | string
  plugin_name?: string | null
  plugin_provider?: string | null
  plugin_version?: string | null
  mtime?: number
}

export interface LocalDeviceApp {
  id: string
  name: string
  pluginKey?: string | null
  /** Installed package identity for an app that keeps its own invocation address. */
  pluginUri?: string
  description?: string | null
  logoUrl?: string | null
  logoUrlDark?: string | null
  installUrl?: string | null
  isAccessible?: boolean
  isEnabled?: boolean
  pluginDisplayNames?: string[]
  source?: 'codex-app' | string
  skillPath?: string | null
  trialTemplates?: PluginPathComponent[]
}

export interface PluginPathComponent {
  name: string
  path: string
  description?: string | null
  category?: string | null
  canonicalConnectorId?: string | null
  logoUrl?: string | null
  logoUrlDark?: string | null
  materializedAppIds?: string[]
  unavailableReason?: string | null
}

export function decodeRuntimeSkills(stdout: unknown): LocalDeviceSkill[] {
  const data: unknown = typeof stdout === 'string' ? JSON.parse(stdout) : stdout
  if (!Array.isArray(data)) throw new Error('Invalid runtime skill catalog')
  const skills = new Map<string, LocalDeviceSkill>()
  for (const item of data) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.name !== 'string' ||
      typeof item.path !== 'string'
    )
      throw new Error('Invalid runtime skill catalog entry')
    const skill = item as LocalDeviceSkill
    const key = skill.name.trim().toLowerCase()
    if (!key) continue
    const previous = skills.get(key)
    const rank = skill.source_priority ?? 99
    const previousRank = previous?.source_priority ?? 99
    if (
      !previous ||
      rank < previousRank ||
      (rank === previousRank && (skill.mtime ?? 0) > (previous.mtime ?? 0))
    )
      skills.set(key, skill)
  }
  return [...skills.values()].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
  )
}
