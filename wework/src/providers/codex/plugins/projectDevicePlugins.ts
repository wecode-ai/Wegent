import { decodeRuntimeComposerSnapshot } from '@wegent/chat-core/runtime-composer-snapshot'
import { installedPluginsFromRuntimeSnapshot } from '@wegent/chat-core/runtime-composer-plugin-source'
import { installedPluginMarketplaceId } from '@/components/plugins/pluginDistribution'
import {
  isCloudManagedInstalledPlugin,
  isWegentManagedStorePlugin,
  localPluginId,
} from '@wegent/chat-core/installed-plugin-merge'
import {
  getKnownLocalExecutorDeviceId,
  getKnownLocalExecutorRuntimeInstanceId,
} from '@/desktop/localExecutor'
import { getPluginMarketplaceAccountEpoch } from '@/features/plugins/pluginCatalogEpoch'
import { isLocalWorkbenchDeviceAlias } from '@/lib/workbench-device'
import { ExpiredPluginInventoryRequest } from './installedCatalog'
import {
  mergeInstalledPluginSummaries,
  toInstalledPlugin,
  isLocalMarketplacePath,
} from '@wegent/chat-core/codex-installed-plugins'
import type {
  CodexPluginMarketplaceEntry,
  CodexPluginDetail,
} from '@wegent/chat-core/codex-plugin-types'
import {
  createLocalCodexPluginApi,
  toMarketplaceItem,
  applyInstalledPluginsToMarketplaceItems,
  pluginEnabledConfig,
  installedPluginConfigId,
  writeCodexPluginEnabled,
  pluginMarketplaceIdentity,
  resolveRemoteInstallPluginNames,
  isRetriablePluginInstallCandidateError,
} from './localPluginApi'
import { isPluginSkill } from '../../skillOwnership'
import { createSkillInventory } from './skillInventory'
import { remotePluginInstallation } from './pluginInstallation'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import i18n from '@/i18n'
import {
  projectEditingCapabilities,
  projectEditingDeviceRevision,
  type ProjectPluginSupport,
} from '@/lib/project-editing-capabilities'
import {
  ProjectPluginsUnsupportedError,
  type ProjectDevicePluginApi,
  type ProjectPluginRequest,
} from '../../pluginContracts'

export { ProjectPluginsUnsupportedError, type ProjectDevicePluginApi, type ProjectPluginRequest }

export function writeDevicePluginEnabled(
  pluginId: string,
  enabled: boolean,
  request: ProjectPluginRequest
) {
  return request('runtime.codex.app_server.request', {
    method: 'config/value/write',
    params: pluginEnabledConfig(pluginId, enabled),
  })
}

/** A name or account installation ID alone is never proof of device membership. */
function deviceInventory(
  read: () => Promise<{ items: InstalledPlugin[]; partial?: boolean }>,
  write: (id: string, enabled: boolean, assertCurrent: () => void) => Promise<void>,
  revision: () => string | number
) {
  type Inventory = { items?: WeakSet<InstalledPlugin>; assertCurrent(): void }
  let current: Inventory | undefined
  return {
    getCacheScope: revision,
    async readInstalledPlugins() {
      const account = getPluginMarketplaceAccountEpoch()
      const owner = revision()
      const isCurrent = (): boolean =>
        snapshot === current &&
        owner === revision() &&
        account === getPluginMarketplaceAccountEpoch()
      const snapshot: Inventory = {
        assertCurrent() {
          if (!isCurrent()) throw new ExpiredPluginInventoryRequest()
        },
      }
      current = snapshot
      const inventory = await read()
      snapshot.assertCurrent()
      if (!inventory.partial) snapshot.items = new WeakSet(inventory.items)
      return { ...inventory, isCurrent }
    },
    async setPluginEnabled(plugin: InstalledPlugin, enabled: boolean) {
      if (!current?.items?.has(plugin)) throw new ExpiredPluginInventoryRequest()
      current.assertCurrent()
      if (isCloudManagedInstalledPlugin(plugin) || isWegentManagedStorePlugin(plugin))
        throw new Error('Managed plugins require account settings')
      const id = localPluginId(plugin)
      if (!id) throw new Error('Installed plugin identity is missing')
      await write(installedPluginConfigId(plugin, id), enabled, current.assertCurrent)
    },
  }
}

function pluginMatches(plugin: InstalledPlugin, item: PluginMarketplaceItem): boolean {
  return (
    pluginMarketplaceIdentity(
      String(plugin.spec.source.pluginKey || plugin.metadata.name || ''),
      installedPluginMarketplaceId(plugin) || ''
    ) === pluginMarketplaceIdentity(item.name, String(item.manifest.marketplaceId || ''))
  )
}

