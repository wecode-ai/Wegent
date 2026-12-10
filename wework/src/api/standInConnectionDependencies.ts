import { satisfies } from 'semver'
import type { createPluginApi } from './plugins'
import type { ConnectionProviderDescriptor } from './standIn'

export type ConnectionDependencyPluginApi = Pick<
  ReturnType<typeof createPluginApi>,
  'listMarketplacePlugins' | 'installMarketplacePlugin' | 'updateInstalledPlugin'
>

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

function dependencyIdentity(dependency: ConnectionProviderDescriptor['dependencies'][number]) {
  const marketplaceId = dependency.resolved?.marketplaceId ?? dependency.source?.marketplaceId
  const pluginId = dependency.resolved?.pluginId ?? dependency.source?.pluginId
  return { marketplaceId, pluginId }
}

function isCloudMarketplace(marketplaceId: string | undefined): boolean {
  return ['wegent', 'wework'].includes(marketplaceId ?? '')
}

async function resolveCloudMarketplaceTarget(
  plugins: ConnectionDependencyPluginApi,
  deviceId: string,
  dependency: ConnectionProviderDescriptor['dependencies'][number]
) {
  const { marketplaceId, pluginId } = dependencyIdentity(dependency)
  if (!marketplaceId || !pluginId) throw failure('invalid_dependency')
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
  if (aliases.some(alias => !provider.dependencies.some(item => item.alias === alias))) {
    throw failure('invalid_dependency')
  }
  const selected = provider.dependencies.filter(item => aliases.includes(item.alias))
  const cloud = selected.filter(item => isCloudMarketplace(item.source?.marketplaceId))
  const missing = cloud.filter(item => item.status !== 'ready')
  if (missing.some(item => item.status !== 'missing')) throw failure('dependency_conflict')
  if (missing.length) {
    if (!plugins) throw failure('dependency_cloud_required')
    // The server-owned sourceProvider identifies the official cloud source. A
    // community listing or another Codex marketplace must never satisfy it.
    const targets = await Promise.all(
      missing.map(async dependency => {
        const target = await resolveCloudMarketplaceTarget(plugins, deviceId, dependency)
        if (
          dependency.version &&
          dependency.version !== '*' &&
          (!target.version || !satisfies(target.version, dependency.version))
        ) {
          throw failure('dependency_conflict')
        }
        if (target.installed && !target.enabled) throw failure('dependency_conflict')
        return target
      })
    )
    // Validate the whole plan before changing any installation.
    for (const target of targets) await plugins.installMarketplacePlugin(target.id, deviceId)
    const refreshed = (await options.catalog()).items.find(item => item.id === providerId)
    if (
      cloud.some(
        dependency =>
          !refreshed?.dependencies.some(
            item =>
              item.alias === dependency.alias &&
              item.status === 'ready' &&
              item.source?.marketplaceId === dependency.source?.marketplaceId &&
              item.source?.pluginId === dependency.source?.pluginId
          )
      )
    )
      throw failure('dependency_not_ready')
  }
  const native = selected.filter(item => !cloud.includes(item)).map(item => item.alias)
  return native.length ? options.installNative(native) : { success: true }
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
  if (aliases.some(alias => !provider.dependencies.some(item => item.alias === alias))) {
    throw failure('invalid_dependency')
  }
  const selected = provider.dependencies.filter(item => aliases.includes(item.alias))
  const disabled = selected.filter(item => item.status !== 'ready')
  if (!disabled.length) return { success: true }
  if (disabled.some(item => item.status !== 'disabled')) throw failure('dependency_conflict')

  const cloudDisabled = disabled.filter(item =>
    isCloudMarketplace(dependencyIdentity(item).marketplaceId)
  )
  const nativeDisabled = disabled.filter(item => !cloudDisabled.includes(item))

  const nativePluginIds = new Set<string>()
  if (cloudDisabled.length) {
    if (plugins) {
      const targets = await Promise.all(
        cloudDisabled.map(async dependency => {
          const { pluginId } = dependencyIdentity(dependency)
          if (!pluginId) throw failure('invalid_dependency')
          const target = await resolveCloudMarketplaceTarget(plugins, deviceId, dependency)
          return { dependency, pluginId, target }
        })
      )
      for (const { target, pluginId } of targets) {
        if (target.installed && target.installedPluginId != null && !target.enabled) {
          await plugins.updateInstalledPlugin(target.installedPluginId, { enabled: true }, deviceId)
        } else {
          nativePluginIds.add(pluginId)
        }
      }
      const afterCloud = (await options.catalog()).items.find(item => item.id === providerId)
      for (const { dependency, pluginId } of targets) {
        const current = afterCloud?.dependencies.find(item => item.alias === dependency.alias)
        if (current?.status === 'disabled') nativePluginIds.add(pluginId)
      }
    } else {
      for (const dependency of cloudDisabled) {
        const { pluginId } = dependencyIdentity(dependency)
        if (!pluginId) throw failure('invalid_dependency')
        nativePluginIds.add(pluginId)
      }
    }
  }
  for (const dependency of nativeDisabled) {
    const { pluginId } = dependencyIdentity(dependency)
    if (!pluginId) throw failure('invalid_dependency')
    nativePluginIds.add(pluginId)
  }
  for (const pluginId of nativePluginIds) {
    await options.enableNative(pluginEnabledConfigKeyPath(pluginId))
  }
  const refreshed = (await options.catalog()).items.find(item => item.id === providerId)
  if (
    disabled.some(
      dependency =>
        !refreshed?.dependencies.some(
          item => item.alias === dependency.alias && item.status === 'ready'
        )
    )
  ) {
    throw failure('dependency_not_ready')
  }
  return { success: true }
}
