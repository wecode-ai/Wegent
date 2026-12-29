import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { WebContents } from 'electron'
import { PythonRuntimeDownloadTimeoutError } from '../runtime/python-runtime-downloads.js'
import type { FeedbackChannel } from './feedback-channel.js'
import { dispatchDiagnosticsMcp } from './diagnostics-mcp.js'
import { captureWebContentsDataUrl } from './web-contents-capture.js'
import type { VerificationDevtools } from './verification-devtools.js'
import { loadBrowserRuntimeScript } from './browser-runtime-scripts.js'

const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 10_000

interface DesktopControlRequest {
  action: string
  selector?: string
  text?: string
  key?: string
  timeoutMs?: number
  inspectId?: string
  index?: number
  ref?: string
  options?: Record<string, unknown>
}

type DesktopContents = Pick<
  WebContents,
  'capturePage' | 'debugger' | 'executeJavaScript' | 'getTitle' | 'getURL' | 'isDestroyed'
>

interface DesktopWindow {
  focus: () => void
  isFocused: () => boolean
  isMinimized: () => boolean
  isVisible: () => boolean
  restore: () => void
  show: () => void
  webContents: DesktopContents
}

export interface WeworkDesktopControlBridgeOptions {
  instanceId: string
  instanceKind: 'main' | 'core-dsh-plugin-development'
  displayName: string
  projectRoot: string | null
  registryDirectory: string
  window: () => DesktopWindow | null
  installPlugin?: (
    projectRoot: string
  ) => Promise<{ name: string; version: string; sha256: string }>
  smartApps?: () => SmartAppControlService | null
  ensurePython?: () => Promise<unknown>
  pythonStatus?: () => Promise<unknown>
  pythonDownloads?: () => Promise<unknown>
  prewarmPython?: () => Promise<unknown>
  resolvePython?: (
    pluginRoot: string,
    allowSystemFallback: boolean,
    prepare: boolean
  ) => Promise<unknown>
  feedback?: FeedbackChannel
  diagnostics?: (input: Record<string, unknown>) => Promise<unknown>
  devtools?: VerificationDevtools
}

export interface SmartAppControlService {
  inspectProject(projectRoot: string): Promise<unknown>
  verifyProject(projectRoot: string): Promise<unknown>
  packProject(projectRoot: string, outputPath: string): Promise<unknown>
}

export class WeworkDesktopControlBridge {
  private server: Server | null = null
  private runtimePath: string | null = null
  private diagnosticsPath: string | null = null
  private pythonEnvironment: NodeJS.ProcessEnv = {}
  private stopFeedbackWatch?: () => void
  private feedbackWrite = Promise.resolve()
  private lifecycleGeneration = 0

  constructor(private readonly options: WeworkDesktopControlBridgeOptions) {}

