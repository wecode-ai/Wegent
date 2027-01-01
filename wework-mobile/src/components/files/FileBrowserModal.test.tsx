import { showErrorAlert, copyErrorDetails } from '@/services/errorAlerts'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import * as Clipboard from 'expo-clipboard'
import * as Sharing from 'expo-sharing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MobileFileStore } from '@/services/mobileFileStore'
import { RuntimeSessionCache } from '@/services/runtimeSessionCache'
import {
  createVisualizationResources,
  readMobileVisualization,
} from '@/services/mobileVisualization'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { LoadedMobileFile, MobileFileRequest } from '@/types/files'
import { mobileFileKey } from '@/domain/mobileFiles'
import { FileBrowserModal } from './FileBrowserModal'
import { FilePreviewProvider } from './FilePreviewProvider'
import { useMobileFilePreview } from './FilePreviewContext'
import { useAttachmentThumbnail } from './useAttachmentThumbnail'
import { canSwitchPreviewMode } from '../../../preview/protocol'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  ZoomIn: { duration: () => ({ withInitialValues: () => ({}) }) },
}))
vi.mock('../LiquidGlass', () => ({
  LiquidGlassButton: 'GlassButton',
  LiquidGlassSurface: 'GlassSurface',
}))
vi.mock('@/services/errorAlerts', () => ({
  showErrorAlert: vi.fn(),
  copyErrorDetails: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Keyboard: { dismiss: vi.fn() },
  Alert: { alert: vi.fn() },
  Modal: 'Modal',
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 393, height: 852 }),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
}))
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: 'SafeAreaProvider',
  SafeAreaView: 'SafeAreaView',
}))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Text: 'Text',
  ThemeProvider: 'ThemeProvider',
  MD3DarkTheme: { dark: true },
  Portal: Object.assign(({ children }: { children: React.ReactNode }) => <>{children}</>, {
    Host: 'PortalHost',
  }),
  Menu: Object.assign(
    ({
      visible,
      anchor,
      children,
    }: {
      visible: boolean
      anchor: React.ReactNode
      children: React.ReactNode
    }) => (
      <>
        {anchor}
        {visible ? children : null}
      </>
    ),
    { Item: 'MenuItem' }
  ),
  useTheme: () => ({
    fonts: {
      bodyMedium: { fontSize: 15 },
      bodyLarge: { fontSize: 17 },
      titleMedium: { fontSize: 17 },
    },
    colors: {
      background: '#fff',
      onSurface: '#111',
      onSurfaceVariant: '#777',
      surfaceVariant: '#eee',
      outlineVariant: '#ddd',
      error: '#f00',
      primary: '#181818',
      onPrimary: '#fff',
      elevation: { level2: '#f7f7f7' },
    },
  }),
}))
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///cache' },
  Directory: class {
    create() {}
    delete() {}
  },
  File: class {
    readonly size = 5
    readonly uri: string
    constructor(_directory: unknown, name: string) {
      this.uri = 'file:///cache/' + name
    }
  },
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn().mockResolvedValue(undefined) }))
vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn().mockResolvedValue(true),
  shareAsync: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./FileDirectoryBrowser', () => ({ FileDirectoryBrowser: 'FileDirectoryBrowser' }))
vi.mock('./MobileDocumentPreview', () => ({ MobileDocumentPreview: 'MobileDocumentPreview' }))
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }))

const target = { deviceId: 'device-a', path: '/repo', taskId: 'task-a' }
const request: Extract<MobileFileRequest, { kind: 'workspace' }> = {
  kind: 'workspace',
  target,
  path: '/repo/docs/readme.md',
}
const document: LoadedMobileFile = {
  name: 'readme.md',
  path: '/repo/docs/readme.md',
  mimeType: 'text/markdown',
  size: 3,
  uri: 'file:///preview/readme.md',
  text: 'abc',
  kind: 'text',
}

const photos = (prefix = '') =>
  [1, 2, 3].map(id => ({
    id,
    filename: prefix + id + (id === 3 ? '.svg' : '.png'),
    file_size: 5,
    status: 'ready' as const,
    mime_type: id === 3 ? 'image/svg+xml' : 'image/png',
    file_extension: id === 3 ? '.svg' : '.png',
    created_at: '',
  }))

