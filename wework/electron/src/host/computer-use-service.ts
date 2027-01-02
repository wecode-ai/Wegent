import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix } from 'node:path'
import { clipboard, shell, type BrowserWindow } from 'electron'
import { macosApplication } from '../runtime/macos-installation-paths.js'
import { ComputerUseConsent, type AppPrompt, type Decision } from './computer-use-consent.js'
import { prepareAppLaunch } from './computer-use-launch.js'
import { macPermissionMode, type MacPermissionMode } from './computer-use-macos.js'
import { verifyWindowsPreview } from './computer-use-windows.js'
import { ComputerUseDriverProcess } from './computer-use-driver-process.js'
import type { ComputerUseGuide } from './computer-use-guide.js'
import type { ComputerUsePreview } from './computer-use-preview.js'
import { hostWindowTarget, type DesktopWindow } from './computer-use-delivery.js'
import {
  openMacOsAccessibilitySettings,
  openMacOsScreenRecordingSettings,
  requestMacOsPermissions,
} from './macos-permission-settings.js'

const RUNTIME_FILE = 'computer-use-bridge.json'
const MAX_BODY_BYTES = 8 * 1024 * 1024
type HostWindow = Pick<BrowserWindow, 'isDestroyed' | 'isFocused'>

function requireFocusedWindow(main: HostWindow) {
  if (main.isDestroyed() || !main.isFocused()) throw new Error('The workbench must be focused')
}

interface PermissionStatus {
  accessibility: boolean
  screenRecording: boolean
}

export interface ComputerUseStatus {
  isWindows?: boolean
  macPermissionMode?: MacPermissionMode
  pendingApp?: AppPrompt
  accessRevision?: number
  supported: boolean
  requiresPermissions: boolean
  permissionAppName?: string
  enabled: boolean
  running: boolean
  accessibilityPermissionGranted: boolean
  screenRecordingPermissionGranted: boolean
  currentTool: string | null
  backgroundOnly: boolean
  previewEnabled: boolean
  paused: boolean
  error: string | null
}

export class ComputerUseService {
  private readonly mode?: MacPermissionMode
  private readonly consent?: ComputerUseConsent
  private driver: ComputerUseDriverProcess | null = null
  private driverFailed = false
  private server: Server | null = null
  private runtimePath: string | null = null
  private currentTool: string | null = null
  private currentActionController: AbortController | null = null
  private readonly operationControllers = new Set<AbortController>()
  private error: string | null = null
  private enabled = false
  private backgroundOnly = true
  private previewEnabled = true
  private readonly permissionApp?: string
  private requestingPermissions = false
  private previewCheck?: AbortController
  private checkingDriver?: ComputerUseDriverProcess
  private refreshPreview?: () => void
  private paused = false
  private controlEpoch = 0
  private initialized = false
  private operation = Promise.resolve()
  private nextOperationId = 0

  /** Keep the host deadline below the MCP client's 120-second HTTP budget. */
  constructor(
    private readonly executorHome: string,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly operationTimeoutMs = 90_000,
    private readonly notify: (
      currentTool: string | null,
      paused: boolean,
      pendingApp?: AppPrompt
    ) => void = () => {},
    private readonly preview?: ComputerUsePreview,
    private readonly guide?: Pick<ComputerUseGuide, 'open' | 'close'>,
    systemVersion: () => string = () => process.getSystemVersion()
  ) {
    if (platform === 'darwin') {
      try {
        this.mode = macPermissionMode(systemVersion())
      } catch (error) {
        this.mode = 'unsupported'
        this.error = errorMessage(error)
      }
    }
    if (platform === 'darwin' || platform === 'win32') {
      this.consent = new ComputerUseConsent(executorHome, platform, () =>
        this.notify(this.currentTool, this.paused, this.consent?.pending)
      )
    }
    if (platform === 'darwin' && posix.dirname(process.execPath).endsWith('.app/Contents/MacOS')) {
      this.permissionApp = macosApplication(process.execPath)
    }
  }

  private get supported() {
    return this.mode !== 'unsupported' && isSupportedPlatform(this.platform)
  }

  listApps(after?: string) {
    if (!this.consent) throw new Error('App access is unavailable')
    return this.consent.list(after)
  }

