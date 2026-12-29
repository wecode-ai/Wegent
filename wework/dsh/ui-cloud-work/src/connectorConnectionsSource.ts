import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  authorizeWegentConnector,
  connectorAuthorizationErrorMessage,
  disconnectWegentConnector,
  hasPersonalCredentials,
  listWegentConnectorApps,
  saveWegentConnectorCredentials,
  notifyConnectorAuthorizationChanged,
  refreshWegentConnector,
  type WegentConnectorApp,
} from '@/api/cloud/connectorApps'
import { ApiError } from '@/api/http'
import { openConnectorAuthorizationWindow } from '@/lib/connector-authorization-window'
import type { useTranslation } from '@/hooks/useTranslation'

export interface ConnectorConnectionsProps {
  apiBaseUrl: string | null
  token: string | null
}

type ConnectionAction = 'refresh' | 'authorize' | 'save' | 'disconnect'
export type PersonalChange =
  | { action: 'save'; fields: Record<string, string> }
  | { action: 'disconnect' }

type Owner = { apiBaseUrl: string; token: string }
type Translate = ReturnType<typeof useTranslation>['t']

/** The page reads the visible list once. Each row owns its subsequent updates. */
export function createConnectorConnectionsSource(owner: Owner) {
  return createAsyncResource('connector-settings', async signal => {
    const apps = await listWegentConnectorApps(owner.apiBaseUrl, owner.token, signal)
    const waiting = new Set<string>()
    const rows = new Map(apps.map(app => [app.slug, createConnectionRow(owner, app, waiting)]))
    return { rows, waiting }
  })
}

export type ConnectionRow = ReturnType<typeof createConnectionRow>

function createConnectionRow(
  { apiBaseUrl, token }: Owner,
  initial: WegentConnectorApp,
  waiting: Set<string>
) {
  let snapshot = {
    app: initial as WegentConnectorApp | undefined,
    error: null as ((t: Translate) => string) | null,
    reading: false,
    syncPending: false,
    pending: null as ConnectionAction | null,
  }
  const listeners = new Set<() => void>()
  let epoch = 0
  let readRevision = 0
  let actionRevision = 0
  const publish = (patch: Partial<typeof snapshot>) => {
    if (patch.syncPending === true) waiting.add(initial.slug)
    if (patch.syncPending === false) waiting.delete(initial.slug)
    snapshot = { ...snapshot, ...patch }
    listeners.forEach(listener => listener())
  }
  const active = () => listeners.size > 0
  async function reload() {
    if (!active()) return
    const current = ++readRevision
    publish({ reading: true })
    const { slug } = initial
    try {
      const catalog = await listWegentConnectorApps(apiBaseUrl, token, undefined, slug)
      if (!active() || current !== readRevision) return
      const app = catalog.find(item => item.slug === slug)
      publish({
        app,
        reading: false,
        error: null,
        syncPending: snapshot.syncPending && app?.connection.status === 'connected',
      })
    } catch {
      if (active() && current === readRevision)
        publish({ reading: false, error: t => t('workbench.connector_connections_load_failed') })
    }
  }
  async function synchronize() {
    const generation = epoch
    const synced = await notifyConnectorAuthorizationChanged(initial.slug)
    if (generation === epoch && active() && snapshot.syncPending !== (synced === false))
      publish({ syncPending: synced === false })
  }
  return {
    slug: initial.slug,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!active()) {
          epoch++
          readRevision++
        }
      }
    },
    reload,
    synchronize,
    toolsReady() {
      if (snapshot.syncPending) publish({ syncPending: false })
    },
    cancelAuthorization() {
      if (snapshot.pending !== 'authorize') return
      actionRevision++
      publish({ pending: null })
    },
    async changeCredentials(app: WegentConnectorApp, change: PersonalChange, t: Translate) {
      if (
        !active() ||
        snapshot.reading ||
        snapshot.pending ||
        app !== snapshot.app ||
        !hasPersonalCredentials(app)
      )
        return
      const generation = epoch
      const revision = ++actionRevision
      const current = () => active() && generation === epoch && revision === actionRevision
      const { slug } = app
      // Never store field values in the shared snapshot or publish them to the executor.
      publish({ pending: change.action, error: null, syncPending: false })
      try {
        if (change.action === 'save') {
          await saveWegentConnectorCredentials(
            apiBaseUrl,
            token,
            slug,
            app.credential_revision,
            change.fields
          )
        } else {
          await disconnectWegentConnector(apiBaseUrl, token, slug)
        }
        // Leaving settings during a save must not suppress the local directory update.
        if (change.action === 'save') await synchronize()
        else notifyConnectorAuthorizationChanged(slug)
      } catch (cause) {
        if (!current()) return
        if (cause instanceof ApiError && [404, 409].includes(cause.status)) {
          await reload()
          if (current()) publish({ error: t => t('workbench.connector_credentials_changed') })
          return
        }
        return t(
          change.action === 'save'
            ? 'workbench.connector_credentials_save_error'
            : 'workbench.connector_credentials_disconnect_error'
        )
      } finally {
        if (current()) publish({ pending: null })
      }
    },
    async updateConnection(app: WegentConnectorApp, action: 'refresh' | 'authorize') {
      if (!active() || snapshot.reading || snapshot.pending || app !== snapshot.app) return
      const generation = epoch
      const revision = ++actionRevision
      const current = () => active() && generation === epoch && revision === actionRevision
      publish({ pending: action, error: null })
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
      } catch (cause) {
        if (!current() || (cause as { name?: string } | null)?.name === 'AbortError') return
        publish({
          error: t =>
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
