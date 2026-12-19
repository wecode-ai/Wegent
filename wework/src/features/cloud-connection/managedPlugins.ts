import type { Context } from '@deepseek-ai/cordis'
import type { CloudConnectionContextValue, ManagedPluginControls } from './CloudConnectionContext'

async function loadClient(ctx: Context, source: string, signal: AbortSignal) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  try {
    const [plugin, React, { Button }, { managedPluginServices }] = await Promise.all([
      import(/* @vite-ignore */ url),
      import('react'),
      import('@/components/ui/button'),
      import('@extensions/managed-plugins'),
    ])
    signal.throwIfAborted()
    const fiber = ctx.plugin(plugin, { ...managedPluginServices, React, Button })
    try {
      return await fiber
    } catch (error) {
      await fiber.dispose()
      throw error
    }
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function startManagedPlugins(
  ctx: Context,
  session: CloudConnectionContextValue,
  update: (controls: ManagedPluginControls) => void
) {
  const { apiBaseUrl, getTokenForAccount } = session
  const userId = session.user?.id
  const owner = crypto.randomUUID()
  const backend = ctx.wework.backend.scope('managed-plugins')
  const lifetime = new AbortController()
  const { signal } = lifetime
  let timer: ReturnType<typeof setTimeout> | undefined
  const clients = new Map<string, Awaited<ReturnType<typeof loadClient>>>()
  let items: ManagedPluginControls['items'] = []
  let busy = false

  async function reset() {
    const previous = [...clients.values()]
    clients.clear()
    await Promise.all(previous.map(client => client.dispose()))
  }

  async function release() {
    await Promise.all([reset(), backend.request('release', { owner })]).catch(() => {})
  }

  async function refresh(change?: { id: string; enabled: boolean }) {
    if (busy || signal.aborted) return
    busy = true
    clearTimeout(timer)
    if (change) update({ items, busy, failed: false, refresh })
    let failed = false
    let changed = Boolean(change)
    try {
      const token = getTokenForAccount?.(apiBaseUrl, userId)
      if (!token || !apiBaseUrl || !userId) throw Error('Missing session')
      const result = await backend.request<{
        items: ManagedPluginControls['items']
        clients: { client: string; hash: string }[]
      } | null>('sync', { owner, apiBaseUrl, userId, token, change })
      if (signal.aborted) return await release()
      if (!result) return
      changed = true
      items = result.items
      const keep = new Set(result.clients.map(p => p.hash))
      for (const [hash, fiber] of clients) {
        if (keep.has(hash)) continue
        clients.delete(hash)
        await fiber.dispose()
      }
      for (const plugin of result.clients) {
        if (clients.has(plugin.hash)) continue
        const fiber = await loadClient(ctx, plugin.client, signal)
        if (signal.aborted) {
          await fiber.dispose()
          return
        }
        clients.set(plugin.hash, fiber)
      }
    } catch {
      failed = true
      await release()
      if (!signal.aborted) console.warn('[Managed plugins] Synchronization failed')
    } finally {
      busy = false
      if (!signal.aborted) {
        if (changed || failed) update({ items, busy, failed, refresh })
        timer = setTimeout(refresh, 240000)
      }
    }
  }
  void refresh()
  return () => {
    lifetime.abort()
    clearTimeout(timer)
    void release()
  }
}
