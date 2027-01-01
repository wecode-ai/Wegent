import { beforeEach, describe, expect, test, vi } from 'vitest'
import { clipboard, type BrowserWindow, type WebContents } from 'electron'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { captureFeedbackScreenshot } from './feedback-screenshot.js'
import { acquireDebuggerSession } from './debugger-session.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'
import type {
  HostCapability,
  HostCapabilityHandler,
  HostCapabilityRouter,
} from './capability-router.js'
import {
  captureWebContentsDataUrl,
  createElectronCapabilityRouter,
  coreGrantedCapabilities,
  e2eSystemPressureOverride,
  enforceIdleSystemLoadLimits,
  systemPressureSnapshot,
  e2eOpenDialogOverride,
  e2eSaveDialogOverride,
  createWorkbenchCapabilityRouter,
  WEWORK_APP_PRINCIPAL,
  WEWORK_WORKBENCH_PRINCIPAL,
  registerAppUpdateCapabilities,
  registerBrowserHistoryCapabilities,
  registerCoreDshPluginCapabilities,
  registerDesktopServiceCapabilities,
  registerPluginDevelopmentCapabilities,
  registerRendererStorageCapabilities,
  showElectronNotification,
  type ElectronDesktopServices,
  type ElectronE2EHost,
} from './electron-capabilities.js'
import { cpuLoadRatioBetween } from './system-cpu.js'
import { HOST_CAPABILITIES } from './capability-router.js'
import type { AppUpdateService } from './app-update-service.js'
import type { FeedbackBundleManager } from './feedback-bundle-manager.js'
import type { RendererStorageStore } from './renderer-storage-store.js'
import { OpenAiCatalogStore } from './openai-catalog-store.js'

const electronMocks = vi.hoisted(() => ({
  appGetPath: vi.fn(() => '/tmp'),
  appGetVersion: vi.fn(() => '0.0.0-test'),
  clipboardAvailableFormats: vi.fn(() => [] as string[]),
  clipboardReadBuffer: vi.fn(() => Buffer.alloc(0)),
  clipboardReadText: vi.fn(() => 'native text'),
  clipboardWriteText: vi.fn(),
  dialogShowMessageBox: vi.fn(),
  dialogShowOpenDialog: vi.fn(),
  dialogShowSaveDialog: vi.fn(),
  powerMonitorGetSystemIdleTime: vi.fn(() => 0),
  notificationOnce: vi.fn<(event: string, listener: () => void) => void>(),
  notificationShow: vi.fn(),
  notificationIsSupported: vi.fn(() => true),
  shellOpenExternal: vi.fn(async () => undefined),
  shellOpenPath: vi.fn(async () => ''),
  shellShowItemInFolder: vi.fn(),
}))

const clipboardImageMocks = vi.hoisted(() => ({
  clipboardImageToPngDataUrl: vi.fn(),
}))

const workspaceOpenersMocks = vi.hoisted(() => ({
  list: vi.fn(async () => []),
  openWorkspace: vi.fn(async () => undefined),
  openFile: vi.fn(async () => undefined),
  saveCustom: vi.fn(async () => undefined),
}))

vi.mock('./clipboard-image-conversion.js', () => clipboardImageMocks)
vi.mock('./local-workspace-openers.js', () => ({
  listLocalWorkspaceOpeners: workspaceOpenersMocks.list,
  openLocalWorkspace: workspaceOpenersMocks.openWorkspace,
  openFileInWorkspaceApp: workspaceOpenersMocks.openFile,
  saveCustomWorkspaceOpener: workspaceOpenersMocks.saveCustom,
}))

vi.mock('electron', () => ({
  protocol: { handle: vi.fn(), unhandle: vi.fn() },
  app: {
    once: vi.fn(),
    getPath: electronMocks.appGetPath,
    getVersion: electronMocks.appGetVersion,
  },
  BrowserWindow: class BrowserWindow {},
  clipboard: {
    availableFormats: electronMocks.clipboardAvailableFormats,
    readBuffer: electronMocks.clipboardReadBuffer,
    readText: electronMocks.clipboardReadText,
    writeText: electronMocks.clipboardWriteText,
  },
  dialog: {
    showMessageBox: electronMocks.dialogShowMessageBox,
    showOpenDialog: electronMocks.dialogShowOpenDialog,
    showSaveDialog: electronMocks.dialogShowSaveDialog,
  },
  Notification: class Notification {
    static isSupported = electronMocks.notificationIsSupported
    constructor(readonly options: { title: string; body: string }) {}
    once = electronMocks.notificationOnce
    show = electronMocks.notificationShow
  },
  powerMonitor: {
    getSystemIdleTime: electronMocks.powerMonitorGetSystemIdleTime,
  },
  shell: {
    openExternal: electronMocks.shellOpenExternal,
    openPath: electronMocks.shellOpenPath,
    showItemInFolder: electronMocks.shellShowItemInFolder,
  },
}))

describe('cpuLoadRatioBetween', () => {
  test('calculates system utilization from cumulative CPU times', () => {
    expect(cpuLoadRatioBetween({ idle: 100, total: 200 }, { idle: 130, total: 300 })).toBeCloseTo(
      0.7
    )
    expect(cpuLoadRatioBetween({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBe(0)
  })
})

describe('E2E system pressure fixture', () => {
  const environment = {
    VITE_WEWORK_E2E: 'true',
    WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:1234',
    WEWORK_E2E_SYSTEM_PRESSURE: 'idle',
  }

  test('requires an explicit pressure fixture and a controlled E2E process', () => {
    expect(e2eSystemPressureOverride(environment)).toEqual({
      cpuLoadRatio: 0.1,
      freeMemoryRatio: 0.5,
      userIdleSeconds: 60,
    })
    for (const key of Object.keys(environment)) {
      expect(e2eSystemPressureOverride({ ...environment, [key]: undefined })).toBeNull()
    }
    expect(e2eSystemPressureOverride({ ...environment, VITE_WEWORK_E2E: 'false' })).toBeNull()
    expect(
      e2eSystemPressureOverride({ ...environment, WEWORK_E2E_SYSTEM_PRESSURE: 'unknown' })
    ).toBeNull()
  })

  test('serves the same fixture to scheduler and diagnostic pressure probes', async () => {
    const original = { ...process.env }
    try {
      Object.assign(process.env, environment)
      expect(await systemPressureSnapshot()).toEqual({
        ...e2eSystemPressureOverride(environment),
        enforceSystemLoadLimits: enforceIdleSystemLoadLimits(),
      })
    } finally {
      for (const key of Object.keys(environment)) {
        if (original[key] === undefined) delete process.env[key]
        else process.env[key] = original[key]
      }
    }
  })
})

test.each([
  [undefined, true],
  ['true', true],
  ['false', false],
  [' FALSE ', false],
  ['unknown', true],
])('system load policy requires explicit opt-out: %s', (value, expected) => {
  expect(enforceIdleSystemLoadLimits({ WEWORK_IDLE_TASKS_CONSIDER_SYSTEM_LOAD: value })).toBe(
    expected
  )
})

describe('Smart App verification capabilities', () => {
  test('grants only the named inspect and verify operations', () => {
    expect(HOST_CAPABILITIES).toContain('smartApps.inspectVerification')
    expect(HOST_CAPABILITIES).toContain('smartApps.verify')
  })

  test('allows an empty parent and purpose when creating a workbench', async () => {
    const createDirectory = vi.fn(async () => ({ id: 'created-app' }))
    const { router } = createIsolatedClipboardRouter(true, undefined, { createDirectory })
    const input = {
      parentPath: '',
      name: 'created-app',
      displayName: 'Created App',
      description: '',
      template: 'web',
    }

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'smartApps.createDirectory', input)
    ).resolves.toEqual({ id: 'created-app' })
    expect(createDirectory).toHaveBeenCalledWith(input)
  })

  test('passes separate model routes to Smart App startup', async () => {
    const start = vi.fn(async () => ({ state: 'running' }))
    const { router } = createIsolatedClipboardRouter(true, undefined, { start })
    const additionalModels = [
      {
        modelKey: 'second-model',
        displayName: 'Second model',
        baseUrl: 'http://127.0.0.1:9000/v1/harness-router/second-token',
      },
    ]

    await router.invoke(WEWORK_APP_PRINCIPAL, 'smartApps.start', {
      installationId: 'app-1',
      modelBaseUrl: 'http://127.0.0.1:9000/v1/harness-router/default-token',
      proxyToken: 'default-token',
      additionalProxyTokens: ['second-token'],
      additionalModels,
    })

    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        additionalModels,
        proxyToken: 'default-token',
        additionalProxyTokens: ['second-token'],
      })
    )
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'smartApps.start', {
        installationId: 'app-1',
        additionalProxyTokens: ['second-token', false],
      })
    ).rejects.toThrow()
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'smartApps.start', {
        installationId: 'app-1',
        additionalModels: [{ modelKey: 'second-model', displayName: 'Second model' }],
      })
    ).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
  })
})

