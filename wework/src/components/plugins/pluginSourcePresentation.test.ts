import { beforeEach, expect, test, vi } from 'vitest'
import { installedItem, item } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import { installedPluginDistribution } from './pluginDistribution'
import {
  isBundledInstalledPlugin,
  isBundledMarketplacePlugin,
  isBundledPluginIdentity,
  isBundledPluginSource,
  pluginCategoryLabel,
  requiresPluginInstallWarning,
} from './pluginSourcePresentation'
import { groupMarketplaceItemsByCategory } from '../../../dsh/ui-plugin-center/src/marketplaceCategorySections'

const state = vi.hoisted(() => ({
  declaration: { id: 'wework-personal', path: '/personal', defaultPluginNames: ['bundled'] },
}))
vi.mock('@/desktop/localExecutor', () => ({
  getInitializedBundledPluginMarketplace: () => state.declaration,
}))

beforeEach(() => {
  state.declaration = { id: 'wework-personal', path: '/personal', defaultPluginNames: ['bundled'] }
})

test('only the initialized bundle identity marks built-ins, without changing ownership', () => {
  const bundled = installedItem('bundled@wework-personal', 'wework-personal', 'bundled').raw
  const personal = installedItem('mine@wework-personal', 'wework-personal', 'mine').raw
  const original = structuredClone(bundled)
  expect(isBundledInstalledPlugin(bundled)).toBe(true)
  expect(isBundledInstalledPlugin(personal)).toBe(false)
  expect(isBundledPluginIdentity('bundled', 'personal')).toBe(false)
  expect(isBundledPluginIdentity('bundled', 'other-market')).toBe(false)
  expect(isBundledPluginIdentity('bundled', 'wework-personal', null)).toBe(false)
  expect(isBundledPluginSource('bundled', '/personal/.agents/plugins/marketplace.json')).toBe(true)
  expect(isBundledPluginSource('bundled', '/other')).toBe(false)
  expect(isBundledPluginSource('mine', '/personal')).toBe(false)
  expect(
    isBundledInstalledPlugin({
      ...bundled,
      spec: { ...bundled.spec, sourcePayload: { managedByWegent: true } },
    })
  ).toBe(false)
  expect(installedPluginDistribution(bundled)).toBe('personal')
  expect(bundled).toEqual(original)
})

test('localized category labels neither grant built-in provenance nor change category keys', () => {
  const builtin = item({
    id: 'bundled@wework-personal',
    name: 'bundled',
    manifest: { marketplaceId: 'wework-personal' },
    interface: { category: 'Built-in Plugins' },
  })
  const user = item({
    id: 'mine@wework-personal',
    name: 'mine',
    manifest: { marketplaceId: 'wework-personal' },
    interface: { category: 'Built-in Plugins' },
  })
  expect(isBundledMarketplacePlugin(builtin)).toBe(true)
  expect(isBundledMarketplacePlugin(user)).toBe(false)
  expect(isBundledMarketplacePlugin({ ...builtin, latestReleaseId: 11 })).toBe(false)
  expect(isBundledMarketplacePlugin({ ...builtin, id: 42, latestReleaseId: null })).toBe(false)
  const sections = groupMarketplaceItemsByCategory([builtin, user], {
    all: '全部插件',
    featured: '推荐',
    other: '其他',
    builtin: '内置插件',
  })
  expect(sections[0]).toMatchObject({ key: 'category-built-in-plugins', title: '内置插件' })
  expect(sections[0].items).toEqual([builtin, user])
  expect(pluginCategoryLabel('Built-in Plugins', (_key, fallback) => fallback)).toBe('内置插件')
})

test('only declared packages from the initialized bundle source bypass install warnings', () => {
  const bundled = item({
    id: 'bundled@wework-personal',
    name: 'bundled',
    manifest: { marketplaceId: 'wework-personal', marketplacePath: '/personal' },
  })
  expect(requiresPluginInstallWarning(bundled)).toBe(false)
  expect(
    requiresPluginInstallWarning({
      ...bundled,
      manifest: {
        ...bundled.manifest,
        marketplacePath: '/personal/.agents/plugins/marketplace.json',
      },
    })
  ).toBe(false)
  for (const overrides of [
    { name: 'third-party' },
    { id: 42 },
    { latestReleaseId: 7 },
    { manifest: { marketplaceId: 'wework-personal' } },
    { manifest: { ...bundled.manifest, marketplacePath: '' } },
    { manifest: { ...bundled.manifest, marketplaceId: 'external' } },
    { manifest: { ...bundled.manifest, marketplacePath: '/personal-copy' } },
    {
      manifest: { ...bundled.manifest, marketplacePath: '/third-party' },
      interface: { category: 'Built-in Plugins' },
      sourceProvider: 'wegent',
    },
  ] satisfies Partial<typeof bundled>[]) {
    expect(requiresPluginInstallWarning({ ...bundled, ...overrides })).toBe(true)
  }
})
