import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'

const TIMEOUT_MS = 60_000
const DEPENDENCY_METHODS = new Set([
  'runtime.connections.dependencies.inventory',
  'runtime.connections.mcp',
  'runtime.connections.cli',
])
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
]

/**
 * Launch approved provider code without inheriting account or Executor credentials.
 * The request broker must enforce the caller's package and dependency scope.
 */
export async function startConnectionPackage(root, { home, request }) {
  const env = Object.fromEntries(
    NETWORK_ENV.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])
  )
  const child = fork(
    fileURLToPath(new URL('./package-worker-process.js', import.meta.url)),
    [root],
    {
      cwd: home,
      env: { ...env, HOME: home, USERPROFILE: home, ELECTRON_RUN_AS_NODE: '1' },
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    }
  )
  const calls = new Map()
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
  const die = () => {
    ready.reject(unavailable())
    for (const call of calls.values()) call.reject(unavailable())
  }
  child.on('error', error => {
    if (!started)
      console.warn('[wework-connections] package worker spawn failed', { code: error.code })
    die()
  })
  child.once('exit', (code, signal) => {
    if (!started)
      console.warn('[wework-connections] package worker exited during startup', {
        code,
        signal,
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
  child.on('message', async message => {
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
      if (message.error)
        call?.reject(new ConnectionError(message.error.code, message.error.message))
      else call?.resolve(message.result)
    }
    if (message?.type === 'dependency') {
      try {
        if (!DEPENDENCY_METHODS.has(message.method))
          throw new ConnectionError('connection_dependency_denied', 'Unsupported dependency method')
        const result = await request(message.method, message.params)
        send({ type: 'dependencyResult', id: message.id, result })
      } catch {
        send({ type: 'dependencyResult', id: message.id, error: true })
      }
    }
  })
  let stopping
  const dispose = () => {
    stopping ??= (async () => {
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
  const startupDeadline = setTimeout(() => ready.reject(unavailable()), TIMEOUT_MS)
  try {
    await ready.promise
  } catch (error) {
    await dispose()
    throw error
  } finally {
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
      const abort = () => {
        send({ type: 'cancel', id })
        response.reject(signal.reason)
      }
      const timer = setTimeout(() => {
        send({ type: 'cancel', id })
        response.reject(new ConnectionError('connection_timeout', 'Connection process timed out'))
      }, TIMEOUT_MS)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        send({ type: 'call', id, method, providerId, input })
        return await response.promise
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        calls.delete(id)
      }
    },
  }
}
