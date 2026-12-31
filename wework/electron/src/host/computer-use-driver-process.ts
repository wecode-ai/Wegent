import { fileURLToPath } from 'node:url'
import { fork, type ChildProcess } from 'node:child_process'
import type {
  GetWindowStateInput,
  ListWindowsInput,
  ListWindowsOutput,
  ToolResult,
  WindowStateOutput,
} from '@trycua/cua-driver'
import type { DriverRequest, DriverResponse } from './computer-use-driver-protocol.js'
import type { DesktopWindow } from './computer-use-delivery.js'
import type { PreviewFrame } from './computer-use-preview.js'
import type { ApprovalRisk } from './computer-use-targets.js'

const LIFECYCLE_TIMEOUT_MS = 10_000
const CANCELLATION_TIMEOUT_MS = 5_000
type Result = string | ToolResult | ListWindowsOutput | WindowStateOutput | PreviewFrame | undefined
type Authorize = (tool: string, pids: number[], risk?: ApprovalRisk) => Promise<void>
type TargetListener = (target?: DesktopWindow) => void

// Native AX calls against this app must cross a process boundary so AppKit
// dispatches them on the app's main thread instead of the driver's Rust worker.
export class ComputerUseDriverProcess {
  private nextId = 0
  private stopped = false
  private failure: Error | null = null
  private readonly exited: Promise<void>
  private readonly pending = new Map<
    number,
    {
      resolve: (result: Result) => void
      reject: (error: Error) => void
      onTarget?: TargetListener
      authorize?: Authorize
    }
  >()

  /** Bind generation-scoped replies and observe native worker termination. */
  private constructor(
    private readonly child: ChildProcess,
    private readonly onExit?: (error: Error) => void
  ) {
    child.on('message', (message: DriverResponse) => {
      const pending = this.pending.get(message.id)
      if (!pending) return
      if ('event' in message) {
        if (message.event === 'target') pending.onTarget?.(message.target)
        else if (message.event === 'authorize') {
          const { id, sequence, tool, pids } = message
          const reply = (allowed: boolean, error?: string) => {
            if (!this.stopped && this.pending.get(id) === pending)
              this.send({ id, method: 'decision', sequence, allowed, error })
          }
          if (!pending.authorize) reply(false)
          else
            void pending.authorize(tool, pids, message.risk).then(
              () => reply(true),
              error => reply(false, error instanceof Error ? error.message : 'App access denied')
            )
        }
        return
      }
      this.pending.delete(message.id)
      if (message.ok) pending.resolve(message.result)
      else pending.reject(new Error(message.error))
    })
    this.exited = new Promise(resolve => {
      child.once('close', () => resolve())
      child.once('exit', (code, signal) => {
        resolve()
        this.fail(
          new Error(`Computer use driver exited (${signal ?? code}); action outcome is unknown`)
        )
      })
    })
    child.once('disconnect', () => {
      this.fail(new Error('Computer use driver IPC disconnected; action outcome is unknown'))
    })
    child.on('error', error => this.fail(error))
  }

  /** Start a host-owned native process and wait until its driver is ready. */
  static async create(onExit: (error: Error) => void): Promise<ComputerUseDriverProcess> {
    const driver = this.spawn(false, onExit)
    try {
      await driver.lifecycle('start')
      return driver
    } catch (error) {
      driver.stopped = true
      driver.child.kill('SIGKILL')
      await driver.exited
      throw error
    }
  }

  /** Only the explicit Settings check may raise the macOS direct capture alert.
   * Its short-lived worker never serves MCP requests or returns pixels to the UI. */
  static async verifyPreview(target: () => DesktopWindow, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const probe = this.spawn(true)
    // This worker has no writes or shared state to drain. Bound startup,
    // capture and teardown together, including cancellation before readiness.
    const terminate = () => {
      probe.stopped = true
      probe.child.kill('SIGKILL')
    }
    signal.addEventListener('abort', terminate, { once: true })
    try {
      await probe.lifecycle('start')
      signal.throwIfAborted()
      const frame = await probe.preview(target())
      signal.throwIfAborted()
      if (!frame) throw new Error('Window preview unavailable')
    } finally {
      signal.removeEventListener('abort', terminate)
      if (!probe.stopped) terminate()
      await probe.exited
    }
  }