  resolveApp(main: HostWindow, id: string, decision: Decision) {
    if (
      !this.consent ||
      !this.enabled ||
      !this.currentActionController ||
      this.currentActionController.signal.aborted
    )
      throw new Error('App access request expired')
    if (decision !== 'deny') requireFocusedWindow(main)
    this.consent.resolve(id, decision)
  }

  async revokeApp(main: HostWindow, id: string) {
    if (!this.consent) throw new Error('App access is unavailable')
    requireFocusedWindow(main)
    this.currentActionController?.abort(new Error('App access revoked'))
    this.preview?.close()
    await this.consent.revoke(id)
    return this.status()
  }

  async status(): Promise<ComputerUseStatus> {
    return this.serial(async () => {
      if (this.enabled && !this.driverFailed && !this.driver && !this.server) {
        await this.start()
      }
      return this.snapshot()
    })
  }

  private async snapshot(): Promise<ComputerUseStatus> {
    const permissions = await this.permissions()
    return {
      supported: this.supported,
      isWindows: this.platform === 'win32',
      macPermissionMode: this.mode,
      accessRevision: this.consent?.revision,
      pendingApp: this.consent?.pending,
      requiresPermissions: this.platform === 'darwin',
      ...(this.permissionApp ? { permissionAppName: basename(this.permissionApp) } : {}),
      enabled: this.enabled,
      running: Boolean(this.driver && this.server),
      accessibilityPermissionGranted: permissions.accessibility,
      screenRecordingPermissionGranted: permissions.screenRecording,
      currentTool: this.currentTool,
      backgroundOnly: this.backgroundOnly,
      previewEnabled: this.previewEnabled,
      paused: this.paused,
      error: this.error,
    }
  }

  setEnabled(enabled: boolean): Promise<ComputerUseStatus> {
    return this.serial(async () => {
      this.initialized = true
      return this.applyEnabled(enabled)
    })
  }

  /** Lazy startup must not overwrite an earlier user choice or restart its failed driver. */
  restoreEnabled(enabled: boolean): Promise<ComputerUseStatus> {
    return this.serial(async () => {
      if (this.initialized) return this.snapshot()
      this.initialized = true
      return this.applyEnabled(enabled)
    })
  }

  private async applyEnabled(enabled: boolean): Promise<ComputerUseStatus> {
    this.enabled = enabled && this.supported
    this.notify(this.currentTool, this.paused, this.enabled ? this.consent?.pending : undefined)
    if (this.enabled) await this.start()
    else await this.stopInternal()
    return this.snapshot()
  }

  closePermissionGuide(): void {
    this.guide?.close()
  }

  async openAccessibilitySettings(): Promise<void> {
    if (this.platform !== 'darwin' || !this.supported) return
    if (this.guide && this.permissionApp)
      return this.guide.open(this.permissionApp, 'accessibility', false)
    await openMacOsAccessibilitySettings()
  }

  async openScreenRecordingSettings(): Promise<void> {
    if (this.platform !== 'darwin' || !this.supported) return
    if (this.guide && this.permissionApp)
      return this.guide.open(this.permissionApp, 'screenRecording', false)
    await openMacOsScreenRecordingSettings()
  }

  private focusedPermissionApp(main: HostWindow): string {
    requireFocusedWindow(main)
    if (!this.permissionApp) throw new Error('The permission app is unavailable')
    return this.permissionApp
  }

  revealPermissionApp(main: HostWindow): void {
    shell.showItemInFolder(this.focusedPermissionApp(main))
  }

  copyPermissionAppPath(main: HostWindow): void {
    clipboard.writeText(this.focusedPermissionApp(main))
  }

  /** A status refresh must never prompt. Only a focused user request may call the native API. */
  async requestPermissions(main: HostWindow): Promise<void> {
    if (this.platform !== 'darwin' || !this.enabled || this.requestingPermissions)
      throw new Error('Permission request unavailable')
    requireFocusedWindow(main)
    const epoch = this.controlEpoch
    this.requestingPermissions = true
    try {
      this.closePermissionGuide()
      const access = await requestMacOsPermissions(() => {
        if (!this.enabled || epoch !== this.controlEpoch)
          throw new Error('Computer use changed during permission request')
        requireFocusedWindow(main)
      })
      if (!this.enabled || epoch !== this.controlEpoch || main.isDestroyed()) return
      if (this.permissionApp && this.guide && (!access.accessibility || !access.screenRecording)) {
        await this.guide.open(
          this.permissionApp,
          access.accessibility ? 'screenRecording' : 'accessibility',
          true
        )
      }
    } finally {
      this.requestingPermissions = false
    }
  }

