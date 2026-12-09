// @vitest-environment node

import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  toInstalledPlugin,
  toWegentStoreInstalledPlugin,
} from '@wegent/chat-core/codex-installed-plugins'
import {
  clearLocalCodexPluginsReadStateCache,
  createLocalCodexPluginApi,
  peekLocalCodexPluginsReadState,
} from './codexPlugins'
import {
  recordBundledPluginManifestUpdate,
  resetBundledPluginManifestGenerationForTests,
} from '@/desktop/bundledPluginManifestGeneration'
import { verifyReconciledPluginInventory } from '@/features/plugins/pluginRefreshReconciliation'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  personalPath: '',
  defaultPluginNames: [] as string[],
  bundledUpdatedResult: undefined as boolean | undefined,
  onEnsureBundledPluginInstalled: null as (() => void) | null,
}))

vi.mock('@/api/local/runtimeAuthStatus', () => ({
  getLocalCodexAuthStatus: vi.fn().mockResolvedValue({ sha256: 'test-account' }),
}))

vi.mock('@/lib/runtime-environment', () => ({
  isDesktopRuntime: () => true,
  isElectronRuntime: () => true,
}))

vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorStarted: async () => ({ deviceId: 'device' }),
  ensureBundledPluginMarketplaceRegistered: async () => undefined,
  initializeBundledPluginMarketplace: async () => null,
  ensureBundledPluginInstalled: async () => {
    mocks.onEnsureBundledPluginInstalled?.()
    return mocks.bundledUpdatedResult
  },
  withBundledPluginUpdatesPaused: (_name: string, mutation: () => Promise<unknown>) => mutation(),
  resumeBundledPluginUpdates: vi.fn(),
  getInitializedBundledPluginMarketplace: () =>
    mocks.personalPath
      ? {
          id: 'wework-personal',
          path: mocks.personalPath,
          defaultPluginNames: mocks.defaultPluginNames,
        }
      : null,
  getKnownLocalExecutorDeviceId: () => 'device',
  getKnownLocalExecutorRuntimeInstanceId: () => 'test-runtime',
  requestLocalExecutor: (...args: unknown[]) => mocks.request(...args),
}))

const membership = {
  id: 'tianhe-direct@wework-personal',
  name: 'tianhe-direct',
  installed: true,
  enabled: true,
  source: { source: 'local', path: './plugins/tianhe-direct' },
}
const personal = {
  name: 'wework-personal',
  path: '/executor/personal',
  plugins: [membership],
}

function managedPersonalPackage() {
  return toWegentStoreInstalledPlugin(
    {
      packageId: '75-wework-personal-tianhe-direct-1.0.0',
      name: 'tianhe-direct',
      marketplace: 'wework-personal',
      version: '1.0.0',
      enabled: true,
      pluginPath: '/executor/store/75-wework-personal-tianhe-direct-1.0.0',
      cloudPluginId: 42,
      installedPluginId: 75,
    },
    '/executor/store',
    key => key
  )
}

beforeEach(() => {
  clearLocalCodexPluginsReadStateCache()
  mocks.request.mockReset()
  mocks.personalPath = ''
  mocks.defaultPluginNames = []
  resetBundledPluginManifestGenerationForTests()
  mocks.bundledUpdatedResult = undefined
  mocks.onEnsureBundledPluginInstalled = null
  mocks.request.mockImplementation(async (method: string, params?: { method?: string }) => {
    if (method === 'executor.plugins.personal.list')
      return {
        marketplaceId: 'wework-personal',
        marketplacePath: personal.path,
        plugins: [
          { name: membership.name, pluginPath: personal.path + '/plugins/' + membership.name },
        ],
      }
    if (method === 'executor.codex_home.config.read') return { enabledPluginKeys: [membership.id] }
    if (method === 'executor.plugins.store.list')
      return { storePath: '/executor/store', plugins: [] }
    if (method === 'executor.plugins.links.list') return []
    if (method === 'executor.plugins.manifest.read') return {}
    if (method !== 'codex.app_server_request') throw new Error(`Unexpected method: ${method}`)
    if (params?.method === 'plugin/list' || params?.method === 'plugin/installed') {
      return {
        marketplaces: [
          personal,
          {
            name: 'other-marketplace',
            path: '/executor/other',
            plugins: [{ ...membership, id: 'tianhe-direct@other-marketplace' }],
          },
        ],
      }
    }
    if (params?.method === 'plugin/read') {
      return { plugin: { summary: membership, description: 'Updated detail', skills: [] } }
    }
    throw new Error(`Unexpected app-server method: ${params?.method}`)
  })
})