describe('e2eOpenDialogOverride', () => {
  test('returns the selected directory only for a controlled desktop E2E process', () => {
    expect(
      e2eOpenDialogOverride({
        WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:1234',
        WEWORK_E2E_OPEN_DIALOG_PATH: '/workspace/plugin',
      })
    ).toEqual({
      canceled: false,
      filePaths: [resolve('/workspace/plugin')],
    })
  })

  test('does not bypass the native dialog without both E2E signals', () => {
    expect(e2eOpenDialogOverride({ WEWORK_E2E_OPEN_DIALOG_PATH: '/workspace/plugin' })).toBeNull()
    expect(e2eOpenDialogOverride({ WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:1234' })).toBeNull()
  })
})

describe('e2eSaveDialogOverride', () => {
  test('returns the selected path only for a controlled desktop E2E process', () => {
    expect(
      e2eSaveDialogOverride({
        WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:1234',
        WEWORK_E2E_SAVE_DIALOG_PATH: '/workspace/export.zip',
      })
    ).toEqual({
      canceled: false,
      filePath: resolve('/workspace/export.zip'),
    })
  })

  test('does not bypass the native dialog without both E2E signals', () => {
    expect(
      e2eSaveDialogOverride({ WEWORK_E2E_SAVE_DIALOG_PATH: '/workspace/export.zip' })
    ).toBeNull()
    expect(e2eSaveDialogOverride({ WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:1234' })).toBeNull()
  })
})

describe('showElectronNotification', () => {
  beforeEach(() => {
    electronMocks.notificationOnce.mockClear()
    electronMocks.notificationShow.mockClear()
  })

  test('routes a native reply through the durable account-scoped host queue without authorizing a tool', async () => {
    const { router, notificationNavigation } = createIsolatedClipboardRouter()
    const accountKey = 'notification-reply-account'
    await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.show', {
      title: 'Review decision',
      body: 'Keep old behavior?',
      url: 'wework://interactions/device/task/question',
      reply: { interactionId: 'exact-question', accountKey, placeholder: 'Your judgment' },
    })
    const reply = electronMocks.notificationOnce.mock.calls.find(
      ([event]) => event === 'reply'
    )?.[1]
    expect(reply).toBeTypeOf('function')
    reply?.({ reply: 'Keep old behavior' })
    const pending = (await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.pendingReplies', {
      accountKey,
    })) as Array<{ id: string; interactionId: string; text: string }>
    expect(pending).toEqual([
      expect.objectContaining({ interactionId: 'exact-question', text: 'Keep old behavior' }),
    ])
    expect(
      await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.pendingReplies', {
        accountKey: 'another-account',
      })
    ).toEqual([])
    expect(notificationNavigation.openScheme).not.toHaveBeenCalled()
    expect(notificationNavigation.openRuntimeTask).not.toHaveBeenCalled()
    await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.acknowledgeReply', {
      id: pending[0].id,
      accountKey,
    })
    expect(
      await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.pendingReplies', { accountKey })
    ).toEqual([])
  })

  test('carries the URL through the actual notification capability and click callback', async () => {
    const { router, notificationNavigation } = createIsolatedClipboardRouter()
    const url = 'wework://boards/12/issues/ISSUE-1'

    await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.show', {
      title: 'Assigned',
      body: 'Open the project task.',
      url,
    })
    expect(notificationNavigation.openScheme).not.toHaveBeenCalled()
    expect(electronMocks.notificationShow).toHaveBeenCalledOnce()

    const click = electronMocks.notificationOnce.mock.calls[0][1]
    click()

    expect(notificationNavigation.openScheme).toHaveBeenCalledExactlyOnceWith(url)
    expect(notificationNavigation.openRuntimeTask).not.toHaveBeenCalled()
  })

  test('publishes an asynchronous native delivery failure to the renderer', async () => {
    const { router, notificationNavigation } = createIsolatedClipboardRouter()
    await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.show', {
      title: 'Assigned',
      body: 'Open the project task.',
    })

    const failed = electronMocks.notificationOnce.mock.calls.find(
      ([event]) => event === 'failed'
    )?.[1]
    failed?.({}, new Error('permission denied'))

    expect(notificationNavigation.events.publish).toHaveBeenCalledWith('notification-lifecycle', {
      status: 'failed',
    })
  })

  test('reports native notification support without showing a notification', async () => {
    const { router } = createIsolatedClipboardRouter()
    electronMocks.notificationIsSupported.mockReturnValueOnce(false)
    await expect(router.invoke(WEWORK_APP_PRINCIPAL, 'notification.isSupported', {})).resolves.toBe(
      false
    )
    await expect(router.invoke(WEWORK_APP_PRINCIPAL, 'notification.isSupported', {})).resolves.toBe(
      true
    )
    expect(electronMocks.notificationShow).not.toHaveBeenCalled()
  })

  test('opens only the fixed platform notification settings destination', async () => {
    const { router } = createIsolatedClipboardRouter()
    electronMocks.shellOpenExternal.mockClear()
    const result = await router.invoke(WEWORK_APP_PRINCIPAL, 'notification.openSettings', {
      url: 'https://untrusted.invalid',
    })
    const expected =
      process.platform === 'darwin'
        ? 'x-apple.systempreferences:com.apple.preference.notifications'
        : process.platform === 'win32'
          ? 'ms-settings:notifications'
          : null
    expect(result).toEqual({ supported: Boolean(expected) })
    if (expected) expect(electronMocks.shellOpenExternal).toHaveBeenCalledExactlyOnceWith(expected)
    else expect(electronMocks.shellOpenExternal).not.toHaveBeenCalled()
  })

  test('uses the production click action for desktop regression activation', async () => {
    const { router, notificationNavigation } = createIsolatedClipboardRouter()
    const url = 'wework://tasks/device-1/task-1'

    await router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.activateNotification', { url })

    expect(notificationNavigation.openScheme).toHaveBeenCalledExactlyOnceWith(url)
    expect(notificationNavigation.openRuntimeTask).not.toHaveBeenCalled()
  })

  test('rejects external notification destinations before displaying them', () => {
    const createNotification = vi.fn()
    expect(() =>
      showElectronNotification(
        { title: 'Ready', body: 'Open.', url: 'https://example.com' },
        { openScheme: vi.fn(), openRuntimeTask: vi.fn() },
        createNotification
      )
    ).toThrow('Notification links must use wework://')
    expect(createNotification).not.toHaveBeenCalled()
  })

  test('opens the targeted runtime task when the notification is clicked', () => {
    const openRuntimeTask = vi.fn()
    const listeners = new Map<string, () => void>()
    const notification = {
      once: vi.fn((event: string, listener: () => void) => {
        listeners.set(event, listener)
      }),
      show: vi.fn(),
    }

    showElectronNotification(
      {
        title: 'Task completed',
        body: 'The reply is ready.',
        taskAddressId: 'device-1:task-1',
      },
      { openRuntimeTask, openScheme: vi.fn() },
      () => notification
    )
    listeners.get('click')?.()

    expect(notification.show).toHaveBeenCalledOnce()
    expect(openRuntimeTask).toHaveBeenCalledWith('device-1:task-1')
  })

  test('does not add click navigation without a task target', () => {
    const notification = {
      once: vi.fn(),
      show: vi.fn(),
    }

    showElectronNotification(
      {
        title: 'Assigned',
        body: 'A project task was assigned.',
      },
      { openRuntimeTask: vi.fn(), openScheme: vi.fn() },
      () => notification
    )

    expect(notification.once).toHaveBeenCalledWith('close', expect.any(Function))
    expect(notification.show).toHaveBeenCalledOnce()
  })

  test.each([
    'wework://tasks/device-1/task-1',
    'wework://boards/12/issues/gitlab%3A12%2Fissue%233',
    'wework://boards/local/local-project-1/issues/OFF-1',
  ])('queues the same destination as an in-app notification on click: %s', url => {
    const navigation = { openRuntimeTask: vi.fn(), openScheme: vi.fn() }
    const listeners = new Map<string, () => void>()
    const notification = {
      once: vi.fn((event: string, listener: () => void) => {
        listeners.set(event, listener)
      }),
      show: vi.fn(),
    }
    showElectronNotification(
      { title: 'Ready', body: 'Open the result.', url },
      navigation,
      () => notification
    )

    expect(navigation.openScheme).not.toHaveBeenCalled()
    expect(notification.once).toHaveBeenCalledWith('click', expect.any(Function))
    listeners.get('click')!()

    expect(navigation.openScheme).toHaveBeenCalledExactlyOnceWith(url)
    expect(navigation.openRuntimeTask).not.toHaveBeenCalled()
  })
})

function createWebContents(input: {
  captureDataUrl?: string
  captureEmpty?: boolean
  captureError?: Error
  capturePending?: boolean
  debuggerData?: string
  debuggerError?: Error
  debuggerPending?: boolean
}) {
  let debuggerAttached = false
  const debuggerEvents = new EventEmitter()
  const debuggerSession = {
    attach: vi.fn(() => {
      debuggerAttached = true
    }),
    detach: vi.fn(() => {
      debuggerAttached = false
      debuggerEvents.emit('detach', {}, 'target closed')
    }),
    isAttached: vi.fn(() => debuggerAttached),
    sendCommand: vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>(
      async () => {
        if (input.debuggerPending) return new Promise<never>(() => undefined)
        if (input.debuggerError) throw input.debuggerError
        return { data: input.debuggerData }
      }
    ),
    on: debuggerEvents.on.bind(debuggerEvents),
    off: debuggerEvents.off.bind(debuggerEvents),
  }
  const capturePage = vi.fn(async () => {
    if (input.capturePending) return new Promise<never>(() => undefined)
    if (input.captureError) throw input.captureError
    return {
      isEmpty: () => input.captureEmpty ?? false,
      toDataURL: () => input.captureDataUrl ?? '',
    }
  })
  const contents = {
    capturePage,
    debugger: debuggerSession,
    isDestroyed: () => false,
  } as unknown as WebContents
  return { capturePage, contents, debuggerSession }
}

test('drag activation requires context permission before consuming pending drops', async () => {
  let title: string | null = 'Previous'
  const pending = [{ action: 'stash' as const, text: 'draft', paths: [] }]
  const { router } = createIsolatedClipboardRouter(true, {
    setSystemDragContext: context => {
      title = context.conversationTitle
    },
    takePendingSystemDrops: () => pending.splice(0),
  })
  const activation = { windowLabel: 'main', conversationTitle: null, requestedAt: 1 }
  router.grant('reader', ['systemDrag.takePending'])
  await expect(router.invoke('reader', 'systemDrag.takePending', activation)).rejects.toMatchObject(
    {
      code: 'capability_denied',
    }
  )
  expect(title).toBe('Previous')
  await expect(
    router.invoke(WEWORK_APP_PRINCIPAL, 'systemDrag.takePending', activation)
  ).resolves.toEqual([{ action: 'stash', text: 'draft', paths: [] }])
  expect(title).toBeNull()
})

test('drag recovery publishes a missing title without overwriting a newer window', async () => {
  let title: string | null = null
  const { router } = createIsolatedClipboardRouter(true, {
    setSystemDragContext: context => {
      title = context.conversationTitle
    },
    takePendingSystemDrops: () => [],
  })
  const recover = () =>
    router.invoke(WEWORK_APP_PRINCIPAL, 'systemDrag.takePending', {
      windowLabel: 'main',
      conversationTitle: 'A',
      requestedAt: 2,
      recovery: true,
    })
  await router.invoke(WEWORK_APP_PRINCIPAL, 'systemDrag.setContext', {
    conversationTitle: 'Old',
    requestedAt: 1,
  })
  await recover()
  expect(title).toBe('A')
  await router.invoke(WEWORK_APP_PRINCIPAL, 'systemDrag.setContext', {
    conversationTitle: 'B',
    requestedAt: 2,
  })
  await recover()
  expect(title).toBe('B')
  await router.invoke(WEWORK_APP_PRINCIPAL, 'systemDrag.setContext', {
    conversationTitle: null,
    requestedAt: 3,
  })
  await recover()
  expect(title).toBeNull()
})

