import type { RuntimeName, RuntimeTaskAddress } from './runtime'
import {
  decodeRuntimeSkills,
  type LocalDeviceApp,
  type LocalDeviceSkill,
} from './runtime-composer-catalog'
import type {
  CodexPluginMarketplaceEntry,
  CodexPluginSummary,
  WegentStoreListResult,
} from './codex-plugin-types'
import type { InstalledPlugin, PluginInterface } from './installed-plugin-types'
import {
  catalogArray,
  catalogRecord,
  catalogString,
  decodeCodexComposerApps,
  decodeCodexComposerSkills,
} from './codex-composer-catalog'

export type RuntimeComposerCatalogTarget =
  | RuntimeTaskAddress
  | {
      deviceId: string
      scope: 'workspace'
      workspacePath: string | null
      runtime?: RuntimeName
      taskId?: never
    }

export interface RuntimeComposerCatalogSnapshot {
  taskId: string | null
  runtime?: RuntimeName | null
  nativeCommands?: RuntimeComposerCommand[]
  runtimePluginIds?: string[]
  workspacePath: string
  projectPluginIds: string[]
  apps: LocalDeviceApp[]
  skills: LocalDeviceSkill[]
  marketplaces: CodexPluginMarketplaceEntry[]
  store: WegentStoreListResult
  cloudInstalledPlugins: InstalledPlugin[]
  cloudInventoryDeviceId?: string
  partial?: boolean
  unavailableSources?: string[]
}
export interface RuntimeComposerCommand {
  name: string
  description: string
}
function text(value: unknown): string | null {
  if (value == null) return null
  if (typeof value !== 'string') throw new Error('Invalid plugin catalog text')
  return value
}
function enabled(value: unknown): boolean {
  if (value == null) return true
  if (typeof value !== 'boolean') throw new Error('Invalid plugin catalog enabled state')
  return value
}
function optionalBoolean(value: unknown): boolean {
  if (value == null) return false
  if (typeof value !== 'boolean') throw new Error('Invalid plugin catalog partial state')
  return value
}
function authorSource(value: unknown) {
  const source = catalogRecord(value)
  if (typeof source.installed !== 'boolean' || typeof source.enabled !== 'boolean')
    throw new Error('Invalid plugin author state')
  return {
    source_path: catalogString(source.source_path),
    runtime_path: text(source.runtime_path) ?? undefined,
    installed: source.installed,
    enabled: source.enabled,
    version: text(source.version) ?? undefined,
  }
}
function pluginInterface(value: unknown): PluginInterface | null {
  if (value == null) return null
  const record = catalogRecord(value)
  for (const key of [
    'displayName',
    'shortDescription',
    'longDescription',
    'developerName',
    'category',
    'websiteUrl',
    'privacyPolicyUrl',
    'termsOfServiceUrl',
    'brandColor',
    'composerIcon',
    'logo',
    'logoDark',
    'logoUrl',
    'logoUrlDark',
    'composerIconUrl',
  ])
    text(record[key])
  for (const key of ['capabilities', 'screenshots', 'screenshotUrls']) {
    if (record[key] != null) catalogArray(record[key]).forEach(catalogString)
  }
  return { ...record, defaultPrompt: prompts(record.defaultPrompt) } as PluginInterface
}
function prompts(value: unknown): string[] | null {
  if (value == null) return null
  return typeof value === 'string' ? [value] : catalogArray(value).map(catalogString)
}
function summary(value: unknown): CodexPluginSummary {
  const plugin = catalogRecord(value)
  return {
    ...plugin,
    name: catalogString(plugin.name),
    id: text(plugin.id) || catalogString(plugin.name),
    remotePluginId: text(plugin.remotePluginId),
    localVersion: text(plugin.localVersion),
    source: plugin.source == null ? undefined : catalogRecord(plugin.source),
    enabled: enabled(plugin.enabled),
    installed: true,
    interface: pluginInterface(plugin.interface),
  }
}

