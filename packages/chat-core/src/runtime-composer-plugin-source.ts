import { normalizeProjectPluginNames } from './composer-plugin-scope'
import { isComposerAppSelectable } from './composer-plugin-metadata'
import { buildComposerPluginInventory } from './composer-plugin-inventory'
import type {
  RuntimeComposerCatalogSnapshot,
  RuntimeComposerCatalogTarget,
} from './runtime-composer-snapshot'
import type { LocalDeviceApp } from './runtime-composer-catalog'
import {
  mergeInstalledPluginSummaries,
  toWegentStoreInstalledPlugin,
} from './codex-installed-plugins'
import { mergeLocalInstalledWithStorePackages } from './installed-plugin-merge'
import { preferWeworkPersonalInstalled } from './personal-plugin-preference'
import { createPluginAssetResolver } from './plugin-assets'
import { createComposerPluginPresentation } from './composer-plugin-presentation'

const assetPaths = createPluginAssetResolver(path => path)
const presentation = createComposerPluginPresentation(assetPaths.resolveInstalledPluginLogoUrl)

export function composerAppsFromRuntimeSnapshot(
  snapshot: RuntimeComposerCatalogSnapshot,
  deviceId: string,
  translate: (key: string) => string
): LocalDeviceApp[] {
  const codex = snapshot.runtime === undefined || snapshot.runtime === 'codex'
  const claude = snapshot.runtime === 'claude_code' || snapshot.runtime === 'claude'
  if (!codex && (!claude || !snapshot.runtimePluginIds?.length)) return []
  const local = installedPluginsFromRuntimeSnapshot(snapshot, translate)
  return buildComposerPluginInventory({
    deviceId: snapshot.cloudInventoryDeviceId ?? deviceId,
    apps: snapshot.apps,
    localInstalledPlugins: local,
    cloudInstalledPlugins: snapshot.cloudInstalledPlugins,
    visiblePluginKeys: new Set(normalizeProjectPluginNames(snapshot.projectPluginIds)),
    presentation,
  })
}

export function installedPluginsFromRuntimeSnapshot(
  snapshot: RuntimeComposerCatalogSnapshot,
  translate: (key: string) => string
) {
  const codex = snapshot.runtime === undefined || snapshot.runtime === 'codex'
  const nativeKeys = new Set(snapshot.runtimePluginIds)
  const store = codex
    ? snapshot.store.plugins
    : snapshot.store.plugins.filter(plugin =>
        nativeKeys.has(`${plugin.name}@${plugin.marketplace}`)
      )
  return mergeLocalInstalledWithStorePackages(
    preferWeworkPersonalInstalled(
      mergeInstalledPluginSummaries(snapshot.marketplaces, [], translate)
    ),
    store.map(plugin => toWegentStoreInstalledPlugin(plugin, snapshot.store.storePath, translate))
  )
}

/** One instance per addressed composer; simultaneous menu readers share a single request. */
export function createRuntimeComposerPluginSource(
  read: (
    address: RuntimeComposerCatalogTarget,
    forceRefresh: boolean
  ) => Promise<RuntimeComposerCatalogSnapshot>,
  address: RuntimeComposerCatalogTarget,
  translate: (key: string) => string,
  resolveAsset: (path: string) => Promise<string>
) {
  let pending: Promise<RuntimeComposerCatalogSnapshot> | null = null
  let pendingApps: Promise<LocalDeviceApp[]> | null = null
  const load = () => {
    if (pending) return pending
    const request = read(address, true).finally(() => {
      if (pending === request) pending = null
    })
    pending = request
    return request
  }
  const availableApps = (snapshot: RuntimeComposerCatalogSnapshot, requireComplete = false) => {
    const apps = composerAppsFromRuntimeSnapshot(snapshot, address.deviceId, translate)
    const unavailable = snapshot.unavailableSources
    if (unavailable?.length && (requireComplete || !apps.some(isComposerAppSelectable))) {
      if (unavailable.includes('codex-marketplaces'))
        throw new Error('Could not read the installed Codex plugins')
      if (unavailable.includes('claude-plugins') || unavailable.includes('cloud-installed-plugins'))
        throw new Error('Could not read the installed plugins')
    }
    return apps
  }
  return {
    async listCapabilities(needs: { skills: boolean; plugins: boolean }) {
      if (!needs.skills && !needs.plugins) return { skills: [], apps: [] }
      const snapshot = await load()
      if (needs.skills && snapshot.unavailableSources?.includes('codex-skills'))
        throw new Error('Could not read the installed Codex skills')
      return {
        skills: needs.skills ? snapshot.skills : [],
        apps: needs.plugins ? availableApps(snapshot, true) : [],
      }
    },
    listApps: () => {
      if (pendingApps) return pendingApps
      const request = load()
        .then(snapshot => {
          const apps = availableApps(snapshot)
          return Promise.all(
            apps.map(async app => {
              const [logoUrl, logoUrlDark] = await Promise.all([
                app.logoUrl ? resolveAsset(app.logoUrl) : app.logoUrl,
                app.logoUrlDark ? resolveAsset(app.logoUrlDark) : app.logoUrlDark,
              ])
              return { ...app, logoUrl, logoUrlDark }
            })
          )
        })
        .finally(() => {
          if (pendingApps === request) pendingApps = null
        })
      pendingApps = request
      return request
    },
    listSkills: async () => (await load()).skills,
  }
}