test('desktop.events baseline reads the latest sequence without marking events read', async () => {
  const events = {
    publish: vi.fn(),
    read: vi.fn(),
    wait: vi.fn(),
    latestSequence: vi.fn(() => 17),
  }
  const router = createElectronCapabilityRouter(
    () => ({ isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true) }) as never,
    () => ({
      crashCount: 0,
      generation: 1,
      reason: null,
      state: 'ready',
      updatedAt: '2026-09-12T00:00:00.000Z',
    }),
    () => null,
    { read: vi.fn().mockResolvedValue({}) } as never,
    {} as never,
    {} as never,
    {} as never,
    {
      executorHome: '/tmp/wework-events-test/executor',
      cleanupStaleTemporaryImages: vi.fn(),
      coreDshPlugins: () => null,
      events,
      feedback: {} as never,
      openRuntimeTask: vi.fn(),
      openScheme: vi.fn(),
      pendingSchemes: { read: vi.fn(() => []), acknowledge: vi.fn() },
      quitApplication: vi.fn(),
      relaunchApplication: vi.fn(),
      secureStorage: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      updateApplicationMenuCapabilities: vi.fn(),
    } as never
  )
  await expect(
    router.invoke(WEWORK_APP_PRINCIPAL, 'desktop.events', { baseline: true })
  ).resolves.toEqual({ events: [], latestSequence: 17, historyLost: false })
  expect(events.latestSequence).toHaveBeenCalledOnce()
  expect(events.read).not.toHaveBeenCalled()
  expect(events.wait).not.toHaveBeenCalled()
})

function createIsolatedClipboardRouter(
  focused = true,
  popoutHost?: Partial<ElectronE2EHost>,
  smartApps?: {
    createDirectory?: (input: Record<string, string>) => Promise<unknown>
    start?: (input: Record<string, unknown>) => Promise<unknown>
  },
  services?: Partial<ElectronDesktopServices>,
  storedPreferences: Record<string, unknown> = { workbenchMode: 'developer' },
  browser?: Partial<
    Pick<EmbeddedBrowserManager, 'setActiveTab' | 'closeMany' | 'setViewportObserver'>
  >
) {
  const notificationNavigation = {
    events: {
      publish: vi.fn(),
      read: vi.fn(() => ({ events: [], latestSequence: 0, historyLost: false })),
      latestSequence: vi.fn(() => 0),
    },
    openRuntimeTask: vi.fn(),
    openScheme: vi.fn(),
  }
  const targetWindow = {
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => focused),
  }
  const router = createElectronCapabilityRouter(
    () => targetWindow as never,
    () => ({
      crashCount: 0,
      generation: 1,
      reason: null,
      state: 'ready',
      updatedAt: '2026-09-12T00:00:00.000Z',
    }),
    () => (smartApps ?? null) as never,
    { read: vi.fn().mockResolvedValue(storedPreferences) } as never,
    {} as never,
    (browser ?? {}) as EmbeddedBrowserManager,
    {} as never,
    {
      executorHome: '/tmp/wework-clipboard-test/executor',
      cleanupStaleTemporaryImages: vi.fn(),
      coreDshPlugins: () => null,
      events: notificationNavigation.events,
      feedback: {} as never,
      ...notificationNavigation,
      pendingSchemes: {
        acknowledge: vi.fn(),
        read: vi.fn(() => ({ items: [] })),
      },
      pluginDevelopment: () => null,
      secureStorage: {
        delete: vi.fn(),
        get: vi.fn(),
        set: vi.fn(),
      },
      ...services,
    } as never,
    popoutHost as never
  )
  return { router, targetWindow, notificationNavigation }
}

test('rejects a caller-selected path when locating the app for macOS permissions', async () => {
  const { router } = createIsolatedClipboardRouter()
  for (const method of ['computerUse.revealPermissionApp', 'computerUse.copyPermissionAppPath'])
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, method, {
        path: '/Applications/Other.app',
      })
    ).rejects.toMatchObject({ code: 'invalid_params' })
})

test('limits desktop task input to the core app and exact input methods', async () => {
  const submitTaskInput = vi.fn(async () => ({ accepted: true }))
  const { router } = createIsolatedClipboardRouter(true, undefined, undefined, { submitTaskInput })
  const params = { taskId: 'code-task', executionRequest: { runtime_project_key: 'repo' } }
  const invoke = (method: string, principal = WEWORK_APP_PRINCIPAL) =>
    router.invoke(principal, 'runtime.submitTaskInput', { method, params })
  for (const method of [
    'runtime.tasks.create',
    'runtime.tasks.send',
    'runtime.tasks.rollback',
    'runtime.tasks.interrupt_and_send',
  ]) {
    await expect(invoke(method)).resolves.toEqual({ accepted: true })
    expect(submitTaskInput).toHaveBeenLastCalledWith(method, params)
  }
  for (const method of [
    'runtime.tasks.sync_account_scope',
    'runtime.tasks.send_personal_scoped',
    'runtime.tasks.send ',
    'runtime.tasks.list',
    'device.execute_command',
  ]) {
    await expect(invoke(method)).rejects.toMatchObject({ code: 'capability_denied' })
  }
  await expect(invoke('runtime.tasks.create', WEWORK_WORKBENCH_PRINCIPAL)).rejects.toMatchObject({
    code: 'capability_denied',
  })
  expect(submitTaskInput).toHaveBeenCalledTimes(4)
})

test('allows a foreground workspace with no selected browser tab and rejects malformed labels', async () => {
  const setActiveTab = vi.fn()
  const { router } = createIsolatedClipboardRouter(
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    { setActiveTab }
  )
  const params = { baseLabel: 'task-2', activeTabLabel: null, foreground: true }
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.setActiveTab', params)
  expect(setActiveTab).toHaveBeenCalledWith('task-2', null, true)
  await expect(
    router.invoke(WEWORK_APP_PRINCIPAL, 'browser.setActiveTab', { ...params, activeTabLabel: 42 })
  ).rejects.toThrow(/activeTabLabel/)
})

test('validates browser batches before closing guests or detaching observers', async () => {
  const closeMany = vi.fn()
  const setViewportObserver = vi.fn()
  const { router } = createIsolatedClipboardRouter(
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    { closeMany, setViewportObserver }
  )
  const tab = { label: 'task-1', nativeLabel: 'guest-1' }
  const invoke = (targets: unknown[]) =>
    router.invoke(WEWORK_APP_PRINCIPAL, 'browser.closeMany', { targets })
  for (const invalid of [
    { label: 'task-2' },
    { ...tab, label: ' task-1' },
    { ...tab, nativeLabel: '' },
  ]) {
    await expect(invoke([tab, invalid])).rejects.toMatchObject({ code: 'invalid_params' })
  }
  expect(closeMany).not.toHaveBeenCalled()
  const targets = [tab, { label: 'task-2', nativeLabel: 'guest-2' }]
  await invoke(targets)
  expect(closeMany).toHaveBeenCalledExactlyOnceWith(targets)
  const detach = (items: unknown[]) =>
    router.invoke(WEWORK_APP_PRINCIPAL, 'browser.setViewportObservers', {
      targets: items,
      windowLabel: 'main',
      observed: false,
    })
  const first = { label: 'task-1', observerId: 'active' }
  await expect(
    detach([first, { label: 'x'.repeat(161), observerId: 'invalid' }])
  ).rejects.toMatchObject({ code: 'invalid_params' })
  expect(setViewportObserver).not.toHaveBeenCalled()
  await detach([first, { label: 'task-1', observerId: 'previous' }])
  expect(setViewportObserver.mock.calls).toEqual([
    ['task-1', 'active', 'main', false],
    ['task-1', 'previous', 'main', false],
  ])
})

test('forwards browser open source through open, navigate, and reload capabilities', async () => {
  const browser = {
    open: vi.fn(async () => ({})),
    navigate: vi.fn(async () => undefined),
    reload: vi.fn(),
  }
  const { router } = createIsolatedClipboardRouter(
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    browser as never
  )
  const bounds = { x: 0, y: 0, width: 800, height: 600 }
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.open', {
    label: 'agent-tab',
    url: 'https://example.test/',
    bounds,
    visible: true,
    navigateExisting: true,
    source: 'agent',
  })
  expect(browser.open).toHaveBeenCalledWith(
    expect.objectContaining({ label: 'agent-tab', source: 'agent' })
  )
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.open', {
    label: 'popup-tab',
    url: 'https://example.test/popup',
    bounds,
    visible: true,
    navigateExisting: true,
    source: 'popup',
    agentAttributed: true,
  })
  expect(browser.open).toHaveBeenLastCalledWith(
    expect.objectContaining({ label: 'popup-tab', source: 'popup', agentAttributed: true })
  )
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.navigate', {
    label: 'agent-tab',
    url: 'https://example.test/',
    source: 'agent',
  })
  expect(browser.navigate).toHaveBeenCalledWith('agent-tab', 'https://example.test/', {
    actor: 'agent',
  })
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.navigate', {
    label: 'popup-tab',
    url: 'https://example.test/popup',
    agentAttributed: true,
  })
  expect(browser.navigate).toHaveBeenLastCalledWith('popup-tab', 'https://example.test/popup', {
    actor: 'agent',
  })
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.reload', {
    label: 'agent-tab',
    source: 'agent',
  })
  expect(browser.reload).toHaveBeenCalledWith('agent-tab', false, 'agent')
  await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.reload', {
    label: 'popup-tab',
    agentAttributed: true,
  })
  expect(browser.reload).toHaveBeenLastCalledWith('popup-tab', false, 'agent')
  await expect(
    router.invoke(WEWORK_APP_PRINCIPAL, 'browser.open', {
      label: 'agent-tab',
      url: 'https://example.test/',
      bounds,
      source: 'unexpected',
    })
  ).rejects.toThrow()
})

