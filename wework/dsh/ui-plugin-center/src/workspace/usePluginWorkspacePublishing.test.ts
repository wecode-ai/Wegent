import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { installedItem, item } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import type { PluginAccessResponse, PluginAccessUpdateRequest } from '@/types/api'
import { usePluginWorkspacePublishing } from './usePluginWorkspacePublishing'

const share = {
  intent: 'restricted',
  visibility: 'personal',
  allowCopy: false,
  targets: [{ entityType: 'namespace', entityId: '7', displayName: 'Team' }],
} as const

// The desktop runner cannot force catalog delivery between selecting an audience and saving it.
test.each(['new', 'linked', 'private', 'restricted'] as const)(
  'shares an unexpanded local row when the cloud source at save time is %s',
  async state => {
    const plugin = installedItem('local', 'wework-personal', 'one-skill')
    if (state === 'linked') plugin.raw.spec.pluginId = 17
    const detail = structuredClone(plugin.raw)
    Object.assign(detail.spec.components, { skills: [{ name: 'only' }] })
    const access: PluginAccessResponse | null =
      state !== 'new'
        ? {
            pluginId: 17,
            scope: state === 'linked' ? 'restricted' : state,
            allowCopy: false,
            revocationPendingCount: 0,
            targets:
              state === 'private'
                ? []
                : [{ entityType: 'user', entityId: '3', displayName: 'Existing' }],
          }
        : null
    const listing = item({
      id: 17,
      name: 'one-skill',
      visibility: 'personal',
      accessRole: 'owner',
      latestReleaseId: 42,
    })
    const publishSubmission = vi.fn().mockResolvedValue({
      submission: { status: 'approved', id: 1 },
      plugin: listing,
    })
    const updateMarketplacePluginAccess = vi.fn(
      async (pluginId: number, request: PluginAccessUpdateRequest) => ({
        ...request,
        pluginId,
        revocationPendingCount: 0,
      })
    )
    const input = {
      catalog: {
        captureScope: () => () => true,
        getSnapshot: () => ({
          currentDeviceId: 'test',
          installedPlugins: [plugin],
          pluginMarketplaceState: { items: [] },
        }),
        showNotice: vi.fn(),
        refresh: vi.fn(),
        applyMarketplaceAccess: vi.fn(),
      },
      pluginApi: {
        listPublicationRequests: async () => ({ items: [], total: 0 }),
        listMarketplacePlugins: vi.fn(async () => ({ items: access ? [listing] : [] })),
        getMarketplacePluginAccess: async () => access,
        publishSubmission,
        updateMarketplacePluginAccess,
      },
      localPluginApi: {
        linkPersonalPluginRelease: vi.fn(),
        readInstalledPluginDetail: async () => detail,
        packageCreatedPlugin: vi.fn(async () => new File([], 'one-skill.zip')),
      },
      pluginMarketplaceState: { items: [] },
      marketplaceCacheKeyValue: 'share-' + state,
      t: (key: string) => key,
    }
    const { result } = renderHook(() =>
      usePluginWorkspacePublishing(
        input as unknown as Parameters<typeof usePluginWorkspacePublishing>[0]
      )
    )
    await act(() => result.current.openPublishCreatedPlugin(plugin))
    if (state === 'linked') expect(result.current.pluginPublishAccess).toEqual(access)
    await act(() =>
      result.current.publishCreatedPlugin(result.current.pluginPublishTarget!, {
        ...share,
        targets: [...share.targets],
      })
    )
    if (state !== 'restricted') {
      expect(result.current.pluginPublishError).toBeNull()
      expect(result.current.pluginPublishTarget).toBeNull()
    }
    if (!access) {
      expect(publishSubmission.mock.calls[0][1]).toMatchObject({
        listingType: 'skill',
        reuseExistingListingType: true,
      })
      return
    }
    if (state === 'linked') expect(input.pluginApi.listMarketplacePlugins).not.toHaveBeenCalled()
    expect(input.localPluginApi.packageCreatedPlugin).not.toHaveBeenCalled()
    if (state === 'restricted') {
      expect(updateMarketplacePluginAccess).not.toHaveBeenCalled()
      expect(result.current.pluginPublishError).toBe('workbench.plugins_share_changed')
    } else {
      expect(updateMarketplacePluginAccess).toHaveBeenCalledWith(17, {
        scope: 'restricted',
        allowCopy: false,
        targets: share.targets,
      })
    }
  }
)
