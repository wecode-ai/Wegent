import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'
import { createScopedPackages } from './scoped-packages.js'

function snapshotFingerprint(accountKey, snapshot) {
  const items = Array.isArray(snapshot?.items)
    ? snapshot.items
        .map(entry => [entry.key, entry.checksum, entry.version ?? ''])
        .sort((left, right) =>
          left[0] < right[0]
            ? -1
            : left[0] > right[0]
              ? 1
              : left[1] < right[1]
                ? -1
                : left[1] > right[1]
                  ? 1
                  : left[2] < right[2]
                    ? -1
                    : left[2] > right[2]
                      ? 1
                      : 0
        )
    : []
  return JSON.stringify([accountKey ?? null, snapshot?.revision ?? null, items])
}

export function createAccountPackages(
  inventory,
  {
    scope = 'account',
    tempPrefix = 'wework-account-connection-',
    label = 'account',
    allowActions = false,
    allowEmptyOwner = false,
    workerOptions,
  } = {}
) {
  const active = new Map()
  const providers = new Map()
  const failedKeys = new Set()
  let desired = new Map()
  let owner
  let lastRevision
  let lastFingerprint
  let lastComplete = false
  let pending
  let disposed = false

  function accountChanged() {
    return new ConnectionError('observation_owner_changed', 'Connection package account changed')
  }

  async function currentOwner() {
    const { accountKey } = await inventory({ accountOnly: true })
    if (!accountKey) {
      if (allowEmptyOwner) return null
      throw accountChanged()
    }
    return accountKey
  }

  async function isAuthorized(item, accountKey) {
    let decision
    try {
      decision = await inventory({ key: item.key, checksum: item.checksum, authorizeOnly: true })
    } catch {
      throw new ConnectionError(
        'connection_package_unavailable',
        'Current account connection inventory is unavailable'
      )
    }
    if (decision.accountKey !== accountKey || owner !== accountKey) throw accountChanged()
    return decision.authorized === true
  }

  async function clear() {
    const previous = [...active.values()]
    active.clear()
    providers.clear()
    failedKeys.clear()
    desired.clear()
    lastRevision = undefined
    lastFingerprint = undefined
    lastComplete = false
    await Promise.all(previous.map(item => item.stop()))
  }

  async function retire(item) {
    if (active.get(item.key) !== item) return
    active.delete(item.key)
    for (const id of item.providers) providers.delete(id)
    lastRevision = undefined
    lastFingerprint = undefined
    lastComplete = false
    await item.stop()
  }

  async function prepare(key, checksum, accountKey) {
    const { root, accountKey: actual } = await inventory({ key, checksum })
    if (actual !== accountKey) throw accountChanged()
    const custom = (await workerOptions?.({ key, checksum, root, accountKey })) ?? {}
    let home = custom.home
    let cleanup = custom.cleanup
    if (!home) {
      home = await mkdtemp(join(tmpdir(), tempPrefix))
      cleanup = () => rm(home, { recursive: true, force: true })
    }
    const packages = createScopedPackages(() => '', { allowActions })
    try {
      const worker = await packages.start(scope, root, {
        home,
        sha256: checksum.replace(/^sha256:/, ''),
        cleanup,
        bridge: custom.bridge,
        ownerId: custom.ownerId,
        allowSecureStorage: custom.allowSecureStorage === true,
        allowGitBridge: custom.allowGitBridge === true,
      })
      return { ...worker, packages, key, checksum }
    } catch (error) {
      await cleanup?.()
      throw error
    }
  }

  async function reconcile() {
    const snapshot = await inventory({})
    const accountKey = snapshot?.accountKey || null
    if (!accountKey) {
      if (allowEmptyOwner) {
        if (owner !== null) {
          owner = null
          await clear()
        }
        lastRevision = null
        lastFingerprint = snapshotFingerprint(null, { revision: null, items: [] })
        lastComplete = true
        return {
          changed: false,
          complete: true,
          accountKey: null,
          revision: null,
          fingerprint: lastFingerprint,
        }
      }
      throw accountChanged()
    }
    let changed = false
    if (owner !== accountKey) {
      owner = accountKey
      await clear()
      changed = true
    }
    const nextFingerprint = snapshotFingerprint(accountKey, snapshot)
    const nextRevision = snapshot?.revision ?? null
    if (
      !changed &&
      lastComplete &&
      failedKeys.size === 0 &&
      lastFingerprint === nextFingerprint &&
      active.size === desired.size &&
      [...active.values()].every(item => item.alive())
    ) {
      lastRevision = nextRevision
      return {
        changed: false,
        complete: true,
        accountKey,
        revision: nextRevision,
        fingerprint: nextFingerprint,
      }
    }
    desired = new Map(
      (Array.isArray(snapshot?.items) ? snapshot.items : []).map(entry => [
        entry.key,
        entry.checksum,
      ])
    )
    failedKeys.clear()
    for (const [key, current] of active) {
      if (desired.get(key) === current.checksum && current.alive()) continue
      changed = true
      await retire(current)
    }
    for (const [key, checksum] of desired) {
      if (disposed) {
        failedKeys.add(key)
        continue
      }
      if (active.has(key)) continue
      changed = true
      try {
        const next = await prepare(key, checksum, accountKey)
        try {
          if (!(await isAuthorized(next, accountKey)) || disposed)
            throw new ConnectionError('connection_unavailable', 'Connection is inactive')
          if (next.providers.some(id => providers.has(id)))
            throw new ConnectionError('connection_already_active', 'Provider is already active')
        } catch (error) {
          await next.stop()
          throw error
        }
        active.set(key, next)
        for (const id of next.providers) providers.set(id, next)
      } catch (error) {
        failedKeys.add(key)
        console.warn(`[wework-connections] ${label} package could not start`, {
          code: error.code ?? 'connection_package_unavailable',
        })
      }
    }
    const complete =
      !disposed &&
      failedKeys.size === 0 &&
      active.size === desired.size &&
      [...active.values()].every(item => item.alive())
    lastComplete = complete
    lastRevision = complete ? nextRevision : undefined
    lastFingerprint = complete ? nextFingerprint : undefined
    return {
      changed,
      complete,
      accountKey,
      revision: nextRevision,
      fingerprint: complete ? nextFingerprint : undefined,
    }
  }

  function find(id) {
    const item = providers.get(id)
    return item?.alive() && desired.get(item.key) === item.checksum ? item : undefined
  }

  function needsRetry() {
    return (
      failedKeys.size > 0 ||
      active.size < desired.size ||
      [...active.values()].some(item => !item.alive())
    )
  }

  return {
    refresh() {
      if (disposed) return Promise.resolve()
      pending ??= reconcile().finally(() => {
        pending = undefined
      })
      return pending
    },
    async catalog(options = {}, signal) {
      if (options.providerId) {
        const item = find(options.providerId)
        if (!item) return []
        const accountKey = owner
        if (!(await isAuthorized(item, accountKey))) await retire(item)
        if (find(options.providerId) !== item) return []
        const page = await item.packages.catalog(scope, options, signal)
        return owner === accountKey && find(options.providerId) === item ? page : []
      }
      const activeOwner = await currentOwner()
      if (activeOwner !== owner || (!activeOwner && allowEmptyOwner)) return []
      const current = [...active.values()].filter(
        item => item.alive() && desired.get(item.key) === item.checksum
      )
      if (options.checkAccounts === false) return current.flatMap(item => item.catalog)
      const accountKey = owner
      const pages = await Promise.all(
        current.map(async item => {
          // Preserve the legacy full catalog's activation snapshot without
          // checking every provider when the account directory is opened.
          item.checkedCatalog ??= (async () => {
            if (!(await isAuthorized(item, accountKey))) {
              await retire(item)
              return []
            }
            const checked = await item.packages.catalog(scope)
            if (checked.length === item.catalog.length) return checked
            // Worker failures can leave the checked page incomplete. Keep the
            // directory entry discoverable and retry the check on the next read.
            item.checkedCatalog = undefined
            return item.catalog
          })().catch(error => {
            item.checkedCatalog = undefined
            console.warn(`[wework-connections] ${label} package check failed`, {
              code: error.code ?? 'connection_package_unavailable',
            })
            return []
          })
          const page = await item.checkedCatalog
          return active.get(item.key) === item && desired.get(item.key) === item.checksum
            ? page
            : []
        })
      )
      const authenticatedOwner = await currentOwner()
      return authenticatedOwner === accountKey && owner === accountKey ? pages.flat() : []
    },
    has: id => Boolean(find(id)),
    isRefreshing: () => Boolean(pending),
    needsRetry,
    hasDeadWorker: needsRetry,
    state: () => ({
      owner,
      revision: lastRevision,
      fingerprint: lastFingerprint,
      complete: lastComplete,
      failedCount: failedKeys.size,
    }),
    async call(id, method, input, signal) {
      const item = find(id)
      if (!item) throw new ConnectionError('connection_unavailable', 'Connection is inactive')
      const authorized = await isAuthorized(item, owner)
      if (!authorized) await retire(item)
      if (!authorized || find(id) !== item)
        throw new ConnectionError('connection_unavailable', 'Connection is inactive')
      const result = await item.packages.call(scope, id, method, input, signal)
      if (find(id) !== item)
        throw new ConnectionError('connection_unavailable', 'Connection is inactive')
      return result
    },
    async dispose() {
      disposed = true
      try {
        await pending
      } finally {
        await clear()
      }
    },
  }
}
