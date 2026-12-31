import { randomBytes, randomUUID } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { RuntimeSupervisor } from './runtime-supervisor.js'
import { runtimeLogFlushIntervalMs } from './rotating-log.js'
import { HostCapabilityError } from '../host/capability-router.js'
import { isTaskInputMethod } from '../host/model-interface-runtime.js'
import { recordReleaseDiagnostic } from './release-diagnostics.js'
import { InvalidSettings } from '../host/workbench-settings.js'
import { AssistantScheduleApproval } from './assistant-schedule-approval.js'

export interface ExecutorEndpointConfig {
  endpoint: string
  token: string
}

export function createExecutorEndpointConfig(): ExecutorEndpointConfig {
  return {
    endpoint: localExecutorEndpoint(),
    token: randomBytes(32).toString('base64url'),
  }
}

export interface ManagedExecutorRuntimeOptions {
  command: string
  args: string[]
  environment: NodeJS.ProcessEnv
  dataDirectory: string
  logDirectory: string
  deviceId: string
  deviceName: string
  endpoint?: string
  token?: string
  workbenchSettings?: (
    args: Record<string, unknown>,
    verify: () => Promise<void>
  ) => Promise<unknown>
  onEvent?: (event: string, payload: Record<string, unknown>) => void
  onRestarted?: () => void
  isAway?: () => boolean
}

export class ManagedExecutorRuntime {
  private readonly endpoint: string
  private readonly token: string
  private readonly ownerToken = randomBytes(32).toString('base64url')
  private readonly process: RuntimeSupervisor
  private ownerConnection: ExecutorConnection | null = null
  private unconfirmedOwnedExit: Error | null = null
  private stopPromise: Promise<void> | null = null
  private gracefulShutdownChild: ChildProcess | null = null

  constructor(private readonly options: ManagedExecutorRuntimeOptions) {
    this.endpoint = options.endpoint ?? localExecutorEndpoint()
    this.token = options.token ?? randomBytes(32).toString('base64url')
    const environment = prepareManagedExecutorEnvironment(options)
    this.process = new RuntimeSupervisor({
      command: options.command,
      args: options.args,
      env: {
        ...environment,
        DEVICE_ID: `device-${options.deviceId}`,
        WEGENT_RUNTIME_INSTANCE_ID: `runtime-${options.deviceId}`,
        DEVICE_NAME: options.deviceName,
        WEGENT_APP_IPC_DEVICE_ID: options.deviceId,
        WEGENT_APP_IPC_ENDPOINT: this.endpoint,
        WEGENT_APP_IPC_OWNER_TOKEN: this.ownerToken,
        WEGENT_APP_LIFECYCLE_FD: process.platform === 'win32' ? undefined : '3',
        WEGENT_APP_IPC_TOKEN: this.token,
      },
      extraPipeCount: process.platform === 'win32' ? 0 : 1,
      name: 'wegent-executor',
      log: {
        path: managedExecutorLogPath(options),
        flushIntervalMs: runtimeLogFlushIntervalMs(options.environment),
      },
      probe: async (child, signal) => {
        recordReleaseDiagnostic('executor-probe', { phase: 'authentication-start' }, true)
        await waitForEndpointAuthentication(this.endpoint, this.token, signal)
        recordReleaseDiagnostic('executor-probe', { phase: 'authentication-finish' }, true)
        recordReleaseDiagnostic('executor-probe', { phase: 'owner-start' }, true)
        const owner = await connectExecutorSocket(
          this.endpoint,
          this.ownerToken,
          this.options.onEvent ?? (() => undefined),
          signal,
          true,
          this.options.workbenchSettings,
          this.options.isAway?.()
        )
        if (signal.aborted || this.process.current() !== child) {
          owner.close()
          throw new Error('Executor exited before the owner connection was ready')
        }
        this.ownerConnection?.close()
        this.ownerConnection = owner
        recordReleaseDiagnostic('executor-probe', { phase: 'owner-finish' }, true)
      },
    })
    let unexpectedExit = false
    this.process.on('exit', (code, signal, expected) => {
      if (!expected) unexpectedExit = true
      if (process.platform === 'win32' && (code !== 0 || signal !== null)) {
        this.unconfirmedOwnedExit ??= new Error(
          `Managed executor shutdown was not confirmed (exit: ${code ?? signal})`
        )
      }
      this.ownerConnection?.close()
      this.ownerConnection = null
    })
    this.process.on('state', state => {
      if (state !== 'ready' || !unexpectedExit) return
      unexpectedExit = false
      this.options.onRestarted?.()
    })
  }

