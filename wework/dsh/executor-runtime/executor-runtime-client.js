import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { decodeResponse, LocalEndpointTransport } from './local-endpoint-transport.js'
import { isCancellableRuntimeRead } from './read-cancellation.js'

// Bound the identity handoff below the renderer's slow-start warning.
const RECONNECT_GRACE_MS = 3_000
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
export class ExecutorRuntimeError extends Error {
  constructor(code, message, retryable = false, details = {}, retryAfterMs, providerCode) {
    super(message)
    this.name = 'ExecutorRuntimeError'
    this.code = code
    this.retryable = retryable
    this.details = details
    if (typeof providerCode === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(providerCode))
      this.providerCode = providerCode
    if (Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 1 && retryAfterMs <= 3600000)
      this.retryAfterMs = retryAfterMs
  }
}

export class ExecutorRuntimeClient extends EventEmitter {
  constructor(options) {
    super()
    this.transport = options.transport
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.pending = new Map()
    // A Client transport failure cannot settle a request on Electron's Owner pipe.
    this.ownerPending = new Map()
    this.reconnect = null
    this.description = null
    this.negotiationPromise = null
    this.started = false
    this.backgroundAttach = false
    this.transport.on('message', message => this.handleMessage(message))
    this.transport.on('close', () => this.handleDisconnect())
    this.transport.on('transportError', error => this.handleTransportError(error))
    this.transport.on('connected', () => {
      if (!this.backgroundAttach) return
      void this.beginNegotiation()
        .then(() => {
          if (!this.backgroundAttach) return
          this.started = true
          this.emit('ready')
        })
        .catch(error => this.handleTransportError(error))
    })
    this.transport.on('reconnected', () => {
      void this.beginNegotiation()
        .then(() => {
          this.started = true
          this.emit('ready')
        })
        .catch(error => this.handleTransportError(error))
    })
  }

  static fromEnvironment(environment = process.env) {
    const endpoint = environment.WEWORK_EXECUTOR_ENDPOINT?.trim()
    const token = environment.WEWORK_EXECUTOR_TOKEN?.trim()
    if (!endpoint || !token) {
      throw new ExecutorRuntimeError(
        'runtime_not_configured',
        'Executor runtime endpoint is not configured'
      )
    }
    return new ExecutorRuntimeClient({
      transport: new LocalEndpointTransport({ endpoint, token }),
    })
  }

  async start() {
    if (this.started) return
    try {
      await this.transport.start()
      await this.beginNegotiation()
      this.started = true
    } catch (error) {
      await this.transport.stop()
      throw error
    }
  }

  startInBackground() {
    if (this.started || this.backgroundAttach) return
    this.backgroundAttach = true
    this.transport.startDeferred()
  }

  async stop() {
    this.started = false
    this.reconnect?.finish()
    this.backgroundAttach = false
    this.description = null
    this.negotiationPromise = null
    const stopped = new ExecutorRuntimeError('runtime_stopped', 'Executor runtime stopped', true)
    this.failPending(stopped)
    this.failPending(stopped, this.ownerPending)
    await this.transport.stop()
  }

  describe({ waitForReconnect = false } = {}) {
    if (waitForReconnect && this.reconnect) {
      return this.reconnect.promise.then(() => this.describe())
    }
    if (!this.description || !this.started) {
      throw new ExecutorRuntimeError('runtime_not_ready', 'Executor runtime is not ready', true)
    }
    return this.description
  }

