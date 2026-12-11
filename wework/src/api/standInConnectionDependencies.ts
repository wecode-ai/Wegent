import { satisfies } from 'semver'
import type { createPluginApi } from './plugins'
import type { ConnectionProviderDescriptor } from './standIn'

export type ConnectionDependencyPluginApi = Pick<
  ReturnType<typeof createPluginApi>,
  'listMarketplacePlugins' | 'installMarketplacePlugin' | 'updateInstalledPlugin'
>

type ProviderDependency = ConnectionProviderDescriptor['dependencies'][number]

const MAX_MARKETPLACE_CONCURRENCY = 4

function failure(code: string): Error {
  return Object.assign(new Error(code), { code })
}

function pluginEnabledConfigKeyPath(pluginId: string): string {
  return `plugins.${JSON.stringify(pluginId)}.enabled`
}

// Match the backend's plugin_marketplace_identity.py, without UI alias normalization.
function marketplaceForVisibility(visibility: string): string | undefined {
  const marketplaces: Record<string, string> = {
    public: 'wework',
    workspace: 'wegent',
    personal: 'wework-personal',
  }
  return marketplaces[visibility]
}

function dependencyIdentity(dependency: ProviderDependency) {
  const marketplaceId = dependency.resolved?.marketplaceId ?? dependency.source?.marketplaceId
  const pluginId = dependency.resolved?.pluginId ?? dependency.source?.pluginId
  return { marketplaceId, pluginId }
}

function isCloudMarketplace(marketplaceId: string | undefined): boolean {
  return ['wegent', 'wework'].includes(marketplaceId ?? '')
}

function indexDependenciesByAlias(
  dependencies: readonly ProviderDependency[] | undefined
): Map<string, ProviderDependency> {
  return new Map((dependencies ?? []).map(item => [item.alias, item]))
}

function selectProviderDependencies(
  provider: ConnectionProviderDescriptor,
  aliases: readonly string[]
): ProviderDependency[] {
  const byAlias = indexDependenciesByAlias(provider.dependencies)
  const selectedAliases = new Set<string>()
  for (const alias of aliases) {
    if (!byAlias.has(alias)) throw failure('invalid_dependency')
    selectedAliases.add(alias)
  }
  return provider.dependencies.filter(item => selectedAliases.has(item.alias))
}

function groupByPluginIdentity(
  dependencies: readonly ProviderDependency[],
  resolveIdentity: (dependency: ProviderDependency) => {
    marketplaceId: string | undefined
    pluginId: string | undefined
  }
) {
  const groups = new Map<
    string,
    { marketplaceId: string; pluginId: string; dependencies: ProviderDependency[] }
  >()
  for (const dependency of dependencies) {
    const { marketplaceId, pluginId } = resolveIdentity(dependency)
    if (!marketplaceId || !pluginId) throw failure('invalid_dependency')
    const key = `${marketplaceId}\0${pluginId}`
    const existing = groups.get(key)
    if (existing) existing.dependencies.push(dependency)
    else groups.set(key, { marketplaceId, pluginId, dependencies: [dependency] })
  }
  return [...groups.values()]
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (!items.length) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++
      results[current] = await worker(items[current])
    }
  }
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

async function resolveCloudMarketplaceTarget(
  plugins: ConnectionDependencyPluginApi,
  deviceId: string,
  marketplaceId: string,
  pluginId: string
) {
  const queryIndex = pluginId.lastIndexOf('@')
  const catalog = await plugins.listMarketplacePlugins({
    deviceId,
    q: queryIndex > 0 ? pluginId.slice(0, queryIndex) : pluginId,
  })
  const matches = catalog.items.filter(
    item =>
      item.sourceProvider === 'wegent' &&
      marketplaceForVisibility(item.visibility) === marketplaceId &&
      `${item.name}@${marketplaceForVisibility(item.visibility)}` === pluginId
  )
  if (matches.length !== 1) throw failure('dependency_catalog_unavailable')
  return matches[0]
}