describe('FileBrowserModal', () => {
  let renderer: ReactTestRenderer
  let store: {
    acquire: ReturnType<typeof vi.fn>
    invalidate: ReturnType<typeof vi.fn>
  }
  let release = vi.fn<() => void>()
  let releasePreview = vi.fn<() => void>()
  let props: React.ComponentProps<typeof FileBrowserModal>
  const element = (testID: string) =>
    renderer.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)[0]!
  const modalProps = () => renderer.root.findByType('Modal' as never).props
  const preview = () => renderer.root.findByType('MobileDocumentPreview' as never)
  const chat = (
    children: React.ReactNode,
    overrides: Partial<React.ComponentProps<typeof FilePreviewProvider>> = {}
  ) => (
    <FilePreviewProvider
      api={props.api}
      apiBaseUrl={props.apiBaseUrl}
      target={target}
      {...overrides}
    >
      {children}
    </FilePreviewProvider>
  )
  const displayImage = () => act(() => preview().props.onImageReady())
  async function swipeStatus(dx: number, dy = 0) {
    const status = element('file-preview-image-status').props
    const event = (x: number, y: number, down: boolean) => ({
      nativeEvent: { pageX: x, pageY: y, touches: down ? [{}] : [] },
    })
    await act(() => {
      status.onTouchStart(event(150, 180, true))
      status.onTouchMove(event(150 + dx, 180 + dy, true))
      status.onTouchEnd(event(150 + dx, 180 + dy, false))
    })
  }
  async function menuAction(testID: string) {
    if (!element(testID)) await act(() => element('file-preview-more').props.onPress())
    await act(async () => element(testID).props.onPress())
  }
  const tree = (overrides: Partial<React.ComponentProps<typeof FileBrowserModal>> = {}) => (
    <FileBrowserModal {...props} {...overrides} />
  )
  async function render(overrides: Partial<React.ComponentProps<typeof FileBrowserModal>> = {}) {
    await act(() => {
      renderer = create(tree(overrides))
    })
  }
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
    release = vi.fn<() => void>()
    releasePreview = vi.fn<() => void>()
    store = {
      acquire: vi.fn().mockResolvedValue({ document, release: releasePreview }),
      invalidate: vi.fn(),
    }
    props = {
      api: { fileDeviceResolver: () => (id: string) => id } as RuntimeApi,
      apiBaseUrl: 'https://api.example.com/api',
      store: store as unknown as MobileFileStore,
      location: { kind: 'file', request },
      recent: [],
      onClose: vi.fn(),
      onBack: vi.fn(),
      onNavigate: vi.fn(),
      onLoaded: vi.fn(),
      onPositionChange: vi.fn(),
      onLink: vi.fn(),
    }
  })
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
  })

  it('retries a failed visualization in isolation and runs only complete HTML in a sandbox', async () => {
    const path = '/repo/outputs/原型.html'
    const title = '预览"><script>unexpected()</script>'
    const fragment = '<button onclick="this.textContent=1">示例</button>'
    const bytes = Buffer.from(fragment)
    const split = bytes.indexOf('示') + 1
    const readWorkspaceFileChunk = vi
      .fn()
      .mockRejectedValueOnce(new Error('Device offline'))
      .mockImplementation(async (_device, _file, offset) => ({
        offset,
        size: bytes.length,
        eof: offset === split,
        contentBase64: bytes.subarray(offset, offset ? undefined : split).toString('base64'),
      }))
    const resource = createVisualizationResources((file, signal) =>
      readMobileVisualization({ readWorkspaceFileChunk }, target, file, signal)
    )(path)
    await render({
      location: { kind: 'visualization', target, path, file: path, title, mode: 'wide', resource },
    })
    expect(element('visualization-preview')).toBeUndefined()
    expect(element('visualization-error')).toBeDefined()
    await act(async () => element('visualization-error-retry').props.onPress())
    const view = element('visualization-preview').props
    expect(readWorkspaceFileChunk).toHaveBeenLastCalledWith(
      target.deviceId,
      path,
      split,
      target.path,
      target.taskId,
      expect.anything(),
      'visualization'
    )
    expect(view.source.html).toContain('示例')
    expect(view.source.html).toContain('width=1024')
    expect(view.source.html).toContain('sandbox="allow-scripts"')
    expect(view.source.html).toContain("default-src 'none'")
    expect(view.source.html).not.toContain(title)
    expect(view.source.html).not.toContain(path)
    expect(view.onMessage).toBeUndefined()
    expect(view.allowFileAccess).toBe(false)
    expect(view.domStorageEnabled).toBe(false)
    for (const url of [
      'https://example.test',
      'file:///etc/hosts',
      'wework://settings',
      'javascript:alert(1)',
    ])
      expect(view.onShouldStartLoadWithRequest({ url })).toBe(false)
    expect(view.onShouldStartLoadWithRequest({ url: 'about:srcdoc' })).toBe(true)
    await act(() => view.onLoad())
    expect(element('visualization-loading')).toBeUndefined()
    await act(() => view.onRenderProcessGone())
    expect(element('visualization-error')).toBeDefined()
    expect(props.onLoaded).not.toHaveBeenCalled()
  })

  it('aborts old loads and prevents stale file results from replacing a newer file', async () => {
    let resolve!: (value: { document: LoadedMobileFile; release: () => void }) => void
    store.acquire.mockReturnValueOnce(
      new Promise(done => {
        resolve = done
      })
    )
    await render()
    const oldSignal: AbortSignal = store.acquire.mock.calls[0]![1].signal
    const next = { ...request, target: { ...target, deviceId: 'device-b' }, path: '/other/new.md' }
    const nextDocument = { ...document, name: 'new.md', path: next.path, uri: 'file:///new.md' }
    store.acquire.mockResolvedValueOnce({ document: nextDocument, release: releasePreview })
    await act(() => renderer.update(tree({ location: { kind: 'file', request: next } })))
    expect(oldSignal.aborted).toBe(true)
    await act(async () => resolve({ document, release }))
    expect(release).toHaveBeenCalledOnce()
    expect(preview().props.document).toEqual(nextDocument)
    expect(props.onLoaded).toHaveBeenCalledTimes(1)
    expect(props.onLoaded).toHaveBeenCalledWith(next, nextDocument)
  })

  it('establishes safe-area and portal boundaries inside the native modal', async () => {
    await render()
    const modal = renderer.root.findByType('Modal' as never)
    expect(modal.props.presentationStyle).toBe('pageSheet')
    expect(modal.props.allowSwipeDismissal).toBe(true)
    const provider = modal.findByType('SafeAreaProvider' as never)
    const host = provider.findByType('PortalHost' as never)
    expect(host.findByType('SafeAreaView' as never).props.edges).toEqual([
      'right',
      'bottom',
      'left',
    ])
    expect(
      renderer.root.findAll(
        node => typeof node.type === 'string' && node.props.testID === 'file-browser-header'
      )
    ).toHaveLength(1)
    const back = element('file-preview-back')
    const style = Object.assign({}, ...back.props.contentStyle.filter(Boolean))
    expect(style).toMatchObject({ minHeight: 44, minWidth: 44 })
  })

  it('keeps long filenames compact and exposes the full path and secondary commands in the menu', async () => {
    const path = '/repo/a-very-long-directory-name/another-directory/a-very-long-file-name.md'
    store.acquire.mockResolvedValueOnce({
      document: { ...document, name: 'a-very-long-file-name.md', path },
      release: releasePreview,
    })
    await render()
    expect(element('file-preview-title').props).toMatchObject({
      numberOfLines: 1,
      ellipsizeMode: 'middle',
    })
    expect(element('file-preview-share')).toBeDefined()
    expect(element('file-preview-copy-path')).toBeUndefined()
    await act(() => element('file-preview-more').props.onPress())
    expect(element('file-preview-full-path').props.children).toBe(path)
    expect(element('file-preview-full-path').props.numberOfLines).toBeUndefined()
    expect(element('file-preview-share')).toBeDefined()
    expect(element('file-preview-close')).toBeDefined()
  })

  it.each(['agreement.html', 'page.htm', 'readme.md', 'notes.markdown'])(
    'lets the document own the scrolling preview/source controls for %s',
    async name => {
      const formatted = { ...document, name }
      store.acquire.mockResolvedValueOnce({ document: formatted, release: releasePreview })
      await render()
      expect(element('file-preview-modes')).toBeUndefined()
      expect(element('file-preview-full-path')).toBeUndefined()
      expect(canSwitchPreviewMode(preview().props.document)).toBe(true)
      expect(preview().props.mode).toBe('preview')
      expect(element('file-preview-share-close')).toBeDefined()
      expect(element('file-preview-folder')).toBeDefined()
      expect(element('file-preview-history')).toBeDefined()
      await act(() => preview().props.onModeChange('source'))
      expect(preview().props.mode).toBe('source')
      await act(() => preview().props.onModeChange('preview'))
      expect(preview().props.mode).toBe('preview')
      expect(preview().props.document).toBe(formatted)
      expect(store.acquire).toHaveBeenCalledTimes(1)
      expect(releasePreview).not.toHaveBeenCalled()
      await act(() => element('file-preview-more').props.onPress())
      expect(
        renderer.root.findAll(
          node =>
            node.type === ('MenuItem' as never) &&
            ['file-mode-preview', 'file-mode-source'].includes(node.props.testID)
        )
      ).toHaveLength(0)
    }
  )

  it.each(['script.ts', 'notes.txt'])(
    'keeps %s directly in its code view without redundant display modes',
    async name => {
      store.acquire.mockResolvedValueOnce({
        document: { ...document, name },
        release: releasePreview,
      })
      await render()
      expect(element('file-preview-modes')).toBeUndefined()
      expect(canSwitchPreviewMode(preview().props.document)).toBe(false)
      expect(preview().props.document.kind).toBe('text')
      await act(() => element('file-preview-more').props.onPress())
      expect(element('file-mode-source')).toBeUndefined()
      expect(element('file-wrap')).toBeDefined()
    }
  )

  it.each(['diagram.mmd', 'diagram.puml', 'data.csv', 'image.svg'])(
    'keeps both visible modes for source-readable rendered format %s',
    async name => {
      store.acquire.mockResolvedValueOnce({
        document: { ...document, name, kind: 'binary', text: undefined },
        release: releasePreview,
      })
      await render()
      expect(element('file-preview-modes')).toBeUndefined()
      expect(canSwitchPreviewMode(preview().props.document)).toBe(true)
      await act(() => preview().props.onModeChange('source'))
      expect(preview().props.mode).toBe('source')
      expect(store.acquire).toHaveBeenCalledTimes(1)
    }
  )

  it.each(['report.pdf', 'report.docx', 'image.jpg'])(
    'does not offer an unusable source mode for binary format %s',
    async name => {
      store.acquire.mockResolvedValueOnce({
        document: { ...document, name, kind: 'binary', text: undefined },
        release: releasePreview,
      })
      await render()
      expect(element('file-preview-modes')).toBeUndefined()
      await act(() => element('file-preview-more').props.onPress())
      expect(element('file-mode-source')).toBeUndefined()
      expect(element('file-mode-preview')).toBeUndefined()
    }
  )

  it('shows neutral recoverable errors with technical details only on demand', async () => {
    store.acquire.mockRejectedValueOnce(new Error('HTTP 403: internal renderer request failed'))
    await render()
    expect(element('file-preview-error')).toBeDefined()
    expect(element('file-preview-error-details')).toBeUndefined()
    expect(element('file-find')).toBeUndefined()
    expect(element('file-mode-preview')).toBeUndefined()
    expect(element('file-mode-source')).toBeUndefined()
    await act(() => element('file-preview-error-details-toggle').props.onPress())
    expect(copyErrorDetails).toHaveBeenCalledWith(expect.stringContaining('HTTP 403'))
    expect(JSON.stringify(renderer.toJSON())).not.toContain('HTTP 403')
    await act(() => element('file-preview-retry').props.onPress())
    expect(preview().props.document).toEqual(document)
  })

  it('omits source and search controls for an image-only preview', async () => {
    store.acquire.mockResolvedValueOnce({
      document: {
        ...document,
        kind: 'binary',
        name: 'image.png',
        mimeType: 'image/png',
        text: undefined,
      },
      release: releasePreview,
    })
    await render()
    expect(element('file-find')).toBeUndefined()
    expect(element('file-mode-preview')).toBeUndefined()
    expect(element('file-mode-source')).toBeUndefined()
    await act(() => element('file-preview-more').props.onPress())
    expect(element('file-wrap')).toBeUndefined()
    expect(element('file-preview-share')).toBeDefined()
  })

  it('shares the file only after a complete native load', async () => {
    const complete = { ...document, uri: 'file:///complete/readme.md', size: 1000, text: undefined }
    store.acquire.mockResolvedValueOnce({ document, release: releasePreview })
    store.acquire.mockResolvedValueOnce({ document: complete, release })
    await render()
    await menuAction('file-preview-share')
    expect(store.acquire).toHaveBeenLastCalledWith(
      request,
      expect.objectContaining({ complete: true, signal: expect.any(AbortSignal) })
    )
    expect(Sharing.shareAsync).toHaveBeenCalledWith(complete.uri, {
      mimeType: complete.mimeType,
      dialogTitle: complete.name,
    })
    expect(preview().props.document).toEqual(document)
    expect(release).toHaveBeenCalledOnce()
  })

  it('cancels a pending share when the preview unmounts and never invokes native sharing afterward', async () => {
    let resolve!: (value: { document: LoadedMobileFile; release: () => void }) => void
    await render()
    store.acquire.mockReturnValueOnce(
      new Promise(done => {
        resolve = done
      })
    )
    await menuAction('file-preview-share')
    const signal: AbortSignal = store.acquire.mock.calls.at(-1)![1].signal
    await act(() => renderer.unmount())
    expect(signal.aborted).toBe(true)
    await act(async () => resolve({ document, release }))
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('loads relative Markdown images from the document owner and cancels resources on close', async () => {
    await render()
    const image = {
      ...document,
      name: 'plot.png',
      uri: 'file:///plot.png',
      kind: 'binary' as const,
    }
    store.acquire.mockResolvedValueOnce({ document: image, release })
    let result: unknown
    await act(async () => {
      result = await preview().props.onResolveResource('plot.png')
    })
    expect(result).toEqual({ uri: image.uri, name: image.name, release })
    expect(store.acquire).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'workspace',
        target: { ...target, path: '/repo/docs' },
        path: '/repo/docs/plot.png',
      }),
      expect.objectContaining({ complete: true })
    )
    const signal: AbortSignal = store.acquire.mock.calls.at(-1)![1].signal
    await act(() => renderer.unmount())
    expect(signal.aborted).toBe(true)
  })

  it('loads same-origin attachment images with authentication and rejects foreign attachment URLs', async () => {
    await render()
    store.acquire.mockResolvedValueOnce({ document, release })
    await act(async () => {
      await preview().props.onResolveResource('https://api.example.com/api/attachments/42/download')
    })
    expect(store.acquire).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'attachment',
        attachment: expect.objectContaining({ id: 42 }),
      }),
      expect.objectContaining({ complete: true })
    )
    await expect(
      preview().props.onResolveResource('https://other.example.com/api/attachments/42/download')
    ).rejects.toThrow('无法定位图片所属的设备文件')
    expect(store.acquire).toHaveBeenCalledTimes(2)
  })

  it('reports unavailable sharing without downloading and keeps previewing usable', async () => {
    vi.mocked(Sharing.isAvailableAsync).mockResolvedValue(false)
    await render()
    await menuAction('file-preview-share')
    expect(showErrorAlert).toHaveBeenCalledWith(
      expect.objectContaining({ message: '此设备暂不支持系统文件分享' }),
      { title: '无法分享文件' }
    )
    expect(store.acquire).toHaveBeenCalledTimes(1)
    expect(preview().props.document).toEqual(document)
    await act(() => element('file-preview-more').props.onPress())
    expect(element('file-preview-share').props.disabled).toBe(false)
  })

  it('starts explicit line links in source mode and sends find, wrap, and line navigation to the renderer', async () => {
    const lineRequest = { ...request, lineStart: 12, lineEnd: 18 }
    store.acquire.mockResolvedValueOnce({
      document: { ...document, lineStart: 12, lineEnd: 18 },
      release: releasePreview,
    })
    await render({ location: { kind: 'file', request: lineRequest } })
    expect(preview().props.mode).toBe('source')
    expect(preview().props.document).toMatchObject({ lineStart: 12, lineEnd: 18 })
    await act(() => preview().props.onModeChange('preview'))
    expect(preview().props.mode).toBe('preview')
    await menuAction('file-find')
    await act(() => element('file-find-input').props.onChangeText('needle'))
    await menuAction('file-wrap')
    await act(() => element('file-line-input').props.onChangeText('23'))
    await act(() => element('file-line-go').props.onPress())
    expect(preview().props).toMatchObject({
      mode: 'source',
      search: 'needle',
      wrap: false,
      document: { lineStart: 23 },
    })
    expect(preview().props.document.lineEnd).toBeUndefined()
    expect(store.acquire).toHaveBeenCalledTimes(1)
  })

  it('restores and records recent positions under the actual request identity', async () => {
    await render({
      recent: [
        {
          key: mobileFileKey(request),
          request,
          name: document.name,
          path: document.path,
          position: 420,
        },
      ],
    })
    expect(preview().props.initialPosition).toBe(420)
    await act(() => preview().props.onPositionChange(777))
    expect(props.onPositionChange).toHaveBeenCalledWith(request, 777)
  })

  it('opens relative document links against the file parent on its original device', async () => {
    await render()
    await act(() => preview().props.onOpenLink('sibling.md'))
    expect(props.onLink).toHaveBeenLastCalledWith('sibling.md', { ...target, path: '/repo/docs' })
    const attachment: MobileFileRequest = {
      kind: 'attachment',
      attachment: {
        id: 8,
        filename: 'a.md',
        file_size: 3,
        mime_type: 'text/markdown',
        status: 'ready',
        file_extension: 'md',
        created_at: '',
        workspace_file: {
          device_id: 'original-device',
          workspace_path: '/original/worktree',
          path: 'docs/a.md',
        },
      },
    }
    await act(() => renderer.update(tree({ location: { kind: 'file', request: attachment } })))
    await act(() => preview().props.onOpenLink('image.png'))
    expect(props.onLink).toHaveBeenLastCalledWith('image.png', {
      deviceId: 'original-device',
      path: '/original/worktree/docs',
    })
  })

  it('opens a changed file using the diff artifact device and an absolute workspace path', async () => {
    const diff: MobileFileRequest = {
      kind: 'diff',
      path: 'src/a.ts',
      summary: {
        version: 1,
        status: 'active',
        device_id: 'artifact-device',
        workspace_path: '/original/worktree',
        artifact_id: 'turn-1',
        file_count: 1,
        additions: 1,
        deletions: 0,
        files: [
          { path: 'src/a.ts', change_type: 'created', additions: 1, deletions: 0, binary: false },
        ],
      },
    }
    store.acquire.mockResolvedValueOnce({
      document: { ...document, kind: 'diff', name: 'changes.diff' },
      release: releasePreview,
    })
    await render({ location: { kind: 'file', request: diff } })
    await menuAction('file-diff-open-source')
    expect(props.onNavigate).toHaveBeenCalledWith({
      kind: 'file',
      request: {
        kind: 'workspace',
        target: { deviceId: 'artifact-device', path: '/original/worktree' },
        path: '/original/worktree/src/a.ts',
      },
    })
  })

  it('shows load or renderer errors and retries by invalidating the exact file', async () => {
    store.acquire.mockRejectedValueOnce(new Error('Device offline'))
    await render()
    expect(element('file-preview-error')).toBeDefined()
    expect(renderer.root.findAllByType('MobileDocumentPreview' as never)).toHaveLength(0)
    await act(() => element('file-preview-retry').props.onPress())
    expect(store.invalidate).toHaveBeenCalledWith(request)
    expect(preview().props.document).toEqual(document)
    await act(() => preview().props.onError('Renderer failed'))
    expect(element('file-preview-error')).toBeDefined()
    await act(() => element('file-preview-retry').props.onPress())
    expect(store.acquire).toHaveBeenCalledTimes(3)
    expect(preview().props.document).toEqual(document)
  })

  it('copies paths and exposes separate back, close, and native back callbacks', async () => {
    await render()
    await menuAction('file-preview-copy-path')
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(document.path)
    await act(() => element('file-preview-back').props.onPress())
    await menuAction('file-preview-close')
    await act(() => modalProps().onRequestClose())
    expect(props.onBack).toHaveBeenCalledTimes(1)
    expect(props.onClose).toHaveBeenCalledTimes(2)
  })

  it('shares the pending chat image across swipes without fetching unseen gallery items', async () => {
    const images = photos()
    const pending = Promise.withResolvers<void>()
    const downloadAttachment = vi.fn(
      async (id: number, _uri: string, options: { signal: AbortSignal }) => {
        if (id === 2) await pending.promise
        return { mimeType: 'image/png' }
      }
    )
    const api = { ...props.api, downloadAttachment } as unknown as RuntimeApi
    let open!: () => void
    function Chat() {
      const actions = useMobileFilePreview()!
      useAttachmentThumbnail(images[1], actions, true)
      open = () => actions.openAttachment(images[0], { images, index: 0, onSelect: vi.fn() })
      return null
    }
    await act(() => {
      renderer = create(chat(<Chat />, { api }))
    })
    await act(() => open())
    const reads = () => downloadAttachment.mock.calls.filter(([id]) => id === 2)
    expect(reads()).toHaveLength(1)
    for (let cycle = 0; cycle < 2; cycle++) {
      await act(() => preview().props.onImageStep(1))
      expect(element('file-preview-image-count').props.children).toBe('2 / 3')
      await swipeStatus(90)
      expect(preview().props.document.name).toBe('1.png')
    }
    await act(() => preview().props.onImageStep(1))
    const interrupted = reads()[0]![2].signal.aborted
    await act(() => pending.resolve())
    expect(interrupted).toBe(false)
    expect(reads()).toHaveLength(1)
    expect(preview().props.document.name).toBe('2.png')
    expect(downloadAttachment.mock.calls.some(([id]) => id === 3)).toBe(false)
    await menuAction('file-preview-close')
  })

  it('steps between leased gallery images, keeps the selected file actions and ignores late events', async () => {
    const images = photos('photo-')
    const acquire = vi.spyOn(MobileFileStore.prototype, 'acquire')
    const file = (name: string) => ({
      document: {
        ...document,
        name,
        uri: 'file:///cache/' + name,
        kind: name.endsWith('.svg') ? ('text' as const) : ('binary' as const),
        mimeType: name.endsWith('.svg') ? 'image/svg+xml' : 'image/png',
      },
      release: releasePreview,
      invalidate: vi.fn(),
    })
    acquire.mockImplementation(async request => {
      if (request.kind !== 'attachment') throw new Error('Unexpected file request')
      return file(request.attachment.filename)
    })
    const onSelect = vi.fn()
    let open!: () => void
    function Chat() {
      const actions = useMobileFilePreview()!
      open = () => actions.openAttachment(images[1], { images, index: 1, onSelect })
      return null
    }
    try {
      await act(() => {
        renderer = create(chat(<Chat />))
      })
      for (const cycle of [1, 2]) {
        await act(() => open())
        expect(element('file-preview-image-count').props.children).toBe('2 / 3')
        expect(element('file-preview-images')).toBeUndefined()
        expect(element('file-preview-image-previous')).toBeUndefined()
        expect(element('file-preview-image-next')).toBeUndefined()
        expect(modalProps().presentationStyle).toBe('fullScreen')
        const initial = preview().props.onImageStep
        await act(() => initial(1))
        expect(element('file-preview-image-count').props.children).toBe('3 / 3')
        expect(element('file-preview-title').props.children).toBe('photo-3.svg')
        await act(() => initial(-1))
        expect(preview().props.document.name).toBe('photo-3.svg')
        const adjust = (actionName: string) =>
          act(() =>
            element('file-preview-more').props.onAccessibilityAction({
              nativeEvent: { actionName },
            })
          )
        await adjust('increment')
        expect(preview().props.document.name).toBe('photo-1.png')
        await adjust('decrement')
        expect(preview().props.document.name).toBe('photo-3.svg')
        await act(() => preview().props.onImageStep(-1))
        expect(preview().props.document.name).toBe('photo-2.png')
        await act(() => preview().props.onImageStep(-1))
        await displayImage()
        expect(element('file-preview-image-status').props.pointerEvents).toBe('none')
        await menuAction('file-preview-share')
        expect(Sharing.shareAsync).toHaveBeenLastCalledWith(
          'file:///cache/photo-1.png',
          expect.anything()
        )
        expect(onSelect).toHaveBeenCalledTimes(cycle - 1)
        await menuAction('file-preview-close')
        expect(onSelect).toHaveBeenLastCalledWith(0)
        await act(() => initial(-1))
        expect(element('file-preview-image-count')).toBeUndefined()
        expect(releasePreview).toHaveBeenCalledTimes(7 * cycle)
      }
      await act(() => open())
      await swipeStatus(-80)
      expect(preview().props.document.name).toBe('photo-3.svg')
      expect(element('file-preview-image-status').props.pointerEvents).toBe('auto')
      await swipeStatus(80)
      expect(preview().props.document.name).toBe('photo-2.png')
      await swipeStatus(80)
      await displayImage()
      await act(() => preview().props.onImageStep(-1))
      expect(preview().props.document.name).toBe('photo-3.svg')
      await menuAction('file-preview-close')
      expect(onSelect).toHaveBeenCalledTimes(2)
      await act(() => open())
      const delayed = Promise.withResolvers<ReturnType<typeof file>>()
      acquire.mockReturnValueOnce(delayed.promise)
      await act(() => preview().props.onImageStep(1))
      const pending = acquire.mock.lastCall![1]!.signal!
      await swipeStatus(-80)
      expect(pending.aborted).toBe(true)
      const releaseLate = vi.fn()
      await act(() => delayed.resolve({ ...file('photo-3.svg'), release: releaseLate }))
      expect(releaseLate).toHaveBeenCalledOnce()
      expect(preview().props.document.name).toBe('photo-1.png')
      acquire.mockRejectedValueOnce(new Error('Offline'))
      await act(() => preview().props.onImageStep(1))
      await swipeStatus(-10)
      await swipeStatus(-60, 100)
      expect(element('file-preview-error')).toBeDefined()
      expect(element('file-preview-image-count').props.children).toBe('2 / 3')
      await swipeStatus(-80)
      expect(preview().props.document.name).toBe('photo-3.svg')
      await displayImage()
      acquire.mockRejectedValueOnce(new Error('Offline'))
      await act(() => preview().props.onImageStep(1))
      expect(element('file-preview-error')).toBeDefined()
      await menuAction('file-preview-close')
      expect(onSelect).toHaveBeenCalledTimes(2)
      await act(() => open())
      await swipeStatus(-80)
      await displayImage()
      const interrupted = Promise.withResolvers<ReturnType<typeof file>>()
      acquire.mockReturnValueOnce(interrupted.promise)
      await act(() => preview().props.onImageStep(1))
      const cancelled = acquire.mock.lastCall![1]!.signal!
      await menuAction('file-preview-close')
      expect(cancelled.aborted).toBe(true)
      await act(() => interrupted.resolve(file('photo-1.png')))
      expect(onSelect).toHaveBeenCalledTimes(2)
      await act(() => open())
      await act(() => preview().props.onImageStep(1))
      await displayImage()
      acquire.mockRejectedValueOnce(new Error('Offline'))
      await menuAction('file-preview-refresh')
      expect(element('file-preview-error')).toBeDefined()
      await menuAction('file-preview-close')
      expect(onSelect).toHaveBeenCalledTimes(2)
      await act(() => open())
      const refreshing = Promise.withResolvers<ReturnType<typeof file>>()
      acquire.mockReturnValueOnce(refreshing.promise)
      await menuAction('file-preview-refresh')
      const refreshSignal = acquire.mock.lastCall![1]!.signal!
      await act(() => {
        renderer.update(chat(<Chat />, { target: { ...target, taskId: 'other' } }))
      })
      expect(refreshSignal.aborted).toBe(false)
      expect(onSelect).toHaveBeenCalledTimes(2)
      await menuAction('file-preview-close')
      expect(refreshSignal.aborted).toBe(true)
      await act(() => refreshing.resolve(file('photo-2.png')))
      expect(onSelect).toHaveBeenCalledTimes(2)
    } finally {
      acquire.mockRestore()
    }
  })

  it('keeps the displayed file leased until its own device is revoked', async () => {
    const cache = new RuntimeSessionCache(null, null)
    const owner = { ...target, deviceId: 'storage' }
    const acquire = vi.spyOn(MobileFileStore.prototype, 'acquire')
    acquire.mockResolvedValue({ document, release: releasePreview, invalidate: vi.fn() })
    let open!: () => void
    function Chat() {
      const actions = useMobileFilePreview()!
      open = () => actions.openFile({ ...request, target: owner })
      return null
    }
    try {
      await act(() => {
        renderer = create(chat(<Chat />, { subscribeRevocations: cache.subscribeRevocations }))
      })
      for (const cycle of [1, 2]) {
        await act(() => open())
        const displayed = preview()
        await act(() => cache.revokeDevices(new Set([target.deviceId])))
        expect(preview()).toBe(displayed)
        expect(releasePreview).toHaveBeenCalledTimes(cycle - 1)
        await act(() => cache.revokeDevices(new Set([owner.deviceId])))
        expect(element('file-preview-share')).toBeUndefined()
        expect(releasePreview).toHaveBeenCalledTimes(cycle)
      }
    } finally {
      acquire.mockRestore()
    }
  })

  it('keeps the displayed file leased until navigation or close', async () => {
    await render()
    expect(releasePreview).not.toHaveBeenCalled()
    await act(() => renderer.unmount())
    expect(releasePreview).toHaveBeenCalledOnce()
  })

  it('recovers from a renderer error by switching to source without downloading again', async () => {
    store.acquire.mockResolvedValueOnce({
      document: { ...document, name: 'diagram.puml', kind: 'binary', text: undefined },
      release: releasePreview,
    })
    await render()
    await act(() => preview().props.onError('PlantUML service unavailable'))
    expect(element('file-preview-error')).toBeDefined()
    expect(element('file-preview-modes')).toBeDefined()
    await act(() => element('file-mode-source').props.onPress())
    expect(preview().props.mode).toBe('source')
    expect(element('file-preview-error')).toBeUndefined()
    expect(store.acquire).toHaveBeenCalledTimes(1)
  })

  it('offers PDF search without code line navigation or source actions', async () => {
    store.acquire.mockResolvedValueOnce({
      document: {
        ...document,
        name: 'report.pdf',
        mimeType: 'application/pdf',
        kind: 'binary',
        text: undefined,
      },
      release: releasePreview,
    })
    await render()
    expect(element('file-mode-source')).toBeUndefined()
    expect(element('file-wrap')).toBeUndefined()
    await menuAction('file-find')
    await act(() => element('file-find-input').props.onChangeText('summary'))
    expect(preview().props.search).toBe('summary')
    expect(element('file-line-input')).toBeUndefined()
    expect(element('file-line-go')).toBeUndefined()
  })

  it('mounts the directory browser with its owner and delegates manual paths through the same link resolver', async () => {
    await render({ location: { kind: 'directory', target } })
    const browser = renderer.root.findByType('FileDirectoryBrowser' as never)
    expect(browser.props.target).toEqual(target)
    await act(() => browser.props.onPath('/other/file.md'))
    expect(props.onLink).toHaveBeenCalledWith('/other/file.md', target)
    expect(store.acquire).not.toHaveBeenCalled()
  })

  it('opens the floating folder and history from the original workspace root, preserving metadata', async () => {
    await render()
    expect(preview().props.wrap).toBe(true)
    await act(() => element('file-preview-folder').props.onPress())
    expect(props.onNavigate).toHaveBeenLastCalledWith({ kind: 'directory', target })
    await act(() => element('file-preview-history').props.onPress())
    expect(props.onNavigate).toHaveBeenLastCalledWith({ kind: 'directory', target, tab: 'recent' })
  })

  it('opens a Git comparison source and folder using the comparison owner, not the selected session', async () => {
    const original = {
      deviceId: 'original-device',
      path: '/original/repo',
      taskId: 'original-task',
      workspaceSource: 'worktree',
    }
    const gitDiff: MobileFileRequest = {
      kind: 'git-diff',
      target: original,
      selection: { mode: 'branch' },
      path: 'src/old.ts',
    }
    store.acquire.mockResolvedValueOnce({
      document: { ...document, kind: 'diff', name: 'old.ts.diff' },
      release: releasePreview,
    })
    await render({ location: { kind: 'file', request: gitDiff } })
    await menuAction('file-diff-open-source')
    expect(props.onNavigate).toHaveBeenLastCalledWith({
      kind: 'file',
      request: { kind: 'workspace', target: original, path: '/original/repo/src/old.ts' },
    })
    await act(() => element('file-preview-folder').props.onPress())
    expect(props.onNavigate).toHaveBeenLastCalledWith({ kind: 'directory', target: original })
  })

  it('routes a changes location to the workspace tabs with its requested Git selection', async () => {
    const selection = { mode: 'branch' } as const
    await render({ location: { kind: 'changes', target, selection } })
    const browser = renderer.root.findByType('FileDirectoryBrowser' as never)
    expect(browser.props).toMatchObject({
      target,
      initialTab: 'changes',
      initialSelection: selection,
    })
    expect(store.acquire).not.toHaveBeenCalled()
  })
})