describe('external browser capability', () => {
  test('routes explicit browser opens through the host and keeps unsafe protocols rejected', async () => {
    const { router } = createIsolatedClipboardRouter()
    await router.invoke(WEWORK_APP_PRINCIPAL, 'browser.openExternal', {
      url: 'https://example.com/',
    })
    expect(electronMocks.shellOpenExternal).toHaveBeenCalledWith('https://example.com/')
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'browser.openExternal', { url: 'javascript:alert(1)' })
    ).rejects.toThrow()
  })
})

describe('workspace opener capability', () => {
  test('passes explicit Windows shortcut refreshes to the host catalog', async () => {
    const { router } = createIsolatedClipboardRouter()
    const invoke = router.invoke.bind(router, WEWORK_APP_PRINCIPAL)

    await invoke('workspace.listOpeners', {})
    expect(workspaceOpenersMocks.list).toHaveBeenLastCalledWith('/tmp', expect.any(Function), {
      refreshWindowsShortcuts: false,
    })

    await invoke('workspace.listOpeners', { refreshWindowsShortcuts: true })
    expect(workspaceOpenersMocks.list).toHaveBeenLastCalledWith('/tmp', expect.any(Function), {
      refreshWindowsShortcuts: true,
    })
  })
})

describe('Process explorer capabilities', () => {
  test('stays read-only', () => {
    expect(HOST_CAPABILITIES).not.toContain('diagnostics.endProcess')
  })
})

describe('OpenAI catalog capabilities', () => {
  test('serializes access to the dedicated file and restricts it to the core app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-host-catalog-'))
    const openAiCatalog = new OpenAiCatalogStore(root)
    const { router } = createIsolatedClipboardRouter(true, undefined, undefined, { openAiCatalog })
    const invoke = router.invoke.bind(router, WEWORK_APP_PRINCIPAL)
    const path = join(root, 'plugin-cache', 'openai-official-catalog.json')
    const snapshot = JSON.stringify({ version: 1, fetchedAt: 100, items: [] })
    try {
      await expect(
        router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'pluginCatalog.readOpenAi', {})
      ).rejects.toMatchObject({ code: 'capability_denied' })
      await expect(invoke('pluginCatalog.readOpenAi', {})).resolves.toBeNull()

      await mkdir(path, { recursive: true })
      await expect(invoke('pluginCatalog.writeOpenAi', { snapshot })).rejects.toThrow()
      await rm(path, { recursive: true })

      await invoke('pluginCatalog.writeOpenAi', { snapshot })
      expect(await readFile(path, 'utf8')).toBe(snapshot)
      await expect(readFile(join(root, 'renderer-local-storage.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      const pendingClear = invoke('pluginCatalog.clearOpenAi', {})
      await expect(invoke('pluginCatalog.readOpenAi', {})).resolves.toBeNull()
      await pendingClear
    } finally {
      await openAiCatalog.flush()
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('inline visualization window targeting', () => {
  test.each([undefined, 'workspace-visualization'])(
    'inspects the frame in the requested window: %s',
    async windowLabel => {
      const original = {
        VITE_WEWORK_E2E: process.env.VITE_WEWORK_E2E,
        WEWORK_E2E_CONTROL_URL: process.env.WEWORK_E2E_CONTROL_URL,
      }
      try {
        process.env.VITE_WEWORK_E2E = 'true'
        process.env.WEWORK_E2E_CONTROL_URL = 'http://127.0.0.1:1234'
        const url = 'blob:http://127.0.0.1/visualization'
        const frame = { url, executeJavaScript: vi.fn(async () => '249.32') }
        const captureTarget = vi.fn(
          () =>
            ({
              isDestroyed: () => false,
              mainFrame: { executeJavaScript: vi.fn(async () => true), frames: [frame] },
            }) as unknown as WebContents
        )
        const { router } = createIsolatedClipboardRouter(true, { captureTarget })

        await expect(
          router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.inlineVisualizationFrame', {
            url,
            action: 'text',
            selector: '#interest',
            ...(windowLabel ? { windowLabel } : {}),
          })
        ).resolves.toBe('249.32')
        expect(captureTarget).toHaveBeenCalledExactlyOnceWith(windowLabel ?? 'main')
        expect(frame.executeJavaScript).toHaveBeenCalledOnce()
      } finally {
        for (const [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  )
})

describe('renderer heap debugger ownership', () => {
  test('releases its heap lease without detaching another active consumer', async () => {
    const { contents, debuggerSession } = createWebContents({})
    const other = acquireDebuggerSession(contents)
    const heap = { usedSize: 123, totalSize: 456 }
    debuggerSession.sendCommand.mockResolvedValue(heap)
    const { router } = createIsolatedClipboardRouter(true, { captureTarget: () => contents })

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.getRendererHeapUsage', {})
    ).resolves.toEqual(heap)
    expect(debuggerSession.sendCommand.mock.calls).toEqual([
      ['HeapProfiler.collectGarbage'],
      ['Runtime.getHeapUsage'],
    ])
    expect(debuggerSession.detach).not.toHaveBeenCalled()
    expect(other.isActive()).toBe(true)
    other.release()
    expect(debuggerSession.detach).toHaveBeenCalledOnce()
  })

  test('releases a failed heap command without terminating another consumer', async () => {
    const { contents, debuggerSession } = createWebContents({})
    const other = acquireDebuggerSession(contents)
    debuggerSession.sendCommand.mockRejectedValueOnce(new Error('heap failed'))
    const { router } = createIsolatedClipboardRouter(true, { captureTarget: () => contents })

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.getRendererHeapUsage', {})
    ).rejects.toThrow('heap failed')
    expect(debuggerSession.sendCommand).toHaveBeenCalledOnce()
    expect(debuggerSession.detach).not.toHaveBeenCalled()
    other.release()
    expect(debuggerSession.detach).toHaveBeenCalledOnce()
  })
})

describe('startup renderer capabilities', () => {
  test('preserves the failed task-list source in the startup handoff', async () => {
    const rendererStartupReady = vi.fn()
    const { router } = createIsolatedClipboardRouter(true, { rendererStartupReady })
    for (const source of ['task-list', 'task-list-error', 'unrecognized']) {
      await router.invoke(WEWORK_APP_PRINCIPAL, 'renderer.startupReady', { source })
    }
    expect(rendererStartupReady.mock.calls).toEqual([['task-list'], ['task-list-error'], ['other']])
  })
  test('forwards the real renderer failure and supplies a message for legacy callers', async () => {
    const rendererStartupFailed = vi.fn()
    const { router } = createIsolatedClipboardRouter(true, { rendererStartupFailed })
    const failure = {
      message: 'Could not read the task database',
      stack: 'Error: Could not read the task database\n    at loadTasks',
      source: 'task_list',
    }
    await router.invoke(WEWORK_APP_PRINCIPAL, 'renderer.startupFailed', failure)
    expect(rendererStartupFailed).toHaveBeenLastCalledWith(failure)
    await router.invoke(WEWORK_APP_PRINCIPAL, 'renderer.startupFailed', {})
    expect(rendererStartupFailed).toHaveBeenLastCalledWith({
      message: 'Desktop frontend failed to initialize',
      source: 'renderer_initialize',
    })
  })

  test('restricts startup test actions to desktop E2E and visible diagnostics controls', async () => {
    const startupSplashClick = vi.fn(async () => undefined)
    const { router } = createIsolatedClipboardRouter(true, { startupSplashClick })
    const original = process.env.VITE_WEWORK_E2E
    try {
      process.env.VITE_WEWORK_E2E = 'false'
      await expect(
        router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.clickStartupSplash', {
          testId: 'startup-timeout-copy-button',
        })
      ).rejects.toThrow('disabled')
      process.env.VITE_WEWORK_E2E = 'true'
      await expect(
        router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.clickStartupSplash', { testId: 'startup-retry' })
      ).rejects.toThrow('Unsupported startup splash action')
      await router.invoke(WEWORK_APP_PRINCIPAL, 'e2e.clickStartupSplash', {
        testId: 'startup-timeout-copy-button',
      })
      expect(startupSplashClick).toHaveBeenCalledOnce()
      expect(startupSplashClick).toHaveBeenCalledWith('startup-timeout-copy-button')
    } finally {
      if (original === undefined) delete process.env.VITE_WEWORK_E2E
      else process.env.VITE_WEWORK_E2E = original
    }
  })
})

describe('Core DSH runtime capabilities', () => {
  test('passes the consent revision to the atomic preference owner and rejects invalid revisions', async () => {
    const updatePreferences = vi
      .fn()
      .mockResolvedValue({ telemetryEnabled: true, telemetryConsentRevision: 8 })
    const { router } = createIsolatedClipboardRouter(true, undefined, undefined, {
      updatePreferences,
    })
    const patch = { telemetryEnabled: true, telemetryConsentAsked: true }
    await router.invoke(WEWORK_APP_PRINCIPAL, 'preferences.update', {
      patch,
      expectedTelemetryConsentRevision: 7,
    })
    expect(updatePreferences).toHaveBeenCalledExactlyOnceWith(patch, 7)
    for (const expectedTelemetryConsentRevision of [-1, 1.5, '7']) {
      await expect(
        router.invoke(WEWORK_APP_PRINCIPAL, 'preferences.update', {
          patch,
          expectedTelemetryConsentRevision,
        })
      ).rejects.toThrow()
    }
    expect(updatePreferences).toHaveBeenCalledTimes(1)
  })
  test('commits a mode before scheduling its restart outside the renderer lifetime', async () => {
    const stored = { workbenchMode: 'developer' }
    const updatePreferences = vi.fn(async patch => Object.assign(stored, patch))
    const scheduleCoreDshRestart = vi.fn()
    const completions: Array<() => void | Promise<void>> = []
    const { router } = createIsolatedClipboardRouter(
      true,
      { scheduleCoreDshRestart },
      undefined,
      { updatePreferences },
      stored
    )

    await expect(
      router.invoke(
        WEWORK_APP_PRINCIPAL,
        'runtime.changeWorkbenchMode',
        { mode: 'focus' },
        { onResponseSent: completion => completions.push(completion) }
      )
    ).resolves.toEqual({ workbenchMode: 'focus' })

    expect(stored.workbenchMode).toBe('focus')
    expect(scheduleCoreDshRestart).not.toHaveBeenCalled()
    expect(completions).toHaveLength(1)
    await completions[0]()
    expect(scheduleCoreDshRestart).toHaveBeenCalledOnce()
    expect(updatePreferences).toHaveBeenCalledExactlyOnceWith({ workbenchMode: 'focus' }, undefined)
    expect(stored.workbenchMode).toBe('focus')
  })

  test('does not restart an unchanged persisted mode', async () => {
    const scheduleCoreDshRestart = vi.fn()
    const updatePreferences = vi.fn().mockResolvedValue({ workbenchMode: 'developer' })
    const { router } = createIsolatedClipboardRouter(true, { scheduleCoreDshRestart }, undefined, {
      updatePreferences,
    })

    await router.invoke(WEWORK_APP_PRINCIPAL, 'runtime.changeWorkbenchMode', { mode: 'developer' })

    expect(scheduleCoreDshRestart).not.toHaveBeenCalled()
  })

  test('does not schedule a mode restart when persistence fails', async () => {
    const completions = vi.fn()
    const updatePreferences = vi.fn().mockRejectedValue(new Error('disk unavailable'))
    const { router } = createIsolatedClipboardRouter(true, undefined, undefined, {
      updatePreferences,
    })

    await expect(
      router.invoke(
        WEWORK_APP_PRINCIPAL,
        'runtime.changeWorkbenchMode',
        { mode: 'focus' },
        { onResponseSent: completions }
      )
    ).rejects.toThrow('disk unavailable')

    expect(completions).not.toHaveBeenCalled()
  })

  test('rejects unsupported modes before writing preferences', async () => {
    const updatePreferences = vi.fn()
    const { router } = createIsolatedClipboardRouter(true, undefined, undefined, {
      updatePreferences,
    })

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'runtime.changeWorkbenchMode', { mode: 'unknown' })
    ).rejects.toThrow()

    expect(updatePreferences).not.toHaveBeenCalled()
  })

  test('publishes persisted preferences to every subscribed window', async () => {
    const updated = { fixedWorkspaceTabs: [{ id: 'task-1', kind: 'task' }] }
    const publish = vi.fn()
    const updatePreferences = vi.fn().mockResolvedValue(updated)
    const { router } = createIsolatedClipboardRouter(true, undefined, undefined, {
      updatePreferences,
      events: { publish } as never,
    })
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'preferences.update', { patch: updated })
    ).resolves.toEqual(updated)
    expect(publish).toHaveBeenCalledWith('preferences.changed', updated)
  })
  test('schedules a restart only after the host response is sent', async () => {
    const scheduleCoreDshRestart = vi.fn()
    const completions: Array<() => void | Promise<void>> = []
    const { router } = createIsolatedClipboardRouter(true, {
      openPopoutTaskInMain: vi.fn(),
      scheduleCoreDshRestart,
      setPopoutMode: vi.fn(),
    })

    await expect(
      router.invoke(
        WEWORK_APP_PRINCIPAL,
        'runtime.restartCoreDsh',
        {},
        {
          onResponseSent: completion => completions.push(completion),
        }
      )
    ).resolves.toEqual({ scheduled: true })

    expect(scheduleCoreDshRestart).not.toHaveBeenCalled()
    expect(completions).toHaveLength(1)
    await completions[0]()
    expect(scheduleCoreDshRestart).toHaveBeenCalledOnce()
  })
})