export async function installStandInConnectionDependencies(options: {
  providerId: string
  aliases: string[]
  deviceId: string
  catalog(): Promise<{ items: ConnectionProviderDescriptor[] }>
  installNative(aliases: string[]): Promise<unknown>
  plugins?: ConnectionDependencyPluginApi
}): Promise<unknown> {
  const { providerId, aliases, deviceId, plugins } = options
  const provider = (await options.catalog()).items.find(item => item.id === providerId)
  if (!provider) throw failure('connection_unavailable')
  const selected = selectProviderDependencies(provider, aliases)
  const cloud: ProviderDependency[] = []
  const nativeAliases: string[] = []
  for (const item of selected) {
    if (isCloudMarketplace(item.source?.marketplaceId)) cloud.push(item)
    else nativeAliases.push(item.alias)
  }
  const missing = cloud.filter(item => item.status !== 'ready')
  if (missing.some(item => item.status !== 'missing')) throw failure('dependency_conflict')
  if (missing.length) {
    if (!plugins) throw failure('dependency_cloud_required')
    const groups = groupByPluginIdentity(missing, dependency => ({
      marketplaceId: dependency.source?.marketplaceId,
      pluginId: dependency.source?.pluginId,
    }))
    // The server-owned sourceProvider identifies the official cloud source. A
    // community listing or another Codex marketplace must never satisfy it.
    const targets = await mapWithConcurrency(groups, MAX_MARKETPLACE_CONCURRENCY, async group => {
      const target = await resolveCloudMarketplaceTarget(
        plugins,
        deviceId,
        group.marketplaceId,
        group.pluginId
      )
      for (const dependency of group.dependencies) {
        if (
          dependency.version &&
          dependency.version !== '*' &&
          (!target.version || !satisfies(target.version, dependency.version))
        ) {
          throw failure('dependency_conflict')
        }
      }
      if (target.installed && !target.enabled) throw failure('dependency_conflict')
      return target
    })
    // Validate the whole plan before changing any installation.
    for (const target of targets) await plugins.installMarketplacePlugin(target.id, deviceId)
    const refreshed = (await options.catalog()).items.find(item => item.id === providerId)
    const refreshedByAlias = indexDependenciesByAlias(refreshed?.dependencies)
    if (
      cloud.some(dependency => {
        const current = refreshedByAlias.get(dependency.alias)
        return !(
          current &&
          current.status === 'ready' &&
          current.source?.marketplaceId === dependency.source?.marketplaceId &&
          current.source?.pluginId === dependency.source?.pluginId
        )
      })
    )
      throw failure('dependency_not_ready')
  }
  return nativeAliases.length ? options.installNative(nativeAliases) : { success: true }
}

export async function enableStandInConnectionDependencies(options: {
  providerId: string
  aliases: string[]
  deviceId: string
  catalog(): Promise<{ items: ConnectionProviderDescriptor[] }>
  enableNative(keyPath: string): Promise<unknown>
  plugins?: ConnectionDependencyPluginApi
}): Promise<unknown> {
  const { providerId, aliases, deviceId, plugins } = options
  const provider = (await options.catalog()).items.find(item => item.id === providerId)
  if (!provider) throw failure('connection_unavailable')
  const selected = selectProviderDependencies(provider, aliases)
  const disabled = selected.filter(item => item.status !== 'ready')
  if (!disabled.length) return { success: true }
  if (disabled.some(item => item.status !== 'disabled')) throw failure('dependency_conflict')

  const cloudDisabled: ProviderDependency[] = []
  const nativeDisabled: ProviderDependency[] = []
  for (const item of disabled) {
    if (isCloudMarketplace(dependencyIdentity(item).marketplaceId)) cloudDisabled.push(item)
    else nativeDisabled.push(item)
  }

  const nativePluginIds = new Set<string>()
  let refreshedProvider: ConnectionProviderDescriptor | undefined
  if (cloudDisabled.length) {
    const cloudGroups = groupByPluginIdentity(cloudDisabled, dependencyIdentity)
    if (plugins) {
      const targets = await mapWithConcurrency(
        cloudGroups,
        MAX_MARKETPLACE_CONCURRENCY,
        async group => {
          const target = await resolveCloudMarketplaceTarget(
            plugins,
            deviceId,
            group.marketplaceId,
            group.pluginId
          )
          return { group, target }
        }
      )
      const updatedGroups: typeof targets = []
      for (const entry of targets) {
        const { target, group } = entry
        if (target.installed && target.installedPluginId != null && !target.enabled) {
          await plugins.updateInstalledPlugin(target.installedPluginId, { enabled: true }, deviceId)
          updatedGroups.push(entry)
        } else {
          nativePluginIds.add(group.pluginId)
        }
      }
      if (updatedGroups.length) {
        refreshedProvider = (await options.catalog()).items.find(item => item.id === providerId)
        const afterCloudByAlias = indexDependenciesByAlias(refreshedProvider?.dependencies)
        for (const { group } of updatedGroups) {
          if (
            group.dependencies.some(
              dependency => afterCloudByAlias.get(dependency.alias)?.status === 'disabled'
            )
          ) {
            nativePluginIds.add(group.pluginId)
          }
        }
      }
    } else {
      for (const group of cloudGroups) nativePluginIds.add(group.pluginId)
    }
  }
  for (const dependency of nativeDisabled) {
    const { pluginId } = dependencyIdentity(dependency)
    if (!pluginId) throw failure('invalid_dependency')
    nativePluginIds.add(pluginId)
  }
  if (nativePluginIds.size) {
    for (const pluginId of nativePluginIds) {
      await options.enableNative(pluginEnabledConfigKeyPath(pluginId))
    }
    refreshedProvider = (await options.catalog()).items.find(item => item.id === providerId)
  }
  const refreshedByAlias = indexDependenciesByAlias(refreshedProvider?.dependencies)
  if (disabled.some(dependency => refreshedByAlias.get(dependency.alias)?.status !== 'ready')) {
    throw failure('dependency_not_ready')
  }
  return { success: true }
}
