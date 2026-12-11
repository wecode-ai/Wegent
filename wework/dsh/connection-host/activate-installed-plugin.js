import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const DEFAULT_ACTIVATION_TIMEOUT_MS = 15_000
const DEFAULT_CLEANUP_TIMEOUT_MS = 2_000

function defaultConnectionError(code, message, options) {
  return Object.assign(new Error(message, options), { name: 'ConnectionError', code })
}

function abortReason(signal, createError) {
  if (signal.reason instanceof Error) return signal.reason
  return createError('connection_unavailable', 'Connection plugin activation timed out')
}

function waitWithTimeout(promise, timeoutMs) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, timeoutMs)
  })
  return Promise.race([Promise.resolve(promise).catch(() => undefined), timeout]).finally(() => {
    clearTimeout(timer)
  })
}

function raceWithSignal(promise, signal, createError) {
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => undefined)
    return Promise.reject(abortReason(signal, createError))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal, createError))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function outside(root, target) {
  const offset = relative(root, target)
  return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)
}

function requiredServices(inject) {
  if (!inject) return []
  if (Array.isArray(inject)) return inject.filter(name => typeof name === 'string')
  if (typeof inject === 'object') return Object.keys(inject)
  return []
}

function hasService(ctx, serviceName) {
  if (typeof ctx.get === 'function' && ctx.get(serviceName) !== undefined) return true
  if (ctx.root && typeof ctx.root.get === 'function' && ctx.root.get(serviceName) !== undefined) {
    return true
  }
  return ctx[serviceName] !== undefined || ctx.root?.[serviceName] !== undefined
}

/**
 * Dynamically activate an already-enabled installed connection plugin inside
 * the running Core DSH host without restarting or reloading the renderer window.
 */
export function createInstalledPluginActivator({
  ctx,
  profileRoot,
  registry,
  parseConnections,
  publishHost,
  createError = defaultConnectionError,
  importModule = specifier => import(specifier),
  activationTimeoutMs = DEFAULT_ACTIVATION_TIMEOUT_MS,
  cleanupTimeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
}) {
  const pending = new Map()

  async function activate(packageName, controller, externalSignal) {
    if (typeof packageName !== 'string' || !PACKAGE_PATTERN.test(packageName)) {
      throw createError('invalid_connection', 'Invalid installed plugin identity')
    }
    if (!profileRoot) {
      throw createError('connection_unavailable', 'Connection profile root is required')
    }
    const onExternalAbort = () =>
      controller.abort(
        externalSignal?.reason instanceof Error
          ? externalSignal.reason
          : createError('connection_unavailable', 'Connection plugin activation cancelled')
      )
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timeout = setTimeout(() => {
      controller.abort(
        createError('connection_unavailable', 'Connection plugin activation timed out')
      )
    }, activationTimeoutMs)
    const signal = controller.signal
    let fiber
    try {
      const manifestPath = join(profileRoot, 'package.json')
      let manifest
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      } catch (error) {
        throw createError('connection_unavailable', 'Connection profile manifest unavailable', {
          cause: error,
        })
      }
      const enabled = new Set(manifest.dsh?.profile?.bundles ?? [])
      if (!Object.hasOwn(manifest.dependencies ?? {}, packageName) || !enabled.has(packageName)) {
        throw createError('plugin_disabled', 'Connection plugin is not enabled')
      }
      const packageDir = join(profileRoot, 'node_modules', ...packageName.split('/'))
      let declaration
      try {
        declaration = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
      } catch (error) {
        throw createError('connection_unavailable', 'Connection plugin manifest unavailable', {
          cause: error,
        })
      }
      if (declaration.name !== packageName) {
        throw createError(
          'invalid_connection',
          'Installed plugin identity does not match its manifest'
        )
      }
      const definition = parseConnections(declaration)
      if (!definition) {
        throw createError('invalid_connection', 'Missing wework.connections declaration')
      }
      const expectedProviderIds = definition.providers.map(
        provider => `${packageName}/${provider.id}`
      )
      if (expectedProviderIds.every(id => registry.entries.has(id))) {
        await raceWithSignal(publishHost(false, signal), signal, createError)
        return { activated: true, providerIds: expectedProviderIds }
      }
      const canonicalPackageDir = await realpath(packageDir)
      const entryCandidate = resolve(
        canonicalPackageDir,
        typeof declaration.main === 'string' && declaration.main.trim()
          ? declaration.main.trim()
          : 'index.js'
      )
      const canonicalEntry = await realpath(entryCandidate).catch(error => {
        throw createError('connection_unavailable', 'Connection plugin entrypoint unavailable', {
          cause: error,
        })
      })
      if (outside(canonicalPackageDir, canonicalEntry)) {
        throw createError(
          'invalid_connection',
          'Connection plugin entrypoint escapes its package root'
        )
      }
      const loaded = await raceWithSignal(
        importModule(pathToFileURL(canonicalEntry).href),
        signal,
        createError
      )
      if (signal.aborted) throw abortReason(signal, createError)
      const plugin =
        loaded && typeof loaded.apply === 'function'
          ? loaded
          : loaded?.default &&
              (typeof loaded.default === 'function' || typeof loaded.default?.apply === 'function')
            ? loaded.default
            : null
      if (!plugin) {
        throw createError('invalid_connection', 'Connection plugin does not export apply()')
      }
      const missingService = requiredServices(plugin.inject).find(
        service => !hasService(ctx, service)
      )
      if (missingService) {
        throw createError(
          'connection_unavailable',
          `Required host service is unavailable: ${missingService}`
        )
      }
      fiber = ctx.plugin(plugin)
      await raceWithSignal(fiber, signal, createError)
      if (signal.aborted) throw abortReason(signal, createError)
      if (!expectedProviderIds.every(id => registry.entries.has(id))) {
        throw createError(
          'connection_unavailable',
          'Connection plugin did not register all declared providers'
        )
      }
      await raceWithSignal(publishHost(false, signal), signal, createError)
      return { activated: true, providerIds: expectedProviderIds }
    } catch (error) {
      if (fiber) {
        const disposeFiber = () => Promise.resolve(fiber?.dispose?.()).catch(() => undefined)
        await waitWithTimeout(disposeFiber(), cleanupTimeoutMs)
        void Promise.resolve(fiber).then(disposeFiber, () => undefined)
      }
      throw error
    } finally {
      clearTimeout(timeout)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  return function activateInstalledPlugin(packageName, signal) {
    const existing = pending.get(packageName)
    if (existing && !existing.controller.signal.aborted) {
      return signal ? raceWithSignal(existing.promise, signal, createError) : existing.promise
    }
    const controller = new AbortController()
    const entry = { controller, promise: null }
    const clearPending = () => {
      if (pending.get(packageName) === entry) pending.delete(packageName)
    }
    controller.signal.addEventListener('abort', clearPending, { once: true })
    const operation = activate(packageName, controller, signal).finally(clearPending)
    entry.promise = operation
    if (!controller.signal.aborted) pending.set(packageName, entry)
    return operation
  }
}
