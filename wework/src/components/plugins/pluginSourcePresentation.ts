import { getInitializedBundledPluginMarketplace } from '@/desktop/localExecutor'
import { normalizeMarketplaceSource } from '@wegent/chat-core/codex-installed-plugins'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import { installedPluginMarketplaceId, marketplaceItemMarketplaceId } from './pluginDistribution'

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

export function pluginCategoryLabel(
  category: string | null | undefined,
  t: (key: string, fallback: string) => string
): string {
  return category?.trim() === 'Built-in Plugins'
    ? t('workbench.plugins_source_builtin', '内置插件')
    : category?.trim() || ''
}
