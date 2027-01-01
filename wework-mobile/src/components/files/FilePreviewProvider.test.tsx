import { showErrorAlert } from '@/services/errorAlerts'
import { hydrateRuntimeTranscript } from '@/domain/runtimeTranscriptHydration'
import { attachmentGalleryRow } from '@/domain/transcriptRows'
import React, { useEffect } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { Linking } from 'react-native'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveVisualizationPath } from '../../../../packages/chat-core/src/inline-visualization'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { LoadedMobileFile, MobileFileRequest } from '@/types/files'
import { isPreviewLinkAllowed, previewFileLink } from '../../../preview/protocol'
import { FilePreviewProvider } from './FilePreviewProvider'
import { useMobileFilePreview, type MobileFilePreviewActions } from './FilePreviewContext'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const store = vi.hoisted(() => ({
  acquire: vi.fn(),
  dispose: vi.fn(),
  invalidate: vi.fn(),
  retain: vi.fn(),
  cachedUri: vi.fn(),
  subscribeCached: vi.fn(() => () => {}),
  acquireCached: vi.fn(),
}))
vi.mock('@/services/mobileFileStore', () => ({
  MobileFileStore: class {
    acquire = store.acquire
    dispose = store.dispose
    invalidate = store.invalidate
    retain = store.retain
    cachedUri = store.cachedUri
    subscribeCached = store.subscribeCached
    acquireCached = store.acquireCached
  },
}))
vi.mock('./FileBrowserModal', () => ({ FileBrowserModal: 'FileBrowserModal' }))
vi.mock('@/services/errorAlerts', () => ({
  showErrorAlert: vi.fn(),
  copyErrorDetails: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Keyboard: { dismiss: vi.fn() },
  Linking: { openURL: vi.fn() },
}))

const target = { deviceId: 'device-a', path: '/repo', taskId: 'task-a' }
const request: MobileFileRequest = { kind: 'workspace', target, path: '/repo/readme.md' }
const document: LoadedMobileFile = {
  name: 'readme.md',
  path: '/repo/readme.md',
  mimeType: 'text/markdown',
  size: 3,
  uri: 'file:///preview/readme.md',
  text: 'abc',
  kind: 'text',
}

