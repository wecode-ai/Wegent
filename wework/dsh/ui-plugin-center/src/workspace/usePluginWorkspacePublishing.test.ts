import * as helpers from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'
import { PluginWorkspaceConversationResult } from '@/components/plugins/PluginWorkspaceConversationResult'
import type { WorkbenchMessage } from '@/types/workbench'
import { ApiError } from '@/api/http'
import { createElement } from 'react'
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { PluginPublishDialog } from '@/components/plugins/PluginPublishDialog'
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
test.each(['new', 'linked', 'private', 'restricted', 'mixed-case', 'stale'] as const)(
  'shares an unexpanded local row when the cloud source at save time is %s',
  async state => {
    const key = state === 'mixed-case' ? 'One-Skill' : 'one-skill'
    const plugin = installedItem('local', 'wework-personal', key)
    if (state === 'linked' || state === 'stale') plugin.raw.spec.pluginId = 17
    const detail = structuredClone(plugin.raw)
    Object.assign(detail.spec.components, { skills: [{ name: 'only' }] })
    const initialScope = state === 'private' || state === 'mixed-case' ? 'private' : 'restricted'
    let access: PluginAccessResponse | null =
      state !== 'new'
        ? {
            pluginId: 17,
            accessRevision: 'opened',
            scope: initialScope,
            allowCopy: false,
            revocationPendingCount: 0,
            targets:
              initialScope === 'private'
                ? []
                : [{ entityType: 'user', entityId: '3', displayName: 'Existing' }],
          }
        : null
    const listing = item({
      id: 17,
      name: key,
      visibility: 'personal',
      accessRole: 'owner',
      latestReleaseId: 42,
    })
    const publishSubmission = vi.fn().mockResolvedValue({
      submission: { status: 'approved', id: 1 },
      plugin: listing,
    })
    const updateMarketplacePluginAccess = vi.fn(
      async (pluginId: number, request: PluginAccessUpdateRequest) => {
        if (
          request.expectedAccessRevision &&
          request.expectedAccessRevision !== access?.accessRevision
        )
          throw new ApiError('Conflict', 409, 'PLUGIN_ACCESS_CHANGED')
        access = { ...request, pluginId, accessRevision: 'saved', revocationPendingCount: 0 }
        return access
      }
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
    if (state === 'stale') await act(() => result.current.openPluginShare(listing))
    const selected = [...share.targets] as PluginAccessUpdateRequest['targets']
    if (state === 'stale') {
      // Another device removed user 3 after this dialog opened.
      expect(result.current.pluginPublishAccess?.targets[0].entityId).toBe('3')
      selected.push(...result.current.pluginPublishAccess!.targets)
      access = {
        pluginId: 17,
        accessRevision: 'newer',
        scope: 'private',
        targets: [],
        allowCopy: false,
        revocationPendingCount: 0,
      }
    }
    await act(() =>
      result.current.publishCreatedPlugin(result.current.pluginPublishTarget!, {
        ...share,
        targets: selected,
      })
    )
    if (state === 'stale') {
      expect(access?.targets).toEqual([])
      await act(() =>
        result.current.savePluginShare({ scope: 'restricted', targets: selected, allowCopy: true })
      )
      expect(access?.targets).toEqual([])
      expect(result.current.pluginShareError).toBe('workbench.plugins_share_changed')
      expect(input.catalog.applyMarketplaceAccess).not.toHaveBeenCalled()
      expect(result.current.pluginPublishError).toBe('workbench.plugins_share_changed')
      return
    }
    if (state === 'mixed-case') {
      expect(input.pluginApi.listMarketplacePlugins).toHaveBeenCalledWith({
        ownedSlug: 'one-skill',
      })
      expect(publishSubmission).not.toHaveBeenCalled()
    }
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
        expectedAccessRevision: 'opened',
        scope: 'restricted',
        allowCopy: false,
        targets: share.targets,
      })
    }
  }
)

