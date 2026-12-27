import { showErrorAlert } from '@/services/errorAlerts'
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
}))
vi.mock('@/services/mobileFileStore', () => ({
  MobileFileStore: class {
    acquire = store.acquire
    dispose = store.dispose
    invalidate = store.invalidate
    retain = store.retain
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
  function tree(owner: typeof target | null = target, backendSession = 'account-a') {
    return (
      <FilePreviewProvider
        api={api as unknown as RuntimeApi}
        apiBaseUrl="https://api.example.com/api"
        target={owner}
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
      resolveFileDeviceId: vi.fn(),
    }
    await act(() => {
      renderer = create(tree())
    })
  })
  afterEach(async () => {
    await act(() => renderer.unmount())
  })

  it('keeps workspace actions stable across equivalent work-list snapshots', async () => {
    const initial = actions
    await act(() => renderer.update(tree({ ...target })))
    expect(actions).toBe(initial)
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
    const lease = await actions.acquireImage(attachment, new AbortController().signal)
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
})