  /** A foreground Settings gesture checks this host's own window only. */
  async verifyPreview(
    main: HostWindow & Pick<BrowserWindow, 'getMediaSourceId'>
  ): Promise<'ready' | 'foreground-only' | 'windows-declared' | 'windows-undeclared'> {
    const driver = this.driver
    if (
      (this.platform !== 'darwin' && this.platform !== 'win32') ||
      !this.enabled ||
      !driver ||
      !this.previewEnabled ||
      this.paused ||
      this.currentActionController ||
      this.previewCheck ||
      this.checkingDriver === driver
    )
      throw new Error('Preview check unavailable')
    requireFocusedWindow(main)
    const initial = hostWindowTarget(main.getMediaSourceId())
    if (!initial) throw new Error('Workbench window unavailable')
    const check = new AbortController()
    this.previewCheck = check
    const signal = AbortSignal.any([check.signal, AbortSignal.timeout(15_000)])
    const target = () => {
      signal.throwIfAborted()
      requireFocusedWindow(main)
      if (
        this.driver !== driver ||
        hostWindowTarget(main.getMediaSourceId())?.window_id !== initial.window_id
      )
        throw new Error('Workbench window changed')
      return initial
    }
    try {
      const permissions = await this.permissions()
      signal.throwIfAborted()
      if (!permissions.accessibility || !permissions.screenRecording)
        throw new Error('Computer use permissions are required')
      if (this.platform === 'win32') {
        return await verifyWindowsPreview(driver, signal, async () => {
          const frame = await this.checkBackgroundPreview(driver, target(), signal)
          target()
          return Boolean(frame)
        })
      }
      await ComputerUseDriverProcess.verifyPreview(target, signal)
      // The consent worker can capture even when the ordinary no-prompt worker cannot.
      const frame = await this.checkBackgroundPreview(driver, target(), signal)
      target()
      return frame ? 'ready' : 'foreground-only'
    } finally {
      this.previewCheck = undefined
    }
  }

  /** A cancelled read may still be draining. Keep at most one per live worker. */
  private async checkBackgroundPreview(
    driver: ComputerUseDriverProcess,
    target: DesktopWindow,
    signal: AbortSignal
  ) {
    this.checkingDriver = driver
    const capture = driver.preview(target, signal).finally(() => {
      if (this.checkingDriver === driver) this.checkingDriver = undefined
    })
    try {
      return await Promise.race([
        capture,
        new Promise<never>((_, reject) => {
          signal.onabort = () => reject(signal.reason)
        }),
      ])
    } finally {
      signal.onabort = null
    }
  }

  /** Cancel the action without clearing admission before its driver call settles. */
  async stopCurrentAction(): Promise<ComputerUseStatus> {
    this.currentActionController?.abort(new Error('Computer use action stopped by user'))
    this.notify(this.currentTool, this.paused)
    return this.snapshot()
  }

  setBackgroundOnly(enabled: boolean): Promise<ComputerUseStatus> {
    return this.serial(async () => {
      if (!this.enabled || this.currentActionController)
        throw new Error('Cannot switch delivery during a desktop action')
      if (this.backgroundOnly !== enabled) this.controlEpoch++
      this.backgroundOnly = enabled
      return this.snapshot()
    })
  }

  setPreviewEnabled(enabled: boolean): Promise<ComputerUseStatus> {
    return this.serial(async () => {
      if (!this.enabled) throw new Error('Computer use is disabled')
      if (this.previewEnabled !== enabled) {
        this.previewEnabled = enabled
        if (!enabled) {
          this.previewCheck?.abort()
          this.preview?.close()
        }
        this.refreshPreview?.()
      }
      return this.snapshot()
    })
  }

