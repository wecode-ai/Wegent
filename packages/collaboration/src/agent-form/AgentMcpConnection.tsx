// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '../markdown/Button'
import type { CollaborationLocale } from '../i18n'
import type { agentEditorMessages } from './agentEditorMessages'
import { resourceUrl } from './mcpAuthentication'

type App = {
  slug: string
  name: string
  auth_type: string
  oauth_resource_sha256?: string
  connection: { status: string; external_account_name: string | null }
}
type Adapter = {
  manage(): void
  register?(url: string, signal: AbortSignal): Promise<App>
  list(signal: AbortSignal, slug?: string): Promise<App[]>
  authorize(slug: string, name: string, done: () => void): ReactNode
  disconnect(slug: string): Promise<void>
}
export type AppMatch = { adapter: Adapter; app: App }
export const AgentMcpConnections = createContext<Adapter | null>(null)

async function match(adapter: Adapter, signal: AbortSignal, address: string, slug?: string) {
  const resource = resourceUrl(address)
  if (!slug && !resource) return
  const digest =
    resource &&
    Array.from(
      new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(resource.href))
      ),
      byte => byte.toString(16).padStart(2, '0')
    ).join('')
  const apps = (await adapter.list(signal, slug)).filter(
    app =>
      app.auth_type === 'oauth2' &&
      (slug ? app.slug === slug : app.oauth_resource_sha256 === digest)
  )
  if (apps.length > 1) return 'ambiguous' as const
  return apps[0]
}

function connectionStore(adapter: Adapter | null, address: string, slug?: string, initial?: App) {
  let controller: AbortController | undefined
  let state: App | 'ambiguous' | 'loading' | 'error' | 'failed' | undefined =
    initial ?? (adapter ? 'loading' : undefined)
  const listeners = new Set<() => void>()
  function update(next: typeof state) {
    state = next
    listeners.forEach(listener => listener())
  }
  async function refresh(disconnect?: string, bind?: (match: AppMatch) => void) {
    if (!adapter) return
    controller?.abort()
    controller = new AbortController()
    const { signal } = controller
    update('loading')
    try {
      if (bind && adapter.register) {
        const app = await adapter.register(address, signal)
        if (!signal.aborted) {
          update(app)
          bind({ adapter, app })
        }
        return
      }
      if (disconnect) await adapter.disconnect(disconnect)
      const app = await match(adapter, signal, address, slug)
      if (!signal.aborted) update(app)
    } catch {
      if (!signal.aborted) update(bind ? 'failed' : 'error')
    }
  }
  return {
    refresh,
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1 && state === 'loading') void refresh()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          controller?.abort()
        }
      }
    },
  }
}

export function AgentMcpConnection({
  address = '',
  slug,
  id,
  labels,
  bind,
  initial,
  disabled,
}: {
  address?: string
  slug?: string
  id: string
  labels: (typeof agentEditorMessages)[CollaborationLocale]['mcp']
  initial?: AppMatch
  bind?: (match: AppMatch) => void
  disabled: boolean
}) {
  const adapter = useContext(AgentMcpConnections)
  const initialApp =
    initial?.adapter === adapter && initial?.app.slug === slug ? initial?.app : undefined
  const store = useMemo(
    () => connectionStore(adapter, address, slug, initialApp),
    [adapter, address, slug, initialApp]
  )
  const app = useSyncExternalStore(store.subscribe, store.read, store.read)
  const [confirm, setConfirm] = useState<typeof store>()
  if (adapter?.register && bind && !slug && resourceUrl(address) && (!app || app === 'failed'))
    return (
      <div className="space-y-2">
        <p className="text-xs">{app === 'failed' ? labels.registerFailed : labels.registerHelp}</p>
        <Button
          type="button"
          size="sm"
          disabled={disabled}
          data-testid={id + '-register'}
          onClick={() => void store.refresh(undefined, bind)}
        >
          {labels.register}
        </Button>
      </div>
    )
  if (app === 'ambiguous') return <p className="text-xs">{labels.ambiguous}</p>
  if (!adapter || !app || app === 'failed')
    return <p className="text-xs">{adapter ? labels.unavailable : labels.oauthHelp}</p>
  if (app === 'loading') return <p>{labels.auth.checking}</p>
  if (app === 'error')
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid={id + '-retry'}
        onClick={() => void store.refresh()}
      >
        {labels.retry}
      </Button>
    )
  const connected = app.connection.status === 'connected'
  return (
    <div className="space-y-2" data-testid={id + '-connection'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{app.name}</strong>
        <span>
          {connected
            ? [labels.connected, app.connection.external_account_name].filter(Boolean).join(' · ')
            : labels.disconnected}
        </span>
      </div>
      <p className="text-xs">{labels.personal}</p>
      {bind ? (
        <Button
          type="button"
          size="sm"
          disabled={disabled}
          data-testid={id + '-bind'}
          onClick={() => bind({ adapter, app })}
        >
          {labels.bind}
        </Button>
      ) : !connected ? (
        adapter.authorize(app.slug, app.name, () => void store.refresh())
      ) : confirm === store ? (
        <div className="space-y-1">
          <p>{labels.warning}</p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={id + '-keep'}
            onClick={() => setConfirm(undefined)}
          >
            {labels.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid={id + '-confirm-disconnect'}
            onClick={() => {
              setConfirm(undefined)
              void store.refresh(app.slug)
            }}
          >
            {labels.disconnect}
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={id + '-disconnect'}
          onClick={() => setConfirm(store)}
        >
          {labels.disconnect}
        </Button>
      )}
    </div>
  )
}

export function SharedMcpConnections({
  adapter,
  slugs,
  labels,
}: {
  adapter: Adapter
  slugs: string[]
  labels: (typeof agentEditorMessages)[CollaborationLocale]['mcp']
}) {
  const key = slugs.join(',')
  const resource = useMemo(
    () =>
      createAsyncResource(key, async signal => {
        const apps = new Map<string, App>()
        const requested = key.split(',')
        for (let start = 0; start < requested.length; start += 32) {
          const batch = requested.slice(start, start + 32)
          const rows = await adapter.list(signal, batch.join(','))
          for (const app of rows) if (app.auth_type === 'oauth2') apps.set(app.slug, app)
        }
        return apps
      }),
    [adapter, key]
  )
  const state = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot)
  const apps = state.data
  if (state.status === 'error')
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="shared-mcp-retry"
        onClick={() => void resource.reload()}
      >
        {labels.retry}
      </Button>
    )
  if (!apps) return <p>{labels.auth.checking}</p>
  return slugs.map(slug => {
    const app = apps.get(slug)
    return app ? (
      <AgentMcpConnection
        key={slug}
        id={'shared-mcp-' + slug}
        slug={slug}
        initial={{ adapter, app }}
        labels={labels}
        disabled={false}
      />
    ) : (
      <p key={slug}>{labels.unavailable}</p>
    )
  })
}
