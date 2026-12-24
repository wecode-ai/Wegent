import { io, type Socket } from 'socket.io-client'

type SocketHandler = (...args: never[]) => void

type RawSocket = Omit<Socket, 'emit' | 'on' | 'off' | 'connect' | 'disconnect'> & {
  readonly connected: boolean
  emit: (...args: unknown[]) => unknown
  on: (event: string, handler: SocketHandler) => unknown
  off: (event: string, handler: SocketHandler) => unknown
  connect: () => unknown
  disconnect: () => unknown
}

export interface SocketClientSocket {
  readonly connected: boolean
  emit: <TArgs extends unknown[]>(...args: TArgs) => unknown
  on: <TArgs extends unknown[]>(
    event: string,
    handler: (...args: TArgs) => void
  ) => SocketClientSocket
  off: <TArgs extends unknown[]>(
    event: string,
    handler: (...args: TArgs) => void
  ) => SocketClientSocket
  disconnect: () => void
}

export interface SocketClientState {
  socket: Socket | null
  isConnected: boolean
  connectionError: Error | null
  reconnectAttempts: number
}

export type SocketClientStateListener = (state: SocketClientState) => void
export type SocketReconnectCallback = () => void

/** Credentials rotate within one signed-in session. Ending the session revokes its transports. */
export interface SocketAccount {
  signal: AbortSignal
  onRefresh: (notify: () => void) => () => void
}

export interface AuthenticatedSocketClientOptions {
  socketBaseUrl: () => string | Promise<string>
  getToken: () => string | null
  account?: SocketAccount
  namespace?: string
  path?: string
  timeout?: number
  transports?: string[]
  reconnectDelayMs?: (attempt: number) => number
  authErrorEvent?: string
  onAuthError?: (error: unknown) => void
  isAuthError?: (error: Error) => boolean
  auth?: Record<string, unknown>
  logger?: Pick<Console, 'error' | 'info'>
}

export interface AuthenticatedSocketClient {
  readonly socket: SocketClientSocket
  getRawSocket: () => Socket | null
  getState: () => SocketClientState
  subscribe: (listener: SocketClientStateListener) => () => void
  onReconnect: (callback: SocketReconnectCallback) => () => void
  connect: (token?: string, notifyReconnectOnConnect?: boolean) => Promise<void>
  ensureConnected: (requestSignal?: AbortSignal) => Promise<void>
  disconnect: () => void
  dispose: () => void
}

const DEFAULT_NAMESPACE = '/chat'
const DEFAULT_SOCKET_PATH = '/socket.io'
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_TRANSPORTS = ['websocket']
const RECONNECT_THROTTLE_MS = 500

function defaultReconnectDelayMs(attempt: number): number {
  return Math.min(1000 * 2 ** Math.min(attempt - 1, 3), 5000)
}

function defaultIsAuthError(error: Error): boolean {
  const errorMessage = error.message?.toLowerCase() ?? ''
  return (
    errorMessage.includes('expired') ||
    errorMessage.includes('unauthorized') ||
    errorMessage.includes('jwt') ||
    errorMessage.includes('authentication')
  )
}

function joinNamespace(socketBaseUrl: string, namespace: string): string {
  const normalizedBaseUrl = socketBaseUrl.replace(/\/+$/, '')
  const normalizedNamespace = namespace.startsWith('/') ? namespace : `/${namespace}`
  return `${normalizedBaseUrl}${normalizedNamespace}`
}

class AuthenticatedSocketClientImpl implements AuthenticatedSocketClient {
  private readonly options: Required<
    Pick<
      AuthenticatedSocketClientOptions,
      'namespace' | 'path' | 'timeout' | 'transports' | 'reconnectDelayMs' | 'isAuthError'
    >
  > &
    Omit<
      AuthenticatedSocketClientOptions,
      'namespace' | 'path' | 'timeout' | 'transports' | 'reconnectDelayMs' | 'isAuthError'
    >

  private readonly socketListeners = new Map<string, Set<SocketHandler>>()
  private readonly stateListeners = new Set<SocketClientStateListener>()
  private readonly reconnectCallbacks = new Set<SocketReconnectCallback>()
  private readonly facade: SocketClientSocket