  async start(): Promise<void> {
    await this.process.start()
  }

  environment(): NodeJS.ProcessEnv {
    return {
      WEWORK_EXECUTOR_ENDPOINT: this.endpoint,
      WEWORK_EXECUTOR_TOKEN: this.token,
    }
  }

  pid(): number | null {
    return this.process.pid()
  }

  request<Result>(
    method: string,
    params: Record<string, unknown> = {},
    signal = AbortSignal.timeout(executorRequestTimeoutMs(method))
  ): Promise<Result> {
    // The same task input can arrive through DSH or local model materialization.
    if (isTaskInputMethod(method)) {
      return this.requestOwner<Result>(method, params, signal).catch(error => {
        if (error instanceof HostCapabilityError) throw error
        throw new HostCapabilityError(
          signal.aborted ? 'request_timeout' : 'transport_disconnected',
          error instanceof Error ? error.message : String(error),
          { retryable: true }
        )
      })
    }
    return requestExecutor<Result>(this.endpoint, this.token, method, params, signal)
  }

  createScopedPersonalTask(accountScope: string, createParams: Record<string, unknown>) {
    return this.requestOwner('runtime.tasks.create_personal_scoped', { accountScope, createParams })
  }

  respondToScopedPersonalApproval(accountScope: string, params: Record<string, unknown>) {
    return this.requestOwner('runtime.tasks.respond_personal_scoped', { ...params, accountScope })
  }

  sendScopedPersonalMessage(accountScope: string, sendParams: Record<string, unknown>) {
    if (!this.ownerConnection) {
      return Promise.reject(
        new HostCapabilityError(
          'sync_account_unavailable',
          'Executor account binding is unavailable'
        )
      )
    }
    return this.requestOwner('runtime.tasks.send_personal_scoped', { accountScope, sendParams })
  }

  async setAwayMode(enabled: boolean): Promise<void> {
    const applied = await this.requestOwner(
      'runtime.workbench.set_away_mode',
      { enabled },
      AbortSignal.timeout(5000)
    )
    if (applied !== enabled) throw new Error('Executor did not confirm away mode')
  }

  async invalidatePortableAccount() {
    const owner = this.ownerConnection
    if (!owner) return
    try {
      await owner.request(
        'runtime.tasks.sync_account_scope',
        { accountScope: null },
        AbortSignal.timeout(2_000)
      )
    } catch {
      if (this.ownerConnection !== owner) return
      // Losing the Owner connection ends the Executor. The supervisor starts a new one.
      owner.close()
      this.ownerConnection = null
    }
  }

  readScopedPortableFeed(accountScope: string, params: Record<string, unknown>) {
    return this.requestOwner('runtime.tasks.transcript.portable_feed', { ...params, accountScope })
  }

  private requestOwner<Result = unknown>(
    method: string,
    params: Record<string, unknown>,
    signal = AbortSignal.timeout(executorRequestTimeoutMs(method))
  ): Promise<Result> {
    if (!this.ownerConnection) {
      return Promise.reject(
        new HostCapabilityError(
          'runtime_not_ready',
          'Managed executor Owner connection is unavailable',
          {
            retryable: true,
          }
        )
      )
    }
    return this.ownerConnection.request(method, params, signal) as Promise<Result>
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = this.stopOwnedProcess()
      return this.stopPromise
    }
    // Recover from a timed-out wait only if that exact executor confirmed shutdown.
    return !this.unconfirmedOwnedExit && this.gracefulShutdownChild?.exitCode === 0
      ? this.stopPromise.catch(() => {})
      : this.stopPromise
  }

  private async stopOwnedProcess(): Promise<void> {
    const owner = this.ownerConnection
    this.ownerConnection = null
    if (process.platform === 'win32' && owner) {
      this.gracefulShutdownChild = this.process.current()
      await this.process.stop({
        request: () => owner.close(),
        // Bound owner shutdown; any remaining native cleanup stays unconfirmed.
        timeoutMs: 10_000,
      })
    } else {
      owner?.close()
      await this.process.stop()
      if (process.platform !== 'win32') {
        await rm(this.endpoint, { force: true })
      }
    }
    if (process.platform === 'win32' && this.unconfirmedOwnedExit) throw this.unconfirmedOwnedExit
  }
}

