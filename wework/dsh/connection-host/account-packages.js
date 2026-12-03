import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'
import { createScopedPackages } from './scoped-packages.js'

export function createAccountPackages(inventory) {
  const scope = 'account'
  const packages = createScopedPackages(() => '')
  const active = new Map()
  let pending
  let disposed = false

  async function reconcile() {
    let desired
    try {
      const { items } = await inventory({})
      desired = new Map(items.map(entry => [entry.key, entry.checksum]))
    } catch {
      desired = new Map()
    }
    for (const [key, current] of active) {
      if (desired.get(key) === current.checksum && current.alive()) continue
      active.delete(key)
      await current.stop()
    }
    for (const [key, checksum] of desired) {
      if (disposed || active.has(key)) continue
      let home
      try {
        const { root } = await inventory({ key, checksum })
        home = await mkdtemp(join(tmpdir(), 'wework-account-connection-'))
        const cleanup = () => rm(home, { recursive: true, force: true })
        const worker = await packages.start(scope, root, {
          home,
          sha256: checksum.replace(/^sha256:/, ''),
          cleanup,
          request: async () => {
            throw new ConnectionError(
              'connection_dependency_denied',
              'This package has no bound dependency'
            )
          },
        })
        active.set(key, { ...worker, checksum })
      } catch (error) {
        if (home) await rm(home, { recursive: true, force: true })
        console.warn('[wework-connections] account package could not start', {
          code: error.code ?? 'connection_package_unavailable',
        })
      }
    }
  }

  return {
    refresh() {
      if (disposed) return Promise.resolve()
      pending ??= reconcile().finally(() => {
        pending = undefined
      })
      return pending
    },
    catalog: () => packages.catalog(scope),
    has: id => packages.has(scope, id),
    call: (id, method, input, signal) => packages.call(scope, id, method, input, signal),
    async dispose() {
      disposed = true
      try {
        await pending
      } finally {
        await packages.dispose()
      }
    },
  }
}
