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
test.each(['new', 'draft', 'private', 'restricted'] as const)(
  'shares an unexpanded local row when the cloud source at save time is %s',
  async state => {
    const plugin = installedItem('local', 'wework-personal', 'one-skill')
    const detail = structuredClone(plugin.raw)
    Object.assign(detail.spec.components, { skills: [{ name: 'only' }] })
    const access: PluginAccessResponse | null =
      state === 'private' || state === 'restricted'
        ? {
            pluginId: 17,
            scope: state,
            allowCopy: false,
            revocationPendingCount: 0,
            targets:
              state === 'private'
                ? []
                : [{ entityType: 'user', entityId: '3', displayName: 'Existing' }],
          }
        : null
    const publishSubmission = vi.fn().mockResolvedValue({
      submission: { status: 'approved', id: 1 },
      plugin: item({ id: 17, name: 'one-skill', visibility: 'personal', latestReleaseId: 42 }),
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
        applyMarketplaceAccess: vi.fn(),
      },
      pluginApi: {
        listPublicationRequests: async () => ({ items: [], total: 0 }),
        getSubmissionSource: vi
          .fn()
          .mockResolvedValueOnce({ listingType: null, access: null })
          .mockResolvedValue({ listingType: state === 'new' ? null : 'plugin', access }),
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
      expect(publishSubmission.mock.calls[0][1].listingType).toBe(
        state === 'new' ? 'skill' : 'plugin'
      )
      return
    }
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
