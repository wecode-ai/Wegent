import type { LocalDeviceApp, PluginPathComponent } from './runtime-composer-catalog'

/** Installed membership independent of a desktop API or a marketplace transport. */
export interface ComposerInstalledPlugin {
  metadata: Record<string, unknown>
  spec: {
    source: {
      pluginKey: string
      catalogItemId?: string | number | null
      marketplace?: string | null
      providerKey?: string | null
    }
    sourcePayload?: Record<string, unknown> | null
    visibility?: string
    enabled: boolean
    installState: string
    displayName: string
    description: string
    components?: {
      skills?: PluginPathComponent[]
      commands?: PluginPathComponent[]
      templates?: PluginPathComponent[]
      apps?: PluginPathComponent[]
    }
  }
}
export interface ComposerPluginPresentation {
  shortDescription?: string | null
  logoUrl?: string | null
  logoUrlDark?: string | null
  trialTemplates?: PluginPathComponent[]
}
export function marketplaceNameForVisibility(visibility?: string | null): string | null {
  switch (visibility) {
    case 'personal':
      return 'wework-personal'
    case 'workspace':
      return 'wegent'
    case 'public':
      return 'wework'
    default:
      return null
  }
}
export function managedComposerMarketplaceName(plugin: ComposerInstalledPlugin): string | null {
  const provider = plugin.spec.source.providerKey
  if (provider !== 'wegent-market' && provider !== 'wegent-marketplace') return null
  return marketplaceNameForVisibility(plugin.spec.visibility) ?? 'wegent'
}
function normalized(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

export function composerAppPluginKey(app: LocalDeviceApp): string {
  const pluginKey = app.pluginKey?.trim()
  if (pluginKey) return pluginKey
  if (app.source === 'installed-plugin') {
    return app.id.replace(/^plugin:/, '')
  }
  if (app.source === 'wegent-connector') {
    return app.id.replace(/^wegent:/, '')
  }
  return app.pluginDisplayNames?.[0] ?? app.id
}

/** A package reference can enter chat to authorize; an inaccessible app cannot be invoked. */
export function composerAppNeedsAuthorization(app: LocalDeviceApp): boolean {
  return (
    app.source === 'installed-plugin' &&
    app.skillPath?.startsWith('plugin://') === true &&
    app.isAccessible === false
  )
}

export function isComposerAppSelectable(app: LocalDeviceApp): boolean {
  return (
    app.isEnabled !== false && (app.isAccessible !== false || composerAppNeedsAuthorization(app))
  )
}

function pluginKeys(plugin: ComposerInstalledPlugin) {
  const { source, sourcePayload, components } = plugin.spec
  const aliases = [
    source.pluginKey,
    source.catalogItemId,
    typeof sourcePayload?.pluginName === 'string' ? sourcePayload.pluginName : null,
    typeof sourcePayload?.remotePluginId === 'string' ? sourcePayload.remotePluginId : null,
    plugin.metadata.name,
  ]
    .map(value => normalized(String(value ?? '')))
    .filter(Boolean)
  const apps = Array.isArray(components?.apps) ? components.apps : []
  const commands = Array.isArray(components?.commands) ? components.commands : []
  const templates = Array.isArray(components?.templates) ? components.templates : commands
  const appIds = [
    ...apps.map(app => app.path),
    ...templates.flatMap(app => [app.path, ...(app.materializedAppIds ?? [])]),
  ]
    .map(normalized)
    .filter(Boolean)
  // Display names match picker entries but cannot bind a template to an application.
  const identifiers = [...aliases, ...appIds]
  const displayName = normalized(plugin.spec.displayName)
  if (displayName) aliases.push(displayName)
  for (const entry of [...apps, ...templates]) {
    const name = normalized(entry.name)
    if (name) appIds.push(name)
  }
  return { aliases, appIds, identifiers }
}

function firstMatch(index: Map<string, number>, keys: string[]): number | undefined {
  let first: number | undefined
  for (const key of keys) {
    const position = index.get(normalized(key))
    if (position !== undefined && (first === undefined || position < first)) first = position
  }
  return first
}

function indexComposerPlugins<Plugin extends ComposerInstalledPlugin>(plugins: Plugin[]) {
  const byApp = new Map<string, number>()
  const byAlias = new Map<string, number>()
  const rows = plugins.map((plugin, position) => {
    const { aliases, appIds, identifiers } = pluginKeys(plugin)
    for (const key of appIds) if (!byApp.has(key)) byApp.set(key, position)
    for (const key of aliases) if (!byAlias.has(key)) byAlias.set(key, position)
    return { plugin, appIds: new Set(appIds), identifiers: new Set(identifiers) }
  })
  return (app: LocalDeviceApp) => {
    // Scores 4 through 1, with ties resolved in the original installation order.
    const position =
      firstMatch(byApp, [app.id, app.name]) ??
      firstMatch(byAlias, app.pluginDisplayNames ?? []) ??
      byAlias.get(normalized(app.id)) ??
      byAlias.get(normalized(app.name))
    return position === undefined ? undefined : rows[position]
  }
}

export function isComposerVisiblePlugin(plugin: ComposerInstalledPlugin): boolean {
  return (
    Boolean(plugin.spec.enabled) &&
    (plugin.spec.installState === 'installed' ||
      plugin.spec.installState === 'update_available' ||
      (plugin.spec.installState === 'not_installed' &&
        plugin.spec.sourcePayload?.localPresent === true))
  )
}

function pluginMentionPath(plugin: ComposerInstalledPlugin): string | undefined {
  const payload = plugin.spec.sourcePayload
  const payloadRecord = payload && typeof payload === 'object' ? payload : {}
  const metadataName = typeof plugin.metadata.name === 'string' ? plugin.metadata.name : null
  const metadataNamespace =
    typeof plugin.metadata.namespace === 'string' ? plugin.metadata.namespace : null
  const pluginName =
    (typeof payloadRecord.pluginName === 'string' && payloadRecord.pluginName.trim()) ||
    (typeof payloadRecord.remotePluginId === 'string' && payloadRecord.remotePluginId.trim()) ||
    plugin.spec.source?.pluginKey ||
    metadataName
  const marketplaceName =
    (typeof payloadRecord.marketplaceName === 'string' && payloadRecord.marketplaceName.trim()) ||
    managedComposerMarketplaceName(plugin) ||
    plugin.spec.source?.marketplace ||
    // Cloud ComposerInstalledPlugin rows use namespace "default"; composer mentions need the
    // marketplace id selected by visibility, not the Kind namespace.
    (metadataNamespace && metadataNamespace !== 'default' ? metadataNamespace : null)
  if (typeof pluginName !== 'string' || !pluginName.trim()) return
  if (typeof marketplaceName !== 'string' || !marketplaceName.trim()) return
  return `plugin://${pluginName}@${marketplaceName}`
}

function skillFilePath(path: string): string {
  return path.endsWith('/SKILL.md') ? path : `${path.replace(/\/+$/, '')}/SKILL.md`
}

function installedPluginAsComposerApp(
  plugin: ComposerInstalledPlugin,
  presentation: ComposerPluginPresentation
): LocalDeviceApp | null {
  const metadataName = typeof plugin.metadata.name === 'string' ? plugin.metadata.name : null
  const displayName = plugin.spec.displayName || plugin.spec.source?.pluginKey || metadataName
  const pluginKey = plugin.spec.source?.pluginKey || metadataName
  if (!displayName || !pluginKey) return null

  const mentionPath = pluginMentionPath(plugin)
  const skills = Array.isArray(plugin.spec.components?.skills) ? plugin.spec.components.skills : []
  const skill = skills.find(item => item.path && item.name)
  const commands = Array.isArray(plugin.spec.components?.commands)
    ? plugin.spec.components.commands
    : []
  const command = commands.find(item => item.path && item.name)
  // Marketplace mention paths are preferred so cloud plugins stay selectable even
  // when the local skill file has not been materialized yet.
  const skillPath =
    mentionPath ||
    (skill ? skillFilePath(skill.path) : null) ||
    (command ? `command://${pluginKey}` : null)
  if (!skillPath) return null

  const { shortDescription, logoUrl, logoUrlDark, trialTemplates } = presentation
  return {
    id: `plugin:${pluginKey}`,
    name: displayName,
    pluginKey,
    description: shortDescription || plugin.spec.description || skill?.description || null,
    logoUrl: logoUrl,
    logoUrlDark: logoUrlDark,
    isAccessible: true,
    isEnabled: true,
    pluginDisplayNames: [displayName],
    source: 'installed-plugin',
    skillPath,
    trialTemplates: trialTemplates,
  }
}

export function enrichComposerApps<Plugin extends ComposerInstalledPlugin>(
  apps: LocalDeviceApp[],
  installedPlugins: Plugin[],
  presentation: (plugin: Plugin) => ComposerPluginPresentation
): LocalDeviceApp[] {
  if (!apps.length) return []
  const bestPluginForApp = indexComposerPlugins(installedPlugins)
  const seen = new Set<string>()
  return apps
    .flatMap<LocalDeviceApp>(app => {
      const match = bestPluginForApp(app)
      // Composer only lists installed plugins. Remote Codex apps and authorized
      // cloud connectors are not shown unless they match an installed plugin.
      if (!match || !isComposerVisiblePlugin(match.plugin)) return []
      const { plugin, appIds, identifiers } = match
      // Name aliases help identify packages, but are not an app dependency.
      // A package with local skills can run independently of an unrelated app.
      // Keep app authorization conservative when only a summary is available.
      const declaredId = normalized(
        app.source === 'wegent-connector' ? app.id.replace(/^wegent:/, '') : app.id
      )
      if (plugin.spec.components?.skills?.length && !appIds.has(declaredId)) return []

      const pluginPresentation = presentation(plugin)
      if (app.isAccessible === false) {
        const entry = installedPluginAsComposerApp(plugin, pluginPresentation)
        return entry
          ? [
              {
                ...entry,
                isAccessible: false,
                isEnabled: entry.isEnabled !== false && app.isEnabled !== false,
                installUrl: app.installUrl,
              },
            ]
          : []
      }
      const { shortDescription, logoUrl, logoUrlDark, trialTemplates } = pluginPresentation
      return [
        {
          ...app,
          name: plugin.spec.displayName || app.name,
          pluginKey: plugin.spec.source.pluginKey,
          pluginUri: identifiers.has(declaredId) ? pluginMentionPath(plugin) : undefined,
          description: shortDescription || plugin.spec.description || app.description || null,
          logoUrl: logoUrl || app.logoUrl || null,
          logoUrlDark: logoUrlDark || app.logoUrlDark || null,
          pluginDisplayNames: [
            ...new Set(
              [plugin.spec.displayName, ...(app.pluginDisplayNames ?? [])].filter(Boolean)
            ),
          ],
          trialTemplates: trialTemplates,
        },
      ]
    })
    .filter(app => {
      if (seen.has(app.id)) return false
      seen.add(app.id)
      return true
    })
}

/** Include enabled installed plugins that have no Codex/app entry yet (e.g. skill-only). */
export function appendInstalledPluginsAsComposerApps<Plugin extends ComposerInstalledPlugin>(
  apps: LocalDeviceApp[],
  installedPlugins: Plugin[],
  presentation: (plugin: Plugin) => ComposerPluginPresentation
): LocalDeviceApp[] {
  // Match against the projected apps, including authorization entries and renamed apps.
  const appKeys = new Set<string>()
  const pluginNames = new Set<string>()
  for (const app of apps) {
    appKeys.add(normalized(app.id))
    appKeys.add(normalized(app.name))
    for (const name of app.pluginDisplayNames ?? []) pluginNames.add(normalized(name))
  }
  const extras: LocalDeviceApp[] = []
  for (const plugin of installedPlugins) {
    if (!isComposerVisiblePlugin(plugin)) continue
    if (apps.length) {
      const { appIds, aliases } = pluginKeys(plugin)
      if (
        appIds.some(key => appKeys.has(key)) ||
        aliases.some(key => appKeys.has(key) || pluginNames.has(key))
      )
        continue
    }
    const entry = installedPluginAsComposerApp(plugin, presentation(plugin))
    if (entry) extras.push(entry)
  }
  return extras.length > 0 ? [...apps, ...extras] : apps
}