  request(method, params = {}, timeoutMs, requestId, options = {}) {
    timeoutMs ??= executorRequestTimeoutMs(method, this.requestTimeoutMs)
    if (method !== 'executor.protocol.describe') {
      if (!this.description && this.negotiationPromise) {
        return this.negotiationPromise.then(() =>
          this.request(method, params, timeoutMs, requestId, options)
        )
      }
      if (!this.description) {
        return Promise.reject(
          new ExecutorRuntimeError('runtime_not_ready', 'Executor runtime is not ready', true)
        )
      }
      assertRendererMethod(method, this.description.renderer_methods)
    }
    if (!this.started && method !== 'executor.protocol.describe') {
      return Promise.reject(
        new ExecutorRuntimeError('runtime_not_ready', 'Executor runtime is not ready', true)
      )
    }
    const id = requestId?.trim() || randomUUID()
    const cancellable = isCancellableRuntimeRead(method)
    const signal = cancellable ? options.signal : undefined
    if (signal?.aborted) {
      return Promise.reject(
        new ExecutorRuntimeError('request_cancelled', 'Executor read cancelled')
      )
    }
    if (this.pending.has(id) || this.ownerPending.has(id)) {
      return Promise.reject(
        new ExecutorRuntimeError(
          'duplicate_request_id',
          `Executor request ID ${id} is already in flight`
        )
      )
    }
    const requests = options.submitTaskInput ? this.ownerPending : this.pending
    return new Promise((resolve, reject) => {
      const fail = error => {
        if (!requests.delete(id)) return
        cleanup()
        reject(error)
      }
      const cancel = () => {
        this.cancelRead(id)
        fail(new ExecutorRuntimeError('request_cancelled', 'Executor read cancelled'))
      }
      const timer = setTimeout(() => {
        if (cancellable) this.cancelRead(id)
        fail(
          new ExecutorRuntimeError('request_timeout', `Executor request ${method} timed out`, true)
        )
      }, timeoutMs)
      timer.unref()
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
      requests.set(id, { resolve, reject, cleanup })
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        if (options.submitTaskInput) {
          // Keep renderer authorization, request lifetime and duplicate checks on the same path.
          const reply = response => {
            if (requests.get(id)?.resolve !== resolve) return
            this.handleMessage(decodeResponse({ type: 'response', id, ...response }), requests)
          }
          options
            .submitTaskInput()
            .then(result => reply({ ok: true, result }))
            .catch(error =>
              reply({
                ok: false,
                error: { ...error?.details, code: error?.code, message: error?.message },
              })
            )
          return
        }
        this.transport.send({ type: 'request', id, method, params })
      } catch (error) {
        fail(
          new ExecutorRuntimeError(
            'transport_unavailable',
            error instanceof Error ? error.message : String(error),
            true
          )
        )
      }
    })
  }

  cancelRead(id) {
    if (!this.pending.has(id)) return
    try {
      this.transport.send({ type: 'cancel', id })
    } catch (error) {
      // A disconnected socket already drops its connection-owned read work.
      console.debug('[wework-executor-runtime] Read cancellation transport unavailable', {
        request_id: id,
        error_type: error instanceof Error ? error.name : typeof error,
      })
    }
  }

  async negotiate() {
    const description = await this.request('executor.protocol.describe', {})
    if (
      description?.protocol_version !== 1 ||
      typeof description.device_id !== 'string' ||
      !Array.isArray(description.capabilities) ||
      !validRendererMethods(description.renderer_methods)
    ) {
      throw new ExecutorRuntimeError(
        'protocol_mismatch',
        'Executor returned an invalid protocol description'
      )
    }
    this.description = description
  }

  beginNegotiation() {
    if (this.negotiationPromise) return this.negotiationPromise
    const negotiation = this.negotiate().finally(() => {
      if (this.negotiationPromise === negotiation) {
        this.negotiationPromise = null
      }
    })
    this.negotiationPromise = negotiation
    return negotiation
  }

  handleMessage(message, requests = this.pending) {
    if (message?.type === 'response' && typeof message.id === 'string') {
      const pending = requests.get(message.id)
      if (!pending) return
      pending.cleanup()
      requests.delete(message.id)
      if (message.ok) {
        pending.resolve(message.result)
      } else {
        pending.reject(
          new ExecutorRuntimeError(
            message.error?.code ?? 'executor_request_failed',
            message.error?.message ?? 'Executor request failed',
            message.error?.retryable ?? false,
            message.error?.details ?? {},
            message.error?.retryAfterMs,
            message.error?.providerCode
          )
        )
      }
      return
    }
    if (message?.type === 'event' && typeof message.event === 'string') {
      return
    }
  }

  handleDisconnect() {
    // Share one window per lost connection. Never queue or replay mutations.
    if (this.started && !this.reconnect) {
      const { promise, resolve } = Promise.withResolvers()
      const finish = () => {
        clearTimeout(timer)
        this.off('ready', finish)
        this.reconnect = null
        resolve()
      }
      const timer = setTimeout(finish, RECONNECT_GRACE_MS)
      timer.unref()
      this.once('ready', finish)
      this.reconnect = { promise, finish }
    }
    this.description = null
    this.negotiationPromise = null
    this.failPending(
      new ExecutorRuntimeError(
        'transport_disconnected',
        'Executor runtime transport disconnected',
        true
      )
    )
  }

  handleTransportError(error) {
    this.description = null
    this.failPending(
      new ExecutorRuntimeError(
        'transport_unavailable',
        error instanceof Error ? error.message : String(error),
        true
      )
    )
  }

  failPending(error, requests = this.pending) {
    for (const pending of requests.values()) {
      pending.cleanup()
      pending.reject(error)
    }
    requests.clear()
  }
}

export function executorRequestTimeoutMs(method, defaultTimeoutMs) {
  if (method === 'executor.plugins.configuration.open') return 27 * 60_000 + 5_000
  const preparesPython =
    method === 'executor.plugin_auth.migrate' ||
    method === 'executor.plugin_auth.run' ||
    method === 'runtime.connections.cli' ||
    method.startsWith('runtime.local_connector_auth.')
  return preparesPython ? 21 * 60_000 + 5_000 : defaultTimeoutMs
}

function validRendererMethods(methods) {
  return (
    Array.isArray(methods) &&
    methods.length > 0 &&
    methods.every(
      method =>
        typeof method === 'string' &&
        method.length > 0 &&
        (!method.includes('*') || method.endsWith('.*'))
    )
  )
}

function assertRendererMethod(method, allowedMethods) {
  const allowed =
    typeof method === 'string' &&
    validRendererMethods(allowedMethods) &&
    allowedMethods.some(pattern =>
      pattern.endsWith('.*') ? method.startsWith(pattern.slice(0, -1)) : method === pattern
    )
  if (!allowed) {
    throw new ExecutorRuntimeError(
      'method_not_allowed',
      `Executor method is not declared for Renderer access: ${String(method)}`
    )
  }
}