  async start(): Promise<void> {
    if (this.server) return
    const generation = this.lifecycleGeneration
    const token = randomBytes(32).toString('base64url')
    const pythonToken = this.options.ensurePython ? randomBytes(32).toString('base64url') : null
    const diagnosticsToken = this.options.diagnostics ? randomBytes(32).toString('base64url') : null
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, token, pythonToken, diagnosticsToken)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    if (generation !== this.lifecycleGeneration) {
      await new Promise<void>(resolve => server.close(() => resolve()))
      return
    }
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Failed to read Wework desktop control address')
    }
    const runtimePath = join(
      this.options.registryDirectory,
      `${safeInstanceFilename(this.options.instanceId)}.json`
    )
    try {
      await writeRuntimeRecord(runtimePath, {
        schemaVersion: 1,
        instanceId: this.options.instanceId,
        instanceKind: this.options.instanceKind,
        displayName: this.options.displayName,
        projectRoot: this.options.projectRoot,
        pid: process.pid,
        address: `127.0.0.1:${address.port}`,
        token,
        startedAtUnixMs: Date.now(),
      })
    } catch (error) {
      server.close()
      throw error
    }
    const diagnosticsPath = this.diagnosticsRecordPath()
    const diagnostics = diagnosticsToken && {
      instanceId: this.options.instanceId,
      url: `http://127.0.0.1:${address.port}/diagnostics`,
      token: diagnosticsToken,
    }
    if (diagnosticsPath && diagnostics) {
      await writeRuntimeRecord(diagnosticsPath, diagnostics).catch(() => {
        console.warn('[desktop-control] Could not publish the local diagnostics endpoint')
      })
    }
    if (generation !== this.lifecycleGeneration) {
      await Promise.all([
        rm(runtimePath, { force: true }),
        diagnosticsPath ? rm(diagnosticsPath, { force: true }).catch(() => {}) : Promise.resolve(),
        new Promise<void>(resolve => server.close(() => resolve())),
      ])
      return
    }
    this.server = server
    this.runtimePath = runtimePath
    this.diagnosticsPath = diagnosticsPath
    if (diagnosticsPath && diagnostics && this.options.feedback) {
      let published: boolean | null = null
      let desired: boolean | null = null
      let writing = false
      this.stopFeedbackWatch = this.options.feedback.watchAvailability(includesDiagnostics => {
        desired = includesDiagnostics
        if (writing || published === desired) return
        writing = true
        this.feedbackWrite = (async () => {
          try {
            while (published !== desired && generation === this.lifecycleGeneration) {
              const feedbackIncludesDiagnostics = desired
              await writeRuntimeRecord(diagnosticsPath, {
                ...diagnostics,
                feedbackIncludesDiagnostics,
              })
              published = feedbackIncludesDiagnostics
            }
          } catch {
            console.warn('[desktop-control] Could not update feedback availability')
          } finally {
            writing = false
          }
        })()
      })
    }
    this.pythonEnvironment = pythonToken
      ? {
          WEWORK_PYTHON_RUNTIME_URL: `http://127.0.0.1:${address.port}/runtime/python/ensure`,
          WEWORK_PYTHON_RUNTIME_TOKEN: pythonToken,
        }
      : {}
  }

  diagnosticsRecordPath(): string | null {
    if (!this.options.diagnostics) return null
    return join(
      this.options.registryDirectory,
      `${safeInstanceFilename(this.options.instanceId)}.mcp`
    )
  }

  environment(): NodeJS.ProcessEnv {
    return { ...this.pythonEnvironment }
  }

  async stop(): Promise<void> {
    this.lifecycleGeneration += 1
    this.stopFeedbackWatch?.()
    this.stopFeedbackWatch = undefined
    this.options.devtools?.close()
    const server = this.server
    const runtimePath = this.runtimePath
    this.server = null
    this.runtimePath = null
    const diagnosticsPath = this.diagnosticsPath
    this.diagnosticsPath = null
    this.pythonEnvironment = {}
    // Pending runtime downloads must not keep application shutdown waiting on HTTP clients.
    server?.closeAllConnections()
    await this.feedbackWrite
    await Promise.allSettled([
      runtimePath ? rm(runtimePath, { force: true }) : Promise.resolve(),
      diagnosticsPath ? rm(diagnosticsPath, { force: true }) : Promise.resolve(),
      server ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve(),
    ])
  }

  private async handleRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
    token: string,
    pythonToken: string | null,
    diagnosticsToken: string | null
  ): Promise<void> {
    response.setHeader('content-type', 'application/json; charset=utf-8')
    if (request.method === 'POST' && request.url === '/runtime/python/downloads') {
      if (!pythonToken || request.headers.authorization !== `Bearer ${pythonToken}`) {
        writeResponse(response, 401, { ok: false, error: 'Unauthorized Python download request' })
        return
      }
      request.resume()
      try {
        if (!this.options.pythonDownloads) throw new Error('Python downloads are unavailable')
        writeResponse(response, 200, { ok: true, data: await this.options.pythonDownloads() })
      } catch (error) {
        const code =
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'python_runtime_login_required'
            ? error.code
            : 'python_runtime_download_unavailable'
        console.warn('[python-runtime]', {
          event: 'parent-python-downloads-failed',
          reason: error instanceof PythonRuntimeDownloadTimeoutError ? error.code : code,
        })
        writeResponse(response, 200, { ok: false, code, error: code })
      }
      return
    }
    if (request.method === 'POST' && request.url === '/runtime/python/resolve') {
      if (!pythonToken || request.headers.authorization !== `Bearer ${pythonToken}`) {
        writeResponse(response, 401, { ok: false, error: 'Unauthorized Python runtime request' })
        return
      }
      try {
        const input = await readJsonBody(request)
        if (typeof input.pluginRoot !== 'string' || !isAbsolute(input.pluginRoot))
          throw new Error('An absolute plugin root is required')
        if (!this.options.resolvePython) throw new Error('Plugin Python selection is unavailable')
        const data = await this.options.resolvePython(
          input.pluginRoot,
          input.allowSystemFallback === true,
          input.prepare !== false
        )
        writeResponse(response, 200, { ok: true, data })
      } catch (error) {
        writeResponse(response, 200, { ok: false, error: errorMessage(error) })
      }
      return
    }
    const pythonOperation =
      request.method === 'POST' && request.url === '/runtime/python/ensure'
        ? this.options.ensurePython
        : request.method === 'GET' && request.url === '/runtime/python/status'
          ? this.options.pythonStatus
          : request.method === 'POST' && request.url === '/runtime/python/prewarm'
            ? this.options.prewarmPython
            : undefined
    if (pythonOperation) {
      if (!pythonToken || request.headers.authorization !== `Bearer ${pythonToken}`) {
        writeResponse(response, 401, { ok: false, error: 'Unauthorized Python runtime request' })
        return
      }
      request.resume()
      try {
        writeResponse(response, 200, { ok: true, data: await pythonOperation() })
      } catch (error) {
        writeResponse(response, 200, { ok: false, error: errorMessage(error) })
      }
      return
    }
    if (request.url === '/diagnostics') {
      if (!diagnosticsToken || request.headers.authorization !== `Bearer ${diagnosticsToken}`) {
        writeResponse(response, 401, {
          ok: false,
          error: 'Unauthorized Wework diagnostics request',
        })
        return
      }
      if (request.method !== 'POST') {
        writeResponse(response, 405, { ok: false, error: 'Diagnostics requires POST' })
        return
      }
      try {
        const input = await readJsonBody(request)
        const result = await dispatchDiagnosticsMcp(input, this.options.diagnostics!)
        if (result) writeResponse(response, 200, result)
        else response.writeHead(202).end()
      } catch (error) {
        writeResponse(response, 200, { ok: false, error: errorMessage(error) })
      }
      return
    }
    if (request.headers.authorization !== `Bearer ${token}`) {
      writeResponse(response, 401, { ok: false, error: 'Unauthorized Wework desktop request' })
      return
    }
    try {
      if (request.method === 'GET' && request.url === '/status') {
        writeResponse(response, 200, { ok: true, data: this.status() })
        return
      }
      if (request.method === 'POST' && request.url === '/connection/install') {
        const input = await readJsonBody(request)
        if (!this.options.installPlugin) throw new Error('Plugin installation unavailable')
        const identity = await this.options.installPlugin(
          requiredAbsolutePath(input.projectRoot, 'projectRoot')
        )
        writeResponse(response, 200, { ok: true, data: { installed: true, ...identity } })
        return
      }
      if (request.method === 'POST' && request.url === '/smart-app') {
        const input = await readJsonBody(request)
        writeResponse(response, 200, { ok: true, data: await this.dispatchSmartApp(input) })
        return
      }
      if (request.method === 'POST' && request.url === '/devtools' && this.options.devtools) {
        const input = await readJsonBody(request)
        writeResponse(response, 200, {
          ok: true,
          data: await this.options.devtools.dispatch(input),
        })
        return
      }
      if (request.method !== 'POST' || request.url !== '/desktop') {
        writeResponse(response, 404, { ok: false, error: 'Unknown Wework desktop endpoint' })
        return
      }
      const input = await readJsonBody(request)
      writeResponse(response, 200, {
        ok: true,
        data: await this.dispatch(input as unknown as DesktopControlRequest),
      })
    } catch (error) {
      writeResponse(response, 200, { ok: false, error: errorMessage(error) })
    }
  }

  private async dispatchSmartApp(input: Record<string, unknown>): Promise<unknown> {
    const allowed = new Set(['action', 'projectRoot', 'outputPath'])
    const unknown = Object.keys(input).find(field => !allowed.has(field))
    if (unknown) throw new Error(`Unknown Smart App request field: ${unknown}`)
    const action = input.action
    const projectRoot = requiredAbsolutePath(input.projectRoot, 'projectRoot')
    const smartApps = this.options.smartApps?.()
    if (!smartApps) throw new Error('Smart App verification is unavailable')
    if (action === 'inspect') return smartApps.inspectProject(projectRoot)
    if (action === 'verify') return smartApps.verifyProject(projectRoot)
    if (action === 'pack') {
      const outputPath = requiredAbsolutePath(input.outputPath, 'outputPath')
      return smartApps.packProject(projectRoot, outputPath)
    }
    throw new Error('Unknown Smart App request action')
  }

  private status(): Record<string, unknown> {
    const target = this.options.window()
    return {
      instanceId: this.options.instanceId,
      instanceKind: this.options.instanceKind,
      displayName: this.options.displayName,
      projectRoot: this.options.projectRoot,
      pid: process.pid,
      ready: Boolean(target && !target.webContents.isDestroyed()),
      focused: target?.isFocused() ?? false,
      visible: target?.isVisible() ?? false,
      title: target?.webContents.getTitle() ?? null,
      url: target?.webContents.getURL() ?? null,
    }
  }

  private async dispatch(request: DesktopControlRequest): Promise<unknown> {
    if (request.action === 'focus') {
      const target = this.requiredWindow()
      if (target.isMinimized()) target.restore()
      target.show()
      target.focus()
      return { ok: true }
    }
    if (request.action === 'screenshot') {
      return { ok: true, dataUrl: await captureWebContentsDataUrl(this.requiredContents()) }
    }
    if (request.action === 'inspect') {
      return this.evaluate(
        (await loadBrowserRuntimeScript('embedded_browser_inspect.js')).replace(
          '__WEWORK_INSPECT_OPTIONS__',
          () => JSON.stringify(request.options ?? {})
        )
      )
    }
    if (request.action === 'wait') return this.waitFor(request)
    if (['click', 'fill', 'press'].includes(request.action)) {
      const input = {
        action: request.action,
        selector: request.selector ?? null,
        text: request.text ?? null,
        key: request.key ?? null,
        inspectId: request.inspectId ?? null,
        index: request.index ?? null,
        ref: request.ref ?? null,
        options: request.options ?? null,
        previewOnly: false,
      }
      return this.evaluate(
        (await loadBrowserRuntimeScript('embedded_browser_action.js')).replace(
          '__WEWORK_ACTION_INPUT__',
          () => JSON.stringify(input)
        ),
        true
      )
    }
    throw new Error(`Unknown Wework desktop action: ${request.action}`)
  }

  private async waitFor(request: DesktopControlRequest): Promise<unknown> {
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const startedAt = Date.now()
    const waitId = `wework-desktop-${randomBytes(8).toString('hex')}`
    let lastResult: unknown = null
    while (Date.now() - startedAt <= timeoutMs) {
      const input = {
        waitId,
        selector: request.selector ?? null,
        text: request.text ?? null,
        timeoutMs,
        options: request.options ?? null,
      }
      lastResult = await this.evaluate(
        (await loadBrowserRuntimeScript('embedded_browser_wait.js')).replace(
          '__WEWORK_WAIT_INPUT__',
          () => JSON.stringify(input)
        )
      )
      if (
        lastResult &&
        typeof lastResult === 'object' &&
        !Array.isArray(lastResult) &&
        (lastResult as { ok?: unknown }).ok === true
      ) {
        return lastResult
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return lastResult
  }

  private requiredWindow(): DesktopWindow {
    const target = this.options.window()
    if (!target || target.webContents.isDestroyed()) {
      throw new Error('Wework desktop window is not ready')
    }
    return target
  }

  private requiredContents(): DesktopContents {
    return this.requiredWindow().webContents
  }

  private evaluate(code: string, userGesture = false): Promise<unknown> {
    return this.requiredContents().executeJavaScript(code, userGesture)
  }
}

function safeInstanceFilename(instanceId: string): string {
  return instanceId.replace(/[^a-zA-Z0-9._-]+/g, '-')
}

async function writeRuntimeRecord(
  path: string,
  record: { instanceId: string } & Record<string, unknown>
): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const temporary = join(
    directory,
    `.${safeInstanceFilename(record.instanceId)}.${randomBytes(8).toString('hex')}.tmp`
  )
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  try {
    await chmod(temporary, 0o600)
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function readJsonBody(
  request: import('node:http').IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_BODY_BYTES) throw new Error('Wework desktop request is too large')
    chunks.push(buffer)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Wework desktop request must be an object')
  }
  return value as Record<string, unknown>
}

function requiredAbsolutePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) {
    throw new Error(`${field} must be an absolute path`)
  }
  return value
}

function writeResponse(
  response: import('node:http').ServerResponse,
  status: number,
  value: unknown
): void {
  response.writeHead(status)
  response.end(`${JSON.stringify(value)}\n`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