export function executorRequestTimeoutMs(method: string): number {
  if (isTaskInputMethod(method)) return 120_000
  if (method === 'executor.plugins.configuration.open') return 27 * 60_000 + 5_000
  if (method === 'executor.plugins.local_sync') return 305_000
  const preparesPython =
    method === 'executor.plugin_auth.migrate' ||
    method === 'executor.plugin_auth.run' ||
    method === 'runtime.connections.cli' ||
    method.startsWith('runtime.local_connector_auth.')
  return preparesPython ? 21 * 60_000 + 5_000 : 75_000
}

export function requestExecutor<Result>(
  endpoint: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint)
    const requestId = randomUUID()
    let authenticated = false
    let buffer = ''
    let settled = false
    const finish = (error?: Error, result?: Result) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      socket.end()
      if (error) reject(error)
      else resolve(result as Result)
    }
    const onAbort = () => {
      socket.destroy()
      finish(
        signal.reason instanceof Error ? signal.reason : new Error('Executor request was aborted')
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      socket.write(
        `${JSON.stringify({
          type: 'authenticate',
          protocol_version: 1,
          token,
        })}\n`
      )
    })
    socket.on('data', chunk => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          const message = JSON.parse(line) as {
            type?: unknown
            id?: unknown
            ok?: unknown
            protocol_version?: unknown
            result?: Result
            error?: { message?: unknown }
          }
          if (!authenticated) {
            if (
              message.type !== 'authenticated' ||
              message.ok !== true ||
              message.protocol_version !== 1
            ) {
              throw new Error('Executor rejected request authentication')
            }
            authenticated = true
            socket.write(
              `${JSON.stringify({
                type: 'request',
                id: requestId,
                method,
                params,
              })}\n`
            )
            continue
          }
          if (message.type !== 'response' || message.id !== requestId) continue
          if (message.ok !== true) {
            const detail =
              typeof message.error?.message === 'string'
                ? message.error.message
                : `Executor request failed: ${method}`
            finish(new Error(detail))
            return
          }
          finish(undefined, message.result)
          return
        } catch (error) {
          socket.destroy()
          finish(error instanceof Error ? error : new Error(String(error)))
          return
        }
      }
    })
    socket.once('error', error => finish(error))
    socket.once('close', () => {
      if (!settled) finish(new Error(`Executor closed the request for ${method}`))
    })
  })
}

export function prepareManagedExecutorEnvironment(
  options: Pick<ManagedExecutorRuntimeOptions, 'environment' | 'dataDirectory'>
): NodeJS.ProcessEnv {
  const executorHome = managedExecutorHome(options)
  const codexHome = options.environment.WEGENT_CODEX_HOME?.trim() || join(executorHome, 'codex')
  const nativeCodexHome = resolveNativeCodexHome(options.environment, codexHome)
  return {
    ...options.environment,
    CODEX_HOME: codexHome,
    WEGENT_CODEX_HOME: codexHome,
    WEGENT_NATIVE_CODEX_HOME: nativeCodexHome ?? undefined,
    WEGENT_EXECUTOR_HOME: executorHome,
    WEGENT_PLUGIN_RUNTIME_TARGET: 'codex',
    WEGENT_EXECUTOR_DISABLE_FILE_LOG: 'true',
  }
}

export function managedExecutorHome(
  options: Pick<ManagedExecutorRuntimeOptions, 'environment' | 'dataDirectory'>
): string {
  return options.environment.WEGENT_EXECUTOR_HOME?.trim() || join(homedir(), '.wework')
}