  private rawSocket: RawSocket | null = null
  private connectGeneration = 0
  private isConnecting = false
  private connectRequestPending = false
  private reconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private manualReconnectAttempt = 0
  private intentionalDisconnect = false
  private hasConnectionHistory = false
  private notifyOnNextConnect = false
  private lastReconnectNotificationAt = 0
  private stopWaitingForRefresh?: () => void
  private readonly endAccount = () => this.dispose()

  private state: SocketClientState = {
    socket: null,
    isConnected: false,
    connectionError: null,
    reconnectAttempts: 0,
  }

  constructor(options: AuthenticatedSocketClientOptions) {
    this.options = {
      namespace: DEFAULT_NAMESPACE,
      path: DEFAULT_SOCKET_PATH,
      timeout: DEFAULT_TIMEOUT_MS,
      transports: DEFAULT_TRANSPORTS,
      reconnectDelayMs: defaultReconnectDelayMs,
      isAuthError: defaultIsAuthError,
      ...options,
    }

    const thisClient = this
    this.facade = {
      get connected() {
        return Boolean(thisClient.rawSocket?.connected)
      },
      emit: <TArgs extends unknown[]>(...args: TArgs) => this.rawSocket?.emit(...args),
      on: <TArgs extends unknown[]>(event: string, handler: (...args: TArgs) => void) => {
        this.addFacadeListener(event, handler as unknown as SocketHandler)
        return this.facade
      },
      off: <TArgs extends unknown[]>(event: string, handler: (...args: TArgs) => void) => {
        this.removeFacadeListener(event, handler as unknown as SocketHandler)
        return this.facade
      },
      disconnect: () => {
        this.disconnect()
      },
    }
  }

  get socket(): SocketClientSocket {
    return this.facade
  }

  getRawSocket(): Socket | null {
    return this.rawSocket as Socket | null
  }

  getState(): SocketClientState {
    return this.state
  }

  subscribe(listener: SocketClientStateListener): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  onReconnect(callback: SocketReconnectCallback): () => void {
    this.reconnectCallbacks.add(callback)
    return () => {
      this.reconnectCallbacks.delete(callback)
    }
  }

  async connect(token?: string, notifyReconnectOnConnect = false): Promise<void> {
    this.options.account?.signal.throwIfAborted()
    if (this.rawSocket?.connected || this.isConnecting || this.connectRequestPending) {
      return
    }

    const generationAtStart = this.connectGeneration
    this.clearRefreshListener()
    this.clearReconnectTimer()
    this.notifyOnNextConnect = this.notifyOnNextConnect || notifyReconnectOnConnect
    this.connectRequestPending = true

    try {
      const resolvedToken = token ?? this.options.getToken()
      if (!resolvedToken) {
        if (this.options.account) throw new Error('Socket account is unavailable')
        this.options.logger?.error?.('[Socket.IO] No token found, skipping connection')
        return
      }

      this.options.account?.signal.addEventListener('abort', this.endAccount, { once: true })
      const socketBaseUrl = await this.options.socketBaseUrl()
      if (generationAtStart !== this.connectGeneration) {
        return
      }

      this.connectRequestPending = false
      this.createSocketConnection(resolvedToken, socketBaseUrl)
    } catch (error) {
      if (generationAtStart !== this.connectGeneration) {
        return
      }

      const connectionError = error instanceof Error ? error : new Error(String(error))
      this.options.logger?.error?.('[Socket.IO] Failed to connect:', connectionError)
      this.updateState({
        connectionError,
        isConnected: false,
      })
    } finally {
      this.connectRequestPending = false
    }
  }

