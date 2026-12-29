import { EventEmitter } from 'node:events'
import { vi } from 'vitest'

const electronMocks = vi.hoisted(() => ({
  authCookiesGet: vi.fn(),
  authCookiesSet: vi.fn(),
  appGetLocale: vi.fn(() => 'zh-CN'),
  browserWindowOptions: [] as Array<Record<string, unknown>>,
  createBackgroundWebContents: vi.fn(),
  browserSession: {
    cookies: { set: (...args: unknown[]) => electronMocks.authCookiesSet(...args) },
    clearCache: vi.fn(),
    clearStorageData: vi.fn(),
    on: vi.fn(),
    webRequest: {
      onBeforeRequest: vi.fn(),
      onHeadersReceived: vi.fn(),
      onErrorOccurred: vi.fn(),
      onCompleted: vi.fn(),
      onBeforeSendHeaders: vi.fn(),
    },
  },
  menuPopup: vi.fn(),
  showItemInFolder: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  menuBuildFromTemplate: vi.fn((items: unknown[]) => ({
    items,
    popup: electronMocks.menuPopup,
  })),
}))

vi.mock('electron', () => ({
  app: {
    getLocale: electronMocks.appGetLocale,
  },
  BrowserWindow: class {
    static getAllWindows = vi.fn(() => [])
    readonly webContents = Object.assign(new EventEmitter(), {
      id: 9001,
      isDestroyed: vi.fn(() => false),
      setWindowOpenHandler: vi.fn(),
      loadURL: vi.fn(async () => undefined),
      getURL: vi.fn(() => 'https://example.test/'),
      send: vi.fn(),
    })
    constructor(options?: Record<string, unknown>) {
      if (options) electronMocks.browserWindowOptions.push(options)
    }
    once = vi.fn()
    setTitle = vi.fn()
    isDestroyed = vi.fn(() => false)
    isVisible = vi.fn(() => false)
    show = vi.fn()
    destroy = vi.fn()
  },
  WebContentsView: class {
    readonly webContents = electronMocks.createBackgroundWebContents()
  },
  Menu: {
    buildFromTemplate: electronMocks.menuBuildFromTemplate,
  },
  dialog: {
    showMessageBox: electronMocks.showMessageBox,
  },
  session: {
    defaultSession: {
      cookies: { get: (...args: unknown[]) => electronMocks.authCookiesGet(...args) },
    },
    fromPartition: vi.fn(() => electronMocks.browserSession),
  },
  shell: {
    openExternal: vi.fn(),
    showItemInFolder: electronMocks.showItemInFolder,
  },
}))

export class FakeWebContents extends EventEmitter {
  private static nextId = 1
  readonly id = FakeWebContents.nextId++
  readonly debugger = {
    on: vi.fn(),
    off: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    isAttached: vi.fn(() => false),
    sendCommand: vi.fn(),
  }
  readonly navigationHistory = {
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    getAllEntries: vi.fn(() => [{ url: 'about:blank', title: '' }]),
    goBack: vi.fn(),
    goForward: vi.fn(),
    getActiveIndex: vi.fn(() => 0),
    getEntryAtIndex: vi.fn(() => ({ url: 'about:blank' })),
    length: vi.fn(() => 1),
    removeEntryAtIndex: vi.fn(() => true),
  }
  private destroyed = false
  private url = 'about:blank'

  close = vi.fn(() => {
    this.destroyed = true
    this.emit('destroyed')
  })
  executeJavaScript = vi.fn()
  focus = vi.fn()
  getTitle = vi.fn(() => '')
  getUserAgent = vi.fn(() => 'Mozilla/5.0 Electron/43.4.1 Chrome/144.0.0.0')
  getURL = vi.fn(() => this.url)
  inspectElement = vi.fn()
  isDestroyed = vi.fn(() => this.destroyed)
  isDevToolsOpened = vi.fn(() => this.devToolsOpened)
  isLoading = vi.fn(() => true)
  isLoadingMainFrame = vi.fn(() => false)
  getBackgroundThrottling = vi.fn(() => false)
  loadURL = vi.fn<(url: string) => Promise<void>>()
  openDevTools = vi.fn(() => {
    this.devToolsOpened = true
  })
  closeDevTools = vi.fn(() => {
    this.devToolsOpened = false
  })
  capturePage = vi.fn()
  reload = vi.fn()
  stop = vi.fn()
  sendInputEvent = vi.fn()
  setWindowOpenHandler = vi.fn()
  setUserAgent = vi.fn((userAgent: string) => {
    this.getUserAgent.mockReturnValue(userAgent)
  })
  setZoomFactor = vi.fn()
  getZoomFactor = vi.fn(() => 1)
  devToolsWebContents: object | null = {}
  private devToolsOpened = false

  commitUrl(url: string): void {
    this.url = url
  }
}

export function emitBeforeInput(
  contents: FakeWebContents,
  input: Partial<{
    type: string
    key: string
    code: string
    isAutoRepeat: boolean
    isComposing: boolean
    alt: boolean
    control: boolean
    meta: boolean
    shift: boolean
  }> = {}
) {
  const event = { preventDefault: vi.fn() }
  contents.emit('before-input-event', event, {
    type: 'keyDown',
    key: 'F12',
    code: 'F12',
    isAutoRepeat: false,
    isComposing: false,
    alt: false,
    control: false,
    meta: false,
    shift: false,
    ...input,
  })
  return event
}

export { electronMocks }
