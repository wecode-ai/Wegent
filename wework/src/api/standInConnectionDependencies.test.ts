import { expect, test, vi } from 'vitest'
import {
  enableStandInConnectionDependencies,
  type ConnectionDependencyPluginApi,
} from './standInConnectionDependencies'
import type { ConnectionProviderDescriptor } from './standIn'

function providerWithDependency(
  status: string,
  marketplaceId: string,
  pluginId: string
): ConnectionProviderDescriptor {
  return {
    id: '@wegent/dsh-connection-dingtalk/dingtalk',
    displayName: 'DingTalk',
    resourceKinds: ['group'],
    availability: { status: status === 'ready' ? 'unchecked' : `dependency_${status}` },
    dependencies: [
      {
        alias: 'dingtalk',
        status,
        source: { marketplaceId, pluginId },
        resolved: { marketplaceId, pluginId },
      },
    ],
  }
}

test('enables a disabled cloud dependency via installed plugin update', async () => {
  const catalog = vi
    .fn<() => Promise<{ items: ConnectionProviderDescriptor[] }>>()
    .mockResolvedValueOnce({
      items: [providerWithDependency('disabled', 'wework', 'dingtalk@wework')],
    })
    .mockResolvedValueOnce({
      items: [providerWithDependency('ready', 'wework', 'dingtalk@wework')],
    })
    .mockResolvedValueOnce({
      items: [providerWithDependency('ready', 'wework', 'dingtalk@wework')],
    })
  const updateInstalledPlugin = vi.fn().mockResolvedValue({})
  const enableNative = vi.fn()
  const plugins = {
    listMarketplacePlugins: vi.fn().mockResolvedValue({
      items: [
        {
          id: 42,
          name: 'dingtalk',
          visibility: 'public',
          sourceProvider: 'wegent',
          installed: true,
          installedPluginId: 99,
          enabled: false,
        },
      ],
    }),
    installMarketplacePlugin: vi.fn(),
    updateInstalledPlugin,
  } as unknown as ConnectionDependencyPluginApi

  await enableStandInConnectionDependencies({
    providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
    aliases: ['dingtalk'],
    deviceId: 'cloud-1',
    catalog,
    enableNative,
    plugins,
  })

  expect(updateInstalledPlugin).toHaveBeenCalledExactlyOnceWith(99, { enabled: true }, 'cloud-1')
  expect(enableNative).not.toHaveBeenCalled()
})

test('falls back to native Codex config enable for local or native disabled dependencies', async () => {
  const catalog = vi
    .fn<() => Promise<{ items: ConnectionProviderDescriptor[] }>>()
    .mockResolvedValueOnce({
      items: [providerWithDependency('disabled', 'company', 'mail@company')],
    })
    .mockResolvedValueOnce({
      items: [providerWithDependency('ready', 'company', 'mail@company')],
    })
  const enableNative = vi.fn().mockResolvedValue({})

  await enableStandInConnectionDependencies({
    providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
    aliases: ['dingtalk'],
    deviceId: 'local',
    catalog,
    enableNative,
  })

  expect(enableNative).toHaveBeenCalledExactlyOnceWith('plugins."mail@company".enabled')
})

test('deduplicates aliases sharing one plugin and bounds marketplace query concurrency', async () => {
  const provider = (status: string): ConnectionProviderDescriptor => ({
    id: '@wegent/dsh-connection-multi/multi',
    displayName: 'Multi',
    resourceKinds: ['item'],
    availability: { status: status === 'ready' ? 'unchecked' : `dependency_${status}` },
    dependencies: [
      {
        alias: 'dup-a',
        status,
        source: { marketplaceId: 'wework', pluginId: 'shared@wework' },
        resolved: { marketplaceId: 'wework', pluginId: 'shared@wework' },
      },
      {
        alias: 'dup-b',
        status,
        source: { marketplaceId: 'wework', pluginId: 'shared@wework' },
        resolved: { marketplaceId: 'wework', pluginId: 'shared@wework' },
      },
      ...Array.from({ length: 5 }, (_, index) => ({
        alias: `extra-${index}`,
        status,
        source: { marketplaceId: 'wework', pluginId: `plugin-${index}@wework` },
        resolved: { marketplaceId: 'wework', pluginId: `plugin-${index}@wework` },
      })),
    ],
  })
  const catalog = vi
    .fn<() => Promise<{ items: ConnectionProviderDescriptor[] }>>()
    .mockResolvedValueOnce({ items: [provider('disabled')] })
    .mockResolvedValueOnce({ items: [provider('ready')] })

  let inFlight = 0
  let maxInFlight = 0
  const listMarketplacePlugins = vi.fn(async ({ q }: { q?: string }) => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setTimeout(resolve, 10))
    inFlight -= 1
    return {
      items: [
        {
          id: q === 'shared' ? 1 : 10 + Number(q?.split('-')[1] ?? 0),
          name: q ?? '',
          visibility: 'public',
          sourceProvider: 'wegent',
          installed: true,
          installedPluginId: q === 'shared' ? 100 : 200 + Number(q?.split('-')[1] ?? 0),
          enabled: false,
        },
      ],
    }
  })
  const updateInstalledPlugin = vi.fn().mockResolvedValue({})
  const enableNative = vi.fn()
  const plugins = {
    listMarketplacePlugins,
    installMarketplacePlugin: vi.fn(),
    updateInstalledPlugin,
  } as unknown as ConnectionDependencyPluginApi

  await enableStandInConnectionDependencies({
    providerId: '@wegent/dsh-connection-multi/multi',
    aliases: ['dup-a', 'dup-b', 'extra-0', 'extra-1', 'extra-2', 'extra-3', 'extra-4'],
    deviceId: 'cloud-1',
    catalog,
    enableNative,
    plugins,
  })

  expect(listMarketplacePlugins).toHaveBeenCalledTimes(6)
  expect(updateInstalledPlugin).toHaveBeenCalledTimes(6)
  expect(maxInFlight).toBeLessThanOrEqual(4)
  expect(enableNative).not.toHaveBeenCalled()
})
