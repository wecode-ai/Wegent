import { registerHooks } from 'node:module'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'
import { openConnectionPackage } from './package-worker.js'

const allowBridge = process.env.WEWORK_PACKAGE_BRIDGE === '1'
const allowSecureStorage = allowBridge && process.env.WEWORK_PACKAGE_SECURE_STORAGE === '1'
const allowGitBridge = allowBridge && process.env.WEWORK_PACKAGE_GIT_BRIDGE === '1'
delete process.env.WEWORK_PACKAGE_BRIDGE
delete process.env.WEWORK_PACKAGE_SECURE_STORAGE
delete process.env.WEWORK_PACKAGE_GIT_BRIDGE

if (typeof registerHooks === 'function') {
  const hostModuleBase = new URL('./package-worker-process.js', import.meta.url).href
  const gitBridgeClientUrl = new URL('./git-bridge-client.js', import.meta.url).href
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === '@wegent/dsh-plugin-runtime' ||
        specifier.startsWith('@wegent/dsh-plugin-runtime/')
      ) {
        return nextResolve(specifier, { ...context, parentURL: hostModuleBase })
      }
      if (allowGitBridge && specifier === '@wegent/dsh-executor-runtime/client') {
        return { url: gitBridgeClientUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
}

const active = new Map()
const bridgeCalls = new Map()
let bridgeSequence = 0
let receiver

function deserializeError(error) {
  const instance = new ConnectionError(error.code, error.message, {
    retryAfterMs: error.retryAfterMs,
  })
  if (typeof error.providerCode === 'string') instance.providerCode = error.providerCode
  return instance
}

function sendBridge(payload, signal) {
  signal?.throwIfAborted()
  if (!process.connected) {
    return Promise.reject(
      new ConnectionError('connection_unavailable', 'Connection process disconnected')
    )
  }
  const id = ++bridgeSequence
  const pending = Promise.withResolvers()
  const onAbort = () => {
    if (!bridgeCalls.has(id)) return
    bridgeCalls.delete(id)
    if (process.connected) process.send({ type: 'bridgeCancel', id })
    pending.reject(signal.reason)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  bridgeCalls.set(id, {
    resolve(value) {
      signal?.removeEventListener('abort', onAbort)
      pending.resolve(value)
    },
    reject(error) {
      signal?.removeEventListener('abort', onAbort)
      pending.reject(error)
    },
  })
  process.send({ type: 'bridgeCall', id, ...payload }, error => {
    if (!error) return
    const entry = bridgeCalls.get(id)
    bridgeCalls.delete(id)
    entry?.reject(
      new ConnectionError('connection_unavailable', 'Connection host IPC channel closed')
    )
  })
  return pending.promise
}

const bridge = allowBridge
  ? {
      inventory: (params, signal) => sendBridge({ kind: 'inventory', params }, signal),
      request: (method, params, options) =>
        sendBridge(
          {
            kind: 'request',
            method,
            params,
            ...(typeof options?.requestId === 'string' ? { requestId: options.requestId } : {}),
          },
          options?.signal
        ),
      ...(allowSecureStorage
        ? {
            secureStorage: (method, scope, key, value) =>
              sendBridge({ kind: 'secureStorage', method, scope, key, value }),
          }
        : {}),
    }
  : undefined

if (allowGitBridge && bridge) {
  const { setGitBridgeHandler } = await import('./git-bridge-client.js')
  setGitBridgeHandler((method, params, options) => bridge.request(method, params, options))
}

process.on('disconnect', () => {
  const closed = new ConnectionError('connection_unavailable', 'Connection process disconnected')
  for (const call of bridgeCalls.values()) call.reject(closed)
  bridgeCalls.clear()
  receiver?.dispose()
  process.exit(0)
})

process.on('message', async message => {
  if (message?.type === 'bridgeResult') {
    const call = bridgeCalls.get(message.id)
    if (!call) return
    bridgeCalls.delete(message.id)
    if (message.error) call.reject(deserializeError(message.error))
    else call.resolve(message.result)
    return
  }
  if (message?.type === 'cancel') {
    active.get(message.id)?.abort()
    return
  }
  if (message?.type !== 'call' || !receiver || active.has(message.id)) return
  const { id, method, providerId, input } = message
  const controller = new AbortController()
  active.set(id, controller)
  try {
    const result = await receiver.call(method, providerId, input, controller.signal)
    if (process.connected) process.send({ type: 'result', id, result })
  } catch (error) {
    if (process.connected)
      process.send({
        type: 'result',
        id,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'connection_failed',
          message: error instanceof Error ? error.message : 'Connection provider failed',
          ...(typeof error?.providerCode === 'string' ? { providerCode: error.providerCode } : {}),
          ...(Number.isSafeInteger(error?.retryAfterMs)
            ? { retryAfterMs: error.retryAfterMs }
            : {}),
        },
      })
  } finally {
    active.delete(id)
  }
})

try {
  receiver = await openConnectionPackage(process.argv[2], { bridge })
  process.send({ type: 'ready' })
} catch {
  // Provider startup can throw text containing private data.
  process.send({ type: 'startupError', code: 'connection_package_failed' }, () => process.exit(1))
}