export function managedExecutorLogPath(
  options: Pick<ManagedExecutorRuntimeOptions, 'environment' | 'logDirectory'>
): string {
  const logDirectory = options.environment.WEGENT_EXECUTOR_LOG_DIR?.trim() || options.logDirectory
  const logFile = options.environment.WEGENT_EXECUTOR_LOG_FILE?.trim() || 'executor.log'
  return isAbsolute(logFile) ? logFile : join(logDirectory, logFile)
}

function resolveNativeCodexHome(
  environment: NodeJS.ProcessEnv,
  managedCodexHome: string
): string | null {
  if (environment.VITE_WEWORK_E2E === 'true') {
    return environment.WEWORK_E2E_NATIVE_CODEX_HOME?.trim() || null
  }
  const configured = environment.WEGENT_NATIVE_CODEX_HOME?.trim() || environment.CODEX_HOME?.trim()
  if (configured && resolve(configured) !== resolve(managedCodexHome)) return configured
  const home = environment.HOME?.trim() || homedir()
  return join(home, '.codex')
}

interface ExecutorConnection {
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  close(): void
}

const settingsMethod = 'runtime.workbench.settings'

async function serveSettings(
  connection: ExecutorConnection,
  requestId: string,
  settings: ManagedExecutorRuntimeOptions['workbenchSettings']
) {
  const request = (action: string, params = {}) =>
    connection.request(settingsMethod, { requestId, action, ...params }, AbortSignal.timeout(3000))
  try {
    const args = await request('claim')
    let reply
    try {
      const result = await settings?.(args as Record<string, unknown>, async () => {
        await request('verify')
      })
      reply = { result }
    } catch (error) {
      reply = {
        error: error instanceof InvalidSettings ? 'invalid_settings' : 'settings_unavailable',
      }
    }
    await request('complete', reply)
  } catch {
    console.warn('[Wework] Desktop settings request expired or disconnected')
  }
}