  async ensureConnected(requestSignal?: AbortSignal): Promise<void> {
    const accountSignal = this.options.account?.signal
    const signal = requestSignal && accountSignal
      ? AbortSignal.any([requestSignal, accountSignal])
      : requestSignal ?? accountSignal
    signal?.throwIfAborted()
    if (this.rawSocket?.connected) {
      return
    }
    const connecting = this.connect(undefined, this.hasConnectionHistory)
    if (requestSignal && signal) {
      // Cancel only this waiter. Other requests may share the handshake.
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        void connecting.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
    } else {
      await connecting
    }
    signal?.throwIfAborted()
    if (this.rawSocket?.connected) {
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onState = (state: SocketClientState) => {
        if (state.isConnected) {
          finish()
          resolve()
        } else if (state.connectionError) {
          finish()
          reject(state.connectionError)
        }
      }
      const onAbort = () => {
        finish()
        reject(signal?.reason)
      }
      const finish = () => {
        globalThis.clearTimeout(timeout)
        this.stateListeners.delete(onState)
        signal?.removeEventListener('abort', onAbort)
      }
      const timeout = globalThis.setTimeout(() => {
        finish()
        reject(new Error(`Socket.IO connection timed out after ${this.options.timeout}ms`))
      }, this.options.timeout)
      this.stateListeners.add(onState)
      signal?.addEventListener('abort', onAbort, { once: true })
      onState(this.state)
    })
  }

  disconnect(): void {
    this.clearRefreshListener()
    this.options.account?.signal.removeEventListener('abort', this.endAccount)
    this.connectGeneration += 1
    this.intentionalDisconnect = true
    this.clearReconnectTimer()
    this.isConnecting = false
    this.connectRequestPending = false
    this.manualReconnectAttempt = 0
    this.notifyOnNextConnect = false
    this.hasConnectionHistory = false
    this.disconnectCurrentSocket()
    this.updateState({
      socket: null,
      isConnected: false,
      connectionError: null,
      reconnectAttempts: 0,
    })
  }

  dispose(): void {
    this.disconnect()
    this.stateListeners.clear()
    this.reconnectCallbacks.clear()
    this.socketListeners.clear()
  }

  private createSocketConnection(token: string, socketBaseUrl: string): void {
    this.disconnectCurrentSocket()
    this.intentionalDisconnect = false
    this.isConnecting = true

    const socket = io(joinNamespace(socketBaseUrl, this.options.namespace), {
      path: this.options.path,
      auth: { ...this.options.auth, token },
      autoConnect: false,
      reconnection: false,
      transports: this.options.transports,
      tryAllTransports: true,
      timeout: this.options.timeout,
      forceNew: true,
      multiplex: false,
    }) as unknown as RawSocket

    this.rawSocket = socket
    this.bindInternalSocketHandlers(socket, token)
    this.bindFacadeListeners(socket)
    this.updateState({
      socket: socket as Socket,
      isConnected: false,
      connectionError: null,
    })
    socket.connect()
  }

  private bindInternalSocketHandlers(socket: RawSocket, token: string): void {
    socket.on('connect', () => {
      if (this.rawSocket !== socket) {
        return
      }

      const shouldNotifyReconnect = this.hasConnectionHistory || this.notifyOnNextConnect
      this.hasConnectionHistory = true
      this.notifyOnNextConnect = false
      this.manualReconnectAttempt = 0
      this.isConnecting = false
      this.clearReconnectTimer()
      this.updateState({
        isConnected: true,
        connectionError: null,
        reconnectAttempts: 0,
      })

      if (shouldNotifyReconnect) {
        this.notifyReconnectSubscribers()
      }
    })

    socket.on('disconnect', (reason: string) => {
      if (this.rawSocket !== socket) {
        return
      }

      this.hasConnectionHistory = true
      this.isConnecting = false
      this.updateState({
        isConnected: false,
      })

      if (this.shouldReconnect(reason)) {
        this.queueReconnect(reason)
      }
    })

    socket.on('connect_error', (error: Error) => {
      if (this.rawSocket !== socket) {
        return
      }

      this.options.logger?.error?.('[Socket.IO] Connection error:', error)
      this.isConnecting = false
      this.updateState({
        connectionError: error,
        isConnected: false,
      })

      if (this.options.isAuthError(error)) {
        this.intentionalDisconnect = true
        this.options.onAuthError?.(error)
        this.resumeSubscriptionsAfterRefresh(socket, token)
        return
      }

      if (this.shouldReconnect(error.message || 'connect_error')) {
        this.queueReconnect(error.message || 'connect_error')
      }
    })

    if (this.options.authErrorEvent) {
      socket.on(this.options.authErrorEvent, error => {
        if (this.rawSocket !== socket) {
          return
        }

        this.intentionalDisconnect = true
        this.options.onAuthError?.(error)
        socket.disconnect()
        this.updateState({
          isConnected: false,
        })
      })
    }
  }

  // A failed handshake stops Socket.IO retries. Only live subscriptions need a
  // wakeup on token rotation. Individual RPCs are never replayed.
  private resumeSubscriptionsAfterRefresh(socket: RawSocket, rejectedToken: string) {
    const { account, getToken } = this.options
    if (!account || account.signal.aborted || this.rawSocket !== socket) return
    if (!this.reconnectCallbacks.size && !this.socketListeners.size) return
    this.clearRefreshListener()
    const resume = () => {
      this.clearRefreshListener()
      if (account.signal.aborted || this.rawSocket !== socket || socket.connected) return
      if (!this.reconnectCallbacks.size && !this.socketListeners.size) return
      const current = getToken()
      if (current && current !== rejectedToken) void this.connect(current, true)
    }
    // Rotation can also finish while the previous handshake is in flight.
    if (getToken() !== rejectedToken) resume()
    else this.stopWaitingForRefresh = account.onRefresh(resume)
  }

  private clearRefreshListener() {
    this.stopWaitingForRefresh?.()
    this.stopWaitingForRefresh = undefined
  }

  private addFacadeListener<TArgs extends unknown[]>(
    event: string,
    handler: (...args: TArgs) => void
  ): void {
    const socketHandler = handler as unknown as SocketHandler
    const eventHandlers = this.socketListeners.get(event) ?? new Set<SocketHandler>()
    eventHandlers.add(socketHandler)
    this.socketListeners.set(event, eventHandlers)
    this.rawSocket?.on(event, socketHandler)
  }

  private removeFacadeListener<TArgs extends unknown[]>(
    event: string,
    handler: (...args: TArgs) => void
  ): void {
    const socketHandler = handler as unknown as SocketHandler
    const handlers = this.socketListeners.get(event)
    handlers?.delete(socketHandler)
    if (!handlers?.size) this.socketListeners.delete(event)
    this.rawSocket?.off(event, socketHandler)
  }

  private bindFacadeListeners(socket: RawSocket): void {
    this.socketListeners.forEach((handlers, event) => {
      handlers.forEach(handler => {
        socket.on(event, handler)
      })
    })
  }

  private disconnectCurrentSocket(): void {
    const currentSocket = this.rawSocket
    if (!currentSocket) {
      return
    }

    this.rawSocket = null
    currentSocket.disconnect()
  }

  private shouldReconnect(reason: string): boolean {
    if (this.intentionalDisconnect) {
      return false
    }
    if (reason === 'io client disconnect' || reason === 'client namespace disconnect') {
      return false
    }
    return Boolean(this.options.getToken())
  }

  private queueReconnect(reason: string): void {
    if (
      this.intentionalDisconnect ||
      this.rawSocket?.connected ||
      this.isConnecting ||
      this.connectRequestPending ||
      this.reconnectTimer !== null
    ) {
      return
    }

    if (!this.options.getToken()) {
      return
    }

    const attempt = this.manualReconnectAttempt + 1
    this.manualReconnectAttempt = attempt
    this.updateState({
      reconnectAttempts: attempt,
    })

    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = null
      if (this.connectRequestPending || this.isConnecting) {
        this.queueReconnect(reason)
        return
      }

      this.options.logger?.info?.(
        '[Socket.IO] Reconnecting with a fresh authenticated namespace socket',
        {
          reason,
          attempt,
        }
      )
      void this.connect(undefined, true)
    }, this.options.reconnectDelayMs(attempt))
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) {
      return
    }
    globalThis.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private notifyReconnectSubscribers(): void {
    const now = Date.now()
    if (now - this.lastReconnectNotificationAt < RECONNECT_THROTTLE_MS) {
      return
    }
    this.lastReconnectNotificationAt = now

    this.reconnectCallbacks.forEach(callback => {
      try {
        callback()
      } catch (error) {
        this.options.logger?.error?.('[Socket.IO] Error in reconnect callback:', error)
      }
    })
  }

  private updateState(nextState: Partial<SocketClientState>): void {
    this.state = {
      ...this.state,
      ...nextState,
    }
    this.stateListeners.forEach(listener => {
      listener(this.state)
    })
  }
}

export function createAuthenticatedSocketClient(
  options: AuthenticatedSocketClientOptions
): AuthenticatedSocketClient {
  return new AuthenticatedSocketClientImpl(options)
}

export const createSocketClient = createAuthenticatedSocketClient