/** Project installation changes global activation only for a newly installed plugin. */
export function createLocalProjectDevicePluginApi(deviceId?: string): ProjectDevicePluginApi {
  const local = createLocalCodexPluginApi()
  let generation = 0
  return {
    ...deviceInventory(
      async () => {
        const result = await local.listInstalledPlugins({ requireComplete: true })
        if (
          !result.deviceId ||
          (deviceId &&
            !isLocalWorkbenchDeviceAlias(deviceId) &&
            deviceId !== result.deviceId &&
            deviceId !== getKnownLocalExecutorRuntimeInstanceId())
        )
          throw new ExpiredPluginInventoryRequest()
        return { items: result.items }
      },
      writeCodexPluginEnabled,
      () =>
        JSON.stringify([
          generation,
          getKnownLocalExecutorDeviceId(),
          getKnownLocalExecutorRuntimeInstanceId(),
        ])
    ),
    invalidate() {
      generation++
    },
    readState: local.readState,
    async installAvailablePlugin(item) {
      const before = await local.readState({ mergeAllMarketplaces: true, refresh: true })
      const existing = before.installedPlugins.find(plugin => pluginMatches(plugin, item))
      if (existing) return existing
      const installed = await local.installAvailablePlugin(item)
      if (installed.spec.enabled) {
        const id = localPluginId(installed)
        if (!id) throw new Error('Installed plugin identity is missing')
        await writeCodexPluginEnabled(installedPluginConfigId(installed, id), false)
      }
      return { ...installed, spec: { ...installed.spec, enabled: false } }
    },
  }
}