describe('Popout Window sizing capabilities', () => {
  test('reveals the main workbench through the host', async () => {
    const showMain = vi.fn().mockResolvedValue(undefined)
    const { router } = createIsolatedClipboardRouter(true, { showMain })
    await router.invoke(WEWORK_APP_PRINCIPAL, 'window.showMain', {})
    expect(showMain).toHaveBeenCalledOnce()
  })

  test('closes the explicitly named workspace window', async () => {
    const closeWorkspace = vi.fn()
    const { router } = createIsolatedClipboardRouter(true, { closeWorkspace })
    await router.invoke(WEWORK_APP_PRINCIPAL, 'window.closeWorkspace', { label: 'workspace-task' })
    expect(closeWorkspace).toHaveBeenCalledWith('workspace-task')
  })

  describe('titlebar commands from a separate window', () => {
    const createNativeWindow = (maximized = false) => ({
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isMaximized: () => maximized,
      isFullScreen: () => false,
      isFocused: () => true,
      getBounds: vi.fn(),
      getNormalBounds: vi.fn(),
      minimize: vi.fn(),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
      close: vi.fn(),
    })

    test('act only on the window that sent them', async () => {
      const first = createNativeWindow()
      const second = createNativeWindow(true)
      const windows: Record<string, unknown> = { 'workspace-a': first, 'workspace-b': second }
      const { router } = createIsolatedClipboardRouter(true, {
        dockVisible: () => true,
        labeledWindow: label => (windows[label] ?? null) as never,
      })
      const invoke = (capability: string, windowLabel: string) =>
        router.invoke(WEWORK_APP_PRINCIPAL, capability, { windowLabel })

      await invoke('window.minimize', 'workspace-a')
      await invoke('window.toggleMaximize', 'workspace-a')
      await invoke('window.toggleMaximize', 'workspace-b')
      await invoke('window.close', 'workspace-b')

      expect(first.minimize).toHaveBeenCalledOnce()
      expect(first.maximize).toHaveBeenCalledOnce()
      expect(first.close).not.toHaveBeenCalled()
      expect(second.unmaximize).toHaveBeenCalledOnce()
      expect(second.close).toHaveBeenCalledOnce()
      expect(second.minimize).not.toHaveBeenCalled()
      await expect(invoke('window.getState', 'workspace-a')).resolves.toMatchObject({
        maximized: false,
      })
      await expect(invoke('window.getState', 'workspace-b')).resolves.toMatchObject({
        maximized: true,
      })
    })

    test('fail for a closed window instead of falling back to the main window', async () => {
      const { router } = createIsolatedClipboardRouter(true, { labeledWindow: () => null })
      await expect(
        router.invoke(WEWORK_APP_PRINCIPAL, 'window.close', { windowLabel: 'workspace-closed' })
      ).rejects.toMatchObject({ code: 'window_unavailable' })
    })
  })

  test('forwards validated conversation and menu states to the native window', async () => {
    const popoutHost = {
      openPopoutTaskInMain: vi.fn(),
      setPopoutMode: vi.fn(),
    }
    const { router } = createIsolatedClipboardRouter(true, popoutHost)

    await router.invoke(WEWORK_APP_PRINCIPAL, 'window.setPopoutMode', { mode: 'menu' })
    await router.invoke(WEWORK_APP_PRINCIPAL, 'window.openPopoutTaskInMain', {
      taskAddressId: 'local-device:task-1',
    })

    expect(popoutHost.openPopoutTaskInMain).toHaveBeenCalledWith('local-device:task-1')
    expect(popoutHost.setPopoutMode).toHaveBeenCalledWith('menu')
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'window.setPopoutMode', { mode: 'invalid' })
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe('captureWebContentsDataUrl', () => {
  test('uses Electron native capturePage for the visible composed surface', async () => {
    const { capturePage, contents, debuggerSession } = createWebContents({
      captureDataUrl: 'data:image/png;base64,native-capture',
    })
    const rect = { x: 10, y: 20, width: 30, height: 40 }

    await expect(captureWebContentsDataUrl(contents, { rect })).resolves.toBe(
      'data:image/png;base64,native-capture'
    )
    expect(capturePage).toHaveBeenCalledWith(rect)
    expect(debuggerSession.attach).not.toHaveBeenCalled()
    expect(debuggerSession.sendCommand).not.toHaveBeenCalled()
  })

  test('can prefer debugger view capture without blocking on Electron capturePage', async () => {
    const { capturePage, contents, debuggerSession } = createWebContents({
      captureDataUrl: 'data:image/png;base64,native-capture',
      debuggerData: 'debugger-capture',
    })

    await expect(captureWebContentsDataUrl(contents, { preferDebugger: true })).resolves.toBe(
      'data:image/png;base64,debugger-capture'
    )
    expect(debuggerSession.attach).toHaveBeenCalledOnce()
    expect(debuggerSession.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', {
      captureBeyondViewport: false,
      format: 'png',
      fromSurface: false,
    })
    expect(debuggerSession.detach).toHaveBeenCalledOnce()
    expect(capturePage).not.toHaveBeenCalled()
  })

  test('can prefer debugger surface capture for composed owner content', async () => {
    const { capturePage, contents, debuggerSession } = createWebContents({
      captureDataUrl: 'data:image/png;base64,native-capture',
      debuggerData: 'debugger-surface-capture',
    })
    const rect = { x: 10, y: 20, width: 30, height: 40 }

    await expect(
      captureWebContentsDataUrl(contents, {
        rect,
        preferDebugger: true,
        debuggerFromSurface: true,
      })
    ).resolves.toBe('data:image/png;base64,debugger-surface-capture')
    expect(debuggerSession.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', {
      captureBeyondViewport: false,
      format: 'png',
      fromSurface: true,
      clip: { ...rect, scale: 1 },
    })
    expect(capturePage).not.toHaveBeenCalled()
  })

  test('falls back to native capture when preferred debugger capture times out', async () => {
    vi.useFakeTimers()
    try {
      const { capturePage, contents, debuggerSession } = createWebContents({
        captureDataUrl: 'data:image/png;base64,native-after-debugger-timeout',
        debuggerPending: true,
      })

      const capture = captureWebContentsDataUrl(contents, { preferDebugger: true })
      await vi.advanceTimersByTimeAsync(10_000)

      await expect(capture).resolves.toBe('data:image/png;base64,native-after-debugger-timeout')
      expect(debuggerSession.detach).toHaveBeenCalledOnce()
      expect(capturePage).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  test('reports both capture failures', async () => {
    const { contents, debuggerSession } = createWebContents({
      captureError: new Error('UnknownVizError'),
      debuggerError: new Error('DebuggerCaptureError'),
    })
    const rect = { x: 10, y: 20, width: 30, height: 40 }

    await expect(captureWebContentsDataUrl(contents, { rect })).rejects.toThrow(
      'Electron capturePage failed: UnknownVizError; CDP Page.captureScreenshot failed: DebuggerCaptureError'
    )
    expect(debuggerSession.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', {
      captureBeyondViewport: false,
      format: 'png',
      fromSurface: true,
      clip: { ...rect, scale: 1 },
    })
  })

  test('falls back to the debugger when Electron native capture hangs', async () => {
    vi.useFakeTimers()
    try {
      const { contents, debuggerSession } = createWebContents({
        capturePending: true,
        debuggerData: 'debugger-after-native-timeout',
      })

      const capture = captureWebContentsDataUrl(contents)
      await vi.advanceTimersByTimeAsync(10_000)

      await expect(capture).resolves.toBe('data:image/png;base64,debugger-after-native-timeout')
      expect(debuggerSession.sendCommand).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  test('fails within a bounded time when both screenshot backends hang', async () => {
    vi.useFakeTimers()
    try {
      const { contents, debuggerSession } = createWebContents({
        capturePending: true,
        debuggerPending: true,
      })

      const capture = captureWebContentsDataUrl(contents)
      const rejection = expect(capture).rejects.toThrow(
        'Electron capturePage failed: Electron capturePage timed out after 10000ms; ' +
          'CDP Page.captureScreenshot failed: CDP Page.captureScreenshot timed out after 10000ms'
      )
      await vi.advanceTimersByTimeAsync(20_000)

      await rejection
      expect(debuggerSession.detach).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('registerBrowserHistoryCapabilities', () => {
  test('registers search and remove with the Electron history manager', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const browser = {
      removeHistory: vi.fn(async () => 2),
      searchHistory: vi.fn(async () => []),
    } as unknown as EmbeddedBrowserManager

    registerBrowserHistoryCapabilities(router, browser)

    await handlers.get('browser.historySearch')?.(
      { text: 'docs', endTimeMs: 2_001, offset: 3, maxResults: 25 },
      { principal: 'test' }
    )
    await handlers.get('browser.historyRemove')?.({ ids: ['one', 'two'] }, { principal: 'test' })
    expect(browser.searchHistory).toHaveBeenCalledWith({
      text: 'docs',
      endTimeMs: 2_001,
      offset: 3,
      maxResults: 25,
    })
    expect(browser.removeHistory).toHaveBeenCalledWith(['one', 'two'])
  })
})

describe('registerAppUpdateCapabilities', () => {
  test('validates channels and forwards the updater lifecycle', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const appUpdates = {
      check: vi.fn(async () => ({
        currentVersion: '0.2.6',
        readyToInstall: false,
        version: '0.2.7',
      })),
      download: vi.fn(async () => undefined),
      downloadProgress: vi.fn(() => ({ downloadedBytes: 25, totalBytes: 100 })),
      createInstallAction: vi.fn(() => vi.fn(async () => undefined)),
    } as unknown as AppUpdateService
    const installCompletions: Array<() => void | Promise<void>> = []
    const context = {
      principal: 'test',
      deferUntilResponseSent: (completion: () => void | Promise<void>) =>
        installCompletions.push(completion),
    }

    registerAppUpdateCapabilities(router, appUpdates)

    await expect(
      handlers.get('appUpdate.check')?.({ channel: 'stable' }, context)
    ).resolves.toEqual({
      currentVersion: '0.2.6',
      readyToInstall: false,
      version: '0.2.7',
    })
    await handlers.get('appUpdate.download')?.({ channel: 'stable' }, context)
    expect(await handlers.get('appUpdate.downloadProgress')?.({}, context)).toEqual({
      downloadedBytes: 25,
      totalBytes: 100,
    })
    await handlers.get('appUpdate.install')?.({ version: '0.2.7' }, context)

    expect(appUpdates.check).toHaveBeenCalledWith('stable')
    expect(appUpdates.download).toHaveBeenCalledOnce()
    expect(appUpdates.download).toHaveBeenCalledWith('stable', undefined)
    await handlers.get('appUpdate.download')?.(
      { channel: 'stable', retryToken: 'confirmed-attempt' },
      context
    )
    expect(appUpdates.download).toHaveBeenLastCalledWith('stable', 'confirmed-attempt')
    expect(appUpdates.downloadProgress).toHaveBeenCalledOnce()
    expect(appUpdates.createInstallAction).toHaveBeenCalledOnce()
    expect(appUpdates.createInstallAction).toHaveBeenCalledWith('0.2.7')
    expect(installCompletions).toHaveLength(1)
    await installCompletions[0]()
    expect(() => handlers.get('appUpdate.check')?.({ channel: 'nightly' }, context)).toThrow(
      'channel is invalid'
    )
    expect(() => handlers.get('appUpdate.download')?.({ channel: 'nightly' }, context)).toThrow(
      'channel is invalid'
    )
  })

  test('reports update capabilities as unavailable without an updater service', () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter

    registerAppUpdateCapabilities(router, undefined)

    expect(() =>
      handlers.get('appUpdate.download')?.(
        { channel: 'stable' },
        { principal: 'test', deferUntilResponseSent: vi.fn() }
      )
    ).toThrow('App updates are unavailable')
  })

  test('does not hold the host request open for the whole download', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const appUpdates = {
      download: vi.fn(() => new Promise<void>(() => undefined)),
    } as unknown as AppUpdateService

    registerAppUpdateCapabilities(router, appUpdates)

    expect(
      handlers.get('appUpdate.download')?.(
        { channel: 'stable' },
        { principal: 'test', deferUntilResponseSent: vi.fn() }
      )
    ).toBeNull()
    expect(appUpdates.download).toHaveBeenCalledOnce()
  })
})

describe('registerRendererStorageCapabilities', () => {
  test('validates and forwards renderer storage initialization and updates', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const rendererStorage = {
      initialize: vi.fn(async entries => entries),
      update: vi.fn(async () => undefined),
    } as unknown as RendererStorageStore

    registerRendererStorageCapabilities(router, rendererStorage)

    await expect(
      handlers.get('rendererStorage.initialize')?.(
        { entries: { appearance: 'dark' } },
        { principal: 'test' }
      )
    ).resolves.toEqual({ appearance: 'dark' })
    await expect(
      handlers.get('rendererStorage.update')?.(
        {
          clear: false,
          changes: { appearance: 'light', removed: null },
        },
        { principal: 'test' }
      )
    ).resolves.toEqual({ persisted: true })
    expect(rendererStorage.update).toHaveBeenCalledWith({
      clear: false,
      changes: { appearance: 'light', removed: null },
    })
    await expect(
      handlers.get('rendererStorage.update')?.(
        { clear: 'false', changes: {} },
        { principal: 'test' }
      )
    ).rejects.toThrow('clear is invalid')
  })
})

function feedbackCaptureFixture(fade?: Promise<void>) {
  let excluded = false
  let fail = false
  const dialog = {
    isConnected: true,
    matches: () => true,
    getAnimations: () => (fade ? [{ transitionProperty: 'opacity', finished: fade }] : []),
  }
  const { contents, debuggerSession } = createWebContents({
    captureError: new Error('Page capture failed'),
  })
  const capturePage = debuggerSession.sendCommand.mockImplementation(async () => {
    if (fail) throw new Error('Page capture failed')
    return { data: Buffer.from(excluded ? 'page' : 'dialog').toString('base64') }
  })
  const window = {
    isVisible: () => true,
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: async (code: string) =>
        runInNewContext(code, {
          document: { querySelector: () => dialog },
          getComputedStyle: () => ({ opacity: excluded ? '0' : '1' }),
          requestAnimationFrame: queueMicrotask,
        }),
      insertCSS: async () => {
        excluded = true
        return 'style'
      },
      removeInsertedCSS: async () => {
        excluded = false
      },
      ...contents,
    },
  } as unknown as BrowserWindow
  return {
    window,
    capturePage,
    setFailure: (value: boolean) => {
      fail = value
    },
    isRestored: () => !excluded,
  }
}

test('feedback waits for the fade and takes only the clean frame', async () => {
  let finish!: () => void
  const fade = new Promise<void>(resolve => {
    finish = resolve
  })
  const { window, isRestored, capturePage } = feedbackCaptureFixture(fade)
  const screenshot = captureFeedbackScreenshot(window)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(isRestored()).toBe(false)
  expect(capturePage).not.toHaveBeenCalled()
  finish()
  expect(await screenshot).toEqual(Buffer.from('page'))
  expect(capturePage).toHaveBeenCalledTimes(1)
  expect(isRestored()).toBe(true)
})

test('a failed feedback capture restores the dialog before retry', async () => {
  const { window, setFailure, isRestored } = feedbackCaptureFixture()
  setFailure(true)
  await expect(captureFeedbackScreenshot(window)).rejects.toThrow('Page capture failed')
  expect(isRestored()).toBe(true)
  setFailure(false)
  expect(await captureFeedbackScreenshot(window)).toEqual(Buffer.from('page'))
  expect(isRestored()).toBe(true)
})

test('a stalled renderer cannot leave a late feedback style behind', async () => {
  const { window, isRestored } = feedbackCaptureFixture()
  let finish!: (key: string) => void
  const lateStyle = new Promise<string>(resolve => {
    finish = resolve
  })
  vi.spyOn(window.webContents, 'insertCSS').mockReturnValueOnce(lateStyle)
  const remove = vi.spyOn(window.webContents, 'removeInsertedCSS')
  vi.useFakeTimers()
  try {
    const completion = expect(captureFeedbackScreenshot(window)).rejects.toThrow(/timed out/)
    await vi.runAllTimersAsync()
    await completion
    expect(isRestored()).toBe(true)
    finish('late-style')
    await lateStyle
    expect(remove).toHaveBeenCalledWith('late-style')
  } finally {
    vi.useRealTimers()
  }
})

describe('registerDesktopServiceCapabilities', () => {
  test.each(['true', 'false'])(
    'preserves process snapshot collection options with E2E diagnostics %s',
    async e2e => {
      const handlers = new Map<HostCapability, HostCapabilityHandler>()
      const router = {
        register: (capability: HostCapability, handler: HostCapabilityHandler) =>
          handlers.set(capability, handler),
      } as unknown as HostCapabilityRouter
      const snapshot = vi.fn(async () => ({ processes: [], degraded: [] }))
      const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
      vi.stubEnv('VITE_WEWORK_E2E', e2e)
      try {
        registerDesktopServiceCapabilities(
          router,
          { processExplorer: { snapshot } } as unknown as ElectronDesktopServices,
          {
            openLogDirectory: vi.fn(),
            openDevTools: vi.fn(),
            openProcessExplorer: vi.fn(),
            setProcessExplorerAlwaysOnTop: vi.fn(),
          }
        )
        const handler = handlers.get('diagnostics.processSnapshot')!
        await handler({}, { principal: 'test' })
        expect(snapshot).toHaveBeenLastCalledWith({ waitForSystemProcesses: true })
        await handler({ waitForSystemProcesses: false }, { principal: 'test' })
        expect(snapshot).toHaveBeenLastCalledWith({ waitForSystemProcesses: false })
        await handler({ fresh: true }, { principal: 'test' })
        expect(snapshot).toHaveBeenLastCalledWith({ waitForSystemProcesses: true, fresh: true })
        await handler({ waitForSystemProcesses: false, fresh: false }, { principal: 'test' })
        expect(snapshot).toHaveBeenLastCalledWith({ waitForSystemProcesses: false, fresh: false })
        await expect(handler({ fresh: 'true' }, { principal: 'test' })).rejects.toThrow(
          'fresh is invalid'
        )
        const failure = new Error('Snapshot collection failed')
        snapshot.mockRejectedValueOnce(failure)
        await expect(handler({}, { principal: 'test' })).rejects.toBe(failure)
      } finally {
        vi.unstubAllEnvs()
        log.mockRestore()
      }
    }
  )

  test.each([
    {
      label: 'supplied',
      diagnostics: {
        schemaVersion: 1,
        events: [{ name: 'anchor-lost', details: { scrollerId: 1, rowIndex: 4 } }],
      },
    },
    { label: 'null', diagnostics: null },
    { label: 'omitted', diagnostics: undefined },
  ])(
    'forwards $label conversation diagnostics through feedback request parsing',
    async ({ diagnostics }) => {
      const handlers = new Map<HostCapability, HostCapabilityHandler>()
      const router = {
        register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
          handlers.set(capability, handler)
        }),
      } as unknown as HostCapabilityRouter
      const preview = vi.fn(async () => ({ stagingId: 'stage-1' }))
      registerDesktopServiceCapabilities(
        router,
        { feedback: { preview } } as unknown as Parameters<
          typeof registerDesktopServiceCapabilities
        >[1],
        { openLogDirectory: vi.fn(), openDevTools: vi.fn() }
      )
      const request = {
        includeRuntimeLogs: true,
        includeTaskInfo: false,
        includeScreenshot: false,
        includeSystemInfo: false,
        note: 'Conversation flickers during upward scrolling',
        taskContext: null,
        composerDiagnostics: null,
        attachments: [],
        ...(diagnostics === undefined ? {} : { conversationDiagnostics: diagnostics }),
      }

      await handlers.get('feedback.previewBundle')?.({ request }, { principal: 'test' })

      expect(preview).toHaveBeenCalledWith({
        ...request,
        conversationDiagnostics: diagnostics ?? null,
      })
    }
  )

  test('allowlists and forwards all migrated desktop capability contracts', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const feedback = {
      confirm: vi.fn(async () => ({ reportId: 'WF-1', path: '/downloads/report.zip' })),
      discard: vi.fn(async () => undefined),
      preview: vi.fn(async () => ({ stagingId: 'stage-1' })),
    } as unknown as FeedbackBundleManager
    const coreDshPlugins = {
      listCoreDshPlugins: vi.fn(async () => []),
      installCoreDshPlugin: vi.fn(async () => []),
      updateCoreDshPlugin: vi.fn(async () => []),
      setCoreDshPluginEnabled: vi.fn(async () => []),
      uninstallCoreDshPlugin: vi.fn(async () => []),
    }
    const developer = {
      openDevTools: vi.fn(),
      openLogDirectory: vi.fn(async () => undefined),
    }
    const cleanupStaleTemporaryImages = vi.fn(async () => undefined)
    const expectedCapabilities = [
      'feedback.previewBundle',
      'feedback.confirmBundle',
      'feedback.discardBundle',
      'developer.openLogDirectory',
      'developer.openDevTools',
      'maintenance.cleanupTemporaryImages',
      'maintenance.getSystemPressure',
    ] as const

    registerDesktopServiceCapabilities(
      router,
      { cleanupStaleTemporaryImages, coreDshPlugins: () => coreDshPlugins, feedback },
      developer
    )

    expect(HOST_CAPABILITIES).toEqual(expect.arrayContaining(expectedCapabilities))
    expect([...handlers.keys()]).toEqual(expect.arrayContaining(expectedCapabilities))
    await handlers.get('feedback.previewBundle')?.(
      {
        request: {
          includeRuntimeLogs: true,
          includeTaskInfo: false,
          includeScreenshot: false,
          includeSystemInfo: true,
          note: 'note',
          taskContext: null,
          composerDiagnostics: null,
          attachments: [],
        },
      },
      { principal: 'test' }
    )
    await handlers.get('feedback.confirmBundle')?.(
      { decision: { stagingId: 'stage-1' } },
      { principal: 'test' }
    )
    await handlers.get('feedback.discardBundle')?.(
      { decision: { stagingId: 'stage-1' } },
      { principal: 'test' }
    )
    await handlers.get('maintenance.cleanupTemporaryImages')?.({}, { principal: 'test' })
    await handlers.get('developer.openLogDirectory')?.({}, { principal: 'test' })
    await handlers.get('developer.openDevTools')?.({}, { principal: 'test' })

    expect(feedback.preview).toHaveBeenCalledWith(
      expect.objectContaining({ includeRuntimeLogs: true, includeSystemInfo: true })
    )
    expect(feedback.confirm).toHaveBeenCalledWith('stage-1')
    expect(feedback.discard).toHaveBeenCalledWith('stage-1')
    expect(cleanupStaleTemporaryImages).toHaveBeenCalledOnce()
    expect(developer.openLogDirectory).toHaveBeenCalledOnce()
    expect(developer.openDevTools).toHaveBeenCalledOnce()
  })

  test('forwards the application menu language reported by the renderer', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const updateApplicationMenuCapabilities = vi.fn()
    const updateApplicationMenuLanguage = vi.fn()
    registerDesktopServiceCapabilities(
      router,
      {
        applicationMenu: () => null,
        updateApplicationMenuCapabilities,
        updateApplicationMenuLanguage,
      } as unknown as ElectronDesktopServices,
      { openDevTools: vi.fn(), openLogDirectory: vi.fn() }
    )

    await handlers.get('applicationMenu.setLanguage')?.(
      { language: 'zh-CN' },
      { principal: 'test' }
    )
    expect(updateApplicationMenuLanguage).toHaveBeenCalledWith('zh-CN')

    await handlers.get('applicationMenu.setCapabilities')?.(
      { windowLabel: 'main', capabilities: { taskSurface: true, canCloseTab: false } },
      { principal: 'test' }
    )
    expect(updateApplicationMenuCapabilities).toHaveBeenCalledWith('main', {
      taskSurface: true,
      canCloseTab: false,
    })

    expect(() =>
      handlers.get('applicationMenu.setCapabilities')?.(
        { windowLabel: 'main', capabilities: { taskSurface: 'yes' } },
        { principal: 'test' }
      )
    ).toThrow()
  })
})

describe('isolated surface clipboard capabilities', () => {
  beforeEach(() => {
    clipboardImageMocks.clipboardImageToPngDataUrl.mockReset().mockResolvedValue(null)
  })

  test('converts the exact pasted image bytes instead of rereading the clipboard', async () => {
    const { router } = createIsolatedClipboardRouter()
    clipboardImageMocks.clipboardImageToPngDataUrl.mockResolvedValueOnce(
      'data:image/png;base64,AQID'
    )

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'clipboard.convertImageToPng', {
        dataBase64: 'AQID',
        fileName: 'screenshot.tiff',
        mimeType: 'image/tiff',
      })
    ).resolves.toBe('data:image/png;base64,AQID')
    expect(clipboardImageMocks.clipboardImageToPngDataUrl).toHaveBeenCalledExactlyOnceWith(
      'AQID',
      'screenshot.tiff',
      'image/tiff'
    )
  })

  test('inspects supplied workspace paths when the native clipboard is unavailable', async () => {
    const { router } = createIsolatedClipboardRouter()
    electronMocks.clipboardAvailableFormats.mockImplementationOnce(() => {
      throw new Error('Clipboard unavailable')
    })

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'clipboard.readWorkspacePaths', {
        fallbackPaths: [resolve(import.meta.dirname, 'electron-capabilities.test.ts')],
      })
    ).resolves.toMatchObject([
      { path: resolve(import.meta.dirname, 'electron-capabilities.test.ts'), isDirectory: false },
    ])
  })

  beforeEach(() => {
    electronMocks.clipboardReadText.mockClear()
    electronMocks.clipboardWriteText.mockClear()
  })

  test('propagates clipboard write failures', async () => {
    const { router } = createIsolatedClipboardRouter()
    await router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.activate', { leaseId: 'lease-1' })
    electronMocks.clipboardWriteText.mockImplementationOnce(() => {
      throw new Error('Clipboard unavailable')
    })

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.writeText', {
        leaseId: 'lease-1',
        text: 'pending write',
      })
    ).rejects.toThrow('Clipboard unavailable')
  })

  test('read and write require a focused window with the active lease', async () => {
    const { router } = createIsolatedClipboardRouter()

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.readText', { leaseId: 'lease-1' })
    ).rejects.toMatchObject({ code: 'isolated_clipboard_inactive' })

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.activate', { leaseId: 'lease-1' })
    ).resolves.toEqual({ active: true })
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.readText', { leaseId: 'lease-1' })
    ).resolves.toBe('native text')
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.writeText', {
        leaseId: 'lease-1',
        text: '  remote text\n',
      })
    ).resolves.toEqual({ written: true })

    expect(clipboard.readText).toHaveBeenCalledOnce()
    expect(clipboard.writeText).toHaveBeenCalledWith('  remote text\n')

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.readText', { leaseId: 'lease-2' })
    ).rejects.toMatchObject({ code: 'isolated_clipboard_inactive' })
  })

  test('rejects clipboard activation and access when the Wework window is unfocused', async () => {
    const { router } = createIsolatedClipboardRouter(false)

    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.activate', { leaseId: 'lease-1' })
    ).rejects.toMatchObject({ code: 'window_not_focused' })
    await expect(
      router.invoke(WEWORK_APP_PRINCIPAL, 'isolatedClipboard.writeText', {
        leaseId: 'lease-1',
        text: 'remote text',
      })
    ).rejects.toMatchObject({ code: 'isolated_clipboard_inactive' })

    expect(clipboard.writeText).not.toHaveBeenCalled()
  })
})