function connectExecutorSocket(
  endpoint: string,
  token: string,
  onEvent: (event: string, payload: Record<string, unknown>) => void,
  signal: AbortSignal,
  owner = false,
  settings?: ManagedExecutorRuntimeOptions['workbenchSettings'],
  awayMode?: boolean
): Promise<ExecutorConnection> {
  return new Promise((resolve, reject) => {
    recordReleaseDiagnostic('executor-socket', { phase: 'create-start' }, true)
    const socket = createConnection(endpoint)
    recordReleaseDiagnostic('executor-socket', { phase: 'create-finish' }, true)
    let authenticated = false
    let settled = false
    let buffer = ''
    let connectionError: Error | undefined
    const pending = new Map<string, (error?: Error, result?: unknown) => void>()
    const failPending = (error: Error) => {
      connectionError ??= error
      calendar?.dismiss()
      for (const finish of pending.values()) finish(connectionError)
    }
    const connection: ExecutorConnection = {
      request(method, params, signal) {
        if (connectionError) return Promise.reject(connectionError)
        if (signal.aborted) return Promise.reject(signal.reason)
        if (method === 'runtime.tasks.sync_account_scope') calendar?.dismiss()
        const id = randomUUID()
        const wire = `${JSON.stringify({ type: 'request', id, method, params })}\n`
        return new Promise((resolve, reject) => {
          const finish = (error?: Error, result?: unknown) => {
            if (!pending.delete(id)) return
            signal.removeEventListener('abort', onRequestAbort)
            if (error) reject(error)
            else resolve(result)
          }
          const onRequestAbort = () =>
            finish(
              signal.reason instanceof Error
                ? signal.reason
                : new Error('Executor request was aborted')
            )
          pending.set(id, finish)
          signal.addEventListener('abort', onRequestAbort, { once: true })
          socket.write(wire, error => {
            if (error) finish(error)
          })
        })
      },
      close() {
        failPending(new Error('Executor connection closed'))
        socket.destroy()
      },
    }
    let settingsInFlight = 0
    const calendar = owner ? new AssistantScheduleApproval(connection) : undefined
    const onAbort = () => {
      socket.destroy()
      if (!settled) reject(signal.reason)
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      recordReleaseDiagnostic('executor-socket', { phase: 'authenticate-write-start' }, true)
      socket.write(
        `${JSON.stringify({
          type: 'authenticate',
          protocol_version: 1,
          token,
          assistant_schedule_confirmation: owner || undefined,
          away_mode: owner && awayMode ? true : undefined,
        })}\n`
      )
      recordReleaseDiagnostic('executor-socket', { phase: 'authenticate-write-finish' }, true)
    })
    socket.on('data', chunk => {
      buffer += chunk
      if (!authenticated && !buffer.includes('\n') && Buffer.byteLength(buffer) > 4096) {
        socket.destroy(new Error('Executor authentication response is too large'))
        return
      }
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          const message = JSON.parse(line) as {
            type?: unknown
            ok?: unknown
            protocol_version?: unknown
            event?: unknown
            payload?: unknown
            id?: unknown
            result?: unknown
            error?: { code?: unknown; message?: unknown }
          }
          if (!authenticated) {
            if (
              message.type !== 'authenticated' ||
              message.ok !== true ||
              message.protocol_version !== 1
            ) {
              throw new Error('Executor rejected connection authentication')
            }
            authenticated = true
            settled = true
            cleanup()
            resolve(connection)
            continue
          }
          if (message.type === 'response' && typeof message.id === 'string') {
            const finish = pending.get(message.id)
            if (message.ok === true) finish?.(undefined, message.result)
            else {
              const { code, message: detail, ...metadata } = message.error ?? {}
              finish?.(
                new HostCapabilityError(
                  typeof code === 'string' ? code : 'runtime_failed',
                  typeof detail === 'string' ? detail : 'Executor Owner request failed',
                  metadata
                )
              )
            }
            continue
          }
          if (message.type !== 'event' || typeof message.event !== 'string') continue
          const payload =
            message.payload &&
            typeof message.payload === 'object' &&
            !Array.isArray(message.payload)
              ? (message.payload as Record<string, unknown>)
              : {}
          if (message.event === settingsMethod) {
            if (!owner || typeof payload.requestId !== 'string') continue
            if (settingsInFlight >= 16) {
              void connection
                .request(
                  settingsMethod,
                  { requestId: payload.requestId, action: 'busy' },
                  AbortSignal.timeout(3000)
                )
                .catch(() =>
                  console.warn('[Wework] Desktop settings backpressure response expired')
                )
            } else {
              settingsInFlight++
              void serveSettings(connection, payload.requestId, settings).finally(() => {
                settingsInFlight--
              })
            }
            continue
          }
          if (!calendar?.consume(message.event, payload)) onEvent(message.event, payload)
        } catch (error) {
          socket.destroy(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
    socket.once('error', error => {
      failPending(error)
      if (!settled) {
        cleanup()
        reject(error)
      }
    })
    socket.once('close', () => {
      failPending(new Error('Executor connection closed'))
      if (!settled) {
        cleanup()
        reject(new Error('Executor connection closed before authentication'))
      }
    })
  })
}

function localExecutorEndpoint(): string {
  const nonce = randomUUID()
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\wegent-executor-${nonce}`
  }
  const user = process.getuid?.() ?? 'user'
  return join('/tmp', `wegent-executor-${user}`, `${nonce}.sock`)
}

export async function waitForEndpointAuthentication(
  endpoint: string,
  token: string,
  signal: AbortSignal
): Promise<void> {
  let lastError: unknown
  while (!signal.aborted) {
    try {
      // A connected peer that never replies must not consume the entire startup deadline.
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)])
      const connection = await connectExecutorSocket(endpoint, token, () => undefined, probeSignal)
      connection.close()
      return
    } catch (error) {
      if (signal.aborted) break
      lastError = error
    }
    try {
      await abortableDelay(50, signal)
    } catch {
      break
    }
  }
  const lastErrorDetail =
    lastError instanceof Error
      ? `: ${lastError.message}`
      : lastError === undefined
        ? ''
        : `: ${String(lastError)}`
  throw new Error(`Executor local endpoint did not become ready${lastErrorDetail}`, {
    cause: signal.reason ?? lastError,
  })
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, milliseconds)
    timeout.unref()
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout)
        reject(signal.reason)
      },
      { once: true }
    )
  })
}