  async pauseCurrentAction(): Promise<ComputerUseStatus> {
    if (!this.enabled || !this.currentActionController) throw new Error('No active desktop action')
    this.takeOver()
    return this.snapshot()
  }

  private takeOver(): void {
    this.previewCheck?.abort()
    this.paused = true
    this.closePermissionGuide()
    this.controlEpoch++
    this.preview?.close()
    this.currentActionController?.abort(new Error('Computer use action stopped by user'))
    this.notify(this.currentTool, true)
  }

  resume(): Promise<ComputerUseStatus> {
    return this.serial(async () => {
      if (!this.enabled || this.currentActionController)
        throw new Error('Computer use is still stopping')
      if (this.paused) {
        this.controlEpoch++
        this.paused = false
        this.notify(null, false)
      }
      return this.snapshot()
    })
  }

  stop(): Promise<void> {
    return this.serial(() => this.stopInternal())
  }

  private async start(): Promise<void> {
    if (this.driver && this.server) return
    this.driverFailed = false
    this.error = null
    const runtimePath = this.runtimeRecordPath()
    let driver: ComputerUseDriverProcess | null = null
    let server: Server | null = null
    try {
      await rm(runtimePath, { force: true })
      if (!this.supported) {
        this.error = `Computer use is not supported on ${this.platform}`
        return
      }
      const permissions = await this.permissions()
      if (!permissions.accessibility || !permissions.screenRecording) return
      const createdDriver = await ComputerUseDriverProcess.create(error => {
        void this.serial(async () => {
          if (!driver || this.driver !== driver) return
          await this.stopInternal()
          this.driverFailed = true
          this.error = error.message
        })
      })
      driver = createdDriver
      const token = randomBytes(32).toString('base64url')
      const createdServer = createServer((request, response) => {
        void this.handleRequest(request, response, token, createdDriver)
      })
      server = createdServer
      await new Promise<void>((resolve, reject) => {
        createdServer.once('error', reject)
        createdServer.listen(0, '127.0.0.1', () => {
          createdServer.off('error', reject)
          resolve()
        })
      })
      const address = createdServer.address()
      if (!address || typeof address === 'string') throw new Error('Computer use address missing')
      await writeRuntimeRecord(runtimePath, {
        schemaVersion: 1,
        pid: process.pid,
        address: `127.0.0.1:${address.port}`,
        token,
        startedAtUnixMs: Date.now(),
      })
      this.driver = createdDriver
      this.server = createdServer
      this.runtimePath = runtimePath
    } catch (error) {
      this.driverFailed = true
      this.error = errorMessage(error)
      await Promise.allSettled([
        rm(runtimePath, { force: true }),
        server ? closeServer(server) : Promise.resolve(),
        driver?.shutdown(),
      ])
    }
  }

  /** Close admission and cancel both tool execution and discovery before shutdown. */
  private async stopInternal(): Promise<void> {
    const driver = this.driver
    const server = this.server
    const runtimePath = this.runtimePath ?? this.runtimeRecordPath()
    this.driver = null
    this.server = null
    this.runtimePath = null
    this.currentTool = null
    this.controlEpoch++
    this.closePermissionGuide()
    this.refreshPreview = undefined
    this.previewCheck?.abort()
    this.preview?.close()
    this.backgroundOnly = this.previewEnabled = true
    this.paused = false
    this.notify(null, false)
    for (const controller of this.operationControllers) {
      controller.abort(new Error('Computer use service stopped'))
    }
    this.currentActionController = null
    this.consent?.stop()
    await Promise.allSettled([
      runtimePath ? rm(runtimePath, { force: true }) : Promise.resolve(),
      server ? closeServer(server) : Promise.resolve(),
      driver?.shutdown(),
    ])
  }

  private async permissions(): Promise<PermissionStatus> {
    if (this.mode === 'unsupported') return { accessibility: false, screenRecording: false }
    if (this.platform !== 'darwin') {
      const supported = isSupportedPlatform(this.platform)
      return { accessibility: supported, screenRecording: supported }
    }
    try {
      const { currentMacOsPermissionStatus } = await import('@trycua/cua-driver')
      return currentMacOsPermissionStatus()
    } catch (error) {
      this.error = errorMessage(error)
      return { accessibility: false, screenRecording: false }
    }
  }