describe('registerCoreDshPluginCapabilities', () => {
  test('forwards the explicit Core DSH plugin operations', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const coreDshPlugins = {
      listCoreDshPlugins: vi.fn(async () => []),
      installCoreDshPlugin: vi.fn(async () => []),
      updateCoreDshPlugin: vi.fn(async () => []),
      setCoreDshPluginEnabled: vi.fn(async () => []),
      uninstallCoreDshPlugin: vi.fn(async () => []),
    }
    const services = {
      cleanupStaleTemporaryImages: vi.fn(async () => undefined),
      coreDshPlugins: () => coreDshPlugins,
      feedback: {} as FeedbackBundleManager,
    }

    registerCoreDshPluginCapabilities(router, services)
    await handlers.get('runtime.listCoreDshPlugins')?.({}, { principal: 'test' })
    await handlers.get('runtime.installCoreDshPlugin')?.(
      { spec: 'github:owner/plugin' },
      { principal: 'test' }
    )
    await handlers.get('runtime.updateCoreDshPlugin')?.(
      { name: 'dsh-example' },
      { principal: 'test' }
    )
    await handlers.get('runtime.setCoreDshPluginEnabled')?.(
      { name: 'dsh-example', enabled: false },
      { principal: 'test' }
    )
    await handlers.get('runtime.uninstallCoreDshPlugin')?.(
      { name: 'dsh-example' },
      { principal: 'test' }
    )

    expect(coreDshPlugins.listCoreDshPlugins).toHaveBeenCalledOnce()
    expect(coreDshPlugins.installCoreDshPlugin).toHaveBeenCalledWith('github:owner/plugin')
    expect(coreDshPlugins.updateCoreDshPlugin).toHaveBeenCalledWith('dsh-example')
    expect(coreDshPlugins.setCoreDshPluginEnabled).toHaveBeenCalledWith('dsh-example', false)
    expect(coreDshPlugins.uninstallCoreDshPlugin).toHaveBeenCalledWith('dsh-example')
  })
})