describe('FilePreviewProvider', () => {
  let renderer: ReactTestRenderer
  let actions: MobileFilePreviewActions
  const mounted = vi.fn()
  const unmounted = vi.fn()
  let api: {
    listWorkspaceDirectory: ReturnType<typeof vi.fn>
    resolveFileDeviceId: ReturnType<typeof vi.fn>
    fileDeviceResolver: () => (id: string) => string
  }
  function Chat() {
    actions = useMobileFilePreview()!
    useEffect(() => {
      mounted()
      return () => {
        unmounted()
      }
    }, [])
    return <>{'Chat remains mounted'}</>
  }
  let revoke: (ids: ReadonlySet<string>) => void
  const subscribeRevocations = (listener: typeof revoke) => {
    revoke = listener
    return () => {}
  }
  function tree(owner: typeof target | null = target, backendSession = 'account-a') {
    return (
      <FilePreviewProvider
        api={api as unknown as RuntimeApi}
        apiBaseUrl="https://api.example.com/api"
        target={owner}
        subscribeRevocations={subscribeRevocations}
        backendSession={backendSession}
      >
        <Chat />
      </FilePreviewProvider>
    )
  }
  const modal = () => renderer.root.findByType('FileBrowserModal' as never)
  beforeEach(async () => {
    vi.clearAllMocks()
    api = {
      listWorkspaceDirectory: vi.fn().mockResolvedValue({ path: '/repo', entries: [] }),
      resolveFileDeviceId: vi.fn().mockImplementation((id: string) => id),
      fileDeviceResolver: () => (id: string) => id,
    }
    await act(() => {
      renderer = create(tree())
    })
  })
  afterEach(async () => {
    await act(() => renderer.unmount())
    store.acquire.mockReset()
  })

  it('keeps workspace actions stable across equivalent work-list snapshots and file loads', async () => {
    const initial = actions
    const initialAcquireImage = actions.acquireImage
    await act(() => renderer.update(tree({ ...target })))
    expect(actions).toBe(initial)
    await act(() => actions.openFile(request))
    await act(() => modal().props.onLoaded(request, document))
    expect(actions).toBe(initial)
    expect(actions.acquireImage).toBe(initialAcquireImage)
    await act(() => renderer.update(tree({ ...target, taskId: 'another-task' })))
    expect(actions).not.toBe(initial)
    expect(actions.target?.taskId).toBe('another-task')
  })

  it('shares the scoped image request between the inline preview and full screen without listing files', async () => {
    const attachment = {
      id: 1,
      filename: 'generated.png',
      file_size: 3,
      mime_type: 'image/png',
      file_extension: '.png',
      status: 'ready' as const,
      created_at: '',
      workspace_file: {
        device_id: 'electron-a',
        workspace_path: '/repo',
        path: 'outputs/generated-images/icon.png',
      },
    }
    api.resolveFileDeviceId.mockReturnValue(target.deviceId)
    store.acquire.mockResolvedValueOnce({
      document: { mimeType: 'image/png', size: 3 },
      release: vi.fn(),
    })
    const [lease, timeline, markdown] = await Promise.all([
      actions.acquireImage(attachment, new AbortController().signal),
      actions.acquireAttachmentImage!(attachment, new AbortController().signal),
      actions.acquireImage(attachment.workspace_file.path, new AbortController().signal),
    ])
    expect(api.resolveFileDeviceId).toHaveBeenCalledWith('electron-a', target.deviceId)
    const scoped = { kind: 'workspace', target, path: '/repo/outputs/generated-images/icon.png' }
    expect(store.acquire).toHaveBeenCalledExactlyOnceWith(
      scoped,
      expect.objectContaining({ complete: true })
    )
    await act(() => actions.openAttachment(attachment))
    expect(modal().props.location.request).toEqual(scoped)
    expect(api.listWorkspaceDirectory).not.toHaveBeenCalled()
    lease.release()
    timeline.release()
    markdown.release()

    const phoneFile = {
      ...attachment,
      workspace_file: { ...attachment.workspace_file, device_id: 'mobile-local:phone:stable' },
    }
    expect(actions.isAttachmentPreviewable?.(phoneFile)).toBe(false)
    expect(actions.cachedAttachmentUri?.(phoneFile)).toBeNull()
    expect(store.cachedUri).not.toHaveBeenCalled()
    await expect(actions.acquireImage(phoneFile, new AbortController().signal)).rejects.toThrow(
      '当前会话不能访问手机本地文件'
    )
    await act(() => actions.openAttachment(phoneFile))
    expect(showErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ message: '当前会话不能访问手机本地文件' }),
      { title: '无法打开文件' }
    )
    expect(modal().props.location.request).toEqual(scoped)
    expect(store.acquire).toHaveBeenCalledOnce()
  })

  it.each(['revocation', 'account switch', 'account round trip'])(
    'rejects queued images before acquiring files after %s and admits fresh reads',
    async change => {
      const local = { ...target, deviceId: 'mobile-local:phone:stable' }
      await act(() => renderer.update(tree(local)))
      const image = {
        id: 42,
        filename: 'photo.png',
        file_size: 3,
        mime_type: 'image/png',
        file_extension: 'png',
        status: 'ready' as const,
        created_at: '',
        ...(change === 'revocation' && {
          workspace_file: { device_id: 'storage', workspace_path: '/repo', path: 'photo.png' },
        }),
      }
      const gate = Promise.withResolvers<void>()
      const release = vi.fn()
      const lease = { document: { mimeType: 'image/png', size: 3 }, release }
      const blocked = gate.promise.then(() => lease)
      store.acquire
        .mockResolvedValue(lease)
        .mockReturnValueOnce(blocked)
        .mockReturnValueOnce(blocked)
      const signal = new AbortController().signal
      const inFlight = actions.acquireImage(
        image.workspace_file
          ? { ...image, workspace_file: { ...image.workspace_file, path: 'active.png' } }
          : '/api/attachments/7/download',
        signal
      )
      const second = actions.acquireImage('second.png', signal)
      const old = actions.forGallery!({ id: 'old' }, true)!
      const stale = old.acquireAttachmentImage!(image, signal)
      const duplicate = actions.acquireImage(
        image.workspace_file ? image : '/api/attachments/42/download',
        signal
      )
      const unaffected = actions.acquireImage('third.png', signal)
      expect(store.acquire).toHaveBeenCalledTimes(2)
      if (change === 'revocation') {
        await act(() => revoke(new Set(['storage'])))
      } else {
        await act(() => renderer.update(tree(local, 'account-b')))
        await act(() => renderer.update(tree(local)))
        if (change === 'account switch') await act(() => renderer.update(tree(local, 'account-b')))
      }
      const next = actions.forGallery!({ id: 'fresh' }, true)!
      const fresh = next.acquireAttachmentImage!(image, signal)
      gate.resolve()
      const error = change === 'revocation' ? '访问权限已失效' : '账号已变化'
      const valid = Promise.all([second, unaffected, fresh])
      await Promise.all([
        expect(inFlight).rejects.toThrow(error),
        expect(stale).rejects.toThrow(error),
        expect(duplicate).rejects.toThrow(error),
        valid.then(leases => leases.forEach(item => item.release())),
      ])
      expect(store.acquire).toHaveBeenCalledTimes(4)
      expect(store.acquire.mock.calls[2]![0]).toMatchObject({
        target: local,
        path: '/repo/third.png',
      })
      expect(release).toHaveBeenCalledTimes(4)
    }
  )

  it('isolates the gallery from revoked siblings, stale callbacks and task changes', async () => {
    const images = ['a', 'b', 'c'].map((name, index) => ({
      id: index + 1,
      filename: name + '.png',
      file_size: 3,
      mime_type: 'image/png',
      file_extension: '.png',
      status: 'ready' as const,
      created_at: '',
      workspace_file: { device_id: 'device-' + name, workspace_path: '/repo', path: name + '.png' },
    }))
    const onSelect = vi.fn()
    const row = { id: 'message' }
    const group = actions.forGallery!(row, true)!
    await act(() => group.openAttachment(images[0], { images, index: 0, onSelect }))
    expect(api.resolveFileDeviceId).toHaveBeenCalledTimes(1)
    const first = modal().props.gallery
    api.resolveFileDeviceId.mockImplementation((id: string) =>
      id === 'device-b' ? 'replacement' : id
    )
    expect(group.isAttachmentPreviewable!(images[1])).toBe(false)
    const refreshed = images.map(image => ({
      ...image,
      workspace_file: { ...image.workspace_file },
    }))
    const updated = { ...row }
    const refreshedGroup = actions.forGallery!(updated, true)!
    expect(refreshedGroup.isAttachmentPreviewable!(refreshed[1])).toBe(false)
    expect(actions.forGallery!(updated, false)!.isAttachmentPreviewable!(refreshed[1])).toBe(false)
    await act(() => revoke(new Set(['device-b'])))
    expect(group.isAttachmentPreviewable!(images[1])).toBe(false)
    expect(group.isAttachmentPreviewable!(images[2])).toBe(true)
    await act(() => first.onStep(1))
    expect(showErrorAlert).toHaveBeenCalledOnce()
    expect(modal().props.location.request.path).toBe('/repo/a.png')
    await act(() => modal().props.gallery.onStep(-1))
    expect(modal().props.location.request.target.deviceId).toBe('device-c')
    await act(() => modal().props.onLoaded(modal().props.location.request, document))
    await act(() => modal().props.gallery.onDisplayChange(true))
    api.resolveFileDeviceId.mockImplementation((id: string) => id)
    expect(group.isAttachmentPreviewable!(images[1])).toBe(false)
    expect(refreshedGroup.isAttachmentPreviewable!(refreshed[1])).toBe(false)
    await expect(
      refreshedGroup.acquireAttachmentImage!(refreshed[1], new AbortController().signal)
    ).rejects.toThrow()
    expect(store.acquire).not.toHaveBeenCalled()
    const last = modal().props.gallery
    await act(() => renderer.update(tree({ ...target, taskId: 'next-task' })))
    expect(modal().props.gallery).toBeUndefined()
    await act(() => last.onStep(1))
    expect(modal().props.location.request.path).toBe('/repo/c.png')
    await act(() => renderer.update(tree(target, 'account-b')))
    await act(() => last.onStep(1))
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
    expect(onSelect.mock.calls).toEqual([[2]])
  })

  it('keeps a recycled stack on its original device across history refreshes', async () => {
    function page() {
      const attachments = [1, 2].map(id => ({
        id,
        filename: id + '.png',
        file_size: 3,
        status: 'ready' as const,
        mime_type: 'image/png',
        file_extension: 'png',
        created_at: '',
        workspace_file: { device_id: 'alias', workspace_path: '/repo', path: id + '.png' },
      }))
      return {
        taskId: 'task',
        workspacePath: '/repo',
        runtime: 'codex' as const,
        messages: [
          {
            id: 'view',
            clientUserMessageId: 'msg',
            role: 'user' as const,
            content: 'Inspect',
            attachments,
          },
        ],
      }
    }
    let rows = hydrateRuntimeTranscript([], page(), [], false).messages
    actions.forGallery!(attachmentGalleryRow(rows[0]!), true)
    api.resolveFileDeviceId.mockReturnValue('replacement')
    api.fileDeviceResolver = () => () => 'replacement'
    for (const session of ['account-a', 'account-b']) {
      await act(() => renderer.update(tree(target, session)))
      rows = hydrateRuntimeTranscript(rows, page(), [], true).messages
      const row = rows[0]!
      const group = actions.forGallery!(attachmentGalleryRow(row), true)!
      expect(group.isAttachmentPreviewable!(row.attachments![1]!)).toBe(false)
    }
    const fresh = hydrateRuntimeTranscript([], page(), [], false).messages[0]!
    expect(
      actions.forGallery!(attachmentGalleryRow(fresh), true)!.isAttachmentPreviewable!(
        fresh.attachments![1]!
      )
    ).toBe(true)
  })

  it('preserves phone-owned gallery navigation across backend changes', async () => {
    const local = { ...target, deviceId: 'mobile-local:phone:stable' }
    const images = [1, 2].map(id => ({
      id,
      filename: id + '.png',
      file_size: 3,
      mime_type: 'image/png',
      file_extension: '.png',
      status: 'ready' as const,
      created_at: '',
      workspace_file: { device_id: local.deviceId, workspace_path: local.path, path: id + '.png' },
    }))
    await act(() => renderer.update(tree(local)))
    await act(() => actions.openAttachment(images[0], { images, index: 0, onSelect: vi.fn() }))
    await act(() => renderer.update(tree(local, 'account-b')))
    await act(() => modal().props.gallery.onStep(1))
    expect(modal().props.location.request).toMatchObject({ target: local, path: '/repo/2.png' })
    const remote = {
      ...images[0],
      workspace_file: { ...images[0].workspace_file, device_id: target.deviceId },
    }
    const row = { id: 'mixed' }
    const group = actions.forGallery!(row, true)!
    const replacement = { ...row }
    expect(actions.forGallery!(replacement, false, row)!.isAttachmentPreviewable!(remote)).toBe(
      true
    )
    await act(() =>
      group.openAttachment(images[0], { images: [images[0], remote], index: 0, onSelect: vi.fn() })
    )
    const previous = modal().props.gallery
    await act(() => renderer.update(tree(local, 'account-c')))
    const thumbnail = actions.forGallery!(replacement, true)!
    expect(thumbnail.isAttachmentPreviewable!(images[0])).toBe(true)
    expect(thumbnail.isAttachmentPreviewable!(remote)).toBe(false)
    await expect(
      thumbnail.acquireAttachmentImage!(remote, new AbortController().signal)
    ).rejects.toThrow('账号已变化')
    await act(() => previous.onStep(1))
    await act(() => modal().props.gallery.onStep(1))
    expect(showErrorAlert).toHaveBeenCalledTimes(2)
    expect(modal().props.location.request).toMatchObject({ target: local, path: '/repo/1.png' })
    expect(store.acquire).not.toHaveBeenCalled()
  })

  it('pins visualization reads to the selected task without listing directories or reopening across accounts', async () => {
    const part = { kind: 'visualization' as const, file: 'chart.html', title: 'Chart' }
    const change = {
      path: 'outputs/chart.html',
      change_type: 'created' as const,
      additions: 1,
      deletions: 0,
      binary: false,
    }
    const source = {
      version: 1 as const,
      status: 'active' as const,
      device_id: target.deviceId,
      workspace_path: target.path,
      artifact_id: 'turn-file-changes/turn-1',
      file_count: 1,
      additions: 1,
      deletions: 0,
      files: [change],
    }
    expect(
      resolveVisualizationPath(part.file, {
        ...source,
        files: [change, { ...change, path: 'other/chart.html' }],
      })
    ).toBeNull()
    const path = resolveVisualizationPath(part.file, source)!
    expect(path).toBe('/repo/outputs/chart.html')
    const pool = actions.visualizationResource
    const resource = pool(path)
    const location = { ...part, path, target, resource }
    await act(() => actions.openVisualization(location))
    expect(modal().props.location).toBe(location)
    expect(api.listWorkspaceDirectory).not.toHaveBeenCalled()
    await act(() => renderer.update(tree(target, 'account-b')))
    expect(actions.visualizationResource).not.toBe(pool)
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
  })

  it('opens files over the mounted chat, supports stack back/close, and retains recent read position', async () => {
    await act(() => actions.openBrowser())
    expect(modal().props.location).toEqual({ kind: 'directory', target })
    await act(() => modal().props.onNavigate({ kind: 'file', request }))
    await act(() => modal().props.onLoaded(request, document))
    await act(() => modal().props.onPositionChange(request, 124))
    expect(modal().props.recent[0]).toMatchObject({ request, position: 124 })
    await act(() => modal().props.onBack())
    expect(modal().props.location).toEqual({ kind: 'directory', target })
    await act(() => modal().props.onClose())
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
    expect(mounted).toHaveBeenCalledTimes(1)
    expect(unmounted).not.toHaveBeenCalled()
    expect(store.dispose).not.toHaveBeenCalled()
    await act(() => actions.openFile(request))
    expect(modal().props.recent[0]).toMatchObject({ request, position: 124 })
  })

  it('closes revoked desktop files and drops late preview callbacks while keeping other devices', async () => {
    const other = { ...request, target: { ...target, deviceId: 'other' } }
    await act(() => actions.openFile(other))
    await act(() => modal().props.onLoaded(other, document))
    await act(() => actions.openFile(request))
    await act(() => modal().props.onLoaded(request, document))
    const late = modal().props.onLoaded
    await act(() => revoke(new Set([target.deviceId])))
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
    const retain = store.retain.mock.calls[0][0]
    expect(retain({ kind: 'attachment', attachment: { id: -1 }, deviceId: target.deviceId })).toBe(
      false
    )
    expect(retain(other)).toBe(true)
    await act(() => late(request, document))
    await act(() => actions.openFile(other))
    expect(
      modal().props.recent.map((item: { request: MobileFileRequest }) => item.request)
    ).toEqual([other])
  })

  it('removes the old Backend preview and history on same-host account changes while preserving phone files', async () => {
    const phoneRequest: MobileFileRequest = {
      ...request,
      target: { ...target, deviceId: 'mobile-local:phone:stable' },
    }
    await act(() => actions.openFile(phoneRequest))
    await act(() => modal().props.onLoaded(phoneRequest, document))
    await act(() => modal().props.onPositionChange(phoneRequest, 90))
    await act(() => actions.openFile(request))
    await act(() => modal().props.onLoaded(request, document))
    const oldLoaded = modal().props.onLoaded
    await act(() => renderer.update(tree(target, 'account-b')))
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
    expect(store.retain).toHaveBeenCalledOnce()
    const retained = store.retain.mock.calls[0][0]
    expect(retained(phoneRequest)).toBe(true)
    expect(retained(request)).toBe(false)
    await act(() => oldLoaded(request, document))
    await act(() => actions.openFile(phoneRequest))
    expect(modal().props.recent).toHaveLength(1)
    expect(modal().props.recent[0]).toMatchObject({ request: phoneRequest, position: 90 })
    expect(mounted).toHaveBeenCalledOnce()
    expect(unmounted).not.toHaveBeenCalled()
  })

  it('keeps a phone preview mounted when Backend disconnects', async () => {
    const phoneTarget = { ...target, deviceId: 'mobile-local:phone:stable' }
    const phoneRequest: MobileFileRequest = { ...request, target: phoneTarget }
    await act(() => actions.openFile(phoneRequest))
    await act(() => renderer.update(tree(phoneTarget, 'offline')))
    expect(modal().props.location).toEqual({ kind: 'file', request: phoneRequest })
    expect(store.dispose).not.toHaveBeenCalled()
  })

  it('does not let an old link resolution replace a newer explicitly opened file', async () => {
    let resolve!: (value: { entries: [] }) => void
    api.listWorkspaceDirectory.mockReturnValueOnce(
      new Promise(done => {
        resolve = done
      })
    )
    await act(() => actions.openLink('old.md'))
    const newer = { ...request, path: '/repo/new.md' }
    await act(() => actions.openFile(newer))
    await act(async () => resolve({ entries: [] }))
    expect(modal().props.location).toEqual({ kind: 'file', request: newer })
  })

  it('opens live changes for the selected device and invalidates a revisited Git preview', async () => {
    await act(() => actions.openChangesBrowser({ mode: 'unstaged' }))
    expect(modal().props.location).toEqual({
      kind: 'changes',
      target,
      selection: { mode: 'unstaged' },
    })
    const diff: MobileFileRequest = {
      kind: 'git-diff',
      target,
      selection: { mode: 'unstaged' },
      path: 'a.ts',
    }
    await act(() => modal().props.onNavigate({ kind: 'file', request: diff }))
    expect(store.invalidate).toHaveBeenCalledWith(diff)
    await act(() => renderer.update(tree({ ...target, deviceId: 'device-b' })))
    await act(() => actions.openChangesBrowser())
    expect(modal().props.location.target.deviceId).toBe('device-b')
  })

  it('cancels pending link navigation when navigating within the browser or closing it', async () => {
    let resolve!: (value: { entries: [] }) => void
    api.listWorkspaceDirectory.mockReturnValueOnce(
      new Promise(done => {
        resolve = done
      })
    )
    await act(() => actions.openBrowser())
    await act(() => modal().props.onLink('old.md', target))
    const newer = { kind: 'directory', target: { ...target, path: '/repo/new' } }
    await act(() => modal().props.onNavigate(newer))
    await act(async () => resolve({ entries: [] }))
    expect(modal().props.location).toEqual(newer)
    api.listWorkspaceDirectory.mockReturnValueOnce(
      new Promise(done => {
        resolve = done
      })
    )
    await act(() => modal().props.onLink('other.md', target))
    await act(() => modal().props.onClose())
    await act(async () => resolve({ entries: [] }))
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
  })

  it('only cancels pending link resolution on the revoked device', async () => {
    for (const id of [target.deviceId, 'other']) {
      const listing = Promise.withResolvers<{ entries: [] }>()
      api.listWorkspaceDirectory.mockReturnValueOnce(listing.promise)
      await act(() => actions.openLink('readme.md'))
      await act(() => revoke(new Set([id])))
      await act(async () => listing.resolve({ entries: [] }))
      expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(
        id === target.deviceId ? 0 : 1
      )
    }
  })

  it('does not open a pending file from a previous selected device', async () => {
    let resolve!: (value: { entries: [] }) => void
    api.listWorkspaceDirectory.mockReturnValueOnce(
      new Promise(done => {
        resolve = done
      })
    )
    await act(() => actions.openLink('readme.md'))
    await act(() => renderer.update(tree({ ...target, deviceId: 'device-b' })))
    await act(async () => resolve({ entries: [] }))
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
    await act(() => actions.openBrowser())
    expect(modal().props.location.target.deviceId).toBe('device-b')
  })

  it('keeps literal hashes in file browser paths and decoded preview links', async () => {
    await act(() => actions.openBrowser())
    await act(() => modal().props.onLink('src/name#L5', target))
    expect(modal().props.location.request).toMatchObject({ target, path: '/repo/src/name#L5' })
    const rootLink = previewFileLink('README.md', { lineStart: 12 })
    expect(isPreviewLinkAllowed(rootLink)).toBe(true)
    await act(() => modal().props.onLink(rootLink, target))
    expect(modal().props.location.request).toMatchObject({
      target,
      path: '/repo/README.md',
      lineStart: 12,
    })
    const link = previewFileLink('src/name#L5', { lineStart: 2, lineEnd: 4 })
    expect(isPreviewLinkAllowed(link)).toBe(true)
    await act(() => modal().props.onLink(link, target))
    expect(modal().props.location.request).toMatchObject({
      target,
      path: '/repo/src/name#L5',
      lineStart: 2,
      lineEnd: 4,
    })
  })

  it('preserves explicit line targets without directory probing and detects directory links from the owning device', async () => {
    await act(() => actions.openLink('./src/b%20c.ts#L12-L14'))
    expect(modal().props.location.request).toMatchObject({
      target,
      path: '/repo/src/b c.ts',
      lineStart: 12,
      lineEnd: 14,
    })
    await act(() => actions.openWorkspaceFile('src/a.ts:7-9'))
    expect(modal().props.location.request).toMatchObject({
      target,
      path: '/repo/src/a.ts',
      lineStart: 7,
      lineEnd: 9,
    })
    expect(api.listWorkspaceDirectory).not.toHaveBeenCalled()
    api.listWorkspaceDirectory.mockResolvedValueOnce({
      entries: [{ path: '/repo/docs', isDirectory: true }],
    })
    await act(() => actions.openLink('docs'))
    expect(api.listWorkspaceDirectory).toHaveBeenCalledWith('device-a', '/repo', '/repo', 'task-a')
    expect(modal().props.location).toEqual({
      kind: 'directory',
      target: { ...target, path: '/repo/docs' },
    })
  })

  it('routes same-origin attachment links through authenticated file handling and leaves external URLs external', async () => {
    await act(() => actions.openLink('https://api.example.com/api/attachments/42/download'))
    expect(modal().props.location.request).toMatchObject({
      kind: 'attachment',
      attachment: { id: 42 },
    })
    await act(() => actions.openLink('https://other.example.com/api/attachments/42/download'))
    expect(Linking.openURL).toHaveBeenCalledWith(
      'https://other.example.com/api/attachments/42/download'
    )
    expect(api.listWorkspaceDirectory).not.toHaveBeenCalled()
  })

  it('reports directory lookup failures explicitly and never inserts a speculative file location', async () => {
    api.listWorkspaceDirectory.mockRejectedValueOnce(new Error('Device unavailable'))
    await act(() => actions.openLink('readme.md'))
    expect(showErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Device unavailable' }),
      { title: '无法打开文件' }
    )
    expect(renderer.root.findAllByType('FileBrowserModal' as never)).toHaveLength(0)
  })

  it('reports missing workspace context and disposes session files when the provider unmounts', async () => {
    await act(() => renderer.update(tree(null)))
    await act(() => actions.openBrowser())
    expect(showErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ message: '当前会话尚无可访问的文件目录' }),
      { title: '无法打开文件' }
    )
    await act(() => renderer.unmount())
    expect(store.dispose).toHaveBeenCalledTimes(1)
  })

  it('qualifies workspace-scoped local_path attachments across POSIX and Windows targets while rejecting outside or traversal paths', async () => {
    const baseAttachment = {
      id: -1,
      filename: 'shot.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-23T00:00:00Z',
    }

    // POSIX inside workspace qualifies and forwards taskId.
    const posixInside = { ...baseAttachment, local_path: '/repo/images/shot.png' }
    expect(actions.isAttachmentPreviewable?.(posixInside)).toBe(true)
    await act(() => actions.openAttachment(posixInside))
    expect(modal().props.location.request).toEqual({
      kind: 'attachment',
      taskId: 'task-a',
      attachment: {
        ...posixInside,
        workspace_file: {
          device_id: 'device-a',
          workspace_path: '/repo',
          path: '/repo/images/shot.png',
        },
      },
    })

    // POSIX outside workspace or with traversal segments stays unpreviewable.
    expect(
      actions.isAttachmentPreviewable?.({
        ...baseAttachment,
        local_path: '/repo-other/shot.png',
      })
    ).toBe(false)
    expect(
      actions.isAttachmentPreviewable?.({
        ...baseAttachment,
        local_path: '/repo/../secret/shot.png',
      })
    ).toBe(false)

    // Windows drive workspace handles backslash separators and case differences.
    await act(() =>
      renderer.update(
        tree({ deviceId: 'win-pc', path: 'C:\\Users\\Alice\\Repo', taskId: 'task-w' })
      )
    )
    const winInside = { ...baseAttachment, local_path: 'c:\\users\\alice\\repo\\sub\\shot.png' }
    expect(actions.isAttachmentPreviewable?.(winInside)).toBe(true)
    await act(() => actions.openAttachment(winInside))
    expect(modal().props.location.request).toEqual({
      kind: 'attachment',
      taskId: 'task-w',
      attachment: {
        ...winInside,
        workspace_file: {
          device_id: 'win-pc',
          workspace_path: 'C:/Users/Alice/Repo',
          path: 'C:/users/alice/repo/sub/shot.png',
        },
      },
    })

    // Windows drive root workspace (C:\) qualifies direct child files.
    await act(() =>
      renderer.update(tree({ deviceId: 'win-pc', path: 'C:\\', taskId: 'task-root' }))
    )
    const winRootFile = { ...baseAttachment, local_path: 'c:\\shot.png' }
    expect(actions.isAttachmentPreviewable?.(winRootFile)).toBe(true)
    await act(() => actions.openAttachment(winRootFile))
    expect(modal().props.location.request).toMatchObject({
      kind: 'attachment',
      taskId: 'task-root',
      attachment: {
        workspace_file: {
          device_id: 'win-pc',
          workspace_path: 'C:/',
          path: 'C:/shot.png',
        },
      },
    })
  })

  it('routes remote desktop local attachments through deviceId and taskId when supported while rejecting traversal paths', async () => {
    const draftAttachment = {
      id: -1001,
      filename: 'image.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-23T00:00:00Z',
      local_path: '/Users/example/.wegent-executor/workspace/attachments/draft/1/image.png',
    }
    const apiWithTaskAttachment = {
      ...api,
      readTaskAttachmentFileChunk: vi.fn(),
    }
    await act(() =>
      renderer.update(
        <FilePreviewProvider
          api={apiWithTaskAttachment as unknown as RuntimeApi}
          apiBaseUrl="https://wegent.example/api"
          target={null}
          taskAddress={{ deviceId: 'app-device-1', taskId: 'task-standalone' }}
        >
          <Chat />
        </FilePreviewProvider>
      )
    )
    expect(actions.isAttachmentPreviewable?.(draftAttachment)).toBe(true)
    await act(() => actions.openAttachment(draftAttachment))
    expect(modal().props.location.request).toEqual({
      kind: 'attachment',
      attachment: draftAttachment,
      deviceId: 'app-device-1',
      taskId: 'task-standalone',
    })
    expect(
      actions.isAttachmentPreviewable?.({
        ...draftAttachment,
        local_path: '/Users/example/../secret.png',
      })
    ).toBe(false)
    const taskAddress = { deviceId: 'task-device', taskId: target.taskId }
    await act(() =>
      renderer.update(
        <FilePreviewProvider
          api={apiWithTaskAttachment as unknown as RuntimeApi}
          apiBaseUrl="https://example.test/api"
          target={{ ...target, workspaceSource: 'remote' }}
          taskAddress={taskAddress}
        >
          <Chat />
        </FilePreviewProvider>
      )
    )
    await act(() => actions.openAttachment(draftAttachment))
    expect(modal().props.location.request).toEqual({
      kind: 'attachment',
      attachment: draftAttachment,
      ...taskAddress,
    })
    const workspaceImage = {
      ...draftAttachment,
      workspace_file: {
        device_id: target.deviceId,
        workspace_path: target.path,
        path: '/repo/image.png',
      },
    }
    await act(() => actions.openAttachment(workspaceImage))
    expect(modal().props.location.request).toEqual({
      kind: 'workspace',
      target: { ...target, workspaceSource: 'remote' },
      path: '/repo/image.png',
    })
    const inside = { ...draftAttachment, local_path: '/repo/image.png' }
    await act(() =>
      renderer.update(
        <FilePreviewProvider
          api={apiWithTaskAttachment as unknown as RuntimeApi}
          apiBaseUrl="https://example.test/api"
          target={target}
        >
          <Chat />
        </FilePreviewProvider>
      )
    )
    await act(() => actions.openAttachment(inside))
    expect(modal().props.location.request).toEqual({
      kind: 'attachment',
      attachment: inside,
      deviceId: target.deviceId,
      taskId: target.taskId,
    })
  })
})