  /** Authenticate bridge operations and retain single-action admission through cancellation. */
  private async handleRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
    token: string,
    driver: ComputerUseDriverProcess
  ): Promise<void> {
    response.setHeader('content-type', 'application/json')
    if (request.headers.authorization !== `Bearer ${token}`) {
      writeResponse(response, 401, { ok: false, error: 'Unauthorized computer use request' })
      return
    }
    if (request.method !== 'POST' || request.url !== '/computer') {
      writeResponse(response, 404, { ok: false, error: 'Unknown computer use endpoint' })
      return
    }
    let actionController: AbortController | null = null
    try {
      const epoch = this.controlEpoch
      const body = await readJsonBody(request)
      if (!this.enabled || this.driver !== driver || epoch !== this.controlEpoch)
        throw new Error('Computer use control changed during request')
      if (body.action === 'listTools') {
        const catalog = JSON.parse(
          await this.runOperation('listTools', response, signal => driver.listToolsJson({ signal }))
        ) as { tools?: unknown }
        if (!Array.isArray(catalog.tools)) throw new Error('CUA tool catalog is invalid')
        writeResponse(response, 200, { ok: true, data: catalog.tools })
        return
      }
      if (body.action !== 'callTool' || typeof body.name !== 'string') {
        throw new Error('Invalid computer use action')
      }
      if (this.paused) throw new Error('Computer use paused by user. Wait for the user to resume.')
      if (this.currentActionController || this.previewCheck || this.checkingDriver === driver) {
        throw new Error('Another computer use action is already running')
      }
      const scope = body.approvalScope
      if (
        scope !== undefined &&
        (typeof scope !== 'string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(scope))
      )
        throw new Error('Invalid computer use approval scope')
      this.currentTool = body.name
      this.notify(this.currentTool, this.paused)
      this.error = null
      const controller = new AbortController()
      actionController = controller
      this.currentActionController = controller
      const result = await this.runOperation(
        body.name,
        response,
        signal => this.callTool(driver, body.name as string, body.arguments ?? {}, signal, scope),
        controller
      )
      if (
        body.name === 'list_windows' &&
        (body.arguments as { pid?: unknown })?.pid === process.pid
      )
        logHostWindowDiscovery(result)
      writeResponse(response, 200, { ok: true, data: result })
    } catch (error) {
      const message = errorMessage(error)
      if (this.driver === driver) this.error = message
      writeResponse(response, 200, { ok: false, error: message })
    } finally {
      if (actionController && this.currentActionController === actionController) {
        this.currentActionController = null
        this.currentTool = null
        this.notify(null, this.paused)
      }
    }
  }

  private async callTool(
    driver: ComputerUseDriverProcess,
    name: string,
    args: unknown,
    signal: AbortSignal,
    approvalScope?: string
  ) {
    const launch =
      name === 'launch_app' && this.consent
        ? await prepareAppLaunch(args, this.platform, signal)
        : undefined
    signal.throwIfAborted()
    let action: ReturnType<ComputerUsePreview['begin']> | undefined
    let latest: DesktopWindow | undefined
    const close = () => {
      if (this.driver === driver) this.preview?.close()
    }
    const onTarget = (target?: DesktopWindow) => {
      latest = target
      if (signal.aborted || !this.previewEnabled || this.driver !== driver || !this.preview) return
      if (!target && !action) {
        close()
        return
      }
      action ??= this.preview.begin(
        name,
        window => driver.preview(window),
        () => this.takeOver()
      )
      action.target(target)
    }
    const refresh = () => {
      action = undefined
      onTarget(latest)
    }
    const scope = new AbortController()
    // Drop the previous frame while waiting, preserving the user's collapsed panel.
    const authorize = this.consent?.forAction(
      AbortSignal.any([signal, scope.signal]),
      () => onTarget(),
      launch,
      approvalScope
    )
    this.refreshPreview = refresh
    signal.addEventListener('abort', close, { once: true })
    try {
      const result = await driver.callTool(name, JSON.stringify(launch?.args ?? args), {
        signal,
        authorize,
        approvalScope,
        backgroundOnly: this.backgroundOnly,
        onTarget: this.preview ? onTarget : undefined,
      })
      if (result.isError) close()
      else action?.finish()
      return result
    } catch (error) {
      close()
      throw error
    } finally {
      scope.abort()
      if (this.refreshPreview === refresh) this.refreshPreview = undefined
      signal.removeEventListener('abort', close)
    }
  }

  /** Bind a driver operation to its HTTP connection, deadline, and owning generation. */
  private async runOperation<Result>(
    name: string,
    response: import('node:http').ServerResponse,
    operation: (signal: AbortSignal) => Promise<Result>,
    actionController?: AbortController
  ): Promise<Result> {
    const controller = actionController ?? new AbortController()
    const driver = this.driver
    let operationStarted = false
    const startedAt = Date.now()
    const operationId = ++this.nextOperationId
    this.operationControllers.add(controller)
    const log = (stage: string): void => {
      console.info('[computer-use]', {
        operationId,
        pid: process.pid,
        nativePid: driver?.pid,
        tool: name,
        stage,
        elapsedMs: Date.now() - startedAt,
      })
    }
    /** A normally completed response must not cancel the completed driver call. */
    const disconnected = (): void => {
      if (!response.writableFinished) {
        controller.abort(new Error('Computer use client disconnected'))
      }
    }
    /** Cancellation cannot prove that a dispatched action had no native side effects. */
    const cancellationMessage = (): string => {
      const reason = errorMessage(controller.signal.reason)
      return actionController && operationStarted ? `${reason}; action outcome is unknown` : reason
    }
    /** Reply promptly while keeping shutdown errors out of a newer driver generation. */
    const aborted = (): void => {
      log('cancelled')
      const message = cancellationMessage()
      if (this.driver === driver) this.error = message
      writeResponse(response, 200, { ok: false, error: message })
    }
    response.once('close', disconnected)
    controller.signal.addEventListener('abort', aborted, { once: true })
    const timeout = setTimeout(() => {
      controller.abort(
        new Error(`Computer use ${name} timed out after ${this.operationTimeoutMs}ms`)
      )
    }, this.operationTimeoutMs)
    timeout.unref()
    log('started')
    try {
      if (response.destroyed) disconnected()
      controller.signal.throwIfAborted()
      operationStarted = true
      const result = await operation(controller.signal)
      controller.signal.throwIfAborted()
      log('completed')
      return result
    } catch (error) {
      log('failed')
      throw controller.signal.aborted ? new Error(cancellationMessage(), { cause: error }) : error
    } finally {
      this.operationControllers.delete(controller)
      clearTimeout(timeout)
      response.off('close', disconnected)
      controller.signal.removeEventListener('abort', aborted)
    }
  }

  private serial<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.operation.then(operation, operation)
    this.operation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private runtimeRecordPath(): string {
    return join(this.executorHome, 'runtime', RUNTIME_FILE)
  }
}