describe('registerPluginDevelopmentCapabilities', () => {
  test('forwards isolated Wework lifecycle operations', async () => {
    const handlers = new Map<HostCapability, HostCapabilityHandler>()
    const router = {
      register: vi.fn((capability: HostCapability, handler: HostCapabilityHandler) => {
        handlers.set(capability, handler)
      }),
    } as unknown as HostCapabilityRouter
    const pluginDevelopment = {
      deleteData: vi.fn(async () => undefined),
      focus: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
      openDevTools: vi.fn(async () => undefined),
      openLogDirectory: vi.fn(async () => undefined),
      restartCoreDsh: vi.fn(async () => undefined),
      start: vi.fn(async () => ({})),
      stop: vi.fn(async () => undefined),
      validate: vi.fn(async () => ({})),
    }
    const services = {
      pluginDevelopment: () => pluginDevelopment,
    }

    registerPluginDevelopmentCapabilities(router, services)
    await handlers.get('pluginDevelopment.list')?.({}, { principal: 'test' })
    await handlers.get('pluginDevelopment.validate')?.(
      { sourceRoot: '/workspace/plugin' },
      { principal: 'test' }
    )
    await handlers.get('pluginDevelopment.start')?.(
      { sourceRoot: '/workspace/plugin' },
      { principal: 'test' }
    )
    await handlers.get('pluginDevelopment.focus')?.({}, { principal: 'test' })
    await handlers.get('pluginDevelopment.restartCoreDsh')?.({}, { principal: 'test' })
    await handlers.get('pluginDevelopment.openDevTools')?.({}, { principal: 'test' })
    await handlers.get('pluginDevelopment.openLogDirectory')?.({}, { principal: 'test' })
    await handlers.get('pluginDevelopment.stop')?.({}, { principal: 'test' })
    await handlers.get('pluginDevelopment.deleteData')?.({}, { principal: 'test' })

    expect(pluginDevelopment.validate).toHaveBeenCalledWith('/workspace/plugin')
    expect(pluginDevelopment.start).toHaveBeenCalledWith('/workspace/plugin')
    expect(pluginDevelopment.focus).toHaveBeenCalledOnce()
    expect(pluginDevelopment.restartCoreDsh).toHaveBeenCalledOnce()
    expect(pluginDevelopment.openDevTools).toHaveBeenCalledOnce()
    expect(pluginDevelopment.openLogDirectory).toHaveBeenCalledOnce()
    expect(pluginDevelopment.stop).toHaveBeenCalledOnce()
    expect(pluginDevelopment.deleteData).toHaveBeenCalledOnce()
  })
})