test.each(['restricted', 'enterprise'])(
  'Creator scopes a delayed access response to the selected %s intent',
  async intent => {
    const onPublish = vi.fn()
    const pending = Promise.withResolvers<PluginAccessResponse | null>()
    const loadAccess = vi.fn(() => pending.promise)
    const dialog = render(
      createElement(PluginPublishDialog, {
        pluginName: 'Example',
        publishing: false,
        loadAccess,
        onClose: vi.fn(),
        onPublish,
        searchUsers: async () => [],
        searchGroups: async () => [],
      })
    )
    expect(loadAccess).not.toHaveBeenCalled()
    fireEvent.click(dialog.getByTestId('plugin-share-intent-continue'))
    expect(loadAccess).toHaveBeenCalledTimes(1)
    if (intent === 'restricted') {
      const targets = [...share.targets]
      await act(async () =>
        pending.resolve({
          pluginId: 17,
          accessRevision: 'opened',
          scope: 'restricted',
          targets,
          allowCopy: true,
          revocationPendingCount: 0,
        })
      )
      fireEvent.click(dialog.getByTestId('plugin-share-save-scope'))
      expect(onPublish).toHaveBeenCalledWith({
        ...share,
        sourcePluginId: 17,
        expectedAccessRevision: 'opened',
        allowCopy: true,
      })
      return
    }
    fireEvent.click(dialog.getByTestId('plugin-share-intent-enterprise'))
    fireEvent.click(dialog.getByTestId('plugin-share-intent-continue'))
    expect(dialog.getByTestId('plugin-publication-step-version')).toBeTruthy()
    await act(async () => pending.resolve(null))
    expect(dialog.getByTestId('plugin-publication-step-version')).toBeTruthy()
  }
)

// A stale editor can outlive the workspace. The ACL operation must never dispatch
// a publish command, even when the owner has a different local version.
test('Creator shares the existing release without publishing the workspace or replaying a conflict', async () => {
  const source = item({
    id: 17,
    name: 'one-skill',
    version: '1.0.0',
    visibility: 'personal',
    accessRole: 'owner',
  })
  const access = {
    pluginId: 17,
    scope: 'restricted',
    targets: share.targets,
    allowCopy: true,
    accessRevision: 'opened',
    revocationPendingCount: 0,
  }
  const update = vi
    .fn()
    .mockRejectedValueOnce(new ApiError('Conflict', 409, 'PLUGIN_ACCESS_CHANGED'))
    .mockResolvedValue({
      ...access,
      scope: 'private',
      targets: [],
      allowCopy: false,
      accessRevision: 'saved',
    })
  const api = vi.spyOn(helpers, 'createDefaultPluginApi').mockReturnValue({
    listMarketplacePlugins: async () => ({ items: [source] }),
    getMarketplacePluginAccess: vi
      .fn()
      .mockResolvedValueOnce(access)
      .mockResolvedValue({ ...access, accessRevision: 'refreshed' }),
    updateMarketplacePluginAccess: update,
  } as unknown as ReturnType<typeof helpers.createDefaultPluginApi>)
  const result = {
    schemaVersion: 1,
    taskId: '7',
    relativePath: 'plugins/one-skill',
    name: 'one-skill',
    displayName: 'One',
    version: '2.0.0',
    description: '',
    logo: '',
    sha256: 'a'.repeat(64),
    status: 'ready',
    listingType: 'skill',
  }
  const send = vi.fn()
  try {
    const view = render(
      createElement(PluginWorkspaceConversationResult, {
        messages: [
          {
            role: 'assistant',
            content: '[WEGENT_PLUGIN_RESULT]' + JSON.stringify(result),
          } as WorkbenchMessage,
        ],
        taskId: '7',
        waiting: false,
        onSendAction: send,
      })
    )
    const click = (id: string) => fireEvent.click(view.getByTestId(id))
    const open = async () => {
      click('plugin-creator-publish-plugin')
      click('plugin-share-intent-continue')
      expect((await view.findByTestId('plugin-share-dialog')).textContent).toContain('v1.0.0')
      click('plugin-share-target-remove-namespace-7')
      await act(async () => {
        click('plugin-share-save-scope')
      })
    }
    await open()
    expect(await view.findByRole('alert')).toBeTruthy()
    expect(update).toHaveBeenCalledWith(17, {
      expectedAccessRevision: 'opened',
      scope: 'private',
      targets: [],
      allowCopy: false,
    })
    fireEvent.keyDown(document, { key: 'Escape' })
    await open()
    await waitFor(() => expect(view.queryByTestId('plugin-share-dialog')).toBeNull())
    expect(view.getByTestId('plugin-creator-result-card').textContent).toContain('v2.0.0')
    expect(update).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith(
      17,
      expect.objectContaining({ expectedAccessRevision: 'refreshed' })
    )
    expect(send).not.toHaveBeenCalled()
  } finally {
    api.mockRestore()
  }
})