  private static spawn(
    allowCaptureAlert: boolean,
    onExit?: (error: Error) => void
  ): ComputerUseDriverProcess {
    // Cua checks the enclosing .app of the worker executable. The nested macOS
    // Helper is a different bundle from the one the user approved.
    const execPath =
      process.platform === 'darwin'
        ? process.execPath
        : (process as NodeJS.Process & { helperExecPath: string }).helperExecPath
    if (!execPath) throw new Error('Electron Node helper is unavailable')
    const child = fork(
      fileURLToPath(new URL('./computer-use-driver-worker.js', import.meta.url)),
      [],
      {
        execPath,
        execArgv: [],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          CUA_DRIVER_ALLOW_BRIEF_FOREGROUND: '0',
          CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT: allowCaptureAlert ? '1' : '0',
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
      }
    )
    return new ComputerUseDriverProcess(child, onExit)
  }

  /** Read the SDK catalog without maintaining a second tool registry. */
  async listToolsJson(options?: { signal?: AbortSignal }): Promise<string> {
    return (await this.requestWithSignal(
      { id: ++this.nextId, method: 'listTools' },
      options?.signal
    )) as string
  }

  async listWindows(input: ListWindowsInput): Promise<ListWindowsOutput> {
    return (await this.request({
      id: ++this.nextId,
      method: 'listWindows',
      input,
    })) as ListWindowsOutput
  }

  async getWindowState(input: GetWindowStateInput): Promise<WindowStateOutput> {
    return (await this.request({
      id: ++this.nextId,
      method: 'getWindowState',
      input,
    })) as WindowStateOutput
  }

  async preview(target: DesktopWindow, signal?: AbortSignal): Promise<PreviewFrame | undefined> {
    return (await this.requestWithSignal(
      { id: ++this.nextId, method: 'preview', target },
      signal
    )) as PreviewFrame | undefined
  }

  /** Forward cancellation to this request and await the native call's result. */
  async callTool(
    name: string,
    argumentsJson: string,
    options?: {
      signal?: AbortSignal
      approvalScope?: string
      backgroundOnly?: boolean
      onTarget?: TargetListener
      authorize?: Authorize
    }
  ): Promise<ToolResult> {
    return (await this.requestWithSignal(
      {
        id: ++this.nextId,
        method: 'callTool',
        name,
        argumentsJson,
        approvalScope: options?.approvalScope,
        backgroundOnly: options?.backgroundOnly !== false,
        preview: Boolean(options?.onTarget),
      },
      options?.signal,
      options?.onTarget,
      options?.authorize
    )) as ToolResult
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  /** A blocked native worker must not keep cancellation pending indefinitely. */
  private async requestWithSignal(
    message: DriverRequest,
    signal?: AbortSignal,
    onTarget?: TargetListener,
    authorize?: Authorize
  ): Promise<Result> {
    signal?.throwIfAborted()
    let cancellationTimer: ReturnType<typeof setTimeout> | undefined
    const abort = () => {
      if (this.failure) return
      cancellationTimer = setTimeout(() => {
        this.fail(
          new Error('Computer use driver cancellation timed out; action outcome is unknown')
        )
        this.child.kill('SIGKILL')
      }, CANCELLATION_TIMEOUT_MS)
      this.send({ id: message.id, method: 'abort' })
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      return await this.request(message, onTarget, authorize)
    } finally {
      clearTimeout(cancellationTimer)
      signal?.removeEventListener('abort', abort)
    }
  }

  /** Stop the runtime and terminate its process even when native cleanup fails. */
  async shutdown(): Promise<void> {
    if (this.stopped) return this.exited
    this.stopped = true
    try {
      if (!this.failure) await this.lifecycle('shutdown')
    } finally {
      this.child.kill('SIGKILL')
      await this.exited
    }
  }

  /** Bound lifecycle operations without imposing that budget on desktop actions. */
  private async lifecycle(method: 'start' | 'shutdown'): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.request({ id: ++this.nextId, method }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Computer use driver ${method} timed out`)),
            LIFECYCLE_TIMEOUT_MS
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Correlate a trusted worker reply with its caller within this generation. */
  private request(
    message: DriverRequest,
    onTarget?: TargetListener,
    authorize?: Authorize
  ): Promise<Result> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.stopped && message.method !== 'shutdown') {
      return Promise.reject(new Error('Computer use driver is stopped'))
    }
    return new Promise((resolve, reject) => {
      this.pending.set(message.id, { resolve, reject, onTarget, authorize })
      this.send(message)
    })
  }

  /** Node IPC reports closed channels through callbacks rather than native host crashes. */
  private send(message: DriverRequest): void {
    const onError = (error: Error | null) => {
      if (!error) return
      this.fail(new Error(`${error.message}; action outcome is unknown`))
      this.child.kill()
    }
    try {
      this.child.send(message, onError)
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** Reject outstanding work once, preserving unknown outcomes without replay. */
  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    if (!this.stopped) this.onExit?.(error)
  }
}