describe('installed plugin detail identity', () => {
  test.each([true, false])(
    'keeps native author enabled state separate from cloud intent %s',
    cloudEnabled => {
      const plugin = toWegentStoreInstalledPlugin(
        {
          packageId: '75-tianhe-direct-1.0.0',
          name: membership.name,
          marketplace: personal.name,
          version: '1.0.0',
          enabled: cloudEnabled,
          pluginPath: '/executor/store/package',
          installedPluginId: 75,
          materialization: 'author_source',
          authorSource: {
            source_path: '/executor/personal/plugins/tianhe-direct',
            installed: true,
            enabled: !cloudEnabled,
            version: '1.1.0',
          },
        },
        '/executor/store',
        key => key
      )
      const cloud = managedPersonalPackage()
      cloud.metadata.labels = { id: 75 }
      cloud.spec.sourcePayload = null
      cloud.spec.enabled = cloudEnabled

      expect(plugin.spec.enabled).toBe(!cloudEnabled)
      expect(plugin.spec.version).toBe('1.1.0')
      expect(plugin.status.state).toBe(cloudEnabled ? 'disabled' : 'enabled')
      expect(plugin.spec.sourcePayload?.cloudEnabled).toBe(cloudEnabled)
      expect(() => verifyReconciledPluginInventory([cloud], [plugin])).not.toThrow()

      plugin.spec.sourcePayload!.cloudEnabled = !cloudEnabled
      expect(() => verifyReconciledPluginInventory([cloud], [plugin])).toThrow(
        'Managed plugin installation was not confirmed on this device'
      )
      delete plugin.spec.sourcePayload!.cloudEnabled
      expect(() => verifyReconciledPluginInventory([cloud], [plugin])).toThrow(
        'Managed plugin installation was not confirmed on this device'
      )
    }
  )

  test('keeps managed personal packages market-owned when expanding detail', async () => {
    const plugin = managedPersonalPackage()
    const detailed = await createLocalCodexPluginApi().readInstalledPluginDetail(plugin)

    expect(detailed.spec.description).toBe('Updated detail')
    expect(detailed.spec.source).toEqual(plugin.spec.source)
    expect(detailed.spec.origin).toBe('market')
    expect(detailed.spec.sourcePayload).toMatchObject(plugin.spec.sourcePayload!)
  })

  test('keeps independent author source identity and cloud links when expanding detail', async () => {
    const plugin = toInstalledPlugin(personal, membership, null, key => key)
    plugin.spec.sourcePayload = {
      ...plugin.spec.sourcePayload,
      cloudPluginId: 42,
      cloudReleaseId: 8,
    }
    const detailed = await createLocalCodexPluginApi().readInstalledPluginDetail(plugin)

    expect(detailed.spec.source).toEqual(plugin.spec.source)
    expect(detailed.spec.origin).toBe('created')
    expect(detailed.spec.sourcePayload).toMatchObject({ cloudPluginId: 42, cloudReleaseId: 8 })
    expect(detailed.spec.sourcePayload?.managedByWegent).not.toBe(true)
  })

  test('repairs stale created identity on managed packages even when author links are present', async () => {
    const plugin = managedPersonalPackage()
    plugin.spec.source.type = 'local'
    plugin.spec.origin = 'created'
    plugin.spec.sourcePayload = { ...plugin.spec.sourcePayload, cloudReleaseId: 8 }

    const detailed = await createLocalCodexPluginApi().readInstalledPluginDetail(plugin)

    expect(detailed.spec.source.type).toBe('marketplace')
    expect(detailed.spec.origin).toBe('market')
    expect(detailed.spec.sourcePayload).toMatchObject({
      managedByWegent: true,
      cloudPluginId: 42,
      cloudReleaseId: 8,
    })
  })

  test('does not replace another marketplace installation with the same plugin name', async () => {
    const api = createLocalCodexPluginApi()
    const state = await api.readState({ mergeAllMarketplaces: true })
    const other = state.installedPlugins.find(
      plugin => plugin.spec.source.marketplace === 'other-marketplace'
    )!
    const personalPlugin = state.installedPlugins.find(
      plugin => plugin.spec.source.marketplace === 'wework-personal'
    )!

    await api.readInstalledPluginDetail(personalPlugin)

    const cached = peekLocalCodexPluginsReadState({ mergeAllMarketplaces: true })
    expect(cached?.installedPlugins).toContainEqual(other)
    expect(
      cached?.installedPlugins.filter(
        plugin => plugin.spec.source.marketplace === 'other-marketplace'
      )
    ).toHaveLength(1)
  })

  test('does not overwrite a same-name cached source when its explicit cloud identity is unknown', async () => {
    const api = createLocalCodexPluginApi()
    const state = await api.readState({ mergeAllMarketplaces: true })
    const original = state.installedPlugins.find(
      plugin => plugin.spec.source.marketplace === 'wework-personal'
    )!

    await api.readInstalledPluginDetail(managedPersonalPackage())

    const cached = peekLocalCodexPluginsReadState({ mergeAllMarketplaces: true })
    expect(cached?.installedPlugins).toContainEqual(original)
  })

  test.each(['executor.plugins.store.list', 'executor.plugins.links.list'])(
    'strict source provenance rejects %s failures despite a warm catalog',
    async failingMethod => {
      const api = createLocalCodexPluginApi()
      await api.readState({ mergeAllMarketplaces: true })
      mocks.personalPath = '/executor/personal'
      const original = mocks.request.getMockImplementation()!
      mocks.request.mockImplementation(async (method, params) => {
        if (method === failingMethod) throw new Error(`Provenance unavailable: ${failingMethod}`)
        return original(method, params)
      })

      await expect(
        api.listInstalledPlugins({ refresh: true, requireComplete: true })
      ).rejects.toThrow(`Provenance unavailable: ${failingMethod}`)
    }
  )

  test('reloads trial plugin metadata when a background bundled update completes before ensureBundledPluginInstalled checks ready', async () => {
    const api = createLocalCodexPluginApi()
    mocks.personalPath = '/executor/personal'
    mocks.defaultPluginNames = ['tianhe-direct']
    mocks.bundledUpdatedResult = false

    let installedVersion = '1.0.0'
    let pluginInstalledCalls = 0
    const baseImpl = mocks.request.getMockImplementation()!
    mocks.request.mockImplementation(async (method: string, params?: { method?: string }) => {
      if (method === 'executor.plugins.personal.list') {
        return {
          marketplaceId: 'wework-personal',
          marketplacePath: personal.path,
          plugins: [
            {
              name: membership.name,
              pluginPath: `${personal.path}/plugins/${membership.name}`,
              version: installedVersion,
            },
          ],
        }
      }
      if (method === 'executor.plugins.manifest.read') {
        return { version: installedVersion }
      }
      if (method === 'codex.app_server_request' && params?.method === 'plugin/installed') {
        pluginInstalledCalls += 1
        return {
          marketplaces: [
            {
              ...personal,
              plugins: [
                {
                  ...membership,
                  interface: { displayName: `Tianhe ${installedVersion}` },
                  source: { source: 'local', path: `./plugins/tianhe-direct-${installedVersion}` },
                },
              ],
            },
          ],
        }
      }
      if (method === 'codex.app_server_request' && params?.method === 'plugin/read') {
        return {
          plugin: {
            marketplaceName: 'wework-personal',
            marketplacePath: '/executor/personal',
            summary: {
              ...membership,
              interface: { displayName: `Tianhe ${installedVersion}` },
              source: { source: 'local', path: `./plugins/tianhe-direct-${installedVersion}` },
            },
            skills: [],
            apps: [],
            mcpServers: [],
          },
        }
      }
      return baseImpl(method, params)
    })

    // Initial manifest cached at generation 0 with v1.0.0.
    await api.readState({ mergeAllMarketplaces: true })
    expect(pluginInstalledCalls).toBe(1)

    // Background bundled update completes to v2.0.0 before ensureBundledPluginInstalled returns false (already ready).
    mocks.onEnsureBundledPluginInstalled = () => {
      installedVersion = '2.0.0'
      recordBundledPluginManifestUpdate('tianhe-direct')
    }
    const trial = await api.readInstalledPluginForTrial('tianhe-direct@wework-personal')
    expect(pluginInstalledCalls).toBe(2)
    expect(trial.spec.displayName).toBe('Tianhe 2.0.0')
    expect(trial.spec.version).toBe('2.0.0')
    expect(trial.spec.source.pluginKey).toBe('tianhe-direct')

    // A subsequent bundled update must not be masked by reuseInstalledInventory TTL caching.
    installedVersion = '3.0.0'
    recordBundledPluginManifestUpdate('tianhe-direct')
    mocks.onEnsureBundledPluginInstalled = null
    await api.readState({
      mergeAllMarketplaces: true,
      refresh: true,
      reuseInstalledInventory: true,
    })
    const latestTrial = await api.readInstalledPluginForTrial('tianhe-direct@wework-personal')
    expect(latestTrial.spec.displayName).toBe('Tianhe 3.0.0')
    expect(latestTrial.spec.version).toBe('3.0.0')
  })
})
