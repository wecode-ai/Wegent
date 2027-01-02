import { mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ComputerUseService } from './computer-use-service.js'
import { identifyExecutable } from './computer-use-app-access.js'
import { ComputerUsePreview } from './computer-use-preview.js'
import { restoreComputerUseAfterStartup } from './computer-use-startup.js'

const mocks = vi.hoisted(() => ({
  callTool: vi.fn(),
  create: vi.fn(),
  identity: vi.fn(),
  verifyPreview: vi.fn(),
  preview: vi.fn().mockResolvedValue(undefined),
  currentPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  reveal: vi.fn(),
  copy: vi.fn(),
  listToolsJson: vi.fn(),
  openExternal: vi.fn(),
  shutdown: vi.fn(),
}))

vi.mock('./computer-use-app-access.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./computer-use-app-access.js')>()),
  ComputerUseAppResolver: class {
    resolve = mocks.identity
  },
}))

vi.mock('@trycua/cua-driver', () => ({
  currentMacOsPermissionStatus: mocks.currentPermissions,
}))

vi.mock('@trycua/cua-driver/electron', () => ({
  requestMacOSPermissions: mocks.requestPermissions,
}))

vi.mock('./computer-use-driver-process.js', () => ({
  ComputerUseDriverProcess: { create: mocks.create, verifyPreview: mocks.verifyPreview },
}))

vi.mock('electron', () => ({
  clipboard: { writeText: mocks.copy },
  shell: { openExternal: mocks.openExternal, showItemInFolder: mocks.reveal },
}))

const directories: string[] = []
const services: ComputerUseService[] = []

