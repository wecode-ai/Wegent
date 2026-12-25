import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'

const TIMEOUT_MS = 60_000
const CANCEL_GRACE_MS = 2_000
const NETWORK_ENV = [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'WEWORK_CONNECTION_RUNTIME_ROOT',
]

function serializeError(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'connection_failed',
    message: error instanceof Error ? error.message : 'Connection provider failed',
    ...(typeof error?.providerCode === 'string' ? { providerCode: error.providerCode } : {}),
    ...(Number.isSafeInteger(error?.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
  }
}

function deserializeError(error) {
  const instance = new ConnectionError(error.code, error.message, {
    retryAfterMs: error.retryAfterMs,
  })
  if (typeof error.providerCode === 'string') instance.providerCode = error.providerCode
  return instance
}

/**
 * Launch approved provider code without inheriting account or Executor credentials.
 */
export async function startConnectionPackage(
  root,
  { home, signal, bridge, ownerId, allowSecureStorage = false, allowGitBridge = false }
) {
  signal?.throwIfAborted()
  const env = Object.fromEntries(
    NETWORK_ENV.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])
  )
  const runtimeRoot =
    process.env.WEWORK_CONNECTION_RUNTIME_ROOT ||
    (existsSync(join(process.cwd(), 'runtime.json')) ? process.cwd() : undefined)
  const childEnv = {
    ...env,
    ...(runtimeRoot ? { WEWORK_CONNECTION_RUNTIME_ROOT: runtimeRoot } : {}),
    HOME: home,
    USERPROFILE: home,
    ELECTRON_RUN_AS_NODE: '1',
    ...(ownerId !== undefined && ownerId !== null
      ? { WEWORK_CONNECTION_OWNER_ID: String(ownerId) }
      : {}),
    ...(bridge ? { WEWORK_PACKAGE_BRIDGE: '1' } : {}),
    ...(bridge && allowSecureStorage ? { WEWORK_PACKAGE_SECURE_STORAGE: '1' } : {}),
    ...(bridge && allowGitBridge ? { WEWORK_PACKAGE_GIT_BRIDGE: '1' } : {}),
  }
  const child = fork(
    fileURLToPath(new URL('./package-worker-process.js', import.meta.url)),
    [root],
    {
      cwd: home,
      env: childEnv,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    }
  )
  const calls = new Map()
  const bridgeControllers = new Map()
  let sequence = 0
  const unavailable = () =>
    new ConnectionError('connection_unavailable', 'Connection process stopped')
  const closed = new Promise(resolve => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  const ready = Promise.withResolvers()
  let started = false
  let startupError
  let missingModule
  child.stderr.on('data', chunk => {
    // Report only known runtime categories. Provider output may contain private data.
    if (started) return
    const message = chunk.toString()
    startupError ??=
      /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|error while loading shared libraries|Running as root without --no-sandbox|GLIBC_[0-9.]+/.exec(
        message
      )?.[0]
    const missing = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(message)?.[1]
    if (missing && !missingModule) {
      missingModule =
        ['semver', '@wegent/dsh-plugin-runtime', 'ajv', 'ajv-formats'].find(
          name => name === missing
        ) ??
        [
          'package-worker-process.js',
          'package-worker.js',
          'connection-runtime.js',
          'connection-observations.js',
        ].find(name => missing.endsWith(`/${name}`) || missing.endsWith(`\\${name}`)) ??
        'other'
    }
  })
  const abortBridgeCalls = () => {
    for (const controller of bridgeControllers.values()) controller.abort(unavailable())
    bridgeControllers.clear()
  }
  const die = () => {
    abortBridgeCalls()
    ready.reject(unavailable())
    for (const call of calls.values()) call.reject(unavailable())
  }
  child.on('error', error => {
    if (!started)
      console.warn('[wework-connections] package worker spawn failed', { code: error.code })
    die()
  })
  child.once('exit', (code, exitSignal) => {
    if (!started && !signal?.aborted)
      console.warn('[wework-connections] package worker exited during startup', {
        code,
        signal: exitSignal,
        startupError,
        missingModule,
      })
    die()
  })
  child.once('disconnect', die)
  function send(message) {
    if (child.connected)
      child.send(message, error => {
        if (error) die()
      })
  }
  async function handleBridgeCall(message) {
    const { id, kind, method, params, scope, key, value, requestId } = message
    const controller = new AbortController()
    bridgeControllers.set(id, controller)
    try {
      if (!bridge) {
        throw new ConnectionError(
          'connection_dependency_denied',
          'This package has no bound dependency'
        )
      }
      let result
      if (kind === 'inventory') {
        result = await bridge.inventory(params, controller.signal)
      } else if (kind === 'request') {
        result = await bridge.request(method, params, {
          signal: controller.signal,
          ...(typeof requestId === 'string' ? { requestId } : {}),
        })
      } else if (kind === 'secureStorage') {
        if (!allowSecureStorage || typeof bridge.secureStorage !== 'function') {
          throw new ConnectionError(
            'connection_tool_denied',
            'Secure storage bridge is not allowed'
          )
        }
        result = await bridge.secureStorage(method, scope, key, value)
      } else {
        throw new ConnectionError('connection_tool_denied', 'Unsupported bridge request')
      }
      if (!controller.signal.aborted && child.connected) {
        send({ type: 'bridgeResult', id, result })
      }
    } catch (error) {
      if (!controller.signal.aborted && child.connected) {
        send({ type: 'bridgeResult', id, error: serializeError(error) })
      }
    } finally {
      bridgeControllers.delete(id)
    }
  }
  child.on('message', message => {
    if (message?.type === 'ready') {
      started = true
      ready.resolve()
    }
    if (message?.type === 'startupError')
      ready.reject(
        new ConnectionError('connection_package_failed', 'Connection package failed to start')
      )
    if (message?.type === 'result') {
      const call = calls.get(message.id)
      if (message.error) call?.reject(deserializeError(message.error))
      else call?.resolve(message.result)
    }
    if (message?.type === 'bridgeCancel') {
      bridgeControllers.get(message.id)?.abort()
    }
    if (message?.type === 'bridgeCall') {
      void handleBridgeCall(message)
    }
  })
  let stopping
  const dispose = () => {
    stopping ??= (async () => {
      abortBridgeCalls()
      const force = setTimeout(() => child.kill('SIGKILL'), 2000)
      try {
        if (child.connected) child.disconnect()
        await closed
      } finally {
        clearTimeout(force)
      }
    })()
    return stopping
  }
  const abortStartup = () => ready.reject(signal.reason)
  signal?.addEventListener('abort', abortStartup, { once: true })
  const startupDeadline = setTimeout(() => ready.reject(unavailable()), TIMEOUT_MS)
  try {
    await ready.promise
  } catch (error) {
    await dispose()
    throw error
  } finally {
    signal?.removeEventListener('abort', abortStartup)
    clearTimeout(startupDeadline)
  }

  return {
    dispose,
    closed,
    alive: () => child.connected,
    async call(method, providerId, input, signal) {
      signal?.throwIfAborted()
      if (!child.connected) throw unavailable()
      const id = ++sequence
      const response = Promise.withResolvers()
      calls.set(id, response)
      const cancel = reason => {
        if (calls.get(id) !== response) return
        const cancelled = Promise.withResolvers()
        calls.set(id, cancelled)
        send({ type: 'cancel', id })
        response.reject(reason)
        const grace = setTimeout(() => {
          void dispose().catch(() => {})
        }, CANCEL_GRACE_MS)
        const settled = () => {
          clearTimeout(grace)
          calls.delete(id)
        }
        void cancelled.promise.then(settled, settled)
      }
      const abort = () => cancel(signal.reason)
      const timer = setTimeout(
        () => cancel(new ConnectionError('connection_timeout', 'Connection process timed out')),
        TIMEOUT_MS
      )
      signal?.addEventListener('abort', abort, { once: true })
      try {
        send({ type: 'call', id, method, providerId, input })
        return await response.promise
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (calls.get(id) === response) calls.delete(id)
      }
    },
  }
}
