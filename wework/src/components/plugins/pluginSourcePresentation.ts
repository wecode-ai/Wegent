import { getInitializedBundledPluginMarketplace } from '@/desktop/localExecutor'
import { normalizeMarketplaceSource } from '@wegent/chat-core/codex-installed-plugins'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import {
  installedPluginMarketplaceId,
  marketplaceItemMarketplaceId,
  marketplacePluginDistribution,
  type PluginDistribution,
} from './pluginDistribution'

export const PLUGIN_SOURCE_PRESENTATION_ORDER = [
  'official',
  'public',
  'workspace',
  'personal',
  'builtin',
  'external',
] as const satisfies readonly (PluginDistribution | 'builtin')[]

export type PluginSourcePresentation = (typeof PLUGIN_SOURCE_PRESENTATION_ORDER)[number]

/** Stable source buckets preserve the existing rank within each source. */
export function orderPluginsByPresentationSource<T>(
  items: readonly T[],
  sourceOf: (item: T) => PluginSourcePresentation
): T[] {
  const buckets: Partial<Record<PluginSourcePresentation, T[]>> = {}
  for (const item of items) {
    const source = sourceOf(item)
    const bucket = (buckets[source] ??= [])
    bucket.push(item)
  }
  return PLUGIN_SOURCE_PRESENTATION_ORDER.flatMap(source => buckets[source] ?? [])
}

type BundledDeclaration = Pick<
  NonNullable<ReturnType<typeof getInitializedBundledPluginMarketplace>>,
  'id' | 'defaultPluginNames'
>

const declaredNames = new WeakMap<BundledDeclaration, ReadonlySet<string>>()

export function isBundledPluginIdentity(
  pluginKey: string,
  marketplaceId: string | null,
  declaration: BundledDeclaration | null = getInitializedBundledPluginMarketplace()
): boolean {
  if (!declaration || marketplaceId !== declaration.id) return false
  let names = declaredNames.get(declaration)
  if (!names) {
    names = new Set(declaration.defaultPluginNames ?? [])
    declaredNames.set(declaration, names)
  }
  return names.has(pluginKey)
}

export function isBundledInstalledPlugin(plugin: InstalledPlugin): boolean {
  return (
    typeof plugin.spec.pluginId !== 'number' &&
    plugin.spec.sourcePayload?.managedByWegent !== true &&
    isBundledPluginIdentity(plugin.spec.source.pluginKey, installedPluginMarketplaceId(plugin))
  )
}

export function installedPluginPresentationSource(plugin: {
  raw: InstalledPlugin
  distribution: PluginDistribution
}): PluginSourcePresentation {
  return isBundledInstalledPlugin(plugin.raw) ? 'builtin' : plugin.distribution
}

export function isBundledMarketplacePlugin(plugin: PluginMarketplaceItem): boolean {
  return (
    typeof plugin.id === 'string' &&
    plugin.latestReleaseId == null &&
    isBundledPluginIdentity(plugin.name, marketplaceItemMarketplaceId(plugin))
  )
}

export function isBundledPluginSource(pluginKey: string, marketplacePath?: string | null): boolean {
  const declaration = getInitializedBundledPluginMarketplace()
  return Boolean(
    declaration?.path &&
    normalizeMarketplaceSource(marketplacePath || declaration.path) ===
      normalizeMarketplaceSource(declaration.path) &&
    isBundledPluginIdentity(pluginKey.trim(), declaration.id, declaration)
  )
}

export function requiresPluginInstallWarning(plugin: PluginMarketplaceItem): boolean {
  const marketplacePath = plugin.manifest?.marketplacePath
  if (
    isBundledMarketplacePlugin(plugin) &&
    typeof marketplacePath === 'string' &&
    marketplacePath.trim() &&
    isBundledPluginSource(plugin.name, marketplacePath)
  ) {
    return false
  }
  // Other local marketplace metadata does not establish trusted publication provenance.
  if (
    typeof plugin.id !== 'number' ||
    !Number.isSafeInteger(plugin.id) ||
    plugin.id <= 0 ||
    typeof plugin.latestReleaseId !== 'number' ||
    !Number.isSafeInteger(plugin.latestReleaseId) ||
    plugin.latestReleaseId <= 0
  ) {
    return true
  }
  if (marketplacePluginDistribution(plugin) === 'personal' || plugin.sourceProvider === 'codex') {
    return true
  }
  return (
    plugin.visibility !== 'workspace' &&
    (plugin.visibility !== 'public' || plugin.sourceProvider !== 'wegent')
  )
}

export function pluginCategoryLabel(
  category: string | null | undefined,
  t: (key: string, fallback: string) => string
): string {
  return category?.trim() === 'Built-in Plugins'
    ? t('workbench.plugins_source_builtin', '内置插件')
    : category?.trim() || ''
}