/** Start a private HTTP bridge with an injectable deadline and automatic cleanup. */
async function openBridge(timeoutMs = 90_000, preview?: ComputerUsePreview) {
  const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-cancellation-'))
  directories.push(executorHome)
  const service = new ComputerUseService(executorHome, 'darwin', timeoutMs, undefined, preview)
  services.push(service)
  await service.setEnabled(true)
  const runtime = JSON.parse(
    await readFile(join(executorHome, 'runtime/computer-use-bridge.json'), 'utf8')
  ) as { address: string; token: string }
  const call = (body: Record<string, unknown>, signal?: AbortSignal) =>
    fetch(`http://${runtime.address}/computer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    })
  return { service, call, executorHome }
}

describe('ComputerUseService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'process',
      Object.assign(Object.create(process), { getSystemVersion: () => '27.3.1' })
    )
    mocks.currentPermissions.mockReturnValue({ accessibility: true, screenRecording: true })
    mocks.listToolsJson.mockResolvedValue(
      JSON.stringify({
        tools: [
          {
            name: 'list_apps',
            description: 'List apps',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      })
    )
    mocks.callTool.mockResolvedValue({
      text: 'Apps listed',
      images: [],
      isError: false,
      degraded: false,
      rawJson: '{}',
    })
    mocks.create.mockReturnValue({
      callTool: mocks.callTool,
      listToolsJson: mocks.listToolsJson,
      preview: mocks.preview,
      shutdown: mocks.shutdown,
    })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all(services.splice(0).map(service => service.stop()))
    await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
  })

  test.each(['panel', 'main'])(
    '%s takeover blocks the bridge until native settlement and explicit resume',
    async origin => {
      const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: () => false }
      const capture = Promise.withResolvers<{ image: string }>()
      const finish = Promise.withResolvers<unknown>()
      mocks.create.mockReturnValueOnce({
        callTool: mocks.callTool,
        preview: () => capture.promise,
        shutdown: mocks.shutdown,
      })
      mocks.callTool.mockImplementationOnce((_name, _args, options) => {
        options.onTarget({ pid: 5, window_id: 85 })
        return finish.promise
      })
      const { service, call } = await openBridge(90_000, new ComputerUsePreview(panel))
      const request = { action: 'callTool', name: 'click', arguments: { pid: 5, window_id: 85 } }
      const pending = call(request)
      await vi.waitFor(() => expect(panel.show).toHaveBeenCalled())
      const takeOver = panel.show.mock.lastCall![0].onTakeOver
      await expect(service.setBackgroundOnly(false)).rejects.toThrow('during')
      if (origin === 'main') await service.pauseCurrentAction()
      else takeOver()
      await expect(pending.then(response => response.json())).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('outcome is unknown'),
      })
      const before = panel.show.mock.calls.length
      capture.resolve({ image: 'expired' })
      await expect(service.resume()).rejects.toThrow('stopping')
      finish.resolve({ isError: false })
      await vi.waitFor(async () =>
        expect(await service.status()).toMatchObject({ paused: true, currentTool: null })
      )
      await expect(call(request).then(response => response.json())).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('paused'),
      })
      expect(panel.show).toHaveBeenCalledTimes(before)
      expect(mocks.callTool).toHaveBeenCalledOnce()
      await service.resume()
      await expect(service.pauseCurrentAction()).rejects.toThrow('No active')
      takeOver()
      expect(await service.status()).toMatchObject({ paused: false })
      for (const backgroundOnly of [false, true, false, true]) {
        await service.setBackgroundOnly(backgroundOnly)
        await service.setPreviewEnabled(!backgroundOnly)
        await expect(call(request).then(response => response.json())).resolves.toMatchObject({
          ok: true,
        })
        expect(mocks.callTool.mock.lastCall![2].backgroundOnly).toBe(backgroundOnly)
      }
      await service.setBackgroundOnly(false)
      await service.setEnabled(false)
      expect(await service.setEnabled(true)).toMatchObject({
        paused: false,
        backgroundOnly: true,
        previewEnabled: true,
      })
    }
  )

  test('publishes CUA tools and calls them through the private bridge', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')

    await expect(service.setEnabled(true)).resolves.toMatchObject({
      enabled: true,
      running: true,
    })
    const runtime = JSON.parse(
      await readFile(join(executorHome, 'runtime/computer-use-bridge.json'), 'utf8')
    ) as { address: string; token: string }
    const toolsResponse = await fetch(`http://${runtime.address}/computer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'listTools' }),
    })
    await expect(toolsResponse.json()).resolves.toMatchObject({
      ok: true,
      data: [{ name: 'list_apps' }],
    })

    const callResponse = await fetch(`http://${runtime.address}/computer`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'callTool', name: 'list_apps', arguments: {} }),
    })
    await expect(callResponse.json()).resolves.toMatchObject({
      ok: true,
      data: { text: 'Apps listed' },
    })
    expect(mocks.callTool).toHaveBeenCalledWith(
      'list_apps',
      '{}',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    await service.stop()
    expect(mocks.shutdown).toHaveBeenCalledOnce()
  })

  test('opens macOS control settings and starts only after permission is granted', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-permissions-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')
    const main = { isFocused: vi.fn(() => true), isDestroyed: () => false }
    await expect(service.requestPermissions(main)).rejects.toThrow('unavailable')
    mocks.currentPermissions.mockReturnValue({
      accessibility: false,
      screenRecording: true,
    })

    await expect(service.setEnabled(true)).resolves.toMatchObject({
      enabled: true,
      running: false,
    })
    main.isFocused.mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(service.requestPermissions(main)).rejects.toThrow('focused')
    expect(mocks.requestPermissions).not.toHaveBeenCalled()
    mocks.requestPermissions.mockReturnValueOnce({ accessibility: true, screenRecording: true })
    const request = service.requestPermissions(main)
    await expect(service.requestPermissions(main)).rejects.toThrow('unavailable')
    await request
    expect(mocks.create).not.toHaveBeenCalled()
    mocks.openExternal.mockRejectedValueOnce(new Error('System Settings unavailable'))
    await expect(service.openAccessibilitySettings()).rejects.toThrow('System Settings unavailable')
    await service.openAccessibilitySettings()
    expect(mocks.openExternal).toHaveBeenLastCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
    )
    await expect(service.status()).resolves.toMatchObject({
      accessibilityPermissionGranted: false,
      screenRecordingPermissionGranted: true,
      running: false,
    })
    mocks.currentPermissions.mockReturnValue({
      accessibility: true,
      screenRecording: true,
    })

    await expect(service.status()).resolves.toMatchObject({
      enabled: true,
      running: true,
    })
    expect(mocks.requestPermissions).toHaveBeenCalledOnce()
    await service.stop()
  })

  test('reveals only the current macOS app bundle and exposes only its name', async () => {
    const serviceFor = (executable: string, platform: NodeJS.Platform = 'darwin') => {
      const original = process.execPath
      try {
        process.execPath = executable
        return new ComputerUseService(tmpdir(), platform)
      } finally {
        process.execPath = original
      }
    }
    const app = '/private/Test App.app'
    const executable = app + '/Contents/MacOS/Test App'
    const service = serviceFor(executable)
    const main = { isFocused: () => true, isDestroyed: () => false }
    const status = await service.status()
    expect(status.permissionAppName).toBe('Test App.app')
    expect(JSON.stringify(status)).not.toContain('/private/')
    expect(() => service.revealPermissionApp({ ...main, isFocused: () => false })).toThrow(
      'focused'
    )
    for (const other of [serviceFor('/bin/node'), serviceFor(executable, 'linux')]) {
      expect((await other.status()).permissionAppName).toBeUndefined()
      expect(() => other.revealPermissionApp(main)).toThrow('unavailable')
      expect(() => other.copyPermissionAppPath(main)).toThrow('unavailable')
    }
    expect(() => service.copyPermissionAppPath({ ...main, isFocused: () => false })).toThrow(
      'focused'
    )
    service.copyPermissionAppPath(main)
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(app)
    service.revealPermissionApp(main)
    expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith(app)
  })

  test('revalidates the focused host and cancels a preview check on disable', async () => {
    const { service, call } = await openBridge()
    const main = {
      isFocused: vi.fn(() => true),
      isDestroyed: () => false,
      getMediaSourceId: vi.fn(() => 'window:46:0'),
    }
    main.isFocused.mockReturnValueOnce(false)
    await expect(service.verifyPreview(main)).rejects.toThrow('focused')
    mocks.currentPermissions.mockReturnValueOnce({ accessibility: true, screenRecording: false })
    await expect(service.verifyPreview(main)).rejects.toThrow('permissions')
    expect(mocks.verifyPreview).not.toHaveBeenCalled()
    const done = Promise.withResolvers<void>()
    mocks.verifyPreview.mockImplementationOnce(async (target, signal) => {
      expect(target()).toEqual({ pid: process.pid, window_id: 46 })
      main.getMediaSourceId.mockReturnValueOnce('window:47:0')
      expect(target).toThrow('window changed')
      await done.promise
      expect(signal.aborted).toBe(true)
    })
    const active = service.verifyPreview(main)
    await vi.waitFor(() => expect(mocks.verifyPreview).toHaveBeenCalledOnce())
    await expect(service.verifyPreview(main)).rejects.toThrow('unavailable')
    await expect(
      call({ action: 'callTool', name: 'list_apps' }).then(r => r.json())
    ).resolves.toMatchObject({ ok: false })
    await service.setPreviewEnabled(false)
    await service.setPreviewEnabled(true)
    done.resolve()
    await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.preview).not.toHaveBeenCalled()
    await expect(service.verifyPreview(main)).resolves.toBe('foreground-only')
    expect(mocks.preview).toHaveBeenCalledExactlyOnceWith(
      { pid: process.pid, window_id: 46 },
      expect.any(AbortSignal)
    )
    mocks.preview.mockResolvedValueOnce({ image: 'private frame' })
    await expect(service.verifyPreview(main)).resolves.toBe('ready')
    const background = Promise.withResolvers<{ image: string }>()
    mocks.preview.mockReturnValueOnce(background.promise)
    const checking = service.verifyPreview(main)
    await vi.waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(3))
    const cancelled = expect(checking).rejects.toMatchObject({ name: 'AbortError' })
    await service.setPreviewEnabled(false)
    await cancelled
    expect(mocks.preview.mock.lastCall?.[1].aborted).toBe(true)
    await service.setPreviewEnabled(true)
    await expect(service.verifyPreview(main)).rejects.toThrow('unavailable')
    await expect(
      call({ action: 'callTool', name: 'list_apps' }).then(r => r.json())
    ).resolves.toMatchObject({ ok: false })
    background.resolve({ image: 'expired' })
    await background.promise
    await expect(service.verifyPreview(main)).resolves.toBe('foreground-only')
  })

  test('removes a stale bridge record while waiting for macOS permissions', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-stale-'))
    directories.push(executorHome)
    const runtimePath = join(executorHome, 'runtime/computer-use-bridge.json')
    await mkdir(join(executorHome, 'runtime'))
    await writeFile(runtimePath, '{"address":"127.0.0.1:1","token":"stale"}\n')
    mocks.currentPermissions.mockReturnValue({
      accessibility: false,
      screenRecording: true,
    })
    const service = new ComputerUseService(executorHome, 'darwin')

    await expect(service.setEnabled(true)).resolves.toMatchObject({
      enabled: true,
      running: false,
    })
    await expect(readFile(runtimePath, 'utf8')).rejects.toThrow()
  })

  test('shuts down a driver when publishing its bridge record fails', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-start-failure-'))
    directories.push(executorHome)
    const runtimePath = join(executorHome, 'runtime/computer-use-bridge.json')
    mocks.currentPermissions.mockImplementationOnce(() => {
      mkdirSync(runtimePath, { recursive: true })
      return { accessibility: true, screenRecording: true }
    })
    const service = new ComputerUseService(executorHome, 'darwin')

    await expect(service.setEnabled(true)).resolves.toMatchObject({
      enabled: true,
      running: false,
      error: expect.any(String),
    })
    expect(mocks.shutdown).toHaveBeenCalledOnce()
  })

  test('keeps the active action visible until it is stopped', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-stop-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')
    mocks.callTool.mockImplementation(
      (_name: string, _arguments: string, options: { signal: AbortSignal }): Promise<never> =>
        new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        })
    )
    await service.setEnabled(true)
    const runtime = JSON.parse(
      await readFile(join(executorHome, 'runtime/computer-use-bridge.json'), 'utf8')
    ) as { address: string; token: string }
    const headers = {
      authorization: `Bearer ${runtime.token}`,
      'content-type': 'application/json',
    }

    const actionResponse = fetch(`http://${runtime.address}/computer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'callTool', name: 'click', arguments: {} }),
    })
    await vi.waitFor(async () => {
      await expect(service.status()).resolves.toMatchObject({ currentTool: 'click' })
    })
    await fetch(`http://${runtime.address}/computer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'listTools' }),
    })
    await expect(service.status()).resolves.toMatchObject({ currentTool: 'click' })

    await service.stopCurrentAction()
    await expect(actionResponse.then(response => response.json())).resolves.toMatchObject({
      ok: false,
      error: 'Computer use action stopped by user; action outcome is unknown',
    })
    await expect(service.status()).resolves.toMatchObject({ currentTool: null })
    await service.stop()
  })

  test('removes a crashed bridge and requires explicit re-enable without replaying actions', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-crash-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')
    const runtimePath = join(executorHome, 'runtime/computer-use-bridge.json')
    await service.setEnabled(true)
    const onExit = mocks.create.mock.calls[0][0] as (error: Error) => void
    onExit(new Error('Computer use driver exited (5); action outcome is unknown'))

    await vi.waitFor(async () => {
      await expect(service.status()).resolves.toMatchObject({
        enabled: true,
        running: false,
        error: expect.stringContaining('action outcome is unknown'),
      })
      await expect(readFile(runtimePath, 'utf8')).rejects.toThrow()
    })
    await service.status()
    expect(mocks.create).toHaveBeenCalledOnce()
    expect(mocks.callTool).not.toHaveBeenCalled()

    await expect(service.setEnabled(true)).resolves.toMatchObject({ running: true, error: null })
    expect(mocks.create).toHaveBeenCalledTimes(2)
    await service.stop()
  })

  test('lazy startup preserves an explicitly enabled generation after its driver crashes', async () => {
    const { service } = await openBridge()
    const onExit = mocks.create.mock.calls[0][0] as (error: Error) => void
    onExit(new Error('Computer use driver exited (SIGKILL); action outcome is unknown'))
    await expect(service.status()).resolves.toMatchObject({
      enabled: true,
      running: false,
      error: expect.stringContaining('SIGKILL'),
    })

    await restoreComputerUseAfterStartup({
      isShuttingDown: () => false,
      readPreferences: async () => ({ computerUseEnabled: true }),
      setEnabled: enabled => service.restoreEnabled(enabled),
    })

    await expect(service.status()).resolves.toMatchObject({
      enabled: true,
      running: false,
      error: expect.stringContaining('SIGKILL'),
    })
    expect(mocks.create).toHaveBeenCalledOnce()
  })

  test('lazy startup initializes an untouched service from its enabled preference', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-startup-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')
    services.push(service)

    await restoreComputerUseAfterStartup({
      isShuttingDown: () => false,
      readPreferences: async () => ({ computerUseEnabled: true }),
      setEnabled: enabled => service.restoreEnabled(enabled),
    })

    await expect(service.status()).resolves.toMatchObject({
      enabled: true,
      running: true,
      error: null,
    })
    expect(mocks.create).toHaveBeenCalledOnce()
  })

  test('lazy startup cannot apply stale enabled preferences after the user disables computer use', async () => {
    const { service } = await openBridge()
    let finishRead!: (preferences: { computerUseEnabled: boolean }) => void
    const read = new Promise<{ computerUseEnabled: boolean }>(resolve => {
      finishRead = resolve
    })
    const restoring = restoreComputerUseAfterStartup({
      isShuttingDown: () => false,
      readPreferences: () => read,
      setEnabled: enabled => service.restoreEnabled(enabled),
    })
    await service.setEnabled(false)
    finishRead({ computerUseEnabled: true })
    await restoring

    await expect(service.status()).resolves.toMatchObject({
      enabled: false,
      running: false,
    })
    expect(mocks.create).toHaveBeenCalledOnce()
  })

  test('an explicit disable waits for in-flight startup and remains the final service state', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-startup-order-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')
    services.push(service)
    let finishStartup!: () => void
    const ready = new Promise<void>(resolve => {
      finishStartup = resolve
    })
    mocks.create.mockImplementationOnce(async () => {
      await ready
      return {
        callTool: mocks.callTool,
        listToolsJson: mocks.listToolsJson,
        shutdown: mocks.shutdown,
      }
    })
    const restoring = service.restoreEnabled(true)
    try {
      await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce())
      const disabling = service.setEnabled(false)
      expect(mocks.shutdown).not.toHaveBeenCalled()
      finishStartup()
      await restoring
      await disabling
      await expect(service.status()).resolves.toMatchObject({ enabled: false, running: false })
      await expect(
        readFile(join(executorHome, 'runtime/computer-use-bridge.json'), 'utf8')
      ).rejects.toThrow()
      expect(mocks.shutdown).toHaveBeenCalledOnce()
    } finally {
      finishStartup()
    }
  })

  test('waits for the failed native generation to stop before creating a replacement', async () => {
    const { service } = await openBridge()
    let finish!: () => void
    const pendingShutdown = new Promise<void>(resolve => {
      finish = resolve
    })
    mocks.shutdown.mockReturnValueOnce(pendingShutdown)
    const onExit = mocks.create.mock.calls[0][0] as (error: Error) => void
    onExit(new Error('Native worker cancellation timed out; action outcome is unknown'))
    await vi.waitFor(() => expect(mocks.shutdown).toHaveBeenCalledOnce())
    const restarted = service.setEnabled(true)
    expect(mocks.create).toHaveBeenCalledOnce()
    finish()
    await expect(restarted).resolves.toMatchObject({ enabled: true, running: true })
    expect(mocks.create).toHaveBeenCalledTimes(2)
    expect(mocks.callTool).not.toHaveBeenCalled()
  })

  test('ignores exit notifications belonging to a stopped generation', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-generation-'))
    directories.push(executorHome)
    const service = new ComputerUseService(executorHome, 'darwin')
    await service.setEnabled(true)
    const onExit = mocks.create.mock.calls[0][0] as (error: Error) => void
    await service.setEnabled(false)
    mocks.create.mockReturnValue({
      callTool: mocks.callTool,
      listToolsJson: mocks.listToolsJson,
      shutdown: mocks.shutdown,
    })
    await service.setEnabled(true)
    onExit(new Error('Old driver exited'))
    // Drain the service operation queue before checking the new generation.
    await service.setEnabled(true)
    await expect(service.status()).resolves.toMatchObject({ running: true, error: null })
    await service.stop()
  })

  test('handles a driver exit during creation before the driver is assigned', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-computer-use-early-exit-'))
    directories.push(executorHome)
    mocks.create.mockImplementationOnce((onExit: (error: Error) => void) => {
      const error = new Error('Driver exited before readiness')
      onExit(error)
      return Promise.reject(error)
    })
    const service = new ComputerUseService(executorHome, 'darwin')
    await expect(service.setEnabled(true)).resolves.toMatchObject({
      running: false,
      error: 'Driver exited before readiness',
    })
    await expect(service.status()).resolves.toMatchObject({
      running: false,
      error: 'Driver exited before readiness',
    })
    expect(mocks.create).toHaveBeenCalledOnce()
    await service.stop()
  })

  test('times out the client but retains admission until the SDK call settles', async () => {
    let finish!: () => void
    let signal!: AbortSignal
    const pending = new Promise<void>(resolve => {
      finish = resolve
    })
    mocks.callTool.mockImplementationOnce(async (_name, _arguments, options) => {
      signal = options.signal
      await pending
      return { text: 'late result', images: [], isError: false }
    })
    const { service, call } = await openBridge(30)
    const response = await call({ action: 'callTool', name: 'start_session' })
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: 'Computer use start_session timed out after 30ms; action outcome is unknown',
    })
    expect(signal.aborted).toBe(true)
    await expect(service.status()).resolves.toMatchObject({ currentTool: 'start_session' })
    await expect(
      call({ action: 'callTool', name: 'click' }).then(response => response.json())
    ).resolves.toMatchObject({ ok: false, error: 'Another computer use action is already running' })
    expect(mocks.callTool).toHaveBeenCalledOnce()
    finish()
    await vi.waitFor(async () => {
      await expect(service.status()).resolves.toMatchObject({ currentTool: null })
    })
    await expect(
      call({ action: 'callTool', name: 'list_apps' }).then(response => response.json())
    ).resolves.toMatchObject({ ok: true, data: { text: 'Apps listed' } })
  })

  test.each(['callTool', 'listTools'])(
    'cancels %s when the HTTP client disconnects',
    async action => {
      let signal!: AbortSignal
      const pending = (_name: unknown, _arguments: unknown, options: { signal: AbortSignal }) => {
        signal = options.signal
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      if (action === 'callTool') mocks.callTool.mockImplementationOnce(pending)
      else mocks.listToolsJson.mockImplementationOnce(options => pending(null, null, options))
      const { service, call } = await openBridge()
      const controller = new AbortController()
      const response = call({ action, name: 'list_apps' }, controller.signal)
      const rejected = expect(response).rejects.toThrow()
      await vi.waitFor(() => expect(signal).toBeDefined())
      controller.abort()
      await rejected
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      await vi.waitFor(async () => {
        await expect(service.status()).resolves.toMatchObject({ currentTool: null })
      })
      await expect(
        call({ action: 'listTools' }).then(response => response.json())
      ).resolves.toMatchObject({ ok: true })
    }
  )

  test('disabling computer use cancels pending tool discovery before shutting down', async () => {
    let signal!: AbortSignal
    mocks.listToolsJson.mockImplementationOnce(options => {
      signal = options.signal
      return new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const { service, call } = await openBridge()
    const discovery = call({ action: 'listTools' }).then(response => response.json())
    await vi.waitFor(() => expect(signal).toBeDefined())
    await service.setEnabled(false)
    expect(signal.aborted).toBe(true)
    await expect(discovery).resolves.toMatchObject({
      ok: false,
      error: 'Computer use service stopped',
    })
    await expect(service.status()).resolves.toMatchObject({
      enabled: false,
      running: false,
      error: null,
    })
  })
  test('keeps conversation grants isolated and never applies them to sensitive actions', async () => {
    const { service, call, executorHome } = await openBridge()
    const main = { isDestroyed: () => false, isFocused: () => true }
    const a = '00000000-0000-4000-8000-000000000001'
    const b = '00000000-0000-4000-8000-000000000002'
    const id = 'b'.repeat(64)
    mocks.identity.mockResolvedValue([
      { id, name: 'Example', executable: join(tmpdir(), 'Example'), instance: 'first' },
    ])
    mocks.callTool.mockImplementation(async (name, _args, options) => {
      await options.authorize(name, [32], name === 'click' ? 'delete' : undefined)
      return { text: 'ok' }
    })
    const run = (approvalScope?: string, name = 'get_window_state') =>
      call({
        action: 'callTool',
        name,
        approvalScope,
        arguments: { pid: 32, window_id: 1, approvalScope: a },
      }).then(r => r.json())
    const choose = async (decision: 'session' | 'deny', canAllow: boolean) => {
      const prompt = await vi.waitFor(async () => {
        const value = (await service.status()).pendingApp
        expect(value).toBeDefined()
        return value!
      })
      expect(Boolean(prompt.canAllowSession)).toBe(canAllow)
      if (!canAllow) expect(() => service.resolveApp(main, prompt.requestId, 'session')).toThrow()
      service.resolveApp(main, prompt.requestId, decision)
    }
    expect(await run('bad')).toMatchObject({ ok: false })
    for (const reset of ['revoke', 'disconnect']) {
      const initial = run(a)
      await choose('session', true)
      expect(await initial).toMatchObject({ ok: true })
      expect((await service.listApps()).apps).toEqual([])
      expect(await run(a)).toMatchObject({ ok: true })
      for (const [scope, name] of [
        [b, 'get_window_state'],
        [a, 'click'],
        [undefined, 'get_window_state'],
      ]) {
        const pending = run(scope, name)
        await choose('deny', scope === b)
        expect(await pending).toMatchObject({ ok: false })
      }
      if (reset === 'revoke') await service.revokeApp(main, id)
      else {
        await service.setEnabled(false)
        await service.setEnabled(true)
        // The old bridge has been retired. The same scope now needs a fresh decision.
        const runtime = JSON.parse(
          await readFile(join(executorHome, 'runtime/computer-use-bridge.json'), 'utf8')
        )
        const pending = fetch('http://' + runtime.address + '/computer', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + runtime.token },
          body: JSON.stringify({ action: 'callTool', name: 'get_window_state', approvalScope: a }),
        })
        await choose('deny', true)
        expect(await (await pending).json()).toMatchObject({ ok: false })
      }
    }
  })

  test('scopes app decisions to focused, live requests and stops access on revocation', async () => {
    const { service, call } = await openBridge()
    const main = { isDestroyed: () => false, isFocused: () => true }
    const unfocused = { ...main, isFocused: () => false }
    const grant = { id: 'a'.repeat(64), name: 'Example', executable: join(tmpdir(), 'Example') }
    const image = { ...grant, instance: 'process-1' }
    mocks.identity.mockResolvedValue([image])
    let delivered = 0
    mocks.callTool.mockImplementation(async (name, _args, options) => {
      const pids = name === 'get_desktop_state' ? [] : [32]
      await options.authorize(name, pids)
      if (pids.length) await options.authorize(name, pids)
      delivered++
      return { text: 'ok' }
    })
    const invoke = (name = 'get_window_state') =>
      call({ action: 'callTool', name, arguments: { pid: 32, window_id: 91 } }).then(res =>
        res.json()
      )
    const wait = async () =>
      vi.waitFor(async () => {
        const prompt = (await service.status()).pendingApp
        expect(prompt).toBeDefined()
        return prompt!.requestId
      })
    const before = invoke()
    const stale = await wait()
    expect(() => service.resolveApp(unfocused, stale, 'once')).toThrow('focused')
    await service.stopCurrentAction()
    expect(await before).toMatchObject({ ok: false })
    await vi.waitFor(async () => expect((await service.status()).currentTool).toBeNull())
    const desktop = invoke('get_desktop_state')
    const broad = await wait()
    expect(() => service.resolveApp(main, broad, 'always')).toThrow()
    service.resolveApp(main, broad, 'deny')
    expect(await desktop).toMatchObject({ ok: false })
    const swapped = invoke()
    const changed = await wait()
    mocks.identity.mockResolvedValueOnce([{ ...image, instance: 'process-2' }])
    service.resolveApp(main, changed, 'always')
    expect(await swapped).toMatchObject({ ok: false, error: expect.stringContaining('changed') })
    expect((await service.listApps()).apps).toEqual([])
    expect(delivered).toBe(0)
    for (const decision of ['once', 'always'] as const) {
      const action = invoke()
      const id = await wait()
      expect(() => service.resolveApp(main, stale, 'always')).toThrow()
      service.resolveApp(main, id, decision)
      expect(() => service.resolveApp(main, id, 'always')).toThrow()
      expect(await action).toMatchObject({ ok: true })
      expect((await service.listApps()).apps).toEqual(decision === 'once' ? [] : [grant])
    }
    expect(await invoke()).toMatchObject({ ok: true })
    await expect(service.revokeApp(unfocused, grant.id)).rejects.toThrow('focused')
    expect((await service.listApps()).apps).toEqual([grant])
    await service.revokeApp(main, grant.id)
    expect((await service.listApps()).apps).toEqual([])
    const last = invoke()
    const next = await wait()
    expect(next).not.toBe(stale)
    await service.setEnabled(false)
    expect(() => service.resolveApp(main, next, 'always')).toThrow()
    expect(await last).toMatchObject({ ok: false })
    expect(delivered).toBe(3)
  })

  test.runIf(process.platform === 'darwin')(
    'binds a plain launch to its installed executable and keeps broad launches one-time',
    async () => {
      const { service, call } = await openBridge()
      const main = { isDestroyed: () => false, isFocused: () => true }
      const input = {
        bundle_id: 'com.apple.Safari',
        urls: ['https://example.com'],
        session: 'probe',
      }
      const launch = (args: object) =>
        call({ action: 'callTool', name: 'launch_app', arguments: args }).then(r => r.json())
      const delivered: Record<string, unknown>[] = []
      const prompt = async () =>
        vi.waitFor(
          async () => {
            const pending = (await service.status()).pendingApp
            expect(pending).toBeDefined()
            return pending!
          },
          { timeout: 5000 }
        )
      mocks.callTool.mockImplementation(async (name, json, options) => {
        await options.authorize(name, name === 'launch_app' ? [] : [32])
        delivered.push(JSON.parse(json))
        return { text: 'ok' }
      })
      for (const decision of ['once', 'always'] as const) {
        const action = launch(input)
        const pending = await prompt()
        expect(pending).toMatchObject({ name: 'Safari', canRemember: true, tool: 'launch_app' })
        service.resolveApp(main, pending.requestId, decision)
        expect(await action).toMatchObject({ ok: true })
        expect((await service.listApps()).apps).toHaveLength(decision === 'once' ? 0 : 1)
      }
      const [grant] = (await service.listApps()).apps
      const identity = await identifyExecutable(grant.executable, 'darwin')
      expect(identity).toEqual(grant)
      mocks.identity.mockResolvedValue([{ ...identity, instance: '32:1' }])
      expect(
        await (
          await call({
            action: 'callTool',
            name: 'get_window_state',
            arguments: { pid: 32, window_id: 91 },
          })
        ).json()
      ).toMatchObject({ ok: true })
      for (const name of ['Safari', '/Applications/Safari.app']) {
        expect(await launch({ name, urls: input.urls, session: input.session })).toMatchObject({
          ok: true,
        })
        expect(delivered.at(-1)).toEqual({
          name: grant.executable.split('/Contents/MacOS/')[0],
          urls: ['https://example.com/'],
          session: 'probe',
        })
      }
      for (const extra of [
        { additional_arguments: ['test'] },
        { name: 'Safari' },
        { urls: ['file:///tmp'] },
        { urls: ['https://user@example.com'] },
        { urls: Array(65).fill('https://example.com/') },
        { urls: ['https://example.com/' + 'a'.repeat(32768)] },
        { webkit_inspector_port: 1 },
        { pid: 32 },
      ]) {
        const action = launch({ ...input, ...extra })
        const pending = await prompt()
        expect(pending.canRemember).toBe(false)
        expect(() => service.resolveApp(main, pending.requestId, 'always')).toThrow()
        service.resolveApp(main, pending.requestId, 'deny')
        expect(await action).toMatchObject({ ok: false })
      }
      await service.revokeApp(main, grant.id)
      const action = launch(input)
      const pending = await prompt()
      expect(pending.canRemember).toBe(true)
      service.resolveApp(main, pending.requestId, 'deny')
      expect(await action).toMatchObject({ ok: false })
      expect(delivered).toHaveLength(5)
    },
    15_000
  )

  test('requires a fresh human decision for each sensitive step even after always allowing the app', async () => {
    const { service, call } = await openBridge()
    const main = { isDestroyed: () => false, isFocused: () => true }
    const image = {
      id: 'd'.repeat(64),
      name: 'Example',
      executable: join(tmpdir(), 'Example'),
      instance: '32:1',
    }
    mocks.identity.mockResolvedValue([image])
    let delivered = 0
    mocks.callTool.mockImplementation(async (_name, _args, options) => {
      await options.authorize('get_window_state', [32])
      for (const risk of ['send', 'delete', 'payment']) {
        await options.authorize('click', [32], risk)
        delivered++
      }
      await options.authorize(
        'run_steps',
        [32],
        [
          { risk: 'send', pid: 32, step: { index: 1, total: 4, tool: 'press_key', windowId: 5 } },
          { risk: 'delete', pid: 32, step: { index: 3, total: 4, tool: 'click', windowId: 6 } },
          { risk: 'unverified', pid: 32, step: { index: 4, total: 4, tool: 'click', windowId: 6 } },
        ]
      )
      delivered++
      return { text: 'ok' }
    })
    const action = call({ action: 'callTool', name: 'run_script', arguments: {} }).then(r =>
      r.json()
    )
    const decide = async (risk: string | undefined, decision: 'once' | 'always' | 'deny') => {
      const pending = await vi.waitFor(async () => {
        const prompt = (await service.status()).pendingApp
        expect(prompt).toBeDefined()
        expect(prompt?.risk).toBe(risk)
        return prompt!
      })
      if (risk) {
        expect(pending.name).toBe('Example')
        if (pending.tool === 'run_steps' && risk === 'delete')
          expect(pending.step).toEqual({ index: 3, total: 4, tool: 'click', windowId: 6 })
        expect(() => service.resolveApp(main, pending.requestId, 'always')).toThrow()
      }
      service.resolveApp(main, pending.requestId, decision)
    }
    await decide(undefined, 'always')
    for (const risk of ['send', 'delete', 'payment']) await decide(risk, 'once')
    await decide('send', 'once')
    await decide('delete', 'once')
    await decide('unverified', 'deny')
    expect(await action).toMatchObject({ ok: false })
    expect(delivered).toBe(3)
    expect((await service.listApps()).apps).toHaveLength(1)
  })

  test('keeps a collapsed preview idle while a script waits for a different app and resumes', async () => {
    const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: () => false }
    const { service, call } = await openBridge(90_000, new ComputerUsePreview(panel))
    const main = { isDestroyed: () => false, isFocused: () => true }
    const first = { pid: 35, window_id: 41 },
      second = { pid: 45, window_id: 52 }
    const state = () => panel.show.mock.lastCall![0]
    const resume = Promise.withResolvers<void>()
    const approved = Promise.withResolvers<void>()
    mocks.identity.mockImplementation(async ([pid]) => [
      {
        id: String(pid).repeat(32),
        name: 'Example',
        executable: join(tmpdir(), String(pid), 'Example'),
        instance: String(pid),
      },
    ])
    mocks.callTool.mockImplementationOnce(async (_name, _args, options) => {
      await options.authorize('get_window_state', [first.pid])
      options.onTarget(first)
      state().onToggle()
      await options.authorize('get_window_state', [second.pid])
      options.onTarget(second)
      approved.resolve()
      await resume.promise
      return { text: 'done' }
    })
    const result = call({ action: 'callTool', name: 'run_script' }).then(response =>
      response.json()
    )
    try {
      for (const target of [first, second]) {
        const prompt = await vi.waitFor(async () => {
          const pending = (await service.status()).pendingApp
          expect(pending?.executable).toBe(join(tmpdir(), String(target.pid), 'Example'))
          return pending!
        })
        if (target === second) {
          expect(state().collapsed).toBe(true)
          expect(state().image).toBeUndefined()
        }
        service.resolveApp(main, prompt.requestId, 'once')
      }
      await approved.promise
      expect(state().collapsed).toBe(true)
      expect(mocks.preview).toHaveBeenCalledTimes(1)
      state().onToggle()
      await vi.waitFor(() => expect(mocks.preview).toHaveBeenLastCalledWith(second))
    } finally {
      resume.resolve()
    }
    expect(await result).toMatchObject({ ok: true })
  })

  test('does not load the native helper on unsupported macOS versions', async () => {
    const home = await mkdtemp(join(tmpdir(), 'desktop-disabled-'))
    directories.push(home)
    const service = new ComputerUseService(
      home,
      'darwin',
      undefined,
      undefined,
      undefined,
      undefined,
      () => '12.7'
    )
    services.push(service)
    expect(await service.restoreEnabled(true)).toMatchObject({
      supported: false,
      enabled: false,
      running: false,
      macPermissionMode: 'unsupported',
    })
    expect(mocks.currentPermissions).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
  })
})