/** Each instance belongs to exactly one execution device; inventory never crosses devices. */
export function createRemoteProjectDevicePluginApi(
  deviceId: string,
  deviceRequest: ProjectPluginRequest
): ProjectDevicePluginApi {
  const request = <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    deviceRequest<T>('runtime.codex.app_server.request', { method, params })
  let generation = 0
  let inventoryRevision = 0
  let cached: Awaited<ReturnType<ProjectDevicePluginApi['readState']>> | null = null
  let deviceRevision: string | null = null
  let support: 'supported' | 'unsupported' | 'unknown' = 'unknown'
  let advertisedSupport: ProjectPluginSupport = 'unknown'
  let available = true
  let supportRequest: Promise<void> | null = null
  const invalidate = () => {
    generation += 1
    cached = null
    supportRequest = null
    support = advertisedSupport
  }
  const ensureSameRuntime = (revision: number) => {
    if (revision !== generation) throw new Error(i18n.t('common:workbench.project_runtime_changed'))
    if (!available) throw new Error(i18n.t('common:workbench.project_device_offline_settings'))
  }
  const remoteSkills = createSkillInventory(request)
  const installedInventory = async () => {
    ensureSameRuntime(generation)
    if (support === 'unsupported') throw new ProjectPluginsUnsupportedError()
    const revision = generation
    try {
      const result = await request<{ marketplaces: CodexPluginMarketplaceEntry[] }>(
        'plugin/installed',
        {}
      )
      ensureSameRuntime(revision)
      support = 'supported'
      return mergeInstalledPluginSummaries(result.marketplaces, [], key => i18n.t(key))
    } catch (error) {
      if (
        error instanceof Error &&
        /^(?:(?:unsupported_method|runtime_rpc_failed): )?Unsupported runtime RPC method: runtime\.codex\.app_server\.request$/.test(
          error.message.trim()
        )
      ) {
        if (revision === generation) support = 'unsupported'
        throw new ProjectPluginsUnsupportedError()
      }
      throw error
    }
  }
  const setEnabled = async (id: string, enabled: boolean) => {
    const revision = generation
    ensureSameRuntime(revision)
    await writeDevicePluginEnabled(id, enabled, deviceRequest)
    ensureSameRuntime(revision)
    inventoryRevision += 1
    cached = null
  }
  return {
    ...deviceInventory(
      async () => {
        ensureSameRuntime(generation)
        const address = { scope: 'workspace', workspacePath: null, runtime: 'codex' } as const
        const response = await deviceRequest('runtime.composer.catalog.read', {
          ...address,
          pluginsOnly: true,
        })
        const snapshot = decodeRuntimeComposerSnapshot({ ...address, deviceId }, response)
        return {
          items: installedPluginsFromRuntimeSnapshot(snapshot, key => i18n.t(key)),
          partial: snapshot.unavailableSources?.includes('codex-marketplaces'),
        }
      },
      setEnabled,
      () => generation
    ),
    async readRemoteSkills() {
      const revision = generation
      const account = getPluginMarketplaceAccountEpoch()
      const assertCurrent = () => {
        ensureSameRuntime(revision)
        if (account !== getPluginMarketplaceAccountEpoch())
          throw new ExpiredPluginInventoryRequest()
      }
      assertCurrent()
      const result = await remoteSkills.list(undefined, true)
      assertCurrent()
      const members = new WeakSet(result.skills)
      return {
        ...result,
        async setEnabled(skill, enabled) {
          assertCurrent()
          if (!members.has(skill) || isPluginSkill(skill)) throw new ExpiredPluginInventoryRequest()
          await remoteSkills.setEnabled(skill.path, enabled)
          assertCurrent()
        },
      }
    },
    observeDevice(device) {
      const revision = projectEditingDeviceRevision(device)
      if (revision === deviceRevision) return
      deviceRevision = revision
      available = Boolean(device && (device.status === 'online' || device.status === 'busy'))
      advertisedSupport = projectEditingCapabilities(device).plugins
      invalidate()
    },
    invalidate,
    async checkSupport() {
      ensureSameRuntime(generation)
      if (support === 'unsupported') throw new ProjectPluginsUnsupportedError()
      if (support === 'supported') return
      if (!supportRequest) {
        const pending = installedInventory().then(() => undefined)
        supportRequest = pending
        void pending
          .finally(() => {
            if (supportRequest === pending) supportRequest = null
          })
          .catch(() => undefined)
      }
      await supportRequest
    },
    async readState(params = {}) {
      if (cached && !params.refresh) return cached
      const revision = generation
      const readInventoryRevision = inventoryRevision
      const installedPlugins = await installedInventory()
      ensureSameRuntime(revision)
      const result = await request<{ marketplaces: CodexPluginMarketplaceEntry[] }>('plugin/list', {
        cwds: null,
      })
      ensureSameRuntime(revision)
      const marketplaceItems = applyInstalledPluginsToMarketplaceItems(
        result.marketplaces.flatMap(marketplace =>
          marketplace.plugins.map(plugin => toMarketplaceItem(marketplace, plugin))
        ),
        installedPlugins
      )
      const state = {
        marketplaceItems,
        installedPlugins,
        deviceId,
        marketplaces: result.marketplaces.map(marketplace => ({
          id: marketplace.name,
          name: marketplace.name,
          path: marketplace.path || marketplace.name,
        })),
        selectedMarketplaceId: result.marketplaces[0]?.name || '',
        marketplacePath: '',
        installRegistryPath: '',
      }
      if (readInventoryRevision === inventoryRevision) cached = state
      return state
    },
    async installAvailablePlugin(item) {
      const revision = generation
      const existing = (await installedInventory()).find(plugin => pluginMatches(plugin, item))
      ensureSameRuntime(revision)
      if (existing) return existing
      const marketplaceId = String(item.manifest.marketplaceId || '').trim()
      if (!marketplaceId || !item.name.trim())
        throw new Error('Plugin marketplace or name is missing')
      const marketplacePath =
        typeof item.manifest.marketplacePath === 'string' ? item.manifest.marketplacePath : ''
      const local = isLocalMarketplacePath(marketplacePath)
      const installNames = local
        ? [item.name]
        : await resolveRemoteInstallPluginNames(
            { id: marketplaceId, name: marketplaceId, path: marketplacePath || marketplaceId },
            item,
            async (_marketplace, pluginName) =>
              (
                await request<{ plugin: CodexPluginDetail }>('plugin/read', {
                  marketplacePath: null,
                  remoteMarketplaceName: marketplaceId,
                  pluginName,
                })
              ).plugin
          )
      let result: unknown
      for (let index = 0; index < installNames.length; index += 1) {
        ensureSameRuntime(revision)
        try {
          result = await request('plugin/install', {
            marketplacePath: local ? marketplacePath : null,
            remoteMarketplaceName: local ? null : marketplaceId,
            pluginName: installNames[index],
          })
          break
        } catch (error) {
          if (
            index === installNames.length - 1 ||
            !isRetriablePluginInstallCandidateError(
              error instanceof Error ? error.message : String(error)
            )
          )
            throw error
        }
      }
      ensureSameRuntime(revision)
      const installed = local
        ? toInstalledPlugin(
            { name: marketplaceId, path: marketplacePath, plugins: [] },
            {
              id: String(item.manifest.id || `${item.name}@${marketplaceId}`),
              name: item.name,
              installed: true,
              enabled: true,
              interface: item.interface,
            },
            undefined,
            key => i18n.t(key)
          )
        : remotePluginInstallation(item, result)
      await setEnabled(`${item.name}@${marketplaceId}`, false)
      return { ...installed, spec: { ...installed.spec, enabled: false } }
    },
  }
}