/** An addressed snapshot retains all membership/authorization data for catalog merging. */
export function decodeRuntimeComposerSnapshot(
  address:
    | Pick<RuntimeTaskAddress, 'taskId'>
    | Extract<RuntimeComposerCatalogTarget, { scope: 'workspace' }>,
  value: unknown,
  cloudInstalledPlugins: InstalledPlugin[] = []
): RuntimeComposerCatalogSnapshot {
  const snapshot = catalogRecord(value)
  if ('scope' in address) {
    if (
      snapshot.scope !== 'workspace' ||
      snapshot.taskId !== null ||
      (address.runtime && snapshot.runtime !== address.runtime) ||
      snapshot.workspacePath !== (address.workspacePath ?? '')
    )
      throw new Error('Composer catalog belongs to another workspace')
  } else if (catalogString(snapshot.taskId) !== address.taskId) {
    throw new Error('Composer catalog belongs to another task')
  }
  const store = catalogRecord(snapshot.store)
  return {
    taskId: address.taskId ?? null,
    ...(snapshot.runtime !== undefined ? { runtime: text(snapshot.runtime) } : {}),
    ...(snapshot.runtimePluginIds !== undefined
      ? { runtimePluginIds: catalogArray(snapshot.runtimePluginIds).map(catalogString) }
      : {}),
    ...(snapshot.nativeCommands !== undefined
      ? {
          nativeCommands: catalogArray(snapshot.nativeCommands).map(item => {
            const command = catalogRecord(item)
            return {
              name: catalogString(command.name),
              description: text(command.description) ?? '',
            }
          }),
        }
      : {}),
    workspacePath:
      'scope' in address && address.workspacePath === null
        ? ''
        : catalogString(snapshot.workspacePath),
    projectPluginIds: catalogArray(snapshot.projectPluginIds).map(catalogString),
    apps: decodeCodexComposerApps(snapshot.apps),
    skills:
      snapshot.localSkills === undefined
        ? decodeCodexComposerSkills(snapshot.skills)
        : decodeRuntimeSkills(snapshot.localSkills),
    marketplaces: catalogArray(snapshot.marketplaces).map(item => {
      const marketplace = catalogRecord(item)
      return {
        name: catalogString(marketplace.name),
        path: text(marketplace.path),
        interface:
          marketplace.interface == null
            ? null
            : {
                displayName: text(catalogRecord(marketplace.interface).displayName),
              },
        plugins: catalogArray(marketplace.plugins).map(summary),
      }
    }),
    store: {
      storePath: catalogString(store.storePath),
      plugins: catalogArray(store.plugins).map(item => {
        const plugin = catalogRecord(item)
        const recovery = text(plugin.runtimeRecoveryError)?.trim()
        const cloudPluginId = plugin.cloudPluginId
        if (
          cloudPluginId != null &&
          (typeof cloudPluginId !== 'number' || !Number.isSafeInteger(cloudPluginId))
        )
          throw new Error('Invalid cloud plugin ID')
        const installedPluginId = plugin.installedPluginId
        if (
          installedPluginId != null &&
          (!Number.isSafeInteger(installedPluginId) || typeof installedPluginId !== 'number')
        )
          throw new Error('Invalid installed plugin ID')
        return {
          name: catalogString(plugin.name),
          packageId: catalogString(plugin.packageId),
          marketplace: catalogString(plugin.marketplace),
          pluginPath: recovery && plugin.pluginPath === '' ? '' : catalogString(plugin.pluginPath),
          runtimeRecoveryError: recovery,
          ...(plugin.materialization === 'author_source' &&
            plugin.authorSource != null && {
              materialization: 'author_source' as const,
              authorSource: authorSource(plugin.authorSource),
            }),
          enabled: enabled(plugin.enabled),
          cloudPluginId: cloudPluginId as number | null | undefined,
          installedPluginId: installedPluginId as number | null | undefined,
          displayName: text(plugin.displayName),
          description: text(plugin.description),
          version: text(plugin.version),
          logo: text(plugin.logo),
          category: text(plugin.category),
          defaultPrompt: prompts(plugin.defaultPrompt),
        }
      }),
    },
    cloudInstalledPlugins,
    partial: optionalBoolean(snapshot.partial),
    unavailableSources:
      snapshot.unavailableSources == null
        ? []
        : catalogArray(snapshot.unavailableSources).map(catalogString),
  }
}
