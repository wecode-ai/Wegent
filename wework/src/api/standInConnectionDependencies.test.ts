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