/** Window geometry only: never retain titles, screenshots or other applications. */
function logHostWindowDiscovery(result: unknown): void {
  if (!result || typeof result !== 'object' || !('structuredJson' in result)) return
  try {
    const { windows } = JSON.parse(String(result.structuredJson)) as {
      windows?: Array<{ pid: number; window_id: number; bounds: unknown }>
    }
    console.info(
      '[computer-use] Host window discovery ' +
        JSON.stringify({
          pid: process.pid,
          windows: windows
            ?.filter(window => window.pid === process.pid)
            .map(window => ({
              windowId: window.window_id,
              bounds: window.bounds,
            })),
        })
    )
  } catch {
    console.warn('[computer-use] Host window discovery geometry unavailable')
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()))
}

async function readJsonBody(
  request: import('node:http').IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('Computer use request is too large')
    chunks.push(buffer)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Computer use request must be an object')
  }
  return value as Record<string, unknown>
}

async function writeRuntimeRecord(path: string, record: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  await rename(temporary, path)
  await chmod(path, 0o600)
}

/** Ignore replies after cancellation or disconnection has already ended the response. */
function writeResponse(
  response: import('node:http').ServerResponse,
  status: number,
  body: Record<string, unknown>
): void {
  if (response.destroyed || response.writableEnded) return
  response.statusCode = status
  response.end(JSON.stringify(body))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isSupportedPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32'
}
