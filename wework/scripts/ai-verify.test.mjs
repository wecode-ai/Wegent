// @vitest-environment node

import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import {
  AI_VERIFY_ACTIONS,
  acknowledgeStartedCommand,
  appExitMessage,
  buildSourceRuntimeEnvironment,
  monitorAppProcess,
  parseArgs,
  prepareElectronApp,
  readSessionForCleanup,
  resolveElectronLaunch,
  resolveHostTarget,
  resolveCommandTimeout,
  resolveOptionalBoolean,
  resolveStartupTimeout,
  startupFailureMessage,
  validateStartOptions,
  waitForFreshControlClient,
} from './ai-verify.mjs'

test('waits for the requested renderer even when workspace windows register first or last', async () => {
  vi.useFakeTimers()
  const status = windowClients => ({
    ok: true,
    json: async () => ({ windowClients, readyInfo: { clientId: 'workspace-new' } }),
  })
  const fetchStatus = vi
    .fn()
    .mockResolvedValueOnce(status({ main: 'main-old', workspace: 'workspace-new' }))
    .mockResolvedValueOnce(status({ main: 'main-new', workspace: 'workspace-new' }))
  vi.stubGlobal('fetch', fetchStatus)
  try {
    let complete = false
    const pending = waitForFreshControlClient(
      { controlUrl: 'http://127.0.0.1:1234' },
      'test-token',
      'main-old',
      1000
    ).then(() => {
      complete = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(complete).toBe(false)
    expect(fetchStatus).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(100)
    await pending
    expect(complete).toBe(true)
    expect(fetchStatus).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

describe('AI_VERIFY_ACTIONS', () => {
  test('preserves the complete legacy command surface', () => {
    expect(AI_VERIFY_ACTIONS).toEqual({
      capture: 'capture',
      'capture-browser': 'captureEmbeddedBrowser',
      'capture-popout': 'capturePopoutWindow',
      'capture-workspace': 'captureWorkspaceWindow',
      snapshot: 'snapshot',
      debug: 'getWorkbenchDebugSnapshot',
      'conversation-diagnostics': 'getConversationDiagnosticsSnapshot',
      'conversation-frame-probe': 'setConversationFrameProbeEnabled',
      'active-element': 'getActiveElementTestId',
      'activate-task-notification': 'activateRuntimeTaskCompletionNotification',
      click: 'click',
      'click-at': 'clickAt',
      'click-then-macrotask': 'clickThenMacrotask',
      'context-menu': 'contextMenu',
      'seed-local-project': 'seedLocalProject',
      'archive-local-project': 'archiveLocalProject',
      'plugin-auth': 'localConnectorAuth',
      'preview-plugin-import': 'previewPluginImport',
      'import-plugin-package': 'importPluginPackage',
      'set-local-proxy-url': 'setLocalProxyUrl',
      'model-refresh': 'dispatchLocalModelSettingsChangedThenMacrotask',
      'set-storage': 'setLocalStorageItem',
      'get-storage': 'getLocalStorageItem',
      'remove-storage': 'removeLocalStorageItem',
      origin: 'getLocationOrigin',
      'restart-core-dsh': 'restartCoreDsh',
      'terminal-input': 'terminalInput',
      'terminal-snapshot': 'readLocalTerminalSnapshot',
      reload: 'reloadApp',
      'close-to-tray': 'closeMainWindowToTray',
      'request-close': 'requestMainWindowClose',
      'selection-offset': 'getSelectionOffset',
      'dismiss-popout': 'dismissPopoutWindow',
      drag: 'drag',
      'drop-file': 'dropFile',
      'select-file': 'selectFile',
      'drop-paths': 'dropPaths',
      fill: 'fill',
      select: 'select',
      'get-attribute': 'getAttribute',
      hover: 'hover',
      metrics: 'getElementMetrics',
      wheel: 'wheel',
      navigate: 'navigate',
      'paste-paths': 'pastePaths',
      'paste-text': 'pasteText',
      'pointer-move': 'pointerMove',
      press: 'press',
      'native-press': 'nativePress',
      'workbench-control': 'projectWorkbenchControl',
      submit: 'submit',
      'scroll-into-view': 'scrollIntoView',
      'select-text': 'selectText',
      'set-selection-offset': 'setSelectionOffset',
      'show-popout': 'showPopoutWindow',
      'system-drag-drop': 'completeSystemDragDrop',
      'verify-browser-inspector': 'verifyEmbeddedBrowserDetachedInspector',
      'wait-for': 'waitFor',
      'window-focus-snapshot': 'getWindowFocusSnapshot',
      'window-size': 'setMainWindowSize',
      text: 'getText',
      value: 'getValue',
    })
  })
})

describe('acknowledgeStartedCommand', () => {
  test('accepts the start acknowledgement for a pending command', () => {
    expect(
      acknowledgeStartedCommand(new Map([['command-1', {}]]), {
        id: 'command-1',
        clientId: 'client-1',
      })
    ).toEqual({ status: 200, value: { ok: true } })
  })

  test('binds Runtime admission to the queued action and value while retaining UI acknowledgements', () => {
    const runtime = { action: 'fetchLocalRuntime', value: 'queued-runtime-value' }
    const pending = new Map([['command-1', runtime]])
    const started = { id: 'command-1', clientId: 'client-1', ...runtime }
    expect(acknowledgeStartedCommand(pending, started).status).toBe(200)
    for (const change of [
      { action: 'getText' },
      { value: 'changed-value' },
      { action: undefined },
    ]) {
      expect(acknowledgeStartedCommand(pending, { ...started, ...change }).status).toBe(409)
    }
    const ui = new Map([['command-1', { action: 'click', value: 'ui-value' }]])
    expect(acknowledgeStartedCommand(ui, { id: 'command-1', clientId: 'client-1' }).status).toBe(
      200
    )
    expect(acknowledgeStartedCommand(ui, { ...started, value: 'ui-value' }).status).toBe(409)
  })

  test('rejects acknowledgements for commands that are no longer pending', () => {
    expect(
      acknowledgeStartedCommand(new Map(), {
        id: 'missing-command',
        clientId: 'client-1',
      })
    ).toEqual({
      status: 404,
      value: { error: 'Unknown command missing-command' },
    })
  })
})

describe('parseArgs', () => {
  test('preserves explicit empty values', () => {
    expect(parseArgs(['set-local-proxy-url', '--value', ''])).toEqual({
      command: 'set-local-proxy-url',
      options: { value: '' },
    })
  })

  test('still rejects a missing value', () => {
    expect(() => parseArgs(['set-local-proxy-url', '--value'])).toThrow('Missing value for --value')
  })
})

describe('resolveStartupTimeout', () => {
  test('accepts finite positive timeout values', () => {
    expect(resolveStartupTimeout('120000')).toBe(120000)
    expect(resolveStartupTimeout(undefined)).toBe(120000)
  })

  test.each(['0', '-1', 'Infinity', 'not-a-number'])('rejects invalid timeout %s', timeout => {
    expect(() => resolveStartupTimeout(timeout)).toThrow(
      '--timeout must be a finite positive number'
    )
  })
})

describe('startupFailureMessage', () => {
  test('reports an exited launcher without waiting for the timeout', () => {
    expect(
      startupFailureMessage(
        {
          appExited: true,
          appExitCode: 1,
          appExitSignal: null,
        },
        120000
      )
    ).toBe('Wework exited with code 1 before its WebView connected to AI verification')
  })

  test('reports launcher spawn errors', () => {
    expect(
      startupFailureMessage(
        {
          appExited: true,
          appExitError: 'spawn bash ENOENT',
        },
        120000
      )
    ).toBe(
      'Wework failed to start: spawn bash ENOENT before its WebView connected to AI verification'
    )
  })

  test('distinguishes launcher preparation from WebView connection', () => {
    expect(startupFailureMessage({ pid: null }, 120000)).toContain(
      'the desktop launcher had not started'
    )
    expect(startupFailureMessage({ pid: 42 }, 120000)).toContain(
      'the desktop launcher was still waiting for its renderer'
    )
  })
})

describe('readSessionForCleanup', () => {
  test('waits for the controller to publish its launcher pid', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-ai-verify-cleanup-'))
    const sessionPath = join(directory, 'session.json')
    await writeFile(sessionPath, '{')
    const update = setTimeout(
      () =>
        void writeFile(
          sessionPath,
          JSON.stringify({ directory: '/isolated/session', launcherPid: 42 })
        ),
      10
    )

    try {
      await expect(readSessionForCleanup(sessionPath, 200)).resolves.toEqual({
        directory: '/isolated/session',
        launcherPid: 42,
      })
    } finally {
      clearTimeout(update)
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('derives the session directory when parsing never succeeds', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-ai-verify-cleanup-'))
    const sessionPath = join(directory, 'session.json')
    try {
      await expect(readSessionForCleanup(sessionPath, 1)).resolves.toEqual({ directory })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('monitorAppProcess', () => {
  test('captures a fast spawn error and rejects pending commands', async () => {
    const app = new EventEmitter()
    let appExit
    let rejectPending
    const pendingResult = new Promise((_, reject) => {
      rejectPending = reject
    })
    const pendingExpectation = expect(pendingResult).rejects.toThrow(
      'Wework failed to start: spawn bash ENOENT'
    )

    monitorAppProcess(app, new Map([['command', { reject: rejectPending }]]), exit => {
      appExit = exit
    })
    app.emit('error', new Error('spawn bash ENOENT'))

    await pendingExpectation
    expect(appExitMessage(appExit)).toBe('Wework failed to start: spawn bash ENOENT')
  })
})

describe('resolveCommandTimeout', () => {
  test('uses finite positive timeout values', () => {
    expect(resolveCommandTimeout('120000')).toBe(120000)
  })

  test.each([undefined, '0', '-1', 'Infinity', 'not-a-number'])(
    'uses the command default for %s',
    timeout => {
      expect(resolveCommandTimeout(timeout)).toBe(30000)
    }
  )
})

describe('resolveOptionalBoolean', () => {
  test('preserves an omitted option', () => {
    expect(resolveOptionalBoolean(undefined, 'visible')).toBeUndefined()
  })

  test('parses explicit boolean values', () => {
    expect(resolveOptionalBoolean('true', 'visible')).toBe(true)
    expect(resolveOptionalBoolean('false', 'visible')).toBe(false)
  })

  test('rejects ambiguous values', () => {
    expect(() => resolveOptionalBoolean('yes', 'visible')).toThrow(
      '--visible must be "true" or "false"'
    )
  })
})

describe('validateStartOptions', () => {
  test('accepts an explicit boolean for startup video recording', () => {
    expect(() => validateStartOptions({ record: 'true' })).not.toThrow()
    expect(() => validateStartOptions({ record: 'false' })).not.toThrow()
    expect(() => validateStartOptions({ record: 'yes' })).toThrow(
      '--record must be "true" or "false"'
    )
  })

  test('accepts the Electron start options', () => {
    expect(() =>
      validateStartOptions({
        'codex-home-initialization': 'true',
        packaged: 'false',
        timeout: '180000',
      })
    ).not.toThrow()
  })

  test('rejects the removed desktop runtime option', () => {
    expect(() => validateStartOptions({ runtime: 'electron' })).toThrow(
      'Unexpected option for start: --runtime'
    )
  })

  test('accepts rollout replay and rejects mixing it with first-run migration', () => {
    expect(() => validateStartOptions({ rollout: '/tmp/history.jsonl' })).not.toThrow()
    expect(() =>
      validateStartOptions({ rollout: '/tmp/history.jsonl', 'codex-home-initialization': 'true' })
    ).toThrow('--rollout cannot be combined')
  })

  test('rejects an invalid packaged option', () => {
    expect(() => validateStartOptions({ packaged: 'yes' })).toThrow(
      '--packaged must be "true" or "false"'
    )
  })

  test('keeps rollout replay restricted to an isolated executor home', () => {
    expect(() =>
      validateStartOptions({
        rollout: '/tmp/history.jsonl',
        'executor-home': join(tmpdir(), 'wework-shared-home'),
      })
    ).toThrow('--rollout cannot be combined with --executor-home')
  })

  test('accepts an explicitly selected shared executor home', () => {
    expect(() =>
      validateStartOptions({
        'executor-home': join(tmpdir(), 'wework-shared-home'),
        'codex-home-initialization': 'false',
      })
    ).not.toThrow()
  })

  test('preserves an explicit existing profile device only with an explicit home', () => {
    expect(() => validateStartOptions({ 'device-id': 'electron-existing-device' })).toThrow(
      '--device-id requires --executor-home'
    )
    expect(() =>
      validateStartOptions({
        'device-id': 'electron-existing-device',
        'executor-home': '/tmp/home',
      })
    ).not.toThrow()
  })

  test.each(['', ' device', '../device', 'device.with.dots'])(
    'rejects invalid device ID %s',
    id => {
      expect(() => validateStartOptions({ 'device-id': id, 'executor-home': '/tmp/home' })).toThrow(
        '--device-id must be a valid nonempty device identifier'
      )
    }
  )

  test.each(['', '   ', 'relative/executor-home'])('rejects invalid executor home %s', path => {
    expect(() => validateStartOptions({ 'executor-home': path })).toThrow(
      '--executor-home must be a nonempty absolute path'
    )
  })

  test('keeps first-run Codex migration restricted to an isolated executor home', () => {
    expect(() =>
      validateStartOptions({
        'executor-home': join(tmpdir(), 'wework-shared-home'),
        'codex-home-initialization': 'true',
      })
    ).toThrow('--executor-home cannot be combined with --codex-home-initialization true')
  })
})

describe('resolveElectronLaunch', () => {
  test('launches the Electron development binary from the source application directory', () => {
    expect(
      resolveElectronLaunch({
        packaged: false,
        sourceBinary: '/electron/Electron',
      })
    ).toMatchObject({
      command: '/electron/Electron',
      args: ['.'],
    })
  })

  test('launches the packaged application without source arguments', () => {
    expect(
      resolveElectronLaunch({
        packaged: true,
        sourceBinary: '/electron/Electron',
        platform: 'darwin',
        arch: 'arm64',
      })
    ).toMatchObject({
      args: [],
    })
  })
})

describe('prepareElectronApp', () => {
  test.each([
    [false, 'ai:verify:electron:prepare'],
    [true, 'ai:verify:electron:build'],
  ])('runs the required preparation when packaged is %s', async (packaged, script) => {
    const child = new EventEmitter()
    const spawnProcess = vi.fn(() => child)
    const result = prepareElectronApp({
      packaged,
      environment: {},
      platform: 'darwin',
      spawnProcess,
    })

    child.emit('exit', 0)

    await expect(result).resolves.toBeUndefined()
    expect(spawnProcess).toHaveBeenCalledWith('pnpm', ['run', script], {
      cwd: expect.any(String),
      env: { CI: '1' },
      stdio: 'inherit',
    })
  })

  test('uses an explicitly configured packaged app without rebuilding', async () => {
    const spawnProcess = vi.fn()

    await expect(
      prepareElectronApp({
        packaged: true,
        environment: { WEWORK_ELECTRON_APP_BIN: '/tmp/custom-wework' },
        spawnProcess,
      })
    ).resolves.toBeUndefined()

    expect(spawnProcess).not.toHaveBeenCalled()
  })

  test('wraps the preparation command for Windows', async () => {
    const child = new EventEmitter()
    const spawnProcess = vi.fn(() => child)
    const result = prepareElectronApp({
      packaged: false,
      environment: {},
      platform: 'win32',
      spawnProcess,
    })

    child.emit('exit', 0)

    await expect(result).resolves.toBeUndefined()
    expect(spawnProcess).toHaveBeenCalledWith(
      process.env.ComSpec || 'cmd.exe',
      ['/c', 'pnpm.cmd', 'run', 'ai:verify:electron:prepare'],
      expect.objectContaining({
        env: { CI: '1' },
        stdio: 'inherit',
      })
    )
  })

  test('preserves an explicitly configured CI value', async () => {
    const child = new EventEmitter()
    const spawnProcess = vi.fn(() => child)
    const result = prepareElectronApp({
      packaged: false,
      environment: { CI: 'custom' },
      platform: 'darwin',
      spawnProcess,
    })

    child.emit('exit', 0)

    await expect(result).resolves.toBeUndefined()
    expect(spawnProcess).toHaveBeenCalledWith(
      'pnpm',
      ['run', 'ai:verify:electron:prepare'],
      expect.objectContaining({
        env: { CI: 'custom' },
      })
    )
  })

  test('reports a failed packaged app build', async () => {
    const child = new EventEmitter()
    const result = prepareElectronApp({
      packaged: true,
      environment: {},
      platform: 'darwin',
      spawnProcess: () => child,
    })
    const expectation = expect(result).rejects.toThrow('Electron package build exited with code 1')

    child.emit('exit', 1)

    await expectation
  })
})

describe('resolveHostTarget', () => {
  test.each([
    ['darwin', 'arm64', 'aarch64-apple-darwin'],
    ['darwin', 'x64', 'x86_64-apple-darwin'],
    ['linux', 'x64', 'x86_64-unknown-linux-gnu'],
    ['win32', 'x64', 'x86_64-pc-windows-msvc'],
  ])('maps %s/%s to %s', (platform, arch, target) => {
    expect(resolveHostTarget(platform, arch)).toBe(target)
  })

  test('rejects unsupported source platforms', () => {
    expect(() => resolveHostTarget('win32', 'arm64')).toThrow(
      'Unsupported Electron source platform: win32/arm64'
    )
  })
})

describe('buildSourceRuntimeEnvironment', () => {
  test('lets Electron provide Node without preparing packaged Node resources', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ai-verify-resources-'))
    const resources = join(root, 'electron', 'resources')
    const sha256 = 'a'.repeat(64)
    await mkdir(resources, { recursive: true })
    await writeFile(
      join(resources, 'components.json'),
      JSON.stringify({ components: { weworkCorePlugins: { sha256 } } })
    )
    const environment = await buildSourceRuntimeEnvironment(
      'darwin',
      'arm64',
      false,
      resources
    ).finally(() => rm(root, { recursive: true, force: true }))
    expect(environment.WEWORK_CORE_PLUGINS_SHA256).toBe(sha256)

    expect(environment).not.toHaveProperty('WEWORK_NODE_PATH')
    expect(environment.WEWORK_EXECUTOR_PATH).toContain(
      join('executor', 'target', 'ai-verify', 'debug', 'wegent-executor')
    )
    expect(environment.WEWORK_COMPONENT_RESOURCES_ROOT).toContain(join('electron', 'resources'))
    expect(environment.WEWORK_CORE_PLUGIN_ROOT).toContain(
      join('electron', 'resources', 'wework-core-plugins')
    )
    expect(environment.WEWORK_HARNESS_RUNTIME_ROOT).toContain('harness-runtime-dev')
  })
})