describe('createWorkbenchCapabilityRouter', () => {
  test('captures a rectangle from the scoped owner without accepting a caller-supplied label', async () => {
    const browser = {
      has: vi.fn((label: string) => label === 'smart-app:test'),
      state: vi.fn(() => ({ visible: true })),
      capture: vi.fn(async () => 'data:image/png;base64,owner-rect'),
    }
    const router = createWorkbenchCapabilityRouter(browser as never, 'smart-app:test')

    expect(router.describe(WEWORK_WORKBENCH_PRINCIPAL)).toContain('dshCapture.ownerRect')
    await expect(
      router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.ownerRect', {
        x: 12.4,
        y: 24.2,
        width: 320.1,
        height: 180.8,
        label: 'smart-app:another',
      })
    ).resolves.toEqual({ dataUrl: 'data:image/png;base64,owner-rect' })
    expect(browser.capture).toHaveBeenCalledWith(
      'smart-app:test',
      {
        x: 12,
        y: 24,
        width: 321,
        height: 181,
      },
      {
        preferDebugger: true,
        debuggerFromSurface: true,
      }
    )
  })

  test('discards an in-flight capture after the visible canvas or its document changes', async () => {
    let owner: string | null = 'smart-app:example'
    let documentId = 'first'
    const browser = {
      has: () => true,
      state: () => ({ visible: true, documentId }),
      capture: vi.fn(async () => 'image'),
    }
    const router = createWorkbenchCapabilityRouter(browser as never, () => owner)
    const capture = () =>
      router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.ownerRect', {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        label: 'unrelated',
      })
    browser.capture.mockImplementationOnce(async () => {
      owner = 'smart-app-view:second'
      return 'old canvas'
    })
    await expect(capture()).rejects.toMatchObject({ code: 'capability_unavailable' })
    browser.capture.mockImplementationOnce(async () => {
      documentId = 'replacement'
      return 'old document'
    })
    await expect(capture()).rejects.toMatchObject({ code: 'capability_unavailable' })
    await expect(capture()).resolves.toEqual({ dataUrl: 'image' })
    owner = null
    await expect(capture()).rejects.toMatchObject({ code: 'owner_view_hidden' })
    expect(browser.capture).toHaveBeenCalledTimes(3)
  })

  test('rejects invalid rectangles before reaching the scoped owner', async () => {
    const browser = {
      has: vi.fn(() => true),
      state: vi.fn(() => ({ visible: true })),
      capture: vi.fn(),
    }
    const router = createWorkbenchCapabilityRouter(browser as never, 'smart-app:test')

    await expect(
      router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.ownerRect', {
        x: -1,
        y: 0,
        width: 320,
        height: 180,
      })
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.ownerRect', {
        x: 0,
        y: 0,
        width: 7681,
        height: 180,
      })
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(browser.capture).not.toHaveBeenCalled()
  })

  test('rejects capture while the scoped owner is hidden', async () => {
    const browser = {
      has: vi.fn(() => true),
      state: vi.fn(() => ({ visible: false })),
      capture: vi.fn(),
    }
    const router = createWorkbenchCapabilityRouter(browser as never, 'smart-app:test')

    await expect(
      router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.ownerRect', {
        x: 0,
        y: 0,
        width: 320,
        height: 180,
      })
    ).rejects.toMatchObject({ code: 'owner_view_hidden' })
    expect(browser.capture).not.toHaveBeenCalled()
  })

  test('grants owner-view capture and read-only device diagnostics to the workbench principal', async () => {
    const router = createWorkbenchCapabilityRouter(null, null)
    const granted = router.describe(WEWORK_WORKBENCH_PRINCIPAL)
    expect(granted).toEqual([
      'dshCapture.capabilities',
      'dshCapture.ownerRect',
      'deviceDiagnostics.microphone',
    ])
    expect(granted).not.toContain('browser.open')
    expect(granted).not.toContain('filesystem.stat')
    expect(granted).not.toContain('executor.*')
  })

  test('denies capabilities for the core principal', async () => {
    const router = createWorkbenchCapabilityRouter(null, null)
    expect(router.describe(WEWORK_APP_PRINCIPAL)).toEqual([])
  })

  test('denies unknown capabilities for the workbench principal', async () => {
    const router = createWorkbenchCapabilityRouter(null, null)
    await expect(
      router.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'browser.open', {})
    ).rejects.toMatchObject({ code: 'capability_denied' })
  })

  test('keeps owner-view capture out of the core principal grant', () => {
    const granted = coreGrantedCapabilities()
    expect(granted).not.toContain('dshCapture.capabilities')
    expect(granted).not.toContain('dshCapture.ownerRect')
    expect(granted).toContain('browser.open')
    expect(granted).toContain('deviceDiagnostics.microphone')
  })

  test('grants app.relaunch to the core principal', () => {
    const granted = coreGrantedCapabilities()
    expect(granted).toContain('app.relaunch')
    expect(granted).toContain('app.quit')
  })

  test('reports capability available only while the scoped owner is visible', async () => {
    const hidden = createWorkbenchCapabilityRouter(
      {
        has: vi.fn(() => true),
        state: vi.fn(() => ({ visible: false })),
      } as never,
      'smart-app:test'
    )
    await expect(
      hidden.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.capabilities', {})
    ).resolves.toEqual({ available: false })

    const visible = createWorkbenchCapabilityRouter(
      {
        has: vi.fn(() => true),
        state: vi.fn(() => ({ visible: true })),
      } as never,
      'smart-app:test'
    )
    await expect(
      visible.invoke(WEWORK_WORKBENCH_PRINCIPAL, 'dshCapture.capabilities', {})
    ).resolves.toEqual({ available: true })
  })
})
