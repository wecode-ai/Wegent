import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'
import { createScopedPackages } from './scoped-packages.js'

export function createAccountPackages(inventory) {
  const scope = 'account'
  const active = new Map()
  const providers = new Map()
  let owner
  let pending
  let disposed = false

  function accountChanged() {
    return new ConnectionError('observation_owner_changed', 'Connection package account changed')
  }

  async function currentOwner() {
    const { accountKey } = await inventory({ accountOnly: true })
    if (!accountKey) throw accountChanged()
    return accountKey
  }

  async function clear() {
    const previous = [...active.values()]
    active.clear()
    providers.clear()
    await Promise.all(previous.map(item => item.stop()))
  }

  function removeProviders(item) {
    for (const id of item.providers) providers.delete(id)
  }

  async function prepare(key, checksum, accountKey) {
    const { root, accountKey: actual } = await inventory({ key, checksum })
    if (actual !== accountKey) throw accountChanged()
    const home = await mkdtemp(join(tmpdir(), 'wework-account-connection-'))
    const cleanup = () => rm(home, { recursive: true, force: true })
    const packages = createScopedPackages(() => '')
    try {
      const worker = await packages.start(scope, root, {
        home,
        sha256: checksum.replace(/^sha256:/, ''),
        cleanup,
      })
      return { ...worker, packages, checksum }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  async function reconcile() {
    const accountKey = await currentOwner()
    if (owner !== accountKey) {
      owner = accountKey
      await clear()
    }
    const snapshot = await inventory({})
    if (snapshot.accountKey !== owner) throw accountChanged()
    const desired = new Map(snapshot.items.map(entry => [entry.key, entry.checksum]))
    for (const [key, current] of active) {
      if (desired.has(key) && current.alive()) continue
      active.delete(key)
      removeProviders(current)
      await current.stop()
    }
    for (const [key, checksum] of desired) {
      const previous = active.get(key)
      if (disposed || previous?.checksum === checksum) continue
      try {
        const next = await prepare(key, checksum, accountKey)
        try {
          if (disposed || (await currentOwner()) !== accountKey) throw accountChanged()
          if (next.providers.some(id => providers.has(id) && providers.get(id) !== previous))
            throw new ConnectionError('connection_already_active', 'Provider is already active')
        } catch (error) {
          await next.stop()
          throw error
        }
        if (previous) removeProviders(previous)
        active.set(key, next)
        for (const id of next.providers) providers.set(id, next)
        await previous?.stop()
      } catch (error) {
        console.warn('[wework-connections] account package could not start', {
          code: error.code ?? 'connection_package_unavailable',
        })
      }
    }
  }

  function find(id) {
    const item = providers.get(id)
    return item?.alive() ? item : undefined
  }

  return {
    refresh() {
      if (disposed) return Promise.resolve()
      pending ??= reconcile().finally(() => {
        pending = undefined
      })
      return pending
    },
    async catalog() {
      if ((await currentOwner()) !== owner) return []
      return [...active.values()].flatMap(item => (item.alive() ? item.catalog : []))
    },
    has: id => Boolean(find(id)),
    async call(id, method, input, signal) {
      if ((await currentOwner()) !== owner) throw accountChanged()
      const item = find(id)
      if (!item) throw new ConnectionError('connection_unavailable', 'Connection is inactive')
      return item.packages.call(scope, id, method, input, signal)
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
