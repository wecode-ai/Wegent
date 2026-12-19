import {
  discardSkillPreview,
  getCachedMcpServers,
  listMcpServers,
  reloadMcpServers,
  type McpListResult,
  type SkillPreview,
} from '@/api/local/capabilities'

type InventoryError = '' | 'loadFailed' | 'reloadFailed' | 'statusFailed'

/** An active MCP panel owns progressive reads; detached reads cannot publish. */
export function createMcpInventoryResource() {
  const cached = getCachedMcpServers()
  let state = { entries: cached?.entries ?? [], loading: !cached, error: '' as InventoryError }
  let revision = 0
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch }
    listeners.forEach(listener => listener())
  }
  const refresh = async (reload = false) => {
    const current = ++revision
    if (reload) publish({ loading: true })
    const active = () => current === revision && listeners.size > 0
    let reloadFailed = false
    try {
      if (reload) {
        await reloadMcpServers().catch(() => {
          reloadFailed = true
        })
      }
      const result = await listMcpServers((progress: McpListResult) => {
        if (active()) publish({ entries: progress.entries })
      })
      if (active())
        publish({
          entries: result.entries,
          error: reloadFailed ? 'reloadFailed' : result.statusError ? 'statusFailed' : '',
        })
    } catch {
      if (active()) publish({ error: 'loadFailed' })
    } finally {
      if (active()) publish({ loading: false })
    }
  }
  return {
    getSnapshot: () => state,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) void refresh()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) revision++
      }
    },
  }
}

/** Own the executor staging token until it is installed, replaced, or released. */
export function createSkillPreviewResource() {
  let preview: SkillPreview | null = null
  const listeners = new Set<() => void>()
  const publish = (next: SkillPreview | null) => {
    preview = next
    listeners.forEach(listener => listener())
  }
  const release = (token: string) => {
    void discardSkillPreview(token).catch(error => {
      console.error('[Skills] Failed to release installation preview', error)
    })
  }
  return {
    getSnapshot: () => preview,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size && preview) {
          const token = preview.token
          preview = null
          release(token)
        }
      }
    },
    accept(next: SkillPreview) {
      if (!listeners.size) {
        release(next.token)
        return false
      }
      if (preview) release(preview.token)
      publish(next)
      return true
    },
    installed() {
      publish(null)
    },
    async discard() {
      if (!preview) return
      const current = preview
      await discardSkillPreview(current.token)
      if (preview === current) publish(null)
    },
  }
}
