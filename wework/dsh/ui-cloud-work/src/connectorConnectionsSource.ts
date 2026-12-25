import {
  authorizeWegentConnector,
  connectorAuthorizationErrorMessage,
  listWegentConnectorApps,
  notifyConnectorAuthorizationChanged,
  refreshWegentConnector,
  type WegentConnectorApp,
} from '@/api/cloud/connectorApps'
import { openConnectorAuthorizationWindow } from '@/lib/connector-authorization-window'
import type { useTranslation } from '@/hooks/useTranslation'
export interface ConnectorConnectionsProps {
  apiBaseUrl: string | null
  token: string | null
}

type ConnectionAction = 'refresh' | 'authorize'

/** Catalog reads and authorization receipts are fenced by one settings account owner. */
export function createConnectorConnectionsSource({ apiBaseUrl, token }: ConnectorConnectionsProps) {
  let snapshot = {
    apps: [] as WegentConnectorApp[],
    loading: Boolean(apiBaseUrl && token),
    error: null as string | null,
    pending: null as { slug: string; action: ConnectionAction } | null,
  }
  const listeners = new Set<() => void>()
  let translator: ReturnType<typeof useTranslation>['t'] | undefined
  let epoch = 0
  let readRevision = 0
  let actionRevision = 0
  const publish = (patch: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...patch }
    listeners.forEach(listener => listener())
  }
  const active = () => listeners.size > 0
  async function load(slug?: string) {
    if (!apiBaseUrl || !token || !active() || !translator) return
    const revision = ++readRevision
    const generation = epoch
    const t = translator
    const current = () => active() && generation === epoch && revision === readRevision
    try {
      const catalog = await listWegentConnectorApps(apiBaseUrl, token, undefined, slug)
      if (!current()) return
      const apps = slug
        ? snapshot.apps.flatMap(app =>
            app.slug === slug ? catalog.filter(item => item.slug === slug) : [app]
          )
        : catalog
      publish({ apps, error: null })
    } catch {
      if (current()) publish({ error: t('workbench.connector_connections_load_failed') })
    } finally {
      if (current()) publish({ loading: false })
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void, t: NonNullable<typeof translator>) {
      const shouldLoad = !active() || translator !== t
      translator = t
      listeners.add(listener)
      if (shouldLoad) void load()
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (!active()) {
            epoch++
            readRevision++
          }
        })
      }
    },
    retry: () => load(),
    cancelAuthorization() {
      if (snapshot.pending?.action !== 'authorize') return
      actionRevision++
      publish({ pending: null })
    },
    async updateConnection(app: WegentConnectorApp, action: ConnectionAction) {
      if (!apiBaseUrl || !token || !active() || !translator || snapshot.pending) return
      const generation = epoch
      const revision = ++actionRevision
      const t = translator
      const current = () => active() && generation === epoch && revision === actionRevision
      publish({ pending: { slug: app.slug, action }, error: null })
      try {
        if (action === 'refresh') {
          await refreshWegentConnector(apiBaseUrl, token, app.slug)
          if (!current()) return
          notifyConnectorAuthorizationChanged(app.slug)
        } else {
          await authorizeWegentConnector(
            apiBaseUrl,
            token,
            app.slug,
            openConnectorAuthorizationWindow,
            { isCurrent: current }
          )
        }
        if (current()) await load(app.slug)
      } catch (cause) {
        if (!current() || (cause as { name?: string } | null)?.name === 'AbortError') return
        publish({
          error:
            action === 'refresh'
              ? cause instanceof Error
                ? cause.message
                : t('workbench.connector_refresh_failed')
              : connectorAuthorizationErrorMessage(cause, app.name, t),
        })
      } finally {
        if (current()) publish({ pending: null })
      }
    },
  }
}
