import type { Context } from '@deepseek-ai/cordis'
import type { CloudConnectionContextValue } from './CloudConnectionContext'

interface Bundle {
  id: string
  version: string
  signature: string
  host: string
  client: string
}

// Bound decoded bytes before parsing or copying sources into the local RPC.
async function readManifest(
  response: Response
): Promise<{ user_id: number; revision?: string; plugins: Bundle[] | null }> {
  const reader = response.body?.getReader()
  if (!reader || !response.ok) throw Error('Module request failed')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = 1000000
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      remaining -= value.byteLength
      if (remaining < 0) throw Error('Module response too large')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel()
  }
}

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

export function startManagedPlugins(ctx: Context, session: CloudConnectionContextValue) {
  const { apiBaseUrl, getTokenForAccount } = session
  const userId = session.user?.id
  const owner = crypto.randomUUID()
  const backend = ctx.wework.backend.scope('managed-plugins')
  const lifetime = new AbortController()
  const { signal } = lifetime
  let timer: ReturnType<typeof setTimeout> | undefined
  const clients: Awaited<ReturnType<typeof loadClient>>[] = []
  let revision = ''
  let loaded = ''

  async function reset() {
    revision = ''
    loaded = ''
    await Promise.all(clients.splice(0).map(client => client.dispose()))
  }

  async function release() {
    await Promise.all([reset(), backend.request('release', { owner })]).catch(() => {})
  }

  async function refresh() {
    try {
      const token = getTokenForAccount?.(apiBaseUrl, userId)
      if (!token || !apiBaseUrl || !userId) return await release()
      const url = new URL(apiBaseUrl + '/users/me/managed-plugins')
      if (revision) url.searchParams.set('revision', revision)
      const response = await fetch(url.toString(), {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      })
      const body = await readManifest(response)
      if (body.user_id !== userId) throw Error('Invalid account')
      signal.throwIfAborted()
      const plugins = body.plugins
      if (revision && plugins === null) {
        if (await backend.request<boolean>('renew', { owner })) {
          if (!signal.aborted) timer = setTimeout(refresh, 240000)
          return
        }
        // The desktop host lost its lease while suspended. Fetch a fresh grant.
        await reset()
        if (!signal.aborted) void refresh()
        return
      }
      if (!Array.isArray(plugins)) throw Error('Invalid manifest')
      const hashes = await backend.request<string[]>('sync', { owner, apiBaseUrl, userId, plugins })
      if (signal.aborted) return await release()
      if (!plugins.length) await reset()
      const next = hashes.join(',')
      if (loaded !== next) {
        await reset()
        for (const plugin of plugins) {
          const client = await loadClient(ctx, plugin.client, signal)
          if (signal.aborted) return await client.dispose()
          clients.push(client)
        }
        loaded = next
      }
      revision = body.revision ?? next
    } catch {
      await release()
      if (!signal.aborted) console.warn('[Managed plugins] Synchronization failed')
    }
    if (!signal.aborted) timer = setTimeout(refresh, 240000)
  }

  void refresh()
  return () => {
    lifetime.abort()
    clearTimeout(timer)
    void release()
  }
}
